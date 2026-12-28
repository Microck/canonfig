import type { BackupInspection, BackupPreview } from "../../../src/backup/backup.types";
import type { GuiBackupList, GuiBackupRequest, GuiBackupStatus } from "../../../src/gui/contract/backup";
import type { FollowerLive, FolderWatch } from "./follower-types";
import type { PublishedLook } from "@/shared/machine-map/model";
import type { Dispatch, SetStateAction } from "react";
import type { AppendLocalCategory, Follower, FollowerState, Harness, HarnessId, ItemCategory, KeptSurface, LocalItem, MachineHealthView, Resource, Revision, SkillSource, Snapshot, SurfaceCategory, UpstreamSkill } from "@/shared/metadata";
import type { GuiRequestError, GuiSession, GuiStatus } from "../gui-client";
import type { MachinesMode, Navigate, NavigateOptions, ProfileTab, WorkspaceRole } from "./routes";
import type { AdministrationSlice } from "./administration-types";
import type { Schedule } from "./schedule";
import type { WorkspaceBackend } from "../gui-client";
import type { GuiEnrollment, GuiInvitationDownload, GuiMachines } from "../../../src/gui/contract/enrollment";
import type { Schema } from "effect";
import type { ToolRecipeCheck, ToolUpdateReport } from "../../../src/domain/recipe-versions";
import type { GuiProfileSnapshot, GuiProfileValidation, GuiProfileConfigWrite, GuiSkillCheck } from "../../../src/gui/contract/profile";
import type { GuiArchiveDownload, GuiLocalItems } from "../../../src/gui/contract/synchronization";
import type { HistoryDiff, HistoryOperationResult, HistoryRequest, HistoryStatus } from "../../../src/gui/contract/history";
import type { GuiShield, GuiShieldRequest } from "../../../src/gui/contract/shield";
import type { ExactDraft } from "./profile-authoring";

type SetState<T> = Dispatch<SetStateAction<T>>;

export type SourceView =
  | "overview"
  | "profile"
  | "machines"
  | "revisions"
  | "sync"
  | "local"
  | "backups"
  | "history"
  | "secrets"
  | "service"
  | "setup"
  | "doctor"
  | "version"
  | "shield";

export type FollowerView = "overview" | "machines" | "sync" | "schedule" | "local" | "backups" | "shield" | "secrets" | "tunnel" | "agent" | "setup" | "doctor" | "machine" | "version";

export type View = SourceView | FollowerView | "not-found";

/**
 * What a plan step does to a surface: replace a file or folder, write Canonfig's marked section and keep the machine's
 * own text (append-local), set owned keys, install a tool, or hold a drifted item.
 */
export type PlanAction = "write" | "append" | "merge" | "remove" | "install" | "skip-drift";

export interface PlanItem {
  /** The folder item, like `skills/code-review`. */
  resource: string;
  category: ItemCategory;
  /** The main surface it writes: a harness file or folder, or the tool's command. */
  target: string;
  action: PlanAction;
  /** Number of files in a simulated write that covers several files. */
  demoFileCount?: number;
  reason: string;
  /** Set once a Synchronization Run reaches this step. */
  status?: "pending" | "running" | "done";
  /** The last applied revision for this held resource, independent of newer successful items. */
  appliedRevision?: number;
  /**
   * You edited this item's mirror file after Canonfig last applied it. Canonfig keeps the edit and reports it,
   * and projects the published item; a machine that never applied anything has nothing that could have drifted.
   */
  drift?: boolean;
  /**
   * An append-local text file Canonfig has never written here (first adoption). The whole existing file stays as this
   * machine's text, below Canonfig's section, even where it matches the Source: matching bytes don't prove who wrote
   * it. `retained` is that text byte for byte, which `sync --plan --review-local` writes to a private review.
   */
  adoption?: { retained: string };
}

export interface Invitation {
  id: string;
  file: string;
  name: string;
  groups: string[];
  expires: string;
  /** Set when the invitation re-enrolls an existing follower with new groups (`enroll --replace`). */
  replaces?: string;
}

/** Opens "Change groups": for one follower, or to add machines to one group. */
export interface ChangeGroupsRequest {
  followerId?: string;
  addGroup?: string;
}

/** One Synchronization Run on this follower, newest first. */
export interface Run {
  n: number;
  what: string;
  when: string;
  tone?: "ok" | "bad" | "muted";
}

/**
 * One unpublished edit to the Machine Profile. Groups, the harness list and the profile defaults are
 * canonfig.jsonc content like items, so they are reviewed and published with them and cleared by publishing.
 */
export type PendingChange =
  | { area: "item"; id: string; change: NonNullable<Resource["change"]>; resource: Resource }
  | { area: "group"; id: string; change: "added" }
  | { area: "harnesses"; id: "harnesses"; change: "modified" }
  | { area: "defaults"; id: "defaults"; change: "modified" };

/** A group, harness list or defaults edit, recorded by Profile when it saves one (see `markProfileEdit`). */
export type ProfileEdit = Exclude<PendingChange, { area: "item" }>;

export type FollowerPhase = "plan" | "running" | "done";

export type Milestone = "health-check" | "schedule";
export interface Secret { name: string; origin: "local" | "source"; updated?: string; sharedWith?: number }

export interface ScannedTool { id: string; executable: string; command: string; file: string; where: string }
export interface WorkspaceProfile {
  id: string;
  name: string;
  groups: { name: string; description: string }[];
  appendLocal: AppendLocalCategory[];
}
export interface SourceMachine {
  hostname: string;
  platform?: "linux" | "macos" | "windows";
  folder: string;
  endpoint: string;
  service?: string;
  /** How the Source's card is customized on the Source, shown on every map of this setup. */
  look?: PublishedLook | undefined;
  /** The Source's own latest doctor report, when doctor has run on it. */
  health?: MachineHealthView | undefined;
}
export interface FollowerSelf {
  name: string;
  home: string;
  source: string;
  revision?: number;
  state?: FollowerState;
  local: LocalItem[];
  kept: KeptSurface[];
}

/** A resource retains its last successful value while refresh reports loading or an error. */
export interface ResourceState {
  loading: boolean;
  error: GuiRequestError | null;
}

export interface WorkspaceCapabilities {
  invitationCancel: boolean;
  selectiveScanWrite: boolean;
  serviceRestart: boolean;
  privateReviewDelete: boolean;
  simulatedTelemetry: boolean;
  profileWrite: boolean;
  enrollmentWrite: boolean;
  followerWrite: boolean;
}

export interface OverviewSlice {
  session?: GuiSession;
  status?: GuiStatus;
  reload: () => void;
  folderPath: string;
  version: string;
  capabilities: WorkspaceCapabilities;
  overviewState: ResourceState;
  notImplemented: (member: string) => never;
  pageError?: GuiRequestError | null;
  sourceActivity: { follower?: string; revision?: number; what: string; when: string }[];
  role: WorkspaceRole;
  /** This machine's name: atlas for the Source, the name a follower joined with. */
  machineName: string;
  view: View;
  setView: (view: View) => void;
  /** Selected row or action encoded in the current URL. */
  focus: string | null;
  go: (view: View, focus?: string, options?: NavigateOptions) => void;
  navigate: Navigate;
  paletteOpen: boolean;
  setPaletteOpen: SetState<boolean>;
  /**
   * Guidance for a first-time user, in three parts: a short tour that is offered (never
   * forced), a "Get started" list on Overview, and one tip per complex page on its first
   * visit. "Take the tour" opens a picker with that short tour and a longer chapter per area.
   * What has been seen, finished or hidden is remembered per role in localStorage, or only for
   * this page load when the browser denies storage.
   */
  tourOffered: boolean;
  dismissTourOffer: () => void;
  /** The running tour: "quick" (the short first-visit tour) or a chapter id from tour-steps.tsx. */
  tour: string | null;
  /** Derived from `tour`, for everything that only needs to know the app is blocked by a tour. */
  tourOpen: boolean;
  guidanceBlocked: boolean;
  startTour: (id: string) => void;
  /** Ends the running tour; `finished` (reached its end, not skipped) marks it done in the picker. */
  closeTour: (finished: boolean) => void;
  tourPickerOpen: boolean;
  setTourPickerOpen: (open: boolean) => void;
  pendingTour: boolean;
  finishTourSelection: () => void;
  activeTipOrigin: "manual" | "automatic" | null;
  tipDeferred: { view: View; layoutKey: string } | null;
  deferTip: (layoutKey: string) => void;
  /**
   * In the demo, the first visit to each page in a page load waits SIMULATED_LOAD_MS for its data, showing a
   * skeleton (Body in kit.tsx). Never while a tour runs or its picker is open: tours spotlight the pages they
   * open. Always false in production, which has no fake delay.
   */
  pageLoading: boolean;
  tourFinished: (id: string) => boolean;
  /** The page whose tip is showing, if any. Leaving that page closes it. */
  activeTip: View | null;
  openTip: (view: View, origin?: "manual" | "automatic") => void;
  closeTip: () => void;
  tipSeen: (view: View) => boolean;
  getStartedHidden: boolean;
  setGetStartedHidden: (hidden: boolean) => void;
  /** Get started steps that leave no other trace in state. */
  milestones: ReadonlySet<Milestone>;
  reach: (milestone: Milestone) => void;
  /**
   * Runs `fn` after `ms` unless the workspace closes first. The workspace lasts as long as its
   * role, so a demo operation never reports back into another role. Pages unmount on navigation
   * while these still fire, so write their results to workspace or shared state.
   */
  later: (fn: () => void, ms: number) => void;
}

export type PublicationState =
  | { kind: "Unvalidated" }
  | { kind: "Validating"; snapshot: string }
  | { kind: "Invalid" | "Validated"; snapshot: string; validation: GuiProfileValidation }
  | { kind: "Publishing"; snapshot: string }
  | { kind: "Published" }
  | { kind: "Failed"; stage: "validation" | "publication"; error: GuiRequestError };
export type DiscoveryState =
  | { kind: "Idle" }
  | { kind: "Scanning"; id: number }
  | { kind: "Results"; id: number; tools: ScannedTool[]; reviewDigest: string; declared: readonly string[] }
  | { kind: "Failed"; id: number; error: GuiRequestError };

export interface ProfileSlice {
  profileLive?: {
    snapshot: GuiProfileSnapshot | null;
    busy: boolean;
    error: GuiRequestError | null;
    validation: GuiProfileValidation | null;
    publication: PublicationState;
    archive: GuiArchiveDownload | null;
    skillChecks: Record<string, GuiSkillCheck>;
    skillBusy: string | null;
    skillResult: { kind: "check" | "update"; names: readonly string[]; checks: readonly GuiSkillCheck[] } | null;
    skillObservationLost: boolean;
    resumeSkillObservation: () => void;
    discovery: DiscoveryState;
    revisionDetail: (ResourceState & { id: string; data: Schema.Json | null }) | null;
    reload: () => void;
    saveItem: (snapshot: GuiProfileSnapshot, before: Resource | undefined, next: Resource, exact?: ExactDraft, remove?: boolean) => Promise<boolean>;
    saveConfig: (snapshot: GuiProfileSnapshot, edits: typeof GuiProfileConfigWrite.Type.edits) => Promise<boolean>;
    setSecret: (name: string, value: string) => Promise<boolean>;
    removeSecret: (name: string) => Promise<boolean>;
    validate: () => Promise<boolean>;
    scan: () => Promise<boolean>;
    acceptScan: () => Promise<boolean>;
    inspectRevision: (id: string) => () => void;
    trackSkill: (name: string, source: string, ref: string, subdir: string) => Promise<boolean>;
    checkSkills: (names: readonly string[]) => void;
    updateSkills: (checks: readonly GuiSkillCheck[]) => void;
  };
  toolUpdates: {
    busy: boolean;
    error: GuiRequestError | null;
    /** The latest check, until its pins are raised. */
    report: ToolUpdateReport | null;
    check: () => void;
    /** Writes the reviewed pins. `digest` is the report's, so a changed canonfig.jsonc refuses them. */
    raise: (digest: string | null, recipes: readonly ToolRecipeCheck[]) => Promise<boolean>;
  };
  profileState: ResourceState;
  profileStates: Record<"items" | "revisions" | "skills" | "secrets", ResourceState>;
  publicationReviewer: string;
  profile: WorkspaceProfile;
  profileSchedule: Schedule | null;
  skillSources: SkillSource[];
  upstreamSkills: UpstreamSkill[];
  demoSkillsRepo: string;
  scannedTools: readonly ScannedTool[];
  toolFromScan: (tool: ScannedTool) => Resource;
  /** The Source's Machine Profile display name, as onboarding created it (canonfig.jsonc `profile.name`). */
  profileName: string;
  /** Tool ids onboarding proposed; Profile highlights them until they're published. */
  proposed: string[];
  profileTab: ProfileTab;
  publishOpen: boolean;
  setPublishOpen: SetState<boolean>;
  resources: Resource[];
  setResources: SetState<Resource[]>;
  /** Reads the folder's items when called, for a delayed callback that must see an edit saved while it waited. */
  readResources: () => Resource[];
  /** Reads the unpublished changes and the next revision number when called, like readResources. */
  readQueue: () => { pending: PendingChange[]; nextSequence: number | undefined };
  revisions: Revision[];
  /** Newest published revision, 0 before the first publish. */
  latest: number | undefined;
  secrets: Secret[];
  setSecrets: SetState<Secret[]>;
  /** Profile edits since the latest Profile Revision: items, groups, the harness list and defaults. */
  pending: PendingChange[];
  /** Records a group, harness list or defaults edit as unpublished; repeating one is a no-op. */
  markProfileEdit: (edit: ProfileEdit) => void;
  /** Withdraws a recorded edit, for example defaults saved back to their published values. */
  removeProfileEdit: (edit: ProfileEdit) => void;
  nextSequence: number | undefined;
  publishing: boolean;
  publish: (reviewer: string, onDone: () => void) => void;
  /** Harnesses listed in canonfig.jsonc: the Source edits them in Profile, a follower gets them with each revision. */
  listed: HarnessId[];
  setListed: SetState<HarnessId[]>;
  /** canonfig.jsonc `surfaces`: categories a listed harness is limited to; a harness not named gets every category. */
  surfaces: Partial<Record<HarnessId, SurfaceCategory[]>>;
  setSurfaces: SetState<Partial<Record<HarnessId, SurfaceCategory[]>>>;
  /** Downloads the verified Canonical Folder archive, optionally including managed harness files. */
  exportArchive: (includeHarnesses?: boolean) => void;
}

export interface MachinesSlice {
  machinesState: ResourceState;
  machineStates: Record<"inventory" | "enrollment" | "setup", ResourceState>;
  enrollmentBackend?: WorkspaceBackend;
  enrollment?: GuiEnrollment;
  enrollmentFollowers?: GuiMachines["followers"];
  createInvitation?: (input: { endpoint: string; expiresInMilliseconds: number; groups: string[] }) => Promise<GuiInvitationDownload>;
  revokeFollower?: (id: string) => Promise<void>;
  /** Source only: saves the Source card's look so Followers draw the Source the same way. */
  saveSourceLook?: (look: PublishedLook | undefined) => Promise<void>;
  sourceMachine: SourceMachine;
  followerSelf: FollowerSelf;
  selfFollower?: Follower;
  /** Where followers reach this Source, with the port chosen in onboarding. */
  endpoint: string;
  /** A follower that just finished onboarding: enrolled, revision downloaded, nothing applied. */
  justJoined: boolean;
  inviteOpen: boolean;
  setInviteOpen: SetState<boolean>;
  followers: Follower[];
  setFollowers?: SetState<Follower[]>;
  invitations: Invitation[];
  setInvitations?: SetState<Invitation[]>;
  /** Followers fetching the revision that was just published. */
  syncing: string[];
  machinesMode: MachinesMode;
  changeGroups: ChangeGroupsRequest | null;
  setChangeGroups: (req: ChangeGroupsRequest | null) => void;
  /** Demo-only simulated follower harness inventories (absent in production live mode). */
  demoFollowerHarnesses?: Readonly<Record<string, readonly import("@/shared/machine-map/harnesses").MachineHarness[]>>;
  /** Demo-only handler for settling simulated harness drift, sign-in, or failure states from the Machine Map. */
  resolveDemoHarnessIssue?: (
    machineId: string,
    harnessId: HarnessId,
    mode: import("@/shared/machine-map/harnesses").HarnessIssueResolution,
  ) => void;
  /** Demo-only handler for retrying a simulated offline follower connection from the Machine Map. */
  retryDemoFollowerConnection?: (machineId: string) => void;
}

export interface FollowerSlice {
  /** Real command evidence and digest-aware authoring; absent in the simulated provider. */
  followerLive?: FollowerLive;
  demoWatch?: FolderWatch;
  followerState: ResourceState;
  followerStates: Record<"harnesses" | "local" | "schedule" | "backups" | "tunnel", ResourceState>;
  followerSchedule: Schedule | null;
  secretsRefresh: { busy: boolean; updated: string };
  serviceInstalled: boolean;
  /** Whether this follower reaches the Source through Canonfig's SSH tunnel. False: no tunnel exists. */
  tunnelConfigured: boolean;
  plan: PlanItem[];
  /** The revision the plan brings this follower to. */
  targetRevision: number | undefined;
  phase: FollowerPhase;
  progress: number | undefined;
  demoSyncSummary?: string | undefined;
  applyPlan: () => void;
  /** A drifted mirror file holds its item: kept, reported, and left out of every run until the edit moves or the Source publishes it. */
  driftOpen: boolean;
  runs: Run[];
  humanAction: boolean;
  setHumanAction: SetState<boolean>;
  /** The revision this follower last applied; 0 when it hasn't applied any yet. */
  appliedRevision: number | undefined;
  /** Harnesses excluded on this machine in ~/.canonfig/local/local.jsonc. */
  excluded: HarnessId[];
  setExcluded: SetState<HarnessId[]>;
  /** Every harness as `canonfig harnesses` reports it here, with `listed` and `excluded` from the two above. */
  harnesses: Harness[];
  /** local.jsonc `backups`: false takes over harnesses without a takeover snapshot. */
  backups: boolean;
  setBackups: SetState<boolean>;
  /** Takeover snapshots in ~/.canonfig/.backups/, oldest first. */
  snapshots: Snapshot[];
  /** Simulates `canonfig restore <snapshot>`: puts the snapshot back and excludes its harnesses here. */
  restore: (snapshot: string) => void;
  /** This machine's ~/.canonfig/local/ items. */
  local: LocalItem[];
  localDelivery: GuiLocalItems["delivery"];
  setLocal: SetState<LocalItem[]>;
  /** What `local.appendLocal` keeps of this machine's own in harness files it already applied. */
  kept: KeptSurface[];
  unenrollOpen: boolean;
  setUnenrollOpen: SetState<boolean>;
  unenrolled: boolean;
  /** Stops syncing: a run in progress stops, and the machine takes no further updates. */
  unenroll: () => void;
  /** Reads the stopped state when called, for delayed callbacks that would otherwise see a stale value. */
  isStopped: () => boolean;
}

/** The Shield page: this machine's policy, 30-day log and plugin reviews. Live reads /api/shield; the demo simulates it. */
export interface ShieldSlice {
  data: GuiShield | null;
  archiveDirectory: string | null;
  state: ResourceState;
  /** The last change: loading while it runs, its error after a refusal. */
  action: ResourceState;
  run: (request: GuiShieldRequest) => Promise<boolean>;
}

/**
 * Portable backups on this machine: policies, their latest run and drill, and one operation channel. Live reads
 * /api/backup/status and posts operations to /api/backup; the demo simulates the same shapes.
 */
export interface BackupSlice {
  status: GuiBackupStatus | null;
  state: ResourceState;
  /** The running or last operation: loading while it runs, its error after a failure. */
  action: ResourceState;
  /** Each policy's copies from its last `list`: this machine's, or another writer's when one was picked. A run or prune drops that policy's entry. */
  listings: Readonly<Record<string, GuiBackupList>>;
  /** The writers with copies at each policy's destination, from its last `owners`. */
  owners: Readonly<Record<string, ReadonlyArray<string>>>;
  /** Resolves to the action's warnings once it succeeded (empty for actions without a preflight), or null when it failed. */
  run: (request: GuiBackupRequest) => Promise<{
    readonly warnings: ReadonlyArray<string>;
    readonly removed?: ReadonlyArray<string>;
    readonly preview?: BackupPreview;
    readonly inspection?: BackupInspection;
  } | null>;
}

/** What a History operation resolves to: a diff for `diff`, otherwise its warnings and Takeover Snapshot. */
export type HistoryResult = typeof HistoryOperationResult.Type | { readonly diff: typeof HistoryDiff.Type };

/** Settings > History on a Source. Live reads /api/history/status and posts to /api/history; the demo simulates the same shapes. */
export interface HistorySlice {
  /** Null before the first read, and on a Follower. */
  status: typeof HistoryStatus.Type | null;
  state: ResourceState;
  /** The running or last operation: loading while it runs, its error after a failure. */
  action: ResourceState;
  /** Resolves to null when the operation failed. */
  run: (request: HistoryRequest) => Promise<HistoryResult | null>;
}

/** The single store contract consumed by all workspace screens. */
export interface Workspace extends OverviewSlice, ProfileSlice, MachinesSlice, FollowerSlice {
  /** Demo only: discard unpublished edits and publish an earlier revision again, as a History restore does. */
  demoRestoreRevision?: (sequence: number, reviewer: string, onDone: () => void) => void;
  demoProjection?: typeof import("./demo-projection").demoProjection;
  admin: AdministrationSlice;
  shield: ShieldSlice;
  backup: BackupSlice;
  history: HistorySlice;
}
