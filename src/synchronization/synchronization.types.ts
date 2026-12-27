import type {
  AgentTaskId,
  BlobId,
  ContentDigest,
  FollowerId,
  ProfileRevisionId,
  RunId,
  ResourceId,
} from "../domain/brand.ts";
import type { AgentPolicy } from "../domain/identity.ts";
import type { ProfileRevision, PublishedResource } from "../domain/profile.ts";
import type { VerificationInput } from "../domain/profile.ts";
import type {
  AppliedDirectoryEntry,
  AppliedResourceRecord,
  DriftConflict,
  ExecutableAuthorization,
  HumanAction,
  ObservedResourceState,
  PlannedAction,
  SynchronizationPlan,
} from "../domain/synchronization.ts";
import type {
  BuildPolicy,
  Platform,
  RecipeIndexPolicy,
  RecipeMethod,
  RecipeSource,
} from "../domain/resource.ts";
import type { RecipeVersionPolicy } from "../domain/recipe-versions.ts";
import type { AgentHarnessConfiguration } from "../agent/agent-resolution.types.ts";
import type { AgentResolver } from "../agent/agent-resolution.ts";

/** Transfer metadata is deliberately separate from a resource's Apply Policy. */
export interface AvailableBlob {
  readonly id: BlobId;
  readonly bytes: number;
}

/** Canonical details needed to plan kind-specific behavior. */
export type DesiredResource =
  | {
    readonly kind: "file";
    readonly digest: ContentDigest;
    readonly executable: boolean;
    readonly mode: number;
    readonly symlinkTo?: string | undefined;
  }
  | {
    readonly kind: "directory";
    readonly mode: number;
    readonly directories: ReadonlyArray<DesiredDirectory>;
    readonly files: ReadonlyArray<DesiredFile>;
  }
  | {
    readonly kind: "config";
    readonly digest: ContentDigest;
    readonly format: "toml" | "json" | "yaml";
    readonly keys: ReadonlyArray<string>;
    /**
     * Keys Canonfig stops owning after this run; the Applied Resource Record
     * keeps only the rest. A released key in `keys` is written first (a
     * restore giving some keys of a file back while Canonfig keeps the
     * others). A released key outside `keys` is given back as it is: not
     * written, removed or checked (a key claim).
     */
    readonly releases?: ReadonlyArray<string> | undefined;
    /**
     * The desired content holds values resolved from this machine's secret
     * store (an authored resource's `fromSecret`). The file is then kept
     * owner-only (0600, a private ACL on Windows), and parser messages about
     * it are withheld because they can quote its text.
     */
    readonly holdsSecrets?: boolean | undefined;
  }
  | {
    readonly kind: "skill";
    readonly digest: ContentDigest;
    readonly mode: number;
    readonly directories: ReadonlyArray<DesiredDirectory>;
    readonly files: ReadonlyArray<DesiredFile>;
  }
  | {
    readonly kind: "tool";
    readonly toolId: string;
    readonly recipes: ReadonlyArray<ToolRecipe>;
    readonly loginRequired: boolean;
    readonly loginInstructions?: string | undefined;
    /**
     * Declared bounds for installing this tool with a bounded agent. Absent
     * means an agent may not install it, and an unresolvable tool becomes a
     * human action rather than a task with bounds nothing can satisfy.
     */
    readonly agentInstall?: {
      readonly paths: ReadonlyArray<string>;
      readonly origins?: ReadonlyArray<string> | undefined;
    } | undefined;
  }
  | {
    readonly kind: "credential";
    readonly reference: string;
    readonly instructions: string;
  };

export interface DesiredFile {
  readonly path: string;
  readonly digest: ContentDigest;
  readonly executable: boolean;
  readonly mode: number;
  readonly symlinkTo?: string | undefined;
}

export interface DesiredDirectory {
  readonly path: string;
  readonly mode: number;
}

export interface ToolRecipe {
  readonly platform: Platform;
  readonly method: RecipeMethod;
  readonly package: string;
  readonly version?: string | undefined;
  readonly versionPolicy?: RecipeVersionPolicy | undefined;
  readonly indexPolicy?: RecipeIndexPolicy | undefined;
  readonly source?: RecipeSource | undefined;
  readonly buildPolicy?: BuildPolicy | undefined;
  readonly upstream?: string | undefined;
  readonly architecture?: string | undefined;
  readonly artifactDigest?: string | undefined;
  readonly entrypoint?: string | undefined;
  readonly dependencyPolicy?: string | undefined;
  readonly executionContext?: string | undefined;
}

export interface DesiredResourceEntry {
  readonly resource: ResourceId;
  readonly desired: DesiredResource;
  readonly verification: VerificationInput;
}

export interface ObservedResourceEntry {
  /** MachineState-resolved filesystem target used for cross-resource ownership. */
  readonly resolvedTarget?: string | undefined;
  readonly resource: ResourceId;
  readonly observed: ObservedResourceState;
}

/** A hydrated immutable revision: metadata plus its verified content artifacts. */
export interface PlanningProfileRevision extends ProfileRevision {
  readonly desired: ReadonlyArray<DesiredResourceEntry>;
  readonly blobs: ReadonlyArray<AvailableBlob>;
  readonly removedResources?: ReadonlyArray<ResourceId> | undefined;
}

/**
 * A revision Canonfig built on this machine. No Source signed it. `origin`
 * says what it was built from: the Canonical Folder (`sync` on the Source or
 * an unenrolled machine), a takeover snapshot (`restore`), an export archive
 * (`import`, whose `originDigest` is the archive manifest's), or a Source
 * revision a follower mirrors and projects (`revision`); `originDigest`
 * identifies that content. It is stored in `local_revisions`, never served,
 * and holds no file content: a run's content is kept beside the run until it
 * completes.
 */
export interface PlanningLocalRevision {
  readonly origin: "folder" | "snapshot" | "archive" | "revision";
  readonly id: ProfileRevisionId;
  readonly originDigest: ContentDigest;
  readonly resources: ReadonlyArray<PublishedResource>;
  readonly desired: ReadonlyArray<DesiredResourceEntry>;
  readonly blobs: ReadonlyArray<AvailableBlob>;
  readonly removedResources?: ReadonlyArray<ResourceId> | undefined;
}

/** What planning, execution and recovery read from either kind of revision. */
export type PlanningRevision = PlanningProfileRevision | PlanningLocalRevision;

/** All follower observations used by planning, including its blob cache. */
export interface ObservedState {
  readonly platform: Platform;
  readonly resources: ReadonlyArray<ObservedResourceEntry>;
  readonly availableBlobs: ReadonlyArray<BlobId>;
}

export interface SynchronizationPlannerInput {
  readonly revision: PlanningRevision;
  readonly follower: FollowerId;
  readonly observedState: ObservedState;
  readonly appliedResources: ReadonlyArray<AppliedResourceRecord>;
  /** Explicitly replaced authoring targets, observed and snapshotted by the import run. */
  readonly removeTargets?: ReadonlyArray<ResourceId> | undefined;
  /**
   * Plan every `write-file` to publish without replacing: a file that
   * appears at the target after planning fails the write instead of being
   * overwritten. `canonfig import` sets it when it may not overwrite; sync,
   * restore and follower runs never do.
   */
  readonly noReplace?: boolean | undefined;
  /** Resources a person has to settle first. They stay in the plan, so what depends on them waits. */
  readonly settleFirst?: ReadonlyMap<ResourceId, HumanAction> | undefined;
}

export type SkillDriftState =
  | "unchanged"
  | "local-only"
  | "remote-only"
  | "converged"
  | "conflicting";

export interface SkillDriftInput {
  readonly desiredDigest: ContentDigest;
  readonly observedDigest?: ContentDigest | undefined;
  readonly lastAppliedDigest?: ContentDigest | undefined;
  readonly desiredExecutable?: boolean | undefined;
  readonly observedExecutable?: boolean | undefined;
  readonly lastAppliedExecutable?: boolean | undefined;
  readonly desiredMode?: number | undefined;
  readonly observedMode?: number | undefined;
  readonly lastAppliedMode?: number | undefined;
}

export interface PlannedResourceActions {
  readonly resource: PublishedResource;
  readonly actions: ReadonlyArray<PlannedAction>;
}

export interface PlannedSynchronization extends SynchronizationPlan {
  readonly digest: ContentDigest;
  readonly requiredBlobs: ReadonlyArray<BlobId>;
  readonly agentTasks: ReadonlyArray<PlannedAgentTask>;
}

export interface PlannedAgentTask {
  readonly id: AgentTaskId;
  readonly resource: ResourceId;
  readonly summary: string;
  readonly desiredOutcome: string;
  readonly observedEvidence: ReadonlyArray<string>;
  readonly allowedPaths: ReadonlyArray<string>;
  readonly allowedExecutables: ReadonlyArray<string>;
  readonly executableAuthorizations?: ReadonlyArray<ExecutableAuthorization> | undefined;
  readonly allowedOrigins: ReadonlyArray<string>;
  readonly forbidden: ReadonlyArray<"elevation" | "login" | "restart" | "reboot">;
  readonly timeLimitSeconds: number;
  readonly outputLimitBytes: number;
  readonly verification: {
    readonly command: ReadonlyArray<string>;
  };
}

export interface ResourcePlanningContext {
  readonly resource: PublishedResource;
  readonly desired: DesiredResource;
  readonly observed: ObservedResourceState;
  readonly applied?: AppliedResourceRecord | undefined;
  readonly platform: Platform;
  /** See `SynchronizationPlannerInput.noReplace`. */
  readonly noReplace?: boolean | undefined;
}

/** Immutable content made available to the apply engine by the transport boundary. */
export interface SynchronizationArtifact {
  readonly digest: string;
  readonly content: Uint8Array;
}

export interface SynchronizationExecutionLimits {
  readonly maximumFileBytes: number;
  readonly processTimeoutMilliseconds: number;
  readonly maximumProcessOutputBytes: number;
  readonly verificationConcurrency: number;
}

export interface SynchronizationAgentConfiguration {
  readonly policy: AgentPolicy;
  readonly harness?: AgentHarnessConfiguration | undefined;
  readonly scheduled?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** The items of a shared directory a run leaves as they are, with what Canonfig last wrote there. */
export interface HeldDirectoryItems {
  /** Top-level entries, such as one skill's directory. */
  readonly names: ReadonlySet<string>;
  readonly recorded: ReadonlyArray<AppliedDirectoryEntry>;
}

/** What planning set aside for a person, while the rest of the run goes on. */
export interface HeldBack {
  readonly conflicts: ReadonlyArray<DriftConflict>;
  readonly actions: ReadonlyArray<HumanAction>;
  readonly items: ReadonlyMap<ResourceId, HeldDirectoryItems>;
  /**
   * Resources whose drift stops nothing else: a Follower's own mirror. What is projected comes from the published
   * revision, not from the mirror's files.
   */
  readonly blocksNothing: ReadonlySet<ResourceId>;
}

export interface SynchronizationRunInput {
  readonly id: RunId;
  readonly plan: PlannedSynchronization;
  readonly revision: PlanningRevision;
  readonly appliedResources?: ReadonlyArray<AppliedResourceRecord> | undefined;
  readonly artifacts: ReadonlyArray<SynchronizationArtifact>;
  readonly knownSecrets?: ReadonlyArray<string> | undefined;
  readonly limits?: Partial<SynchronizationExecutionLimits> | undefined;
  /**
   * Agent resolution is supplied only to the durable apply engine. It is not
   * part of the persisted plan and is never consulted during planning.
   */
  readonly agent?: SynchronizationAgentConfiguration | undefined;
  readonly agentResolution?: AgentResolver | undefined;
  readonly held?: HeldBack | undefined;
  /** Called immediately before an action begins mutating disk for a resource. */
  readonly onMutationStarted?: ((resource: ResourceId) => void) | undefined;
}


