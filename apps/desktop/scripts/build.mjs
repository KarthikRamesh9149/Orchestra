import {build} from 'esbuild';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {writeEsbuildNotices} from '../../../scripts/desktop/build-notices.mjs';

// Keep source paths and notice metadata identical in the ordinary build and
// the separate, empty output directory used to verify a sealed package.
export async function buildDesktop(root, outdir) {
  const result=await build({
    absWorkingDir:root,entryPoints:['src/main.ts','src/preload.ts','src/shared-preload.ts'],
    outdir,outExtension:{'.js':'.cjs'},bundle:true,platform:'node',target:'node24',
    format:'cjs',external:['electron'],sourcemap:false,metafile:true
  });
  await writeEsbuildNotices(result.metafile,{root:resolve(root,'../..'),cwd:root,outdir});
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  const root=resolve(import.meta.dirname,'..');
  await buildDesktop(root, resolve(root,'dist'));
}
