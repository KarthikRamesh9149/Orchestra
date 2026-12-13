import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { closeAcceptance, within } from "../scripts/desktop/acceptance-process.mjs";

const executable = "/fixture/Orchestra";
const profile = "/private/tmp/orchestra-step4-acceptance-abcDEF";
const pending = () => new Promise(() => {});
function fixture(stops = "SIGTERM") {
  const signals = [];
  const child = Object.assign(new EventEmitter(), {
    spawnfile: executable, spawnargs: ["--user-data-dir=" + profile],
    exitCode: null, signalCode: null,
    kill(signal) {
      signals.push(signal);
      if (signal === stops) { this.signalCode = signal; this.emit("exit"); }
    }
  });
  return { signals, child, app: { process: () => child, close: pending } };
}

test("bounds a hung diagnostic and allows an ordinary close", async () => {
  await assert.rejects(within(pending, 8, "diagnostic"), /diagnostic timed out/);
  const { app, signals } = fixture();
  await closeAcceptance({ ...app, close: async () => {} }, profile, executable, 50);
  assert.deepEqual(signals, []);
});
test("a stalled acceptance child is cleaned up without passing shutdown", async () => {
  for (const stops of ["SIGTERM", "SIGKILL"]) {
    const { app, signals } = fixture(stops);
    await assert.rejects(closeAcceptance(app, profile, executable, 10), /shutdown timed out/);
    assert.deepEqual(signals, stops === "SIGTERM" ? ["SIGTERM"] : ["SIGTERM", "SIGKILL"]);
  }
});
test("a different, ambiguous or exited child never receives a signal", async () => {
  for (const fields of [
    { spawnfile: "/different" }, { exitCode: 0 }, { signalCode: "SIGTERM" },
    { spawnargs: ["--user-data-dir=/other"] },
    { spawnargs: ["--user-data-dir=" + profile, "--user-data-dir=/other"] }
  ]) {
    const { app, signals, child } = fixture();
    Object.assign(child, fields);
    await assert.rejects(closeAcceptance(app, profile, executable, 8), /shutdown timed out/);
    assert.deepEqual(signals, []);
  }
});
