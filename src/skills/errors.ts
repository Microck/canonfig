import type { CliFailureCategory } from "../cli/exit-codes.ts";

export const skillFailureCategories = {
  PATH_COMPONENT_NOT_DIRECTORY: "usage-or-configuration",
  PATH_CREATE_FAILED: "verification-or-apply-failure",
  PATH_ESCAPE: "conflict-or-drift",
  SKILL_COMMAND_UNKNOWN: "usage-or-configuration",
  SKILL_COMMIT_INVALID: "usage-or-configuration",
  SKILL_CONFIG_EDITED: "conflict-or-drift",
  SKILL_CONFIG_INVALID: "usage-or-configuration",
  SKILL_FETCH_FAILED: "transport",
  SKILL_LIMIT_INVALID: "usage-or-configuration",
  SKILL_LOCAL_EDITED: "conflict-or-drift",
  SKILL_LOCK_CONFLICT: "conflict-or-drift",
  SKILL_MANIFEST_REQUIRED: "usage-or-configuration",
  SKILL_NAME_CONFLICT: "conflict-or-drift",
  SKILL_NAME_NOT_FOUND: "usage-or-configuration",
  SKILL_OPTION_INVALID: "usage-or-configuration",
  SKILL_OPTION_NOT_ALLOWED: "usage-or-configuration",
  SKILL_OPTION_REQUIRED: "usage-or-configuration",
  SKILL_OPTION_UNKNOWN: "usage-or-configuration",
  SKILL_PATH_CONFLICT: "conflict-or-drift",
  SKILL_PATH_INVALID: "usage-or-configuration",
  SKILL_RECOVERY_REQUIRED: "human-action-required",
  SKILL_REF_INVALID: "usage-or-configuration",
  SKILL_SOURCE_INVALID: "usage-or-configuration",
  SKILL_SYMLINK_CYCLE: "usage-or-configuration",
  SKILL_TRACK_REQUIRED: "usage-or-configuration",
  SKILL_TRANSITION_INVALID: "usage-or-configuration",
  SKILL_VERIFY_FAILED: "verification-or-apply-failure",
  SYMLINK_ESCAPE: "conflict-or-drift",
  UNSAFE_PATH: "usage-or-configuration",
} as const satisfies Record<string, CliFailureCategory>;

export type SkillErrorCode = keyof typeof skillFailureCategories;

export class CanonfigError extends Error {
  readonly code: SkillErrorCode;
  constructor(code: SkillErrorCode, message: string) {
    super(message);
    this.name = "CanonfigError";
    this.code = code;
  }
}

export function errnoCode(cause: unknown): string | undefined {
  return cause instanceof Error && "code" in cause ? String(cause.code) : undefined;
}

export function describeSkillFailure(cause: unknown) {
  const code = cause instanceof CanonfigError ? cause.code : undefined;
  const category: CliFailureCategory = code === undefined ? "internal" : skillFailureCategories[code];
  return { category, code, message: cause instanceof Error ? cause.message : String(cause) };
}
