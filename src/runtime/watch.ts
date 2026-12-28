import { type FSWatcher, lstatSync, statSync, watch } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";

import { Effect, Option, Schema } from "effect";

import { BuildIdentitySchema } from "../domain/identity.ts";
import { type GuiWatchStatus, WatchPass } from "../gui/contract/synchronization.ts";
import type { MachinePlatform } from "../machine/machine-state.types.ts";
import {
  NativeServiceConfigurationError,
  type NativeServiceError,
  NativeServiceManagerError,
  type NativeServiceManagerState,
  type NativeServiceMechanism,
  type NativeServiceName,
  NativeServiceVerificationError,
  nativeServiceHost,
  writeAtomically,
} from "../machine/native-service.ts";
import { AUTHORING_ENTRIES } from "../projection/folder.ts";
import { runLockHolder, syncLockWaitMilliseconds, withRunLockAfterWaiting } from "../synchronization/run-lock.ts";
import { type BuildIdentity, describeBuild } from "./build-identity.ts";

/*
 * Automatic local sync. `canonfig watch` runs `sync --apply --no-input` on a
 * Source or unenrolled machine each time its Canonical Folder changes, so an
 * edited AGENTS.md or a skill added to `skills/` reaches the harnesses without
 * a manual sync. `watch enable` hands the same command to the native user
 * service manager so it runs at login without a terminal.
 *
 * The watcher only decides when to sync. Each pass is the ordinary journaled
 * apply: drift, held items and Human Action Required are reported the same way
 * a scheduled run reports them, never forced.
 */

/**
 * The folder entries projection reads: the authoring allowlist plus `local/`.
 * Everything else under `~/.canonfig/` (state database, journals, backups,
 * reviews) is Canonfig's own bookkeeping, which a sync itself writes, so
 * watching it would trigger a pass after every pass.
 */
export const WATCHED_ENTRIES: ReadonlySet<string> = new Set([...AUTHORING_ENTRIES, "local"]);

/**
 * How long the folder must stay quiet before a pass. Editors save through
 * temporary files and installers write a skill file by file, so a pass waits
 * for the burst to end instead of projecting each half-written step.
 */
export const watchQuietMilliseconds = 500;

/**
 * A pass refused because another run holds the run lock (a manual sync, the
 * GUI, a scheduled job) may have read the folder before the change, so it is
 * tried once more after this delay. Real drift fails the same way; one retry
 * reports it once more and then waits for the next change.
 */
const conflictRetryMilliseconds = 10_000;


const watchRecordFile = "watch.json";

/** Record the latest pass beside the state database; one record, replaced each pass. */
export const recordWatchPass = (stateDirectory: string, pass: WatchPass): Effect.Effect<void, NativeServiceError> =>
  writeAtomically(join(stateDirectory, watchRecordFile), `${JSON.stringify(pass)}\n`);

/** The latest recorded pass, or undefined before the first one. A damaged record reads as absent. */
export const readWatchPass = (stateDirectory: string): Effect.Effect<WatchPass | undefined> =>
  Effect.promise(() =>
    readFile(join(stateDirectory, watchRecordFile), "utf8").then(
      (text) => Option.getOrUndefined(Schema.decodeUnknownOption(Schema.fromJsonString(WatchPass))(text)),
      () => undefined,
    )
  );

// Watch parents as well as install trees: an installer can create a missing
// skills directory or atomically replace a config file after startup.
const watchInstallPaths = (changed: (path: string) => void, fail: (error: Error) => void) => {
  const handles = new Map<string, FSWatcher>();
  const close = () => {
    for (const handle of handles.values()) handle.close();
    handles.clear();
  };
  const arm = (paths: readonly string[]) => {
    close();
    const parents = new Map<string, Set<string>>();
    const subscribe = (path: string, names?: Set<string>) => {
      const handle = watch(path, { recursive: !names }, (_, name) => {
        if (names && name !== null && !names.has(name)) return;
        const entry = name === null ? path : join(path, name);
        changed(entry);
        // Catch writes below a newly created or replaced root during the quiet window. A config file has no watcher of
        // its own, and rearming for one would miss installs while the other watchers are closed.
        if (!names || handles.get(path) !== handle) return;
        try {
          if (handles.has(entry) || lstatSync(entry, { throwIfNoEntry: false })?.isDirectory()) arm(paths);
        } catch (error) {
          fail(error instanceof Error ? error : new Error(String(error)));
        }
      });
      handle.on("error", (error) => {
        if ("code" in error && (error.code === "ENOENT" || error.code === "EPERM")) changed(path);
        else fail(error);
      });
      handles.set(path, handle);
    };
    try {
      for (const path of paths) {
        let child = path;
        while (dirname(child) !== child && !lstatSync(dirname(child), { throwIfNoEntry: false })) child = dirname(child);
        const parent = dirname(child);
        const names = parents.get(parent) ?? new Set<string>();
        names.add(basename(child));
        parents.set(parent, names);
        if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) subscribe(path);
      }
      for (const [parent, names] of parents) if (!handles.has(parent)) subscribe(parent, names);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        // A path vanished while arming. Its own name says nothing about what else moved, so report every root.
        for (const path of paths) changed(path);
        return;
      }
      close();
      throw error;
    }
  };
  return { arm, close };
};

/**
 * Run `pass` once at start and again after each quiet change to the watched
 * entries of `folder`, until `signal` aborts. Passes never overlap: a change
 * during a pass schedules the next one. An abort during a pass resolves only
 * once that pass finishes, so stopping never leaves a journaled run half done.
 *
 * Each watched directory gets its own recursive watcher, and the folder itself
 * a shallow one that sees top-level files and directories come and go. A
 * recursive watcher on the whole folder would also register every snapshot
 * under `.backups/`, which can exhaust the Linux inotify watch limit.
 *
 * With `installs`, `pass` also gets the paths that changed since the last pass
 * began, or undefined at start and on a retry, when it must check everything.
 * It returns undefined when those changes needed no check, which reports nothing.
 */
export const watchFolder = (
  folder: string,
  pass: (arm?: (paths: readonly string[]) => void, changes?: ReadonlySet<string>) => Promise<WatchPass | undefined>,
  report: (pass: WatchPass) => void,
  signal: AbortSignal,
  quietMilliseconds = watchQuietMilliseconds,
  installs?: readonly string[],
): Promise<void> =>
  new Promise((resolve, reject) => {
    const directories = new Map<string, FSWatcher>();
    let top: FSWatcher | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inflight: Promise<WatchPass | undefined> | undefined;
    let changes = new Set<string>();
    let pending = false;
    let retried = false;
    let stopped = false;

    const onAbort = () => {
      stop();
      void (inflight ?? Promise.resolve()).then(() => resolve(), () => resolve());
    };
    const stop = () => {
      stopped = true;
      signal.removeEventListener("abort", onAbort);
      clearTimeout(timer);
      timer = undefined;
      native?.close();
      top?.close();
      for (const watcher of directories.values()) watcher.close();
      directories.clear();
    };
    // Like an abort, a failure stops watching at once but settles only after
    // the running pass, which still uses the caller's services and journal.
    const fail = (error: Error) => {
      if (stopped) return;
      stop();
      void (inflight ?? Promise.resolve()).then(() => reject(error), () => reject(error));
    };
    // Once stopped (aborted or failed, including partway through startup),
    // nothing is armed or scheduled, so no pass can start after shutdown.
    const schedule = (delay: number) => {
      if (stopped) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        void fire();
      }, delay);
    };
    const changed = () => {
      retried = false;
      schedule(quietMilliseconds);
    };
    const native = installs && watchInstallPaths((path) => {
      changes.add(path);
      changed();
    }, fail);
    const fire = async () => {
      if (stopped) return;
      if (inflight !== undefined) {
        pending = true;
        return;
      }
      pending = false;
      const seen = changes.size > 0 ? changes : undefined;
      changes = new Set();
      let result: WatchPass | undefined;
      try {
        inflight = pass(native ? paths => { if (!stopped) native.arm(paths); } : undefined, seen);
        result = await inflight;
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
        return;
      } finally {
        inflight = undefined;
      }
      if (stopped) return;
      if (result !== undefined) report(result);
      if (timer !== undefined) return;
      if (pending) schedule(quietMilliseconds);
      else if (result?.outcome === "failed" && result.category === "conflict-or-drift" && !retried) {
        retried = true;
        schedule(conflictRetryMilliseconds);
      }
    };
    // (Re)watch one top-level directory. A directory that was replaced (an
    // installer renaming a staged tree into place) needs a new watcher, so an
    // existing one is always closed first.
    const watchDirectory = (name: string) => {
      if (stopped) return;
      directories.get(name)?.close();
      directories.delete(name);
      const path = join(folder, name);
      try {
        if (!statSync(path).isDirectory()) return;
      } catch {
        return;
      }
      let watcher: FSWatcher;
      try {
        watcher = watch(path, { recursive: true }, changed);
      } catch (error) {
        // Removed or replaced by a file since the check: the folder watcher sees that and rearms.
        if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return;
        fail(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      // A directory removed while watched errors on some platforms; the
      // folder watcher sees the removal and rearms, so only that is expected.
      watcher.on("error", (error) => {
        watcher.close();
        if (directories.get(name) === watcher) directories.delete(name);
        try {
          statSync(path);
        } catch {
          return;
        }
        fail(error);
      });
      directories.set(name, watcher);
    };

    if (signal.aborted) {
      resolve();
      return;
    }
    try {
      if (native && installs) native.arm(installs);
      else top = watch(folder, (_event, filename) => {
        // Some platforms omit the name; treat that as a change to everything.
        if (filename === null) {
          for (const name of WATCHED_ENTRIES) watchDirectory(name);
          changed();
          return;
        }
        if (!WATCHED_ENTRIES.has(filename)) return;
        watchDirectory(filename);
        changed();
      });
      top?.on("error", fail);
      if (!native) for (const name of WATCHED_ENTRIES) watchDirectory(name);
      if (stopped) return;
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    // Catch up on whatever changed while nothing was watching.
    schedule(native ? quietMilliseconds : 0);
  });

const watchServiceName: NativeServiceName = {
  stem: "canonfig-watch",
  launchdLabel: "dev.canonfig.watch",
  description: "Canonfig folder watcher",
  // Stopping lets the running pass finish, including installers it started.
  drainsOnStop: true,
};

export type WatchServiceState = GuiWatchStatus["state"];

export interface WatchServiceStatus {
  readonly state: WatchServiceState;
  readonly installedBuild: BuildIdentity;
  readonly runningBuild?: BuildIdentity | undefined;
  readonly platform: MachinePlatform;
  readonly mechanism: NativeServiceMechanism;
  readonly serviceName: string;
  readonly definitionPath?: string | undefined;
  readonly manager: NativeServiceManagerState;
  /** Manager lifecycle constraints for unattended operation. */
  readonly supportedModes: string;
  readonly logs: string;
  readonly detail: string;
  /** The latest pass any watcher on this machine recorded, foreground or supervised. */
  readonly lastPass?: WatchPass | undefined;
}

export interface WatchServiceOptions {
  readonly statePath: string;
  readonly platform?: MachinePlatform | undefined;
  readonly home?: string | undefined;
  readonly environment?: Readonly<Record<string, string | undefined>> | undefined;
  /** How long `enable` waits for the manager to report the watcher running. */
  readonly readinessTimeoutMilliseconds?: number | undefined;
}

// A long-lived GUI can also predate an in-place update. Reload the installed
// identity only when the file changes, leaving the watcher's own import intact.
const installedIdentity = Effect.tryPromise({
  try: async () => {
    const url = new URL(`./build-identity${extname(import.meta.url)}`, import.meta.url);
    const file = await stat(url, { bigint: true });
    url.search = `?${file.ino}-${file.ctimeNs}`;
    return Schema.decodeUnknownSync(BuildIdentitySchema)((await import(url.href)).buildIdentity);
  },
  catch: cause => new NativeServiceConfigurationError({
    operation: "identify the installed watcher",
    message: `Cannot read the installed Canonfig build. Check the installation before restarting the watcher. ${String(cause)}`,
  }),
});

export const watchService = (options: WatchServiceOptions) =>
  Effect.gen(function*() {
    const environment = options.environment ?? process.env;
    const stateDirectory = dirname(options.statePath);
    const host = yield* nativeServiceHost({
      platform: options.platform,
      home: options.home,
      environment,
      executableSearchPath: environment.PATH,
      label: "watch service",
      logPath: join(stateDirectory, "watch.log"),
    });
    const render = (installing = false) => host.render(watchServiceName, ["watch"], installing);
    const readinessTimeout = options.readinessTimeoutMilliseconds ?? 10_000;

    // A native stop can kill the entire process tree on Windows. Own the
    // apply lock before stopping so no pass can start between check and stop.
    const drain = <A>(change: Effect.Effect<A, NativeServiceError>) =>
      withRunLockAfterWaiting(options.statePath,
        "change the watch service", change, syncLockWaitMilliseconds);

    const status = Effect.fn("WatchService.status")(function*(): Effect.fn.Return<WatchServiceStatus, NativeServiceError> {
      const rendered = yield* render();
      const [manager, modes, lastPass, installedBuild, owner] = yield* Effect.all([
        host.manager.inspect(rendered),
        host.manager.supportedModes,
        readWatchPass(stateDirectory),
        installedIdentity,
        runLockHolder(join(stateDirectory, "watch")),
      ], { concurrency: "unbounded" });
      const logs = host.manager.logs(rendered);
      const runningBuild = manager.active && owner?.operation === "watch" && owner.pid === manager.pid
        ? Option.getOrUndefined(Schema.decodeUnknownOption(BuildIdentitySchema)(owner.build))
        : undefined;
      const base = {
        installedBuild, runningBuild,
        platform: host.platform,
        mechanism: rendered.mechanism,
        serviceName: rendered.serviceName,
        definitionPath: rendered.definitionPath,
        manager,
        supportedModes: modes.text,
        logs,
        lastPass,
      };
      if (!manager.installed) {
        return { ...base, state: "not-installed", detail: "changes apply when you run `canonfig sync --apply`; run `canonfig watch enable` to apply them automatically" };
      }
      if (host.platform === "windows" && (!manager.matches || !manager.enabled)) {
        const cause = !manager.matches ? "does not match this installation" : "is disabled";
        return {
          ...base, state: "drifted",
          detail: `${rendered.serviceName} is ${manager.state} and ${cause}. Check its action, account and logon trigger in Task Scheduler. Have an administrator restore the expected task or remove it before enabling the watcher again.`,
        };
      }
      if (!manager.matches) {
        return {
          ...base,
          state: "drifted",
          detail: `the installed ${rendered.mechanism} definition differs from what \`canonfig watch enable\` renders now (another Canonfig installation or a manual edit); run \`canonfig watch enable\` again`,
        };
      }
      if (!manager.active) {
        return { ...base, state: "not-running", detail: `the ${rendered.mechanism} is ${manager.state}; folder changes are not being applied. Logs: ${logs}` };
      }
      if (!runningBuild || runningBuild.packageVersion !== installedBuild.packageVersion || runningBuild.sourceDigest !== installedBuild.sourceDigest) {
        const running = runningBuild ? `runs ${describeBuild(runningBuild)}` : "has not reported its build";
        return {
          ...base, state: "refresh-required",
          detail: `The login watcher ${running}. Installed: ${describeBuild(installedBuild)}. Run \`canonfig watch enable\` to refresh it after the active sync finishes.`,
        };
      }
      return { ...base, state: "running", detail: `folder changes are applied automatically by the ${rendered.mechanism}; it ${modes.text}` };
    });

    const enable = Effect.fn("WatchService.enable")(function*() {
      const before = yield* status();
      if (before.state === "running") return { change: "unchanged" as const, status: before };
      if (before.platform === "windows" && before.state === "drifted") {
        return yield* new NativeServiceManagerError({ operation: "start the watch service task", message: before.detail });
      }
      const rendered = yield* render(true);
      const start = before.manager.installed && host.manager.startExisting
        ? host.manager.startExisting(rendered, before.manager.active)
        : host.manager.install(rendered);
      yield* (before.manager.active ? drain(start) : start);
      const deadline = Date.now() + readinessTimeout;
      let after = yield* status();
      while (after.state !== "running" && Date.now() < deadline) {
        yield* Effect.sleep(250);
        after = yield* status();
      }
      if (after.state !== "running") {
        return yield* new NativeServiceVerificationError({
          operation: "start the watch service",
          state: after.state,
          message: `Could not verify the installed watcher after ${readinessTimeout} ms. ${after.serviceName} is ${after.manager.state}. Inspect ${after.logs} for startup failures.`,
        });
      }
      return { change: before.manager.installed ? "updated" as const : "installed" as const, status: after };
    });

    const disable = Effect.fn("WatchService.disable")(function*() {
      const rendered = yield* render();
      const removed = yield* drain(host.manager.remove(rendered));
      return { change: removed ? "removed" as const : "unchanged" as const, serviceName: rendered.serviceName };
    });

    return { status, enable, disable };
  });
