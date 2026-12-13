import { spawnSync } from 'node:child_process';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';

// Development build only. No certificate, keychain access, notarization,
// custom entitlements or host policy changes. Never reseal an installed app.
const appName = 'Orchestra Desktop Internal';
const electron = 'Electron Framework.framework';
const inner = [
  'Mantle.framework', 'ReactiveObjC.framework', 'Squirrel.framework',
  ...['', ' (GPU)', ' (Plugin)', ' (Renderer)'].map(s => appName + ' Helper' + s + '.app')
];

export function validateLinkerInput(details, entitlements) {
  if (!/^Signature=adhoc$/m.test(details) || !/^TeamIdentifier=not set$/m.test(details) ||
      !/^CodeDirectory .*flags=0x20002\(adhoc,linker-signed\) /m.test(details) ||
      !/^Sealed Resources=none$/m.test(details) || /^(?:Authority|Timestamp)=/m.test(details) ||
      entitlements.length !== 0) {
    throw new Error('Expected a fresh linker-only development binary without identity, resources or entitlements');
  }
}

export function validateInternalLayout(entries) {
  const expected = [electron, ...inner];
  if (entries.length !== expected.length || expected.some(name => !entries.includes(name))) {
    throw new Error('Unexpected framework layout in internal package');
  }
}

function codesign(...args) {
  const result = spawnSync('/usr/bin/codesign', args, { timeout: 120_000, encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.trim() || 'Mac resource verification failed');
  return result;
}

// Called immediately after packaging into a fresh UUID directory. Preserve the
// already sealed Electron framework byte-for-byte, then seal from inside out.
export async function sealDevelopmentResources(output, stagingRoot) {
  if (process.platform !== 'darwin') throw new Error('Mac development build required');
  const app = join(output, appName + '.app');
  if (await realpath(app) !== join(await realpath(stagingRoot), basename(output), appName + '.app')) {
    throw new Error('Refusing a resource seal outside the fresh staging directory');
  }
  const frameworks = join(app, 'Contents', 'Frameworks');
  if (await realpath(frameworks) !== join(await realpath(app), 'Contents', 'Frameworks')) {
    throw new Error('Redirected framework directory');
  }
  validateInternalLayout(await readdir(frameworks));
  const existing = join(frameworks, electron);
  const targets = [...inner.map(name => join(frameworks, name)), app];
  for (const path of [existing, ...targets]) {
    if (!(await lstat(path)).isDirectory()) throw new Error('Expected a real bundle directory');
  }
  codesign('--verify', '--deep', '--strict', existing);
  for (const path of targets) {
    validateLinkerInput(codesign('-dvv', path).stderr, codesign('-d', '--entitlements', '-', path).stdout);
  }
  for (const path of targets) {
    codesign('--force', '--sign', '-', '--timestamp=none', path);
    codesign('--verify', '--deep', '--strict', path);
  }
  console.log('Verified internal Mac resource seals. No Developer ID or distribution approval.');
}
