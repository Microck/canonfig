import { cacheSuccessfulProcessIdentity, processIdentity } from "./process-identity.ts";
import { randomUUID } from "node:crypto";
import { constants as filesystemConstants, lstatSync, readFileSync, unlinkSync, type Stats } from "node:fs";
import { lstat, open, unlink } from "node:fs/promises";

import { Effect, Option, Schema, type Scope } from "effect";

import type { BuildIdentity } from "../runtime/build-identity.ts";
import { MachineFilesystemError } from "../machine/machine-state.errors.ts";
import { RunLockHeldError } from "./synchronization.errors.ts";

/**
 * One process at a time may apply, recover or abandon a follower's run.
 *
 * The open-run row in the state database says a run exists, not whether its
 * owner is still alive. `recover` used to execute a run whose process was only
 * paused, record it Converged, and let the resumed owner rename its temporary
 * file over the result. The lock is an exclusively created file next to the
 * state database that records its owner's PID. A lock whose PID no longer
 * exists was left by a killed process and is taken over.
 */
export const runLockPath = (stateLocation: string): string => `${stateLocation}.run-lock`;

const LockRecord = Schema.Struct({
  pid: Schema.Int.check(Schema.isGreaterThan(0)),
  operation: Schema.String,
  since: Schema.String,
  token: Schema.String,
  processIdentity: Schema.optional(Schema.String),
  // Invalid diagnostic metadata must never make a live lock reclaimable.
  build: Schema.optional(Schema.Unknown),
});
type LockRecord = typeof LockRecord.Type;

/**
 * An empty or partial lock this young may still be being written by its
 * owner; an older one was left by a process killed while creating it.
 */
const unreadableLockGraceMilliseconds = 5_000;
const maxAcquireAttempts = 64;
const noFollowReadFlags = filesystemConstants.O_RDONLY | (filesystemConstants.O_NOFOLLOW ?? 0);

const ErrorWithCode = Schema.Struct({ code: Schema.String });

const errorCode = (cause: unknown): string | undefined =>
  Schema.is(ErrorWithCode)(cause) ? cause.code : undefined;

const decodeLockRecord = Schema.decodeUnknownOption(Schema.fromJsonString(LockRecord));

/** An empty, partial or foreign lock file is unreadable: handled by the caller. */
const parseRecord = (text: string): LockRecord | undefined =>
  Option.getOrUndefined(decodeLockRecord(text));

/** Signal 0 checks existence only. EPERM means it exists under another user. */
const processExists = (pid: number): boolean => {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return errorCode(cause) === "EPERM";
  }
};

type Holder =
  | { readonly state: "missing" }
  | { readonly state: "live"; readonly record?: LockRecord | undefined }
  | { readonly state: "stale"; readonly text: string };

const readRegularLockFile = async (path: string): Promise<{ readonly text: string; readonly modified: number } | undefined> => {
  let metadata: Stats;
  try {
    metadata = await lstat(path);
  } catch (cause) {
    if (errorCode(cause) === "ENOENT") return undefined;
    throw cause;
  }
  if (metadata.isSymbolicLink()) {
    throw new Error(`run lock path is a symbolic link; remove ${path} before retrying`);
  }
  if (!metadata.isFile()) {
    throw new Error(`run lock path is not a regular file; remove ${path} before retrying`);
  }
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, noFollowReadFlags);
  } catch (cause) {
    const code = errorCode(cause);
    if (code === "ENOENT") return undefined;
    if (code === "ELOOP") {
      throw new Error(`run lock path is a symbolic link; remove ${path} before retrying`);
    }
    throw cause;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new Error(`run lock path is not a regular file; remove ${path} before retrying`);
    }
    const text = await handle.readFile("utf8");
    return { text, modified: stats.mtimeMs };
  } finally {
    await handle.close();
  }
};

const inspectHolder = async (path: string): Promise<Holder> => {
  const existing = await readRegularLockFile(path);
  if (existing === undefined) return { state: "missing" };
  const { text, modified } = existing;
  const record = parseRecord(text);
  if (record === undefined) {
    return Date.now() - modified < unreadableLockGraceMilliseconds
      ? { state: "live" }
      : { state: "stale", text };
  }
  if (!processExists(record.pid)) return { state: "stale", text };
  if (record.processIdentity !== undefined) {
    const actual = await processIdentity(record.pid);
    if (actual !== undefined && actual !== record.processIdentity) return { state: "stale", text };
  }
  return { state: "live", record };
};

/**
 * Delete a lock left by a dead process, but only if it is still the one that was judged stale. Another process may
 * have replaced it since, so the check and the deletion must be one step for everyone who cleans up. A lock file
 * cannot guard its own cleanup, because its guard could be left behind too. SQLite's lock can: the operating system
 * drops it when a process ends. The guarded section is synchronous, so two callers in one process never wait on each other.
 * Its empty `.cleanup` file stays, since deleting it would let two processes lock different files.
 */
const removeStaleLock = async (path: string, staleText: string): Promise<void> => {
  // Commands that never meet a stale lock should not load SQLite.
  const { DatabaseSync } = await import("node:sqlite");
  const guard = new DatabaseSync(`${path}.cleanup`, { timeout: 5_000 });
  try {
    guard.exec("BEGIN EXCLUSIVE");
    // Only a dead process wrote this text and only this section deletes it, so it cannot change before the unlink.
    if (lstatSync(path).isFile() && readFileSync(path, "utf8") === staleText) unlinkSync(path);
  } catch (cause) {
    if (errorCode(cause) !== "ENOENT") throw cause;
  } finally {
    guard.close();
  }
};

const ownProcessIdentity = cacheSuccessfulProcessIdentity(() => processIdentity(process.pid));
interface LockOptions {
  readonly requireIdentity?: boolean;
  readonly build?: BuildIdentity;
}
const acquire = async (path: string, operation: string, options: LockOptions): Promise<LockRecord | RunLockHeldError> => {
  const identity = await ownProcessIdentity();
  if (options.requireIdentity && identity === undefined) throw new Error("The operating system could not verify this process start identity; the Source lease was not acquired");
  for (let attempt = 0; attempt < maxAcquireAttempts; attempt += 1) {
    const record: LockRecord = {
      pid: process.pid,
      operation,
      since: new Date().toISOString(),
      token: randomUUID(),
      processIdentity: identity,
      build: options.build,
    };
    try {
      const handle = await open(path, "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify(record));
        await handle.sync();
      } finally {
        await handle.close();
      }
      return record;
    } catch (cause) {
      if (errorCode(cause) !== "EEXIST") throw cause;
    }
    const holder = await inspectHolder(path);
    if (holder.state === "live") {
      return new RunLockHeldError({
        path,
        operation: holder.record?.operation,
        pid: holder.record?.pid,
        since: holder.record?.since,
      });
    }
    if (holder.state === "stale") await removeStaleLock(path, holder.text);
  }
  throw new Error(`could not acquire run lock after ${maxAcquireAttempts} attempts due to concurrent lock churn at ${path}`);
};

const release = async (path: string, token: string): Promise<void> => {
  const current = await readRegularLockFile(path).catch(() => undefined);
  if (current !== undefined && parseRecord(current.text)?.token === token) {
    await unlink(path).catch(() => undefined);
  }
};

/** The live process holding the run lock, if any. Read-only; never reclaims. */
export const runLockHolder = (
  stateLocation: string,
): Effect.Effect<Pick<LockRecord, "pid" | "operation" | "since" | "build"> | undefined> =>
  Effect.promise(() =>
    inspectHolder(runLockPath(stateLocation)).then(
      (holder) =>
        holder.state === "live" && holder.record !== undefined
          ? { pid: holder.record.pid, operation: holder.record.operation, since: holder.record.since, build: holder.record.build }
          : undefined,
      () => undefined,
    )
  );

const acquireEffect = (path: string, operation: string, options: LockOptions = {}) => Effect.tryPromise({
  try: () => acquire(path, operation, options),
  catch: (cause) => new MachineFilesystemError({
    operation: "acquire run lock", path,
    message: cause instanceof Error ? cause.message : String(cause),
  }),
}).pipe(Effect.flatMap((result) => result instanceof RunLockHeldError
  ? Effect.fail(result) : Effect.succeed(result)));

/** Hold the same cross-process lease until its owning scope closes. */
export const acquireRunLockScoped = (
  stateLocation: string, operation: string,
): Effect.Effect<void, RunLockHeldError | MachineFilesystemError, Scope.Scope> => {
  const path = runLockPath(stateLocation);
  return Effect.acquireRelease(acquireEffect(path, operation, { requireIdentity: true }),
    (record) => Effect.promise(() => release(path, record.token))).pipe(Effect.asVoid);
};

/** The slowest syncs seen on real machines took about nine minutes. */
export const syncLockWaitMilliseconds = 15 * 60 * 1_000;

/**
 * Run `effect` while holding the follower's run lock. Fails with
 * `RunLockHeldError`, before `effect` starts, when a live process holds it.
 */
export const withRunLock = <A, E, R>(
  stateLocation: string,
  operation: string,
  effect: Effect.Effect<A, E, R>,
  options?: LockOptions,
): Effect.Effect<A, E | RunLockHeldError | MachineFilesystemError, R> => {
  const path = runLockPath(stateLocation);
  return Effect.acquireUseRelease(
    acquireEffect(path, operation, options),
    () => effect,
    (record) => Effect.promise(() => release(path, record.token)),
  );
};

/**
 * `withRunLock` that waits its turn, up to `milliseconds`, while another process holds the lock. Only taking and
 * releasing the lock are protected from interruption, so Ctrl+C ends the wait at once.
 */
export const withRunLockAfterWaiting = <A, E, R>(
  stateLocation: string,
  operation: string,
  effect: Effect.Effect<A, E, R>,
  milliseconds: number,
  onWait?: (held: RunLockHeldError) => void,
): Effect.Effect<A, E | RunLockHeldError | MachineFilesystemError, R> => {
  const path = runLockPath(stateLocation);
  return Effect.uninterruptibleMask((restore) => Effect.gen(function*() {
    const deadline = Date.now() + milliseconds;
    let told = false;
    const take: Effect.Effect<LockRecord, RunLockHeldError | MachineFilesystemError> = acquireEffect(path, operation).pipe(
      Effect.catchTag("RunLockHeldError", (held) => {
        // A lock this process holds would never be released while it waits.
        if (held.pid === process.pid || Date.now() >= deadline) return Effect.fail(held);
        if (!told) onWait?.(held);
        told = true;
        return restore(Effect.sleep(500)).pipe(Effect.andThen(Effect.suspend(() => take)));
      }),
    );
    const record = yield* take;
    return yield* restore(effect).pipe(Effect.ensuring(Effect.promise(() => release(path, record.token))));
  }));
};
