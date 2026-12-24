import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { Schema } from "effect";
import { diffIndices } from "node-diff3";

import { ContentDigest, parseSurfaceResourceId, resourcesOwner, type ResourceId } from "../domain/brand.ts";
import { isRuntimeArtifact } from "../domain/runtime-artifacts.ts";
import type { AppliedResourceRecord, ObservedResourceState } from "../domain/synchronization.ts";
import { parseTextComposition } from "../domain/text-composition.ts";
import { asJson, canonicalJson, directoryEntriesDigest, sha256BytesHex, sha256Hex } from "../profile/profile-codec.ts";
import { itemFrom, type AuthoringChange } from "./authoring.ts";
import { diskSource, loadsFor, readItemFiles, readLocalChange, type FolderFile, type LoadedFolder } from "./folder.ts";
import { mergeChange, mergeText, sameFiles, storedFiles, type ItemFiles, type LocalChange } from "./local-changes.ts";

/**
 * Turns edits found in projected skills and instructions into local changes
 * during a Follower's sync. docs/adr/0005-local-changes.md holds the rules.
 */

interface ReadFile {
  readonly digest: string;
  /** Undefined on Windows, which has no executable bit. */
  readonly executable: boolean | undefined;
}

type StoredEdit =
  /** A file, by the digest of its Source text. */
  | ReadFile & { readonly kind: "file" }
  /** Skills by directory name, or "" for a surface that is one skill, with the files read. */
  | { readonly kind: "skills"; readonly skills: ReadonlyMap<string, ReadonlyMap<string, ReadFile>> };

/** Text and files this sync has read and stored, so the planner may write over them. */
export type StoredEdits = ReadonlyMap<ResourceId, StoredEdit>;

export interface LocalChangeCapture {
  /** Covers every captured byte, for the reviewed plan. Undefined when nothing changes. */
  readonly digest: string | undefined;
  /** Writes to `local/`, still to be made. */
  readonly changes: ReadonlyArray<AuthoringChange>;
  readonly stored: StoredEdits;
  /** Items whose edits this sync keeps, for the report. */
  readonly items: ReadonlyArray<string>;
}

/** An installer run inside a skill can leave a huge tree there. That is not an edit to keep, so it stays drift. */
const maximumEditedBytes = 16 * 1024 * 1024;
const maximumEditedFiles = 1000;

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();
const instructionsFile = "AGENTS.md";
const instructionsOf = (text: string | undefined): ItemFiles =>
  new Map(text === undefined ? [] : [[instructionsFile, { content: encoder.encode(text), executable: false }]]);

/**
 * Only plain files Canonfig can store unchanged. A link, an unreadable entry or a huge tree gives undefined, which
 * leaves the skill as drift. Every sync reads every projected skill here, so this reads them side by side and skips
 * the folder reader's per-file containment check: nothing below a real directory without links can lead outside it.
 */
const readProjectedSkill = async (directory: string): Promise<ItemFiles | undefined> => {
  const paths: Array<string> = [];
  const list = async (prefix: string): Promise<void> => {
    for (const entry of await readdir(join(directory, prefix), { withFileTypes: true })) {
      const path = `${prefix}${entry.name}`;
      if (isRuntimeArtifact(entry.name, entry.isDirectory() ? "directory" : entry.isFile() ? "regular" : "special")) continue;
      if (entry.isDirectory()) await list(`${path}/`);
      else if (entry.isFile() && paths.length < maximumEditedFiles) paths.push(path);
      else throw new Error(`${path} cannot be stored`);
    }
  };
  try {
    if (!(await lstat(directory)).isDirectory()) return undefined;
    await list("");
    const statuses = await Promise.all(paths.map((path) => lstat(join(directory, path))));
    // Checked before any content is read, so a huge skill costs no memory.
    if (statuses.reduce((total, { size }) => total + size, 0) > maximumEditedBytes) return undefined;
    return new Map(await Promise.all(paths.map(async (path, index) =>
      [path, { content: await readFile(join(directory, path)), executable: (statuses[index]!.mode & 0o100) !== 0 }] as const)));
  } catch {
    return undefined;
  }
};

const digestsOf = (files: ItemFiles): ReadonlyMap<string, string> =>
  new Map([...files].map(([path, file]) => [path, sha256BytesHex(file.content)]));

const sameDigests = (left: ReadonlyMap<string, string>, right: ReadonlyMap<string, string>): boolean =>
  left.size === right.size && [...left].every(([path, digest]) => right.get(path) === digest);

/** The regular files a directory record owns, by skill. */
const recordedSkills = (record: Extract<AppliedResourceRecord, { readonly ownership: "DirectoryEntries" }>, wholeSurface: boolean) => {
  const skills = new Map<string, Map<string, { readonly digest: string; readonly executable: boolean }>>();
  for (const file of record.ownedFiles) {
    if (file.objectKind !== "regular") continue;
    const slash = wholeSurface ? -1 : file.path.indexOf("/");
    if (!wholeSurface && slash < 0) continue;
    const name = wholeSurface ? "" : file.path.slice(0, slash);
    const files = skills.get(name) ?? new Map<string, { readonly digest: string; readonly executable: boolean }>();
    files.set(file.path.slice(slash + 1), file);
    skills.set(name, files);
  }
  return skills;
};

/** The published text and this machine's own text, which the rendered instructions hold in this order. */
interface InstructionTexts {
  readonly published: string | undefined;
  readonly local: string | undefined;
}

export interface InstructionEdit extends InstructionTexts {
  /** Text written after the published instructions. It belongs to this machine's own instructions. */
  readonly added: ReadonlyArray<string>;
}

const linesOf = (text: string): Array<string> => text.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
const withoutBlankEnds = (lines: ReadonlyArray<string>): ReadonlyArray<string> => {
  const filled = (line: string) => line.trim() !== "";
  const first = lines.findIndex(filled);
  return first < 0 ? [] : lines.slice(first, lines.reduce((last, line, index) => filled(line) ? index : last, first) + 1);
};
const bare = (line: string) => line.replace(/\r?\n$/u, "");

/**
 * An edit to a rendered instruction file, moved back to the texts it was
 * rendered from. Undefined when it touches text Canonfig generated itself, or
 * when `proven` is false and it touches this machine's own text: the text the
 * edit started from is unknown then, and `local/AGENTS.md` may be newer.
 */
export const instructionEdit = (rendered: string, found: string, texts: InstructionTexts, proven: boolean): InstructionEdit | undefined => {
  const before = linesOf(rendered);
  const after = linesOf(found);
  // Each text's place in the rendered file. Rendering drops only blank lines at its ends.
  const locate = (text: string | undefined, from: number) => {
    const lines = linesOf(text ?? "");
    const kept = withoutBlankEnds(lines);
    if (kept.length === 0) return { lines, start: from, end: from, offset: 0 };
    for (let start = from; start + kept.length <= before.length; start++) {
      if (kept.every((line, index) => bare(line) === bare(before[start + index]!))) {
        return { lines, start, end: start + kept.length, offset: lines.indexOf(kept[0]!) };
      }
    }
    return undefined;
  };
  const published = locate(texts.published, 0);
  const local = published && locate(texts.local, published.end);
  if (published === undefined || local === undefined) return undefined;
  const added: Array<string> = [];
  const edits = { published: [...published.lines], local: [...local.lines] };
  // From the end, so an earlier edit's line numbers stay right.
  for (const hunk of diffIndices(before.map(bare), after.map(bare)).reverse()) {
    const [start, length] = hunk.buffer1;
    const lines = after.slice(hunk.buffer2[0], hunk.buffer2[0] + hunk.buffer2[1]);
    const inside = (part: { readonly start: number; readonly end: number }, atEnd: boolean) =>
      part.end > part.start && start >= part.start && (length > 0 ? start + length <= part.end : atEnd ? start <= part.end : start < part.end);
    const apply = (name: "published" | "local", part: { readonly start: number; readonly offset: number }) => {
      const at = start - part.start + part.offset;
      const target = edits[name];
      if (at > 0 && at === target.length && !target[at - 1]!.endsWith("\n")) target[at - 1] += "\n";
      target.splice(at, length, ...lines.map((line) => line.endsWith("\n") ? line : `${line}\n`));
    };
    // Without proof, text at the published end may be an older published version's, not the machine's.
    if (inside(published, !proven)) apply("published", published);
    else if (inside(local, true)) {
      if (!proven) return undefined;
      apply("local", local);
    } else if (length > 0) return undefined;
    else if (start < published.start) return undefined;
    else added.unshift(withoutBlankEnds(lines).join(""));
  }
  const joined = (text: string | undefined, lines: ReadonlyArray<string>) => text === undefined ? undefined : lines.join("");
  return { published: joined(texts.published, edits.published), local: joined(texts.local, edits.local), added: added.filter((text) => text !== "") };
};

/**
 * Where the new change starts. The version on disk is right when the applied record proves it is what the edit was
 * made on. An older start is always safe, since text both sides have merges. With no start at all, every difference
 * is a conflict, so the machine keeps its version and nothing published is undone silently.
 */
const baseFor = (proven: boolean, published: ItemFiles, prior: { readonly change: LocalChange; readonly conflict: boolean } | undefined): ItemFiles =>
  proven && prior?.conflict !== true ? published : prior?.change.base ?? new Map<string, FolderFile>();

export interface CaptureInput {
  readonly folder: string;
  readonly platform: "linux" | "macos" | "windows";
  /** The folder as the last sync left it. */
  readonly previous: LoadedFolder;
  /** The published files this sync brings. */
  readonly mirror: ReadonlyMap<string, FolderFile>;
  readonly skills: ReadonlyArray<EditedSkill>;
  readonly instructions: ReadonlyArray<EditedInstructions>;
  /** The bytes `previous` renders for each surface in `instructions`. */
  readonly rendered: ReadonlyMap<ResourceId, Uint8Array>;
}

export interface EditedInstructions {
  readonly record: ResourceId;
  /** The digest Canonfig last wrote. */
  readonly recorded: string;
  /** The Source text now in the file, without the append-local text around it. */
  readonly found: string;
  readonly executable: boolean | undefined;
}

/** One harness's copy of a skill that no longer holds what Canonfig wrote. */
export interface EditedSkill {
  readonly record: ResourceId;
  readonly name: string;
  /** Its directory in the surface, or "" when the surface is the skill. */
  readonly key: string;
  readonly files: ItemFiles;
  /** The digests Canonfig last wrote. */
  readonly recorded: ReadonlyMap<string, string>;
}

/** Skills are byte for byte the folder's in every harness, so their files compare with the record directly. */
export const editedSkills = async (applied: ReadonlyArray<AppliedResourceRecord>, platform: CaptureInput["platform"]): Promise<ReadonlyArray<EditedSkill>> => {
  const edited: Array<EditedSkill> = [];
  for (const record of applied) {
    const surface = parseSurfaceResourceId(record.resource);
    if (surface === undefined || surface.harness === resourcesOwner || record.ownership !== "DirectoryEntries") continue;
    const wholeSurface = surface.surface.startsWith("skill.");
    if (!wholeSurface && surface.surface !== "skills") continue;
    const skills = [...recordedSkills(record, wholeSurface)];
    // A few at a time: quick for hundreds of skills, without holding them all open or in memory.
    for (let start = 0; start < skills.length; start += 8) {
      const found = await Promise.all(skills.slice(start, start + 8).map(async ([key, owned]): Promise<EditedSkill | undefined> => {
        const files = await readProjectedSkill(join(record.target, key));
        // A skill that is gone entirely is put back by the planner.
        if (files === undefined || files.size === 0) return undefined;
        const recorded = new Map([...owned].map(([path, file]) => [path, file.digest]));
        const sameBits = platform === "windows" || [...files].every(([path, file]) => file.executable === owned.get(path)?.executable);
        if (sameBits && sameDigests(digestsOf(files), recorded)) return undefined;
        return { record: record.resource, name: wholeSurface ? surface.surface.slice("skill.".length) : key, key, files, recorded };
      }));
      edited.push(...found.filter((copy) => copy !== undefined));
    }
  }
  return edited;
};

/** The projected instruction files that no longer hold what Canonfig wrote. */
export const editedInstructions = async (applied: ReadonlyArray<AppliedResourceRecord>, platform: CaptureInput["platform"]): Promise<ReadonlyArray<EditedInstructions>> => {
  const edited: Array<EditedInstructions> = [];
  for (const record of applied) {
    const surface = parseSurfaceResourceId(record.resource);
    if (surface === undefined || surface.harness === resourcesOwner || surface.surface !== "instructions") continue;
    if (record.ownership !== "WholeFile" && record.ownership !== "SourceSection") continue;
    try {
      const status = await lstat(record.target);
      if (!status.isFile()) continue;
      const content = await readFile(record.target);
      const composition = record.ownership === "SourceSection" ? parseTextComposition(content) : undefined;
      if (composition?.kind === "unmanaged") continue;
      const found = composition === undefined ? decoder.decode(content) : composition.source;
      if (sha256BytesHex(encoder.encode(found)) !== record.digest) {
        edited.push({ record: record.resource, found, recorded: record.digest, executable: platform === "windows" ? undefined : (status.mode & 0o100) !== 0 });
      }
    } catch {
      // Missing, damaged or not text: the planner reports what to do.
    }
  }
  return edited;
};

/** Find the edits. Nothing is written here. */
export const captureLocalChanges = async (input: CaptureInput): Promise<LocalChangeCapture> => {
  const changes: Array<AuthoringChange> = [];
  const items: Array<string> = [];
  const stored = new Map<ResourceId, StoredEdit>();
  const disk = diskSource(input.folder);
  const priorChanges = new Map(input.previous.changes.map((change) => [change.item, change.state]));

  /** `before` is what `files` was worked out from, so the write refuses if the folder has changed since that read. */
  const write = (path: string, before: ItemFiles, files: ItemFiles) => {
    const named = (from: ItemFiles) => new Map([...from].map(([name, entry]) => [path === instructionsFile ? name : `${path}/${name}`, entry]));
    changes.push({ path, expectedDigest: itemFrom(path, named(before)).digest, files: [...named(files)].map(([name, entry]) => ({ ...entry, path: name })) });
  };
  const priorOf = async (item: string) => {
    const change = await readLocalChange(disk, item);
    return change === undefined ? undefined : { change, conflict: priorChanges.get(item) === "conflict" };
  };
  const publishedNow = (item: string): ItemFiles => item === "instructions"
    ? new Map([...input.mirror].filter(([path]) => path === instructionsFile))
    : new Map([...input.mirror].flatMap(([path, file]) => path.startsWith(`${item}/`) ? [[path.slice(item.length + 1), file] as const] : []));
  /** Store `edited`, or remove a change that no longer does anything. */
  const store = (item: string, prior: LocalChange | undefined, change: LocalChange): void => {
    const landed = mergeChange(change, publishedNow(item), loadsFor(item)).state === "landed";
    if (landed && prior === undefined) return;
    write(`changes/${item}`, storedFiles(prior), landed ? new Map() : storedFiles(change));
  };

  const copies = new Map<string, Array<EditedSkill & { readonly proven: boolean }>>();
  for (const copy of input.skills) {
    const effective = input.previous.model.skills.find((skill) => skill.name === copy.name);
    // Generated skills, such as a translated command, have no folder of their own to change.
    if (effective === undefined) continue;
    // Windows has no executable bit, so an edit there cannot have changed one.
    const files: ItemFiles = input.platform !== "windows" ? copy.files
      : new Map([...copy.files].map(([path, file]) => [path, { ...file, executable: effective.files.find((known) => known.path === path)?.executable ?? false }]));
    const proven = sameDigests(digestsOf(new Map(effective.files.map((file) => [file.path, file]))), copy.recorded);
    copies.set(copy.name, [...copies.get(copy.name) ?? [], { ...copy, files, proven }]);
  }
  for (const [name, edited] of copies) {
    const item = `skills/${name}`;
    const loads = loadsFor(item);
    const effective: ItemFiles = new Map(input.previous.model.skills.find((skill) => skill.name === name)?.files.map((file) => [file.path, file]));
    const proven = edited.every((copy) => copy.proven);
    let files: ItemFiles | undefined = edited[0]!.files;
    for (const copy of edited.slice(1)) {
      if (sameFiles(files, copy.files)) continue;
      const merged = mergeChange({ base: proven ? effective : new Map(), edited: files }, copy.files, loads);
      files = merged.state === "conflict" ? undefined : merged.files;
      if (files === undefined) break;
    }
    if (files === undefined || !loads(files)) continue;
    // An earlier sync may have stored this edit and then failed before writing the harness folders.
    if (!sameFiles(files, effective)) {
      if (await disk.holdsEntries(join(input.folder, "local", ...item.split("/")))) {
        if (!proven) continue;
        write(item, effective, files);
      } else {
        const prior = await priorOf(item);
        const published = await readItemFiles(disk, join(input.folder, "skills", name));
        store(item, prior?.change, { base: baseFor(proven, published, prior), edited: files });
      }
      items.push(item);
    }
    for (const copy of edited) {
      const known = stored.get(copy.record);
      stored.set(copy.record, { kind: "skills", skills: new Map([...known?.kind === "skills" ? known.skills : [], [copy.key, new Map([...copy.files].map(([path, file]) =>
        [path, { digest: sha256BytesHex(file.content), executable: input.platform === "windows" ? undefined : file.executable }]))]]) });
    }
  }

  // Instructions: each harness renders them with text of its own around them.
  if (input.instructions.length > 0) {
    const prior = await priorOf("instructions");
    const publishedFile = await disk.file(join(input.folder, instructionsFile));
    const publishedText = publishedFile === undefined ? undefined : decoder.decode(publishedFile.content);
    const published = instructionsOf(publishedText);
    const effective = prior === undefined ? publishedText
      : decoder.decode(mergeChange(prior.change, published, () => true).files.get(instructionsFile)?.content ?? new Uint8Array());
    const localFile = await disk.file(join(input.folder, "local", instructionsFile));
    const local = localFile === undefined ? undefined : decoder.decode(localFile.content);
    const edits = input.instructions.flatMap((target) => {
      const bytes = input.rendered.get(target.record);
      if (bytes === undefined) return [];
      const proven = sha256BytesHex(bytes) === target.recorded;
      const edit = instructionEdit(decoder.decode(bytes), target.found, { published: effective, local }, proven);
      return edit === undefined ? [] : [{ ...target, edit, proven }];
    });
    /** Edits several harness copies made to one text, together; undefined when they disagree. */
    const combined = (base: string | undefined, versions: ReadonlyArray<string | undefined>): { readonly text: string | undefined } | undefined => {
      let result = base;
      for (const version of versions) {
        if (version === result || version === base || version === undefined) continue;
        if (result === base) {
          result = version;
          continue;
        }
        const merged = mergeText(encoder.encode(base ?? ""), encoder.encode(result ?? ""), encoder.encode(version));
        if (merged === undefined) return undefined;
        result = decoder.decode(merged);
      }
      return { text: result };
    };
    const nextPublished = combined(effective, edits.map(({ edit }) => edit.published));
    const nextLocal = combined(local, edits.map(({ edit }) => edit.local));
    if (edits.length > 0 && nextPublished !== undefined && nextLocal !== undefined) {
      const added = [...new Set(edits.flatMap(({ edit }) => edit.added))];
      let own = nextLocal.text;
      for (const block of added) {
        const before = own === undefined || own.trim() === "" ? "" : `${own.trimEnd()}\n\n`;
        own = `${before}${block.endsWith("\n") ? block : `${block}\n`}`;
      }
      if (nextPublished.text !== effective) {
        store("instructions", prior?.change, {
          base: baseFor(edits.every((edit) => edit.proven), published, prior), edited: instructionsOf(nextPublished.text),
        });
      }
      if (own !== local) write(instructionsFile, new Map(localFile === undefined ? [] : [[instructionsFile, localFile]]), instructionsOf(own));
      if (nextPublished.text !== effective || own !== local) items.push("instructions");
      for (const { record, found, executable } of edits) stored.set(record, { kind: "file", digest: sha256BytesHex(encoder.encode(found)), executable });
    }
  }

  // A change the Source has published itself would conflict with the Source's next edit to the same lines.
  for (const [item, state] of priorChanges) {
    if (state === "shadowed" || changes.some((change) => change.path === `changes/${item}`)) continue;
    const prior = await priorOf(item);
    if (prior === undefined) continue;
    if (mergeChange(prior.change, publishedNow(item), loadsFor(item)).state === "landed") write(`changes/${item}`, storedFiles(prior.change), new Map());
  }

  const digest = changes.length === 0 && stored.size === 0 ? undefined : sha256Hex(canonicalJson(asJson({
    changes: changes.map((change) => [change.path, change.files.map((file) => [file.path, sha256BytesHex(file.content), file.executable])]),
    stored: [...stored].map(([resource, edit]) => [resource, edit.kind === "file" ? edit.digest : [...edit.skills].map(([name, files]) => [name, [...files].map(([path, file]) => [path, file.digest, file.executable ?? null])])]),
  })));
  return { digest, changes, stored, items };
};

const sameRead = (read: ReadFile | undefined, observed: { readonly digest: string; readonly executable?: boolean | undefined }): boolean =>
  read !== undefined && read.digest === observed.digest && (read.executable === undefined || read.executable === (observed.executable ?? false));

/**
 * The applied record as it stands once an edit is stored: what is on disk is
 * known, so writing the merged version over it loses nothing. Undefined when
 * the target no longer holds exactly what was read. The run must then stop
 * before it stores anything, even if the target is back at what Canonfig last
 * wrote: the stored edit would undo that.
 */
export const acknowledgeStored = (
  record: AppliedResourceRecord,
  observed: ObservedResourceState,
  stored: StoredEdits,
): AppliedResourceRecord | undefined => {
  const edit = stored.get(record.resource);
  if (edit === undefined) return record;
  if (edit.kind === "file") {
    if (observed.state !== "present" || observed.objectKind !== "regular") return undefined;
    if (record.ownership !== "WholeFile" && record.ownership !== "SourceSection") return undefined;
    const digest = record.ownership === "SourceSection" && observed.textComposition?.kind === "managed" ? observed.textComposition.sourceDigest : observed.digest;
    if (!sameRead(edit, { digest, executable: observed.executable })) return undefined;
    return { ...record, digest: Schema.decodeUnknownSync(ContentDigest)(digest), executable: observed.executable, mode: observed.mode ?? record.mode };
  }
  if (observed.state !== "directory" || record.ownership !== "DirectoryEntries") return undefined;
  const belongs = (path: string, name: string) => name === "" || path === name || path.startsWith(`${name}/`);
  let owned = record.ownedFiles;
  for (const [name, read] of edit.skills) {
    const present = observed.files.flatMap((file) => "digest" in file && belongs(file.path, name) ? [file] : []);
    const files = present.filter((file) => file.objectKind !== "directory");
    if (files.length !== read.size || !files.every((file) =>
      file.objectKind === "regular" && sameRead(read.get(name === "" ? file.path : file.path.slice(name.length + 1)), file))) return undefined;
    owned = [
      ...owned.filter((file) => !belongs(file.path, name)),
      ...present.map((file) => ({
        path: file.path,
        digest: Schema.decodeUnknownSync(ContentDigest)(file.digest),
        executable: file.executable ?? false,
        mode: file.mode ?? (file.executable === true || file.objectKind === "directory" ? 0o700 : 0o600),
        objectKind: file.objectKind === "directory" ? "directory" as const : "regular" as const,
      })),
    ];
  }
  return { ...record, ownedFiles: owned, digest: directoryEntriesDigest(owned) };
};
