import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const references = resolve(root, "e2e/references/v2");
const entries = readFileSync(resolve(references, "SHA256SUMS"), "utf8").trim().split("\n");
const names = new Set(entries.map(entry => entry.split("  ")[1]));
if (entries.length !== 30 || names.size !== 30) throw Error("The approved 30-image reference set is incomplete.");

function verifyReferences() {
  for (const entry of entries) {
    const [expected, name] = entry.split("  ");
    if (!/^[\w.-]+-snapshots\/[\w-]+\.png$/.test(name)) throw Error("Invalid screenshot path.");
    const bytes = readFileSync(resolve(references, name));
    if (createHash("sha256").update(bytes).digest("hex") !== expected) throw Error("Changed reference " + name);
  }
}

verifyReferences();
const base = resolve(root, "../../artifacts/mission/ten/ui/replays");
mkdirSync(base, {recursive: true});
const run = mkdtempSync(resolve(base, "renderer-"));
const log = createWriteStream(resolve(run, "browser.log"), {flags: "wx"});
const port = process.env.ORCHESTRA_BROWSER_PORT || "45129";
const emit = data => { process.stdout.write(data); log.write(data); };
emit("Started " + new Date().toISOString() + " on 127.0.0.1:" + port + "\nEvidence " + run + "\n");
const child = spawn(process.execPath, [
  resolve(root, "node_modules/@playwright/test/cli.js"), "test", "--workers=1", "--update-snapshots=none",
  "--retries=0", "--reporter=line", "--output", resolve(run, "results"),
], {cwd: root, env: {...process.env, ORCHESTRA_BROWSER_PORT: port}});
child.stdout.on("data", emit);
child.stderr.on("data", emit);
child.on("error", error => { emit(String(error) + "\n"); process.exitCode = 1; });
child.on("close", code => {
  verifyReferences();
  emit("Verified all 30 hashes. Finished " + new Date().toISOString() + " with exit " + String(code) + "\n");
  log.end();
  if (code !== 0) process.exitCode = code ?? 1;
});
