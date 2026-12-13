import { createHash } from "node:crypto";
import { lstat, mkdir, realpath, rmdir } from "node:fs/promises";
import { join } from "node:path";

const maximumPathBytes = 100;

function isOwnedAndPrivate(stat: { uid: number; mode: number }) {
  return typeof process.getuid === "function" && stat.uid === process.getuid() && (stat.mode & 0o077) === 0;
}

async function privateDirectory(path: string) {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || !isOwnedAndPrivate(stat)) {
    throw new Error("Private MCP directory required");
  }
  return stat;
}

/** Both ends derive the same address even when their TMPDIR settings differ.
 * Never publish a credential, profile path, symlink or TCP listener. */
export async function mcpEndpoint(root: string, mode: "listen" | "connect") {
  const owner = await privateDirectory(root);
  const profile = await realpath(root);
  let directory = profile;
  if (Buffer.byteLength(join(profile, "mcp.sock")) > maximumPathBytes) {
    const digest = createHash("sha256").update(profile).digest("hex").slice(0, 40);
    // Deliberately use the OS's canonical sticky temporary directory. The
    // renderer cannot supply this parent through environment or settings.
    const parent = process.platform === "darwin" ? "/private/tmp" : "/tmp";
    const temp = await lstat(parent);
    if (!temp.isDirectory() || temp.uid !== 0 || !(temp.mode & 0o1000)) {
      throw new Error("Expected a root-owned sticky temporary directory");
    }
    directory = join(parent, `orchestra-mcp-${owner.uid}-${digest}`);
    if (mode === "listen") {
      try { await mkdir(directory, { mode: 0o700 }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
  }
  const identity = await privateDirectory(directory);
  const path = join(directory, "mcp.sock");
  if (Buffer.byteLength(path) > maximumPathBytes) throw new Error("MCP socket path exceeds supported length");
  if (mode === "connect") {
    const stat = await lstat(path);
    if (!stat.isSocket() || !isOwnedAndPrivate(stat)) throw new Error("Private runtime unavailable");
  }
  return {
    path,
    async release() {
      if (mode !== "listen" || directory === profile) return;
      try {
        const current = await privateDirectory(directory);
        if (identity.dev === current.dev && identity.ino === current.ino) await rmdir(directory);
      } catch (error) {
        // Never recursively clean a directory with unexpected content.
        if (!["ENOENT", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
    },
  };
}
