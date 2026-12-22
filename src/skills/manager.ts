import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Option, Schema } from "effect";
import { CanonfigError, errnoCode } from "./errors.ts";
import { assertNoSymlinkPathComponents, atomicWrite, ensureDirectoryNoFollow } from "./filesystem.ts";
import { fetchSkill, fingerprint, inventory, normalizeSource, readLocalSkill, safePath, validateSource, type SkillFile, type SkillSource } from "./upstream.ts";

export interface TrackedSkill extends SkillSource { name: string; path: string; commit: string; digest: string }
export interface SkillConfig { version: 1; skills: TrackedSkill[] }
export interface SkillLocation { root: string; config: string }
export interface SkillUpdateExpectation { name: string; path: string; previousCommit: string; nextCommit: string; previousDigest: string; nextDigest: string }
export interface SkillCheck extends SkillUpdateExpectation { status: "unchanged" | "update-available" | "local-edits"; added: string[]; changed: string[]; removed: string[] }

const TrackedSkillSchema = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
  source: Schema.String,
  ref: Schema.String,
  subdir: Schema.String,
  commit: Schema.String,
  digest: Schema.String,
});
const SkillConfigSchema = Schema.Struct({
  version: Schema.Literal(1),
  skills: Schema.Array(TrackedSkillSchema),
});

export function parseConfig(input: SkillConfig | Schema.Json): SkillConfig {
  const decoded = Schema.decodeUnknownOption(SkillConfigSchema)(input, { onExcessProperty: "error" });
  if (Option.isNone(decoded)) {
    throw new CanonfigError("SKILL_CONFIG_INVALID", "Expected version 1 and skills array with exact fields name, path, source, ref, subdir, commit and digest");
  }
  const names = new Set<string>();
  const paths: string[] = [];
  const skills = decoded.value.skills.map((skill): TrackedSkill => {
    if (!/^[a-z0-9][a-z0-9._-]*$/iu.test(skill.name) || names.has(skill.name.toLowerCase())) throw new CanonfigError("SKILL_NAME_CONFLICT", "Skill names must be unique simple identifiers");
    names.add(skill.name.toLowerCase());
    const relative = safePath(skill.path).normalize("NFC").toLowerCase();
    if (paths.some((other) => relative === other || relative.startsWith(`${other}/`) || other.startsWith(`${relative}/`))) throw new CanonfigError("SKILL_PATH_CONFLICT", "Tracked skill directories cannot overlap");
    paths.push(relative);
    if (!/^[a-f0-9]{40,64}$/u.test(skill.commit) || !/^[a-f0-9]{64}$/u.test(skill.digest)) throw new CanonfigError("SKILL_CONFIG_INVALID", "Invalid recorded commit or content digest");
    normalizeSource(skill.source, process.cwd());
    validateSource(skill);
    return { ...skill };
  });
  return { version: 1, skills };
}
function configPath(location: SkillLocation): string {
  return path.join(location.root, safePath(location.config));
}
async function readConfig(location: SkillLocation): Promise<SkillConfig> {
  const file = configPath(location);
  await assertNoSymlinkPathComponents(location.root, file);
  try {
    const stat = await fs.stat(file);
    if (stat.size > 1024 * 1024) throw new CanonfigError("SKILL_CONFIG_INVALID", "Skill configuration exceeds 1 MiB");
    return parseConfig(JSON.parse(await fs.readFile(file, "utf8")));
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return { version: 1, skills: [] };
    if (error instanceof CanonfigError) throw error;
    throw new CanonfigError("SKILL_CONFIG_INVALID", "Could not parse skill source configuration; it was not reset or overwritten");
  }
}
function checkDestination(location: SkillLocation, skill: TrackedSkill): void {
  const destination = safePath(skill.path).normalize("NFC").toLowerCase();
  const config = safePath(location.config).normalize("NFC").toLowerCase();
  if (config === destination || config.startsWith(`${destination}/`) || destination.startsWith(`${config}/`)) throw new CanonfigError("SKILL_PATH_CONFLICT", "A skill directory cannot contain its source configuration");
}
async function writeConfig(location: SkillLocation, config: SkillConfig, write = atomicWrite): Promise<void> {
  const validated = parseConfig(config);
  for (const skill of validated.skills) checkDestination(location, skill);
  await write(configPath(location), JSON.stringify(validated, null, 2) + "\n", 0o600, location.root);
}
async function exists(file: string): Promise<boolean> {
  try { await fs.lstat(file); return true; } catch (error) { if (errnoCode(error) === "ENOENT") return false; throw error; }
}
async function withLock<T>(location: SkillLocation, action: () => Promise<T>): Promise<T> {
  const lock = `${configPath(location)}.lock`;
  await ensureDirectoryNoFollow(location.root, path.dirname(lock));
  await assertNoSymlinkPathComponents(location.root, lock);
  let handle;
  try { handle = await fs.open(lock, "wx", 0o600); }
  catch (error) {
    if (errnoCode(error) === "EEXIST") throw new CanonfigError("SKILL_LOCK_CONFLICT", "Another update or interrupted operation holds the skill lock. Inspect the lock and recovery journal before removing a stale lock");
    throw error;
  }
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + "\n");
    if (await exists(`${configPath(location)}.pending`)) {
      let journal: SkillTransaction;
      try {
        journal = Schema.decodeUnknownSync(SkillTransaction)(JSON.parse(await fs.readFile(`${configPath(location)}.pending`, "utf8")));
      } catch {
        throw new CanonfigError("SKILL_RECOVERY_REQUIRED", "The skill update recovery journal is invalid or unreadable. Preserve it and inspect the installed skills and source configuration before retrying");
      }
      const phase = `The recorded transaction phase is ${journal._tag}; swap phases are ${journal.swaps.map((swap) => `${swap.path}: ${swap._tag}`).join(", ")}`;
      throw new CanonfigError("SKILL_RECOVERY_REQUIRED", `A previous update left a .pending recovery journal. ${phase}. Preserve the journal and backups, compare installed trees and source configuration with the recorded digests, and finish or restore that update manually before removing the journal and any stale lock`);
    }
    return await action();
  } finally { await handle.close(); await fs.unlink(lock); }
}
export async function listSkills(location: SkillLocation): Promise<SkillConfig> { return readConfig(location); }
export async function trackSkill(location: SkillLocation, input: SkillSource & { name: string; path: string }): Promise<TrackedSkill> {
  return withLock(location, async () => {
    const config = await readConfig(location);
    const source = normalizeSource(input.source, location.root);
    const fetched = await fetchSkill({ ...input, source });
    const skill: TrackedSkill = { ...input, source, commit: fetched.commit, digest: fingerprint(fetched.files) };
    const candidate = parseConfig({ version: 1, skills: [...config.skills, skill] });
    checkDestination(location, skill);
    const local = await readLocalSkill(location.root, skill.path);
    if (fingerprint(local) !== skill.digest) throw new CanonfigError("SKILL_LOCAL_EDITED", "Installed skill differs from the specified upstream revision; tracking refuses to adopt or overwrite unexplained local edits. Select its original ref or reconcile it first");
    if (JSON.stringify(await readConfig(location)) !== JSON.stringify(config)) throw new CanonfigError("SKILL_CONFIG_EDITED", "Source configuration changed during tracking; nothing was recorded");
    await writeConfig(location, candidate);
    return skill;
  });
}
interface Prepared { skill: TrackedSkill; check: SkillCheck; files: SkillFile[]; digest: string }
async function prepare(location: SkillLocation, config: SkillConfig, names: readonly string[]): Promise<Prepared[]> {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  for (const name of wanted) if (!config.skills.some((skill) => skill.name.toLowerCase() === name)) throw new CanonfigError("SKILL_NAME_NOT_FOUND", `Skill is not tracked: ${name}`);
  const result: Prepared[] = [];
  for (const skill of config.skills) {
    if (wanted.size && !wanted.has(skill.name.toLowerCase())) continue;
    checkDestination(location, skill);
    const local = await readLocalSkill(location.root, skill.path);
    const fetched = await fetchSkill({ ...skill, source: normalizeSource(skill.source, location.root) });
    const digest = fingerprint(fetched.files);
    const before = inventory(local); const after = inventory(fetched.files);
    result.push({ skill, files: fetched.files, digest, check: {
      name: skill.name, path: skill.path, previousCommit: skill.commit, nextCommit: fetched.commit,
      previousDigest: skill.digest, nextDigest: digest,
      status: fingerprint(local) !== skill.digest ? "local-edits" : digest === skill.digest ? "unchanged" : "update-available",
      added: Object.keys(after).filter((key) => !Object.hasOwn(before, key)),
      removed: Object.keys(before).filter((key) => !Object.hasOwn(after, key)),
      changed: Object.keys(after).filter((key) => Object.hasOwn(before, key) && before[key] !== after[key]),
    } });
  }
  return result;
}
export async function checkSkills(location: SkillLocation, names: readonly string[]): Promise<SkillCheck[]> {
  return (await prepare(location, await readConfig(location), names)).map((item) => item.check);
}

/** Injectable transaction boundary; defaults always use the real filesystem. */
export interface SkillUpdateOperations {
  rename: typeof fs.rename;
  remove: typeof fs.rm;
  writeFile: typeof fs.writeFile;
  writeAtomic: typeof atomicWrite;
}
export const skillUpdateOperations: SkillUpdateOperations = {
  rename: fs.rename, remove: fs.rm, writeFile: fs.writeFile, writeAtomic: atomicWrite,
};

const swapFields = {
  path: Schema.String, staged: Schema.String, backup: Schema.String,
  previousDigest: Schema.String, expectedDigest: Schema.String,
};
const SkillSwap = Schema.TaggedUnion({
  Staging: swapFields,
  Staged: swapFields,
  MovingOld: swapFields,
  OldMoved: swapFields,
  Installing: swapFields,
  Installed: swapFields,
  RemovingNew: swapFields,
  Restoring: swapFields,
  Restored: swapFields,
  RecoveryRequired: { ...swapFields, cause: Schema.String },
});
type SkillSwap = typeof SkillSwap.Type;
const transactionFields = {
  version: Schema.Literal(2),
  previousConfig: SkillConfigSchema,
  swaps: Schema.Array(SkillSwap),
};
const SkillTransaction = Schema.TaggedUnion({
  Preparing: transactionFields,
  Swapping: transactionFields,
  PublishingConfig: transactionFields,
  ConfigCommitted: transactionFields,
  RollingBack: transactionFields,
  Finished: transactionFields,
});
type SkillTransaction = typeof SkillTransaction.Type;
type SkillTransition =
  | { readonly _tag: "Record" }
  | { readonly _tag: "Transaction"; readonly phase: SkillTransaction["_tag"] }
  | { readonly _tag: "Swap"; readonly index: number; readonly phase: Exclude<SkillSwap["_tag"], "RecoveryRequired"> }
  | { readonly _tag: "Recovery"; readonly index: number; readonly cause: string };

function swapTransitionAllowed(transaction: SkillTransaction["_tag"], from: SkillSwap["_tag"], to: SkillSwap["_tag"]): boolean {
  switch (transaction) {
    case "Preparing":
      return from === "Staging" && to === "Staged";
    case "Swapping":
      switch (from) {
        case "Staged": return to === "MovingOld";
        case "MovingOld": return to === "OldMoved" || to === "Staged";
        case "OldMoved": return to === "Installing";
        case "Installing": return to === "Installed" || to === "OldMoved";
        default: return false;
      }
    case "RollingBack":
      if (to === "RecoveryRequired") return from !== "RecoveryRequired";
      switch (from) {
        case "Staging":
        case "Staged":
        case "Restoring": return to === "Restored";
        case "MovingOld": return to === "Restoring" || to === "Restored";
        case "OldMoved": return to === "Restoring";
        case "Installing": return to === "RemovingNew" || to === "Restoring";
        case "Installed": return to === "RemovingNew";
        case "RemovingNew": return to === "OldMoved";
        default: return false;
      }
    default:
      return false;
  }
}
const transactionTransitions = {
  Preparing: ["Swapping", "RollingBack"],
  Swapping: ["PublishingConfig", "RollingBack"],
  PublishingConfig: ["ConfigCommitted", "RollingBack"],
  ConfigCommitted: ["Finished"],
  RollingBack: ["Finished"],
  Finished: [],
} satisfies Readonly<Record<SkillTransaction["_tag"], ReadonlyArray<SkillTransaction["_tag"]>>>;
function assertExpectedPreview(prepared: readonly Prepared[], expected: readonly SkillUpdateExpectation[]): void {
  const reviewed = new Map(expected.map((check) => [check.name, check]));
  const matches = prepared.length === expected.length && prepared.every(({ check }) => {
    const approved = reviewed.get(check.name);
    return approved !== undefined && check.path === approved.path
      && check.previousCommit === approved.previousCommit && check.nextCommit === approved.nextCommit
      && check.previousDigest === approved.previousDigest && check.nextDigest === approved.nextDigest;
  });
  if (!matches) throw new CanonfigError("SKILL_CONFIG_EDITED", "The preview is out of date. Check for updates again.");
}

async function createInitialSwaps(location: SkillLocation, changed: readonly Prepared[]): Promise<SkillSwap[]> {
  const swaps: SkillSwap[] = [];
  for (const item of changed) {
    const destination = path.join(location.root, item.skill.path);
    await assertNoSymlinkPathComponents(location.root, destination);
    const suffix = randomUUID();
    swaps.push({
      _tag: "Staging", path: item.skill.path,
      staged: path.relative(location.root, `${destination}.canonfig-stage-${suffix}`),
      backup: path.relative(location.root, `${destination}.canonfig-backup-${suffix}`),
      previousDigest: item.skill.digest, expectedDigest: item.digest,
    });
  }
  return swaps;
}

interface TransactionJournal {
  readonly current: () => SkillTransaction;
  readonly swapAt: (index: number) => SkillSwap;
  readonly transition: (event: SkillTransition) => Promise<void>;
}

function createTransactionJournal(
  location: SkillLocation,
  journalPath: string,
  initial: SkillTransaction,
  operations: SkillUpdateOperations,
): TransactionJournal {
  let transaction = initial;
  const swapAt = (index: number): SkillSwap => {
    const swap = transaction.swaps[index];
    if (swap === undefined) throw new CanonfigError("SKILL_TRANSITION_INVALID", `Unknown skill swap ${index}`);
    return swap;
  };
  // This is the only writer of transaction and per-skill lifecycle state.
  // Intent phases precede renames so a crash never claims a rename did not run,
  // and in-memory state advances only after the journal write succeeds.
  const transition = async (event: SkillTransition): Promise<void> => {
    let nextTransaction: SkillTransaction = transaction;
    if (event._tag === "Transaction") {
      if (!transactionTransitions[transaction._tag].some((phase) => phase === event.phase)
        || event.phase === "Swapping" && transaction.swaps.some((swap) => swap._tag !== "Staged")
        || event.phase === "PublishingConfig" && transaction.swaps.some((swap) => swap._tag !== "Installed")
        || event.phase === "Finished" && transaction._tag === "RollingBack" && transaction.swaps.some((swap) => swap._tag !== "Restored")) {
        throw new CanonfigError("SKILL_TRANSITION_INVALID", `Cannot transition skill transaction from ${transaction._tag} to ${event.phase}`);
      }
      nextTransaction = { ...transaction, _tag: event.phase };
    } else if (event._tag === "Swap" || event._tag === "Recovery") {
      const previous = transaction.swaps[event.index];
      const phase = event._tag === "Recovery" ? "RecoveryRequired" : event.phase;
      if (previous === undefined || !swapTransitionAllowed(transaction._tag, previous._tag, phase)) {
        throw new CanonfigError("SKILL_TRANSITION_INVALID", `Cannot transition skill swap to ${phase} in ${transaction._tag}`);
      }
      const { _tag: _ignored, ...fields } = previous;
      const next: SkillSwap = event._tag === "Recovery"
        ? { ...fields, _tag: "RecoveryRequired", cause: event.cause }
        : { ...fields, _tag: event.phase };
      nextTransaction = { ...transaction, swaps: transaction.swaps.map((swap, index) => index === event.index ? next : swap) };
    }
    await operations.writeAtomic(journalPath, JSON.stringify(nextTransaction, null, 2) + "\n", 0o600, location.root);
    transaction = nextTransaction;
  };
  return { current: () => transaction, swapAt, transition };
}

async function stageSkillUpdates(
  location: SkillLocation,
  changed: readonly Prepared[],
  journal: TransactionJournal,
  operations: SkillUpdateOperations,
): Promise<void> {
  for (const [index, item] of changed.entries()) {
    const swap = journal.swapAt(index);
    const destination = path.join(location.root, swap.path);
    const staged = path.join(location.root, swap.staged);
    const originalDirectoryMode = (await fs.stat(destination)).mode & 0o777;
    await fs.mkdir(staged, { mode: 0o700 });
    for (const file of item.files) {
      const target = path.join(staged, safePath(file.path));
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      const previous = path.join(destination, file.path);
      const previousStat = await fs.lstat(previous).catch((cause: unknown) => {
        const code = errnoCode(cause);
        if (code === "ENOENT" || code === "ENOTDIR") return undefined;
        throw cause;
      });
      const permissions = previousStat?.isFile() ? (previousStat.mode & 0o666) : 0o600;
      const mode = permissions | (file.executable ? ((permissions & 0o444) >> 2) : 0);
      await operations.writeFile(target, file.bytes, { flag: "wx", mode });
      if (process.platform !== "win32") await fs.chmod(target, mode);
    }
    if (process.platform !== "win32") await fs.chmod(staged, originalDirectoryMode);
    const stagedRelative = path.relative(location.root, staged).split(path.sep).join("/");
    if (fingerprint(await readLocalSkill(location.root, stagedRelative)) !== item.digest) {
      throw new CanonfigError("SKILL_VERIFY_FAILED", "Staged skill did not match fetched content");
    }
    await journal.transition({ _tag: "Swap", index, phase: "Staged" });
  }
}

type SwapDiskState = "untouched" | "old-moved" | "installed";

/**
 * Temporarily restore owner read/write/execute bits on a confined directory
 * tree so recursive removal succeeds on read-only (e.g. 0o500) skill folders.
 */
async function makeTreeOwnerWritable(root: string, target: string): Promise<void> {
  if (process.platform === "win32") return;
  await assertNoSymlinkPathComponents(root, target);
  const stat = await fs.lstat(target).catch((cause: unknown) => {
    if (errnoCode(cause) === "ENOENT") return undefined;
    throw cause;
  });
  if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) return;
  const currentMode = stat.mode & 0o777;
  if ((currentMode & 0o700) !== 0o700) {
    await fs.chmod(target, currentMode | 0o700);
  }
  for (const entry of await fs.readdir(target, { withFileTypes: true })) {
    if (!entry.isSymbolicLink() && entry.isDirectory()) {
      await makeTreeOwnerWritable(root, path.join(target, entry.name));
    }
  }
}

async function swapStagedSkills(
  location: SkillLocation,
  journal: TransactionJournal,
  operations: SkillUpdateOperations,
  diskState: Array<SwapDiskState>,
): Promise<void> {
  for (const [index, swap] of journal.current().swaps.entries()) {
    const destination = path.join(location.root, swap.path);
    const backup = path.join(location.root, swap.backup);
    await assertNoSymlinkPathComponents(location.root, destination);
    if (fingerprint(await readLocalSkill(location.root, swap.path)) !== swap.previousDigest) {
      throw new CanonfigError("SKILL_LOCAL_EDITED", "Skill changed while update was staged; refusing replacement");
    }
    await journal.transition({ _tag: "Swap", index, phase: "MovingOld" });
    try { await operations.rename(destination, backup); }
    catch (error) {
      try { await journal.transition({ _tag: "Swap", index, phase: "Staged" }); }
      catch { /* Rollback uses diskState when journal persistence also fails. */ }
      throw error;
    }
    diskState[index] = "old-moved";
    await journal.transition({ _tag: "Swap", index, phase: "OldMoved" });
    if (fingerprint(await readLocalSkill(location.root, swap.backup.split(path.sep).join("/"))) !== swap.previousDigest) {
      throw new CanonfigError("SKILL_LOCAL_EDITED", "Skill changed during replacement; restoring its backup");
    }
    await journal.transition({ _tag: "Swap", index, phase: "Installing" });
    try { await operations.rename(path.join(location.root, swap.staged), destination); }
    catch (error) {
      try { await journal.transition({ _tag: "Swap", index, phase: "OldMoved" }); }
      catch { /* Rollback uses diskState when journal persistence also fails. */ }
      throw error;
    }
    diskState[index] = "installed";
    await journal.transition({ _tag: "Swap", index, phase: "Installed" });
  }
}

async function rollbackSkillSwaps(
  location: SkillLocation,
  journal: TransactionJournal,
  operations: SkillUpdateOperations,
  diskState: Array<SwapDiskState>,
): Promise<void> {
  let journalBroken = false;
  let recoveryRequired = false;
  const tryTransition = async (event: SkillTransition): Promise<void> => {
    if (journalBroken) return;
    try {
      await journal.transition(event);
    } catch {
      journalBroken = true;
    }
  };
  await tryTransition({ _tag: "Transaction", phase: "RollingBack" });
  for (let index = journal.current().swaps.length - 1; index >= 0; index--) {
    const swap = journal.swapAt(index);
    const destination = path.join(location.root, swap.path);
    try {
      if (diskState[index] === "installed") {
        if (fingerprint(await readLocalSkill(location.root, swap.path)) !== swap.expectedDigest) {
          throw new Error("New local edits require manual recovery");
        }
        await tryTransition({ _tag: "Swap", index, phase: "RemovingNew" });
        await makeTreeOwnerWritable(location.root, destination);
        await operations.remove(destination, { recursive: true });
        diskState[index] = "old-moved";
        await tryTransition({ _tag: "Swap", index, phase: "OldMoved" });
      }
      if (diskState[index] === "old-moved") {
        await tryTransition({ _tag: "Swap", index, phase: "Restoring" });
        await operations.rename(path.join(location.root, swap.backup), destination);
        diskState[index] = "untouched";
      }
      await tryTransition({ _tag: "Swap", index, phase: "Restored" });
    } catch (cause) {
      recoveryRequired = true;
      await tryTransition({ _tag: "Recovery", index, cause: cause instanceof Error ? cause.message : String(cause) });
    }
  }
  if (recoveryRequired || journalBroken || journal.current().swaps.some((swap) => swap._tag === "RecoveryRequired")) {
    throw new CanonfigError("SKILL_RECOVERY_REQUIRED", `Update stopped and rollback needs manual recovery. Backups are preserved; inspect ${location.config}.pending`);
  }
  try {
    await journal.transition({ _tag: "Transaction", phase: "Finished" });
  } catch {
    throw new CanonfigError("SKILL_RECOVERY_REQUIRED", `Update rolled back installed skills but could not finalize ${location.config}.pending`);
  }
}

async function cleanupFinishedSwaps(
  location: SkillLocation,
  journalPath: string,
  transaction: SkillTransaction,
  operations: SkillUpdateOperations,
): Promise<void> {
  if (transaction._tag !== "Finished") return;
  for (const swap of transaction.swaps) {
    try {
      const stagedPath = path.join(location.root, swap.staged);
      await makeTreeOwnerWritable(location.root, stagedPath);
      await operations.remove(stagedPath, { recursive: true, force: true });
    } catch { /* Best-effort cleanup must not mask the transaction result. */ }
    if (swap._tag === "Installed") {
      try {
        const backupPath = path.join(location.root, swap.backup);
        await makeTreeOwnerWritable(location.root, backupPath);
        await operations.remove(backupPath, { recursive: true, force: true });
      } catch { /* Retain the backup without preventing journal cleanup. */ }
    }
  }
  if (await exists(journalPath)) await fs.unlink(journalPath);
}

export async function updateSkills(location: SkillLocation, names: readonly string[], operations: SkillUpdateOperations = skillUpdateOperations, validateSelection?: (config: SkillConfig) => void, expected?: readonly SkillUpdateExpectation[]): Promise<SkillCheck[]> {
  return withLock(location, async () => {
    const original = await readConfig(location);
    validateSelection?.(original);
    const prepared = await prepare(location, original, names);
    if (expected !== undefined) assertExpectedPreview(prepared, expected);
    if (prepared.some((item) => item.check.status === "local-edits")) throw new CanonfigError("SKILL_LOCAL_EDITED", "Local edits detected. No skill was updated; check the preview and reconcile changes before applying");
    const changed = prepared.filter((item) => item.check.status === "update-available");
    if (!changed.length) return prepared.map((item) => item.check);
    const swaps = await createInitialSwaps(location, changed);
    const diskState: Array<SwapDiskState> = swaps.map(() => "untouched");
    const journalPath = `${configPath(location)}.pending`;
    const initial = Schema.decodeUnknownSync(SkillTransaction)({ _tag: "Preparing", version: 2, previousConfig: original, swaps });
    const journal = createTransactionJournal(location, journalPath, initial, operations);
    await journal.transition({ _tag: "Record" });
    let configCommitted = false;
    try {
      await stageSkillUpdates(location, changed, journal, operations);
      if (JSON.stringify(await readConfig(location)) !== JSON.stringify(original)) throw new CanonfigError("SKILL_CONFIG_EDITED", "Source configuration changed while updates were prepared");
      await journal.transition({ _tag: "Transaction", phase: "Swapping" });
      await swapStagedSkills(location, journal, operations, diskState);
      const next: SkillConfig = { version: 1, skills: original.skills.map((skill) => {
        const updated = changed.find((item) => item.skill.name === skill.name);
        return updated ? { ...skill, commit: updated.check.nextCommit, digest: updated.digest } : skill;
      }) };
      if (JSON.stringify(await readConfig(location)) !== JSON.stringify(original)) throw new CanonfigError("SKILL_CONFIG_EDITED", "Source configuration changed during update; restoring installed skills");
      await journal.transition({ _tag: "Transaction", phase: "PublishingConfig" });
      await writeConfig(location, next, operations.writeAtomic);
      configCommitted = true;
      await journal.transition({ _tag: "Transaction", phase: "ConfigCommitted" });
      await journal.transition({ _tag: "Transaction", phase: "Finished" });
    } catch (error) {
      // Never roll back installed bytes once the source configuration committed.
      const phase = journal.current()._tag;
      if (configCommitted || phase === "ConfigCommitted" || phase === "Finished") {
        throw new CanonfigError("SKILL_RECOVERY_REQUIRED", `Skill configuration committed but recovery bookkeeping failed. Preserve installed skills and inspect ${location.config}.pending`);
      }
      await rollbackSkillSwaps(location, journal, operations, diskState);
      throw error;
    } finally {
      await cleanupFinishedSwaps(location, journalPath, journal.current(), operations);
    }
    return prepared.map((item) => item.check);
  });
}
