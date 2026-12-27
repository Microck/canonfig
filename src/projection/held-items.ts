import { randomUUID } from "node:crypto";
import { copyFile, cp, lstat, mkdir, readFile, rename, rm } from "node:fs/promises";
import { basename, join } from "node:path";

import { Effect } from "effect";

import { localProjectionFollower, type AppliedResourceRecord, type SynchronizationOutcome } from "../domain/synchronization.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import { StateRepository } from "../state/state-repository.service.ts";
import { editNativeConfigText, getNativeConfigPath, parseNativeConfigDocument } from "../synchronization/config-codec.ts";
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
}

const failure = (path: string, message: string) => new CanonicalFolderError({ path, message });

/** Config files hold other settings too, so only Canonfig's keys count as the item. */
const configKeysIn = async (record: Extract<AppliedResourceRecord, { readonly ownership: "ConfigKeys" }>): Promise<ReadonlyArray<string>> => {
  const document = parseNativeConfigDocument(record.configFormat, await readFile(record.target, "utf8"));
  return record.ownedKeys.filter((key) => getNativeConfigPath(document, key) !== undefined);
};

/** An item moved away or fixed since the last sync no longer waits, though its outcome still names it. */
const stillThere = async (path: string, record: AppliedResourceRecord | undefined): Promise<boolean> => {
  try {
    await lstat(path);
    return record?.ownership !== "ConfigKeys" || (await configKeysIn(record)).length > 0;
  } catch {
    return false;
  }
};

interface HeldEntry extends HeldItem {
  readonly absolute: string;
  readonly record: AppliedResourceRecord | undefined;
}

const entriesOf = async (outcome: SynchronizationOutcome | undefined, applied: ReadonlyArray<AppliedResourceRecord>, home: string): Promise<ReadonlyArray<HeldEntry>> => {
  if (outcome?.outcome !== "FollowerDrift" && outcome?.outcome !== "HumanActionRequired") return [];
  const conflicts = outcome.outcome === "FollowerDrift" ? outcome.conflicts : [];
  const entries = [
    ...conflicts.map(({ resource, target }) => {
      const record = applied.find((candidate) => candidate.resource === resource);
      const shared = record?.ownership === "SourceSection";
      // A whole folder of items also holds the machine's own, and going back would take those away too.
      const folder = record !== undefined && target === record.target && holdsItems(resource);
      return { absolute: target, record, droppable: !shared && !folder, reason: folder
        ? "Something in this folder was changed in a way sync cannot save, and it cannot tell which item."
        : shared
        ? "The Canonfig section of this file was changed in a way sync cannot save. Undo that part, or move it below the closing marker."
        : "It was changed on this machine in a way sync cannot save." };
    }),
    ...(outcome.actions ?? []).flatMap(({ target, reason }) => target === undefined ? [] : [{ absolute: target, record: undefined, droppable: false, reason }]),
  ].map((entry) => ({ ...entry, path: homeRelative(entry.absolute, home) }));
  // Several outputs can wait in one file. The first entry says why.
  const unique = entries.filter((entry, index) => entries.findIndex(({ absolute }) => absolute === entry.absolute) === index);
  const present = await Promise.all(unique.map((entry) => stillThere(entry.absolute, entry.record)));
  return unique.filter((_, index) => present[index]);
};

const readHeld = Effect.fn("HeldItems.read")(function*() {
  const repository = yield* StateRepository;
  const follower = (yield* repository.getFollowerSynchronizationConfiguration())?.follower.id ?? localProjectionFollower;
  const last = yield* repository.latestCompletedRun(follower);
  const applied = yield* repository.loadAppliedResources(follower);
  const home = (yield* (yield* MachineState).userDirectories()).home.absolute;
  return yield* Effect.promise(() => entriesOf(last?.outcome, applied, home));
});

export const listHeldItems = readHeld().pipe(Effect.map((entries): ReadonlyArray<HeldItem> =>
  entries.map(({ path, reason, droppable }) => ({ path, reason, droppable }))));

/** Move to the backup folder. A rename keeps links and modes, and never leaves half an item in either place. */
const moveTo = async (path: string, destination: string): Promise<void> => {
  try {
    await rename(path, destination);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EXDEV")) throw error;
    await cp(path, destination, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    await rm(path, { recursive: true });
  }
};

/**
 * `canonfig local changes drop <path>`: go back to the synced version of a held item. This machine's version moves to
 * `.backups/held/`, and the next sync puts its own back, as it does for any item that is missing.
 */
export const dropHeldItem = (target: AuthoringTarget, path: string) => withRunLock(target.statePath, "local changes", Effect.gen(function*() {
  const entry = (yield* readHeld()).find((candidate) => candidate.path === path || candidate.absolute === path);
  if (entry === undefined) return yield* failure(path, "This path is not held. 'canonfig local changes' lists what is.");
  if (!entry.droppable) return yield* failure(path, `There is no synced version to go back to here. ${entry.reason}`);
  const { absolute, record } = entry;
  const directory = join(target.folder, ".backups", "held", `${new Date().toISOString().replace(/[:.]/gu, "-")}-${randomUUID().slice(0, 8)}`);
  const backup = join(directory, basename(absolute));
  yield* Effect.tryPromise({
    try: async () => {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if (record?.ownership !== "ConfigKeys") await moveTo(absolute, backup);
      else await copyFile(absolute, backup);
    },
    catch: (error) => failure(path, `Nothing was changed: ${String(error)}`),
  });
  if (record?.ownership === "ConfigKeys") {
    const machine = yield* MachineState;
    const { mode, text } = yield* Effect.tryPromise({
      try: async () => ({
        mode: (await lstat(absolute)).mode & 0o777,
        text: editNativeConfigText(record.configFormat, await readFile(absolute, "utf8"), { removes: await configKeysIn(record), sets: [] }),
      }),
      catch: (error) => failure(path, `Nothing was changed: ${String(error)}`),
    });
    yield* machine.atomicWrite({ path: yield* machine.normalizePath({ path: absolute }), content: new TextEncoder().encode(text), mode });
  }
  return { item: entry.path, action: "drop" as const, backup, next: "canonfig sync --apply" };
}));
