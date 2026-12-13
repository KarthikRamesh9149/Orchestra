import {createHash} from "node:crypto";
import {lstat,readFile,readdir,mkdtemp,rm} from "node:fs/promises";
import {join,relative,resolve,sep} from "node:path";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {fileURLToPath} from "node:url";

const sha256 = data => createHash("sha256").update(data).digest("hex");
const key = (dir,path) => relative(dir,path).split(sep).join("/");

async function inventory(dist) {
  const found = new Map();
  const walk = async dir => {
    if(!(await lstat(dir)).isDirectory())throw new Error("Invalid or linked backend directory");
    for(const item of await readdir(dir,{withFileTypes:true})){
      const path = join(dir,item.name);
      if(item.isDirectory())await walk(path);
      else if(item.isFile())found.set(key(dist,path),sha256(await readFile(path)));
      else throw new Error("Unsupported file or link in packaged backend");
    }
  };
  await walk(dist);
  return found;
}

// Use the same pinned tsc entrypoint and working directory as the ordinary
// build. The temporary sibling of dist preserves relative source-map paths.
// A programmatic emit can reorder inferred properties in declarations.
export async function verifyPackagedBackend(root,dist) {
  const repo = resolve(root);
  const temporary = await mkdtemp(join(repo,".orchestra-emit."));
  let expected;
  try {
    const compiler = fileURLToPath(import.meta.resolve("typescript/bin/tsc"));
    await promisify(execFile)(process.execPath,[compiler,"-p","tsconfig.json","--outDir",temporary],{
      cwd:repo,timeout:240000,maxBuffer:1024*1024
    });
    // Only dist/src is staged. Keep tests, tools and Prisma build products
    // out of the expected set, while examining every file in the actual app.
    expected = new Map([...(await inventory(temporary))].filter(([name])=>name.startsWith("src/")));
  } finally {
    await rm(temporary,{recursive:true,force:true});
  }
  const found = await inventory(dist);
  if(!expected.size || found.size!==expected.size || Array.from(expected).some(([name,digest])=>found.get(name)!==digest)){
    throw new Error("Packaged backend inventory differs from a fresh TypeScript emit");
  }
  return backendManifest(found);
}

function backendManifest(found) {
  const manifest = [...found.keys()].sort().map(name=>`${found.get(name)}  dist/${name}\n`).join("");
  return {files:found.size,sha256:sha256(manifest)};
}

// Recheck a packaged engine against an independently verified build receipt.
// Producing the receipt still requires the fresh emit comparison above.
export async function packagedBackendDigest(dist) {
  return backendManifest(await inventory(dist));
}
