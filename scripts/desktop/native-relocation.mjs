import {execFileSync} from 'node:child_process';
import {realpath} from 'node:fs/promises';
import {basename, dirname, join, normalize, relative, sep} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {inspectPostgresTree} from '../../apps/desktop/src/integrity.ts';
import {assertNativePostgresDistribution} from './native-distribution.mjs';

// The Mac layout also contains makefiles, text and static archives. A failed
// inspection of a pinned Mach-O input must never silently skip relocation.
function loadCommands(file, execute) {
  const output = execute('/usr/bin/otool', ['-L', file], {encoding: 'utf8'});
  const names = output.trimEnd().split('\n').slice(1).map(line =>
    line.trim().match(/^(.+?) \(compatibility version /)?.[1]);
  if (!names.length || names.includes(undefined)) throw new Error('Invalid native library dependencies');
  return names;
}

export async function relocateNativeInstall(pg, execute = execFileSync) {
  const lib = join(pg, 'lib');
  for (const file of await inspectPostgresTree(pg)) {
    const path = relative(pg, file), library = path.endsWith('.dylib');
    if (!library && !path.startsWith('bin/') && !path.startsWith('lib/pgxs/src/test/')) continue;
    const names = loadCommands(file, execute);
    // PostgreSQL bundles can also end in .dylib. Only a true dylib lists
    // its own LC_ID_DYLIB before the dependencies reported by otool -L.
    const expected = [];
    const ids = library ? execute('/usr/bin/otool', ['-D', file], {encoding: 'utf8'}).trimEnd().split('\n').slice(1) : [];
    if (ids.length > 1 || (ids.length && ids[0].trim() !== names[0])) throw new Error('Invalid native library identity');
    if (ids.length) {
      names.shift();
      const id = '@loader_path/' + basename(file);
      execute('/usr/bin/install_name_tool', ['-id', id, file]);
      expected.push(id);
    }
    for (const dependency of names) {
      if ((dependency.startsWith('/usr/lib/') || dependency.startsWith('/System/Library/')) &&
          normalize(dependency) === dependency) {
        expected.push(dependency);
        continue;
      }
      // Resolve even an absolute build-host reference strictly inside the copy.
      const target = join(lib, basename(dependency));
      if (!(await realpath(target)).startsWith(lib + sep)) throw new Error('Unsafe native library reference');
      const replacement = '@loader_path/' + relative(dirname(file), target);
      if (dependency !== replacement) execute('/usr/bin/install_name_tool', ['-change', dependency, replacement, file]);
      expected.push(replacement);
    }
    execute('/usr/bin/codesign', ['--force', '--sign', '-', file], {stdio: 'ignore'});
    if (!isDeepStrictEqual(loadCommands(file, execute), expected)) throw new Error('Unresolved native library reference after relocation');
  }
  await assertNativePostgresDistribution(pg);
}
