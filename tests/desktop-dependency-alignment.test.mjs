import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {nativeVersions} from '../scripts/desktop/native-pins.mjs';

const read = path => readFile(new URL('../' + path, import.meta.url), 'utf8');
const load = async path => JSON.parse(await read(path));

test('standalone Node, all three CI jobs and self-host images use one reviewed release', async () => {
  const workflow = await read('.github/workflows/desktop-source-checks.yml');
  const versions = Array.from(workflow.matchAll(/^\s*node-version:\s*['"]?([\w.]+)/gm), match => match[1]);
  assert.deepEqual(versions, [nativeVersions.node, nativeVersions.node, nativeVersions.node]);

  const dockerfile = await read('infra/self-host/v1/Dockerfile');
  const compose = await read('infra/self-host/v1/compose.yaml');
  const images = Array.from((dockerfile + '\n' + compose).matchAll(/^\s*(?:FROM|image:)\s+(node:\S+)/gm), match => match[1]);
  assert.equal(images.length, 3);
  assert.equal(new Set(images).size, 1, 'Both build stages and TLS sidecar must reference one image digest');
  assert.equal(images[0].split('@')[0], 'node:' + nativeVersions.node + '-bookworm-slim');
  assert.match(images[0], /@sha256:[0-9a-f]{64}$/);
});

test('file-based matcher locks carry the reviewed dependency in each consumer', async () => {
  const adapter = await load('scripts/desktop/tooling-glob/package.json');
  for (const prefix of ['', 'apps/beta-web/', 'apps/vscode-extension/']) {
    const {packages} = await load(prefix + 'package-lock.json');
    const local = packages['node_modules/picomatch'];
    assert.equal(local.name, adapter.name, prefix);
    assert.deepEqual(local.dependencies, adapter.dependencies, prefix);
    assert.equal(packages['node_modules/minimatch'].version, adapter.dependencies.minimatch, prefix);
    assert.equal(packages['node_modules/minimatch'].dev, true, prefix);
  }
});

test('the shared build includes the navigation logo without copying the desktop app', async () => {
  const asset = 'apps/desktop/assets/orchestra-logo.png';
  const recipe = await read('infra/self-host/v1/Dockerfile');
  const context = await read('infra/self-host/v1/Dockerfile.dockerignore');
  assert(context.split('\n').includes('!' + asset));
  assert(recipe.includes('COPY ' + asset + ' ./' + asset));
  assert(!context.includes('!apps/desktop/**'));
  assert((await readFile(new URL('../' + asset, import.meta.url))).length > 0);
});

test('the non-root runtime can read public application inputs even after a private source export', async () => {
  const runtime = (await read('infra/self-host/v1/Dockerfile')).split(/^FROM /m).at(-1);
  const beforeUser = runtime.split(/^USER node$/m);
  assert.equal(beforeUser.length, 2);
  const normalization = beforeUser[0].slice(beforeUser[0].lastIndexOf('COPY ')).split('RUN chmod ')[1];
  assert(normalization, 'normalize public inputs after the last COPY and before USER node');
  assert.match(normalization, /^0644 package\.json package-lock\.json self-host-entry\.mjs self-host-bootstrap\.mjs /);
  assert(normalization.includes('apps/beta-web/server.mjs apps/beta-web/proxy.mjs'));
  assert(normalization.includes('chmod -R a+rX prisma'));
  assert(!normalization.includes('777'));
});
