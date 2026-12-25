import { lstat, readdir, readFile, realpath, rm } from "node:fs/promises";
import { join } from "node:path";

import { Effect, Schema } from "effect";
import { diffIndices } from "node-diff3";

import { ContentDigest, parseSurfaceResourceId, resourcesOwner, type ResourceId } from "../domain/brand.ts";
import { isRuntimeArtifact } from "../domain/runtime-artifacts.ts";
import type { AppliedResourceRecord, ObservedResourceState } from "../domain/synchronization.ts";
import { parseTextComposition } from "../domain/text-composition.ts";
import { asJson, canonicalJson, directoryEntriesDigest, sha256BytesHex, sha256Hex } from "../profile/profile-codec.ts";
import { itemFrom, type AuthoringChange } from "./authoring.ts";
import { CanonicalFolderError, diskSource, loadsFor, readItemFiles, readLocalChange, type FolderFile, type FolderSource, type LoadedFolder } from "./folder.ts";
import type { RootContext } from "./harness.ts";
import { mergeChange, mergeText, sameFiles, storedFiles, type ItemFiles, type LocalChange } from "./local-changes.ts";

/**
 * Brings edits found in projected skills and instructions back during sync: as
 * local changes on a Follower, and into the Canonical Folder itself on a
 * Source. docs/adr/0005-local-changes.md holds the rules.
 */

interface RecordedFile {
  readonly digest: string;
  readonly executable: boolean;
}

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

/** A link an installer put in place of a projected skill, with what it led to when sync read the skill through it. */
export interface SkillLink {
  readonly path: string;
  readonly target: string;
  readonly digest: string;
}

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
  /** Links to remove before the run writes the skills back in their place. */
  readonly links: ReadonlyArray<SkillLink>;
}

/** An installer run inside a skill can leave a huge tree there. That is not an edit to keep, so it stays drift. */
const maximumEditedBytes = 16 * 1024 * 1024;
const maximumEditedFiles = 1000;

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();
const instructionsFile = "AGENTS.md";
/** One of the folder's two instruction files, as an item's files and as text. */
const readInstructions = async (disk: FolderSource, path: string) => {
  const file = await disk.file(path);
  return { files: new Map(file === undefined ? [] : [[instructionsFile, file]]), text: file === undefined ? undefined : decoder.decode(file.content) };
};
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

const sameDigests = (left: ReadonlyMap<string, string>, right: ReadonlyMap<string, RecordedFile>): boolean =>
  left.size === right.size && [...left].every(([path, digest]) => right.get(path)?.digest === digest);

/** The regular files a directory record owns, by skill. */
const recordedSkills = (record: Extract<AppliedResourceRecord, { readonly ownership: "DirectoryEntries" }>, wholeSurface: boolean) => {
  const skills = new Map<string, Map<string, RecordedFile>>();
  for (const file of record.ownedFiles) {
    if (file.objectKind !== "regular") continue;
    const slash = wholeSurface ? -1 : file.path.indexOf("/");
    if (!wholeSurface && slash < 0) continue;
    const name = wholeSurface ? "" : file.path.slice(0, slash);
    const files = skills.get(name) ?? new Map<string, RecordedFile>();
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
  /** Links whose skill holds nothing new. */
  readonly links: ReadonlyArray<SkillLink>;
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
  /** What Canonfig last wrote. */
  readonly recorded: ReadonlyMap<string, RecordedFile>;
  /** Set when an installer put a link here. The files are the ones it leads to. */
  readonly link: SkillLink | undefined;
}

/**
 * An installer such as `npx skills add` can replace a projected skill with a link to its copy in `~/.agents/skills`.
 * This is that copy, or undefined for anything else.
 */
const linkedCopy = async (directory: string, name: string, context: RootContext): Promise<string | undefined> => {
  try {
    if (!(await lstat(directory)).isSymbolicLink()) return undefined;
    const target = await realpath(directory);
    return target === join(await realpath(join(context.home, ".agents", "skills")), name) ? target : undefined;
  } catch {
    return undefined;
  }
};

const filesDigest = (files: ItemFiles): string =>
  sha256Hex(canonicalJson(asJson([...files].map(([path, file]) => [path, sha256BytesHex(file.content), file.executable]).sort())));

/** Refuse if an installer has changed a link, or what it leads to, since the capture read it. */
export const checkSkillLinks = (links: ReadonlyArray<SkillLink>) => Effect.forEach(links, (link) => Effect.tryPromise({
  try: async () => {
    const isLink = (await lstat(link.path)).isSymbolicLink() && await realpath(link.path) === link.target;
    const files = isLink ? await readProjectedSkill(link.target) : undefined;
    if (files === undefined || filesDigest(files) !== link.digest) throw new Error("it no longer holds what sync read");
  },
  catch: (error) => new CanonicalFolderError({ path: link.path, message: `changed while sync was running; run sync again (${String(error)})` }),
}), { discard: true });

/** Remove the links a capture found, now that what they lead to is stored. */
export const removeSkillLinks = (links: ReadonlyArray<SkillLink>) => checkSkillLinks(links).pipe(
  Effect.andThen(Effect.tryPromise({
    try: () => Promise.all(links.map((link) => rm(link.path))),
    catch: (error) => new CanonicalFolderError({ path: links[0]!.path, message: `the link could not be removed: ${String(error)}` }),
  })),
);

/**
 * Skills are byte for byte the folder's in every harness, so their files compare with the record directly. `kept`
 * names the skills this machine keeps to itself with `exclusions.skills`; their edits stay where they are.
 */
export const editedSkills = async (applied: ReadonlyArray<AppliedResourceRecord>, context: RootContext, kept: ReadonlyArray<string>): Promise<Pick<CaptureInput, "skills" | "links">> => {
  const edited: Array<EditedSkill> = [];
  const links: Array<SkillLink> = [];
  for (const record of applied) {
    const surface = parseSurfaceResourceId(record.resource);
    if (surface === undefined || surface.harness === resourcesOwner || record.ownership !== "DirectoryEntries") continue;
    const wholeSurface = surface.surface.startsWith("skill.");
    if (!wholeSurface && surface.surface !== "skills") continue;
    const skills = [...recordedSkills(record, wholeSurface)];
    // A few at a time: quick for hundreds of skills, without holding them all open or in memory.
    for (let start = 0; start < skills.length; start += 8) {
      const found = await Promise.all(skills.slice(start, start + 8).map(async ([key, recorded]): Promise<EditedSkill | undefined> => {
        const directory = join(record.target, key);
        const name = wholeSurface ? surface.surface.slice("skill.".length) : key;
        if (kept.includes(name)) return undefined;
        const target = await linkedCopy(directory, name, context);
        const files = await readProjectedSkill(target ?? directory);
        // A skill that is gone entirely is put back by the planner.
        if (files === undefined || files.size === 0) return undefined;
        const link = target === undefined ? undefined : { path: directory, target, digest: filesDigest(files) };
        const sameBits = context.platform === "windows" || [...files].every(([path, file]) => file.executable === recorded.get(path)?.executable);
        if (sameBits && sameDigests(digestsOf(files), recorded)) {
          if (link !== undefined) links.push(link);
          return undefined;
        }
        return { record: record.resource, name, key, files, recorded, link };
      }));
      edited.push(...found.filter((copy) => copy !== undefined));
    }
  }
  return { skills: edited, links };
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

/** Several harness copies of one skill, each changed from `base`, as one version. Undefined when they disagree. */
const mergeCopies = (base: ItemFiles, versions: ReadonlyArray<ItemFiles>, loads: (files: ItemFiles) => boolean): ItemFiles | undefined => {
  let files = versions[0]!;
  for (const version of versions.slice(1)) {
    if (sameFiles(files, version)) continue;
    const merged = mergeChange({ base, edited: files }, version, loads);
    if (merged.state === "conflict") return undefined;
    files = merged.files;
  }
  return loads(files) ? files : undefined;
};

/**
 * Mark one harness copy of a skill as read, so the planner may write over exactly these files. A link is removed
 * instead, and the planner puts the skill back like any other that is missing.
 */
const markStored = (stored: Map<ResourceId, StoredEdit>, links: Array<SkillLink>, copy: EditedSkill, platform: CaptureInput["platform"]): void => {
  if (copy.link !== undefined) {
    links.push(copy.link);
    return;
  }
  const known = stored.get(copy.record);
  stored.set(copy.record, { kind: "skills", skills: new Map([...known?.kind === "skills" ? known.skills : [], [copy.key, new Map([...copy.files].map(([path, file]) =>
    [path, { digest: sha256BytesHex(file.content), executable: platform === "windows" ? undefined : file.executable }]))]]) });
};

const itemChange = (path: string, before: ItemFiles, files: ItemFiles): AuthoringChange => {
  const named = (from: ItemFiles) => new Map([...from].map(([name, entry]) => [path === instructionsFile ? name : `${path}/${name}`, entry]));
  return { path, expectedDigest: itemFrom(path, named(before)).digest, files: [...named(files)].map(([name, entry]) => ({ ...entry, path: name })) };
};

const captureDigest = (changes: ReadonlyArray<AuthoringChange>, stored: StoredEdits, links: ReadonlyArray<SkillLink>): string | undefined =>
  changes.length === 0 && stored.size === 0 && links.length === 0 ? undefined : sha256Hex(canonicalJson(asJson({
    links: links.map((link) => [link.path, link.target, link.digest]).sort(),
    changes: changes.map((change) => [change.path, change.files.map((file) => [file.path, sha256BytesHex(file.content), file.executable])]),
    stored: [...stored].map(([resource, edit]) => [resource, edit.kind === "file" ? edit.digest : [...edit.skills].map(([name, files]) => [name, [...files].map(([path, file]) => [path, file.digest, file.executable ?? null])])]),
  })));

/** Edits several harness copies made to one text, together; undefined when they disagree. */
const combineTexts = (base: string | undefined, versions: ReadonlyArray<string | undefined>): { readonly text: string | undefined } | undefined => {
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

/** What the edited instruction files say together, by the text each edit belongs to. */
const combineInstructions = (
  targets: ReadonlyArray<EditedInstructions>,
  rendered: ReadonlyMap<ResourceId, Uint8Array>,
  texts: InstructionTexts,
  onlyProven: boolean,
) => {
  const edits = targets.flatMap((target) => {
    const bytes = rendered.get(target.record);
    if (bytes === undefined) return [];
    const proven = sha256BytesHex(bytes) === target.recorded;
    if (onlyProven && !proven) return [];
    const edit = instructionEdit(decoder.decode(bytes), target.found, texts, proven);
    return edit === undefined ? [] : [{ ...target, edit, proven }];
  });
  const published = combineTexts(texts.published, edits.map(({ edit }) => edit.published));
  const local = combineTexts(texts.local, edits.map(({ edit }) => edit.local));
  if (edits.length === 0 || published === undefined || local === undefined) return undefined;
  return {
    published: published.text,
    local: local.text,
    added: [...new Set(edits.flatMap(({ edit }) => edit.added))],
    proven: edits.every((edit) => edit.proven),
    stored: edits.map(({ record, found, executable }) => [record, { kind: "file" as const, digest: sha256BytesHex(encoder.encode(found)), executable }] as const),
  };
};

const appendBlocks = (text: string | undefined, blocks: ReadonlyArray<string>): string | undefined => {
  let result = text;
  for (const block of blocks) {
    const before = result === undefined || result.trim() === "" ? "" : `${result.trimEnd()}\n\n`;
    result = `${before}${block.endsWith("\n") ? block : `${block}\n`}`;
  }
  return result;
};

/** Find the edits. Nothing is written here. */
export const captureLocalChanges = async (input: CaptureInput): Promise<LocalChangeCapture> => {
  const changes: Array<AuthoringChange> = [];
  const items: Array<string> = [];
  const links = [...input.links];
  const stored = new Map<ResourceId, StoredEdit>();
  const disk = diskSource(input.folder);
  const priorChanges = new Map(input.previous.changes.map((change) => [change.item, change.state]));

  /** `before` is what `files` was worked out from, so the write refuses if the folder has changed since that read. */
  const write = (path: string, before: ItemFiles, files: ItemFiles) => {
    changes.push(itemChange(path, before, files));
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
    const effective: ItemFiles = new Map(input.previous.model.skills.find((skill) => skill.name === name)?.files.map((file) => [file.path, file]));
    const proven = edited.every((copy) => copy.proven);
    const files = mergeCopies(proven ? effective : new Map(), edited.map((copy) => copy.files), loadsFor(item));
    if (files === undefined) continue;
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
    for (const copy of edited) markStored(stored, links, copy, input.platform);
  }

  // Instructions: each harness renders them with text of its own around them.
  if (input.instructions.length > 0) {
    const prior = await priorOf("instructions");
    const { text: publishedText } = await readInstructions(disk, join(input.folder, instructionsFile));
    const published = instructionsOf(publishedText);
    const effective = prior === undefined ? publishedText
      : decoder.decode(mergeChange(prior.change, published, () => true).files.get(instructionsFile)?.content ?? new Uint8Array());
    const local = await readInstructions(disk, join(input.folder, "local", instructionsFile));
    const combined = combineInstructions(input.instructions, input.rendered, { published: effective, local: local.text }, false);
    if (combined !== undefined) {
      const own = appendBlocks(combined.local, combined.added);
      if (combined.published !== effective) {
        store("instructions", prior?.change, { base: baseFor(combined.proven, published, prior), edited: instructionsOf(combined.published) });
      }
      if (own !== local.text) write(instructionsFile, local.files, instructionsOf(own));
      if (combined.published !== effective || own !== local.text) items.push("instructions");
      for (const [record, edit] of combined.stored) stored.set(record, edit);
    }
  }

  // A change the Source has published itself would conflict with the Source's next edit to the same lines.
  for (const [item, state] of priorChanges) {
    if (state === "shadowed" || changes.some((change) => change.path === `changes/${item}`)) continue;
    const prior = await priorOf(item);
    if (prior === undefined) continue;
    if (mergeChange(prior.change, publishedNow(item), loadsFor(item)).state === "landed") write(`changes/${item}`, storedFiles(prior.change), new Map());
  }

  return { digest: captureDigest(changes, stored, links), changes, stored, items, links };
};

export interface SourceEditCapture {
  /** Covers every captured byte, for the reviewed plan. */
  readonly digest: string;
  /** Writes to the Canonical Folder. */
  readonly changes: ReadonlyArray<AuthoringChange>;
  /** Writes to `local/`, for text this machine added on top of its own folder. */
  readonly localChanges: ReadonlyArray<AuthoringChange>;
  readonly stored: StoredEdits;
  readonly links: ReadonlyArray<SkillLink>;
  /** What was edited, and the harness surfaces it was found in. */
  readonly items: ReadonlyArray<{ readonly item: string; readonly records: ReadonlyArray<ResourceId> }>;
}

/**
 * One harness copy's edit, on top of the folder's skill as it is now. The folder can have changed since the last sync
 * too, and only digests of that sync are left, so each file must have changed on one side only.
 */
const ontoFolder = (copy: EditedSkill, folder: ItemFiles, windows: boolean): ItemFiles | undefined => {
  const version = (digest: string, executable: boolean) => windows ? digest : `${digest} ${executable}`;
  const versionOf = (file: FolderFile | undefined) => file && version(sha256BytesHex(file.content), file.executable);
  const files = new Map<string, FolderFile>();
  for (const path of new Set([...copy.recorded.keys(), ...copy.files.keys(), ...folder.keys()])) {
    const recorded = copy.recorded.get(path);
    const before = recorded && version(recorded.digest, recorded.executable);
    const found = versionOf(copy.files.get(path));
    const current = versionOf(folder.get(path));
    if (found !== before && current !== before && found !== current) return undefined;
    const file = (found === before ? folder : copy.files).get(path);
    // Windows has no executable bit, so an edit there cannot have changed one.
    if (file !== undefined) files.set(path, windows ? { ...file, executable: folder.get(path)?.executable ?? false } : file);
  }
  return files;
};

/** Find the edits on a machine that owns its folder: there they are ordinary unpublished changes. Nothing is written here. */
export const captureSourceEdits = async (input: Omit<CaptureInput, "previous" | "mirror"> & { readonly loaded: LoadedFolder }): Promise<SourceEditCapture | undefined> => {
  const changes: Array<AuthoringChange> = [];
  const localChanges: Array<AuthoringChange> = [];
  const items: Array<SourceEditCapture["items"][number]> = [];
  const links = [...input.links];
  const stored = new Map<ResourceId, StoredEdit>();
  const disk = diskSource(input.folder);
  // What a former Follower still has in `local/changes` is merged into the loaded items, so it must not be written back.
  const changed = new Set(input.loaded.changes.map((change) => change.item));

  for (const name of new Set(input.skills.map((copy) => copy.name))) {
    const item = `skills/${name}`;
    const skill = input.loaded.model.skills.find((candidate) => candidate.name === name);
    // Generated skills, such as a translated command, have no folder of their own to change.
    if (skill === undefined || changed.has(item)) continue;
    const folder: ItemFiles = new Map(skill.files.map((file) => [file.path, file]));
    const copies = input.skills.filter((copy) => copy.name === name);
    const versions = copies.map((copy) => ontoFolder(copy, folder, input.platform === "windows"));
    const files = versions.every((version) => version !== undefined) ? mergeCopies(folder, versions, loadsFor(item)) : undefined;
    if (files === undefined) continue;
    if (!sameFiles(files, folder)) {
      const local = await disk.holdsEntries(join(input.folder, "local", "skills", name));
      (local ? localChanges : changes).push(itemChange(item, folder, files));
      items.push({ item, records: copies.map((copy) => copy.record) });
    }
    for (const copy of copies) markStored(stored, links, copy, input.platform);
  }

  if (input.instructions.length > 0 && !changed.has("instructions")) {
    const published = await readInstructions(disk, join(input.folder, instructionsFile));
    const local = await readInstructions(disk, join(input.folder, "local", instructionsFile));
    // Unless the rendered text is what the edit was made on, folder changes since then would look like part of it.
    const combined = combineInstructions(input.instructions, input.rendered, { published: published.text, local: local.text }, true);
    if (combined !== undefined) {
      const text = appendBlocks(combined.published, combined.added);
      if (text !== published.text) changes.push(itemChange(instructionsFile, published.files, instructionsOf(text)));
      if (combined.local !== local.text) localChanges.push(itemChange(instructionsFile, local.files, instructionsOf(combined.local)));
      if (text !== published.text || combined.local !== local.text) items.push({ item: "instructions", records: combined.stored.map(([record]) => record) });
      for (const [record, edit] of combined.stored) stored.set(record, edit);
    }
  }
  const digest = captureDigest([...changes, ...localChanges], stored, links);
  return digest === undefined ? undefined : { digest, changes, localChanges, stored, items, links };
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
