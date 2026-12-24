import { join } from "node:path";

import { Effect } from "effect";

import { readAuthoringItem, writeAuthoringItems, type AuthoringChange, type AuthoringTarget } from "./authoring.ts";
import { CanonicalFolderError, diskSource, loadCanonicalFolder, loadsFor, readItemFiles, readLocalChange, type AppliedLocalChange } from "./folder.ts";
import { describeDifference, mergeChange, type ItemFiles } from "./local-changes.ts";

/** What a person or agent can decide about a local change. docs/adr/0005-local-changes.md explains each. */
export type LocalChangeAction = "drop" | "keep" | "detach";

export interface LocalChangeEntry extends AppliedLocalChange {
  /** Published lines this machine leaves out (`-`) and lines it has instead (`+`). */
  readonly difference: string;
}

const failure = (path: string, message: string) => new CanonicalFolderError({ path, message });

/** `canonfig local changes`: every change on this machine, with how it differs from what the Source publishes. */
export const listLocalChanges = async (folder: string): Promise<ReadonlyArray<LocalChangeEntry>> => {
  const { changes } = await loadCanonicalFolder(folder);
  return Promise.all(changes.map(async (entry) => {
    const { published, current } = await versionsOf(folder, entry.item);
    return { ...entry, difference: describeDifference(published, current) };
  }));
};

/** An item as published and as this machine has it. */
const versionsOf = async (folder: string, item: string) => {
  const source = diskSource(folder);
  const [change, published] = await Promise.all([readLocalChange(source, item), publishedItem(folder, item)]);
  return { change, published, current: change === undefined ? published : mergeChange(change, published, loadsFor(item)).files };
};

const publishedItem = async (folder: string, item: string): Promise<ItemFiles> => {
  const source = diskSource(folder);
  if (item !== "instructions") return readItemFiles(source, join(folder, ...item.split("/")));
  const file = await source.file(join(folder, "AGENTS.md"));
  return new Map(file === undefined ? [] : [["AGENTS.md", file]]);
};

/**
 * `drop` goes back to the published version. `keep` settles a conflict: this machine's version stays, and only later
 * updates are merged into it. `detach` makes it a full copy of its own that gets no more updates.
 */
export const decideLocalChange = Effect.fn("LocalChanges.decide")(function*(target: AuthoringTarget, action: LocalChangeAction, item: string) {
  const { folder } = target;
  const { change, published, current } = yield* Effect.tryPromise({ try: () => versionsOf(folder, item), catch: (error) => failure(folder, String(error)) });
  if (change === undefined && action !== "detach") return yield* failure(item, `This machine has no local change to ${item}. 'canonfig local changes' lists them.`);
  const at = `changes/${item}`;
  const replace = (path: string, files: ReadonlyArray<readonly [string, ItemFiles]>) => readAuthoringItem(target, path).pipe(
    Effect.map((before): AuthoringChange => ({
      path, expectedDigest: before.digest,
      files: files.flatMap(([prefix, tree]) => [...tree].map(([name, file]) => ({ ...file, path: `${path}/${prefix}${name}` }))),
    })),
  );
  const writes: Array<AuthoringChange> = [];
  if (action === "drop") writes.push(yield* replace(at, []));
  if (action === "keep") {
    if (published.size === 0) return yield* failure(item, `The Source no longer publishes ${item}. Drop the change to remove it here, or detach it to keep it as this machine's own.`);
    writes.push(yield* replace(at, [["base/", published], ["edited/", current]]));
  }
  if (action === "detach") {
    if (item === "instructions") return yield* failure(item, "The global instructions cannot be detached. Text only this machine needs goes in local/AGENTS.md.");
    const own = yield* readAuthoringItem(target, item);
    if (own.digest !== null) return yield* failure(item, `This machine already has its own copy of ${item}, in local/${item}.`);
    if (current.size === 0) return yield* failure(item, `There is no published ${item} to copy.`);
    writes.push(yield* replace(item, [["", current]]));
    if (change !== undefined) writes.push(yield* replace(at, []));
  }
  yield* writeAuthoringItems(target, writes);
  return { item, action, next: "canonfig sync --apply" };
});
