import { diff3Merge, diffIndices } from "node-diff3";

import { authoringPathCollision } from "../domain/path-collision.ts";
import type { FolderFile } from "./folder.ts";

/**
 * Local changes: a machine's edits to published skills and instructions, kept
 * on top of each new published version. docs/adr/0005-local-changes.md holds
 * the storage format and the reasons.
 */

/** Files by path relative to the item, `/`-separated. */
export type ItemFiles = ReadonlyMap<string, FolderFile>;

export interface LocalChange {
  /** The published version the edit was made against. */
  readonly base: ItemFiles;
  readonly edited: ItemFiles;
}

/** A change as its folder in `local/changes/` holds it. */
export const storedFiles = (change: LocalChange | undefined): ItemFiles => new Map(change === undefined ? [] : [
  ...[...change.base].map(([path, file]) => [`base/${path}`, file] as const),
  ...[...change.edited].map(([path, file]) => [`edited/${path}`, file] as const),
]);

export type MergedChange =
  /** `landed`: the published version already contains the whole change. */
  | { readonly state: "merged" | "landed"; readonly files: ItemFiles }
  /** No safe result, so `files` is the machine's own version. `paths` names what to settle. */
  | { readonly state: "conflict"; readonly files: ItemFiles; readonly paths: ReadonlyArray<string> };

const sameBytes = (left: Uint8Array, right: Uint8Array): boolean => Buffer.from(left).equals(right);

const sameFile = (left: FolderFile | undefined, right: FolderFile | undefined): boolean =>
  left === undefined || right === undefined
    ? left === right
    : left.executable === right.executable && sameBytes(left.content, right.content);

export const sameFiles = (left: ItemFiles, right: ItemFiles): boolean =>
  left.size === right.size && [...left].every(([path, file]) => sameFile(file, right.get(path)));

/** Lines with their endings, so a merge keeps CRLF and a missing final newline as they were. */
const linesOf = (content: Uint8Array): Array<string> | undefined => {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content).match(/[^\n]*\n|[^\n]+$/gu) ?? [];
  } catch {
    return undefined;
  }
};

/** Both sides' changes to one text, or undefined when they touch the same lines or it is not text. */
export const mergeText = (base: Uint8Array, edited: Uint8Array, published: Uint8Array): Uint8Array | undefined => {
  const [from, ours, theirs] = [linesOf(base), linesOf(edited), linesOf(published)];
  if (from === undefined || ours === undefined || theirs === undefined) return undefined;
  const merged: Array<string> = [];
  for (const region of diff3Merge(ours, from, theirs, { excludeFalseConflicts: true })) {
    if (region.ok === undefined) return undefined;
    // Not spread as arguments: one region can hold more lines than a call may take.
    for (const line of region.ok) merged.push(line);
  }
  return new TextEncoder().encode(merged.join(""));
};

const mergeFile = (base: FolderFile | undefined, edited: FolderFile | undefined, published: FolderFile | undefined) => {
  if (sameFile(base, edited)) return { file: published };
  if (sameFile(base, published) || sameFile(edited, published)) return { file: edited };
  if (base === undefined || edited === undefined || published === undefined) return undefined;
  const content = mergeText(base.content, edited.content, published.content);
  if (content === undefined) return undefined;
  return { file: { content, executable: edited.executable === base.executable ? published.executable : edited.executable } };
};

/** `loads` says whether a merged item is still usable, such as a skill whose `SKILL.md` parses. */
export const mergeChange = (change: LocalChange, published: ItemFiles, loads: (files: ItemFiles) => boolean): MergedChange => {
  const files = new Map<string, FolderFile>();
  const conflicts: Array<string> = [];
  for (const path of new Set([...change.base.keys(), ...change.edited.keys(), ...published.keys()])) {
    const merged = mergeFile(change.base.get(path), change.edited.get(path), published.get(path));
    if (merged === undefined) conflicts.push(path);
    else if (merged.file !== undefined) files.set(path, merged.file);
  }
  // Each side can add a path that cannot exist next to the other's, such as `notes` and `notes/readme.md`.
  const collision = authoringPathCollision([...files.keys()]);
  if (collision !== undefined) conflicts.push(collision.path);
  // The Source removed the item, or two clean merges add up to something that does not load.
  if (conflicts.length === 0 && (published.size === 0 || !loads(files))) conflicts.push(...[...change.edited.keys()].slice(0, 1));
  if (conflicts.length > 0) return { state: "conflict", files: change.edited, paths: conflicts.sort() };
  return { state: sameFiles(files, published) ? "landed" : "merged", files };
};

/** The lines that differ, file by file: `-` as published, `+` on this machine. */
export const describeDifference = (published: ItemFiles, current: ItemFiles): string => {
  const output: Array<string> = [];
  for (const path of [...new Set([...published.keys(), ...current.keys()])].sort()) {
    const [from, to] = [published.get(path), current.get(path)];
    if (sameFile(from, to)) continue;
    output.push(path);
    const [before, after] = [from, to].map((file) => file === undefined ? [] : linesOf(file.content)?.map((line) => line.replace(/\r?\n$/u, "")));
    if (before === undefined || after === undefined) {
      output.push("(not text)");
      continue;
    }
    for (const { buffer1, buffer2 } of diffIndices(before, after)) {
      for (const line of before.slice(buffer1[0], buffer1[0] + buffer1[1])) output.push(`-${line}`);
      for (const line of after.slice(buffer2[0], buffer2[0] + buffer2[1])) output.push(`+${line}`);
    }
  }
  return output.join("\n");
};
