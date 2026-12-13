// This verifier runs in the packaging CLI, never on an application startup.
// It assumes a separately verified clean installation from the candidate
// lockfile. Metadata equality alone cannot authenticate npm archive bytes.
import {createHash} from 'node:crypto';
import {closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, readlinkSync, realpathSync} from 'node:fs';
import {cp, mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {normalizeRuntimeLinks} from '../../apps/desktop/scripts/runtime-links.mjs';
import {normalizeFontAttribution} from './font-attribution.mjs';
import {stageRuntimeDependencies} from './runtime-dependencies.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const statOptions = {bigint:true};
const spec = 'docs/desktop/third-party/pdf-standard-fonts-transform.json';
const allowedRuntime = new Set(['backend', 'native', 'ui', 'third-party-notices', 'native-manifest.json',
  'runtime-dependencies.json', 'font-attribution-transform.json']);
const allowedBackend = new Set(['node_modules', 'package.json', 'prisma', 'dist']);

function directory(path) {
  if (!lstatSync(path).isDirectory() || realpathSync.native(path) !== path)
    throw new Error('Linked or invalid runtime dependency directory at ' + path);
}

function unchanged(before, after, path) {
  if (before.dev !== after.dev || before.ino !== after.ino || before.mode !== after.mode ||
      before.size !== after.size || before.ctimeNs !== after.ctimeNs || before.nlink !== after.nlink)
    throw new Error('Runtime dependency changed during inspection at ' + path);
}

function fileDigest(path, before, block) {
  if (!before.isFile() || before.nlink !== 1n || before.mode & 0o6000n)
    throw new Error('Expected a private regular runtime dependency at ' + path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    unchanged(before, fstatSync(fd, statOptions), path);
    const hash = createHash('sha256');
    let size = 0;
    while (size < Number(before.size)) {
      const count = readSync(fd, block, 0, block.length, null);
      if (!count) throw new Error('Truncated runtime dependency at ' + path);
      size += count;
      hash.update(block.subarray(0, count));
    }
    unchanged(before, fstatSync(fd, statOptions), path);
    return hash.digest('hex');
  } finally { closeSync(fd); }
}

function names(folder) {
  return readdirSync(folder, {encoding:'buffer'}).map(raw => {
    const name = raw.toString('utf8');
    if (!Buffer.from(name).equals(raw)) throw new Error('Invalid runtime dependency path encoding');
    return name;
  }).sort();
}

// A complete, location-independent description. Never traverse a link.
// Directory entries include empty directories and permission changes.
function inventory(runtime) {
  const root = resolve(runtime), backend = join(root, 'backend'), modules = join(backend, 'node_modules');
  directory(root);
  directory(backend);
  // Block alternate resolution roots outside the dependency tree too.
  for (const [folder, allowed] of [[root, allowedRuntime], [backend, allowedBackend]]) {
    for (const name of names(folder)) if (!allowed.has(name))
      throw new Error('Unexpected runtime entry at ' + join(folder, name));
  }
  const entries = [], block = Buffer.allocUnsafe(256 * 1024);
  function visit(path) {
    const file = join(root, path), before = lstatSync(file, statOptions);
    const mode = Number(before.mode & 0o7777n);
    if (before.isDirectory()) {
      directory(file);
      entries.push({path, kind:'directory', mode});
      for (const name of names(file)) visit(path + '/' + name);
    } else if (before.isSymbolicLink()) {
      const target = readlinkSync(file);
      const resolved = resolve(dirname(file), target);
      if (!file.startsWith(modules + sep) || isAbsolute(target) || !resolved.startsWith(modules + sep) ||
          target !== relative(dirname(file), resolved) || realpathSync.native(file) !== resolved)
        throw new Error('Invalid runtime dependency link at ' + path);
      entries.push({path, kind:'link', target});
    } else {
      entries.push({path, kind:'file', mode, bytes:Number(before.size), sha256:fileDigest(file, before, block)});
    }
    unchanged(before, lstatSync(file, statOptions), path);
  }
  // dist, ui, the native inventory and notices have independent verifiers.
  for (const path of ['backend/node_modules', 'backend/package.json', 'backend/prisma',
    'font-attribution-transform.json', 'runtime-dependencies.json']) visit(path);
  return entries;
}

function summary(entries) {
  const files = entries.filter(entry => entry.kind === 'file');
  return {files:files.length, bytes:files.reduce((sum, entry) => sum + entry.bytes, 0),
    directories:entries.filter(entry => entry.kind === 'directory').length,
    links:entries.filter(entry => entry.kind === 'link').length, sha256:sha(JSON.stringify(entries))};
}

// Recreate the deployable graph and the exact reviewed transformations.
// Nothing in the prepared runtime or package supplies the expected values.
export async function createRuntimeDependencyCheck(sourceRoot) {
  const root = await realpath(sourceRoot);
  const fresh = await mkdtemp(join(await realpath(tmpdir()), 'orchestra-dependency-proof-'));
  try {
    const backend = join(fresh, 'backend'), modules = join(backend, 'node_modules');
    const plan = await stageRuntimeDependencies({sourceRoot:root, destination:modules});
    const fonts = await normalizeFontAttribution({sourceModules:join(root,'node_modules'),
      stagedModules:modules, specificationPath:join(root, spec)});
    await writeFile(join(fresh, 'runtime-dependencies.json'), JSON.stringify(plan, null, 2) + '\n');
    await writeFile(join(fresh, 'font-attribution-transform.json'), JSON.stringify(fonts, null, 2) + '\n');
    await writeFile(join(backend, 'package.json'), JSON.stringify({private:true, type:'module'}));
    await mkdir(join(backend, 'prisma'));
    for (const entry of ['schema.prisma', 'migrations'])
      await cp(join(root,'prisma',entry), join(backend,'prisma',entry), {recursive:true, verbatimSymlinks:true});
    await normalizeRuntimeLinks(fresh);
    const expected = inventory(fresh);
    const reference = summary(expected);
    const inputs = {packageJsonSha256:plan.packageJsonSha256, lockSha256:plan.lockSha256,
      fontSpecificationSha256:fonts.specificationSha256};
    return {
      verify(runtime) {
        const found = inventory(runtime);
        const count = Math.max(found.length, expected.length);
        for (let i = 0; i < count; i++) {
          if (!isDeepStrictEqual(found[i], expected[i]))
            throw new Error('Runtime dependency inventory differs at ' + (found[i]?.path ?? expected[i].path));
        }
        return summary(found);
      },
      async record(stagingRoot, {prepared, staged, packaged, artifacts}) {
        const digests = ['backendSha256', 'buildProvenanceSha256', 'desktopSha256',
          'nativeManifestSha256', 'prismaSha256', 'rendererSha256'];
        if (![prepared, staged, packaged].every(item => isDeepStrictEqual(item, reference)) ||
            !isDeepStrictEqual(Object.keys(artifacts ?? {}).sort(), digests) ||
            !digests.every(key => typeof artifacts[key] === 'string' && /^[a-f0-9]{64}$/.test(artifacts[key])))
          throw new Error('Incomplete runtime dependency evidence');
        // Recheck the root pins after the independent rebuilds and packaging.
        const block = Buffer.allocUnsafe(256 * 1024);
        for (const [key, name] of [['packageJsonSha256','package.json'], ['lockSha256','package-lock.json'],
          ['fontSpecificationSha256',spec]]) {
          const path = join(root, name);
          if (fileDigest(path, lstatSync(path, statOptions), block) !== inputs[key])
            throw new Error('Runtime dependency input changed during packaging at ' + name);
        }
        const proof = {formatVersion:1, inputs, artifacts,
          reference, prepared, staged, packaged, entries:expected};
        const bytes = JSON.stringify(proof) + '\n';
        directory(stagingRoot);
        await writeFile(join(stagingRoot, 'runtime-dependency-proof.json'), bytes, {flag:'wx', mode:0o600});
        return {...inputs, ...reference, proofSha256:sha(bytes)};
      }
    };
  } finally {
    await rm(fresh, {recursive:true, force:true});
  }
}
