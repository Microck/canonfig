import { dirname, resolve } from "node:path";
import { Effect, Schema } from "effect";
import { ProfileRevisionId } from "../domain/brand.ts";
import { TransportPublishedResourceSchema } from "../enrollment/enrollment.types.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import { directoryVerificationDigest, sha256Hex } from "../profile/profile-codec.ts";
import { machineIdentity } from "../state/machine-role.ts";
import { StateRepository } from "../state/state-repository.service.ts";
import { archivePathProblem, containsArchiveCredential, credentialFileName } from "./archive.ts";
import {
  AuthoringConflict, AuthoringInvalid, isIgnoredArtifact, previewAuthoringItems,
  readAuthoringSnapshot, readSkillCopies, writeAuthoringItems, type AuthoringFile, type AuthoringTarget,
} from "./authoring.ts";
import { keptLocalSkillName, loadsFor } from "./folder.ts";

// A transfer is intentionally readable and unsigned. The Source reviews its
// own input and approves the bytes it received, never a sender's digest.
const attributes = { path: Schema.NonEmptyString, executable: Schema.Boolean };
const SkillTransfer = Schema.Struct({
  format: Schema.Literal("canonfig.skill/v1"),
  name: Schema.String.check(Schema.isPattern(keptLocalSkillName)),
  files: Schema.NonEmptyArray(Schema.Union([
    Schema.Struct({ ...attributes, text: Schema.String }),
    Schema.Struct({ ...attributes, base64: Schema.String }),
  ])),
});
const maximumTransferBytes = 16 * 1024 * 1024;
const invalid = (message: string) => new AuthoringInvalid({ path: "Skill transfer", message });
const checkFile = (path: string, text: string) => {
  const problem = archivePathProblem(path);
  if (problem) throw invalid(`A file path ${problem}.`);
  const parts = path.split("/");
  if (parts.some((part, index) => part.toLowerCase() === ".git" ||
    isIgnoredArtifact(part, index === parts.length - 1 ? "regular" : "directory"))) {
    throw invalid("Remove repository metadata and generated files before sharing.");
  }
  if (credentialFileName(parts.at(-1)!) || containsArchiveCredential(text)) {
    throw invalid("A file may contain credentials. Remove them before sharing.");
  }
};
const checkSize = (bytes: number) => {
  if (bytes > maximumTransferBytes) throw invalid("The skill transfer exceeds 16 MiB.");
};

const encodeTransfer = (name: string, files: readonly AuthoringFile[]) => {
  checkSize(files.reduce((sum, file) => sum + file.content.byteLength, 0));
  const entries = files.map(({ path, executable, content }) => {
    const bytes = Buffer.from(content);
    const text = bytes.toString("utf8");
    checkFile(path, text);
    const relative = path.slice(`skills/${name}/`.length);
    return Buffer.from(text).equals(bytes)
      ? { path: relative, executable, text }
      : { path: relative, executable, base64: bytes.toString("base64") };
  });
  const transfer = JSON.stringify({ format: "canonfig.skill/v1", name, files: entries }, null, 2);
  checkSize(Buffer.byteLength(transfer));
  return transfer;
};

const decodeTransfer = (transfer: string) => {
  checkSize(Buffer.byteLength(transfer));
  const input = Schema.decodeUnknownSync(Schema.fromJsonString(SkillTransfer))(transfer, { onExcessProperty: "error" });
  const path = `skills/${input.name}`;
  const files = input.files.map((file) => {
    const content = "text" in file ? Buffer.from(file.text) : Buffer.from(file.base64, "base64");
    if ("base64" in file && content.toString("base64") !== file.base64) throw invalid("Invalid base64 file.");
    const fullPath = `${path}/${file.path}`;
    checkFile(fullPath, content.toString("utf8"));
    return { path: fullPath, executable: file.executable, content };
  });
  if (!input.files.some((file) => file.path === "SKILL.md")) throw invalid("A skill needs SKILL.md.");
  return { path, expectedDigest: null, files };
};

const transferFailure = () => invalid("Expected a single Canonfig skill transfer. Check the file format and skill name.");
const AppliedView = Schema.fromJsonString(Schema.Struct({
  sourceRevision: ProfileRevisionId, resources: Schema.Array(TransportPublishedResourceSchema),
}));

/** Check both the mirror on disk and sync's recorded tree. A hand-edited mirror cannot prove publication. */
export const localSkill = Effect.fn("SkillTransfer.local")(function*(statePath: string, name: string, exporting: boolean) {
  if (!keptLocalSkillName.test(name)) return yield* invalid("Invalid local skill name.");
  const target: AuthoringTarget = { folder: dirname(statePath), statePath, scope: "local" };
  const path = `skills/${name}`;
  const { local, mirror, shadowed } = yield* readSkillCopies(target, path);
  const manifest = local.files.find((file) => file.path === `${path}/SKILL.md`);
  if (!manifest || !loadsFor(path)(new Map([["SKILL.md", manifest]]))) {
    return yield* invalid(`No valid local skill at local/${path}. Check the name in SKILL.md.`);
  }
  const { role, follower } = yield* machineIdentity;
  const repository = yield* StateRepository;
  const receipt = role === "follower" ? yield* repository.latestDeploymentReceipt(follower) : undefined;
  const revision = receipt ? yield* repository.findRevision(receipt.revision) : undefined;
  const view = revision ? yield* Effect.try({
    try: () => Schema.decodeUnknownSync(AppliedView)(revision.canonicalBytes),
    catch: () => invalid("Could not read the last applied Source revision."),
  }) : undefined;
  const shared = view?.resources.find((item) => item.id === `skills:${name}`);
  const applied = shared?.verify.method === "digest" ? shared.verify.digest : undefined;
  const mirrored = directoryVerificationDigest(mirror.files.map((file) => ({
    ...file, path: file.path.slice(path.length + 1),
  })));
  const comparison = !applied || !mirror.digest ? "unavailable"
    : applied !== mirrored ? "mirror-drift"
    : mirror.digest !== local.digest ? "different"
    : shadowed ? "shadowed" : "matches";
  const transfer = exporting ? yield* Effect.try({
    try: () => encodeTransfer(name, local.files), catch: (error) => error instanceof AuthoringInvalid ? error : transferFailure(),
  }) : undefined;
  return {
    path, scope: "This machine only. Sharing requires separate Source import and publication.",
    comparison, revision: view?.sourceRevision ?? null, transfer,
  };
});

export const localSkillFile = Effect.fn("SkillTransfer.export")(function*(statePath: string, name: string, output?: string) {
  const { transfer, ...status } = yield* localSkill(statePath, name, output !== undefined);
  if (transfer === undefined || output === undefined) return status;
  const machine = yield* MachineState;
  const path = yield* machine.normalizePath({ path: resolve(output) });
  yield* machine.atomicWrite({ path, content: Buffer.from(transfer), mode: 0o600, noReplace: true });
  return { ...status, output: path.absolute, reviewDigest: sha256Hex(transfer) };
});

export const importSkill = Effect.fn("SkillTransfer.import")(function*(statePath: string, transfer: string, reviewedDigest?: string) {
  if ((yield* machineIdentity).role !== "source") return yield* invalid("Only a Source Machine can import a shared skill.");
  const change = yield* Effect.try({ try: () => decodeTransfer(transfer), catch: (error) => error instanceof AuthoringInvalid ? error : transferFailure() });
  const reviewDigest = sha256Hex(transfer);
  const { path } = change;
  const target: AuthoringTarget = { folder: dirname(statePath), statePath, scope: "canonical" };
  const { items, files } = yield* readAuthoringSnapshot(target);
  const exists = items.some((item) => item.path === path);
  const local = files.has(`local/${path}/SKILL.md`);
  const conflict = exists ? `${path} already exists. Import never replaces a Source skill.` : null;
  if (reviewedDigest !== undefined) {
    if (conflict || reviewedDigest !== reviewDigest) return yield* new AuthoringConflict({
      path, message: conflict ?? "The skill changed. Review the transfer again before importing.",
    });
    // The writer rechecks absence under the run lock and creates files without replacement.
    yield* writeAuthoringItems(target, [change]);
  } else if (!conflict) {
    yield* previewAuthoringItems(target, files, [change]);
  }
  return {
    path, reviewDigest, conflict, applied: reviewedDigest !== undefined,
    files: change.files.map(({ path, executable, content }) => ({ path, executable, bytes: content.length })),
    scope: "Unpublished. After publication all Followers receive this skill unless you restrict it to groups.",
    warning: local ? "A local skill with this name overrides the shared copy on the Source." : null,
  };
});

export const importSkillFile = Effect.fn("SkillTransfer.read")(function*(statePath: string, file: string, reviewedDigest?: string) {
  const machine = yield* MachineState;
  const path = yield* machine.normalizePath({ path: resolve(file) });
  const bytes = yield* machine.readFile({ path, maximumBytes: maximumTransferBytes });
  const transfer = yield* Effect.try({ try: () => new TextDecoder("utf8", { fatal: true }).decode(bytes), catch: transferFailure });
  return yield* importSkill(statePath, transfer, reviewedDigest);
});
