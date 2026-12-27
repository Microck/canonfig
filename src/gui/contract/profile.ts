import { Schema } from "effect";

/** Scan without regex backtracking or decoded copies, including multi-megabyte files. */
export const GuiBase64 = Schema.String.check(Schema.makeFilter((value) => {
  if (value.length % 4 !== 0) return "Expected padded base64.";
  let end = value.length;
  if (value.endsWith("==")) end -= 2;
  else if (value.endsWith("=")) end--;
  for (let index = 0; index < end; index++) {
    const code = value.charCodeAt(index);
    if (!((code >= 65 && code <= 90) || (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) || code === 43 || code === 47)) return "Expected padded base64.";
  }
  return undefined;
}));

/** Bytes use base64 so authored binary files round-trip without text conversion. */
export const GuiProfileFile = Schema.Struct({
  path: Schema.String,
  base64: GuiBase64,
  executable: Schema.Boolean,
});
export const GuiProfileItem = Schema.Struct({ path: Schema.String, digest: Schema.NullOr(Schema.String), files: Schema.Array(GuiProfileFile) });
export interface GuiProfileItem extends Schema.Schema.Type<typeof GuiProfileItem> {}
export const GuiProfileSnapshot = Schema.Struct({
  items: Schema.Array(GuiProfileItem),
  config: Schema.Record(Schema.String, Schema.Json),
  supportedSurfaces: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  reservedPaths: Schema.Array(Schema.Struct({ path: Schema.String, owner: Schema.String })),
  caseSensitive: Schema.Boolean,
});
export interface GuiProfileSnapshot extends Schema.Schema.Type<typeof GuiProfileSnapshot> {}
export const GuiProfileChange = Schema.Struct({ path: Schema.NonEmptyString, expectedDigest: Schema.NullOr(Schema.String), files: Schema.Array(GuiProfileFile) });
export const GuiProfileWrite = Schema.Struct({ changes: Schema.Array(GuiProfileChange) });
export const GuiProfileConfigEdit = Schema.Struct({ path: Schema.Array(Schema.Union([Schema.String, Schema.Int])), value: Schema.optionalKey(Schema.Json) });
export const GuiProfileConfigWrite = Schema.Struct({ expectedDigest: Schema.NullOr(Schema.String), edits: Schema.Array(GuiProfileConfigEdit), changes: Schema.Array(GuiProfileChange) });
export const GuiProfileSaved = Schema.Struct({ saved: Schema.Literal(true) });
/** `reviewDigest` is the validation's digest: publication refuses folder content that compiles to anything else. */
export const GuiPublicationRequest = Schema.Struct({ reviewer: Schema.NonEmptyString, reviewDigest: Schema.NonEmptyString });
export const GuiRevisionSelection = Schema.Struct({ revision: Schema.NonEmptyString });
export const GuiScanAcceptance = Schema.Struct({ reviewDigest: Schema.NonEmptyString, confirmAll: Schema.Literal(true) });
export const GuiScanReview = Schema.Struct({ reviewDigest: Schema.NonEmptyString, declared: Schema.Array(Schema.String), tools: Schema.Array(Schema.Json) });
/** A missing exact ID is an empty read, not a failed operation. */
export const GuiRevisionInspection = Schema.NullOr(Schema.Record(Schema.String, Schema.Json));
export const GuiRevisionApproval = Schema.Struct({
  revision: Schema.String, proposalDigest: Schema.String, revisionDigest: Schema.String,
  reviewer: Schema.String, reviewedAt: Schema.String, recordedAt: Schema.String,
});
export const GuiRevisionChanges = Schema.Struct({
  previousRevision: Schema.NullOr(Schema.String),
  added: Schema.Array(Schema.String), changed: Schema.Array(Schema.String), removed: Schema.Array(Schema.String),
});
export const GuiRevisions = Schema.Struct({ revisions: Schema.Array(Schema.Struct({
  id: Schema.String, profileId: Schema.String, sequence: Schema.Number, digest: Schema.String, publishedAt: Schema.String,
  approval: Schema.NullOr(GuiRevisionApproval), resourceChanges: GuiRevisionChanges,
})) });
export interface GuiRevisions extends Schema.Schema.Type<typeof GuiRevisions> {}
/** A valid folder carries the digest of its compiled content, which a publication must name; an invalid one carries null. */
export const GuiProfileValidationRequest = Schema.Struct({ items: Schema.Array(Schema.Struct({
  path: Schema.String, digest: Schema.NullOr(Schema.String),
})) });
export const GuiProfileValidation = Schema.Union([
  Schema.Struct({ valid: Schema.Literal(true), errors: Schema.Array(Schema.String), reviewDigest: Schema.NonEmptyString, profile: Schema.Json, changes: GuiRevisionChanges }),
  Schema.Struct({ valid: Schema.Literal(false), errors: Schema.Array(Schema.String), reviewDigest: Schema.Null, profile: Schema.Null }),
]);
export type GuiProfileValidation = Schema.Schema.Type<typeof GuiProfileValidation>;
export const GuiSkillTrack = Schema.Struct({ name: Schema.NonEmptyString, source: Schema.NonEmptyString, ref: Schema.NonEmptyString, subdir: Schema.NonEmptyString });
/** An empty check selection reads every tracked skill, matching the CLI. */
export const GuiSkillSelection = Schema.Struct({ names: Schema.Array(Schema.NonEmptyString) });
export const GuiTrackedSkill = Schema.Struct({ name: Schema.String, path: Schema.String, source: Schema.String, ref: Schema.String, subdir: Schema.String, commit: Schema.String, digest: Schema.String });
export const GuiSkills = Schema.Struct({ version: Schema.Literal(1), skills: Schema.Array(GuiTrackedSkill) });
export interface GuiSkills extends Schema.Schema.Type<typeof GuiSkills> {}
export const GuiSkillExpectation = Schema.Struct({ name: Schema.NonEmptyString, path: Schema.NonEmptyString, previousCommit: Schema.NonEmptyString, nextCommit: Schema.NonEmptyString, previousDigest: Schema.NonEmptyString, nextDigest: Schema.NonEmptyString });
/** Apply always carries an explicit, nonempty reviewed selection. */
export const GuiSkillUpdate = Schema.Struct({ expected: Schema.NonEmptyArray(GuiSkillExpectation) });
export const GuiSkillCheck = Schema.Struct({ ...GuiSkillExpectation.fields, status: Schema.Literals(["unchanged", "update-available", "local-edits"]), added: Schema.Array(Schema.String), changed: Schema.Array(Schema.String), removed: Schema.Array(Schema.String) });
export const GuiSkillChecks = Schema.Array(GuiSkillCheck);
export interface GuiSkillCheck extends Schema.Schema.Type<typeof GuiSkillCheck> {}
export const GuiSkillTransferRequest = Schema.Struct({ name: Schema.NonEmptyString, exporting: Schema.Boolean });
export const GuiSkillTransfer = Schema.Struct({
  path: Schema.String, scope: Schema.String, comparison: Schema.Literals(["unavailable", "mirror-drift", "different", "shadowed", "matches"]),
  revision: Schema.NullOr(Schema.String), transfer: Schema.optionalKey(Schema.String),
});
export const GuiSkillImportRequest = Schema.Struct({ transfer: Schema.NonEmptyString, reviewedDigest: Schema.optionalKey(Schema.NonEmptyString) });
export const GuiSkillImport = Schema.Struct({
  path: Schema.String, reviewDigest: Schema.NonEmptyString, conflict: Schema.NullOr(Schema.String),
  applied: Schema.Boolean, scope: Schema.String, warning: Schema.NullOr(Schema.String),
  files: Schema.Array(Schema.Struct({ path: Schema.String, executable: Schema.Boolean, bytes: Schema.Number })),
});
export const profileEndpoints = { localSkill: "/api/local/skills/transfer", importSkill: "/api/profile/skills/import", items: "/api/profile/items", config: "/api/profile/config", validate: "/api/profile/validate", toolUpdates: "/api/profile/tools/check", scan: "/api/profile/scan", acceptScan: "/api/profile/scan/accept", publications: "/api/publications", revisions: "/api/revisions", revision: "/api/revisions/inspect", skills: "/api/skills", track: "/api/skills/track", check: "/api/skills/check", update: "/api/skills/update" } as const;
