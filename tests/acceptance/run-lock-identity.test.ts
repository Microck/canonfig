import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect, Fiber } from "effect";
import { expect, it } from "vitest";
import { MachineFilesystemError } from "../../src/machine/machine-state.errors.ts";
import { cacheSuccessfulProcessIdentity, darwinProcessIdentity, processIdentity } from "../../src/synchronization/process-identity.ts";
import { runLockHolder, runLockPath, withRunLock, withRunLockAfterWaiting } from "../../src/synchronization/run-lock.ts";

it("retries a transient process identity failure and caches only a success", async () => {
  let attempts = 0;
  const identity = cacheSuccessfulProcessIdentity(async () => {
    attempts++;
    return attempts === 1 ? undefined : "stable-start-identity";
  });
  expect(await identity()).toBeUndefined();
  expect(await identity()).toBe("stable-start-identity");
  expect(await identity()).toBe("stable-start-identity");
  expect(attempts).toBe(2);
});

it("uses a stable macOS boot UUID rather than wall-clock-derived boot time", async () => {
  const uuid = "12345678-1234-5678-9012-123456789ABC";
  let clock = "before adjustment";
  const requested: string[] = [];
  const run = async (_file: string, args: string[]) => {
    requested.push(args.join(" "));
    if (args.includes("kern.boottime")) return clock;
    return args.includes("kern.bootsessionuuid") ? uuid : "Mon Oct 19 12:00:00 2026";
  };
  const before = await darwinProcessIdentity(42, run);
  clock = "after adjustment";
  expect(await darwinProcessIdentity(42, run)).toBe(before);
  expect(before).toContain(uuid.toLowerCase());
  expect(requested.some((args) => args.includes("kern.boottime"))).toBe(false);
  expect(await darwinProcessIdentity(42, async () => "invalid")).toBeUndefined();
});

it.skipIf(process.platform !== "darwin")("reads a live macOS process with a UUID boot identity", async () => {
  const first = await processIdentity(process.pid);
  expect(first).toMatch(/^darwin:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:/u);
  expect(await processIdentity(process.pid)).toBe(first);
});

it.skipIf(process.platform === "win32")("rejects symlinks and non-regular files at the run lock path instead of busy-looping", async () => {
  const root = await mkdtemp(join(tmpdir(), "canonfig-run-lock-symlink-"));
  const statePath = join(root, "state.sqlite");
  const lockPath = runLockPath(statePath);
  try {
    await symlink(join(root, "does-not-exist"), lockPath);
    const danglingFailure = await Effect.runPromise(
      Effect.flip(withRunLock(statePath, "sync", Effect.succeed("ran"))),
    );
    expect(danglingFailure).toBeInstanceOf(MachineFilesystemError);
    expect(danglingFailure.message).toContain("symbolic link");
    expect(await Effect.runPromise(runLockHolder(statePath))).toBeUndefined();
    await rm(lockPath);

    const external = join(root, "outside.txt");
    await writeFile(external, "keep intact");
    await symlink(external, lockPath);
    const liveFailure = await Effect.runPromise(
      Effect.flip(withRunLock(statePath, "sync", Effect.succeed("ran"))),
    );
    expect(liveFailure).toBeInstanceOf(MachineFilesystemError);
    expect(liveFailure.message).toContain("symbolic link");
    expect(await readFile(external, "utf8")).toBe("keep intact");
    await rm(lockPath);

    await mkdir(lockPath);
    const directoryFailure = await Effect.runPromise(
      Effect.flip(withRunLock(statePath, "sync", Effect.succeed("ran"))),
    );
    expect(directoryFailure).toBeInstanceOf(MachineFilesystemError);
    expect(directoryFailure.message).toContain("not a regular file");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("waits until another process releases the lock, the time runs out or the caller stops", async () => {
  const root = await mkdtemp(join(tmpdir(), "canonfig-run-lock-wait-"));
  const statePath = join(root, "state.sqlite");
  const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const waits: Array<number | undefined> = [];
  let waitStarted = () => {};
  const run = (milliseconds: number) => withRunLockAfterWaiting(statePath, "sync", Effect.succeed("ran"), milliseconds, ({ pid }) => {
    waits.push(pid);
    waitStarted();
  });
  try {
    const held = JSON.stringify({ pid: other.pid, operation: "sync --apply", since: new Date().toISOString(), token: "other" });
    await writeFile(runLockPath(statePath), held);
    expect(await Effect.runPromise(Effect.flip(run(100)))).toMatchObject({ _tag: "RunLockHeldError", pid: other.pid });

    // Ctrl+C interrupts the command, which must not sit out the wait.
    const started = new Promise<void>((resolve) => { waitStarted = resolve; });
    const stopped = Effect.runFork(run(60_000));
    await started;
    const before = Date.now();
    await Effect.runPromise(Fiber.interrupt(stopped));
    expect(Date.now() - before).toBeLessThan(2_000);
    expect(await readFile(runLockPath(statePath), "utf8")).toBe(held);

    waits.length = 0;
    const waiting = Effect.runPromise(run(60_000));
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    await rm(runLockPath(statePath));
    expect(await waiting).toBe("ran");
    expect(waits).toEqual([other.pid]);
    expect(await Effect.runPromise(runLockHolder(statePath))).toBeUndefined();
    // A run that already holds the lock would otherwise wait for itself.
    expect(await Effect.runPromise(withRunLock(statePath, "outer", Effect.flip(run(60_000)))))
      .toMatchObject({ _tag: "RunLockHeldError", pid: process.pid });
  } finally {
    other.kill();
    await rm(root, { recursive: true, force: true });
  }
});

it("runs every sync that waited for the same process, one after another", async () => {
  const home = await mkdtemp(join(tmpdir(), "canonfig-run-lock-queue-"));
  const folder = join(home, ".canonfig");
  const statePath = join(folder, "state.sqlite");
  const log = join(home, "command.log");
  const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  try {
    await mkdir(folder);
    await writeFile(join(folder, "canonfig.jsonc"), '{"version":1,"harnesses":[]}');
    await writeFile(runLockPath(statePath), JSON.stringify({ pid: other.pid, operation: "sync --apply", since: new Date().toISOString(), token: "other" }));
    const env = { ...process.env, HOME: home, USERPROFILE: home, CANONFIG_LOCAL_CREDENTIAL_ROOT: join(home, "credentials"), CANONFIG_LOG_FILE: log };
    const syncs = Array.from({ length: 4 }, () => new Promise<string>((done) => {
      const child = spawn(process.execPath, ["--import", "tsx", resolve("src/runtime/main.ts"), "sync", "--apply", "--json"], { env });
      let output = "";
      child.stdout.on("data", (chunk) => { output += chunk; });
      child.stderr.on("data", (chunk) => { output += chunk; });
      child.on("close", (code) => done(code === 0 ? "ok" : output));
    }));
    // Every sync has started and met the held lock before it goes. One that did not wait would have failed by then.
    await expect.poll(() => readFile(log, "utf8").then((text) => text.split('"command.started"').length - 1, () => 0), { timeout: 30_000 }).toBe(4);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    await rm(runLockPath(statePath));
    expect(await Promise.all(syncs)).toEqual(["ok", "ok", "ok", "ok"]);
  } finally {
    other.kill();
    await rm(home, { recursive: true, force: true });
  }
}, 60_000);

it("never lets two processes hold the lock while they clean up after one that died", async () => {
  const root = await mkdtemp(join(tmpdir(), "canonfig-run-lock-stale-"));
  const statePath = join(root, "state.sqlite");
  // Holders take turns, and some leave a dead process's record behind. `wx` fails if two are ever inside together.
  const worker = `
    import { appendFileSync, rmSync, writeFileSync } from "node:fs";
    import { Effect } from "effect";
    import { runLockPath, withRunLock } from ${JSON.stringify(pathToFileURL(resolve("src/synchronization/run-lock.ts")).href)};
    const statePath = ${JSON.stringify(statePath)};
    const end = Date.now() + 5_000;
    while (Date.now() < end) {
      await Effect.runPromise(withRunLock(statePath, "test", Effect.promise(async () => {
        try { writeFileSync(statePath + ".inside", "", { flag: "wx" }); } catch { appendFileSync(statePath + ".log", "overlap "); return; }
        await new Promise((done) => setTimeout(done, 2));
        rmSync(statePath + ".inside");
        appendFileSync(statePath + ".log", "ran ");
        if (Math.random() < 0.4) writeFileSync(runLockPath(statePath), JSON.stringify({ pid: 4194303, operation: "dead", since: "", token: String(Math.random()) }));
      })).pipe(Effect.ignore));
      await new Promise((done) => setTimeout(done, 1));
    }`;
  const script = resolve(`tests/acceptance/.run-lock-worker-${process.pid}.mts`);
  try {
    await writeFile(script, worker);
    await Promise.all(Array.from({ length: 6 }, () => new Promise((done) =>
      spawn(process.execPath, ["--import", "tsx", script], { stdio: "ignore" }).on("close", done))));
    const events = (await readFile(`${statePath}.log`, "utf8")).trim().split(" ");
    expect(events.filter((event) => event === "ran").length).toBeGreaterThan(20);
    expect(events).not.toContain("overlap");
  } finally {
    await rm(script, { force: true });
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
