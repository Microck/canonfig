import { captureApply } from "../history/history-capture.ts";
import { readHistorySettings } from "../history/history-config.ts";
import { machineIdentity } from "../state/machine-role.ts";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";

import { Effect, Schema } from "effect";

import { parseSurfaceResourceId, resourcesOwner, RunId, surfaceResourceId } from "../domain/brand.ts";
import type { FollowerId, ResourceId, RunId as RunIdType } from "../domain/brand.ts";
import { checkTextWriteTransition, localProjectionFollower, type AppliedResourceRecord, type SynchronizationOutcome } from "../domain/synchronization.ts";
import { composeTextFile, parseTextComposition } from "../domain/text-composition.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import { sha256BytesHex, sha256Hex } from "../profile/profile-codec.ts";
import { StateRepository } from "../state/state-repository.service.ts";
import type { HarnessTakeover } from "../state/state-repository.types.ts";
import { editConfigText, getConfigPath, parseConfigDocument } from "../synchronization/config-codec.ts";
import {
  cleanupAbandonedStagingEntries,
  defaultSynchronizationExecutionLimits,
} from "../synchronization/executor.ts";
import { CurrentSyncProgress, trackSync } from "../synchronization/sync-progress.ts";
import { withRunLock } from "../synchronization/run-lock.ts";
import { synchronizationReviewDigest } from "../synchronization/planner.ts";
import { SynchronizationPlanChangedError } from "../synchronization/synchronization.errors.ts";
import { runSynchronization } from "../synchronization/synchronization.ts";
import type {
  PlannedSynchronization,
  PlanningLocalRevision,
  SynchronizationArtifact,
  SynchronizationRunInput,
} from "../synchronization/synchronization.types.ts";
import { trustProjectedCodexHooks } from "./codex-hook-trust.ts";
import { detectHarnesses, harnessReport } from "./detect.ts";
import { adapterFor } from "./adapters/index.ts";
import { CanonicalFolderError, holdsEntries, loadCanonicalFolder, readSelectedAuthoredFiles, type FolderFile, type LoadedFolder } from "./folder.ts";
import { previewAuthoringItems, readAuthoringSnapshot, recordedAuthoringFiles, writeAuthoringItemsLocked, type AuthoringTarget } from "./authoring.ts";
import type { RootContext } from "./harness.ts";
import { captureSourceEdits, checkSkillLinks, editedInstructions, editedSkills, removeSkillLinks } from "./local-change-capture.ts";
import type { TargetId } from "./model.ts";
import { prepareShield } from "./shield-ingest.ts";
import { homeRelative, recordShieldLog } from "./shield-log.ts";
import {
  activeHarnessRecords,
  planFolder,
  planRestore,
  ProjectionHumanActionError,
  releaseExcludedSkillRecords,
  renderedFiles,
  rootContext,
  sharedSkillsOwner,
  takeoverSummary,
  type FolderPlan,
  type LocalRevisionPlan,
} from "./plan.ts";
import { ArchiveConflictError, ArchiveRequestError, ArchiveSecondaryError, FOLDER_FILES, journalError, onArchiveError, planImport } from "./archive.ts";
import {
  canonicalFolderOwner,
  discardSnapshotStaging,
  dropSnapshotEntries,
  pruneSnapshots,
  readSnapshot,
  snapshotOfRun,
  writeTakeoverSnapshot,
} from "./takeover.ts";

/**
 * Projection runs: `canonfig sync`, `restore` and `import`. On the Source or
 * an unenrolled machine they project the local folder and belong to the local
 * projection follower; a follower's sync runs the same way under its own
 * identity. Every file write is atomic and Takeover Snapshots preserve
 * original user files before first takeover.
 */

export interface LocalSyncOptions {
  /** Take over harness surfaces without a takeover snapshot. */
  readonly noBackup: boolean;
  /** With `--plan`: write private adoption reviews for append-local first adoptions. */
  readonly reviewLocal?: boolean | undefined;
  readonly expectedPlanDigest?: string | undefined;
  /** Environment variables harness roots are resolved from. */
  readonly environment: (name: string) => string | undefined;
}

/** The Canonical Folder holds the state database. */
export const folderOf = (statePath: string): string => dirname(statePath);
const backupsOf = (statePath: string): string => join(folderOf(statePath), ".backups");

const newRunId = (): RunIdType => Schema.decodeUnknownSync(RunId)(`run-${randomUUID()}`);

/**
 * Finish a completed projection run. A run that stopped early keeps takeovers
 * and snapshot entries only for surfaces it actually applied.
 */
export const finishProjectionRun = (
  statePath: string,
  follower: FollowerId,
  run: RunIdType,
  outcome: SynchronizationOutcome,
  revision: PlanningLocalRevision,
  attemptedMutations: ReadonlySet<ResourceId> = new Set(),
) =>
  Effect.gen(function*() {
    const backups = backupsOf(statePath);
    const snapshotDeleted = outcome.outcome === "Converged"
      ? false
      : yield* releaseUnappliedTakeovers(statePath, follower, run, attemptedMutations);
    if (revision.origin === "snapshot" && outcome.outcome === "Converged") {
      yield* finishRestore(statePath, revision);
    }
    const pruned = yield* pruneSnapshots(backups);
    return { snapshotDeleted, pruned };
  });

/**
 * Release takeover rows and drop Takeover Snapshot entries ONLY for surfaces
 * that this run reserved and never started mutating (for example skipped after
 * an earlier failure, drift, or preparation error). Surfaces whose mutation
 * started or verified keep their reservation and original pre-Canonfig Takeover
 * Snapshot so retry or `canonfig restore` never loses the original copy.
 */
export const releaseUnappliedTakeovers = (
  statePath: string,
  follower: FollowerId,
  run: RunIdType,
  attemptedMutations: ReadonlySet<ResourceId> = new Set(),
) =>
  Effect.gen(function*() {
    const repository = yield* StateRepository;
    const applied = new Map((yield* repository.loadAppliedResources(follower)).map((record) => [record.resource, record]));
    const unapplied = (yield* repository.loadHarnessTakeovers()).flatMap((takeover) => {
      if (takeover.run !== run) return [];
      const hash = takeover.surface.indexOf("#");
      const resource = surfaceResourceId(takeover.harness, hash < 0 ? takeover.surface : takeover.surface.slice(0, hash));
      if (attemptedMutations.has(resource)) return [];
      const record = applied.get(resource);
      const owned = record !== undefined && (hash < 0 || (record.ownership === "ConfigKeys" && record.ownedKeys.includes(takeover.surface.slice(hash + 1))));
      return owned ? [] : [{ harness: takeover.harness, surface: takeover.surface }];
    });
    if (unapplied.length === 0) return false;
    yield* repository.releaseTakeovers(unapplied);
    const backups = backupsOf(statePath);
    const snapshot = yield* snapshotOfRun(backups, run);
    return snapshot === undefined ? false : yield* dropSnapshotEntries(backups, snapshot, unapplied);
  });

/**
 * After a converged restore: release the restored surfaces, and the single
 * config keys a partly restored file gave back, then exclude their harnesses
 * (and authored resources) in `local/local.jsonc` so the next sync does not
 * take them over again.
 */
const finishRestore = (statePath: string, revision: PlanningLocalRevision) =>
  Effect.gen(function*() {
    const repository = yield* StateRepository;
    const surfaces = new Set<string>();
    const keys = new Set<string>();
    const harnesses = new Set<string>();
    const resources = new Set<string>();
    const owner = (parsed: { readonly harness: string; readonly surface: string }) => {
      if (parsed.harness === resourcesOwner) resources.add(parsed.surface);
      else harnesses.add(parsed.harness);
    };
    for (const id of revision.removedResources ?? []) {
      const parsed = parseSurfaceResourceId(id);
      if (parsed === undefined) continue;
      surfaces.add(`${parsed.harness}\0${parsed.surface}`);
      owner(parsed);
    }
    for (const entry of revision.desired) {
      const parsed = parseSurfaceResourceId(entry.resource);
      if (parsed === undefined || entry.desired.kind !== "config" || entry.desired.releases === undefined) continue;
      for (const key of entry.desired.releases) keys.add(`${parsed.harness}\0${parsed.surface}#${key}`);
      owner(parsed);
    }
    if (harnesses.has(sharedSkillsOwner)) {
      const loaded = yield* loadFolder(statePath);
      const context = yield* rootContext((name) => process.env[name]);
      for (const harness of loaded.model.harnesses) {
        if (adapterFor(harness).layout(context, loaded.model).sharedSkills) harnesses.add(harness);
      }
    }
    if (resources.size > 0) yield* editLocalList(folderOf(statePath), "exclusions.resources", (previous) => [...previous, ...resources]);
    const excluded = [...harnesses].filter((harness) => harness !== sharedSkillsOwner).sort();
    if (excluded.length > 0) yield* editLocalList(folderOf(statePath), "exclusions.harnesses", (previous) => [...previous, ...excluded]);
    const takeovers = yield* repository.loadHarnessTakeovers();
    yield* repository.releaseTakeovers(takeovers
      .filter((takeover) =>
        surfaces.has(`${takeover.harness}\0${takeover.surface.split("#")[0]!}`)
        || keys.has(`${takeover.harness}\0${takeover.surface}`)
      )
      .map((takeover) => ({ harness: takeover.harness, surface: takeover.surface })));
    return excluded;
  });

/**
 * Rewrite one exclusion list in `local/local.jsonc` (sorted, unique), keeping
 * the file's comments and other keys. Callers hold the run lock around this
 * read-modify-write.
 */
export const editLocalList = (
  folder: string,
  key: "exclusions.harnesses" | "exclusions.resources",
  update: (current: ReadonlyArray<string>) => ReadonlyArray<string>,
) =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const directory = yield* machine.normalizePath({ path: join(folder, "local") });
    const path = yield* machine.normalizePath({ path: join(folder, "local", "local.jsonc") });
    const current = yield* machine.readFile({ path, maximumBytes: 1024 * 1024 }).pipe(
      Effect.map((bytes) => new TextDecoder().decode(bytes)),
      Effect.catchTag("MachineFilesystemError", (error) =>
        /\bENOENT\b/u.test(error.message) ? Effect.succeed(undefined) : Effect.fail(error)
      ),
    );
    const previous = current === undefined ? [] : yield* Effect.try({
      try: () => Schema.decodeUnknownSync(Schema.Array(Schema.String))(
        getConfigPath(parseConfigDocument("json", current), key) ?? [],
      ),
      catch: (error) => new CanonicalFolderError({ path: path.absolute, message: `cannot read ${key}: ${String(error)}` }),
    });
    const listed = [...new Set(update(previous))].sort();
    const updated = yield* Effect.try({
      try: () => editConfigText("json", current, { sets: [{ path: key, value: listed }] }),
      catch: (error) => new CanonicalFolderError({ path: path.absolute, message: `cannot update ${key}: ${String(error)}` }),
    });
    yield* machine.ensureDirectory({ path: directory, mode: 0o700 });
    yield* machine.atomicWrite({ path, content: new TextEncoder().encode(updated), mode: 0o600 });
    return listed;
  });

const loadFolder = (statePath: string, snapshot?: Awaited<ReturnType<typeof readSelectedAuthoredFiles>>) =>
  Effect.tryPromise({
    try: () => loadCanonicalFolder(folderOf(statePath), snapshot?.files, snapshot?.directories),
    catch: (error) =>
      error instanceof CanonicalFolderError
        ? error
        : new CanonicalFolderError({ path: folderOf(statePath), message: String(error) }),
  });

/**
 * Snapshot the Canonical Folder entries a run is about to replace, under the
 * run's id, so `canonfig restore <id>` writes them back.
 */
const snapshotFolderEntries = (statePath: string, run: RunIdType, entries: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    if (entries.length === 0) return undefined;
    const machine = yield* MachineState;
    const folder = folderOf(statePath);
    return yield* writeTakeoverSnapshot(
      backupsOf(statePath),
      (yield* machine.userDirectories()).home.absolute,
      run,
      entries.map((entry) => ({
        harness: canonicalFolderOwner,
        surface: entry,
        root: folder,
        kind: FOLDER_FILES.has(entry) ? "file" : "directory",
        target: join(folder, entry),
      })),
    );
  });

const archiveCleanupDiagnostic = (run: RunIdType) =>
  `Canonfig could not finish cleaning up staging files for run ${run}. Re-run synchronization to reconcile.`;

/** Execute an import or restore projection run with a folder snapshot when entries are replaced. */
export const runArchiveProjection = (
  statePath: string,
  follower: FollowerId,
  planned: LocalRevisionPlan,
  backupEntries: ReadonlyArray<string>,
) => Effect.gen(function*() {
  const repository = yield* StateRepository;
  const run = newRunId();
  const backups = backupsOf(statePath);
  yield* repository.recordLocalRevision(planned.revision, new Date().toISOString());
  const { backup, outcome, pending } = yield* Effect.gen(function*() {
    const backup = yield* snapshotFolderEntries(statePath, run, backupEntries);
    const result = yield* runSynchronization({
      id: run,
      plan: planned.plan,
      revision: planned.revision,
      appliedResources: planned.appliedResources,
      artifacts: planned.artifacts,
    }).pipe(
      Effect.map((outcome) => ({ outcome, pending: undefined })),
      Effect.catchTag("RunOutcomeFollowUpError", (error) => Effect.succeed({
        outcome: error.executionOutcome,
        pending: `Canonfig could not record the outcome of run ${run}. Re-run the command to verify final state`,
      })),
    );
    return { backup, ...result };
  }).pipe(onArchiveError(discardSnapshotStaging(backups, run), archiveCleanupDiagnostic(run)));
  if (pending !== undefined) return { run, outcome, backup, diagnostics: [pending] };
  const diagnostics: Array<string> = [];
  const finished = yield* finishProjectionRun(statePath, follower, run, outcome, planned.revision).pipe(Effect.result);
  if (finished._tag === "Failure") {
    if (outcome.outcome === "Converged") return yield* Effect.fail(finished.failure);
    diagnostics.push(archiveCleanupDiagnostic(run));
  }
  const snapshotDeleted = finished._tag === "Success" && finished.success.snapshotDeleted;
  return { run, outcome, backup: snapshotDeleted ? undefined : backup, diagnostics };
});

export interface ProjectionRunInput {
  readonly statePath: string;
  readonly follower: FollowerId;
  readonly planned: FolderPlan;
  /** Write a takeover snapshot before the first write to a surface. */
  readonly backup: boolean;
  readonly home: string;
  /** What a follower adds to the run: its Configuration Agent and process bounds. */
  readonly agent?: SynchronizationRunInput["agent"];
  readonly agentResolution?: SynchronizationRunInput["agentResolution"];
  readonly limits?: SynchronizationRunInput["limits"];
}

/**
 * Apply a planned projection run: write the takeover snapshot (unless
 * backups are off), record the takeovers and revision, then execute the plan.
 */
export const runProjection = (input: ProjectionRunInput) =>
  Effect.gen(function*() {
    const repository = yield* StateRepository;
    (yield* CurrentSyncProgress)?.enter("snapshotting");
    const planned = input.planned;
    const backups = backupsOf(input.statePath);
    const run = newRunId();
    const startedAt = new Date().toISOString();
    yield* repository.recordLocalRevision(planned.revision, startedAt);
    const snapshot = planned.takeovers.length > 0 && input.backup
      ? yield* writeTakeoverSnapshot(backups, input.home, run, planned.takeovers).pipe(
        Effect.tapError(() => discardSnapshotStaging(backups, run).pipe(Effect.ignore)),
      )
      : undefined;
    yield* repository.recordHarnessTakeovers(planned.takeovers.map((unit) => ({
      _tag: "Reserved" as const,
      harness: unit.harness,
      surface: unit.surface,
      root: unit.root,
      run,
      takenOverAt: startedAt,
      backup: snapshot === undefined ? { _tag: "Disabled" as const } : { _tag: "Snapshot" as const, id: snapshot },
    })));
    const attemptedMutations = new Set<ResourceId>();
    const outcome = yield* runSynchronization({
      id: run,
      plan: planned.plan,
      revision: planned.revision,
      appliedResources: planned.appliedResources,
      artifacts: planned.artifacts,
      held: planned.held,
      agent: input.agent,
      agentResolution: input.agentResolution,
      limits: input.limits,
      onMutationStarted: (resource) => {
        attemptedMutations.add(resource);
      },
    });
    const finished = yield* finishProjectionRun(
      input.statePath,
      input.follower,
      run,
      outcome,
      planned.revision,
      attemptedMutations,
    );
    // After the run wrote hooks.json (and config.toml), and still under the run
    // lock. Only hooks whose command Codex reads back equal to a projected one
    // are trusted, so a run that never wrote the file trusts nothing new.
    const warnings = outcome.outcome === "Interrupted" ? [] : yield* trustProjectedCodexHooks({
      harnesses: planned.harnesses,
      desired: planned.revision.desired,
      artifacts: planned.artifacts,
      home: input.home,
    });
    return {
      outcome,
      snapshot: finished.snapshotDeleted ? undefined : snapshot,
      warnings: warnings.length === 0 ? undefined : warnings,
    };
  });

/**
 * `sync --plan --review-local`: for every append-local first adoption the
 * plan holds, write the exact Source text, the existing text kept as this
 * machine's own, and the file apply would write to a private JSON file under
 * `~/.canonfig/.reviews/adoption-review-<id>/` (directory 0700, files 0600).
 */
export const writeAdoptionReviews = (
  statePath: string,
  plan: PlannedSynchronization,
  artifacts: ReadonlyArray<SynchronizationArtifact>,
) =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const adoptions = plan.actions.filter((action) =>
      action.detail.kind === "write-file" && action.detail.textTransition.kind === "adopt-local"
    );
    if (adoptions.length === 0) return [];
    const stale = (message: string) =>
      new ProjectionHumanActionError({ message: `${message}; run 'canonfig sync --plan --review-local' again` });
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const encoder = new TextEncoder();
    const prepared: Array<{ resource: string; target: string; review: object }> = [];
    for (const action of adoptions) {
      const detail = action.detail;
      if (detail.kind !== "write-file" || detail.textTransition.kind !== "adopt-local") continue;
      const target = yield* machine.normalizePath({ path: detail.target });
      if ((yield* machine.inspectPath(target)).kind !== "regular") return yield* stale(`${detail.target} is no longer a regular file`);
      const bytes = yield* machine.readFile({ path: target, maximumBytes: defaultSynchronizationExecutionLimits.maximumFileBytes });
      const current = yield* Effect.try({
        try: () => parseTextComposition(bytes),
        catch: () => stale(`${detail.target} is no longer valid text without Canonfig markers`),
      });
      if (current.kind !== "unmanaged") return yield* stale(`${detail.target} already holds a Canonfig section`);
      yield* Effect.try({
        try: () => checkTextWriteTransition(detail.textTransition, { kind: "unmanaged", digest: sha256BytesHex(bytes) }, detail.digest),
        catch: () => stale(`${detail.target} changed after planning`),
      });
      const sourceBytes = artifacts.find((artifact) => artifact.digest === detail.digest)?.content;
      if (sourceBytes === undefined) return yield* stale(`the Source text for ${detail.target} is unavailable`);
      const source = decoder.decode(sourceBytes);
      prepared.push({
        resource: action.resource,
        target: detail.target,
        review: {
          schema: "canonfig.adoption-review/v1",
          revision: plan.revision,
          planDigest: plan.digest,
          resource: action.resource,
          target: detail.target,
          sourceDigest: detail.digest,
          retainedLocalDigest: detail.textTransition.retainedDigest,
          sourceAddition: source,
          retainedLocal: current.local,
          proposedText: decoder.decode(composeTextFile(source, current)),
        },
      });
    }
    const root = yield* machine.normalizePath({ path: join(folderOf(statePath), ".reviews", `adoption-review-${randomUUID()}`) });
    yield* machine.ensureDirectory({ path: root, mode: 0o700 });
    return yield* Effect.forEach(prepared, (entry, index) =>
      Effect.gen(function*() {
        const path = yield* machine.normalizePath({ path: `${index + 1}.json`, base: root });
        yield* machine.atomicWrite({ path, mode: 0o600, content: encoder.encode(`${JSON.stringify(entry.review, undefined, 2)}\n`) });
        return { resource: entry.resource, target: entry.target, path: path.absolute };
      })).pipe(
        Effect.onError(() => Effect.promise(() => rm(root.absolute, { recursive: true, force: true }))),
      );
  });

interface FolderPreview {
  readonly loaded: LoadedFolder;
  readonly files: ReadonlyMap<string, FolderFile> | undefined;
}

/** Edits agents made to projected skills and instructions, to write back into the folder this machine owns. */
const captureEdits = Effect.fn("LocalProjection.captureEdits")(function*(
  statePath: string,
  loaded: LoadedFolder,
  context: RootContext,
  takeovers: ReadonlyArray<HarnessTakeover>,
  applied: ReadonlyArray<AppliedResourceRecord>,
  installed: ReadonlySet<TargetId>,
) {
  if (!loaded.local.shield?.enabled) return undefined;
  const folder = loaded.model.folder;
  const records = releaseExcludedSkillRecords(applied, loaded.local.excludeSkills);
  const active = activeHarnessRecords(records, loaded.model, context, installed);
  const [{ skills, links }, instructions] = yield* Effect.promise(() => Promise.all([editedSkills(active, context, loaded.local.excludeSkills), editedInstructions(active, context.platform)]));
  if (skills.length === 0 && links.length === 0 && instructions.length === 0) return undefined;
  const rendered = instructions.length === 0 ? new Map<ResourceId, Uint8Array>()
    : yield* renderedFiles(loaded, context, takeovers, records, installed, "canonical");
  const captured = yield* Effect.tryPromise({
    try: () => captureSourceEdits({ folder, platform: context.platform, loaded, skills, links, instructions, rendered }),
    catch: (error) => new CanonicalFolderError({ path: folder, message: String(error) }),
  });
  if (captured === undefined) return undefined;
  const canonical: AuthoringTarget = { folder, scope: "canonical", statePath };
  const local: AuthoringTarget = { ...canonical, scope: "local" };
  // Without a change to write, `loaded` stands and History keeps the files it was loaded from.
  let preview: FolderPreview = { loaded, files: undefined };
  for (const [target, changes] of [[canonical, captured.changes], [local, captured.localChanges]] as const) {
    if (changes.length > 0) preview = yield* previewAuthoringItems(target, preview.files ?? (yield* readAuthoringSnapshot(target)).files, changes);
  }
  const targets = new Map(applied.map((record) => [record.resource, record.target]));
  return {
    ...captured,
    ...preview,
    /** Writes the edits. The caller holds the run lock and has checked the plan digest. */
    apply: Effect.gen(function*() {
      yield* checkSkillLinks(captured.links);
      if (captured.changes.length > 0) yield* writeAuthoringItemsLocked(canonical, captured.changes);
      if (captured.localChanges.length > 0) yield* writeAuthoringItemsLocked(local, captured.localChanges);
      yield* removeSkillLinks(captured.links);
      const at = new Date().toISOString();
      yield* recordShieldLog(folder, captured.items.map(({ item, records }) => ({
        at, kind: "ingested" as const, item: item === "instructions" ? "AGENTS.md" : item,
        path: homeRelative(targets.get(records[0]!) ?? folder, context.home),
      })));
    }),
  };
});

/**
 * `canonfig sync --plan|--apply` for the local folder. A listed harness
 * projects only once installed; until then it is reported and its earlier
 * outputs are held, and the run can still converge. The caller of an apply
 * holds the run lock.
 */
export const applyLocalProjection = Effect.fn("LocalProjection.synchronize")(function*(
  statePath: string,
  mode: "plan" | "apply",
  options: LocalSyncOptions,
) {
  const repository = yield* StateRepository;
  const folder = folderOf(statePath);
  const progress = yield* CurrentSyncProgress;
  progress?.enter("planning");
  const history = mode === "apply" && (yield* machineIdentity).role === "standalone"
    ? yield* readHistorySettings(folder) : undefined;
  // One read feeds both the projection and History, so an edit made during the run is never recorded as applied.
  const authored = history?.enabled === true ? yield* Effect.tryPromise({
    try: () => readSelectedAuthoredFiles(folder),
    catch: (cause) => cause instanceof CanonicalFolderError ? cause : new CanonicalFolderError({ path: folder, message: String(cause) }),
  }) : undefined;
  let loaded = yield* loadFolder(statePath, authored);
  const context = yield* rootContext(options.environment);
  const takeovers = yield* repository.loadHarnessTakeovers();
  const applied = yield* repository.loadAppliedResources(localProjectionFollower);
  if (mode === "apply") {
    yield* cleanupAbandonedStagingEntries(applied, [
      loaded.model.folder,
      ...takeovers.map((entry) => entry.root),
    ]);
  }
  const installed = new Set((yield* detectHarnesses(context, loaded.model.folder))
    .filter((entry) => entry.installed)
    .map((entry) => entry.harness));
  const captured = yield* captureEdits(statePath, loaded, context, takeovers, applied, installed);
  loaded = captured?.loaded ?? loaded;
  const admission = yield* prepareShield({
    target: { folder: loaded.model.folder, scope: "canonical", statePath }, files: captured?.files,
    context, loaded, applied, installed, projection: "apply",
  });
  loaded = admission.preview ?? loaded;
  const notInstalled = loaded.model.harnesses.filter((harness) => !installed.has(harness));
  const planned = yield* planFolder(loaded, context, takeovers, applied, notInstalled, [...admission.removed, ...(captured?.links ?? []).map((link) => link.path)], captured?.stored, admission.held);
  const backup = !options.noBackup && loaded.local.backups;
  const planDigest = synchronizationReviewDigest(planned.plan, backup, undefined,
    captured === undefined ? admission.digest : sha256Hex(`${captured.digest}\0${admission.digest ?? ""}`));
  if (mode === "apply" && options.expectedPlanDigest !== undefined && options.expectedPlanDigest !== planDigest) {
    return yield* new SynchronizationPlanChangedError({});
  }
  if (mode === "apply" && captured !== undefined) yield* captured.apply;
  const shield = mode === "apply" ? yield* admission.apply : undefined;
  // The GUI reads only diagnostics, and a plan has no `shield` result to carry these. A Follower reports them here too.
  const diagnostics = [
    ...planned.diagnostics,
    ...(captured?.items ?? []).map(({ item }) => ({ code: "FOLDER_EDIT_STORED", level: "info" as const,
      message: `${mode === "plan" ? "Sync will save" : "Saved"} this machine's edit to ${item === "instructions" ? "the global instructions" : item} in ${folder}` })),
    ...admission.warnings.map((message) => ({ code: "SHIELD_WARNING", level: "warning" as const, message })),
  ];
  const base = {
    mode,
    shield,
    origin: { folder: loaded.model.folder, digest: loaded.digest },
    planDigest,
    noBackup: options.noBackup === true ? true : undefined,
    harnesses: planned.harnesses.map((entry) => ({ harness: entry.harness, root: entry.layout.root })),
    notInstalled: notInstalled.length === 0 ? undefined : notInstalled,
    takeovers: takeoverSummary(planned.takeovers, backup),
    diagnostics: diagnostics.length === 0 ? undefined : diagnostics,
  };
  if (mode === "plan") {
    const adoptionReviews = options.reviewLocal === true
      ? yield* writeAdoptionReviews(statePath, planned.plan, planned.artifacts)
      : undefined;
    return { ...base, plan: planned.plan, adoptionReviews, outcome: undefined };
  }
  const result = yield* runProjection({
    statePath,
    follower: localProjectionFollower,
    planned,
    backup,
    home: context.home,
  });
  const declared = new Set([
    ...loaded.authoredResources.flatMap((resource) => resource.kind === "file" ? [resource.source] : []),
    ...loaded.model.hooks.map((hook) => relative(folder, hook.run[0]!).split(sep).join("/")),
  ]);
  // Shield may have moved native items into the folder. Record the folder this run projected, not the one it first read.
  const recorded = history !== undefined && authored !== undefined && result.outcome.outcome === "Converged"
    ? yield* captureApply(folder, history, recordedAuthoringFiles(admission.files ?? captured?.files ?? authored.files, declared))
    : undefined;
  return { ...base, snapshot: result.snapshot, outcome: result.outcome, warnings: result.warnings, history: recorded, syncStats: progress?.snapshot() };
});

export const synchronizeLocal = (statePath: string, mode: "plan" | "apply", options: LocalSyncOptions) => {
  const projection = applyLocalProjection(statePath, mode, options);
  return mode === "plan" ? projection : trackSync(withRunLock(statePath, "sync --apply", projection));
};

/**
 * `canonfig restore [<snapshot>]`: write a takeover snapshot back atomically,
 * refusing drifted surfaces, then exclude its harnesses and authored
 * resources. A snapshot of Canonical Folder entries replaces those entries
 * after taking a fresh backup of what they hold now.
 */
export const restoreLocal = Effect.fn("LocalProjection.restore")(function*(
  statePath: string,
  requested: string | undefined,
  follower: FollowerId,
) {
  const repository = yield* StateRepository;
  const snapshot = yield* readSnapshot(backupsOf(statePath), requested);
  const applied = yield* repository.loadAppliedResources(follower);
  const takeovers = yield* repository.loadHarnessTakeovers();
  yield* cleanupAbandonedStagingEntries(applied, [
    folderOf(statePath),
    ...takeovers.map((entry) => entry.root),
  ]);
  const planned = yield* planRestore(snapshot, applied, follower);
  if (planned.folderEntries.length > 0 && follower !== localProjectionFollower) {
    return yield* new ProjectionHumanActionError({
      message: `snapshot ${snapshot.id} holds Canonical Folder entries, and this enrolled Follower Machine's folder is the Source's mirror, so restore cannot write them; nothing was changed`,
    });
  }
  const folder = folderOf(statePath);
  const present = yield* Effect.filter(planned.folderEntries, (entry) =>
    Effect.tryPromise({
      try: () => holdsEntries(join(folder, entry)),
      catch: (error) => new CanonicalFolderError({ path: join(folder, entry), message: String(error) }),
    }));
  const { outcome, backup, diagnostics } = yield* runArchiveProjection(statePath, follower, planned, present);
  const converged = outcome.outcome === "Converged";
  return {
    restored: snapshot.id,
    archiveDiagnostics: diagnostics.length ? diagnostics : undefined,
    excludedHarnesses: converged ? planned.harnesses : [],
    excludedResources: converged ? planned.resources : [],
    backup,
    plan: planned.plan,
    outcome,
  };
}, (effect, statePath) => withRunLock(statePath, "restore", effect));

/**
 * `canonfig import <archive> [--dry-run] [--replace] [--expect-key <key>]`:
 * verify an export (and its signature) and write its folder entries into
 * `~/.canonfig/` atomically. Entries `--replace` overwrites are snapshotted
 * first so `canonfig restore` can undo them.
 */
export const importLocal = Effect.fn("LocalProjection.import")(function*(
  statePath: string,
  archive: string,
  mode: "plan" | "apply",
  replace: boolean,
  expectKey: string | undefined,
  /** A backup's own file-count limit for its already-verified Canonical Folder; exports keep theirs. */
  maximumFiles?: number,
) {
  const repository = yield* StateRepository;
  const identity = yield* machineIdentity;
  if (identity.role === "follower") {
    return yield* new ArchiveRequestError({
      path: folderOf(statePath),
      message: "is an enrolled Follower Machine's mirror of the Source, so an import cannot write it. Import on the Source or on a machine that is not enrolled, or run 'canonfig follower unenroll' first",
    });
  }
  const applied = yield* repository.loadAppliedResources(localProjectionFollower);
  if (mode === "apply") {
    yield* cleanupAbandonedStagingEntries(applied, [folderOf(statePath)]);
  }
  const planned = yield* planImport({
    folder: folderOf(statePath),
    archive,
    replace,
    expectKey,
    appliedResources: applied,
    maximumFiles,
  });
  const harnesses = [...new Set(planned.archive.harnessFiles.map((file) => file.harness!))].sort();
  const signer = planned.archive.signer ?? "unsigned";
  const base = {
    archive,
    sha256: planned.archive.archiveSha256,
    manifestSha256: planned.archive.manifestSha256,
    signer,
    exported: planned.archive.manifest,
    folderFiles: planned.archive.folderFiles.length,
    replaced: planned.replaced,
    kept: planned.kept.length === 0 ? undefined : planned.kept,
    harnessFiles: harnesses.length === 0 ? undefined : {
      verified: planned.archive.harnessFiles.length,
      harnesses,
      note: "harness files are not written by import; run 'canonfig sync --plan' to project the imported folder, which takes each harness over with a snapshot",
    },
    plan: planned.plan,
  };
  if (mode === "plan") {
    return { ...base, next: "nothing was written; run the same command without --dry-run to import", outcome: undefined };
  }
  const { outcome, backup, diagnostics } = yield* runArchiveProjection(statePath, localProjectionFollower, planned, planned.replaced);
  if (outcome.outcome === "Failed" && outcome.occupiedTarget !== undefined) {
    const primary = new ArchiveConflictError({
      path: outcome.occupiedTarget,
      message: "appeared while the import ran, and an import never overwrites a file unasked. Move the file out of the way, or pass --replace to replace it, then import again",
    });
    const secondary = diagnostics[0];
    return yield* (secondary === undefined ? primary : new ArchiveSecondaryError({ primary, secondary }));
  }
  const journaled = yield* repository.recordArchiveEvent({
    occurredAt: new Date().toISOString(),
    command: "import",
    outcome: outcome.outcome,
    archive,
    sha256: planned.archive.archiveSha256,
    signer,
  }).pipe(Effect.result);
  if (journaled._tag === "Failure") {
    if (outcome.outcome === "Converged") return yield* Effect.fail(journaled.failure);
    diagnostics.push("Canonfig could not record this failure in the archive history");
  }
  return { ...base, backup, outcome, archiveDiagnostics: diagnostics.length ? diagnostics : undefined };
}, (effect, statePath, archive, mode) =>
  mode === "plan" ? effect : withRunLock(statePath, "import", effect).pipe(journalError("import", archive)));

export interface HarnessExclusionChange {
  readonly action: "include" | "exclude";
  readonly harness: TargetId;
}

/**
 * `canonfig harnesses [include|exclude <id>]`: optionally change this
 * machine's exclusions, then report detection, the folder's list, exclusions,
 * pinned roots and snapshots.
 */
export const harnessesLocal = Effect.fn("LocalProjection.harnesses")(function*(
  statePath: string,
  environment: (name: string) => string | undefined,
  change: HarnessExclusionChange | undefined,
) {
  const repository = yield* StateRepository;
  const folder = folderOf(statePath);
  const run = Effect.gen(function*() {
    if (change !== undefined) {
      yield* editLocalList(folder, "exclusions.harnesses", (current) =>
        change.action === "exclude" ? [...current, change.harness] : current.filter((harness) => harness !== change.harness));
    }
    const report = yield* harnessReport({
      folder,
      context: yield* rootContext(environment),
      takeovers: yield* repository.loadHarnessTakeovers(),
    });
    const unlisted = change?.action === "include" && !report.listed.includes(change.harness);
    return {
      ...report,
      change,
      warnings: unlisted
        ? [`${change.harness} is not listed in ${join(folder, "canonfig.jsonc")}; add it to "harnesses" there to project it`]
        : undefined,
    };
  });
  return change === undefined ? yield* run : yield* withRunLock(statePath, `harnesses ${change.action}`, run);
});


