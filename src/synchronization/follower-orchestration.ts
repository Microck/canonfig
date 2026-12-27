import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

import { Effect, Schema } from "effect";
import { sourceEndpointUrl } from "../enrollment/tailnet.ts";

import {
  executableAllowed,
  isNestedCommandLauncher,
  makeAgentResolverWithSecrets,
  pathWithin,
  type AgentResolver,
} from "../agent/agent-resolution.ts";
import type { AgentResolutionOutcome } from "../agent/agent-resolution.types.ts";
import {
  ContentDigest,
  parseSurfaceResourceId,
  ProfileId,
  ProfileRevisionId,
  ResourceId,
  SourceSignature,
} from "../domain/brand.ts";
import {
  type ProfileRevision,
  type PublishedResourceSpec,
} from "../domain/profile.ts";
import type { AppliedResourceRecord } from "../domain/synchronization.ts";
import {
  fetchRevision,
  listRevisions,
} from "../enrollment/follower-client.ts";
import type {
  FetchedRevision,
  RevisionMetadata,
} from "../enrollment/enrollment.types.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import { previewAuthoringItems, readAuthoringSnapshot, writeAuthoringItemsLocked } from "../projection/authoring.ts";
import { detectHarnesses } from "../projection/detect.ts";
import { captureLocalChanges, checkSkillLinks, editedInstructions, editedSkills, removeSkillLinks } from "../projection/local-change-capture.ts";
import { localDelivery } from "../projection/local-delivery.ts";
import { prepareShield } from "../projection/shield-ingest.ts";
import {
  CanonicalFolderError,
  loadCanonicalFolder,
  type FolderFile,
  type LoadedFolder,
} from "../projection/folder.ts";
import type { RootContext } from "../projection/harness.ts";
import { mirrorItem, renderMirrorConfig, type MirrorEntry } from "../projection/mirror.ts";
import {
  activeHarnessRecords,
  buildProjection,
  fileResource,
  planBuilt,
  heldDiagnostics,
  plannedTakeovers,
  releaseExcludedSkillRecords,
  renderedFiles,
  rootContext,
  takeoverSummary,
  type BuiltResource,
} from "../projection/plan.ts";
import {
  runProjection,
  writeAdoptionReviews,
  type LocalSyncOptions,
} from "../projection/sync.ts";
import { makeScheduleManager, type ScheduleManagerService } from "../schedule/schedule-manager.ts";
import {
  desiredScheduleInput,
  scheduleAvailableDetail,
  type ScheduleSyncReport,
  unmanagedScheduleDetail,
} from "../schedule/schedule-manager.types.ts";
import {
  canonicalJson,
  directoryVerificationDigest,
  sha256BytesHex,
  sha256Hex,
} from "../profile/profile-codec.ts";
import type { TargetId } from "../projection/model.ts";
import { StateRepository } from "../state/state-repository.service.ts";
import type { HarnessTakeover } from "../state/state-repository.types.ts";
import { renderConfigDocument } from "./config-codec.ts";
import {
  defaultLocalExecution,
  FollowerSynchronizationConfigurationError,
  type FollowerSynchronizationConfiguration,
  type FollowerAgentHarnessConfiguration,
  sourceAnswerTimeout,
} from "./follower-sync-config.ts";
import {
  cleanupAbandonedStagingEntries,
  preflightPathLengths,
} from "./executor.ts";
import { CurrentSyncProgress, trackSync } from "./sync-progress.ts";
import { withRunLock } from "./run-lock.ts";
import { synchronizationReviewDigest } from "./planner.ts";
import { SynchronizationPlanChangedError } from "./synchronization.errors.ts";
import { clientReviewSteps, plannedFileChanges } from "./client-review.ts";
import type {
  DesiredResource,
  PlannedSynchronization,
  PlanningLocalRevision,
  SynchronizationArtifact,
  SynchronizationAgentConfiguration,
} from "./synchronization.types.ts";

/**
 * The bound on a process Canonfig starts on this machine. Installers and
 * `command` verifications routinely outlast an HTTP request, so this is
 * deliberately not the transport timeout.
 */
const localProcessTimeout = (
  configuration: FollowerSynchronizationConfiguration,
): number =>
  configuration.localExecution?.processTimeoutMilliseconds
    ?? defaultLocalExecution.processTimeoutMilliseconds;

const configurationError = (
  reason: "missing" | "stale" | "invalid-profile" | "invalid-reference",
  message: string,
) => new FollowerSynchronizationConfigurationError({ reason, message });

export const loadFollowerSynchronizationConfiguration = Effect.fn(
  "FollowerOrchestration.loadConfiguration",
)(function*(
  stateLocation: string,
): Effect.fn.Return<
  FollowerSynchronizationConfiguration,
  FollowerSynchronizationConfigurationError,
  StateRepository
> {
  const repository = yield* StateRepository;
  const configuration = yield* repository
    .getFollowerSynchronizationConfiguration()
    .pipe(
      Effect.mapError((error) =>
        configurationError("stale", error.message)
      ),
    );
  if (configuration === undefined) {
    return yield* configurationError(
      "missing",
      "follower synchronization configuration is not enrolled",
    );
  }
  if (configuration.lifecycle._tag !== "Active") {
    return yield* configurationError(
      "stale",
      configuration.lifecycle._tag === "Unenrolling"
        ? "follower unenrollment is incomplete; run `canonfig follower unenroll` before synchronizing"
        : "follower enrollment is pending; resume `canonfig follower enroll` before synchronizing",
    );
  }
  if (configuration.stateLocation !== stateLocation) {
    return yield* configurationError(
      "stale",
      "follower synchronization configuration belongs to another state repository",
    );
  }
  try {
    sourceEndpointUrl(configuration.source.endpoint);
  } catch {
    return yield* configurationError("stale", "Configured Source endpoint must be pinned loopback or tailnet HTTPS.");
  }
  const state = yield* repository.loadState(configuration.follower.id).pipe(
    Effect.mapError(() =>
      configurationError("stale", "configured follower identity is unavailable")
    ),
  );
  if (
    state.follower.id !== configuration.follower.id
    || state.follower.credentialReference !== configuration.credentialReference
    || state.follower.revoked
    || state.sourceIdentity?.publicKeyFingerprint
      !== configuration.source.signingFingerprint
  ) {
    return yield* configurationError(
      "stale",
      "configured follower, source, or credential reference is stale",
    );
  }
  return configuration;
});

const transportInput = (
  configuration: FollowerSynchronizationConfiguration,
  signal?: AbortSignal,
  endpointOverride?: string,
) => ({
  endpoint: endpointOverride ?? configuration.source.endpoint,
  tlsFingerprint: configuration.source.tlsFingerprint,
  credentialReference: configuration.credentialReference,
  sourceFingerprint: configuration.source.signingFingerprint,
  timeoutMilliseconds: configuration.scheduledInvocation.timeoutMilliseconds,
  answerTimeoutMilliseconds: sourceAnswerTimeout(configuration),
  signal,
});

const selectedRevision = Effect.fn(
  "FollowerOrchestration.selectedRevision",
)(function*(
  configuration: FollowerSynchronizationConfiguration,
  requestedRevision?: string,
  signal?: AbortSignal,
  endpointOverride?: string,
) {
  const revisions = yield* listRevisions(transportInput(configuration, signal, endpointOverride));
  const matching = revisions.revisions
    .filter((revision) => revision.profileId === configuration.profile)
    .sort((left, right) => right.sequence - left.sequence);
  const selected = requestedRevision === undefined
    ? matching[0]
    : matching.find((revision) => revision.id === requestedRevision);
  if (selected === undefined) {
    return yield* configurationError(
      "invalid-profile",
      requestedRevision === undefined
        ? `profile ${configuration.profile} has no authorized revision`
        : `recovery revision ${requestedRevision} is no longer authorized`,
    );
  }
  return selected;
});

interface DecodedSpec {
  readonly resource: RevisionMetadata["resources"][number];
  readonly spec: PublishedResourceSpec;
  readonly content: ReadonlyMap<string, Uint8Array>;
}

const decodeSpecs = (
  fetched: FetchedRevision,
): Effect.Effect<ReadonlyArray<DecodedSpec>, FollowerSynchronizationConfigurationError> =>
  Effect.forEach(fetched.metadata.resources, (resource) =>
    Effect.gen(function*() {
      if (resource.spec.kind !== resource.kind) {
        return yield* configurationError(
          "stale",
          `resource ${resource.id} kind does not match its signed metadata`,
        );
      }
      const content = new Map<string, Uint8Array>();
      for (const id of resource.blobs) {
        const blob = fetched.blobs.find((entry) => entry.id === id);
        if (blob === undefined) {
          return yield* configurationError(
            "stale",
            `resource ${resource.id} is missing verified blob ${id}`,
          );
        }
        const bytes = yield* Effect.tryPromise({
          try: () => readFile(blob.path),
          catch: () =>
            configurationError(
              "stale",
              `verified cache blob for ${resource.id} is unavailable`,
            ),
        });
        content.set(id, bytes);
      }
      return { resource, spec: resource.spec, content };
    })
  );

const contentFor = (
  content: ReadonlyMap<string, Uint8Array>,
  blob: string,
): Uint8Array => {
  const bytes = content.get(blob);
  if (bytes === undefined) throw new Error(`verified blob ${blob} is unavailable`);
  return bytes;
};

interface HydratedDesiredResource {
  readonly desired: DesiredResource;
  readonly artifacts: ReadonlyArray<SynchronizationArtifact>;
}

const desiredFor = (
  spec: PublishedResourceSpec,
  contentByBlob: ReadonlyMap<string, Uint8Array>,
): HydratedDesiredResource => {
  switch (spec.kind) {
    case "file": {
      const digest = Schema.decodeUnknownSync(ContentDigest)(spec.blob);
      return {
        desired: {
          kind: "file",
          digest,
          executable: spec.executable,
          mode: spec.mode ?? (spec.executable ? 0o700 : 0o600),
        },
        artifacts: [{ digest, content: contentFor(contentByBlob, spec.blob) }],
      };
    }
    case "skill": {
      const files = spec.files.map((file) => ({
        path: file.path,
        digest: Schema.decodeUnknownSync(ContentDigest)(file.blob),
        executable: file.executable,
        mode: file.mode ?? (file.executable ? 0o700 : 0o600),
      }));
      return {
        desired: { kind: "skill", digest: directoryVerificationDigest(files), mode: 0o700, directories: [], files },
        artifacts: spec.files.map((file, index) => ({
          digest: files[index]!.digest,
          content: contentFor(contentByBlob, file.blob),
        })),
      };
    }
    case "config": {
      const content = renderConfigDocument(spec);
      const digest = Schema.decodeUnknownSync(ContentDigest)(sha256BytesHex(content));
      return {
        desired: {
          kind: "config",
          digest,
          format: spec.format,
          keys: spec.keys
            .map((entry) => entry.path)
            .sort((left, right) => left.localeCompare(right)),
        },
        artifacts: [{ digest, content }],
      };
    }
    case "tool":
      return {
        desired: {
          kind: "tool",
          toolId: spec.toolId,
          recipes: spec.recipes,
          loginRequired: spec.login?.required ?? false,
          loginInstructions: spec.login?.required === true
            ? spec.login.howTo
            : undefined,
          agentInstall: spec.agentInstall,
        },
        artifacts: [],
      };
    case "credential":
      return {
        desired: {
          kind: "credential",
          reference: spec.reference,
          instructions:
            `Store credential ${spec.reference} in this machine's secure credential store, then run synchronization again.`,
        },
        artifacts: [],
      };
  }
};

/** The resource id of a follower's rendered `canonfig.jsonc`. */
const mirrorConfigResource = Schema.decodeUnknownSync(ResourceId)("mirror:canonfig.jsonc");

const encoder = new TextEncoder();

/** This machine's edits to projected skills and instructions, compared with the folder as the last sync left it. */
const captureEdits = Effect.fn("FollowerOrchestration.captureEdits")(function*(
  folder: string,
  context: RootContext,
  takeovers: ReadonlyArray<HarnessTakeover>,
  applied: ReadonlyArray<AppliedResourceRecord>,
  loaded: LoadedFolder,
  installed: ReadonlySet<TargetId>,
  mirror: ReadonlyMap<string, FolderFile>,
) {
  const records = releaseExcludedSkillRecords(applied, loaded.local.excludeSkills);
  // Stored changes outlive a disabled Shield, and so does removing the ones the Source has published.
  const edited = loaded.local.shield?.enabled ? activeHarnessRecords(records, loaded.model, context, installed) : [];
  const [{ skills, links }, instructions] = yield* Effect.promise(() => Promise.all([editedSkills(edited, context, loaded.local.excludeSkills), editedInstructions(edited, context.platform)]));
  // Most syncs end here, before the folder is read a second time.
  if (skills.length === 0 && links.length === 0 && instructions.length === 0 && loaded.changes.length === 0) return undefined;
  // Before the first sync there is no folder, and nothing projected from it to edit.
  const previous = yield* Effect.tryPromise({ try: () => loadCanonicalFolder(folder), catch: (error) => new CanonicalFolderError({ path: folder, message: String(error) }) }).pipe(Effect.option);
  if (previous._tag === "None") return undefined;
  const rendered = instructions.length === 0 ? new Map<ResourceId, Uint8Array>()
    : yield* renderedFiles(previous.value, context, takeovers, records, installed, "local");
  return yield* Effect.tryPromise({
    try: () => captureLocalChanges({ folder, platform: context.platform, skills, links, previous: previous.value, mirror, instructions, rendered }),
    catch: (error) => new CanonicalFolderError({ path: folder, message: String(error) }),
  });
});

/**
 * Plan one follower run from a verified Source revision, in three parts:
 *
 * 1. The managed mirror: every authorized file and skill item at the same
 *    place in this machine's `~/.canonfig/`, plus a `canonfig.jsonc` rendered
 *    from the authorized JSON items. Mirror items use the three-way
 *    `replace-if-unmodified` rule, so a local edit is Follower Drift: kept
 *    and reported. It holds up nothing else, since 3 never reads it.
 * 2. Tools and credentials, applied as published.
 * 3. The projection of the mirror (as this run writes it, read from memory)
 *    plus `local/` into the listed, installed and not excluded harnesses.
 *    Projected resources follow the mirror. Each config file also waits for
 *    the tools its MCP servers require. Every retirement outside the
 *    folder (a projected output or tool the revision no longer has) runs
 *    after the mirror too, so a failed mirror write stops the run before it.
 *    Retirements inside the folder stay first: a mirror path handed from one
 *    item to another is removed before it is written.
 */
const planFollowerRun = Effect.fn("FollowerOrchestration.planRun")(function*(
  fetched: FetchedRevision,
  configuration: FollowerSynchronizationConfiguration,
  appliedResources: ReadonlyArray<AppliedResourceRecord>,
  environment: (name: string) => string | undefined,
) {
  const machine = yield* MachineState;
  const repository = yield* StateRepository;
  const folder = dirname(configuration.stateLocation);
  const folderPath = yield* machine.normalizePath({ path: folder });
  const inFolder = (path: string) => machine.normalizePath({ path, base: folderPath }).pipe(Effect.map((resolved) => resolved.absolute));
  const decoded = yield* decodeSpecs(fetched);
  const built: Array<BuiltResource> = [];
  const mirrorFiles = new Map<string, FolderFile>();
  const entries: Array<MirrorEntry> = [];
  const mirrored: Array<ResourceId> = [];
  for (const entry of decoded) {
    const item = mirrorItem({ ...entry.resource, spec: entry.spec });
    if (item === undefined) {
      return yield* configurationError(
        "invalid-profile",
        `revision ${fetched.metadata.id} holds resource ${entry.resource.id}, which is not a Canonical Folder item; publish ~/.canonfig/ again on the Source with this release`,
      );
    }
    if (item.kind === "entry") {
      entries.push(item);
      continue;
    }
    const { verify, ...published } = entry.resource;
    const hydration = desiredFor(entry.spec, entry.content);
    if (item.kind === "file") {
      built.push({
        resource: { ...published, spec: undefined, target: yield* inFolder(item.path), dependsOn: [], blobs: [], groups: undefined },
        entry: { resource: published.id, desired: hydration.desired, verification: verify },
        artifacts: hydration.artifacts,
      });
      mirrored.push(published.id);
      const files = entry.spec.kind === "file"
        ? [{ path: item.path, blob: entry.spec.blob, executable: entry.spec.executable }]
        : entry.spec.kind === "skill"
        ? entry.spec.files.map((file) => ({ path: `${item.path}/${file.path}`, blob: file.blob, executable: file.executable }))
        : [];
      for (const file of files) {
        mirrorFiles.set(file.path, { content: contentFor(entry.content, file.blob), executable: file.executable });
      }
      continue;
    }
    if (item.entry !== undefined) entries.push(item.entry);
    const tool = hydration.desired.kind === "tool" ? hydration.desired : undefined;
    // `agentInstall.paths` are authored once for every follower, so `~`
    // means this follower's home. Resolving them here gives the Agent Task,
    // the harness bounds check and the agent itself the absolute paths the
    // follower's `--allow-path` values are stored as.
    const desired = tool?.agentInstall === undefined ? hydration.desired : {
      ...tool,
      agentInstall: {
        ...tool.agentInstall,
        paths: yield* Effect.forEach(tool.agentInstall.paths, (path) =>
          machine.normalizePath({ path }).pipe(Effect.map((normalized) => normalized.absolute))
        ).pipe(Effect.mapError(() =>
          configurationError("invalid-profile", `Cannot resolve agentInstall paths for ${published.id}`)
        )),
      },
    };
    built.push({
      resource: { ...published, groups: undefined, dependsOn: [], blobs: [] },
      entry: { resource: published.id, desired, verification: verify },
      artifacts: [],
    });
  }
  const configContent = encoder.encode(renderMirrorConfig(entries));
  mirrorFiles.set("canonfig.jsonc", { content: configContent, executable: false });
  built.push(fileResource(mirrorConfigResource, yield* inFolder("canonfig.jsonc"), "replace-if-unmodified", configContent, false));
  mirrored.push(mirrorConfigResource);

  let loaded = yield* Effect.tryPromise({
    try: () => loadCanonicalFolder(folder, mirrorFiles),
    catch: (error) =>
      error instanceof CanonicalFolderError
        ? error
        : new CanonicalFolderError({ path: folder, message: String(error) }),
  });
  const context = yield* rootContext(environment);
  // Ingestion writes through the authoring path, which checks the folder policy on disk. A revision that changes
  // canonfig.jsonc (for example, one that newly allows a local category) is applied first, and the next sync ingests
  // under the policy it brought; otherwise a waiting foreign item could block the very revision that permits it.
  const diskConfig = yield* Effect.tryPromise({
    try: () => readFile(join(folder, "canonfig.jsonc")).catch((error) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
      throw error;
    }),
    catch: (error) => new CanonicalFolderError({ path: folder, message: String(error) }),
  });
  const policyCurrent = diskConfig !== undefined && Buffer.from(configContent).equals(diskConfig);
  const installed = new Set((yield* detectHarnesses(context, folder))
    .filter((entry) => entry.installed)
    .map((entry) => entry.harness));
  const takeovers = yield* repository.loadHarnessTakeovers();
  const authoringTarget = { folder, scope: "local" as const, statePath: configuration.stateLocation };
  // Edits to projected skills and instructions become local changes before anything is written over them.
  const captured = yield* captureEdits(folder, context, takeovers, appliedResources, loaded, installed, mirrorFiles);
  let editedFiles: ReadonlyMap<string, FolderFile> | undefined;
  if (captured !== undefined && captured.changes.length > 0) {
    const { files } = yield* readAuthoringSnapshot(authoringTarget);
    ({ loaded, files: editedFiles } = yield* previewAuthoringItems(authoringTarget, files, captured.changes, mirrorFiles));
  }
  const admission = loaded.local.shield?.enabled ? yield* prepareShield({
    target: authoringTarget, files: editedFiles,
    context, loaded, installed, mirror: mirrorFiles, applied: appliedResources, projection: policyCurrent ? "apply" : "inspect",
  }) : undefined;
  loaded = admission?.preview ?? loaded;
  // A listed harness projects only once installed; until then it is reported
  // and its earlier outputs are held, and the run can still converge.
  const notInstalled = loaded.model.harnesses.filter((harness) => !installed.has(harness));
  const projectionApplied = releaseExcludedSkillRecords(appliedResources, loaded.local.excludeSkills);
  const projection = yield* buildProjection(loaded, context, takeovers, projectionApplied, notInstalled, "local");
  const authorized = new Set<string>(built.map((item) => item.resource.id));
  const pluginTools = projection.requiredPluginTools;
  for (const id of pluginTools) if (!authorized.has(id)) return yield* configurationError("invalid-profile", `Native Plugin requires ${id}, which this follower is not authorized to receive`);
  // Harnesses run hook scripts from the mirror itself, so new hooks wait for an edited script. Everything else is
  // projected from the revision, and rules a harness links to stay readable where they are.
  const hookScripts = built.flatMap(({ resource }) => {
    const path = relative(folderPath.absolute, resource.target);
    return path.startsWith(`hooks${sep}`) ? [resource.id] : [];
  });
  const callsHooks = (item: BuiltResource) => item.resource.id.startsWith("runtime:") || item.resource.dependsOn.some((id) => id.startsWith("runtime:"));
  const published = mirrored.filter((id) => !hookScripts.includes(id));
  const toolId = Schema.decodeUnknownSync(ResourceId);
  const prerequisites = [...published, ...[...pluginTools].map((id) => toolId(id))].sort();
  for (const item of projection.built) {
    const mcpTools = projection.mcpToolsBySurface.get(item.resource.id) ?? [];
    const dependsOn = new Set([...item.resource.dependsOn, ...prerequisites]);
    for (const id of mcpTools) if (authorized.has(id)) dependsOn.add(toolId(id));
    if (callsHooks(item)) for (const script of hookScripts) dependsOn.add(script);
    built.push({ ...item, resource: { ...item.resource, dependsOn: [...dependsOn] } });
  }
  const current = new Set(built.map((item) => item.resource.id));
  const heldConsumers = appliedResources.some((record) => parseSurfaceResourceId(record.resource) !== undefined && projection.isHeld(record));
  // Generated instructions link to rules; hook runners execute scripts in place.
  // Keep both until every retained consumer can stop referencing them.
  const isLinkedFile = (target: string | undefined) => {
    if (target === undefined) return false;
    const path = relative(folderPath.absolute, target);
    return path.startsWith(`hooks${sep}`) || path.startsWith(`rules${sep}`);
  };
  const retired = projectionApplied.filter((record) =>
    !current.has(record.resource) && !projection.isHeld(record) && !(heldConsumers && isLinkedFile(record.target))
  );
  const consumers = [...projection.built.map((item) => item.resource.id), ...retired.map((record) => record.resource)]
    .filter((id) => parseSurfaceResourceId(id) !== undefined);
  const planned = yield* planBuilt({
    follower: configuration.follower.id,
    origin: "revision",
    originDigest: fetched.metadata.metadataDigest,
    removedByShield: [...admission?.removed ?? [], ...(captured?.links ?? []).map((link) => link.path)],
    storedEdits: captured?.stored,
    hold: { kept: admission?.held ?? [], blocksNothing: published },
    sourceRevision: Schema.decodeUnknownSync(ProfileRevisionId)(fetched.metadata.id),
    built,
    retired,
    retiredDependsOn: (record) => {
      if (isLinkedFile(record.target)) return consumers;
      if (record.target === undefined || !isAbsolute(record.target)) return published;
      const fromFolder = relative(folderPath.absolute, record.target);
      const inside = fromFolder !== ".." && !fromFolder.startsWith(`..${sep}`) && !isAbsolute(fromFolder);
      return inside ? [] : published;
    },
    appliedResources: projectionApplied,
  });
  return {
    ...planned,
    // Rollback restores current ownership; see planFolder.
    appliedResources,
    takeovers: plannedTakeovers(projection.takeovers, planned),
    diagnostics: [
      ...projection.diagnostics,
      ...heldDiagnostics(planned),
      ...(captured?.items ?? []).map((item) => ({ code: "LOCAL_CHANGE_STORED", level: "info" as const,
        message: `Stored this machine's edit to ${item === "instructions" ? "the global instructions" : item}` })),
      ...(admission?.warnings ?? []).map(message => ({ code: "SHIELD_WARNING", level: "warning" as const, message })),
    ],
    harnesses: projection.harnesses,
    notInstalled,
    backups: loaded.local.backups,
    admission,
    admissionDigest: captured?.digest === undefined ? admission?.digest : sha256Hex(`${captured.digest}\0${admission?.digest ?? ""}`),
    /** Everything Shield keeps from this machine, stored before the run writes over any of it. */
    admit: Effect.gen(function*() {
      if (captured !== undefined) yield* checkSkillLinks(captured.links);
      if (captured !== undefined && captured.changes.length > 0) yield* writeAuthoringItemsLocked(authoringTarget, captured.changes);
      if (captured !== undefined) yield* removeSkillLinks(captured.links);
      if (admission !== undefined) yield* admission.apply;
    }),
    home: context.home,
    delivery: Effect.gen(function*() {
      if (!loaded.localItems.length) return undefined;
      const records = yield* repository.loadAppliedResources(configuration.follower.id);
      return yield* Effect.promise(() => localDelivery(loaded, projection, records));
    }),
  };
});

/**
 * The follower's record of a run's revision as a profile revision, under the
 * run's revision id: what `status` reports as the published revision this
 * machine applied. The id is content-addressed, so equal runs store equal
 * records.
 */
const persistableRevision = (
  revision: PlanningLocalRevision,
  metadata: RevisionMetadata,
): ProfileRevision => {
  const canonicalBytes = canonicalJson(
    Schema.decodeUnknownSync(Schema.MutableJson)({
      sourceRevision: metadata.id,
      metadataDigest: metadata.metadataDigest,
      resources: metadata.resources,
    }),
  );
  return {
    id: revision.id,
    // One record per run revision (`<source revision>:view:<digest>`), so its
    // profile carries the same suffix: two runs of one Source revision that
    // project differently must not share a (profile, sequence) row.
    profileId: Schema.decodeUnknownSync(ProfileId)(`${metadata.profileId}${revision.id.slice(metadata.id.length)}`),
    sequence: metadata.sequence,
    canonicalBytes,
    digest: sha256Hex(canonicalBytes),
    signature: Schema.decodeUnknownSync(SourceSignature)(metadata.sourceSignature),
    publishedAt: metadata.publishedAt,
    resources: revision.resources.filter((resource) => !revision.removedResources?.includes(resource.id)),
    groups: [],
    scheduleDefault: metadata.scheduleDefault,
  };
};

const originWithinHarnessBounds = (
  origin: string,
  configuration: FollowerAgentHarnessConfiguration,
): boolean => {
  try {
    const normalized = new URL(origin).origin;
    return configuration.allowedOrigins.some((allowed) =>
      new URL(allowed).origin === normalized
    );
  } catch {
    return false;
  }
};

const harnessConfigurationIssue = (
  configuration: FollowerAgentHarnessConfiguration,
): string | undefined => {
  if (configuration.executable.trim() !== configuration.executable) {
    return "agent harness executable reference is invalid";
  }
  if (
    configuration.environment?.some((entry) =>
      entry.name.trim() !== entry.name || entry.name.includes("=")
    ) === true
  ) {
    return "agent harness environment overrides are invalid";
  }
  if (configuration.allowedPaths.some((path) => path.trim() !== path)) {
    return "agent harness path bounds are invalid";
  }
  if (
    configuration.allowedExecutables.some((executable) =>
      executable.trim() !== executable
    )
    || configuration.executableAuthorizations?.some((authorization) =>
      authorization.executable.trim() !== authorization.executable
    ) === true
  ) {
    return "agent harness executable bounds are invalid";
  }
  if (
    configuration.executableAuthorizations?.some((authorization) =>
      isNestedCommandLauncher(authorization.executable)
    ) === true
  ) {
    return "agent harness executable bounds include an unboundable nested-command launcher";
  }
  if (
    configuration.executableAuthorizations?.some((authorization) =>
      authorization.behavior === "script-interpreter"
    ) === true
  ) {
    return "agent harness script-interpreter execution requires an unavailable cross-platform sandbox";
  }
  for (const origin of configuration.allowedOrigins) {
    try {
      const url = new URL(origin);
      if (url.protocol !== "https:" || url.origin !== origin) {
        return "agent harness origin bounds must be exact HTTPS origins";
      }
    } catch {
      return "agent harness origin bounds are invalid";
    }
  }
  return undefined;
};

const boundedTask = (
  task: PlannedSynchronization["agentTasks"][number],
  configuration: FollowerAgentHarnessConfiguration,
) =>
  Effect.gen(function*() {
    const allowedExecutables: Array<string> = [];
    for (const executable of task.allowedExecutables) {
      if (yield* executableAllowed(
        executable,
        configuration.allowedExecutables,
        configuration.environment,
        task.allowedPaths[0] ?? process.cwd(),
      )) {
        allowedExecutables.push(executable);
      }
    }
    // Authorizations may only claim executables that survived the harness
    // allowlist; otherwise the bounded task would over-claim its bounds.
    const boundedAuthorizations = task.executableAuthorizations?.filter(
      (authorization) => allowedExecutables.includes(authorization.executable),
    );
    return {
      ...task,
      allowedPaths: task.allowedPaths.filter((path) =>
        configuration.allowedPaths.some((root) => pathWithin(path, root))
      ),
      allowedExecutables,
      executableAuthorizations: boundedAuthorizations,
      allowedOrigins: task.allowedOrigins.filter((origin) =>
        originWithinHarnessBounds(origin, configuration)
      ),
      forbidden: [...new Set([
        ...task.forbidden,
        ...(["elevation", "login", "restart", "reboot"] as const).filter(
          (capability) => !configuration.allowedCapabilities.includes(capability),
        ),
      ])],
    };
  });

const recanonicalizePlan = (
  plan: PlannedSynchronization,
  actions: PlannedSynchronization["actions"],
): PlannedSynchronization => {
  const body = {
    revision: plan.revision,
    follower: plan.follower,
    requiredBlobs: plan.requiredBlobs,
    actions,
    agentTasks: plan.agentTasks,
  };
  const encoded = canonicalJson(Schema.decodeUnknownSync(Schema.MutableJson)(
    JSON.parse(JSON.stringify(body)),
  ));
  return { ...body, encoded, digest: sha256Hex(encoded) };
};

const agentConfigurationFor = (
  configuration: FollowerSynchronizationConfiguration,
  scheduled: boolean,
  signal?: AbortSignal,
): SynchronizationAgentConfiguration => ({
  policy: configuration.agentPolicy,
  harness: configuration.agentHarness === undefined
    ? undefined
    : {
      harness: configuration.agentHarness.kind,
      executable: configuration.agentHarness.executable,
      model: configuration.agentHarness.model,
      arguments: configuration.agentHarness.arguments,
      environment: configuration.agentHarness.environment,
      secretBindings: configuration.agentHarness.secretBindings,
      maximumInputBytes: configuration.agentHarness.maximumInputBytes,
      allowedPaths: configuration.agentHarness.allowedPaths,
      allowedExecutables: configuration.agentHarness.allowedExecutables,
      executableAuthorizations: configuration.agentHarness.executableAuthorizations,
      allowedOrigins: configuration.agentHarness.allowedOrigins,
      allowedCapabilities: configuration.agentHarness.allowedCapabilities,
    },
  scheduled,
  signal,
});

/**
 * Brings the native synchronization job in line with the follower's decision,
 * after a converged run, and says what it did.
 *
 * Deliberately outside the resource transaction, and deliberately failure
 * tolerant. A scheduler that does not work is operational degradation on this
 * machine, not a reason to undo configuration that applied correctly: the
 * schedule used to be a planned action, so a host without a working user
 * scheduler failed the whole run and rolled it back, and could never converge.
 *
 * Only an explicit decision installs a job (`schedule set`, or `schedule set
 * --default` to follow the profile). An armed job whose rendered binding
 * (runtime, entrypoint, argv) went stale is re-rendered with its cadence
 * intact. A job deleted, disabled, stopped, or overridden outside Canonfig is
 * left as is and reported; sync used to recreate and re-enable it silently.
 * A job that exists without any decision (a v2.x `schedule set`, or a v3.x
 * profile default installed without consent) is kept, never deleted.
 */
const reconcileSchedule = Effect.fn(
  "FollowerOrchestration.reconcileSchedule",
)(function*(
  configuration: FollowerSynchronizationConfiguration,
  scheduleDefault: RevisionMetadata["scheduleDefault"],
  scheduleManager: ScheduleManagerService | undefined,
): Effect.fn.Return<ScheduleSyncReport | undefined> {
  const override = configuration.scheduleOverride;
  // `schedule remove` already removed the job; anything there now is the user's.
  if (scheduleManager === undefined || override?.kind === "disabled") return undefined;
  const failed = (error: { readonly message: string }) =>
    Effect.succeed<ScheduleSyncReport>({
      action: "failed",
      detail: `the native schedule could not be reconciled: ${error.message}`,
    });
  const desired = desiredScheduleInput(override, scheduleDefault);
  if (desired !== undefined) {
    return yield* scheduleManager.reconcile(desired).pipe(
      Effect.map((result): ScheduleSyncReport => ({
        action: result.action,
        state: result.status.state,
        detail: result.status.detail,
      })),
      Effect.catch(failed),
    );
  }
  if (override?.kind === "inherit") {
    // The follower chose to follow the profile, and the profile withdrew it.
    return yield* scheduleManager.remove().pipe(
      Effect.map((result): ScheduleSyncReport | undefined =>
        result.change === "removed"
          ? {
            action: "removed",
            detail: "the profile no longer declares a schedule default, so the inherited native schedule was removed; run `canonfig schedule set <calendar>` to keep one",
          }
          : undefined
      ),
      Effect.catch(failed),
    );
  }
  return yield* scheduleManager.status().pipe(
    Effect.map((status): ScheduleSyncReport | undefined =>
      status.state !== "not-installed"
        ? { action: "kept-unmanaged", state: status.state, detail: unmanagedScheduleDetail }
        : scheduleDefault === undefined
        ? undefined
        : { action: "available", detail: scheduleAvailableDetail(scheduleDefault) }
    ),
    Effect.catch(failed),
  );
});

const persistProfileScheduleDefault = Effect.fn(
  "FollowerOrchestration.persistProfileScheduleDefault",
)(function*(
  configuration: FollowerSynchronizationConfiguration,
  scheduleDefault: RevisionMetadata["scheduleDefault"],
) {
  const repository = yield* StateRepository;
  const state = yield* repository.loadState(configuration.follower.id);
  if (state.sourceIdentity === undefined) return;
  yield* repository.saveFollowerSynchronizationConfiguration({
    expectedConfiguration: configuration,
    sourceIdentity: state.sourceIdentity,
    configuration: {
      ...configuration,
      scheduleDefault,
      updatedAt: new Date().toISOString(),
    },
  });
});

export const resolveAgentTasks = Effect.fn("FollowerOrchestration.resolveAgentTasks")(
  function*(
    configuration: FollowerSynchronizationConfiguration,
    plan: PlannedSynchronization,
    scheduled: boolean,
    signal?: AbortSignal,
    planning = false,
    agentOverride?: AgentResolver,
  ) {
    const noResolutions: ReadonlyArray<AgentResolutionOutcome> = [];
    if (
      plan.agentTasks.length === 0
      || configuration.agentPolicy === "deterministic-only"
    ) {
      return {
        plan,
        agentResolutions: noResolutions,
      };
    }
    const harness = configuration.agentHarness;
    const harnessIssue = harness === undefined
      ? "Agent harness is not configured"
      : harnessConfigurationIssue(harness);
    if (harness === undefined || harnessIssue !== undefined) {
      const actions = plan.actions.map((action) =>
        action.detail.kind === "agent-task"
          ? {
            ...action,
            kind: "human-action" as const,
            detail: {
              kind: "human-action" as const,
              reason: `${harnessIssue} for ${action.detail.summary}`,
              instructions:
                "Configure a supported bounded agent harness, or switch to deterministic-only policy, then rerun synchronization.",
            },
          }
          : action
      );
      return {
        plan: recanonicalizePlan(plan, actions),
        agentResolutions: noResolutions,
      };
    }
    const agent = agentOverride ?? (yield* makeAgentResolverWithSecrets());
    const resolutions: Array<AgentResolutionOutcome> = [];
    const replacements = new Map<string, "resolved" | "human">();
    const reasons = new Map<string, string>();
    for (const task of plan.agentTasks) {
      const bounded = yield* boundedTask(task, harness);
      const resolution = yield* agent.resolve({
        policy: planning ? "agent-propose" : configuration.agentPolicy,
        task: bounded,
        harness: {
          harness: harness.kind,
          executable: harness.executable,
          model: harness.model,
          arguments: harness.arguments,
          environment: harness.environment,
          secretBindings: harness.secretBindings,
          maximumInputBytes: harness.maximumInputBytes,
          allowedPaths: harness.allowedPaths,
          allowedExecutables: harness.allowedExecutables,
          executableAuthorizations: harness.executableAuthorizations,
          allowedOrigins: harness.allowedOrigins,
          allowedCapabilities: harness.allowedCapabilities,
        },
        scheduled,
        signal,
      }).pipe(
        Effect.match({
          onFailure: (error) => ({ error }),
          onSuccess: (outcome) => ({ outcome }),
        }),
      );
      if ("error" in resolution) {
        const reason =
          `Configured agent harness could not safely resolve the task: ${resolution.error.message.slice(0, 1024)}`;
        replacements.set(task.id, "human");
        reasons.set(task.id, reason);
        // Report the refusal rather than dropping it. A plan used to compute
        // this and discard it, so the agent task showed unchanged with an
        // empty agentResolutions and no reason at all.
        resolutions.push({ outcome: "refused", task: bounded, reason });
        continue;
      }
      resolutions.push(resolution.outcome);
      replacements.set(
        task.id,
        resolution.outcome.outcome === "applied" ? "resolved" : "human",
      );
      if (resolution.outcome.outcome === "proposed") {
        reasons.set(
          task.id,
          `Agent proposal requires human review: ${resolution.outcome.proposal.summary}`,
        );
      }
    }
    const actions = plan.actions.map((action) => {
      if (action.detail.kind !== "agent-task") return action;
      if (planning) return action;
      const replacement = replacements.get(action.detail.taskId);
      if (replacement === "resolved") {
        return {
          ...action,
          kind: "no-op" as const,
          detail: { kind: "no-op" as const },
        };
      }
      return {
        ...action,
        kind: "human-action" as const,
        detail: {
          kind: "human-action" as const,
          reason: reasons.get(action.detail.taskId)
            ?? `Bounded agent task requires resolution: ${action.detail.summary}`,
          instructions:
            `Resolve task ${action.detail.taskId} under the configured bounds, then rerun synchronization.`,
        },
      };
    });
    return {
      plan: recanonicalizePlan(plan, actions),
      agentResolutions: resolutions,
    };
  },
);

/**
 * `canonfig sync` on a follower: fetch and verify the latest authorized
 * revision, then plan and (with `apply`) run its mirror, tools and
 * projection as one journaled run. See {@link planFollowerRun}. The caller of
 * an apply holds the run lock.
 */
export const applyFollowerSynchronization = Effect.fn(
  "FollowerOrchestration.synchronize",
)(function*(
  stateLocation: string,
  mode: "plan" | "apply",
  projection: LocalSyncOptions,
  signal?: AbortSignal,
  scheduled = false,
  endpointOverride?: string,
  overrides?: {
    readonly expectedFollower?: string | undefined;
    readonly agentResolution?: AgentResolver | undefined;
    readonly scheduleManager?: ScheduleManagerService | null | undefined;
  },
) {
  const repository = yield* StateRepository;
  const machine = yield* MachineState;
  const agentResolution = overrides?.agentResolution ?? (yield* makeAgentResolverWithSecrets());
  const scheduleManager = overrides?.scheduleManager === null
    ? undefined
    : overrides?.scheduleManager ?? (yield* makeScheduleManager());
  const configuration = yield* loadFollowerSynchronizationConfiguration(
    stateLocation,
  );
  if (overrides?.expectedFollower !== undefined && configuration.follower.id !== overrides.expectedFollower) {
    return yield* configurationError("stale", "Follower enrollment changed before the watcher could sync.");
  }
  const progress = yield* CurrentSyncProgress;
  progress?.enter("fetching");
  const selected = yield* selectedRevision(configuration, undefined, signal, endpointOverride);
  const fetched = yield* fetchRevision({
    ...transportInput(configuration, signal, endpointOverride),
    revisionId: selected.id,
    cacheDirectory: configuration.cacheDirectory,
    maximumMetadataBytes:
      configuration.scheduledInvocation.maximumMetadataBytes,
    maximumBundleBytes: configuration.scheduledInvocation.maximumBundleBytes,
  }).pipe(Effect.provideService(MachineState, machine));
  progress?.enter("planning");
  const appliedResources = yield* repository.loadAppliedResources(
    configuration.follower.id,
  );
  if (mode === "apply") {
    const takeovers = yield* repository.loadHarnessTakeovers();
    yield* cleanupAbandonedStagingEntries(appliedResources, [
      dirname(stateLocation),
      ...takeovers.map((entry) => entry.root),
    ]).pipe(Effect.provideService(MachineState, machine));
  }
  const followerPlan = yield* planFollowerRun(fetched, configuration, appliedResources, projection.environment);
  // `sync --plan` must not accept a target this machine cannot write; the
  // apply repeats the check before it records the run.
  yield* preflightPathLengths(followerPlan.plan.actions, followerPlan.revision.desired);
  const backup = !projection.noBackup && followerPlan.backups;
  const agent = agentConfigurationFor(configuration, scheduled, signal);
  const planDigest = synchronizationReviewDigest(followerPlan.plan, backup, agent, followerPlan.admissionDigest);
  if (mode === "apply" && projection.expectedPlanDigest !== undefined && projection.expectedPlanDigest !== planDigest) {
    return yield* new SynchronizationPlanChangedError({});
  }
  if (mode === "apply") yield* followerPlan.admit;
  const noAgentResolutions: ReadonlyArray<AgentResolutionOutcome> = [];
  // `agent-propose` records a proposal and stops, which is what the operator
  // documentation and the glossary describe. Apply used to skip resolution
  // entirely and turn every Agent Task straight into a human action without
  // ever invoking the harness, so no proposal was ever recorded.
  //
  // Resolving here is safe for both cases this covers: planning asks the
  // harness to propose, and `agent-propose` proposes by definition, so neither
  // mutates the machine before the run begins. `agent-apply` still resolves
  // inside the run, where its mutation is journaled for recovery.
  const resolveBeforeRun = mode === "plan"
    || configuration.agentPolicy === "agent-propose";
  const planned = resolveBeforeRun
    ? yield* resolveAgentTasks(
      configuration,
      followerPlan.plan,
      scheduled,
      signal,
      mode === "plan",
      agentResolution,
    )
    : { plan: followerPlan.plan, agentResolutions: noAgentResolutions };
  const appliedAgentResolutions: Array<AgentResolutionOutcome> = [];
  const journaledAgentResolution: AgentResolver | undefined = mode === "apply"
    ? {
      resolve: (input) =>
        agentResolution.resolve(input).pipe(
          Effect.tap((outcome) =>
            Effect.sync(() => {
              appliedAgentResolutions.push(outcome);
            })
          ),
        ),
    }
    : undefined;
  const base = {
    mode,
    planDigest,
    noBackup: projection.noBackup === true ? true : undefined,
    revision: selected.id,
    downloadedBlobs: fetched.downloadedBlobs,
    reusedBlobs: fetched.reusedBlobs,
    harnesses: followerPlan.harnesses.map((entry) => ({ harness: entry.harness, root: entry.layout.root })),
    notInstalled: followerPlan.notInstalled.length === 0 ? undefined : followerPlan.notInstalled,
    takeovers: takeoverSummary(followerPlan.takeovers, backup),
    diagnostics: followerPlan.diagnostics.length === 0 ? undefined : followerPlan.diagnostics,
  };
  if (mode === "plan") {
    // Planning never touches the native scheduler: it only discloses a
    // profile default the follower has not consented to.
    const schedule: ScheduleSyncReport | undefined =
      configuration.scheduleOverride === undefined && fetched.metadata.scheduleDefault !== undefined
        ? { action: "available", detail: scheduleAvailableDetail(fetched.metadata.scheduleDefault) }
        : undefined;
    const adoptionReviews = projection.reviewLocal === true
      ? yield* writeAdoptionReviews(stateLocation, planned.plan, followerPlan.artifacts)
      : undefined;
    return {
      ...base,
      plan: planned.plan,
      agentResolutions: planned.agentResolutions,
      schedule,
      warnings: undefined,
      adoptionReviews,
      outcome: undefined,
    };
  }
  yield* repository.publishRevision({
    revision: persistableRevision(followerPlan.revision, fetched.metadata),
  });
  const result = yield* runProjection({
    statePath: stateLocation,
    follower: configuration.follower.id,
    planned: { ...followerPlan, plan: planned.plan },
    backup,
    home: followerPlan.home,
    agent,
    agentResolution: journaledAgentResolution,
    limits: {
      // The transport timeout used to be passed here, which killed any
      // installer or `command` verification that ran longer than 10 seconds.
      processTimeoutMilliseconds: localProcessTimeout(configuration),
    },
  });
  const outcome = result.outcome;
  const schedule = outcome.outcome === "Converged"
    ? yield* persistProfileScheduleDefault(
      configuration,
      fetched.metadata.scheduleDefault,
    ).pipe(Effect.andThen(reconcileSchedule(
      configuration,
      fetched.metadata.scheduleDefault,
      scheduleManager,
    )))
    : undefined;
  // Files a client reads only after its own trust or review step: say which
  // step, since Canonfig cannot see it and `clientLoaded` stays not-verified.
  const clientSteps = outcome.outcome === "Converged"
    ? clientReviewSteps(plannedFileChanges(planned.plan.actions))
    : [];
  return {
    ...base,
    agentResolutions: appliedAgentResolutions,
    syncStats: progress?.snapshot(),
    snapshot: result.snapshot,
    delivery: yield* followerPlan.delivery,
    outcome,
    schedule,
    warnings: result.warnings,
    clientSteps: clientSteps.length === 0 ? undefined : clientSteps,
  };
});

/** {@link applyFollowerSynchronization} for a caller that does not hold the run lock. */
export const synchronizeFollower = (...args: Parameters<typeof applyFollowerSynchronization>) => {
  const synchronization = applyFollowerSynchronization(...args);
  return args[1] === "plan" ? synchronization : trackSync(withRunLock(args[0], "sync --apply", synchronization));
};
