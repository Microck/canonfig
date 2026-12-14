import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect, Fiber } from "effect";
import {
  assertNoUnfinishedRun,
  installation,
  parseVersion,
  run,
  selectManualRelease,
  update,
  updateDirectory,
  type Runner,
  type UpdateProgress,
} from "../../src/runtime/update/core.ts";
import { runUpdateCli } from "../../src/runtime/update/cli.ts";
import { runCancellablePromise } from "../../src/runtime/cancellable-promise.ts";
import { stateFormatVersion } from "../../src/state/state-schema.ts";

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "canonfig-update-")));
  roots.push(home);
  const prefix = join(home, "prefix");
  const packageAt = (base: string) => join(
    base,
    ...(process.platform === "win32" ? [] : ["lib"]),
    "node_modules",
    "@microck",
    "canonfig",
  );
  const root = packageAt(prefix);
  const npmCli = join(home, "npm", "bin", "npm-cli.js");
  const put = (where: string, version: string) => {
    mkdirSync(join(where, "dist", "runtime"), { recursive: true });
    writeFileSync(
      join(where, "package.json"),
      JSON.stringify({
        name: "@microck/canonfig",
        version,
        bin: { canonfig: "dist/runtime/main.js" },
        dependencies: {},
      }),
    );
    writeFileSync(join(where, "dist", "runtime", "main.js"), "// fixture only\n");
  };
  put(root, "4.2.0");
  mkdirSync(dirname(npmCli), { recursive: true });
  writeFileSync(npmCli, "// never executed\n");
  const calls: Array<readonly string[]> = [];
  const runner: Runner = async ({ args }) => {
    calls.push(args);
    if (args[1] === "root") return dirname(dirname(root));
    if (args[1] === "view") return '["4.2.0","4.2.1","4.2.2-beta.1"]';
    if (args[1] === "install") {
      const stage = args[args.indexOf("--prefix") + 1]!;
      put(packageAt(stage), "4.2.1");
      return "";
    }
    if (args[1] === "--version") return "4.2.1\n";
    if (args[1] === "update" && args[2] === "preflight") {
      return JSON.stringify({ status: "success", data: { version: "4.2.1", stateFormat: stateFormatVersion } });
    }
    return "update help\n";
  };
  return { home, prefix, root, npmCli, runner, calls, packageAt, put };
}

describe("canonfig update policy and package activation", () => {
  it("isolates npm config, credentials and Node injection from subprocesses", async () => {
    vi.stubEnv("NPM_CONFIG_REGISTRY", "https://invalid.example/");
    vi.stubEnv("NPM_TOKEN", "fixture-token");
    vi.stubEnv("NODE_AUTH_TOKEN", "fixture-auth");
    vi.stubEnv("NODE_OPTIONS", "--no-warnings");
    const text = await run({
      executable: process.execPath,
      args: [
        "-e",
        "console.log(JSON.stringify(Object.keys(process.env).filter(k=>/^npm_config_/i.test(k)||['NPM_TOKEN','NODE_AUTH_TOKEN','NODE_OPTIONS'].includes(k))))",
      ],
    });
    expect(text.trim()).toBe("[]");
  });

  it("selects stable same-major releases and ignores prereleases", () => {
    const versions = ["4.2.4", "4.2.6", "4.2.7-rc.1", "4.3.0", "5.0.0", "5.1.2", "5.1.1"];
    expect(selectManualRelease("4.2.5", versions)).toEqual({ candidate: "4.3.0", newMajor: "5.1.2" });
    expect(selectManualRelease("4.2.5", ["4.2.4", "4.1.9", "4.3.0-beta", "3.9.0"])).toEqual({
      candidate: "4.2.5",
      newMajor: null,
    });
    for (const invalid of ["latest", "v4.2.0", "4.2.0-beta", "04.2.0", "4.2.9007199254740992"]) {
      expect(() => parseVersion(invalid)).toThrow();
    }
  });

  it("refuses non-private, non-global and checkout installations", () => {
    const f = fixture();
    expect(installation(f.root, f.home).prefix).toBe(f.prefix);
    expect(() => installation(f.root, join(f.home, "prefix"))).toThrow();
    const local = join(f.home, "project", "node_modules", "@microck", "canonfig");
    f.put(local, "4.2.0");
    if (process.platform !== "win32") expect(() => installation(local, f.home)).toThrow();
  });

  it("previews without activation, then retains backup and persists progress phases on apply", async () => {
    const f = fixture();
    const preview = await update(f.root, false, "manual", {
      runner: f.runner,
      home: f.home,
      npmCli: f.npmCli,
    });
    expect(preview).toMatchObject({ current: "4.2.0", candidate: "4.2.1", status: "available" });
    expect(JSON.parse(readFileSync(join(f.root, "package.json"), "utf8")).version).toBe("4.2.0");

    const phases: UpdateProgress["phase"][] = [];
    const applied = await update(f.root, true, "manual", {
      runner: f.runner,
      home: f.home,
      npmCli: f.npmCli,
      onProgress: (progress) => {
        const persisted = JSON.parse(readFileSync(join(updateDirectory(f.root), "progress.json"), "utf8"));
        expect(persisted.phase).toBe(progress.phase);
        phases.push(progress.phase);
      },
    });
    expect(applied).toMatchObject({ current: "4.2.0", candidate: "4.2.1", status: "updated" });
    expect(phases).toEqual(["checking", "staging", "verifying", "activating", "complete"]);
    expect(JSON.parse(readFileSync(join(f.root, "package.json"), "utf8")).version).toBe("4.2.1");
    expect(existsSync(join(updateDirectory(f.root), "last-transaction.json"))).toBe(true);
    expect(existsSync(join(updateDirectory(f.root), "pending.json"))).toBe(false);
  });

  it("refuses activation when an incomplete sync run exists or state.sqlite is unreadable", async () => {
    const f = fixture();
    const stateDir = join(f.home, ".canonfig");
    mkdirSync(stateDir, { recursive: true });
    const statePath = join(stateDir, "state.sqlite");
    const db = new DatabaseSync(statePath);
    db.exec("CREATE TABLE incomplete_runs (run_id TEXT PRIMARY KEY, started_at TEXT NOT NULL)");
    db.prepare("INSERT INTO incomplete_runs (run_id, started_at) VALUES (?, ?)").run("run-1", "2026-12-01T00:00:00.000Z");
    db.close();
    expect(() => assertNoUnfinishedRun(statePath)).toThrow("unfinished sync");
    await expect(update(f.root, true, "manual", {
      runner: f.runner,
      home: f.home,
      npmCli: f.npmCli,
    })).rejects.toThrow("unfinished sync");

    // Corrupted state.sqlite also blocks activation
    writeFileSync(statePath, "not-a-sqlite-database");
    await expect(update(f.root, true, "manual", {
      runner: f.runner,
      home: f.home,
      npmCli: f.npmCli,
    })).rejects.toThrow();
  });

  it("keeps the old install after staging failure and rejects escaping staged dependencies", async () => {
    const f = fixture();
    const failingRunner: Runner = async (input, signal) => {
      if (input.args[1] === "install") throw new Error("Simulated download failure");
      return f.runner(input, signal);
    };
    await expect(update(f.root, true, "manual", {
      runner: failingRunner,
      home: f.home,
      npmCli: f.npmCli,
    })).rejects.toThrow("Simulated download failure");
    expect(JSON.parse(readFileSync(join(f.root, "package.json"), "utf8")).version).toBe("4.2.0");

    // Escaping dependency symlink outside staged directory is rejected
    const outside = join(f.home, "outside-dep");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "index.js"), "module.exports = {};\n");
    writeFileSync(join(outside, "package.json"), JSON.stringify({ name: "escape-dep", version: "1.0.0", main: "index.js" }));
    const escapingRunner: Runner = async (input, signal) => {
      if (input.args[1] === "install") {
        const stage = input.args[input.args.indexOf("--prefix") + 1]!;
        const stagedPkg = f.packageAt(stage);
        f.put(stagedPkg, "4.2.1");
        writeFileSync(
          join(stagedPkg, "package.json"),
          JSON.stringify({
            name: "@microck/canonfig",
            version: "4.2.1",
            bin: { canonfig: "dist/runtime/main.js" },
            dependencies: { "escape-dep": "1.0.0" },
          }),
        );
        mkdirSync(join(stagedPkg, "node_modules"), { recursive: true });
        symlinkSync(outside, join(stagedPkg, "node_modules", "escape-dep"), process.platform === "win32" ? "junction" : "dir");
        return "";
      }
      return f.runner(input, signal);
    };
    await expect(update(f.root, true, "manual", {
      runner: escapingRunner,
      home: f.home,
      npmCli: f.npmCli,
    })).rejects.toThrow("not self-contained");
    expect(JSON.parse(readFileSync(join(f.root, "package.json"), "utf8")).version).toBe("4.2.0");
  });

  it("rejects overlapping updates via updater.lock and cleans up after completion", async () => {
    const f = fixture();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const blockingRunner: Runner = async (input, signal) => {
      if (input.args[1] === "view") {
        entered.resolve();
        await release.promise;
      }
      return f.runner(input, signal);
    };
    const first = update(f.root, true, "manual", {
      runner: blockingRunner,
      home: f.home,
      npmCli: f.npmCli,
    });
    await entered.promise;
    await expect(update(f.root, true, "manual", {
      runner: f.runner,
      home: f.home,
      npmCli: f.npmCli,
    })).rejects.toThrow("Another Canonfig update is already running");
    release.resolve();
    expect((await first).status).toBe("updated");
  });

  it("emits the standard JSON envelope for help, status, preflight, and usage failures", async () => {
    const f = fixture();
    const runCaptured = async (args: string[]) => {
      let stdout = "";
      let stderr = "";
      let exitCode = 0;
      await runUpdateCli(args, f.root, {
        writeStdout: (t) => { stdout += t; },
        writeStderr: (t) => { stderr += t; },
        setExitCode: (c) => { exitCode = c; },
      });
      return { exitCode, stdout, stderr };
    };

    const help = await runCaptured(["--help", "--json"]);
    expect(help.exitCode).toBe(0);
    expect(JSON.parse(help.stdout)).toMatchObject({ status: "success", message: expect.stringContaining("canonfig update") });

    const preflight = await runCaptured(["preflight", "--json"]);
    expect(preflight.exitCode).toBe(0);
    expect(JSON.parse(preflight.stdout)).toMatchObject({
      status: "success",
      data: { stateFormat: stateFormatVersion },
    });

    const bad = await runCaptured(["enable", "--json"]);
    expect(bad.exitCode).toBe(2);
    expect(JSON.parse(bad.stderr)).toMatchObject({ status: "error", exitCode: 2 });
  });

  it("Effect interruption waits for an in-flight command to finish cleanup", async () => {
    let cleaned = false;
    const started = Promise.withResolvers<void>();
    const fiber = Effect.runFork(runCancellablePromise((signal) => new Promise<void>((_resolve, reject) => {
      started.resolve();
      signal.addEventListener("abort", () => {
        setTimeout(() => { cleaned = true; reject(new Error("aborted")); }, 30);
      });
    })));
    await started.promise;
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(cleaned).toBe(true);
  });
});
