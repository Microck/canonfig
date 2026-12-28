import { Schema, type Redacted } from "effect";
import { CredentialReference } from "../domain/brand.ts";
import { archivePathProblem } from "../domain/path-collision.ts";
import { TARGET_IDS, type TargetId } from "../projection/model.ts";
import { SyncScheduleSchema } from "../schedule/schedule-manager.types.ts";

export const BackupName = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u));
export const BackupCompression = Schema.Literals(["fast", "balanced", "small", "max"]);
export type BackupCompression = typeof BackupCompression.Type;
export const BackupCodec = Schema.Literals(["zstd", "xz", "zpaq"]);
export type BackupCodec = typeof BackupCodec.Type;
export const BackupDestination = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("local"), path: Schema.NonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("git"), remote: Schema.NonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("rclone"), remote: Schema.NonEmptyString }),
]);
export type BackupDestination = typeof BackupDestination.Type;
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Positive = Schema.Int.check(Schema.isGreaterThan(0));
export const backupCategories = ["configuration", "skills", "agents", "mcp", "plugins", "sessions", "memory", "history", "caches"] as const;
export type BackupCategory = typeof backupCategories[number];
/** Session stores relative to the harness root, or its separate data directory for Amp, OpenCode and Kilo. */
export const sessionStores = {
  codex: ["sessions", "archived_sessions", "session_index.jsonl"],
  "claude-code": ["projects", "sessions"],
  amp: ["threads"],
  "oh-my-pi": ["sessions", "history.db", "blobs"],
  pi: ["sessions"],
  "factory-droid": ["sessions"],
  cursor: ["chats"],
  devin: ["sessions"],
  opencode: ["opencode.db"],
  "grok-build": ["sessions"],
  "copilot-cli": ["session-state", "session-store.db"],
  kimi: ["sessions", "session_index.jsonl"],
  kilo: ["kilo.db"],
  hermes: ["sessions", "state.db"],
  antigravity: [],
  qwen: [],
  zcode: ["sessions", "cli/sessions", "cli/db/db.sqlite", "cli/artifacts"],
} satisfies Record<TargetId, readonly string[]>;
export const BackupPolicy = Schema.Struct({
  destination: BackupDestination,
  folder: Schema.Boolean,
  harnesses: Schema.Struct({ mode: Schema.Literals(["none", "managed", "selected", "full"]),
    categories: Schema.optional(Schema.Array(Schema.Literals(backupCategories))), targets: Schema.Array(Schema.Literals(TARGET_IDS)) }),
  compression: BackupCompression,
  /** An alias resolved only through this machine's backup credential map. */
  passwordReference: Schema.optional(BackupName),
  sourceIdentity: Schema.Boolean,
  sharedSecrets: Schema.Boolean,
  includeCredentials: Schema.Boolean,
  include: Schema.Array(Schema.String),
  exclude: Schema.Array(Schema.String),
  retention: Schema.Struct({ last: Positive, daily: Count, weekly: Count }),
  schedule: Schema.optional(SyncScheduleSchema),
  drillSchedule: Schema.optional(SyncScheduleSchema),
  maximumBytes: Positive,
  maximumFiles: Positive,
});
export type BackupPolicy = typeof BackupPolicy.Type;
export const BackupPolicies = Schema.Record(BackupName, BackupPolicy);
export type BackupPolicies = typeof BackupPolicies.Type;
/** Only a machine's own policy can authorize reading another directory. Source policies use BackupPolicy. */
export const LocalBackupPolicy = Schema.Struct({
  ...BackupPolicy.fields,
  extraDirectory: Schema.optional(Schema.Struct({ name: BackupName, path: Schema.NonEmptyString })),
});
export type LocalBackupPolicy = typeof LocalBackupPolicy.Type;
export const LocalBackupPolicies = Schema.Record(BackupName, LocalBackupPolicy);
export const LocalBackups = Schema.Struct({
  version: Schema.Literal(1),
  policies: LocalBackupPolicies,
  passwords: Schema.Record(BackupName, CredentialReference),
  disabled: Schema.Array(BackupName),
  /** Only this machine can authorize credential-inclusive capture, including Source policies. */
  allowCredentials: Schema.Array(BackupName),
});
export type LocalBackups = typeof LocalBackups.Type;
export const SnapshotId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
export const BackupSnapshot = Schema.Struct({
  version: Schema.Literal(1),
  id: SnapshotId,
  createdAt: Schema.String.check(Schema.makeFilter(value => {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) && date.toISOString() === value && value.length === 24
      ? undefined : "Expected a valid UTC timestamp with milliseconds";
  })),
  policy: BackupName,
  owner: BackupName,
  compression: BackupCompression,
  codec: BackupCodec,
  encrypted: Schema.Boolean,
  archiveSha256: SnapshotId,
  parts: Schema.Array(Schema.Struct({ sha256: SnapshotId, bytes: Positive })),
  bytes: Positive,
  files: Count,
});
export type BackupSnapshot = typeof BackupSnapshot.Type;
/** The latest backup run or restore drill of one policy on this machine, as the GUI shows it. */
export const BackupOutcome = Schema.Struct({
  at: Schema.String,
  ok: Schema.Boolean,
  bytes: Schema.optional(Positive),
  files: Schema.optional(Count),
  /** Canonfig's own diagnostic for a failure; tool and filesystem output never reaches it. */
  message: Schema.optional(Schema.String),
  /** For a restore drill, whose copies it tested; the GUI shows the result only beside that owner's copies. */
  owner: Schema.optional(BackupName),
});
export type BackupOutcome = typeof BackupOutcome.Type;
export const BackupRuns = Schema.Record(BackupName, Schema.Struct({ run: Schema.optional(BackupOutcome), drill: Schema.optional(BackupOutcome) }));
export type BackupRuns = typeof BackupRuns.Type;

export const BackupPreview = Schema.Struct({
  roots: Schema.Array(Schema.Struct({ prefix: Schema.String, files: Count })),
  include: Schema.Array(Schema.String),
  exclude: Schema.Array(Schema.String),
  unmatched: Schema.Array(Schema.String),
  skippedLinks: Count,
  warnings: Schema.Array(Schema.String),
});
export type BackupPreview = typeof BackupPreview.Type;

export const BackupInspection = Schema.Struct({
  snapshot: SnapshotId,
  verified: Schema.Literal(true),
  signer: Schema.optional(SnapshotId),
  matches: Schema.Array(Schema.Struct({ path: Schema.String, size: Count, sha256: SnapshotId })),
  missing: Schema.Array(Schema.String),
});
export type BackupInspection = typeof BackupInspection.Type;

/** Recovery entries are never available to member inspection. */
export const ordinaryBackupPath = (path: string) => {
  if (path.startsWith("folder/") || path.startsWith("harnesses/")) return true;
  const [kind, name, file] = path.split("/", 3);
  return kind === "extra" && Schema.is(BackupName)(name) && !!file;
};

export const validInspectionPaths = (paths: readonly string[]) =>
  paths.length > 0 && paths.every(path => ordinaryBackupPath(path) && archivePathProblem(path) === undefined);

export type BackupRequest =
  | { readonly action: "status" }
  | { readonly action: "schedule" }
  /** `paused` saves the policy with its schedule off in the same write; otherwise saving turns it on. */
  | { readonly action: "configure"; readonly name: string; readonly policy: LocalBackupPolicy; readonly allowCredentials?: boolean; readonly paused?: boolean }
  | { readonly action: "configure-file"; readonly name: string; readonly file: string; readonly paused?: boolean; readonly allowCredentials: boolean }
  | { readonly action: "check"; readonly name: string; readonly policy?: LocalBackupPolicy }
  | { readonly action: "preview"; readonly policy: LocalBackupPolicy }
  | { readonly action: "preview-file"; readonly file: string }
  | { readonly action: "disable"; readonly name: string }
  | { readonly action: "enable"; readonly name: string }
  | { readonly action: "allow-credentials"; readonly name: string }
  | { readonly action: "deny-credentials"; readonly name: string }
  | { readonly action: "password"; readonly name: string; readonly value?: Redacted.Redacted<string> }
  | { readonly action: "owners"; readonly name: string }
  | { readonly action: "prune"; readonly name: string; readonly apply: boolean; readonly expected?: ReadonlyArray<string> }
  | { readonly action: "run"; readonly name: string; readonly scheduled?: boolean }
  | { readonly action: "list"; readonly name: string; readonly owner?: string }
  | { readonly action: "inspect"; readonly paths: readonly string[]; readonly name: string; readonly snapshot?: string; readonly owner?: string; readonly expectKey?: string }
  | { readonly action: "verify"; readonly name: string; readonly snapshot?: string; readonly owner?: string; readonly expectKey?: string }
  | { readonly action: "drill"; readonly name: string; readonly snapshot?: string; readonly owner?: string; readonly expectKey?: string; readonly scheduled?: boolean }
  | { readonly action: "restore"; readonly name: string; readonly snapshot?: string; readonly owner?: string; readonly expectKey?: string;
    readonly target: { readonly kind: "home"; readonly path: string; readonly recoverCredentials: boolean } | { readonly kind: "apply"; readonly replace: boolean; readonly dryRun: boolean } };

/** Defaults are explicit in saved policy, so a release cannot silently change an existing schedule. */
export const defaultBackupPolicy = (destination: BackupDestination): BackupPolicy => ({
  destination,
  folder: true,
  harnesses: { mode: "none", targets: [] },
  compression: "balanced",
  sourceIdentity: false,
  sharedSecrets: false,
  includeCredentials: false,
  include: [],
  exclude: [],
  retention: { last: 5, daily: 7, weekly: 4 },
  maximumBytes: 50 * 1024 ** 3,
  maximumFiles: 1_000_000,
});

/** Policies that capture sign-in data or keys need local consent on each machine that runs them. */
export const capturesCredentials = (policy: BackupPolicy) => policy.includeCredentials || policy.sourceIdentity || policy.sharedSecrets;

/** Raw harness files can hold tokens under unknown names, so they need encryption like credentials do. */
export const requiresEncryption = (policy: LocalBackupPolicy) => policy.extraDirectory !== undefined || capturesCredentials(policy) || policy.harnesses.mode === "selected" || policy.harnesses.mode === "full";

/** Keep the union of newest snapshots, newest per UTC day and newest per ISO week. */
export const retainedSnapshots = (snapshots: ReadonlyArray<BackupSnapshot>, retention: BackupPolicy["retention"]): ReadonlySet<string> => {
  const ordered = [...snapshots].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  const keep = new Set(ordered.slice(0, retention.last).map(snapshot => snapshot.id));
  const days = new Set<string>();
  const weeks = new Set<string>();
  for (const snapshot of ordered) {
    const day = snapshot.createdAt.slice(0, 10);
    const date = new Date(snapshot.createdAt);
    date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
    const week = date.toISOString().slice(0, 10);
    if (!days.has(day) && days.size < retention.daily) { days.add(day); keep.add(snapshot.id); }
    if (!weeks.has(week) && weeks.size < retention.weekly) { weeks.add(week); keep.add(snapshot.id); }
  }
  return keep;
};
