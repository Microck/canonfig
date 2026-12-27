import { Schema } from "effect";
import { configPathsOverlap } from "../domain/config-path.ts";
import { secretConfigMode } from "./config-codec.ts";

import {
  AgentTaskId,
  ContentDigest as ContentDigestSchema,
  type ContentDigest,
} from "../domain/brand.ts";
import { classifyTextOwnership, planTextWriteTransition, type ActionDetail, type AppliedDirectoryEntry, type AppliedResourceRecord, type DriftConflict, type ObservedDirectoryFile, type PlannedActionKind, type TextWriteTransition } from "../domain/synchronization.ts";
import type { AutomaticRecipeMethod, BuildPolicy } from "../domain/resource.ts";
import { isNestedCommandLauncher } from "../agent/agent-resolution.ts";
import {
  directoryEntriesDigest,
  sha256Hex,
} from "../profile/profile-codec.ts";
import {
  effectiveVersionPolicy,
  isMissingAutomaticRecipeVersion,
  recipeSourceDetails,
} from "../domain/recipe-versions.ts";
import { compareInstalledVersion, installedVersionMatches } from "./installed-tool-version.ts";
import { InvalidObservedStateError } from "./synchronization.errors.ts";
import type {
  DesiredResource,
  HeldDirectoryItems,
  PlannedAgentTask,
  ResourcePlanningContext,
  SkillDriftInput,
  SkillDriftState,
  ToolRecipe,
} from "./synchronization.types.ts";
import { binaryRecipeProblem } from "./binary-artifact.ts";

export interface ResourceActionDraft {
  readonly kind: PlannedActionKind;
  readonly detail: ActionDetail;
  readonly task?: Omit<PlannedAgentTask, "id"> | undefined;
}

interface InstallToolActionDetail {
  kind: "install-tool";
  toolId: string;
  method: AutomaticRecipeMethod;
  package: string;
  version?: string;
  replaces?: string;
  indexPolicy?: ToolRecipe["indexPolicy"];
  source?: ToolRecipe["source"];
  buildPolicy?: BuildPolicy;
  platform?: ToolRecipe["platform"];
  architecture?: string;
  entrypoint?: string;
}

interface WriteFileActionDetail {
  readonly kind: "write-file";
  readonly target: string;
  readonly digest: ContentDigest;
  executable?: boolean;
  mode?: number;
  textTransition: TextWriteTransition;
  adoptionNotice?: string;
  noReplace?: boolean;
}

interface WriteFileDraft extends ResourceActionDraft {
  readonly kind: "write-file";
  readonly detail: WriteFileActionDetail;
}

interface DriftConflictActionDetail {
  readonly kind: "drift-conflict";
  readonly target: string;
  readonly desiredDigest: ContentDigest;
  readonly observedDigest: ContentDigest;
  desiredExecutable?: boolean;
  observedExecutable?: boolean;
  desiredMode?: number;
  observedMode?: number;
}

const compareText = (left: string, right: string): number => {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
};

const sortedUnique = (values: ReadonlyArray<string>): ReadonlyArray<string> =>
  [...new Set(values)].sort(compareText);

export const relativePathAncestors = (
  paths: ReadonlyArray<string>,
): ReadonlySet<string> => {
  const ancestors = new Set<string>();
  for (const path of paths) {
    let separator = path.lastIndexOf("/");
    while (separator >= 0) {
      const ancestor = path.slice(0, separator);
      if (ancestors.has(ancestor)) break;
      ancestors.add(ancestor);
      separator = ancestor.lastIndexOf("/");
    }
  }
  return ancestors;
};

export const directoryDigest = sha256Hex("canonfig:directory");

export const desiredDirectoryEntries = (
  desired: Extract<DesiredResource, { readonly kind: "directory" | "skill" }>,
) => [
  ...desired.files,
  ...(desired.directories ?? []).map((directory) => ({
    path: directory.path,
    digest: directoryDigest,
    executable: (directory.mode & 0o100) !== 0,
    mode: directory.mode,
    objectKind: "directory" as const,
  })),
];

const pendingAgentTaskId = Schema.decodeUnknownSync(AgentTaskId)("pending");

const presentObservedFiles = (files: readonly ObservedDirectoryFile[]) =>
  files.filter((file): file is Extract<typeof file, { digest: string }> => "digest" in file);

const fileSignature = (
  file: {
    readonly digest: string;
    readonly executable?: boolean | undefined;
    readonly mode?: number | undefined;
    readonly objectKind?: string | undefined;
    readonly symlinkTo?: string | undefined;
  },
): string => `${file.digest}\0${file.symlinkTo === undefined && file.objectKind !== "symlink" ? file.mode?.toString(8) ?? (file.executable === true ? "x" : "-") : "-"}\0${file.objectKind ?? (file.symlinkTo === undefined ? "regular" : "symlink")}\0${file.symlinkTo ?? ""}`;

// Compare against the tree that owns the digest, not another revision's paths.
// Only required implicit directories are unowned; explicit entries stay visible.
const observedDirectoryDigest = (
  observed: Extract<ResourcePlanningContext["observed"], { readonly state: "directory" }>,
  declaredEntries: ReadonlyArray<{ readonly path: string }>,
): ContentDigest => {
  const declaredPaths = new Set(declaredEntries.map((entry) => entry.path));
  const ancestors = relativePathAncestors([...declaredPaths]);
  return directoryEntriesDigest(presentObservedFiles(observed.files).filter((file) =>
    declaredPaths.has(file.path)
    || file.objectKind !== "directory"
    || !ancestors.has(file.path)
  ));
};

export const desiredResourceDigest = (desired: DesiredResource): ContentDigest | undefined => {
  switch (desired.kind) {
    case "file":
    case "config":
      return desired.digest;
    case "skill":
    case "directory":
      return directoryEntriesDigest(desiredDirectoryEntries(desired));
    case "tool":
    case "credential":
      return undefined;
  }
};

const observedDigest = (
  context: ResourcePlanningContext,
): ContentDigest | undefined => {
  switch (context.observed.state) {
    case "absent":
    case "unverifiable":
    case "tool":
    case "credential":
      return undefined;
    case "present":
      return Schema.decodeUnknownSync(ContentDigestSchema)(context.observed.digest);
    case "directory":
      return directoryEntriesDigest(presentObservedFiles(context.observed.files));
  }
};

export const detectSkillDrift = (input: SkillDriftInput): SkillDriftState => {
  const observed = input.observedDigest;
  const applied = input.lastAppliedDigest;
  const observedMatchesDesired = observed === input.desiredDigest
    && (
      input.desiredMode === undefined
        ? input.desiredExecutable === undefined
          || input.observedExecutable === input.desiredExecutable
        : input.observedMode === input.desiredMode
    );
  const observedMatchesApplied = observed === applied
    && (
      input.lastAppliedMode === undefined
        ? input.lastAppliedExecutable === undefined
          || input.observedExecutable === input.lastAppliedExecutable
        : input.observedMode === input.lastAppliedMode
    );
  const desiredMatchesApplied = input.desiredDigest === applied
    && (
      input.desiredMode === undefined || input.lastAppliedMode === undefined
        ? input.desiredExecutable === undefined
          || input.lastAppliedExecutable === input.desiredExecutable
        : input.lastAppliedMode === input.desiredMode
    );
  if (observedMatchesDesired) {
    return desiredMatchesApplied ? "unchanged" : "converged";
  }
  if (applied === undefined) {
    return observed === undefined ? "remote-only" : "conflicting";
  }
  if (observedMatchesApplied) return "remote-only";
  if (desiredMatchesApplied) return "local-only";
  return "conflicting";
};

const noOp = (): ResourceActionDraft => ({
  kind: "no-op",
  detail: { kind: "no-op" },
});

const observedMatchesDesired = (
  desired: DesiredResource,
  observed: ResourcePlanningContext["observed"],
): boolean => {
  if (observed.state === "absent" || observed.state === "unverifiable") return false;
  switch (desired.kind) {
    case "file":
      return observed.state === "present"
        && observed.digest === desired.digest
        && observed.executable === desired.executable
        && (observed.mode === undefined || observed.mode === desired.mode)
        && (
          desired.symlinkTo === undefined
            ? observed.symlinkTo === undefined
              && observed.objectKind === "regular"
            : observed.symlinkTo !== undefined
              && observed.objectKind === "symlink"
        );
    case "config":
      return observed.state === "present"
        && observed.digest === desired.digest
        && observed.objectKind === "regular"
        && (desired.holdsSecrets !== true || observed.mode === secretConfigMode);
    case "directory":
    case "skill": {
      const desiredEntries = desiredDirectoryEntries(desired);
      return observed.state === "directory"
        && observed.mode === desired.mode
        && observed.files.every((file) => !("state" in file))
        && observedDirectoryDigest(observed, desiredEntries) === directoryEntriesDigest(desiredEntries);
    }
    case "tool":
    case "credential":
      return false;
  }
};

const observedMatchesApplied = (
  context: ResourcePlanningContext,
): boolean => {
  const applied = context.applied;
  if (applied === undefined || context.observed.state === "absent") return true;
  if (
    (context.resource.kind === "directory" || context.resource.kind === "skill")
    && context.observed.state === "directory"
    && applied.ownership === "DirectoryEntries"
  ) {
    const ownedByPath = new Map(
      applied.ownedFiles.map((file) => [file.path, fileSignature(file)] as const),
    );
    return context.observed.mode === applied.mode
      && context.observed.files.every((file) =>
        "state" in file
          || ownedByPath.get(file.path) === undefined
          || ownedByPath.get(file.path) === fileSignature(file)
      );
  }
  const currentDigest = observedDigest(context);
  if (currentDigest !== applied.digest) return false;
  if (context.resource.kind === "file" && context.observed.state === "present") {
    if (applied.ownership === "Symlink") {
      return context.observed.objectKind === "symlink";
    }
    if (applied.ownership === "WholeFile" || applied.ownership === "SourceSection") {
      return context.observed.executable === applied.executable
        && context.observed.mode === applied.mode
        && context.observed.symlinkTo === undefined
        && context.observed.objectKind === "regular";
    }
    return false;
  }
  return true;
};

const writeFile = (
  context: ResourcePlanningContext,
  digest: ContentDigest,
  executable?: boolean | undefined,
  mode?: number | undefined,
  textTransition: TextWriteTransition = { kind: "whole-file" },
): WriteFileDraft => {
  const detail: WriteFileActionDetail = {
    kind: "write-file",
    target: context.resource.target,
    digest,
    textTransition,
  };
  if (executable !== undefined) detail.executable = executable;
  if (mode !== undefined) detail.mode = mode;
  if (context.noReplace === true) detail.noReplace = true;
  return { kind: "write-file", detail };
};

const replaceDirectory = (
  context: ResourcePlanningContext,
  desired: Extract<DesiredResource, { readonly kind: "directory" | "skill" }>,
): ResourceActionDraft => {
  const observedFiles = context.observed.state === "directory"
    ? presentObservedFiles(context.observed.files)
    : [];
  const observedByPath = new Map(
    observedFiles.map((file) => [
      file.path,
      fileSignature(file),
    ] as const),
  );
  const desiredEntries = desiredDirectoryEntries(desired);
  const desiredPaths = new Set(desiredEntries.map((file) => file.path));
  const desiredAncestorPaths = relativePathAncestors([...desiredPaths]);
  const removes = observedFiles.filter((file) =>
    !desiredPaths.has(file.path)
    && !(file.objectKind === "directory" && desiredAncestorPaths.has(file.path))
  ).map((file) => file.path);
  // Keep generated entries in surviving directories. If a directory is
  // removed or replaced by a file, remove its generated children first.
  if (context.observed.state === "directory" && context.observed.runtimeArtifacts !== undefined) {
    const discarded = new Set([...removes, ...desired.files.map((file) => file.path)]);
    removes.push(...context.observed.runtimeArtifacts.filter((path) =>
      [...relativePathAncestors([path])].some((parent) => discarded.has(parent))
    ));
  }
  return {
    kind: "mirror-directory",
    detail: {
      kind: "mirror-directory",
      target: context.resource.target,
      adds: desiredEntries
        .filter((file) =>
          observedByPath.get(file.path)
            !== fileSignature(file)
        )
        .map((file) => file.path)
        .sort(compareText),
      removes: removes.sort(compareText),
    },
  };
};

const driftConflict = (
  context: ResourcePlanningContext,
  desiredDigest: ContentDigest,
  currentDigest: ContentDigest,
  desiredExecutable?: boolean | undefined,
  observedExecutable?: boolean | undefined,
): ResourceActionDraft => {
  const detail: DriftConflictActionDetail = {
    kind: "drift-conflict",
    target: context.resource.target,
    desiredDigest,
    observedDigest: currentDigest,
  };
  if (desiredExecutable !== undefined) detail.desiredExecutable = desiredExecutable;
  if (observedExecutable !== undefined) detail.observedExecutable = observedExecutable;
  // Modes are part of convergence, so drift can be mode-only. Reporting two
  // identical digests and nothing else left the operator with no way to see
  // that the modes were the difference, which is exactly what happens when a
  // managed tree is recreated by hand with default shell modes.
  const desiredMode = desiredResourceMode(context.desired);
  const observedMode = observedResourceMode(context.observed);
  if (desiredMode !== undefined) detail.desiredMode = desiredMode;
  if (observedMode !== undefined) detail.observedMode = observedMode;
  return { kind: "drift-conflict", detail };
};

/** The mode a resource's desired state declares for its own target. */
const desiredResourceMode = (desired: DesiredResource): number | undefined => {
  switch (desired.kind) {
    case "file":
    case "directory":
    case "skill":
      return desired.mode;
    case "config":
    case "tool":
    case "credential":
      return undefined;
  }
};

/** The mode observed on a resource's own target, when one was observed. */
const observedResourceMode = (
  observed: ResourcePlanningContext["observed"],
): number | undefined =>
  observed.state === "present" || observed.state === "directory"
    ? observed.mode
    : undefined;

const directoryRootConflict = (
  context: ResourcePlanningContext,
): ResourceActionDraft | undefined => {
  if (context.desired.kind !== "directory" && context.desired.kind !== "skill") {
    return undefined;
  }
  if (context.observed.state === "directory" || context.observed.state === "absent") return undefined;
  const observedDigest = observedDigestForDirectoryRoot(context);
  return driftConflict(
    context,
    desiredResourceDigest(context.desired)!,
    observedDigest,
  );
};

const observedDigestForDirectoryRoot = (
  context: ResourcePlanningContext,
): ContentDigest =>
  context.observed.state === "present"
    ? Schema.decodeUnknownSync(ContentDigestSchema)(context.observed.digest)
    : sha256Hex("canonfig:unverifiable-directory-root");

/**
 * A tool that cannot be installed by an agent because nothing says where it
 * may install.
 *
 * The alternative was a task whose only writable path was the resource target,
 * which for a tool is the bare executable name, and whose origins were empty:
 * the controlled executor could authorize no install action, so the task could
 * only "succeed" if the tool turned out to be present already. Widening the
 * bounds to make such a task work would grant an agent more than the profile
 * ever asked for, so the task is not created at all.
 */
const missingAgentInstallBounds = (
  context: ResourcePlanningContext,
): ResourceActionDraft => ({
  kind: "human-action",
  detail: {
    kind: "human-action",
    reason:
      `No usable installation recipe for ${context.resource.id}, and no declared agent installation bounds`,
    instructions:
      `Declare a recipe for this platform, add an \`agentInstall\` block to ${context.resource.id} saying where a bounded agent may install it and from which origins, or install ${context.resource.target} manually, then run synchronization again.`,
  },
});

const unresolvedAgentTask = (
  context: ResourcePlanningContext,
  summary: string,
): ResourceActionDraft => {
  const tool = context.desired.kind === "tool" ? context.desired : undefined;
  // Bounds are authored, never inferred from the target.
  if (tool !== undefined && tool.agentInstall === undefined) {
    return missingAgentInstallBounds(context);
  }
  const allowedExecutables = tool === undefined
    ? []
    : sortedUnique([
      tool.toolId,
      ...tool.recipes.map((recipe) => recipe.method),
    ]);
  // Verification stays on the tool itself; package-manager recipe methods can
  // be launcher-class names (`make`, `npx`, ...), so they are never granted an
  // execution model. The bounded agent remains free to propose them, but any
  // launcher-class action fails closed at authorization time.
  const verifiable = tool === undefined || isNestedCommandLauncher(tool.toolId)
    ? undefined
    : tool;
  return {
    kind: "agent-task",
    detail: {
      kind: "agent-task",
      taskId: pendingAgentTaskId,
      summary,
    },
    task: {
      resource: context.resource.id,
      summary,
      desiredOutcome: `Converge ${context.resource.kind} ${context.resource.id}`,
      observedEvidence: [`Observed state: ${context.observed.state}`],
      allowedPaths: tool?.agentInstall?.paths ?? [context.resource.target],
      allowedExecutables,
      executableAuthorizations: verifiable === undefined
        ? []
        : [{ executable: verifiable.toolId, behavior: "leaf" }],
      allowedOrigins: tool?.agentInstall?.origins ?? [],
      forbidden: ["elevation", "login", "restart", "reboot"],
      timeLimitSeconds: 300,
      outputLimitBytes: 65_536,
      verification: {
        command: verifiable === undefined ? [] : [verifiable.toolId, "--version"],
      },
    },
  };
};

const planReplace = (context: ResourcePlanningContext): ReadonlyArray<ResourceActionDraft> => {
  const desiredDigest = desiredResourceDigest(context.desired);
  if (desiredDigest === undefined) {
    return [unresolvedAgentTask(context, `Resolve ${context.resource.kind} ${context.resource.id}`)];
  }
  if (observedMatchesDesired(context.desired, context.observed)) return [noOp()];
  if (context.desired.kind === "directory" || context.desired.kind === "skill") {
    return [replaceDirectory(context, context.desired)];
  }
  return [
    writeFile(
      context,
      desiredDigest,
      context.desired.kind === "file" ? context.desired.executable : undefined,
      context.desired.kind === "file" ? context.desired.mode : undefined,
    ),
  ];
};

/** Local additions are outside the owned digest; Source edits remain drift. */
const planAppendLocal = (context: ResourcePlanningContext): ReadonlyArray<ResourceActionDraft> => {
  const desired = context.desired;
  if (desired.kind === "directory" || desired.kind === "skill") return planAppendLocalDirectory(context, desired);
  if (desired.kind !== "file") {
    throw new InvalidObservedStateError({ resource: context.resource.id, kind: context.resource.kind, observedState: context.observed.state });
  }
  const observed = context.observed;
  if (observed.state === "unverifiable") {
    return [{ kind: "human-action", detail: {
      kind: "human-action",
      reason: `Cannot read append-local target: ${observed.reason}`,
      instructions: `Inspect ${context.resource.target}. Restore valid UTF-8 text and the Canonfig Source markers before retrying.`,
    } }];
  }
  const ownership = classifyTextOwnership(observed, context.applied);
  if (ownership.kind === "invalid") {
    return [driftConflict(context, desired.digest, observedDigest(context) ?? sha256Hex("canonfig:invalid-text-target"))];
  }
  const transition = planTextWriteTransition(ownership, "shared");
  const draft = writeFile(context, desired.digest, false, desired.mode, transition);
  switch (ownership.kind) {
    case "absent": return [draft];
    case "owned-whole":
      // An unchanged whole-file output has no machine-local copy to retain.
      return observedMatchesApplied(context) ? [draft]
        : [driftConflict(context, desired.digest, observedDigest(context) ?? sha256Hex("canonfig:invalid-text-target"))];
    case "unmanaged":
      return [{ ...draft, detail: {
        ...draft.detail,
        adoptionNotice: "First adoption preserves the entire existing file as local text. Matching Source bytes do not establish ownership. Inspect exact Source and retained local text before applying: canonfig sync --plan --review-local",
      } }];
    case "owned-section":
    case "orphan-section": {
      if (observed.state !== "present") throw new InvalidObservedStateError({
        resource: context.resource.id, kind: context.resource.kind, observedState: observed.state,
      });
      const sourceObserved = { ...observed, digest: ownership.sourceDigest };
      // Keep permission and three-way drift checks on the Source payload.
      return planReplaceIfUnmodified({ ...context, observed: sourceObserved }).map((action) =>
        action.detail.kind === "write-file" ? draft : action
      );
    }
  }
};

/** The first segment of a tree-relative path: the top-level entry it belongs to. */
const topLevelEntry = (path: string): string => path.split("/", 1)[0]!;

/**
 * The record with the write an earlier run was killed in resolved, by looking at that one item: it holds the entries
 * from before the write or from after it, perhaps with parent folders the write had just made. If someone has edited
 * the item since, it holds neither, and stays as recorded.
 */
const withPendingItem = (
  record: Extract<AppliedResourceRecord, { readonly ownership: "DirectoryEntries" }>,
  observed: Extract<ResourcePlanningContext["observed"], { readonly state: "directory" }>,
): Extract<AppliedResourceRecord, { readonly ownership: "DirectoryEntries" }> => {
  const pending = record.pendingEntry;
  if (pending === undefined) return record;
  if (pending.kind === "root-mode") {
    return { ...record, mode: observed.mode === pending.mode ? pending.mode : record.mode, pendingEntry: undefined };
  }
  const inItem = (entry: { readonly path: string }) => topLevelEntry(entry.path) === topLevelEntry(pending.path);
  const signature = (entries: ReadonlyArray<Parameters<typeof fileSignature>[0] & { readonly path: string }>) =>
    entries.filter(inItem).map((entry) => `${entry.path}\0${fileSignature(entry)}`).sort(compareText).join("\n");
  const after = pending.next === undefined
    ? record.ownedFiles.filter(({ path }) => path !== pending.path && !path.startsWith(`${pending.path}/`))
    : [...record.ownedFiles.filter(({ path }) => path !== pending.path), pending.next];
  const parents = relativePathAncestors([pending.path]);
  const present = presentObservedFiles(observed.files).filter(inItem);
  for (const version of [after, record.ownedFiles]) {
    const known = new Set(version.map(({ path }) => path));
    const made = present.filter((entry) => entry.objectKind === "directory" && parents.has(entry.path) && !known.has(entry.path));
    if (signature(present.filter((entry) => !made.includes(entry))) !== signature(version)) continue;
    const ownedFiles = [...version, ...made.map((entry) => ({
      path: entry.path,
      digest: Schema.decodeUnknownSync(ContentDigestSchema)(entry.digest),
      executable: entry.executable ?? true,
      mode: entry.mode ?? 0o700,
      objectKind: "directory" as const,
    }))];
    return { ...record, ownedFiles, digest: directoryEntriesDigest(ownedFiles), pendingEntry: undefined };
  }
  return { ...record, pendingEntry: undefined };
};

/** A directory's owned entries, with held items as Canonfig last wrote them, so their drift is still seen next time. */
export const withRecordedItems = (entries: ReadonlyArray<AppliedDirectoryEntry>, held: HeldDirectoryItems): ReadonlyArray<AppliedDirectoryEntry> =>
  [...entries.filter((entry) => !held.names.has(topLevelEntry(entry.path))), ...held.recorded]
    .sort((left, right) => compareText(left.path, right.path));

export interface HeldTree {
  readonly desired: Extract<DesiredResource, { readonly kind: "directory" }>;
  /** What is on disk, without the files a held item lacks. */
  readonly observed: Extract<ResourcePlanningContext["observed"], { readonly state: "directory" }>;
  readonly applied: AppliedResourceRecord | undefined;
  readonly items: HeldDirectoryItems;
  readonly conflicts: ReadonlyArray<DriftConflict>;
}

/**
 * Set aside the items of a shared directory that were edited here, so the others can still sync. A held item becomes
 * part of the desired tree as it is on disk: the plan then has nothing to do for it and verification accepts it. The
 * run records it as last written (`items`), which keeps it drifted. `kept` names items another check wants untouched,
 * which it reports itself. Undefined when the ordinary plan for the whole tree is right.
 */
export const holdItems = (
  context: Pick<ResourcePlanningContext, "resource" | "desired" | "observed" | "applied">,
  kept: (name: string) => boolean,
): HeldTree | undefined => {
  const { resource, desired, observed, applied } = context;
  if (desired.kind !== "directory" || observed.state !== "directory") return undefined;
  const record = applied?.ownership === "DirectoryEntries" ? withPendingItem(applied, observed) : undefined;
  const byItem = <Entry extends { readonly path: string }>(entries: ReadonlyArray<Entry>) => {
    const items = new Map<string, Array<Entry>>();
    for (const entry of entries) {
      const item = items.get(topLevelEntry(entry.path));
      if (item === undefined) items.set(topLevelEntry(entry.path), [entry]);
      else item.push(entry);
    }
    return items;
  };
  const present = presentObservedFiles(observed.files);
  const found = byItem(present);
  const wanted = byItem(desiredDirectoryEntries(desired));
  const recorded = byItem(record?.ownedFiles ?? []);
  const signature = (entries: ReadonlyArray<Parameters<typeof fileSignature>[0] & { readonly path: string }> = []) =>
    entries.map((entry) => `${entry.path}\0${fileSignature(entry)}`).sort(compareText).join("\n");
  const appendLocal = resource.policy === "append-local";
  const conflicts: Array<DriftConflict> = [];
  const names = new Set<string>();
  // A name the machine used first in a directory it shares. Canonfig has nothing there, so it stays out of the tree.
  const foreign = new Set<string>();
  // Items that already hold what this run would write, such as one copied over by hand. They are as good as written.
  const adopted = new Set<string>();
  for (const [name, entries] of found) {
    const known = recorded.get(name);
    const current = signature(entries);
    const drifted = appendLocal
      ? known === undefined ? wanted.has(name) : current !== signature(known) && current !== signature(wanted.get(name))
      : resource.policy === "replace-if-unmodified" && record !== undefined
        && current !== signature(known) && current !== signature(wanted.get(name));
    if (!drifted && !kept(name)) {
      if (record !== undefined && (known !== undefined || !appendLocal) && current !== signature(known) && current === signature(wanted.get(name))) adopted.add(name);
      continue;
    }
    (appendLocal && known === undefined ? foreign : names).add(name);
    if (kept(name)) continue;
    conflicts.push({
      resource: resource.id,
      target: `${resource.target.replace(/[\\/]$/u, "")}${resource.target.includes("\\") ? "\\" : "/"}${name}`,
      desiredDigest: directoryEntriesDigest(wanted.get(name) ?? []),
      observedDigest: directoryEntriesDigest(entries),
      lastAppliedDigest: directoryEntriesDigest(known ?? []),
    });
  }
  // An interrupted write that is now resolved changes the record too.
  if (names.size === 0 && foreign.size === 0 && adopted.size === 0 && record === applied) return undefined;
  const free = (entry: { readonly path: string }) => !names.has(topLevelEntry(entry.path)) && !foreign.has(topLevelEntry(entry.path));
  const digest = Schema.decodeUnknownSync(ContentDigestSchema);
  const entryOf = (entry: typeof present[number]) => ({
    path: entry.path,
    digest: digest(entry.digest),
    executable: entry.executable ?? false,
    mode: entry.mode ?? (entry.objectKind === "directory" || entry.executable === true ? 0o700 : 0o600),
    objectKind: entry.objectKind === "directory" || entry.objectKind === "symlink" ? entry.objectKind : "regular" as const,
    symlinkTo: entry.symlinkTo,
  });
  const asIs = present.filter((entry) => names.has(topLevelEntry(entry.path))).map(entryOf);
  const ownedFiles = record === undefined ? [] : [
    ...record.ownedFiles.filter((entry) => free(entry) && !adopted.has(topLevelEntry(entry.path))),
    ...present.filter((entry) => adopted.has(topLevelEntry(entry.path))).map(entryOf),
    ...asIs,
  ];
  return {
    observed: { ...observed, files: observed.files.filter((file) => !("state" in file) || free(file)) },
    desired: {
      ...desired,
      files: [...desired.files.filter(free), ...asIs.filter((entry) => entry.objectKind !== "directory").map(({ objectKind: _, ...file }) => file)],
      directories: [...(desired.directories ?? []).filter(free), ...asIs.filter((entry) => entry.objectKind === "directory").map(({ path, mode }) => ({ path, mode }))],
    },
    applied: record === undefined ? applied : { ...record, ownedFiles, digest: directoryEntriesDigest(ownedFiles) },
    items: { names, recorded: (record?.ownedFiles ?? []).filter((entry) => names.has(topLevelEntry(entry.path))) },
    conflicts,
  };
};

/**
 * The part of an observed directory that `append-local` gives Canonfig: the
 * top-level entries it writes now or wrote before (a skill directory, a
 * file), with everything beneath them. Every other top-level entry belongs
 * to the machine, so it is neither compared, drift, nor removed.
 */
const appendLocalView = (
  context: ResourcePlanningContext,
  desired: Extract<DesiredResource, { readonly kind: "directory" | "skill" }>,
): ResourcePlanningContext => {
  const observed = context.observed;
  if (observed.state !== "directory") return context;
  const claimed = new Set(
    [...desiredDirectoryEntries(desired), ...(context.applied?.ownership === "DirectoryEntries" ? context.applied.ownedFiles : [])]
      .map((entry) => topLevelEntry(entry.path)),
  );
  return { ...context, observed: { ...observed, files: observed.files.filter((file) => claimed.has(topLevelEntry(file.path))) } };
};

/**
 * `append-local` on a directory such as the shared `~/.agents/skills/`: the
 * three-way rule runs on Canonfig's entries only. An entry the machine holds
 * under a name Canonfig would write but that the Applied Resource Record does
 * not own (every name on first adoption, a newly published name later) is
 * Follower Drift, even when its bytes equal the published ones: matching
 * content does not prove Canonfig wrote it, and recording it as Canonfig's
 * would let a later retirement or restore delete the machine's own copy.
 */
const planAppendLocalDirectory = (
  context: ResourcePlanningContext,
  desired: Extract<DesiredResource, { readonly kind: "directory" | "skill" }>,
): ReadonlyArray<ResourceActionDraft> => {
  const view = appendLocalView(context, desired);
  const owned = new Set((context.applied?.ownership === "DirectoryEntries" ? context.applied.ownedFiles : [])
    .map((entry) => topLevelEntry(entry.path)));
  const present = view.observed.state === "directory" ? presentObservedFiles(view.observed.files) : [];
  const unowned = present.filter((file) => !owned.has(topLevelEntry(file.path)));
  if (unowned.length > 0) {
    return [driftConflict(view, directoryEntriesDigest(desiredDirectoryEntries(desired)), directoryEntriesDigest(unowned))];
  }
  return context.applied === undefined ? planReplace(view) : planReplaceIfUnmodified(view);
};

const planMerge = (context: ResourcePlanningContext): ReadonlyArray<ResourceActionDraft> => {
  if (context.desired.kind !== "config") {
    const desiredDigest = desiredResourceDigest(context.desired);
    if (
      desiredDigest !== undefined
      && observedMatchesDesired(context.desired, context.observed)
    ) return [noOp()];
    return [{
      kind: "write-config",
      detail: {
        kind: "write-config",
        target: context.resource.target,
        keys: [],
      },
    }];
  }
  if (context.observed.state === "present" && context.observed.objectKind !== "regular") {
    return [{ kind: "human-action", detail: {
      kind: "human-action",
      reason: `Cannot merge ${context.resource.id} into ${context.resource.target}: target is a ${context.observed.objectKind}, not a regular file`,
      instructions: "Review and move or remove the conflicting object, then run synchronization again. Canonfig has not replaced it or followed its symlink target.",
    } }];
  }
  // A follower file that cannot be parsed blocks this resource only; the
  // executor would otherwise fail mid-run on the same file.
  if (context.observed.state === "unverifiable") {
    return [{
      kind: "human-action",
      detail: {
        kind: "human-action",
        reason: `Cannot merge ${context.resource.id} into ${context.resource.target}: ${context.observed.reason}`,
        instructions: `Fix ${context.resource.target} so it is readable and valid ${context.desired.format.toUpperCase()}, then run synchronization again. Canonfig has not changed the file.`,
      },
    }];
  }
  // Keys Canonfig owned that this revision no longer declares. Merge is a
  // three-way operation: leaving them behind meant a key dropped from the
  // profile kept its old value forever and the plan read `no-op`, so only
  // removing the whole resource ever removed a key. A released key that is
  // not declared (a key claim) is given back as it is, never removed.
  const declaredKeys = context.desired.keys;
  const declared = new Set(declaredKeys);
  const released = new Set(context.desired.releases ?? []);
  const dropped = sortedUnique(
    (context.applied?.ownership === "ConfigKeys" ? context.applied.ownedKeys : [])
      .filter((key) => !declared.has(key) && !released.has(key)),
  );
  // Changing ownership between an object and its children is not removal.
  // Pruning the old ancestor would also erase newly unowned sibling fields.
  // A whole-object write replaces former child ownership without a separate delete.
  const prunable = dropped.filter((key) =>
    !declaredKeys.some((declaredKey) => configPathsOverlap(key, declaredKey))
  );
  const retained = dropped.filter((key) =>
    declaredKeys.some((declaredKey) => declaredKey.startsWith(`${key}.`))
  );
  const retention = retained.length === 0 ? {} : {
    retains: retained,
    retentionNotice: `Canonfig no longer owns all of ${retained.join(", ")} in ${context.resource.target}: ownership narrowed. Values outside the current Source-owned keys stay, including anything the Source wrote there earlier. Edit or remove stale values by hand.`,
  };
  if (prunable.length > 0) {
    return [{
      kind: "write-config",
      detail: {
        kind: "write-config",
        target: context.resource.target,
        keys: sortedUnique(context.desired.keys),
        removes: prunable,
        ...retention,
      },
    }];
  }
  // An ownership hand-over is planned even when the values already match, so
  // the plan says which keys were left behind instead of reading `no-op`.
  // A file holding secrets is written once before Canonfig owns it even when
  // its values match: Windows planning reads no ACL, and only Canonfig's own
  // write makes the file private there.
  const adoptsSecrets = context.desired.holdsSecrets === true && context.applied === undefined;
  if (retained.length === 0 && !adoptsSecrets && observedMatchesDesired(context.desired, context.observed)) return [noOp()];
  return [{
    kind: "write-config",
    detail: {
      kind: "write-config",
      target: context.resource.target,
      keys: sortedUnique(context.desired.keys),
      ...retention,
    },
  }];
};

const planMirror = (context: ResourcePlanningContext): ReadonlyArray<ResourceActionDraft> => {
  const desiredRootMode = context.desired.kind === "directory" || context.desired.kind === "skill"
    ? context.desired.mode
    : undefined;
  const desiredFiles = context.desired.kind === "directory" || context.desired.kind === "skill"
    ? desiredDirectoryEntries(context.desired)
    : [{ path: context.resource.target, digest: desiredResourceDigest(context.desired) }];
  const observedFiles = context.observed.state === "directory"
    ? presentObservedFiles(context.observed.files)
    : [];
  const currentByPath = new Map(observedFiles.map((file) => [
    file.path,
    fileSignature(file),
  ] as const));
  const desiredPaths = new Set(desiredFiles.map((file) => file.path));
  const desiredAncestorPaths = relativePathAncestors([...desiredPaths]);
  const ownedByPath = new Map(
    (context.applied?.ownership === "DirectoryEntries" ? context.applied.ownedFiles : [])
      .map((file) => [file.path, file] as const),
  );
  const adds = desiredFiles
    .filter((file) => file.digest !== undefined
      && currentByPath.get(file.path) !== fileSignature({
        ...file,
        digest: file.digest,
      }))
    .map((file) => file.path)
    .sort(compareText);
  const removes = observedFiles
    .filter((file) =>
      !desiredPaths.has(file.path)
      && !(file.objectKind === "directory" && desiredAncestorPaths.has(file.path))
    )
    .filter((file) => {
      const owned = ownedByPath.get(file.path);
      return owned !== undefined
        && fileSignature(owned) === fileSignature(file);
    })
    .map((file) => file.path)
    .sort(compareText);
  if (
    adds.length === 0
    && removes.length === 0
    && context.observed.state !== "absent"
    && (
      context.observed.state !== "directory"
      || context.observed.mode === desiredRootMode
    )
  ) {
    return [noOp()];
  }
  return [{
    kind: "mirror-directory",
    detail: {
      kind: "mirror-directory",
      target: context.resource.target,
      adds,
      removes,
    },
  }];
};

/**
 * Three-way merge for owned config keys: write them unless their values
 * changed since Canonfig last applied them. The comparison uses the keys the
 * Applied Resource Record owns, so declaring a new key is not mistaken for a
 * local edit. Without a record, or with none of its keys left in the file,
 * there is nothing to protect and the keys are merged.
 *
 * A run that gives keys back untouched (`releases` outside `keys`, a key
 * claim) cannot check the kept keys on their own: the record holds one
 * digest over every key it owns, the given-back ones included, and those may
 * already hold the machine's edit. Kept keys that already hold the desired
 * values need no check (observed equals desired), as long as nothing owned is
 * removed; anything else still needs the whole record unchanged.
 * If every previously owned key is given back, no owned value remains to
 * protect. Newly declared keys then use the normal first-adoption merge.
 */
const planConfigIfUnmodified = (
  context: ResourcePlanningContext,
  desired: Extract<DesiredResource, { readonly kind: "config" }>,
): ReadonlyArray<ResourceActionDraft> => {
  const observed = context.observed;
  const applied = context.applied;
  if (
    applied !== undefined
    && observed.state === "present"
    && observed.objectKind === "regular"
    && observed.appliedKeysDigest !== undefined
    && observed.appliedKeysDigest !== applied.digest
  ) {
    const declared = new Set(desired.keys);
    const released = new Set(desired.releases ?? []);
    const owned = applied.ownership === "ConfigKeys" ? applied.ownedKeys : [];
    const releasesAllOwned = owned.length > 0 && owned.every((key) => released.has(key) && !declared.has(key));
    const onlyGivesBack = owned.some((key) => released.has(key) && !declared.has(key))
      && owned.every((key) => declared.has(key) || released.has(key))
      && observed.digest === desired.digest;
    if (!releasesAllOwned && !onlyGivesBack) {
      return [driftConflict(
        context,
        desired.digest,
        Schema.decodeUnknownSync(ContentDigestSchema)(observed.digest),
      )];
    }
  }
  return planMerge(context);
};

/**
 * Whether an observed directory is its last applied tree minus whole owned
 * top-level entries (each one item, such as one skill in a harness skills
 * directory): every entry present (other than implicit parent directories) is
 * owned and unchanged, and every owned top-level entry is either intact or gone
 * entirely. A file missing from inside an entry still present is a local edit.
 */
const onlyWholeOwnedEntriesMissing = (
  observed: Extract<ResourcePlanningContext["observed"], { readonly state: "directory" }>,
  ownedFiles: ReadonlyArray<{ readonly path: string; readonly digest: string; readonly executable?: boolean | undefined; readonly mode?: number | undefined; readonly objectKind?: string | undefined; readonly symlinkTo?: string | undefined }>,
): boolean => {
  const owned = new Map(ownedFiles.map((entry) => [entry.path, fileSignature(entry)]));
  const ancestors = relativePathAncestors([...owned.keys()]);
  const present = presentObservedFiles(observed.files).filter((file) =>
    owned.has(file.path) || file.objectKind !== "directory" || !ancestors.has(file.path)
  );
  if (present.length >= owned.size || present.some((file) => owned.get(file.path) !== fileSignature(file))) return false;
  // An entry still there counts as present even when only its directory is left.
  const presentEntries = new Set(presentObservedFiles(observed.files).map((file) => topLevelEntry(file.path)));
  const presentPaths = new Set(present.map((file) => file.path));
  return [...owned.keys()].every((path) => presentPaths.has(path) || !presentEntries.has(topLevelEntry(path)));
};

const humanAction = (
  reason: string,
  instructions: string,
): ReadonlyArray<ResourceActionDraft> => [{
  kind: "human-action",
  detail: { kind: "human-action", reason, instructions },
}];

const hasFileKindDrift = (context: ResourcePlanningContext): boolean =>
  context.desired.kind === "file"
  && context.applied !== undefined
  && context.observed.state === "present"
  && (
    context.applied.ownership !== "Symlink"
      ? context.observed.symlinkTo !== undefined || context.observed.objectKind !== "regular"
      : context.observed.symlinkTo === undefined || context.observed.objectKind !== "symlink"
  );

const buildSkillDriftInput = (
  context: ResourcePlanningContext,
  desiredDigest: ContentDigest,
  currentDigest: ContentDigest | undefined,
  hasObservedTree: boolean,
): SkillDriftInput => {
  const compareFilePermissions = context.desired.kind === "file"
    && context.desired.symlinkTo === undefined;
  const compareMode = compareFilePermissions || hasObservedTree;
  const applied = context.applied;
  const observed = context.observed;
  const lastAppliedHasExecutable = applied?.ownership === "WholeFile"
    || applied?.ownership === "SourceSection";
  const lastAppliedHasMode = lastAppliedHasExecutable
    || applied?.ownership === "DirectoryEntries";
  return {
    desiredDigest,
    observedDigest: currentDigest,
    lastAppliedDigest: applied === undefined
      ? undefined
      : Schema.decodeUnknownSync(ContentDigestSchema)(applied.digest),
    desiredExecutable: compareFilePermissions ? context.desired.executable : undefined,
    observedExecutable: compareFilePermissions && observed.state === "present"
      ? observed.executable
      : undefined,
    lastAppliedExecutable: compareFilePermissions && lastAppliedHasExecutable
      ? applied.executable
      : undefined,
    desiredMode: compareMode ? desiredResourceMode(context.desired) : undefined,
    observedMode: compareFilePermissions && observed.state === "present"
      ? observed.mode
      : hasObservedTree && observed.state === "directory"
      ? observed.mode
      : undefined,
    lastAppliedMode: compareMode && lastAppliedHasMode ? applied.mode : undefined,
  };
};

const unmodifiedDriftConflict = (
  context: ResourcePlanningContext,
  desiredDigest: ContentDigest,
  observedDigestValue: ContentDigest,
): ReadonlyArray<ResourceActionDraft> => [driftConflict(
  context,
  desiredDigest,
  observedDigestValue,
  context.desired.kind === "file" ? context.desired.executable : undefined,
  context.observed.state === "present" ? context.observed.executable : undefined,
)];

const planReplaceIfUnmodified = (
  context: ResourcePlanningContext,
): ReadonlyArray<ResourceActionDraft> => {
  if (context.desired.kind === "config") return planConfigIfUnmodified(context, context.desired);
  const desiredDigest = desiredResourceDigest(context.desired);
  if (desiredDigest === undefined) {
    return [unresolvedAgentTask(context, `Resolve ${context.resource.kind} ${context.resource.id}`)];
  }
  // Absence is not a local edit, so it is safe to repair. Treating a missing
  // owned target as a human action meant deleting a managed skill stopped every
  // run forever with `is missing or unverifiable` and Canonfig would never
  // reinstall it. There is no local change to overwrite when nothing is there.
  //
  // A target that exists but cannot be verified is different: something is
  // present and Canonfig cannot tell what, so it still refuses to overwrite it.
  if (context.observed.state === "unverifiable") {
    return humanAction(
      `Previously applied ${context.resource.kind} ${context.resource.id} cannot be verified`,
      `Inspect ${context.resource.target} and either restore it or explicitly review and remove the local change, then run synchronization again. Canonfig will not rewrite a target it cannot read under replace-if-unmodified.`,
    );
  }
  // A tree already at the desired state needs no write, regardless of which
  // directories the previous revision declared. Otherwise compare to that
  // previous tree so Source path changes do not look like follower edits.
  const tree = context.desired.kind === "skill" || context.desired.kind === "directory"
    ? context.desired
    : undefined;
  const hasObservedTree = tree !== undefined && context.observed.state === "directory";
  if (hasObservedTree && observedMatchesDesired(tree, context.observed)) return [noOp()];
  // The absence rule above holds for whole items in an owned directory too.
  // Each top-level entry of a directory resource is one item (one skill in a
  // harness skills directory). When some of those items are gone entirely and
  // everything still there matches the last applied record, with the root's
  // mode unchanged, there is nothing local to protect: the items were deleted
  // by hand, or a rollback failed partway and the run was then abandoned.
  // Reporting Follower Drift stopped every later run, so put them back. A skill
  // resource missing one of its own files is still drift (an edit to the skill).
  if (context.desired.kind === "directory"
    && context.observed.state === "directory"
    && context.applied?.ownership === "DirectoryEntries"
    && context.observed.mode === context.applied.mode
    && onlyWholeOwnedEntriesMissing(context.observed, context.applied.ownedFiles)) return planReplace(context);
  const currentDigest = hasObservedTree
    ? observedDirectoryDigest(context.observed, context.applied?.ownership === "DirectoryEntries"
      ? context.applied.ownedFiles : desiredDirectoryEntries(tree))
    : observedDigest(context);
  const fallbackDigest = currentDigest ?? sha256Hex("canonfig:unverifiable-observed-state");
  if (hasFileKindDrift(context)) {
    return unmodifiedDriftConflict(context, desiredDigest, fallbackDigest);
  }
  const drift = detectSkillDrift(
    buildSkillDriftInput(context, desiredDigest, currentDigest, hasObservedTree),
  );
  switch (drift) {
    case "unchanged":
    case "converged":
      return observedMatchesDesired(context.desired, context.observed)
        ? [noOp()]
        : unmodifiedDriftConflict(context, desiredDigest, fallbackDigest);
    case "remote-only":
      return planReplace(context);
    case "local-only":
    case "conflicting":
      return currentDigest === undefined
        ? planReplace(context)
        : unmodifiedDriftConflict(context, desiredDigest, currentDigest);
  }
};

/**
 * The one recipe `ensure` installs a tool with on `platform`. Binary recipes
 * also match this process's architecture. Observation queries this recipe's
 * installer for the installed version, so both sides must pick the same one.
 */
export const selectToolRecipe = (
  desired: Extract<DesiredResource, { readonly kind: "tool" }>,
  platform: ResourcePlanningContext["platform"],
): ToolRecipe | undefined =>
  [...desired.recipes]
    .filter((candidate) =>
      candidate.platform === platform
      && (candidate.method !== "binary" || candidate.architecture === process.arch)
    )
    .sort((left, right) =>
      compareText(
        `${left.method}\0${left.package}\0${left.version ?? ""}\0${JSON.stringify(left.source)}`,
        `${right.method}\0${right.package}\0${right.version ?? ""}\0${JSON.stringify(right.source)}`,
      )
    )[0];

type DesiredToolResource = Extract<DesiredResource, { readonly kind: "tool" }>;
type BinaryObservedState = Extract<ResourcePlanningContext["observed"], { readonly state: "present" }>;

const checkBinaryRecipeObservation = (
  platform: ResourcePlanningContext["platform"],
  desired: DesiredToolResource,
  recipe: ToolRecipe | undefined,
  present: ResourcePlanningContext["observed"] | undefined,
  binaryObservation: BinaryObservedState | undefined,
): ReadonlyArray<ResourceActionDraft> | undefined => {
  if (present === undefined && recipe === undefined && desired.recipes.some((candidate) => candidate.method === "binary")) {
    return humanAction(
      `No binary recipe matches ${platform}/${process.arch}`,
      "Declare a binary recipe for this platform and architecture with an exact version, HTTPS source, and integrity.",
    );
  }
  if (recipe?.method !== "binary") return undefined;
  const problem = binaryRecipeProblem(recipe);
  if (problem !== undefined) {
    return humanAction(
      problem,
      "Declare an exact native binary recipe with platform, architecture, HTTPS source, and sha256 or sha512 integrity.",
    );
  }
  if (binaryObservation !== undefined
    && (binaryObservation.objectKind !== "regular" || binaryObservation.installedVersion !== recipe.version)) {
    return humanAction(
      "The binary destination does not match the reviewed artifact",
      "Move the existing executable aside explicitly, then synchronize. Canonfig will not overwrite an unmanaged executable.",
    );
  }
  return undefined;
};

const checkAutomaticRecipeBlockers = (
  toolId: string,
  method: AutomaticRecipeMethod,
  recipe: ToolRecipe,
): ReadonlyArray<ResourceActionDraft> | undefined => {
  if (
    recipe.method === "cargo"
    && (recipe.buildPolicy?.mode ?? "scripts-disabled") === "scripts-disabled"
  ) {
    return humanAction(
      `Installing ${toolId} with Cargo requires Human Action Required`,
      `Cargo may execute build.rs and procedural macros for ${recipe.package}, but Cargo has no disable-scripts mode. Review and apply this recipe with a separately bounded builder policy, then rerun synchronization.`,
    );
  }
  const sourceDetails = recipeSourceDetails(recipe.source);
  if (
    (recipe.method === "npm" || recipe.method === "pnpm" || recipe.method === "bun")
    && sourceDetails.source?.startsWith("https://") === true
    && sourceDetails.integrity === undefined
  ) {
    return humanAction(
      `Installing ${toolId} requires a reviewed npm artifact integrity`,
      `The reviewed ${recipe.method} tarball for ${recipe.package}@${recipe.version ?? "the declared version"} has no supported sha256 or sha512 SRI value. Add a lockfile integrity value, or install the package manually and rerun synchronization.`,
    );
  }
  // Native npm/pnpm/bun installs run package@version directly and do not
  // verify custom tarball URLs or SRI digests. Route custom tarball recipes
  // to Human Action Required at planning time instead of silently dropping
  // integrity or failing mid-apply.
  if (
    (recipe.method === "npm" || recipe.method === "pnpm" || recipe.method === "bun")
    && (sourceDetails.source !== undefined || sourceDetails.integrity !== undefined)
  ) {
    return humanAction(
      `Installing ${toolId} with ${recipe.method} requires Human Action Required`,
      `Native ${recipe.method} installation installs pinned ${recipe.package}@${recipe.version ?? "version"} directly and does not verify custom tarball sources or integrity digests. Remove the custom source, use a binary recipe for integrity-pinned artifacts, or install the package manually and rerun synchronization.`,
    );
  }
  if (recipe.buildPolicy?.mode === "required") {
    return humanAction(
      `Installing ${toolId} requires reviewed build hooks`,
      `The ${recipe.method} recipe has a reviewed build policy, but Canonfig's current process executor cannot confine lifecycle descendants. Run the bounded build plan manually within its declared executable, path, origin, and capability bounds, then rerun synchronization.`,
    );
  }
  return undefined;
};

const buildInstallToolDetail = (
  toolId: string,
  method: AutomaticRecipeMethod,
  recipe: ToolRecipe,
  replaces: string | undefined,
): InstallToolActionDetail => {
  const detail: InstallToolActionDetail = {
    kind: "install-tool",
    toolId,
    method,
    package: recipe.package,
  };
  if (recipe.version !== undefined) detail.version = recipe.version;
  if (replaces !== undefined) detail.replaces = replaces;
  if (recipe.indexPolicy !== undefined) detail.indexPolicy = recipe.indexPolicy;
  if (recipe.source !== undefined) detail.source = recipe.source;
  if (recipe.buildPolicy !== undefined) detail.buildPolicy = recipe.buildPolicy;
  if (recipe.method === "binary") {
    detail.platform = recipe.platform;
    if (recipe.architecture !== undefined) detail.architecture = recipe.architecture;
    if (recipe.entrypoint !== undefined) detail.entrypoint = recipe.entrypoint;
  }
  return detail;
};

const planEnsure = (context: ResourcePlanningContext): ReadonlyArray<ResourceActionDraft> => {
  if (context.desired.kind !== "tool") {
    throw new InvalidObservedStateError({
      resource: context.resource.id,
      kind: context.resource.kind,
      observedState: context.observed.state,
    });
  }
  if (context.observed.state === "unverifiable") {
    return [unresolvedAgentTask(context, `Verify or install tool ${context.desired.toolId}`)];
  }
  // Recipes name the platforms a tool is meant for. An absent tool whose
  // recipes all target other platforms (agent-tui has no Windows build) is not
  // this follower's to install, so it gets no actions instead of a human action
  // that no person could ever resolve. A tool with no recipes at all, or with
  // agent installation bounds, still asks: the author named no platforms.
  if (
    context.observed.state === "absent"
    && context.desired.agentInstall === undefined
    && context.desired.recipes.length > 0
    && !context.desired.recipes.some((candidate) => candidate.platform === context.platform)
  ) {
    return [];
  }
  const recipe = selectToolRecipe(context.desired, context.platform);
  const binaryObservation = context.observed.state === "present" ? context.observed : undefined;
  const toolObservation = context.observed.state === "tool" ? context.observed : undefined;
  const present = recipe?.method === "binary" ? binaryObservation : toolObservation;
  const binaryBlocker = checkBinaryRecipeObservation(
    context.platform,
    context.desired,
    recipe,
    present,
    binaryObservation,
  );
  if (binaryBlocker !== undefined) return binaryBlocker;
  // The installed version, when the recipe's installer reports one that does
  // not satisfy the pin. A present executable alone left a tool at its old
  // version after the profile pinned a new one. Under the default `at-least`
  // policy a newer installed version satisfies the pin, so a CLI that updated
  // itself is not downgraded; the kept version is disclosed in the plan. A
  // qualified MCP tool is bound to its exact reviewed artifact, so its pin is
  // always exact.
  const installed = present?.installedVersion;
  const mismatch = installed !== undefined && recipe?.version !== undefined
    && !installedVersionMatches(recipe.method, installed, recipe.version);
  const order = mismatch && effectiveVersionPolicy(recipe) === "at-least"
    ? compareInstalledVersion(recipe.method, installed, recipe.version) ?? -1
    : -1;
  const replaces = mismatch && order < 0 ? installed : undefined;
  if (present !== undefined && replaces === undefined) {
    if (!mismatch) return [noOp()];
    return [{
      kind: "no-op",
      detail: {
        kind: "no-op",
        versionNotice: `Keeps ${recipe.package} ${installed}, which is ${order > 0 ? "newer than" : "equivalent to"} the pinned ${recipe.version} (versionPolicy "at-least"). Set versionPolicy to "exact" to install ${recipe.version} instead.`,
      },
    }];
  }
  if (recipe === undefined) {
    return [unresolvedAgentTask(context, `Find an installation recipe for ${context.desired.toolId}`)];
  }
  if (isMissingAutomaticRecipeVersion(recipe)) {
    return humanAction(
      `Installing ${context.desired.toolId} requires a deterministic ${recipe.method} version`,
      `The reviewed ${recipe.method} recipe for ${recipe.package} has no exact version. Add a deterministic version to the profile, or install the tool manually, then rerun synchronization.`,
    );
  }
  if (recipe.method === "source") {
    return humanAction(
      `Installing ${context.desired.toolId} from source requires Human Action Required`,
      `Canonfig preserves the reviewed source recipe at revision ${recipe.version ?? "unknown"}, but it cannot automatically check out or build source code. Apply the bounded source build manually, then rerun synchronization.`,
    );
  }
  const blocker = checkAutomaticRecipeBlockers(context.desired.toolId, recipe.method, recipe);
  if (blocker !== undefined) return blocker;
  const detail = buildInstallToolDetail(context.desired.toolId, recipe.method, recipe, replaces);
  const actions: Array<ResourceActionDraft> = [{ kind: "install-tool", detail }];
  if (context.desired.loginRequired) {
    actions.push(...humanAction(
      `${context.desired.toolId} requires a local login`,
      context.desired.loginInstructions ?? `Log in to ${context.desired.toolId}, then rerun synchronization.`,
    ));
  }
  return actions;
};

const planRequireLocal = (context: ResourcePlanningContext): ReadonlyArray<ResourceActionDraft> => {
  if (context.desired.kind !== "credential") {
    throw new InvalidObservedStateError({
      resource: context.resource.id,
      kind: context.resource.kind,
      observedState: context.observed.state,
    });
  }
  if (context.observed.state === "credential") return [noOp()];
  return [{
    kind: "human-action",
    detail: {
      kind: "human-action",
      reason: `Local credential ${context.desired.reference} is unavailable`,
      instructions: context.desired.instructions,
    },
  }];
};

const reconcilePendingDirectoryApplied = (
  context: ResourcePlanningContext,
): ResourcePlanningContext => {
  const applied = context.applied;
  if (
    applied?.ownership !== "DirectoryEntries"
    || applied.pendingEntry === undefined
    || context.observed.state !== "directory"
  ) {
    return context;
  }
  const pending = applied.pendingEntry;
  const nextMode = pending.kind === "root-mode" ? pending.mode : applied.mode;
  const entries = new Map(applied.ownedFiles.map((entry) => [entry.path, entry]));
  if (pending.kind === "entry") {
    if (pending.next === undefined) {
      const prefix = `${pending.path}/`;
      for (const key of entries.keys()) {
        if (key === pending.path || key.startsWith(prefix)) entries.delete(key);
      }
    } else {
      entries.set(pending.path, pending.next);
    }
  }
  const nextOwnedFiles = [...entries.values()].sort((left, right) => compareText(left.path, right.path));
  const nextDigest = directoryEntriesDigest(nextOwnedFiles);
  const observed = context.resource.policy === "append-local"
    ? (() => {
      const claimed = new Set(
        [...applied.ownedFiles, ...nextOwnedFiles].map((entry) => topLevelEntry(entry.path)),
      );
      return {
        ...context.observed,
        files: context.observed.files.filter((file) => claimed.has(topLevelEntry(file.path))),
      };
    })()
    : context.observed;
  if (
    observed.mode === nextMode
    && observedDirectoryDigest(observed, nextOwnedFiles) === nextDigest
  ) {
    return {
      ...context,
      applied: {
        ...applied,
        mode: nextMode,
        digest: nextDigest,
        ownedFiles: nextOwnedFiles,
        pendingEntry: undefined,
      },
    };
  }
  // A nested write creates missing intermediate parent directories before
  // publishing the leaf (and a nested removal deletes the leaf before pruning
  // empty parents). Reconcile only empty ancestor directories of pending.path
  // so an interruption between those steps resumes cleanly while any extra
  // file inside them still triggers FollowerDrift.
  if (pending.kind === "entry" && observed.mode === applied.mode) {
    const baseFiles = pending.next === undefined ? nextOwnedFiles : applied.ownedFiles;
    const pendingAncestors = relativePathAncestors([pending.path]);
    const basePaths = new Set(baseFiles.map((entry) => entry.path));
    const emptyPendingAncestors = presentObservedFiles(observed.files).filter((file) =>
      file.objectKind === "directory"
      && pendingAncestors.has(file.path)
      && !basePaths.has(file.path)
    );
    if (emptyPendingAncestors.length > 0) {
      const reconciledFiles = [
        ...baseFiles,
        ...emptyPendingAncestors.map((file) => ({
          path: file.path,
          digest: Schema.decodeUnknownSync(ContentDigestSchema)(file.digest),
          executable: file.executable ?? true,
          mode: file.mode ?? 0o700,
          objectKind: "directory" as const,
        })),
      ].sort((left, right) => compareText(left.path, right.path));
      const reconciledDigest = directoryEntriesDigest(reconciledFiles);
      if (observedDirectoryDigest(observed, reconciledFiles) === reconciledDigest) {
        return {
          ...context,
          applied: {
            ...applied,
            digest: reconciledDigest,
            ownedFiles: reconciledFiles,
            pendingEntry: undefined,
          },
        };
      }
    }
  }
  return context;
};

const planRemovedResource = (
  rawContext: ResourcePlanningContext,
): ReadonlyArray<ResourceActionDraft> => {
  const context = reconcilePendingDirectoryApplied(rawContext);
  const applied = context.applied;
  if (
    applied === undefined
    || applied.kind !== context.resource.kind
    || applied.policy !== context.resource.policy
  ) {
    return [];
  }
  if (context.resource.policy === "append-local" && context.resource.kind === "file") {
    const observed = context.observed;
    const ownership = classifyTextOwnership(observed, applied);
    const ownedContext = observed.state === "present" && ownership.kind === "owned-section"
      ? { ...context, observed: { ...observed, digest: ownership.sourceDigest } }
      : context;
    if (ownership.kind !== "absent" && (ownership.kind !== "owned-section" || !observedMatchesApplied(ownedContext))) {
      return [driftConflict(context, Schema.decodeUnknownSync(ContentDigestSchema)(applied.digest),
        observedDigest(context) ?? sha256Hex("canonfig:invalid-text-target"))];
    }
    return [{ kind: "remove-resource", detail: { kind: "remove-resource", target: applied.target, paths: [], keys: [] } }];
  }
  if (!observedMatchesApplied(context)) return [];
  switch (context.resource.kind) {
    case "file":
      if (context.resource.policy !== "replace"
        && context.resource.policy !== "replace-if-unmodified") {
        return [];
      }
      return [{
        kind: "remove-resource",
        detail: {
          kind: "remove-resource",
          target: applied.target,
          paths: [],
          keys: [],
        },
      }];
    case "config":
      if (context.resource.policy === "replace") {
        return [{
          kind: "remove-resource",
          detail: {
            kind: "remove-resource",
            target: applied.target,
            paths: [],
            keys: [],
          },
        }];
      }
      if (
        (context.resource.policy !== "merge" && context.resource.policy !== "replace-if-unmodified")
        || applied.ownership !== "ConfigKeys"
      ) {
        return [];
      }
      return [{
        kind: "remove-resource",
        detail: {
          kind: "remove-resource",
          target: applied.target,
          paths: [],
          keys: sortedUnique(applied.ownedKeys),
        },
      }];
    case "directory":
    case "skill":
      if (
        (context.resource.policy !== "mirror-owned"
          && context.resource.policy !== "replace"
          && context.resource.policy !== "replace-if-unmodified"
          && context.resource.policy !== "append-local")
        || applied.ownership !== "DirectoryEntries"
      ) {
        return [];
      }
      // An entry the machine added inside one of Canonfig's top-level entries
      // keeps that entry, as an edit of an owned file keeps the whole tree.
      if (context.resource.policy === "append-local" && context.observed.state === "directory") {
        const owned = new Set(applied.ownedFiles.map((file) => file.path));
        const tops = new Set([...owned].map(topLevelEntry));
        if (presentObservedFiles(context.observed.files).some((file) => tops.has(topLevelEntry(file.path)) && !owned.has(file.path))) {
          return [];
        }
      }
      const owned = new Set(applied.ownedFiles.map((file) => file.path));
      let paths = [...owned];
      if (context.observed.state === "directory" && context.observed.runtimeArtifacts !== undefined) {
        // A skill mirror records files but not their implicit directories.
        // Keep any directory that still contains real unowned entries.
        const implicitDirectories = relativePathAncestors(paths);
        const unowned = presentObservedFiles(context.observed.files).filter((file) =>
          !owned.has(file.path) && !(file.objectKind === "directory" && implicitDirectories.has(file.path))
        );
        const retained = relativePathAncestors(unowned.map((file) => file.path));
        paths = [...paths, ...implicitDirectories].filter((path) => !retained.has(path));
        const discarded = new Set(paths);
        paths.push(...context.observed.runtimeArtifacts.filter((path) =>
          unowned.length === 0 || [...relativePathAncestors([path])].some((parent) => discarded.has(parent))
        ));
      }
      return [{
        kind: "remove-resource",
        detail: {
          kind: "remove-resource",
          target: applied.target,
          paths: sortedUnique(paths),
          keys: [],
        },
      }];
  }
};

/** Never replace or traverse a user object where the tree needs a directory. */
const directoryMemberConflict = (context: ResourcePlanningContext): ResourceActionDraft | undefined => {
  if ((context.desired.kind !== "directory" && context.desired.kind !== "skill")
    || context.observed.state !== "directory") return undefined;
  const required = new Set([
    ...relativePathAncestors(desiredDirectoryEntries(context.desired).map((entry) => entry.path)),
    ...(context.desired.directories ?? []).map((entry) => entry.path),
  ]);
  const owned = new Map((context.applied?.ownership === "DirectoryEntries" ? context.applied.ownedFiles : [])
    .map((entry) => [entry.path, entry]));
  const conflicts = sortedUnique(presentObservedFiles(context.observed.files)
    .filter((entry) => required.has(entry.path) && entry.objectKind !== "directory")
    .filter((entry) => {
      const previous = owned.get(entry.path);
      return previous === undefined || fileSignature(previous) !== fileSignature(entry);
    })
    .map((entry) => entry.path));
  if (conflicts.length === 0) return undefined;
  return { kind: "human-action", detail: {
    kind: "human-action",
    reason: `Non-directory local objects block required directories in ${context.resource.target}: ${conflicts.join(", ")}`,
    instructions: "Review and move or remove the conflicting local objects, then replan synchronization. Canonfig has not replaced them or followed their symlink targets.",
  } };
};

/**
 * A text file Canonfig last wrote under `append-local` that it now owns
 * whole (append-local was turned off). The Source section must still be what
 * Canonfig applied, and nothing may follow the closing marker: that text is
 * the machine's, and Canonfig neither deletes it nor takes it over. When both
 * hold, the file is rewritten as the plain payload, which drops the markers.
 */
const planLeaveAppendLocal = (
  context: ResourcePlanningContext,
  desired: Extract<DesiredResource, { readonly kind: "file" }>,
): ReadonlyArray<ResourceActionDraft> => {
  const ownership = classifyTextOwnership(context.observed, context.applied);
  if (ownership.kind === "absent") return planReplace(context);
  if (ownership.kind !== "owned-section") {
    return [driftConflict(context, desired.digest, observedDigest(context) ?? sha256Hex("canonfig:invalid-text-target"))];
  }
  if (ownership.sourceDigest !== ownership.appliedDigest) {
    return [driftConflict(context, desired.digest, Schema.decodeUnknownSync(ContentDigestSchema)(ownership.sourceDigest))];
  }
  if (ownership.hasLocal) {
    return [{
      kind: "human-action",
      detail: {
        kind: "human-action",
        reason: `${context.resource.target} holds this machine's own text after the Canonfig section, and Canonfig no longer shares it (append-local is off)`,
        instructions: `Move the text below the closing marker of ${context.resource.target} elsewhere (for instructions, into ~/.canonfig/local/AGENTS.md) or delete it, then run synchronization again. Canonfig has not changed the file.`,
      },
    }];
  }
  return [writeFile(context, desired.digest, desired.executable, desired.mode, planTextWriteTransition(ownership, "whole"))];
};

/** Exhaustive Apply Policy dispatch. Transfer planning is intentionally absent. */
export const planResource = (
  rawContext: ResourcePlanningContext,
): ReadonlyArray<ResourceActionDraft> => {
  const context = reconcilePendingDirectoryApplied(rawContext);
  const rootConflict = directoryRootConflict(context);
  if (rootConflict !== undefined) return [rootConflict];
  const memberConflict = directoryMemberConflict(context);
  if (memberConflict !== undefined) return [memberConflict];
  if (context.desired.kind === "file" && context.applied?.ownership === "SourceSection"
    && context.resource.policy !== "append-local") {
    return planLeaveAppendLocal(context, context.desired);
  }
  switch (context.resource.policy) {
    case "replace":
      return planReplace(context);
    case "mirror-owned":
      return planMirror(context);
    case "merge":
      return planMerge(context);
    case "replace-if-unmodified":
      return planReplaceIfUnmodified(context);
    case "append-local":
      return planAppendLocal(context);
    case "ensure":
      return planEnsure(context);
    case "require-local":
      return planRequireLocal(context);
  }
};

export const planRemoved = planRemovedResource;

/** Restore takes over these entire targets through a snapshot, even when there is no Applied Resource Record. */
export const planRemoveTarget = (context: ResourcePlanningContext): ReadonlyArray<ResourceActionDraft> => {
  const { observed, resource } = context;
  if (observed.state === "absent") return [];
  if (resource.kind === "directory" ? observed.state !== "directory" : observed.state !== "present" || observed.objectKind !== "regular") {
    return [{ kind: "human-action", detail: { kind: "human-action", reason: `Cannot remove ${resource.target}`,
      instructions: "Move the unmanaged object out of the Canonical Folder and try again." } }];
  }
  return [{ kind: "remove-resource", detail: { kind: "remove-resource", target: resource.target,
    paths: observed.state === "directory" ? presentObservedFiles(observed.files).map(file => file.path).sort() : [], keys: [], requireAbsent: true } }];
};
