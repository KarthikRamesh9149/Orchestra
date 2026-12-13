// Internal builds pin the upstream input. Public qualification additionally
// requires an embedded Node release with the reviewed security fixes.
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {lstat, readFile, readdir, realpath} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
import semver from 'semver';
import {assertNativePackagePins} from './native-pins.mjs';

const execute = promisify(execFile);
const frameworkDir = 'Contents/Frameworks/Electron Framework.framework/Versions/A';
const runtimeDir = 'Contents/Resources/runtime';

// Verify the framework digest and runtime pins directly for each candidate.
// Never infer the embedded version from the separate native backend manifest.
export const electronPin = Object.freeze({
  version: '44.12.2', platform: 'darwin', arch: 'arm64',
  embeddedNode: '24.23.0', chromium: '152.0.7977.169',
  archiveSha256: '5a4dc6de954dd767048159b8369aeb564e3fe35ffb688d0320094d791a0d187c',
  frameworkSha256: '6afcf24b556bd54e6964f359b714e68412a2f70bb6cacc6ce86f98702e611eff',
  textSha256: '25d6a2c765c49db54bb248279f3352e3caffec35e90e9b7c55abd17128540920',
});
const nodeReleaseRange = '>=24.24.0 <25.0.0';
export function meetsEmbeddedNodeBaseline(version) {
  return semver.valid(version) === version && semver.satisfies(version, nodeReleaseRange);
}

async function confinedFile(root, path) {
  const file = join(root, path);
  if (!(await lstat(file)).isFile() || await realpath(file) !== file) throw new Error('Expected a confined regular file: ' + path);
  return file;
}

async function digest(file, range) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file, range)) hash.update(bytes);
  return hash.digest('hex');
}

function assertTarget({electronVersion, platform, arch}) {
  if (electronVersion !== electronPin.version || platform !== electronPin.platform || arch !== electronPin.arch) {
    throw new Error('Unreviewed Electron version or target. Review upstream runtime versions and archive digests before packaging.');
  }
}

async function assertVersion(root) {
  if ((await readFile(await confinedFile(root, 'version'), 'utf8')).trim() !== electronPin.version) {
    throw new Error('Unexpected Electron version in the artifact');
  }
}

async function verifyExtractedElectron(options) {
  assertTarget(options);
  const root = await realpath(options.buildPath);
  await assertVersion(root);
  const file = await confinedFile(root, join('Electron.app', frameworkDir, 'Electron Framework'));
  if (await digest(file) !== electronPin.frameworkSha256) throw new Error('Unexpected extracted Electron framework digest');
}

export function electronPackageOptions(target) {
  assertTarget(target);
  const name = 'electron-v' + target.electronVersion + '-' + target.platform + '-' + target.arch + '.zip';
  return {download: {checksums: {[name]: electronPin.archiveSha256}}, afterExtract: [verifyExtractedElectron]};
}

// Signing changes the Mach-O headers and signature. Compare executable code with
// the reviewed distribution separately, preserving the full signed-file digest.
// The signing and notarization gate must still inspect the entire application.
async function executableDigest(file) {
  const {stdout} = await execute('/usr/bin/otool', ['-l', file]);
  const sections = [...stdout.matchAll(/sectname __text\s+segname __TEXT\s+addr \w+\s+size (0x[0-9a-f]+)\s+offset (\d+)/gi)];
  if (sections.length !== 1) throw new Error('Expected one Electron executable code section');
  const start = Number(sections[0][2]), end = start + Number(sections[0][1]) - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start || end >= (await lstat(file)).size) {
    throw new Error('Invalid Electron executable code section');
  }
  return digest(file, {start, end});
}

export async function inspectPackagedElectron(input) {
  const root = await realpath(input);
  await assertVersion(root);
  const apps = (await readdir(root)).filter(name => name.endsWith('.app'));
  if (apps.length !== 1) throw new Error('Expected one packaged Mac application');
  const file = path => confinedFile(root, join(apps[0], path));
  const plist = await file(join(frameworkDir, 'Resources/Info.plist'));
  const {stdout} = await execute('/usr/bin/plutil', ['-extract', 'CFBundleVersion', 'raw', '-o', '-', plist]);
  if (stdout.trim() !== electronPin.version) throw new Error('Unexpected Electron framework version');
  const framework = await file(join(frameworkDir, 'Electron Framework'));
  const textSha256 = await executableDigest(framework);
  if (textSha256 !== electronPin.textSha256) throw new Error('Electron executable code differs from the reviewed upstream release');

  const manifestFile = await file(join(runtimeDir, 'native-manifest.json'));
  const manifestBytes = await readFile(manifestFile);
  const manifest = JSON.parse(manifestBytes);
  assertNativePackagePins(manifest);
  const nodePath = 'native/node/bin/node';
  const nodes = manifest.files.filter(entry => entry.path === nodePath);
  const nodeSha256 = await digest(await file(join(runtimeDir, nodePath)));
  if (nodes.length !== 1 || nodeSha256 !== nodes[0].sha256) throw new Error('Standalone Node binary does not match its packaged manifest');

  const failures = [];
  if (!meetsEmbeddedNodeBaseline(electronPin.embeddedNode)) {
    failures.push('Embedded Node ' + electronPin.embeddedNode + ' is outside the reviewed security range ' + nodeReleaseRange);
  }
  return {
    appAsarSha256: await digest(await file('Contents/Resources/app.asar')),
    nativeManifestSha256: createHash('sha256').update(manifestBytes).digest('hex'),
    standalone: {node: manifest.node, sha256: nodeSha256},
    electron: {version: electronPin.version, embeddedNode: electronPin.embeddedNode, chromium: electronPin.chromium,
      versionSource: 'Reviewed upstream release identified by framework version and executable code',
      frameworkSha256: await digest(framework), textSha256},
    failures, releaseApproved: false,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length !== 3) throw new Error('Usage: node scripts/desktop/electron-security.mjs PACKAGER_OUTPUT');
  const report = await inspectPackagedElectron(process.argv[2]);
  console.log(JSON.stringify(report, null, 2));
  if (report.failures.length) process.exitCode = 1;
}
