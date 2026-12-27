import { join } from "node:path";

import { Effect } from "effect";

import { sha256Hex } from "../profile/profile-codec.ts";
import { withRunLock } from "../synchronization/run-lock.ts";
import { itemFrom, writeAuthoringItemsLocked, type AuthoringChange, type AuthoringTarget } from "./authoring.ts";
import { CanonicalFolderError, diskSource, loadCanonicalFolder, loadsFor, readItemFiles, readLocalChange, type AppliedLocalChange, type LoadedFolder } from "./folder.ts";
import { describeDifference, mergeChange, storedFiles, type ItemFiles } from "./local-changes.ts";

/** What a person or agent can decide about a local change. docs/adr/0005-local-changes.md explains each. */
export type LocalChangeAction = "drop" | "keep" | "detach";

export interface LocalChangeEntry extends AppliedLocalChange {
  /** Published lines this machine leaves out (`-`) and lines it has instead (`+`). */
  readonly difference: string;
  /** False once the Source has removed the item: there is no published version to go back to or build on. */
  readonly published: boolean;
  /** Names exactly the two versions compared here, so a decision made on them is refused once either changes. */
  readonly digest: string;
}

const failure = (path: string, message: string) => new CanonicalFolderError({ path, message });

/** `canonfig local changes`: every change on this machine, with how it differs from what the Source publishes. */
export const listLocalChanges = async (folder: string, loaded?: LoadedFolder): Promise<ReadonlyArray<LocalChangeEntry>> => {
  const { changes } = loaded ?? await loadCanonicalFolder(folder);
  return Promise.all(changes.map(async (entry) => {
    const { published, current, digest } = await versionsOf(folder, entry.item);
    return { ...entry, difference: describeDifference(published, current), published: published.size > 0, digest };
  }));
};

const below = (path: string, files: ItemFiles): ItemFiles => new Map([...files].map(([name, file]) => [`${path}/${name}`, file]));
const digestOf = (path: string, files: ItemFiles) => itemFrom(path, below(path, files)).digest;

/** An item as published and as this machine has it. */
const versionsOf = async (folder: string, item: string) => {
  const source = diskSource(folder);
  const [change, published] = await Promise.all([readLocalChange(source, item), publishedItem(folder, item)]);
  return {
    change, published,
    current: change === undefined ? published : mergeChange(change, published, loadsFor(item)).files,
    digest: sha256Hex(`${digestOf(`changes/${item}`, storedFiles(change))}\0${digestOf("changes/instructions", published)}`),
  };
};

const publishedItem = async (folder: string, item: string): Promise<ItemFiles> => {
  const source = diskSource(folder);
  if (item !== "instructions") return readItemFiles(source, join(folder, ...item.split("/")));
  const file = await source.file(join(folder, "AGENTS.md"));
  return new Map(file === undefined ? [] : [["AGENTS.md", file]]);
};

/** The write that turns `before`, as read, into `after`. It is refused if the folder no longer holds `before`. */
const replacing = (path: string, before: ItemFiles, after: ItemFiles): AuthoringChange =>
  ({ path, expectedDigest: digestOf(path, before), files: [...below(path, after)].map(([name, file]) => ({ ...file, path: name })) });

const decideLocked = Effect.fn("LocalChanges.decideLocked")(function*(target: AuthoringTarget, action: LocalChangeAction, item: string, reviewed: string | undefined) {
  const { folder } = target;
  const { change, published, current, digest } = yield* Effect.tryPromise({ try: () => versionsOf(folder, item), catch: (error) => failure(folder, String(error)) });
  if (change === undefined && action !== "detach") return yield* failure(item, `This machine has no local change to ${item}. 'canonfig local changes' lists them.`);
  if (reviewed !== undefined && reviewed !== digest) return yield* failure(item, `${item} changed since you opened it. Open it again to see both versions.`);
  const remove = replacing(`changes/${item}`, storedFiles(change), new Map());
  if (action === "drop") yield* writeAuthoringItemsLocked(target, [remove]);
  if (action === "keep") {
    if (published.size === 0) return yield* failure(item, `The Source no longer publishes ${item}. Drop the change to remove it here, or detach it to keep it as this machine's own.`);
    yield* writeAuthoringItemsLocked(target, [replacing(`changes/${item}`, storedFiles(change), storedFiles({ base: published, edited: current }))]);
  }
  if (action === "detach") {
    if (item === "instructions") return yield* failure(item, "The global instructions cannot be detached. Text only this machine needs goes in local/AGENTS.md.");
    const own = yield* Effect.tryPromise({ try: () => readItemFiles(diskSource(folder), join(folder, "local", ...item.split("/"))), catch: (error) => failure(folder, String(error)) });
    if (own.size > 0) return yield* failure(item, `This machine already has its own copy of ${item}, in local/${item}.`);
    if (current.size === 0) return yield* failure(item, `There is no published ${item} to copy.`);
    // Two writes, in this order: the copy wins over the change, so stopping between them loses nothing.
    yield* writeAuthoringItemsLocked(target, [replacing(item, own, current)]);
    if (change !== undefined) yield* writeAuthoringItemsLocked(target, [remove]);
  }
  return { item, action, next: "canonfig sync --apply" };
});

/**
 * `drop` goes back to the published version. `keep` settles a conflict: this machine's version stays, and only later
 * updates are merged into it. `detach` makes it a full copy of its own that gets no more updates. `reviewed` is the
 * digest of the listing the decision was made on. The lock keeps a sync from storing a newer edit in between.
 */
export const decideLocalChange = (target: AuthoringTarget, action: LocalChangeAction, item: string, reviewed?: string) =>
  withRunLock(target.statePath, "local changes", decideLocked(target, action, item, reviewed));
