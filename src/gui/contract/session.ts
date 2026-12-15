import { Schema } from "effect";
import { GuiShieldStatus } from "./shield.ts";
import { cliFailureCategories, exitCodeForFailure } from "../../cli/exit-codes.ts";

/** The CLI and its bundled browser use this module directly, without generated copies. */
export const GuiRole = Schema.Literals(["source", "follower", "unconfigured"]);

export const GuiSession = Schema.Struct({
  role: GuiRole,
  machineName: Schema.String,
  version: Schema.String,
  folderPath: Schema.String,
});
export type GuiSession = typeof GuiSession.Type;

const LifecycleStep = Schema.StructWithRest(
  Schema.Struct({ reached: Schema.Boolean, detail: Schema.String }),
  [Schema.Record(Schema.String, Schema.Json)],
);

const ReceiptStage = Schema.Struct({
  status: Schema.Literals(["verified", "not-verified", "not-reached", "not-selected", "pending"]),
  detail: Schema.String,
});

export const GuiCompletionReceipt = Schema.Struct({
  run: Schema.optionalKey(Schema.String),
  revision: Schema.optionalKey(Schema.String),
  published: ReceiptStage,
  applied: ReceiptStage,
  independentlyVerified: ReceiptStage,
  clientLoaded: ReceiptStage,
  scheduled: ReceiptStage,
  secondRunNoOp: Schema.Boolean,
  build: Schema.optionalKey(Schema.Struct({
    packageVersion: Schema.String, identity: Schema.String, stateFormat: Schema.Number,
  })),
});

/** Preserve the complete status payload, including role-specific run evidence. */
export const GuiStatus = Schema.StructWithRest(
  Schema.Struct({
    machineRole: Schema.Struct({
      role: GuiRole,
      follower: Schema.optionalKey(Schema.String),
      sourceFingerprint: Schema.optionalKey(Schema.String),
      tlsFingerprint: Schema.optionalKey(Schema.String),
    }),
    lifecycle: Schema.Record(Schema.String, LifecycleStep),
    next: Schema.optionalKey(Schema.Array(Schema.Union([
      Schema.Struct({ actor: Schema.Literal("agent"), command: Schema.String, why: Schema.String, mutates: Schema.Boolean }),
      Schema.Struct({ actor: Schema.Literal("human"), instructions: Schema.String, why: Schema.String }),
    ]))),
    tunnel: Schema.Json,
    shield: GuiShieldStatus,
    completionReceipt: Schema.optionalKey(GuiCompletionReceipt),
    enrollmentLifecycle: Schema.optionalKey(Schema.String),
    enrollmentRecovery: Schema.optionalKey(Schema.String),
  }),
  [Schema.Record(Schema.String, Schema.Json)],
);
export type GuiStatus = typeof GuiStatus.Type;

/** These are the CLI failure categories and exit codes, not HTTP status codes. */
export const GuiError = Schema.Struct({
  category: Schema.Literals(cliFailureCategories),
  code: Schema.optionalKey(Schema.String),
  exitCode: Schema.Literals(cliFailureCategories.map(exitCodeForFailure)),
  message: Schema.String,
});
export type GuiError = typeof GuiError.Type;

export const guiEndpoints = {
  session: "/api/session",
  status: "/api/status",
  issueReporting: "/api/issue-reporting",
} as const;
