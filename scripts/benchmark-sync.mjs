// Run with node --import tsx scripts/benchmark-sync.mjs from either checkout.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { Effect, Layer } from "effect";

const load = (file) => import(pathToFileURL(resolve("src", file)).href);
const { synchronizeLocal } = await load("projection/sync.ts");
const { StateRepository } = await load("state/state-repository.service.ts");
const { stateRepositoryLayer } = await load("state/state-repository.layer.ts");
const windows = process.platform === "win32";
assert.ok(windows || process.platform === "linux");
const machineLayer = windows
  ? (await load("machine/windows.layer.ts")).windowsMachineStateLayer
  : (await load("machine/linux.layer.ts")).linuxMachineStateLayer;

const home = mkdtempSync(join(tmpdir(), "cf-bench-"));
const folder = join(home, ".canonfig");
const state = join(folder, "state.sqlite");
const source = join(folder, "skills", "sample");
const target = join(home, ".claude", "skills", "sample");
const bin = join(home, ".local", "bin");
const env = { HOME: home, USERPROFILE: home, PATH: bin, LOCALAPPDATA: join(home, "AppData", "Local") };
const machine = machineLayer({
  environment: Object.entries(env).map(([name, value]) => ({ name, value })),
  credentialDirectory: join(home, "credentials"),
  credentialAvailable: false,
});
const files = Array.from({ length: 160 }, (_, index) => `note-${index}.md`);

async function apply(changed, round) {
  for (const file of files.slice(0, changed)) writeFileSync(join(source, file), `${file} ${round} ${changed}\n`);
  let commits = 0;
  let commitMs = 0;
  // Measure the real SQLite transactions, including pending and completed records.
  const measured = Layer.effect(StateRepository, Effect.map(StateRepository, (repository) => ({
    ...repository,
    recordAppliedResourceChange: (...args) => Effect.gen(function*() {
      const start = performance.now();
      yield* repository.recordAppliedResourceChange(...args);
      commitMs += performance.now() - start;
      commits++;
    }),
  }))).pipe(Layer.provide(stateRepositoryLayer(state)));
  const start = performance.now();
  const { outcome } = await Effect.runPromise(synchronizeLocal(state, "apply", {
    noBackup: false, environment: (name) => env[name],
  }).pipe(Effect.provide(Layer.merge(measured, machine))));
  const totalMs = Math.round(performance.now() - start);
  assert.equal(outcome.outcome, "Converged", JSON.stringify(outcome));
  for (const file of ["SKILL.md", ...files]) assert.deepEqual(readFileSync(join(target, file)), readFileSync(join(source, file)));
  if (!round) return;
  const db = new DatabaseSync(state, { readOnly: true });
  try {
    const run = db.prepare("SELECT * FROM synchronization_runs WHERE id = ?").get(outcome.run);
    const executionMs = Date.parse(run.completed_at) - Date.parse(run.started_at);
    assert.equal(JSON.parse(run.evidence_json).mutatingActions, changed ? 1 : 0);
    console.log(JSON.stringify({ platform: process.platform, round, changed, totalMs, executionMs, commits, commitMs: Math.round(commitMs) }));
  } finally {
    db.close();
  }
}

try {
  mkdirSync(source, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, windows ? "claude.cmd" : "claude"), "", { mode: 0o755 });
  writeFileSync(join(folder, "canonfig.jsonc"), JSON.stringify({
    version: 1, harnesses: ["claude-code"], surfaces: { "claude-code": ["skills"] },
  }));
  writeFileSync(join(source, "SKILL.md"), "---\nname: sample\ndescription: Benchmark fixture\n---\nSample.\n");
  await apply(160, 0); // First takeover is outside the measurement.
  for (let round = 1; round <= 3; round++) {
    for (const changed of [0, 1, 40, 160]) await apply(changed, round);
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}
