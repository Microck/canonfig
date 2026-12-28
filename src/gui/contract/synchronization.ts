import { Schema } from "effect";
import { ContentDigest } from "../../domain/brand.ts";
import { BuildIdentitySchema } from "../../domain/identity.ts";
import { TARGET_IDS } from "../../projection/model.ts";
import { SyncScheduleSchema } from "../../schedule/schedule-manager.types.ts";
import { cliFailureCategories } from "../../cli/exit-codes.ts";
import { GuiSourceServiceStatus } from "./administration.ts";
import { GuiBase64 } from "./profile.ts";

export const GuiSynchronizationResult = Schema.Record(Schema.String, Schema.Json);
export interface GuiSynchronizationResult extends Schema.Schema.Type<typeof GuiSynchronizationResult> {}
/** The scheduler runs on the GUI host, which can be in a different zone from the browser. */
export const GuiScheduleStatus = Schema.StructWithRest(
  Schema.Struct({ machineTimezone: Schema.NonEmptyString }),
  [Schema.Record(Schema.String, Schema.Json)],
);
export type GuiScheduleStatus = typeof GuiScheduleStatus.Type;
export const GuiSyncApplyRequest = Schema.Struct({ planDigest: ContentDigest });
/** One sync the watcher ran, recorded for `watch status` and the GUI. */
export const WatchPass = Schema.Union([
  Schema.Struct({ at: Schema.String, outcome: Schema.Literal("applied"), message: Schema.String }),
  Schema.Struct({
    at: Schema.String,
    outcome: Schema.Literal("failed"),
    retryFollower: Schema.optional(Schema.String),
    message: Schema.String,
    /** The CLI failure category, which sets the exit status a manual sync would have had. */
    category: Schema.Literals(cliFailureCategories),
  }),
]);
export type WatchPass = typeof WatchPass.Type;
// Both services run under the same native service manager, so they report it in one shape.
const nativeService = GuiSourceServiceStatus.fields;
/** The installed build and the live watcher lease are independent of the last sync. */
export const GuiWatchStatus = Schema.Struct({
  state: Schema.Literals(["not-installed", "running", "not-running", "drifted", "refresh-required"]),
  installedBuild: BuildIdentitySchema,
  runningBuild: Schema.optionalKey(BuildIdentitySchema),
  platform: nativeService.platform,
  mechanism: nativeService.mechanism,
  serviceName: Schema.String,
  definitionPath: Schema.optionalKey(Schema.String),
  manager: nativeService.manager,
  supportedModes: Schema.String,
  logs: Schema.String,
  detail: Schema.String,
  lastPass: Schema.optionalKey(WatchPass),
});
export type GuiWatchStatus = typeof GuiWatchStatus.Type;
export const GuiScheduleRequest = Schema.Union([
  Schema.Struct({ profileDefault: Schema.Literal(true), toolDirectory: Schema.optionalKey(Schema.NonEmptyString) }),
  Schema.Struct({ schedule: SyncScheduleSchema, toolDirectory: Schema.optionalKey(Schema.NonEmptyString) }),
]);
export const GuiHarnessRequest = Schema.Struct({
  harness: Schema.Literals(TARGET_IDS), action: Schema.Literals(["include", "exclude"]),
});
export const GuiHarnessReport = Schema.Struct({
  folder: Schema.String, configured: Schema.Boolean,
  listed: Schema.Array(Schema.Literals(TARGET_IDS)), excluded: Schema.Array(Schema.Literals(TARGET_IDS)),
  detected: Schema.Array(Schema.Literals(TARGET_IDS)), notInstalled: Schema.Array(Schema.Literals(TARGET_IDS)),
  snapshots: Schema.Number, latestSnapshot: Schema.optionalKey(Schema.String),
  change: Schema.optionalKey(GuiHarnessRequest), warnings: Schema.optionalKey(Schema.Array(Schema.String)),
  harnesses: Schema.Array(Schema.Struct({
    harness: Schema.Literals(TARGET_IDS), name: Schema.String, installed: Schema.Boolean,
    executable: Schema.optionalKey(Schema.String), root: Schema.String, rootExists: Schema.Boolean,
    status: Schema.Literals(["selected", "not-installed", "excluded", "detected", "absent"]),
    listed: Schema.Boolean, excluded: Schema.Boolean,
    pinnedRoot: Schema.optionalKey(Schema.String), snapshot: Schema.optionalKey(Schema.String),
  })),
});
export interface GuiHarnessReport extends Schema.Schema.Type<typeof GuiHarnessReport> {}

export const GuiRestoreRequest = Schema.Struct({ snapshot: Schema.NonEmptyString });
export const GuiBackups = Schema.Struct({ snapshots: Schema.Array(Schema.String) });
export interface GuiBackups extends Schema.Schema.Type<typeof GuiBackups> {}

export const GuiLocalFile = Schema.Struct({
  path: Schema.String, base64: Schema.String, executable: Schema.Boolean, digest: Schema.String,
});
export const GuiLocalItem = Schema.Struct({
  path: Schema.String, digest: Schema.NullOr(Schema.String), files: Schema.Array(GuiLocalFile),
});
export interface GuiLocalItem extends Schema.Schema.Type<typeof GuiLocalItem> {}
export const GuiLocalDelivery = Schema.Struct({
  item: Schema.String,
  state: Schema.Literals(["pending", "delivered"]),
  reason: Schema.optionalKey(Schema.String),
});
export const GuiLocalItems = Schema.Struct({
  delivery: Schema.Array(GuiLocalDelivery),
  items: Schema.Array(GuiLocalItem),
  config: Schema.Record(Schema.String, Schema.Json),
  canonicalConfig: Schema.Record(Schema.String, Schema.Json),
  settingsFiles: Schema.Record(Schema.String, Schema.Struct({ owned: Schema.Array(Schema.String), reserved: Schema.Array(Schema.String) })),
});
export interface GuiLocalItems extends Schema.Schema.Type<typeof GuiLocalItems> {}
export const GuiLocalChange = Schema.Struct({
  path: Schema.NonEmptyString,
  expectedDigest: Schema.NullOr(Schema.String),
  files: Schema.Array(Schema.Struct({
    path: Schema.NonEmptyString,
    base64: GuiBase64,
    executable: Schema.Boolean,
  })),
});
export const GuiLocalWrite = Schema.Struct({ changes: Schema.Array(GuiLocalChange) });
export const GuiLocalConfigRequest = Schema.Struct({
  expectedDigest: Schema.NullOr(Schema.String),
  edits: Schema.Array(Schema.Struct({
    path: Schema.Array(Schema.Union([Schema.String, Schema.Number])),
    value: Schema.optionalKey(Schema.Json),
  })),
});

/** Both roles list metadata and set/remove machine-local entries. Source-owned values cannot be replaced locally. Values are request-body-only. */
export const GuiSecretSummary = Schema.Struct({ name: Schema.String, origin: Schema.Literals(["local", "source"]) });
export interface GuiSecretSummary extends Schema.Schema.Type<typeof GuiSecretSummary> {}
export const GuiSecrets = Schema.Struct({ secrets: Schema.Array(GuiSecretSummary) });
export interface GuiSecrets extends Schema.Schema.Type<typeof GuiSecrets> {}
export const GuiSecretSet = Schema.Struct({ name: Schema.String, value: Schema.String });
export const GuiSecretName = Schema.Struct({ name: Schema.String });
export const GuiSecretRemoval = Schema.Struct({ name: Schema.String, removed: Schema.Boolean });
export interface GuiSecretRemoval extends Schema.Schema.Type<typeof GuiSecretRemoval> {}
export const GuiSecretSync = Schema.Struct({
  status: Schema.Literals(["not-enrolled", "not-shared", "synchronized"]), secrets: Schema.Array(Schema.String),
});
export interface GuiSecretSync extends Schema.Schema.Type<typeof GuiSecretSync> {}

/** POST /api/exports returns verified archive bytes. Decode into a Blob; never persist in browser storage. */
export const GuiExportRequest = Schema.Struct({ includeHarnesses: Schema.Boolean });
export const GuiArchiveDownload = Schema.Struct({
  filename: Schema.String,
  mediaType: Schema.Literal("application/gzip"),
  base64: Schema.String,
  sha256: Schema.String,
  manifestSha256: Schema.String,
  signer: Schema.String,
});
export interface GuiArchiveDownload extends Schema.Schema.Type<typeof GuiArchiveDownload> {}

/** Archive bytes stay in memory in the browser and in a private, short-lived server file. */
export const GuiArchiveImportInput = Schema.Struct({
  base64: GuiBase64,
  replace: Schema.Boolean,
  expectKey: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u))),
});
export const GuiArchiveImportApply = Schema.Struct({
  ...GuiArchiveImportInput.fields,
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
});
export const GuiArchiveImportResult = Schema.Struct({
  sha256: Schema.String,
  manifestSha256: Schema.String,
  signer: Schema.String,
  folderFiles: Schema.Number,
  replaced: Schema.Array(Schema.String),
  kept: Schema.optionalKey(Schema.Array(Schema.String)),
  harnessFiles: Schema.optionalKey(Schema.Struct({
    verified: Schema.Number, harnesses: Schema.Array(Schema.String), note: Schema.String,
  })),
  plan: Schema.Json,
  backup: Schema.optionalKey(Schema.String),
  outcome: Schema.optionalKey(Schema.Json),
});
export interface GuiArchiveImportResult extends Schema.Schema.Type<typeof GuiArchiveImportResult> {}
