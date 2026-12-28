import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { Effect, Schema } from "effect";
import { TaggedError } from "../domain/tagged-error.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import { decodeFolderConfig, isCrossPlatformAbsolutePath } from "../projection/folder.ts";
import { BackupIoError } from "../git/tool-process.ts";
import { readBackupMetadata } from "./backup-io.ts";
import { BackupName, BackupPolicies, type LocalBackupPolicy, BackupRuns, LocalBackups, capturesCredentials, requiresEncryption, sessionStores, type BackupOutcome } from "./backup.types.ts";

export class BackupError extends TaggedError<BackupError>()("BackupError", {
  code: Schema.Literals(["BACKUP_INVALID", "BACKUP_TOOL_REQUIRED", "BACKUP_VERIFY_FAILED", "BACKUP_CONFLICT", "BACKUP_CREDENTIAL_REQUIRED"]),
  message: Schema.String,
}) {}

/** Only our own diagnostics cross this boundary. Filesystem and tool errors may contain secrets. */
export const backupWork = <A>(operation: string, work: (signal: AbortSignal) => Promise<A>) => Effect.tryPromise({
  try: work,
  catch: cause => new BackupError({
    code: cause instanceof BackupIoError ? cause.code : "BACKUP_INVALID",
    message: cause instanceof BackupIoError ? cause.message : `${operation} failed. Check the private backup files and filesystem permissions.`,
  }),
});

const CodeError = Schema.Struct({ code: Schema.String });
export const missingBackupFile = (cause: unknown): boolean => Schema.is(CodeError)(cause) && cause.code === "ENOENT";
export const localBackupPath = (folder: string): string => join(folder, "backups.json");

export const readLocalBackups = (folder: string) => backupWork("Read local backup configuration", async (): Promise<LocalBackups> => {
  try { return await readBackupMetadata(localBackupPath(folder), LocalBackups); }
  catch (cause) {
    if (missingBackupFile(cause)) return { version: 1, policies: {}, passwords: {}, disabled: [], allowCredentials: [] };
    throw cause;
  }
});

export const writeLocalBackups = (folder: string, configuration: LocalBackups) => Effect.gen(function*() {
  const machine = yield* MachineState;
  const anchor = yield* machine.normalizePath({ path: folder });
  yield* machine.ensureDirectory({ path: anchor, mode: 0o700 });
  yield* machine.atomicWrite({ path: yield* machine.normalizePath({ path: localBackupPath(folder) }),
    content: new TextEncoder().encode(`${JSON.stringify(configuration, undefined, 2)}\n`), mode: 0o600 });
});

/** Machine-local history of the latest run and drill per policy, beside backups.json. */
export const backupRunsPath = (folder: string): string => join(folder, "backup-runs.json");

export const readBackupRuns = (folder: string) => backupWork("Read backup run history", async (): Promise<BackupRuns> => {
  try { return await readBackupMetadata(backupRunsPath(folder), BackupRuns); }
  catch (cause) {
    if (missingBackupFile(cause)) return {};
    throw cause;
  }
});

/**
 * Callers hold the `backups.json` run lock (`backupCommand`'s `record` takes it for each write), which serializes
 * this read-modify-write with configuration changes and other policies' outcomes.
 */
export const recordBackupOutcome = (folder: string, name: string, kind: "run" | "drill", outcome: BackupOutcome) => Effect.gen(function*() {
  const machine = yield* MachineState;
  const runs = yield* readBackupRuns(folder);
  yield* machine.atomicWrite({ path: yield* machine.normalizePath({ path: backupRunsPath(folder) }),
    content: new TextEncoder().encode(`${JSON.stringify({ ...runs, [name]: { ...runs[name], [kind]: outcome } }, undefined, 2)}\n`), mode: 0o600 });
});

export const readBackupPolicies = (folder: string) => Effect.gen(function*() {
  const local = yield* readLocalBackups(folder);
  const declared = yield* backupWork("Read Source backup policies", async (): Promise<BackupPolicies> => {
    let text: string;
    try { text = await readFile(join(folder, "canonfig.jsonc"), "utf8"); }
    catch (cause) { if (missingBackupFile(cause)) return {}; throw cause; }
    return decodeFolderConfig(join(folder, "canonfig.jsonc"), text).backupPolicies ?? {};
  });
  const policies = { ...declared, ...local.policies };
  Object.setPrototypeOf(policies, null);
  return { local, declared, policies };
});
export interface ValidateBackupPolicyOptions {
  /** Accept POSIX or Windows absolute local paths when validating for publication across platforms. */
  readonly crossPlatform?: boolean | undefined;
}

/** Destination passwords are aliases, not credentials embedded in a published policy. */
export const validateBackupPolicy = (
  policy: LocalBackupPolicy,
  options: ValidateBackupPolicyOptions = {},
): string | undefined => {
  if (policy.extraDirectory && (options.crossPlatform || !isAbsolute(policy.extraDirectory.path) || policy.extraDirectory.path.split(/[\\/]/u).includes(".."))) {
    return "An extra directory needs a machine-local policy and an absolute path below HOME without .. segments";
  }
  if (!policy.extraDirectory && !policy.folder && policy.harnesses.mode === "none" && !policy.sharedSecrets && !policy.sourceIdentity) return "Select the Canonical Folder, Target Harness files, an extra directory, Source identity or shared secrets";
  if (policy.harnesses.mode !== "none" && policy.harnesses.targets.length === 0) return "Select at least one Target Harness";
  if (new Set(policy.harnesses.targets).size !== policy.harnesses.targets.length) return "A Target Harness may be selected only once";
  const { mode, categories = [] } = policy.harnesses;
  if (mode !== "selected" && categories.length) return "Choose selected mode to specify harness categories";
  if (mode === "selected" && !categories.length && !policy.includeCredentials) return "Choose at least one harness category";
  if (new Set(categories).size !== categories.length) return "Choose each harness category only once";
  if (categories.includes("sessions")) {
    const unsupported = policy.harnesses.targets.find(target => sessionStores[target].length === 0);
    if (unsupported) return `Session backups are unavailable for ${unsupported}. Choose a supported harness or back up its entire folder.`;
  }
  if (policy.sourceIdentity && !policy.folder) return "Source identity recovery also needs the Canonical Folder";
  if (requiresEncryption(policy) && policy.passwordReference === undefined) return "Source identity, shared secrets, selected categories, full harness histories and extra directories require password encryption";
  const isAbsoluteDestination = options.crossPlatform ? isCrossPlatformAbsolutePath : isAbsolute;
  if (policy.destination.kind === "local" && !isAbsoluteDestination(policy.destination.path)) return "Local backup destination must be an absolute path";
  return undefined;
};

export const backupPassword = (policy: LocalBackupPolicy, local: LocalBackups) => Effect.gen(function*() {
  if (policy.passwordReference === undefined) return undefined;
  // Own properties only: an alias named `constructor` must not read Object.prototype.
  const reference = Object.hasOwn(local.passwords, policy.passwordReference) ? local.passwords[policy.passwordReference] : undefined;
  if (reference === undefined) return yield* new BackupError({ code: "BACKUP_CREDENTIAL_REQUIRED",
    message: `Set the local password alias with 'canonfig backup password ${policy.passwordReference} --stdin' before running this policy.` });
  const machine = yield* MachineState;
  return yield* machine.loadCredential({ reference }).pipe(Effect.mapError(() => new BackupError({
    code: "BACKUP_CREDENTIAL_REQUIRED", message: "The backup password could not be read. Unlock this machine's credential store; no plaintext backup was made.",
  })));
});

export const requireCapturePermission = (name: string, policy: LocalBackupPolicy, local: LocalBackups) => {
  const problem = validateBackupPolicy(policy);
  if (problem !== undefined) return Effect.fail(new BackupError({ code: "BACKUP_INVALID", message: problem }));
  return capturesCredentials(policy) && !local.allowCredentials.includes(name)
    ? Effect.fail(new BackupError({ code: "BACKUP_CREDENTIAL_REQUIRED",
      message: `Policy ${name} needs local consent. Run 'canonfig backup allow-credentials ${name}' after reviewing what it captures.` }))
    : Effect.void;
};

/** This installation's writer identifier, if it has one yet. Reading never creates it. */
export const readBackupOwner = (folder: string) => backupWork("Read backup owner", async () => {
  const path = join(folder, ".backup-owner");
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size > 64) throw new BackupIoError("BACKUP_INVALID", "Backup owner is not a bounded regular file");
    return Schema.decodeUnknownSync(BackupName)((await readFile(path, "utf8")).trim());
  } catch (cause) { if (missingBackupFile(cause)) return undefined; throw cause; }
});

/** Created once per installation. Never captured or copied into a recovered machine. */
export const backupOwner = (folder: string) => Effect.gen(function*() {
  const machine = yield* MachineState;
  const path = join(folder, ".backup-owner");
  const existing = yield* readBackupOwner(folder);
  if (existing !== undefined) return existing;
  yield* backupWork("Create backup directory", () => mkdir(folder, { recursive: true, mode: 0o700 }));
  const owner = randomUUID();
  const normalized = yield* machine.normalizePath({ path });
  return yield* machine.atomicWrite({ path: normalized,
    content: new TextEncoder().encode(`${owner}\n`), mode: 0o600, noReplace: true }).pipe(
    Effect.as(owner),
    Effect.catchTag("MachineFilesystemError", error => Effect.gen(function*() {
      // Another first-use check may have won the atomic publication.
      const winner = yield* readBackupOwner(folder);
      return winner ?? (yield* Effect.fail(error));
    })),
  );
});
