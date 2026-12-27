import { randomUUID } from "node:crypto";
import { cp, lstat, readdir, readFile, rename, rm } from "node:fs/promises";
import { basename, join, sep } from "node:path";

import { Effect, Schema } from "effect";

import { ContentDigest } from "../domain/brand.ts";
import { localProjectionFollower, type AppliedResourceRecord, type SynchronizationOutcome } from "../domain/synchronization.ts";
import { isRuntimeArtifact } from "../domain/runtime-artifacts.ts";
import { parseTextComposition } from "../domain/text-composition.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import { sha256BytesHex, sha256Hex } from "../profile/profile-codec.ts";
import { StateRepository } from "../state/state-repository.service.ts";
import { managedNativeConfig, nativeConfigKeysDigest, parseNativeConfigDocument } from "../synchronization/config-codec.ts";
import { withRunLock } from "../synchronization/run-lock.ts";
import type { AuthoringTarget } from "./authoring.ts";
import { CanonicalFolderError } from "./folder.ts";
import { holdsItems } from "./plan.ts";
import { homeRelative } from "./shield-log.ts";

/**
 * Items the last sync left alone while it synced the rest: an edit it cannot
 * save, or something it can neither import nor write over. They wait for a
 * person or agent. docs/adr/0006-hold-one-item.md explains the rules.
 */
export interface HeldItem {
  /** Where the item is, `~/...` inside the home folder. */
  readonly path: string;
  readonly reason: string;
  /** Whether `drop` can put the synced version back. False when there is none, or the file also holds other text. */
  readonly droppable: boolean;
  /** Names what the last sync found here, so a decision is refused once a newer sync has found something else. */
  readonly digest: string;
}

const failure = (path: string, message: string) => new CanonicalFolderError({ path, message });

type ConfigRecord = Extract<AppliedResourceRecord, { readonly ownership: "ConfigKeys" }>;

/**
 * The digest of Canonfig's keys in a config file as they are now, as sync works it out. The file's other settings do
 * not count, nor does an MCP server Codex runs for itself. Undefined when none of the keys is left.
 */
const ownedKeysDigest = (record: ConfigRecord, text: string): string | undefined =>
  nativeConfigKeysDigest(record.configFormat, managedNativeConfig(record.resource, parseNativeConfigDocument(record.configFormat, text), record), record.ownedKeys);

/** Whether an item holds exactly what Canonfig last wrote again, permissions included, so there is nothing left to settle. */
export const matchesAppliedItem = async (absolute: string, record: AppliedResourceRecord): Promise<boolean> => {
  // The kind comes first: reading a pipe would wait for a writer.
  const isA = async (path: string, kind: "regular" | "directory", mode: number) => {
    const status = await lstat(path);
    return (kind === "directory" ? status.isDirectory() : status.isFile()) && (process.platform === "win32" || (status.mode & 0o7777) === mode);
  };
  if (record.ownership === "WholeFile" || record.ownership === "SourceSection") {
    if (!await isA(absolute, "regular", record.mode)) return false;
    const content = await readFile(absolute);
    if (record.ownership === "WholeFile") return sha256BytesHex(content) === record.digest;
    const composition = parseTextComposition(content);
    return composition.kind === "managed" && sha256BytesHex(new TextEncoder().encode(composition.source)) === record.digest;
  }
  if (record.ownership !== "DirectoryEntries") return false;
  const recorded = new Map(record.ownedFiles.flatMap((entry) => {
    const path = join(record.target, entry.path);
    return path === absolute || path.startsWith(absolute + sep) ? [[path, entry] as const] : [];
  }));
  const present: Array<string> = absolute === record.target ? [] : [absolute];
  const list = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (isRuntimeArtifact(entry.name, entry.isDirectory() ? "directory" : entry.isFile() ? "regular" : "special")) continue;
      present.push(join(directory, entry.name));
      if (entry.isDirectory()) await list(join(directory, entry.name));
    }
  };
  if ((await lstat(absolute)).isDirectory()) await list(absolute);
  if (recorded.size === 0 || present.length !== recorded.size) return false;
  if (absolute === record.target && !await isA(absolute, "directory", record.mode)) return false;
  for (const path of present) {
    const entry = recorded.get(path);
    if (entry === undefined || entry.objectKind === "symlink" || !await isA(path, entry.objectKind, entry.mode)) return false;
    if (entry.objectKind === "regular" && sha256BytesHex(await readFile(path)) !== entry.digest) return false;
  }
  return true;
};

/** The entry as it stands now. One that was moved away, fixed or dropped since the last sync no longer waits, though its outcome still names it. */
const current = async (entry: HeldEntry): Promise<ReadonlyArray<HeldEntry>> => {
  try {
    const status = await lstat(entry.absolute);
    if (entry.record?.ownership !== "ConfigKeys") {
      // One that cannot be compared, such as one with a file missing, was not put back.
      return entry.record !== undefined && await matchesAppliedItem(entry.absolute, entry.record).catch(() => false) ? [] : [entry];
    }
    if (!status.isFile()) return [{ ...entry, droppable: false, reason: "It is not a regular file. Put a regular file here, or remove it." }];
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return [];
    return [{ ...entry, droppable: false, reason: `It cannot be read: ${String(error)}` }];
  }
  try {
    const digest = ownedKeysDigest(entry.record, await readFile(entry.absolute, "utf8"));
    return digest === undefined || digest === entry.record.digest ? [] : [entry];
  } catch {
    // The parser's own message quotes the lines around the fault, and those can hold a credential.
    return [{ ...entry, droppable: false, reason: `It cannot be read as ${entry.record.configFormat.toUpperCase()}. Fix its syntax first.` }];
  }
};

interface HeldEntry extends HeldItem {
  readonly absolute: string;
  readonly record: AppliedResourceRecord | undefined;
}

const entriesOf = async (outcome: SynchronizationOutcome | undefined, applied: ReadonlyArray<AppliedResourceRecord>, home: string): Promise<ReadonlyArray<HeldEntry>> => {
  if (outcome?.outcome !== "FollowerDrift" && outcome?.outcome !== "HumanActionRequired" && outcome?.outcome !== "Failed") return [];
  const conflicts = outcome.outcome === "HumanActionRequired" ? [] : outcome.conflicts ?? [];
  const entries = [
    ...conflicts.map(({ resource, target, observedDigest }) => {
      const record = applied.find((candidate) => candidate.resource === resource);
      const shared = record?.ownership === "SourceSection";
      // A whole folder of items also holds the machine's own, and going back would take those away too.
      const folder = record !== undefined && target === record.target && holdsItems(resource);
      return { absolute: target, record, digest: observedDigest, droppable: !shared && !folder, reason: folder
        ? "Something in this folder was changed in a way sync cannot save, and it cannot tell which item."
        : shared
        ? "The Canonfig section of this file was changed in a way sync cannot save. Undo that part, or move it below the closing marker."
        : "It was changed on this machine in a way sync cannot save." };
    }),
    ...(outcome.actions ?? []).flatMap(({ target, reason }) => target === undefined ? [] : [{ absolute: target, record: undefined, digest: sha256Hex(reason), droppable: false, reason }]),
  ].map((entry) => ({ ...entry, path: homeRelative(entry.absolute, home) }));
  // Several outputs can wait in one file. The first entry says why.
  const unique = entries.filter((entry, index) => entries.findIndex(({ absolute }) => absolute === entry.absolute) === index);
  return (await Promise.all(unique.map(current))).flat();
};

const readHeld = Effect.fn("HeldItems.read")(function*() {
  const repository = yield* StateRepository;
  const follower = (yield* repository.getFollowerSynchronizationConfiguration())?.follower.id ?? localProjectionFollower;
  const last = yield* repository.latestCompletedRun(follower);
  const applied = yield* repository.loadAppliedResources(follower);
  const home = (yield* (yield* MachineState).userDirectories()).home.absolute;
  return { follower, entries: yield* Effect.promise(() => entriesOf(last?.outcome, applied, home)) };
});

export const listHeldItems = readHeld().pipe(Effect.map(({ entries }): ReadonlyArray<HeldItem> =>
  entries.map(({ path, reason, droppable, digest }) => ({ path, reason, droppable, digest }))));

/** Move to the backup folder. A rename keeps links and modes, and never leaves half an item in either place. */
const moveTo = async (path: string, destination: string): Promise<void> => {
  try {
    await rename(path, destination);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EXDEV")) throw error;
    // The backup folder is on another disk. From here on a failure can leave part of the item behind, so say where it all is.
    await cp(path, destination, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    await rm(path, { recursive: true }).catch((cause) => {
      throw failure(path, `It is complete in ${destination}, but could not be removed here: ${String(cause)}. Remove what is left, then sync.`);
    });
  }
};

/**
 * `canonfig local changes drop <path>`: go back to the synced version of a held item. This machine's version is kept in
 * `.backups/held/`, and the next sync puts its own back.
 *
 * An item is moved there, and sync writes any item that is missing. A config file also holds the harness's settings,
 * and harnesses save it while they run, so it is copied and left alone. Recording this machine's values as known lets
 * the next sync replace them the way it replaces its own. If they change again before that, they are held again.
 */
export const dropHeldItem = (target: AuthoringTarget, path: string, reviewed?: string) => withRunLock(target.statePath, "local changes", Effect.gen(function*() {
  const { entries, follower } = yield* readHeld();
  const entry = entries.find((candidate) => candidate.path === path || candidate.absolute === path);
  if (entry === undefined) return yield* failure(path, "This path is not held. 'canonfig local changes' lists what is.");
  if (reviewed !== undefined && reviewed !== entry.digest) return yield* failure(path, "A newer sync found something else here. Open it again to see it.");
  if (!entry.droppable) return yield* failure(path, `There is no synced version to go back to here. ${entry.reason}`);
  const { absolute, record } = entry;
  const directory = join(target.folder, ".backups", "held", `${new Date().toISOString().replace(/[:.]/gu, "-")}-${randomUUID().slice(0, 8)}`);
  const backup = join(directory, basename(absolute));
  const machine = yield* MachineState;
  // The machine layer keeps both private to this account, on Windows too.
  yield* machine.ensureDirectory({ path: yield* machine.normalizePath({ path: directory }), mode: 0o700 });
  if (record?.ownership !== "ConfigKeys") {
    yield* Effect.tryPromise({
      try: () => moveTo(absolute, backup),
      catch: (error) => error instanceof CanonicalFolderError ? error : failure(path, `Nothing was changed: ${String(error)}`),
    });
  } else {
    // One read serves both, so the values taken as known are always in the backup.
    const { text, digest } = yield* Effect.tryPromise({
      try: async () => {
        const text = await readFile(absolute, "utf8");
        return { text, digest: ownedKeysDigest(record, text) };
      },
      // A parser's message quotes lines of the file.
      catch: () => failure(path, "Nothing was changed: the file could not be read. Try again."),
    });
    yield* machine.atomicWrite({ path: yield* machine.normalizePath({ path: backup }), content: new TextEncoder().encode(text), mode: 0o600, noReplace: true });
    if (digest !== undefined) {
      yield* (yield* StateRepository).replaceAppliedResource(follower, { ...record, digest: Schema.decodeUnknownSync(ContentDigest)(digest) });
    }
  }
  return { item: entry.path, action: "drop" as const, backup, next: "canonfig sync --apply" };
}));
