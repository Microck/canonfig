import { randomUUID } from "node:crypto";
import { rename } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { Effect } from "effect";
import { surfaceResourceId } from "../domain/brand.ts";
import { localProjectionFollower } from "../domain/synchronization.ts";
import { openAnchoredDirectory } from "../machine/anchored-directory.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import { sha256Hex } from "../profile/profile-codec.ts";
import { StateRepository } from "../state/state-repository.service.ts";
import { withRunLock } from "../synchronization/run-lock.ts";
import type { AuthoringTarget } from "./authoring.ts";
import { CanonicalFolderError, loadCanonicalFolder, type LoadedFolder } from "./folder.ts";
import { matchesAppliedItem } from "./held-items.ts";
import { codexSkillCopies } from "./import.ts";
import { sameFiles } from "./local-changes.ts";
import type { SkillFile } from "./model.ts";
import { rootContext, sharedSkillsOwner } from "./plan.ts";

export type CodexSelection = { readonly name: string; readonly digest: string };
const filesOf = (files: ReadonlyArray<SkillFile>) => new Map(files.map(file => [file.path, file]));
const failure = (path: string, message: string) => new CanonicalFolderError({ path, message });

const inspectCodexDuplicates = Effect.fn("Shield.codexDuplicates")(function*(folder: string, loaded?: LoadedFolder) {
  const repository = yield* StateRepository;
  const configuration = yield* repository.getFollowerSynchronizationConfiguration();
  const records = yield* repository.loadAppliedResources(configuration?.follower.id ?? localProjectionFollower);
  const shared = records.find(record => record.resource === surfaceResourceId(sharedSkillsOwner, "skills"));
  const context = yield* rootContext(name => process.env[name]);
  return yield* Effect.tryPromise({
    try: async () => {
      const { model, local } = loaded ?? await loadCanonicalFolder(folder);
      if (!model.harnesses.includes("codex") || model.surfaces.codex?.includes("skills") === false || !model.skills.length) return [];
      const copies = await codexSkillCopies(context, folder);
      const skills = new Map(model.skills.map(skill => [skill.name, skill]));
      const duplicates = [];
      for (const privatePath of copies.paths) {
        const name = basename(privatePath);
        const skill = skills.get(name);
        if (!skill || local.excludeSkills.includes(name)) continue;
        // A CODEX_HOME override can overlap another harness's managed skills.
        if (records.some(({ target }) => privatePath === target || privatePath.startsWith(target + sep) || target.startsWith(privatePath + sep))) continue;
        const original = await copies.read(privatePath);
        if (original.kind !== "ready" || original.content.kind !== "tree") continue;
        const expected = filesOf(skill.files);
        if (sameFiles(expected, filesOf(original.content.files))) continue;
        const sharedPath = join(copies.sharedRoot, name);
        const current = await copies.read(sharedPath);
        const readable = current.kind === "ready" && current.content.kind === "tree";
        const verified = readable && shared?.ownership === "DirectoryEntries" && !shared.pendingEntry
          && shared.target === copies.sharedRoot && sameFiles(expected, filesOf(current.content.files))
          && await matchesAppliedItem(sharedPath, shared).catch(() => false);
        const replacement = verified ? "verified" as const : current.kind === "missing" ? "missing" as const : "unverified" as const;
        const pair = { name, privatePath, sharedPath, replacement, differs: readable ? original.digest !== current.digest : null };
        const copy = verified
          ? { ...pair, digest: sha256Hex(JSON.stringify([privatePath, original.digest, sharedPath, current.digest])) }
          : pair;
        duplicates.push({ copy, relativePath: relative(copies.privateRoot, privatePath) });
      }
      return duplicates;
    },
    catch: cause => failure(folder, String(cause)),
  });
});

export const reviewCodexDuplicates = (folder: string, loaded?: LoadedFolder) =>
  inspectCodexDuplicates(folder, loaded).pipe(Effect.map(rows => rows.map(({ copy }) => copy)));

/** Bind the selection to both paths and trees. Validate the entire batch under the sync lock before the first move. */
export const archiveCodexDuplicates = (target: AuthoringTarget, selected: ReadonlyArray<CodexSelection>) =>
  withRunLock(target.statePath, "shield archive", Effect.gen(function*() {
    const reviewed = yield* inspectCodexDuplicates(target.folder);
    const verified = new Map<string, typeof reviewed[number]>();
    for (const row of reviewed) {
      if ("digest" in row.copy) verified.set(row.copy.digest, row);
    }
    const directory = join(target.folder, ".backups", "codex-skills", randomUUID());
    const archived = [];
    for (const { name, digest } of selected) {
      const row = verified.get(digest);
      if (!row || row.copy.name !== name) {
        return yield* failure(name, `Review ${name} again. Select each private copy once, with an unchanged tree and a verified shared replacement.`);
      }
      verified.delete(digest);
      archived.push({ name, privatePath: row.copy.privatePath, archivedPath: join(directory, row.relativePath) });
    }

    // Preserve each package path and refuse links below the Canonical Folder before moving any copy.
    const machine = yield* MachineState;
    const root = yield* machine.normalizePath({ path: target.folder });
    for (const path of new Set([directory, ...archived.map(copy => dirname(copy.archivedPath))])) {
      yield* machine.mutateWithinRoot({
        root, path: yield* machine.normalizePath({ path }), mutation: { kind: "directory", mode: 0o700 },
      });
    }
    for (const copy of archived) {
      yield* Effect.tryPromise({
        try: async () => {
          const parent = await openAnchoredDirectory(target.folder, dirname(copy.archivedPath));
          try {
            await rename(copy.privatePath, join(parent.base, copy.name));
            await parent.verify();
          } finally {
            await parent.close();
          }
        },
        catch: cause => failure(copy.privatePath, `Could not move ${copy.name}. Earlier moves are in ${directory}. ${String(cause)}`),
      });
    }
    return { directory, archived };
  }));
