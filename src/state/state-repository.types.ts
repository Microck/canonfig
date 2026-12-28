import { Schema } from "effect";
import { SyncStats } from "../synchronization/sync-progress.ts";
import {
  type CertificateFingerprint,
  type ContentDigest,
  type CredentialReference,
  type FollowerId,
  type GroupName,
  ProfileRevisionId,
  type ResourceId,
  RunId,
} from "../domain/brand.ts";
import type { FollowerIdentity, SourceIdentity } from "../domain/identity.ts";
import type { ProfileRevision } from "../domain/profile.ts";
import type {
  AppliedResourceRecord,
  SynchronizationOutcome,
} from "../domain/synchronization.ts";
import type { FollowerSynchronizationConfiguration } from
  "../synchronization/follower-sync-config.ts";
import type { CompiledResourceBlob } from "../profile/compiler.ts";
import { SynchronizationOutcomeSchema } from "../domain/synchronization.ts";

const ScheduledInvocationFields = {
  id: Schema.NonEmptyString,
  generation: Schema.optional(Schema.NonEmptyString),
  startedAt: Schema.NonEmptyString,
};

export const ScheduledInvocation = Schema.Union([
  Schema.TaggedStruct("Running", ScheduledInvocationFields),
  Schema.TaggedStruct("Completed", {
    ...ScheduledInvocationFields, at: Schema.NonEmptyString,
    outcome: Schema.optional(SynchronizationOutcomeSchema),
    deferredFleetCheck: Schema.optional(Schema.String),
    restarted: Schema.optional(Schema.Literal(true)),
  }),
  Schema.TaggedStruct("Failed", {
    ...ScheduledInvocationFields, at: Schema.NonEmptyString, reason: Schema.NonEmptyString,
    deferredFleetCheck: Schema.optional(Schema.String),
    outcome: Schema.optional(SynchronizationOutcomeSchema),
    failureCategory: Schema.optional(Schema.Literals([
      "usage-or-configuration", "human-action-required", "conflict-or-drift",
      "authentication-or-revocation", "transport", "verification-or-apply-failure", "internal",
    ])),
  }),
]);
export type ScheduledInvocation = typeof ScheduledInvocation.Type;

export type StoredResourceBlob = CompiledResourceBlob;

export interface PublishRevisionInput {
  readonly revision: ProfileRevision;
  readonly blobs?: ReadonlyArray<StoredResourceBlob> | undefined;
  readonly approval?: {
    readonly proposalDigest: ContentDigest;
    readonly reviewer: string;
    readonly reviewedAt: string;
    readonly recordedAt: string;
  } | undefined;
}

/**
 * A deployment receipt names the build that applied one completed run.
 */
export interface DeploymentReceipt {
  readonly run: RunId;
  readonly follower: FollowerId;
  readonly revision: ProfileRevisionId;
  readonly packageVersion: string;
  readonly buildIdentity: string;
  readonly stateFormat: number;
  readonly outcome: SynchronizationOutcome["outcome"];
  readonly recordedAt: string;
}

export interface RevisionApprovalRecord {
  readonly revision: ProfileRevisionId;
  readonly proposalDigest: ContentDigest;
  readonly revisionDigest: ContentDigest;
  readonly reviewer: string;
  readonly reviewedAt: string;
  readonly recordedAt: string;
}

/**
 * Lean evidence for one completed run, persisted directly when the run finishes.
 */
export const RunEvidenceSummarySchema = Schema.Struct({
  run: RunId,
  revision: ProfileRevisionId,
  outcome: Schema.Literals([
    "Converged",
    "HumanActionRequired",
    "FollowerDrift",
    "Failed",
    "Interrupted",
  ]),
  completedAt: Schema.String,
  totalActions: Schema.Int,
  mutatingActions: Schema.Int,
  syncStats: Schema.optional(SyncStats),
  verifiedActions: Schema.Int,
  passedVerifications: Schema.Int,
  passedVerificationMethods: Schema.Array(Schema.String),
});

export interface RunEvidenceSummary {
  readonly run: RunId;
  readonly revision: ProfileRevisionId;
  readonly outcome: SynchronizationOutcome["outcome"];
  readonly completedAt: string;
  readonly totalActions: number;
  readonly mutatingActions: number;
  readonly syncStats?: SyncStats | undefined;
  readonly verifiedActions: number;
  readonly passedVerifications: number;
  readonly passedVerificationMethods: ReadonlyArray<string>;
}

export interface RegisterFollowerInput {
  readonly follower: FollowerIdentity;
}

export interface SaveFollowerSynchronizationConfigurationInput {
  readonly configuration: FollowerSynchronizationConfiguration;
  readonly expectedConfiguration?: FollowerSynchronizationConfiguration;
  readonly sourceIdentity: SourceIdentity;
}

export interface EnrollmentSourceRecord {
  readonly identity: SourceIdentity;
  readonly signingKeyReference: CredentialReference;
  readonly tlsKeyReference: CredentialReference;
  readonly tlsCertificateReference: CredentialReference;
  readonly tlsFingerprint: CertificateFingerprint;
  readonly credentialNamespace: string;
}

export interface CreateEnrollmentInvitationInput {
  readonly codeDigest: ContentDigest;
  readonly nonceDigest: ContentDigest;
  readonly intendedSourceFingerprint: CertificateFingerprint;
  readonly tlsFingerprint: CertificateFingerprint;
  readonly endpoint: string;
  readonly groups: ReadonlyArray<GroupName>;
  readonly expiresAt: string;
}

export interface ConsumeEnrollmentInvitationInput {
  readonly codeDigest: ContentDigest;
  readonly nonceDigest: ContentDigest;
  readonly intendedSourceFingerprint: CertificateFingerprint;
  readonly tlsFingerprint: CertificateFingerprint;
  readonly follower: FollowerIdentity;
  readonly credentialDigest: ContentDigest;
  readonly credentialReference: CredentialReference;
  readonly consumedAt: string;
  readonly replacingCredentialDigest?: ContentDigest;
}

export interface FinalizeEnrollmentInput {
  readonly follower: FollowerId;
  readonly credentialDigest: ContentDigest;
  readonly credentialReference: CredentialReference;
}

export interface CancelPendingEnrollmentInput {
  readonly credentialDigest: ContentDigest;
}

export interface PendingEnrollmentRecord {
  readonly follower: FollowerId;
  readonly codeDigest: ContentDigest;
  readonly credentialDigest: ContentDigest;
  readonly credentialReference: CredentialReference;
}

export type EnrollmentCredentialRetirement = {
  readonly _tag: "Retiring";
  readonly credentialReference: CredentialReference;
};

export interface StoredEnrollmentInvitation {
  readonly intendedSourceFingerprint: CertificateFingerprint;
  readonly tlsFingerprint: CertificateFingerprint;
  readonly endpoint: string;
  readonly groups: ReadonlyArray<GroupName>;
  readonly expiresAt: string;
  readonly lifecycle:
    | { readonly _tag: "Available" }
    | { readonly _tag: "Expired" }
    | { readonly _tag: "Prepared"; readonly follower: FollowerId; readonly credentialDigest: ContentDigest }
    | { readonly _tag: "Consumed"; readonly usedAt: string };
}

export const EnrollmentCredentialLifecycle = Schema.Union([
  Schema.TaggedStruct("Prepared", {}),
  Schema.TaggedStruct("Active", {}),
  Schema.TaggedStruct("Retiring", {}),
  Schema.TaggedStruct("Retired", {}),
]);

export interface EnrollmentFollowerSummary {
  readonly id: FollowerId;
  readonly name: string;
  readonly groups: ReadonlyArray<GroupName>;
  readonly enrolledAt: string;
  readonly revoked: boolean;
  readonly pending: boolean;
  readonly credentialPresent: boolean;
  readonly credentialLifecycle: typeof EnrollmentCredentialLifecycle.Type;
}

export interface EnrollmentInvitationSummary {
  readonly endpoint: string;
  readonly groups: ReadonlyArray<GroupName>;
  readonly expiresAt: string;
  readonly consumed: boolean;
}

export interface FollowerCredentialRecord {
  readonly lifecycle:
    | { readonly _tag: "Active" }
    | { readonly _tag: "Retiring"; readonly credentialReference: CredentialReference }
    | { readonly _tag: "Retired" };
  readonly follower: FollowerIdentity;
  readonly credentialDigest: ContentDigest;
  readonly credentialReference: CredentialReference;
}

interface TakeoverSurface {
  readonly harness: string;
  readonly surface: string;
  readonly root: string;
  readonly run: RunId;
  readonly takenOverAt: string;
}
export type TakeoverBackup =
  | { readonly _tag: "Disabled" }
  | { readonly _tag: "Snapshot"; readonly id: string };

export type HarnessTakeover = TakeoverSurface & (
  | { readonly _tag: "Reserved"; readonly backup: TakeoverBackup | { readonly _tag: "Pending" } }
  | { readonly _tag: "Owned"; readonly backup: TakeoverBackup }
  | { readonly _tag: "Uncertain"; readonly backup: TakeoverBackup }
);

export interface ArchiveEvent {
  readonly occurredAt: string;
  readonly command: "export" | "import";
  readonly outcome: "Exported" | "Error" | SynchronizationOutcome["outcome"];
  readonly archive: string;
  readonly sha256?: ContentDigest | undefined;
  readonly signer?: string | undefined;
}

export interface RecordCompletedRunInput {
  readonly id: RunId;
  readonly follower: FollowerId;
  readonly revision: ProfileRevisionId;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly outcome: SynchronizationOutcome;
  readonly evidence: RunEvidenceSummary;
  readonly appliedResources: ReadonlyArray<AppliedResourceRecord>;
  readonly removedResources?: ReadonlyArray<ResourceId> | undefined;
  /** Record a deployment receipt alongside the completed run (true for Source revisions). */
  readonly recordDeploymentReceipt?: boolean | undefined;
}

export interface StateSnapshot {
  readonly sourceIdentity?: SourceIdentity | undefined;
  readonly follower: FollowerIdentity;
}

export interface AppliedResourceLookup {
  readonly follower: FollowerId;
  readonly resources: ReadonlyArray<ResourceId>;
}
