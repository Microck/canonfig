import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Effect, Fiber, Layer } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import { linuxMachineStateLayer } from "../../src/machine/linux.layer.ts";
import { CODEX_REQUEST_TIMEOUT_MILLISECONDS } from "../../src/projection/codex-hook-trust.ts";
import { synchronizeLocal } from "../../src/projection/sync.ts";
import { stateRepositoryLayer } from "../../src/state/state-repository.layer.ts";

/**
 * Canonfig trusts the Codex hooks it projects by asking `codex app-server`.
 * A real temporary HOME, real SQLite and the real Linux machine layer; Codex
 * is a fake executable on the fixture PATH that speaks the JSON-RPC subset
 * Canonfig uses, reads the real projected hooks.json the way Codex does, and
 * records every `config/batchWrite` it receives.
 */

const roots: Array<string> = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Mode = "answer" | "old" | "hang" | "broken";

interface Scenario {
  readonly mode: Mode;
  readonly hooksFile: string;
  /** Commands Codex already trusts. */
  readonly trusted: ReadonlyArray<string>;
  /** Hooks from other sources Codex also lists. */
  readonly foreign: ReadonlyArray<{ readonly command: string; readonly sourcePath: string }>;
  readonly record: string;
}

// The fake reads its scenario from the file beside it, so it needs nothing from
// the environment Canonfig starts it with.
const FAKE_CODEX = String.raw`
const { createHash } = require("node:crypto");
const { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const scenario = JSON.parse(readFileSync(join(__dirname, "scenario.json"), "utf8"));
// Rename into place so the pid file never exists empty: the test treats its
// existence as "started", and a kill between create and write would read pid 0.
writeFileSync(scenario.record + ".pid.tmp", String(process.pid));
renameSync(scenario.record + ".pid.tmp", scenario.record + ".pid");
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const hash = (command) => "sha256:" + createHash("sha256").update(command).digest("hex");
const hook = (key, command, sourcePath) => ({
  key, eventName: "stop", handlerType: "command", command, async: false, matcher: ".*", timeoutSec: 5,
  sourcePath, source: "user", isManaged: false, enabled: true, displayOrder: 0,
  currentHash: hash(command), trustStatus: scenario.trusted.includes(command) ? "trusted" : "untrusted",
});
const listed = () => {
  const hooks = [];
  if (existsSync(scenario.hooksFile)) {
    const file = JSON.parse(readFileSync(scenario.hooksFile, "utf8"));
    for (const [event, groups] of Object.entries(file.hooks)) {
      groups.forEach((group, g) => group.hooks.forEach((handler, h) =>
        hooks.push(hook(scenario.hooksFile + ":" + event + ":" + g + ":" + h, handler.command, scenario.hooksFile))));
    }
  }
  scenario.foreign.forEach((entry, index) => hooks.push(hook(entry.sourcePath + ":stop:" + index + ":0", entry.command, entry.sourcePath)));
  return hooks;
};
let buffered = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffered += chunk;
  for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
    const message = JSON.parse(buffered.slice(0, newline));
    buffered = buffered.slice(newline + 1);
    if (message.method === "initialize") {
      send({ method: "remoteControl/status/changed", params: { status: "disabled" } });
      send({ id: message.id, result: { userAgent: "fake-codex" } });
    } else if (message.method === "hooks/list") {
      if (scenario.mode === "hang") continue;
      if (scenario.mode === "old") send({ id: message.id, error: { code: -32600, message: "Invalid request: unknown variant hooks/list" } });
      else if (scenario.mode === "broken") send({ id: message.id, result: { data: [{ cwd: message.params.cwds[0], hooks: [], warnings: [],
        errors: [{ path: scenario.hooksFile, message: "failed to parse hooks file: expected value at line 1" }] }] } });
      else send({ id: message.id, result: { data: [{ cwd: message.params.cwds[0], hooks: listed(), warnings: [], errors: [] }] } });
    } else if (message.method === "config/batchWrite") {
      appendFileSync(scenario.record, JSON.stringify(message.params) + "\n");
      send({ id: message.id, result: { status: "ok", version: "sha256:0", filePath: "config.toml", overriddenMetadata: null } });
    }
  }
});
`;

const write = (path: string, content: string, mode?: number) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  if (mode !== undefined) chmodSync(path, mode);
};

const fixture = (scenario: Pick<Scenario, "mode"> & Partial<Scenario>) => {
  const root = mkdtempSync(join(tmpdir(), "canonfig-codex-trust-"));
  roots.push(root);
  const home = join(root, "home");
  const folder = join(home, ".canonfig");
  // ~/.local/bin is searched before the npm folder beside the Node running the
  // tests, which may hold a real Codex.
  const bin = join(home, ".local", "bin");
  write(join(folder, "canonfig.jsonc"), `${JSON.stringify({
    version: 1,
    harnesses: ["codex"],
    hooks: [
      { id: "format", event: "after_tool", run: ["hooks/format.sh"], timeoutMs: 5000 },
      { id: "notify", event: "stop", run: ["hooks/format.sh"], timeoutMs: 5000 },
    ],
  }, undefined, 2)}\n`);
  write(join(folder, "hooks", "format.sh"), "#!/bin/sh\nexit 0\n", 0o755);
  write(join(bin, "codex"), `#!${process.execPath}\n${FAKE_CODEX}`, 0o755);
  const hooksFile = join(home, ".codex", "hooks.json");
  const record = join(root, "batch-writes.jsonl");
  write(join(bin, "scenario.json"), JSON.stringify({ trusted: [], foreign: [], hooksFile, record, ...scenario }));
  const environment = new Map([["HOME", home], ["PATH", join(root, "empty")], ["XDG_CACHE_HOME", join(home, ".cache")]]);
  const layer = Layer.merge(
    stateRepositoryLayer(join(folder, "state.sqlite")),
    linuxMachineStateLayer({
      environment: [...environment].map(([name, value]) => ({ name, value })),
      credentialDirectory: join(home, "credentials"),
    }),
  );
  const run = (mode: "plan" | "apply") =>
    synchronizeLocal(join(folder, "state.sqlite"), mode, {
      noBackup: false,
      environment: (name) => environment.get(name),
    }).pipe(Effect.provide(layer));
  const sync = (mode: "plan" | "apply") => Effect.runPromise(run(mode));
  const batchWrites = () => existsSync(record)
    ? readFileSync(record, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    : [];
  const projectedCommands = (): ReadonlyArray<string> => {
    const file = JSON.parse(readFileSync(hooksFile, "utf8"));
    return Object.values(file.hooks).flat().flatMap((group: { hooks: Array<{ command: string }> }) => group.hooks.map((hook) => hook.command));
  };
  const started = () => existsSync(`${record}.pid`);
  const pid = () => Number(readFileSync(`${record}.pid`, "utf8"));
  return { hooksFile, record, run, sync, batchWrites, projectedCommands, started, pid, rewrite: (next: Partial<Scenario>) =>
    write(join(bin, "scenario.json"), JSON.stringify({ trusted: [], foreign: [], hooksFile, record, ...scenario, ...next })) };
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe.skipIf(process.platform === "win32")("Codex hook trust", () => {
  it("trusts only the untrusted hooks Canonfig projected, and nothing once they are trusted", async () => {
    const value = fixture({ mode: "answer" });
    const result = await value.sync("apply");
    expect(result.outcome?.outcome).toBe("Converged");
    expect(result.warnings).toBeUndefined();
    const [first, ...rest] = value.projectedCommands();
    expect(rest).toHaveLength(1);
    expect(value.batchWrites()).toHaveLength(1);

    // Canonfig's commands elsewhere, and other commands in its own file, stay untrusted.
    value.rewrite({
      trusted: [first!],
      foreign: [
        { command: first!, sourcePath: join(dirname(value.hooksFile), "plugins", "hooks.json") },
        { command: "echo foreign", sourcePath: value.hooksFile },
      ],
    });
    rmSync(value.record);
    rmSync(`${value.record}.pid`);
    await value.sync("apply");
    expect(value.batchWrites()).toEqual([{
      edits: [{
        keyPath: "hooks.state",
        value: { [`${value.hooksFile}:Stop:0:0`]: { trusted_hash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u) } },
        mergeStrategy: "upsert",
      }],
      reloadUserConfig: true,
    }]);
    expect(rest[0]).toContain("--event stop");

    value.rewrite({ trusted: value.projectedCommands() });
    rmSync(value.record);
    await value.sync("apply");
    expect(value.batchWrites()).toEqual([]);
  });

  it("never starts Codex for a plan", async () => {
    const value = fixture({ mode: "answer" });
    const result = await value.sync("plan");
    expect(result.outcome).toBeUndefined();
    expect(value.started()).toBe(false);
  });

  it("warns without failing the run when Codex is too old to list hooks", async () => {
    const value = fixture({ mode: "old" });
    const result = await value.sync("apply");
    expect(result.outcome?.outcome).toBe("Converged");
    expect(result.warnings).toEqual([
      "Canonfig could not ask Codex to trust its hooks (hooks/list failed: Invalid request: unknown variant hooks/list), so Codex will not run them until you open Codex, run /hooks, and trust each Canonfig hook.",
    ]);
    expect(value.batchWrites()).toEqual([]);
  });

  it("warns when Codex cannot load the projected hooks.json", async () => {
    const value = fixture({ mode: "broken" });
    const result = await value.sync("apply");
    expect(result.outcome?.outcome).toBe("Converged");
    expect(result.warnings?.[0]).toContain(`Codex could not load ${value.hooksFile}: failed to parse hooks file`);
    expect(value.batchWrites()).toEqual([]);
  });

  it("stops a Codex that never answers and warns", async () => {
    const value = fixture({ mode: "hang" });
    const result = await value.sync("apply");
    expect(result.outcome?.outcome).toBe("Converged");
    expect(result.warnings?.[0]).toContain("Codex did not answer hooks/list within 5 s");
    expect(alive(value.pid())).toBe(false);
  });

  it("waits for Codex to exit when the run is interrupted", async () => {
    const value = fixture({ mode: "hang" });
    const fiber = Effect.runFork(value.run("apply"));
    // The fake writes its pid as it starts; poll for it rather than guess a delay.
    for (const deadline = Date.now() + 20_000; !value.started() && Date.now() < deadline;) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(value.started()).toBe(true);
    const interruptedAt = Date.now();
    await Effect.runPromise(Fiber.interrupt(fiber));
    // Interruption stops Codex at once instead of waiting out its request
    // timeout, and returns only after Codex is gone, so it cannot write
    // config.toml after the run lock is released.
    expect(Date.now() - interruptedAt).toBeLessThan(CODEX_REQUEST_TIMEOUT_MILLISECONDS);
    expect(alive(value.pid())).toBe(false);
  });
});
