import { Context, type Effect } from "effect";

import type {
  AppliedResourceRecord,
  SynchronizationOutcome,
} from "../domain/synchronization.ts";
import type {
  ContentDigest,
  CredentialReference,
  FollowerId,
  GroupName,
  ProfileId,
  ProfileRevisionId,
  ResourceId,
  RunId,
} from "../domain/brand.ts";
import type { SourceIdentity } from "../domain/identity.ts";
import type { ProfileRevision } from "../domain/profile.ts";
import type { StateRepositoryError } from "./state-repository.errors.ts";
import type {
  ArchiveEvent,
  ScheduledInvocation,
  CancelPendingEnrollmentInput,
  ConsumeEnrollmentInvitationInput,
  CreateEnrollmentInvitationInput,
  DeploymentReceipt,
  HarnessTakeover,
  EnrollmentSourceRecord,
  EnrollmentCredentialRetirement,
  EnrollmentFollowerSummary,
  EnrollmentInvitationSummary,
  FollowerCredentialRecord,
  FinalizeEnrollmentInput,
  PendingEnrollmentRecord,
  PublishRevisionInput,
  RecordCompletedRunInput,
  RegisterFollowerInput,
  RevisionApprovalRecord,
  RunEvidenceSummary,
  StateSnapshot,
  StoredEnrollmentInvitation,
  SaveFollowerSynchronizationConfigurationInput,
} from "./state-repository.types.ts";
import type { FollowerSynchronizationConfiguration } from
  "../synchronization/follower-sync-config.ts";
import type { PlanningLocalRevision } from
  "../synchronization/synchronization.types.ts";

export class StateRepository extends Context.Service<StateRepository, {
  /** Canonical SQLite filename, for cross-process lifecycle exclusion. */
  readonly databaseFile: () => Effect.Effect<string, StateRepositoryError>;
  readonly transitionScheduledInvocation: (invocation: ScheduledInvocation) => Effect.Effect<void, StateRepositoryError>;
  readonly listScheduledInvocations: () => Effect.Effect<ReadonlyArray<ScheduledInvocation>, StateRepositoryError>;
  readonly saveSourceIdentity: (
    identity: SourceIdentity,
  ) => Effect.Effect<void, StateRepositoryError>;
  readonly registerFollower: (
    input: RegisterFollowerInput,
  ) => Effect.Effect<void, StateRepositoryError>;
  readonly saveFollowerSynchronizationConfiguration: (
    input: SaveFollowerSynchronizationConfigurationInput,
  ) => Effect.Effect<void, StateRepositoryError>;
  readonly getFollowerSynchronizationConfiguration: () => Effect.Effect<
    FollowerSynchronizationConfiguration | undefined,
    StateRepositoryError
  >;
  readonly removeFollowerSynchronizationConfiguration: (
    expected: FollowerSynchronizationConfiguration,
  ) => Effect.Effect<void, StateRepositoryError>;
  readonly saveEnrollmentSource: (
    source: EnrollmentSourceRecord,
  ) => Effect.Effect<void, StateRepositoryError>;
  readonly getEnrollmentSource: () => Effect.Effect<
    EnrollmentSourceRecord | undefined,
    StateRepositoryError
  >;
  readonly listEnrollmentFollowers: () => Effect.Effect<
    ReadonlyArray<EnrollmentFollowerSummary>,
    StateRepositoryError
  >;
  readonly listEnrollmentInvitations: () => Effect.Effect<
    ReadonlyArray<EnrollmentInvitationSummary>,
    StateRepositoryError
  >;
  readonly createEnrollmentInvitation: (
    input: CreateEnrollmentInvitationInput,
  ) => Effect.Effect<void, StateRepositoryError>;
  readonly removeEnrollmentInvitation: (
    codeDigest: ContentDigest,
  ) => Effect.Effect<void, StateRepositoryError>;
  readonly findEnrollmentInvitation: (
    codeDigest: ContentDigest,
  ) => Effect.Effect<StoredEnrollmentInvitation | undefined, StateRepositoryError>;
  readonly consumeEnrollmentInvitation: (
    input: ConsumeEnrollmentInvitationInput,
  ) => Effect.Effect<void, StateRepositoryError>;
  readonly finalizeEnrollment: (
    input: FinalizeEnrollmentInput,
  ) => Effect.Effect<void, StateRepositoryError>;
  readonly cancelPendingEnrollment: (
    input: CancelPendingEnrollmentInput,
  ) => Effect.Effect<void, StateRepositoryError>;
  readonly listPendingEnrollments: () => Effect.Effect<
    ReadonlyArray<PendingEnrollmentRecord>,
    StateRepositoryError
  >;
  readonly stageEnrollmentCredential: (
    reference: CredentialReference,
  ) => Effect.Effect<void, StateRepositoryError>;
  readonly recoverEnrollmentCredentialStaging: () => Effect.Effect<
    void,
    StateRepositoryError
  >;
  readonly listEnrollmentCredentialRetirements: () => Effect.Effect<
    ReadonlyArray<EnrollmentCredentialRetirement>,
    StateRepositoryError
  >;
  readonly completeEnrollmentCredentialRetirement: (
    reference: CredentialReference,
  ) => Effect.Effect<void, StateRepositoryError>;
  readonly findFollowerCredential: (
    credentialDigest: ContentDigest,
  ) => Effect.Effect<FollowerCredentialRecord | undefined, StateRepositoryError>;
  readonly getFollowerCredential: (
    follower: FollowerId,
  ) => Effect.Effect<FollowerCredentialRecord, StateRepositoryError>;
  readonly revokeFollower: (
    follower: FollowerId,
  ) => Effect.Effect<void, StateRepositoryError>;
  readonly updateFollowerGroups: (
    follower: FollowerId,
    groups: ReadonlyArray<GroupName>,
  ) => Effect.Effect<void, StateRepositoryError>;
  readonly publishRevision: (
    input: PublishRevisionInput,
  ) => Effect.Effect<void, StateRepositoryError>;
  readonly getRevision: (
    revision: ProfileRevisionId,
  ) => Effect.Effect<ProfileRevision, StateRepositoryError>;
  readonly findRevision: (
    revision: ProfileRevisionId,
  ) => Effect.Effect<ProfileRevision | undefined, StateRepositoryError>;
  readonly getLatestRevision: (
    profile: ProfileId,
  ) => Effect.Effect<ProfileRevision | undefined, StateRepositoryError>;
  readonly listRevisions: () => Effect.Effect<
    ReadonlyArray<ProfileRevision>,
    StateRepositoryError
  >;
  readonly readRevisionBlobs: (
    blobs: ReadonlyArray<ContentDigest>,
  ) => Effect.Effect<ReadonlyMap<ContentDigest, Uint8Array>, StateRepositoryError>;
  readonly recordLocalRevision: (
    revision: PlanningLocalRevision,
    recordedAt: string,
  ) => Effect.Effect<void, StateRepositoryError>;
  readonly loadHarnessTakeovers: () => Effect.Effect<
    ReadonlyArray<HarnessTakeover>,
    StateRepositoryError
  >;
  readonly recordHarnessTakeovers: (
    takeovers: ReadonlyArray<HarnessTakeover>,
  ) => Effect.Effect<void, StateRepositoryError>;
  readonly recordArchiveEvent: (
    event: ArchiveEvent,
  ) => Effect.Effect<void, StateRepositoryError>;
  readonly releaseTakeovers: (
    surfaces: ReadonlyArray<{ readonly harness: string; readonly surface: string }>,
  ) => Effect.Effect<void, StateRepositoryError>;
  readonly adoptLocalProjection: (
    follower: FollowerId,
  ) => Effect.Effect<number, StateRepositoryError>;
  readonly loadAppliedResources: (
    follower: FollowerId,
  ) => Effect.Effect<ReadonlyArray<AppliedResourceRecord>, StateRepositoryError>;
  readonly recordAppliedResourceChange: (
    follower: FollowerId,
    run: RunId,
    change:
      | { readonly kind: "applied"; readonly record: AppliedResourceRecord }
      | { readonly kind: "removed"; readonly resource: ResourceId },
  ) => Effect.Effect<void, StateRepositoryError>;
  /** Rewrite what is known of a resource outside a run. Its revision and history stay. */
  readonly replaceAppliedResource: (
    follower: FollowerId,
    record: AppliedResourceRecord,
  ) => Effect.Effect<void, StateRepositoryError>;
  readonly recordCompletedRun: (
    input: RecordCompletedRunInput,
  ) => Effect.Effect<void, StateRepositoryError>;
  readonly loadDeploymentReceipt: (
    run: RunId,
  ) => Effect.Effect<DeploymentReceipt | undefined, StateRepositoryError>;
  readonly latestDeploymentReceipt: (
    follower: FollowerId,
  ) => Effect.Effect<DeploymentReceipt | undefined, StateRepositoryError>;
  readonly loadRevisionApproval: (
    revision: ProfileRevisionId,
  ) => Effect.Effect<RevisionApprovalRecord | undefined, StateRepositoryError>;
  readonly latestCompletedRun: (
    follower: FollowerId,
  ) => Effect.Effect<{
    readonly run: RunId;
    readonly revision: ProfileRevisionId;
    readonly outcome: SynchronizationOutcome;
    readonly completedAt: string;
  } | undefined, StateRepositoryError>;
  readonly hasIncompleteResourceCommits: (
    follower: FollowerId,
  ) => Effect.Effect<boolean, StateRepositoryError>;
  readonly loadRunEvidence: (
    run: RunId,
  ) => Effect.Effect<RunEvidenceSummary | undefined, StateRepositoryError>;
  readonly loadState: (
    follower: FollowerId,
  ) => Effect.Effect<StateSnapshot, StateRepositoryError>;
}>()("canonfig/state/StateRepository") {}
