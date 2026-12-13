import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateInternalLayout, validateLinkerInput } from '../apps/desktop/scripts/internal-seal.mjs';

test('local packaging refuses to replace identity, entitlements or an existing bundle seal', () => {
  const linker = ['CodeDirectory v=20400 size=392 flags=0x20002(adhoc,linker-signed) hashes=9+0 location=embedded',
    'Signature=adhoc', 'TeamIdentifier=not set', 'Sealed Resources=none'].join('\n');
  validateLinkerInput(linker, '');
  for (const value of [linker.replace('not set', 'ABC123'), linker.replace('linker-signed', 'runtime'),
    linker.replace('Resources=none', 'Resources=12'), linker + '\nAuthority=Development', '', linker.replace('Signature=adhoc', '')]) {
    assert.throws(() => validateLinkerInput(value, ''));
  }
  assert.throws(() => validateLinkerInput(linker, '<plist/>'));
});

test('the Mac resource pass requires the complete pinned helper layout', () => {
  const entries = ['Electron Framework.framework', 'Squirrel.framework', 'ReactiveObjC.framework', 'Mantle.framework',
    ...['', ' (GPU)', ' (Plugin)', ' (Renderer)'].map(x => 'Orchestra Desktop Internal Helper' + x + '.app')];
  validateInternalLayout(entries);
  assert.throws(() => validateInternalLayout(entries.slice(1)));
  assert.throws(() => validateInternalLayout([...entries, 'Extra.app']));
  assert.throws(() => validateInternalLayout([...entries.slice(1), entries[1]]));
});
