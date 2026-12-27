import { Schema } from "effect";
import { ShieldLogEntry } from "../../projection/shield-log.types.ts";

/** `canonfig shield status`, also carried in /api/status for the machine evidence on Overview. */
export const GuiShieldStatus = Schema.Struct({
  enabled: Schema.Boolean,
  hard: Schema.Boolean,
  scope: Schema.Literals(["canonical", "local"]),
  destination: Schema.String,
  /** Harnesses whose applied output carries the Shield hook; empty until a sync projects it. */
  projected: Schema.Array(Schema.String),
  excludedPlugins: Schema.Array(Schema.String),
  note: Schema.String,
});

/**
 * A Native Plugin this machine loads, with what the review dialog shows before someone approves its code. Plugins
 * this machine excluded are not listed (the folder loader drops them); their ids are in `status.excludedPlugins`.
 */
export const GuiShieldPlugin = Schema.Struct({
  id: Schema.String,
  harnesses: Schema.Array(Schema.String),
  /** Entry files the harness loads, relative to the plugin folder. */
  entries: Schema.Array(Schema.String),
  /** Folder tools the plugin needs, like `tools/gh`. */
  requires: Schema.Array(Schema.String),
  digest: Schema.String,
  reviewed: Schema.Boolean,
});
export type GuiShieldPlugin = typeof GuiShieldPlugin.Type;

/** An edit this machine keeps on top of a published item. */
export const GuiLocalChange = Schema.Struct({
  /** `skills/<name>` or `instructions`. */
  item: Schema.String,
  state: Schema.Literals(["merged", "landed", "conflict", "shadowed"]),
  /** Files a person has to settle, for a conflict. */
  conflicts: Schema.Array(Schema.String),
  /** Published lines this machine leaves out (`-`) and lines it has instead (`+`). */
  difference: Schema.String,
  /** False once the Source has removed the item. */
  published: Schema.Boolean,
  /** Sent back with a decision, which is refused if either version changed since this listing. */
  digest: Schema.String,
});
export type GuiLocalChange = typeof GuiLocalChange.Type;

/** An item the last sync left alone while it synced the rest. */
export const GuiHeldItem = Schema.Struct({
  path: Schema.String,
  reason: Schema.String,
  /** Whether this machine can go back to the synced version. */
  droppable: Schema.Boolean,
  /** Sent back with a decision, which is refused if a newer sync found something else here. */
  digest: Schema.String,
});
export type GuiHeldItem = typeof GuiHeldItem.Type;

export const GuiCodexDuplicate = Schema.Struct({
  name: Schema.String,
  privatePath: Schema.String,
  sharedPath: Schema.String,
  replacement: Schema.Literals(["missing", "unverified", "verified"]),
  differs: Schema.NullOr(Schema.Boolean),
  digest: Schema.optionalKey(Schema.String),
});
export type GuiCodexDuplicate = typeof GuiCodexDuplicate.Type;

export const GuiShield = Schema.Struct({
  duplicates: Schema.Array(GuiCodexDuplicate),
  hookHarnesses: Schema.Array(Schema.String),
  status: GuiShieldStatus,
  /** The last 30 days, newest first. */
  log: Schema.Array(ShieldLogEntry),
  plugins: Schema.Array(GuiShieldPlugin),
  /** This machine's edits to published skills and instructions, as `canonfig local changes` lists them. */
  changes: Schema.Array(GuiLocalChange),
  held: Schema.Array(GuiHeldItem),
});
export type GuiShield = typeof GuiShield.Type;

/** What the Shield page can change; each maps to one `canonfig shield` command on this machine. */
export const GuiShieldRequest = Schema.Union([
  Schema.Struct({ action: Schema.Literal("enable"), hard: Schema.Boolean }),
  Schema.Struct({ action: Schema.Literal("disable") }),
  Schema.Struct({
    action: Schema.Literal("archive"),
    selected: Schema.NonEmptyArray(Schema.Struct({
      name: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/u)),
      digest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
    })),
  }),
  /** The digest the person saw; the command refuses it if the plugin's files changed since. */
  Schema.Struct({ action: Schema.Literal("review"), id: Schema.String, digest: Schema.String }),
  Schema.Struct({ action: Schema.Literals(["exclude", "include"]), id: Schema.String }),
  Schema.Struct({ action: Schema.Literal("drop-held"), path: Schema.String, digest: Schema.String }),
  Schema.Struct({
    action: Schema.Literal("decide-change"),
    decision: Schema.Literals(["drop", "keep", "detach"]),
    item: Schema.String.check(Schema.isPattern(/^(?:instructions|skills\/[A-Za-z0-9][A-Za-z0-9_-]*)$/u)),
    digest: Schema.String,
  }),
]);
export type GuiShieldRequest = typeof GuiShieldRequest.Type;
