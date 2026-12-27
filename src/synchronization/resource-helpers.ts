import { Effect } from "effect";
import { win32, posix } from "node:path";

import { classifyAuthoredResourceId, type RunId } from "../domain/brand.ts";
import type { PublishedResource, VerificationInput } from "../domain/profile.ts";
import { checkTextWriteTransition, type AppliedResourceRecord, type PlannedAction } from "../domain/synchronization.ts";
import type { StateRepositoryError } from "../state/state-repository.errors.ts";
import { composeTextFile, parseTextComposition, sourceTextIssue } from "../domain/text-composition.ts";
import type { MachineStateError } from "../machine/machine-state.errors.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import type { MachinePath } from "../machine/machine-state.types.ts";
import { sha256BytesHex, sha256Hex } from "../profile/profile-codec.ts";
import type { SyncSchedule } from "../schedule/schedule-manager.types.ts";
import {
  configFailureDetail,
  type ConfigOwnership,
  editConfigText,
  editNativeConfigText,
  getNativeConfigPath,
  parseNativeConfigDocument,
} from "./config-codec.ts";
import type { ArtifactHttpRequest } from "./binary-artifact.ts";
import {
  InvalidArtifactError,
  InvalidExecutionPlanError,
  MissingArtifactError,
  type SynchronizationExecutionInputError,
} from "./synchronization.errors.ts";
import type {
  DesiredResource,
  SynchronizationArtifact,
  SynchronizationExecutionLimits,
} from "./synchronization.types.ts";

export interface ResourceExecutionContext {
  readonly run: RunId;
  readonly action: PlannedAction;
  readonly resource: PublishedResource;
  readonly desired: DesiredResource;
  readonly verification: VerificationInput;
  readonly artifacts: ReadonlyMap<string, SynchronizationArtifact>;
  readonly limits: SynchronizationExecutionLimits;
  readonly applied?: AppliedResourceRecord | undefined;
  readonly onPartialApplied?: ((record: AppliedResourceRecord) => Effect.Effect<void, StateRepositoryError>) | undefined;
  readonly previouslyHeldSecrets?: boolean | undefined;
  /** Top-level entries of a shared directory this run leaves alone. */
  readonly heldNames?: ReadonlySet<string> | undefined;
  readonly previousSchedule?: SyncSchedule | undefined;
  /**
   * The default is the bounded HTTPS artifact transport. This optional seam
   * lets integration tests use a local HTTPS fixture without altering a
   * reviewed source or the production transport policy.
   */
  readonly binaryArtifactRequest?: ArtifactHttpRequest | undefined;
}

export interface PreparedResourceAction {
  readonly execute: Effect.Effect<void, SynchronizationExecutionInputError | MachineStateError | StateRepositoryError, MachineState>;
}

export const encoder = new TextEncoder();
export const decoder = new TextDecoder();

export const artifact = (
  artifacts: ReadonlyMap<string, SynchronizationArtifact>,
  digest: string,
): Effect.Effect<Uint8Array, MissingArtifactError | InvalidArtifactError> => {
  const value = artifacts.get(digest);
  if (value === undefined) return Effect.fail(new MissingArtifactError({ digest }));
  const observed = sha256BytesHex(value.content);
  if (observed !== digest) {
    return Effect.fail(new InvalidArtifactError({
      digest,
      message: `artifact content digest was ${observed}`,
    }));
  }
  return Effect.succeed(value.content);
};

export const readIfPresent = (
  path: MachinePath,
  maximumBytes: number,
): Effect.Effect<Uint8Array | undefined, MachineStateError, MachineState> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    return yield* machine.readFile({ path, maximumBytes }).pipe(
      Effect.catchTag("MachineFilesystemError", (error) =>
        error.message.includes("ENOENT")
          ? Effect.succeed(undefined)
          : Effect.fail(error)
      ),
    );
  });

export const normalizeRelative = (
  target: MachinePath,
  relativePath: string,
): Effect.Effect<MachinePath, SynchronizationExecutionInputError | MachineStateError, MachineState> =>
  Effect.gen(function*() {
    if (
      relativePath.length === 0
      || relativePath.startsWith("/")
      || relativePath.startsWith("\\")
      || /^[A-Za-z]:/u.test(relativePath)
      || relativePath.split(/[\\/]/u).includes("..")
    ) {
      return yield* new InvalidExecutionPlanError({
        message: `mirror path must remain relative to its target: ${relativePath}`,
      });
    }
    const machine = yield* MachineState;
    return yield* machine.normalizePath({ path: relativePath, base: target });
  });

export const machinePathKey = (path: MachinePath): string =>
  `${path.platform}:${path.platform === "windows"
    ? path.absolute.toLowerCase()
    : path.absolute}`;

export const deepestPathFirst = <Value>(
  entries: ReadonlyArray<Value>,
  pathOf: (entry: Value) => string,
): ReadonlyArray<Value> =>
  entries
    .map((value) => {
      const path = pathOf(value);
      return { value, path, depth: path.split(/[\\/]/u).length };
    })
    .sort((left, right) =>
      right.depth - left.depth
      || right.path.length - left.path.length
      || left.path.localeCompare(right.path)
    )
    .map(({ value }) => value);

export const targetPath = (
  target: string,
): Effect.Effect<MachinePath, MachineStateError, MachineState> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    return yield* machine.normalizePath({ path: target });
  });

/** Refuse links and special objects before any text file read. */
export const inspectTextTarget = (path: MachinePath) =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const kind = yield* machine.inspectPath(path).pipe(
      Effect.catchTag("MachineFilesystemError", (error) =>
        error.message.includes("ENOENT") ? Effect.succeed(undefined) : Effect.fail(error)
      ),
    );
    if (kind !== undefined && kind.kind !== "regular") {
      return yield* new InvalidExecutionPlanError({
        message: `append-local target is not a regular file: ${path.absolute}`,
      });
    }
  });

/** Compute the composed bytes for an append-local file directly from its current on-disk content. */
export const appendLocalOutput = (
  context: ResourceExecutionContext,
  path: MachinePath,
  currentBytes: Uint8Array | undefined,
  existingMode: number | undefined,
): Effect.Effect<{ readonly content: Uint8Array | undefined; readonly mode: number }, SynchronizationExecutionInputError | MachineStateError, MachineState> =>
  Effect.gen(function*() {
    const desired = context.desired;
    const leaving = context.action.detail.kind === "write-file" && context.action.detail.textTransition.kind === "leave-section";
    if (desired.kind !== "file" || desired.symlinkTo !== undefined || (!leaving && (desired.executable
      || ((desired.mode ?? 0) & 0o111) !== 0))) {
      return yield* new InvalidExecutionPlanError({ message: "append-local requires a non-executable regular text file" });
    }
    const current = currentBytes === undefined ? undefined : yield* Effect.try({
      try: () => parseTextComposition(currentBytes),
      catch: (error) => new InvalidExecutionPlanError({ message: `cannot compose ${path.absolute}: ${String(error)}` }),
    });
    const mode = context.action.detail.kind === "remove-resource" && existingMode !== undefined
      ? existingMode
      : desired.mode ?? 0o600;
    if (context.action.detail.kind === "remove-resource") {
      if (current === undefined) return { content: undefined, mode };
      if (current.kind !== "managed" || sha256Hex(current.source) !== desired.digest) {
        return yield* new InvalidExecutionPlanError({ message: `Source text changed before removal: ${path.absolute}. Replan synchronization.` });
      }
      return { content: current.local.length === 0 ? undefined : encoder.encode(current.local), mode };
    }
    const detail = context.action.detail;
    if (detail.kind !== "write-file") {
      return yield* new InvalidExecutionPlanError({ message: "append-local requires a write-file or removal action" });
    }
    const transition = detail.textTransition;
    const currentDigest = currentBytes === undefined ? "" : sha256BytesHex(currentBytes);
    yield* Effect.try({
      try: () => checkTextWriteTransition(
        transition,
        current === undefined
          ? { kind: "absent" }
          : current.kind === "managed"
          ? { kind: "managed", digest: currentDigest, sourceDigest: sha256Hex(current.source), hasLocal: current.local.length > 0 }
          : { kind: "unmanaged", digest: currentDigest },
        desired.digest,
      ),
      catch: (error) => new InvalidExecutionPlanError({ message: `${String(error)}: ${path.absolute}` }),
    });
    if (transition.kind === "whole-file") {
      return yield* new InvalidExecutionPlanError({ message: "whole-file writes cannot compose a Source section" });
    }
    if (transition.kind === "leave-section") {
      return { content: yield* artifact(context.artifacts, desired.digest), mode };
    }
    const bytes = yield* artifact(context.artifacts, desired.digest);
    const source = yield* Effect.try({
      try: () => {
        const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
        const issue = sourceTextIssue(text);
        if (issue !== undefined) throw new Error(issue);
        return text;
      },
      catch: (error) => new InvalidArtifactError({ digest: desired.digest, message: String(error) }),
    });
    const content = composeTextFile(source, transition.kind === "convert-whole" ? undefined : current);
    if (content.byteLength > context.limits.maximumFileBytes) {
      return yield* new InvalidExecutionPlanError({ message: `composed text exceeds the ${context.limits.maximumFileBytes}-byte file limit: ${path.absolute}` });
    }
    return { content, mode };
  });

export type DesiredConfigResource = Extract<DesiredResource, { readonly kind: "config" }>;

export const configRemovalContent = (
  config: DesiredConfigResource,
  target: string,
  keys: ReadonlyArray<string>,
  currentBytes: Uint8Array,
  previouslyHeldSecrets?: boolean,
  ownership?: ConfigOwnership,
): Effect.Effect<Uint8Array, SynchronizationExecutionInputError> =>
  Effect.try({
    try: () => encoder.encode(editConfigText(config.format, decoder.decode(currentBytes), { removes: keys, sets: [] }, ownership)),
    catch: (error) =>
      new InvalidExecutionPlanError({
        message: `cannot remove keys from config ${target}: ${
          configFailureDetail(
            config.holdsSecrets === true || previouslyHeldSecrets === true,
            error instanceof Error ? error.message : String(error),
          )
        }. The file was left unchanged.`,
      }),
  });

export const configMergeContent = (
  context: ResourceExecutionContext,
  config: DesiredConfigResource,
  target: string,
  keys: ReadonlyArray<string>,
  removes: ReadonlyArray<string>,
  currentBytes: Uint8Array | undefined,
): Effect.Effect<Uint8Array, SynchronizationExecutionInputError> =>
  Effect.gen(function*() {
    const desiredBytes = yield* artifact(context.artifacts, config.digest);
    const desired = yield* Effect.try({
      try: () =>
        parseNativeConfigDocument(
          config.format,
          decoder.decode(desiredBytes),
        ),
      catch: (error) =>
        new InvalidArtifactError({
          digest: config.digest,
          message: String(error),
        }),
    });
    const text = yield* Effect.try({
      try: () =>
        editNativeConfigText(
          config.format,
          currentBytes === undefined ? undefined : decoder.decode(currentBytes),
          {
            removes,
            sets: keys.flatMap((key) => {
              const value = getNativeConfigPath(desired, key);
              return value === undefined ? [] : [{ path: key, value }];
            }),
          },
          { resource: context.resource.id, applied: context.applied },
        ),
      catch: (error) =>
        new InvalidExecutionPlanError({
          message: `cannot merge config ${target}: ${
            configFailureDetail(
              config.holdsSecrets === true || context.previouslyHeldSecrets === true,
              error instanceof Error ? error : String(error),
            )
          }. The file was left unchanged.`,
        }),
    });
    return encoder.encode(text);
  });

/**
 * Authored targets must lie under the user home directory along real
 * directories only so a linked ancestor cannot redirect writes outside home.
 */
export const assertAuthoredTargetPath = (
  target: string,
): Effect.Effect<void, InvalidExecutionPlanError | MachineStateError, MachineState> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const home = (yield* machine.userDirectories()).home;
    const path = yield* machine.normalizePath({ path: target });
    yield* machine.validatePathWithinRoot({ root: home, path });
    const paths = path.platform === "windows" ? win32 : posix;
    let current = home.absolute;
    for (const segment of paths.relative(home.absolute, path.absolute).split(paths.sep).slice(0, -1)) {
      current = paths.join(current, segment);
      const kind = yield* machine.inspectPath(yield* machine.normalizePath({ path: current })).pipe(
        Effect.map((object) => object.kind),
        Effect.catchTag("MachineFilesystemError", (error) =>
          /\b(?:ENOENT|ENOTDIR)\b/u.test(error.message) ? Effect.succeed(undefined) : Effect.fail(error)
        ),
      );
      if (kind === undefined) return;
      if (kind !== "directory") {
        return yield* new InvalidExecutionPlanError({
          message: `${target} lies under ${current}, which is a ${kind}, not a directory; Canonfig writes authored resources only along real directories inside the home directory. Replace the link with a directory, or choose another target`,
        });
      }
    }
  });

export const authoredTargetGuard = (context: ResourceExecutionContext) => {
  switch (classifyAuthoredResourceId(context.resource.id)) {
    case "other":
      return undefined;
    case "invalid":
      return Effect.fail(new InvalidExecutionPlanError({
        message: "authored projection resource ID is missing its surface",
      }));
    case "authored":
      return assertAuthoredTargetPath(context.resource.target);
  }
};
