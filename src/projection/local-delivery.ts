import { join } from "node:path";
import { Effect } from "effect";
import { parseSurfaceResourceId } from "../domain/brand.ts";
import { localProjectionFollower, type AppliedResourceRecord } from "../domain/synchronization.ts";
import { StateRepository } from "../state/state-repository.service.ts";
import { detectHarnesses } from "./detect.ts";
import { readAuthoringSnapshot, type AuthoringTarget } from "./authoring.ts";
import { CanonicalFolderError, loadCanonicalFiles, type LoadedFolder } from "./folder.ts";
import { matchesAppliedItem } from "./held-items.ts";
import { modelFor } from "./model.ts";
import { buildProjection, rootContext, sharedSkillsOwner, type BuiltResource, type Projection } from "./plan.ts";

const pending = (item: string, reason: string) => ({ item, state: "pending" as const, reason });

/** A held sibling can change the directory digest. Check only the entries this skill should own. */
const delivered = async (item: string, built: BuiltResource, record: AppliedResourceRecord | undefined) => {
  const { desired } = built.entry;
  if (!record || record.target !== built.resource.target) return false;
  if (desired.kind === "file") {
    return record.digest === desired.digest && matchesAppliedItem(record.target, record);
  }
  if (desired.kind !== "directory" || record.ownership !== "DirectoryEntries") return false;
  const name = item.slice("skills/".length);
  const prefix = parseSurfaceResourceId(record.resource)?.surface === "skills" ? `${name}/` : "";
  const { pendingEntry } = record;
  if (pendingEntry && (pendingEntry.kind === "root-mode" || pendingEntry.path === name || pendingEntry.path.startsWith(prefix))) return false;
  const files = new Map(desired.files.filter(file => file.path.startsWith(prefix)).map(file => [file.path, file]));
  const owned = record.ownedFiles.filter(file => file.objectKind === "regular" && file.path.startsWith(prefix));
  return files.size > 0 && files.size === owned.length && owned.every(file => {
    const expected = files.get(file.path);
    return expected?.digest === file.digest && expected.executable === file.executable;
  }) && matchesAppliedItem(prefix ? join(record.target, name) : record.target, record);
};

/** Delivery means the current rendered bytes were applied and are still there, even after a partial sync. */
export const localDelivery = async (
  loaded: LoadedFolder,
  projection: Projection,
  applied: ReadonlyArray<AppliedResourceRecord>,
  blocked?: string,
) => {
  const records = new Map(applied.map(record => [record.resource, record]));
  // Rule links can produce an instructions file, and translated commands can
  // produce a skills directory. Only installed writers of the authored category count.
  const instructionsOwners = new Set<string>();
  const skillOwners = new Set<string>();
  for (const { harness, layout } of projection.harnesses) {
    const scoped = modelFor(loaded.model, harness);
    if (scoped.instructions !== undefined) instructionsOwners.add(harness);
    if (scoped.skills.length) skillOwners.add(layout.sharedSkills ? sharedSkillsOwner : harness);
  }
  const outputs = projection.built.flatMap(output => {
    const owner = parseSurfaceResourceId(output.resource.id);
    if (!owner) return [];
    const { surface, harness } = owner;
    const selected = surface === "instructions" ? instructionsOwners : skillOwners;
    return selected.has(harness) ? [{ surface, output }] : [];
  });
  const delivery = [];
  for (const item of loaded.localItems) {
    const instructions = item === "AGENTS.md";
    const name = item.slice("skills/".length);
    if (!instructions && loaded.local.excludeSkills.includes(name)) {
      delivery.push(pending(item, "This skill is excluded on this machine."));
      continue;
    }
    const targets = outputs.filter(({ surface }) => instructions ? surface === "instructions"
      : surface === "skills" || surface === `skill.${name}`);
    const missing = [];
    for (const { output } of targets) {
      if (!await delivered(item, output, records.get(output.resource.id)).catch(() => false)) missing.push(output.resource.target);
    }
    delivery.push(targets.length === 0 ? pending(item, "No installed harness is selected for this item.")
      : missing.length > 0 ? pending(item, blocked ?? `Waiting for sync at ${missing.join(", ")}.`)
      : { item, state: "delivered" as const });
  }
  return delivery;
};

/** Inspect the last saved mirror without fetching, admitting edits or applying it. */
const inspectLocalDelivery = Effect.fn("LocalDelivery.inspect")(function*(loaded: LoadedFolder, blocked?: string) {
  if (!loaded.localItems.length) return [];
  const repository = yield* StateRepository;
  const configuration = yield* repository.getFollowerSynchronizationConfiguration();
  const records = yield* repository.loadAppliedResources(configuration?.follower.id ?? localProjectionFollower);
  const context = yield* rootContext(name => process.env[name]);
  const detected = yield* detectHarnesses(context, loaded.model.folder);
  const held = detected.filter(entry => !entry.installed).map(entry => entry.harness);
  // Unrelated authored resources can require fetching secrets. Only render the harness outputs.
  const projection = yield* buildProjection({ ...loaded, model: { ...loaded.model, resources: [] } }, context,
    yield* repository.loadHarnessTakeovers(), records, held, configuration ? "local" : "canonical").pipe(Effect.result);
  if (projection._tag === "Failure") return loaded.localItems.map(item => pending(item, blocked ?? projection.failure.message));
  return yield* Effect.promise(() => localDelivery(loaded, projection.success, records, blocked));
});

/** The editor and CLI report on the same saved files, including before a Follower has its first mirror. */
export const readLocalReview = Effect.fn("LocalDelivery.review")(function*(target: AuthoringTarget, blocked?: string) {
  const snapshot = yield* readAuthoringSnapshot(target);
  const items = snapshot.items.filter(({ path }) => path === "AGENTS.md" || path.startsWith("skills/"));
  if (!items.length && !snapshot.items.some(({ path }) => path.startsWith("changes/"))) {
    return { ...snapshot, loaded: undefined, delivery: [] };
  }
  if (!snapshot.files.has("canonfig.jsonc")) {
    const delivery = items.map(({ path }) => pending(path, blocked ?? "Waiting for the first authorized sync."));
    return { ...snapshot, loaded: undefined, delivery };
  }
  const loaded = yield* Effect.tryPromise({
    try: () => loadCanonicalFiles(target.folder, snapshot.files),
    catch: cause => cause instanceof CanonicalFolderError ? cause : new CanonicalFolderError({ path: target.folder, message: String(cause) }),
  }).pipe(Effect.result);
  // The snapshot is still editable when its contents fail semantic validation.
  // Keep the failure for callers that require the complete list of local changes.
  const delivery = loaded._tag === "Failure"
    ? items.map(({ path }) => pending(path, blocked ?? `${loaded.failure.path}: ${loaded.failure.message}`))
    : yield* inspectLocalDelivery(loaded.success, blocked);
  return { ...snapshot, loaded, delivery };
});
