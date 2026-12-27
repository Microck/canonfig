import { Effect, Schema } from "effect";

import { ContentDigest, CredentialReference, parseSurfaceResourceId, resourcesOwner, type ResourceId } from "../domain/brand.ts";
import type { ProfileRevision, VerificationInput } from "../domain/profile.ts";
import { claudeAccountSkills, isRuntimeArtifact } from "../domain/runtime-artifacts.ts";
import type { AppliedResourceRecord, ObservedResourceState } from "../domain/synchronization.ts";
import { parseTextComposition, TextCompositionError } from "../domain/text-composition.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import type { MachineFilesystemError } from "../machine/machine-state.errors.ts";
import type { MachineDirectoryEntry } from "../machine/machine-state.types.ts";
import { sha256BytesHex, sha256Hex } from "../profile/profile-codec.ts";
import {
  configFailureDetail,
  getNativeConfigPath,
  managedNativeConfig,
  nativeConfigKeysDigest,
  parseNativeConfigDocument,
  renderConfigDocument,
  serializeNativeConfigDocument,
  setNativeConfigPath,
} from "./config-codec.ts";
import {
  isNativeObject,
  nativeValuesEqual,
  type NativeConfigObject,
  type NativeConfigValue,
} from "./config-value.ts";
import { defaultSynchronizationExecutionLimits } from "./executor.ts";
import { toolInstallMethods } from "./tool-installer.ts";
import { installedToolVersion } from "./installed-tool-version.ts";
import { directoryDigest, relativePathAncestors, selectToolRecipe } from "./resource-plans.ts";
import type { DesiredResource } from "./synchronization.types.ts";
import { binaryDestination, binaryFormatProblem, binaryRecipeProblem, verifyIntegrity } from "./binary-artifact.ts";
import { recipeSourceDetails } from "../domain/recipe-versions.ts";

/**
 * Observing a resource on this machine, and the desired state of a resource
 * that is being removed. Follower sync and projection runs observe through
 * here, so both see the same no-follow, kind-aware state.
 */

/**
 * A version query only reads installer state, so it gets a short bound; a
 * query that does not finish leaves the version unknown and `ensure` keeps
 * the present tool.
 */
const installedVersionTimeoutMilliseconds = 60_000;

const decoder = new TextDecoder();
const encoder = new TextEncoder();

const sortNativeValue = (value: NativeConfigValue): NativeConfigValue =>
  Array.isArray(value)
    ? value.map(sortNativeValue)
    : isNativeObject(value)
    ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortNativeValue(value[key]!)]))
    : value;

const fullNativeConfigDigest = (
  format: Extract<DesiredResource, { readonly kind: "config" }>["format"],
  document: NativeConfigObject,
): string => {
  const sorted = Object.fromEntries(
    Object.keys(document).sort().map((key) => [key, sortNativeValue(document[key]!)]),
  );
  return sha256BytesHex(encoder.encode(serializeNativeConfigDocument(format, sorted)));
};

const hasUnmanagedConfigKeys = (
  document: NativeConfigObject,
  keys: ReadonlyArray<string>,
): boolean => {
  const projected: NativeConfigObject = {};
  for (const key of keys) {
    const value = getNativeConfigPath(document, key);
    if (value !== undefined) setNativeConfigPath(projected, key, value);
  }
  return !nativeValuesEqual(document, projected);
};

const isNotFoundFilesystemError = (
  error: MachineFilesystemError,
): boolean => /\b(?:ENOENT|ENOTDIR)\b/u.test(error.message);

const observeFile = (
  target: string,
  desired: Extract<DesiredResource, { readonly kind: "file" }>,
  /** Read the marked composition: the policy is append-local now or was when last applied. */
  composed: boolean,
  _resourceId: ResourceId | undefined,
): Effect.Effect<ObservedResourceState, never, MachineState> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const path = yield* machine.normalizePath({ path: target });
    const observedKind = yield* machine.inspectPath(path);
    if (observedKind.kind === "symlink") {
      return yield* machine.readSymlink(path).pipe(
        Effect.map((symlinkTo): ObservedResourceState => ({
          state: "present",
          digest: desired.symlinkTo === symlinkTo
            ? desired.digest
            : sha256Hex(symlinkTo),
          executable: false,
          objectKind: "symlink",
          symlinkTo,
        })),
      );
    }
    if (observedKind.kind !== "regular") {
      return {
        state: "present",
        digest: sha256Hex(`canonfig:observed-object:${observedKind.kind}`),
        executable: false,
        objectKind: observedKind.kind,
      } as const;
    }
    if (desired.symlinkTo !== undefined) {
      return {
        state: "present",
        digest: sha256Hex("canonfig:observed-object:regular"),
        executable: false,
        objectKind: "regular",
      } as const;
    }
    if (composed) {
      const bytes = yield* machine.readFile({ path, maximumBytes: defaultSynchronizationExecutionLimits.maximumFileBytes });
      const composition = yield* Effect.try({
        try: () => parseTextComposition(bytes),
        catch: (cause) => cause instanceof TextCompositionError ? cause.message : "Cannot parse append-local text",
      });
      const permissions = yield* machine.permissions(path);
      const observation = {
        state: "present",
        digest: sha256BytesHex(bytes),
        executable: permissions.executableByOwner,
        mode: permissions.mode,
        objectKind: "regular",
      } as const;
      return composition.kind === "managed"
        ? { ...observation, textComposition: { kind: "managed" as const, sourceDigest: sha256Hex(composition.source), hasLocal: composition.local.length > 0 } }
        : { ...observation, textComposition: { kind: "unmanaged" as const } };
    }
    return yield* machine.digestFile({ path}).pipe(
      Effect.flatMap((digest) =>
        machine.permissions(path).pipe(
          Effect.map((permissions): ObservedResourceState => ({
            state: "present",
            digest: digest.value,
            executable: permissions.executableByOwner,
            mode: permissions.mode,
            objectKind: "regular",
          })),
        )
      ),
      Effect.catchTag("MachineFilesystemError", (error) =>
        Effect.succeed(error.message.includes("ENOENT")
          ? { state: "absent" } as const
          : { state: "unverifiable", reason: error.message } as const)
      ),
      Effect.catch((error) =>
        Effect.succeed({ state: "unverifiable", reason: String(error) } as const)
      ),
    );
  }).pipe(
    Effect.catchTag("MachineFilesystemError", (error) =>
      Effect.succeed(error.message.includes("ENOENT")
        ? { state: "absent" } as const
        : { state: "unverifiable", reason: error.message } as const)
    ),
    Effect.catch((error) =>
      Effect.succeed({ state: "unverifiable", reason: String(error) } as const)
    ),
  );

const observeConfig = (
  decoded: {
    readonly resource: Pick<ProfileRevision["resources"][number], "target" | "policy"> & { readonly id?: ResourceId };
  },
  desired: Extract<DesiredResource, { readonly kind: "config" }>,
  applied: AppliedResourceRecord | undefined,
): Effect.Effect<ObservedResourceState, never, MachineState> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const path = yield* machine.normalizePath({ path: decoded.resource.target });
    const observedKind = yield* machine.inspectPath(path);
    if (observedKind.kind !== "regular") {
      return {
        state: "present",
        digest: sha256Hex(`canonfig:observed-object:${observedKind.kind}`),
        executable: false,
        objectKind: observedKind.kind,
      } as const;
    }
    const bytes = yield* machine.readFile({
      path,
      maximumBytes: 8 * 1024 * 1024,
    });
    // A file holding resolved secrets must stay owner-only, so its mode is
    // part of what matches; other config files are not mode-checked.
    const mode = desired.holdsSecrets === true ? (yield* machine.permissions(path)).mode : undefined;
    // An unparseable follower file blocks only the resources that merge into
    // it. Parsing used to throw inside this generator, which escaped as a
    // defect and aborted the whole synchronization with a raw stack trace.
    return yield* Effect.try({
      try: (): ObservedResourceState => {
        const current = managedNativeConfig(decoded.resource.id, parseNativeConfigDocument(desired.format, decoder.decode(bytes)), applied);
        // The owned values go through the exact rendering the desired digest
        // used, key ordering included, so an unchanged file observes equal.
        // Under `replace`, Canonfig owns the entire config document, so extra
        // unmanaged keys on disk must invalidate the observed digest instead
        // of being hidden behind key projection.
        const appliedKeysDigest = applied?.ownership !== "ConfigKeys" || applied.configFormat !== desired.format
          ? undefined
          : nativeConfigKeysDigest(desired.format, current, applied.ownedKeys);
        const digest = decoded.resource.policy === "replace" && hasUnmanagedConfigKeys(current, desired.keys)
          ? fullNativeConfigDigest(desired.format, current)
          : nativeConfigKeysDigest(desired.format, current, desired.keys)
            ?? sha256BytesHex(renderConfigDocument({ format: desired.format, keys: [] }));
        return {
          state: "present",
          digest,
          executable: false,
          objectKind: "regular",
          appliedKeysDigest,
          mode,
        };
      },
      catch: (error) => error,
    }).pipe(
      Effect.catch((error) =>
        Effect.succeed({
          state: "unverifiable",
          reason: `${decoded.resource.target} is not valid ${desired.format.toUpperCase()}: ${
            configFailureDetail(
              desired.holdsSecrets === true || (applied?.ownership === "ConfigKeys" && applied.holdsSecrets === true),
              error instanceof Error ? error.message : String(error),
            )
          }`,
        } as const)
      ),
    );
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed(
        String(error).includes("ENOENT")
          ? { state: "absent" } as const
          : { state: "unverifiable", reason: String(error) } as const,
      )
    ),
  );

const runtimeArtifactsIn = (listed: ReadonlyArray<MachineDirectoryEntry>, managedPaths: ReadonlySet<string>) => {
  const artifacts = new Set<string>();
  const visiblePaths: Array<string> = [];
  for (const { path, kind } of listed) {
    if (!managedPaths.has(path) && isRuntimeArtifact(path.slice(path.lastIndexOf("/") + 1), kind)) artifacts.add(path);
    else visiblePaths.push(path);
  }
  // A cache directory with local work or a link must stay visible for drift.
  if (artifacts.size > 0) {
    for (const ancestor of relativePathAncestors(visiblePaths)) artifacts.delete(ancestor);
  }
  return artifacts;
};

const hasAncestorIn = (path: string, paths: ReadonlySet<string>) =>
  paths.size > 0 && [...relativePathAncestors([path])].some((ancestor) => paths.has(ancestor));

// Candidates are parent-first. Finish each parent before starting any child
// so a missing directory or a symlink still blocks its entire subtree.
function* observationBatches(candidates: Iterable<string>) {
  let batch = new Set<string>();
  for (const path of candidates) {
    if (batch.size === defaultSynchronizationExecutionLimits.verificationConcurrency || hasAncestorIn(path, batch)) {
      yield batch;
      batch = new Set();
    }
    batch.add(path);
  }
  if (batch.size > 0) yield batch;
}

const observePaths = <A, E>(paths: Iterable<string>, observe: (path: string) => Effect.Effect<A, E>) =>
  Effect.gen(function*() {
    const entries: Array<A> = [];
    for (const batch of observationBatches(paths)) {
      // Report the first error in path order, even when a later read fails sooner.
      const observed = yield* Effect.validate(batch, observe, {
        concurrency: defaultSynchronizationExecutionLimits.verificationConcurrency,
      }).pipe(Effect.mapError(([first]) => first));
      entries.push(...observed);
    }
    return entries;
  });

export const observeFollowerResource = (
  decoded: {
    // Observation lists the whole tree under replace and replace-if-unmodified,
    // the claimed top-level entries under append-local, or just managed paths.
    readonly resource: Pick<
      ProfileRevision["resources"][number],
      "kind" | "target" | "policy"
    > & { readonly id?: ResourceId };
  },
  desired: DesiredResource,
  verification: VerificationInput,
  applied?: AppliedResourceRecord,
): Effect.Effect<ObservedResourceState, never, MachineState> => {
  switch (desired.kind) {
    case "file":
      return observeFile(
        decoded.resource.target,
        desired,
        decoded.resource.policy === "append-local" || applied?.policy === "append-local",
        decoded.resource.id,
      );
    case "config":
      return observeConfig(decoded, desired, applied);
    case "directory":
    case "skill":
      return Effect.gen(function*() {
        const machine = yield* MachineState;
        const root = yield* machine.normalizePath({ path: decoded.resource.target });
        const rootKind = yield* machine.inspectPath(root).pipe(
          Effect.catchTag("MachineFilesystemError", (error) =>
            isNotFoundFilesystemError(error)
              ? Effect.succeed(undefined)
              : Effect.fail(error)
          ),
        );
        if (rootKind === undefined) return { state: "absent" } as const;
        if (rootKind.kind !== "directory") {
          return {
            state: "present",
            digest: sha256Hex(`canonfig:observed-object:${rootKind.kind}`),
            executable: false,
            objectKind: rootKind.kind,
          } as const;
        }
        const rootPermissions = yield* machine.permissions(root);
        // Under `replace` the managed subtree is the desired subtree exactly,
        // so every entry has to be observed, including ones Canonfig never
        // wrote. Observation otherwise inspects only owned and desired paths,
        // which made a locally added file invisible and therefore
        // unremovable: `replace` behaved like `mirror-owned` for anything
        // foreign, and the two policies were the same thing.
        // A projected directory keeps the same full view after takeover, so
        // an entry added to it is reported as drift instead of going unseen.
        const listsEverything = decoded.resource.policy === "replace" || decoded.resource.policy === "replace-if-unmodified";
        // Under `append-local` Canonfig owns only the top-level entries it
        // writes or wrote (a skill directory, a file), so each of those is
        // listed in full: a file the machine adds inside one is drift. The
        // machine's own top-level entries are never read; the planner's
        // append-local view drops them in any case.
        const desiredPaths = [...desired.files, ...desired.directories].map((entry) => entry.path);
        const ownedPaths = applied?.ownership === "DirectoryEntries" ? applied.ownedFiles.map((entry) => entry.path) : [];
        const managedPaths = [...desiredPaths, ...ownedPaths];
        const claimed = decoded.resource.policy === "append-local"
          ? [...new Set(managedPaths.map((path) => path.split("/", 1)[0]!))].sort()
          : [];
        const listed = listsEverything
          ? yield* machine.listDirectory(root)
          : yield* observePaths(claimed, (name) =>
            Effect.gen(function*() {
              const entry = yield* machine.normalizePath({ path: name, base: root });
              const kind = yield* machine.inspectPath(entry).pipe(
                Effect.catchTag("MachineFilesystemError", (error) =>
                  isNotFoundFilesystemError(error) ? Effect.succeed(undefined) : Effect.fail(error)
                ),
              );
              if (kind?.kind !== "directory") return [];
              return (yield* machine.listDirectory(entry)).map((child) => ({ ...child, path: `${name}/${child.path}` }));
            })).pipe(Effect.map((lists) => lists.flat()));
        const surface = decoded.resource.id === undefined ? undefined : parseSurfaceResourceId(decoded.resource.id);
        const ancestors = [...relativePathAncestors(managedPaths)]
          .sort((left, right) => left.split("/").length - right.split("/").length);
        const ignoresRuntimeArtifacts = desired.kind === "skill" || surface?.harness === resourcesOwner
          || surface?.surface === "skills" || surface?.surface.startsWith("skill.") || surface?.surface === "agents";
        const runtimeArtifacts = ignoresRuntimeArtifacts
          ? runtimeArtifactsIn(listed, new Set([...managedPaths, ...ancestors]))
          : undefined;
        // Claude Code's account skills sit in the same directory. Unseen, they are neither drift nor removed.
        const isAccountSkill = (path: string) => surface?.harness === "claude-code" && surface.surface === "skills"
          && path.split("/", 1)[0] === claudeAccountSkills && !managedPaths.some((managed) => managed.split("/", 1)[0] === claudeAccountSkills);
        const listedPaths = listed.map((entry) => entry.path).filter((path) => !runtimeArtifacts?.has(path) && !isAccountSkill(path));
        const candidates = new Set([
          ...ancestors,
          ...listedPaths,
          ...ownedPaths,
          ...desiredPaths,
        ]);
        const blockedAncestors = new Set<string>();
        const files = yield* observePaths(candidates, (relativePath) =>
          Effect.gen(function*() {
            if (hasAncestorIn(relativePath, blockedAncestors)) {
              return { path: relativePath, state: "absent" } as const;
            }
            const path = yield* machine.normalizePath({ path: relativePath, base: root });
            const kind = yield* machine.inspectPath(path).pipe(
              Effect.catchTag("MachineFilesystemError", (error) =>
                isNotFoundFilesystemError(error)
                  ? Effect.succeed(undefined)
                  : Effect.fail(error)
              ),
            );
            if (kind === undefined) {
              blockedAncestors.add(relativePath);
              return { path: relativePath, state: "absent" } as const;
            }
            if (kind.kind !== "directory") blockedAncestors.add(relativePath);
            if (kind.kind === "directory") {
              const permissions = yield* machine.permissions(path);
              return {
                path: relativePath,
                digest: directoryDigest,
                executable: permissions.executableByOwner,
                mode: permissions.mode,
                objectKind: "directory" as const,
              };
            }
            if (kind.kind === "symlink") {
              const symlinkTo = yield* machine.readSymlink(path);
              return {
                path: relativePath,
                digest: sha256Hex(symlinkTo),
                executable: false,
                objectKind: "symlink" as const,
                symlinkTo,
              };
            }
            if (kind.kind !== "regular") {
              return {
                path: relativePath,
                digest: sha256Hex(`canonfig:observed-object:${kind.kind}`),
                executable: false,
                objectKind: kind.kind,
              } as const;
            }
            return yield* machine.digestFile({ path }).pipe(
              Effect.flatMap((digest) =>
                machine.permissions(path).pipe(
                  Effect.map((permissions) => ({
                    path: relativePath,
                    digest: digest.value,
                    executable: permissions.executableByOwner,
                    mode: permissions.mode,
                    objectKind: "regular" as const,
                  })),
                )
              ),
              Effect.catchTag("MachineFilesystemError", (error) =>
                isNotFoundFilesystemError(error)
                  ? Effect.succeed({ path: relativePath, state: "absent" } as const)
                  : Effect.fail(error)
              ),
            );
          })
        );
        return {
          state: "directory",
          objectKind: "directory",
          mode: rootPermissions.mode,
          files,
          runtimeArtifacts: runtimeArtifacts === undefined ? undefined : [...runtimeArtifacts],
        } as const;
      }).pipe(
        Effect.catch((error) =>
          Effect.succeed({ state: "unverifiable", reason: String(error) } as const)
        ),
      );
    case "tool":
      return Effect.gen(function*() {
        const machine = yield* MachineState;
        const platform = (yield* machine.userDirectories()).home.platform;
        const binary = selectToolRecipe(desired, platform);
        if (binary?.method === "binary") {
          const problem = binaryRecipeProblem(binary);
          if (problem !== undefined) return { state: "absent" } as const;
          const { home, path } = yield* binaryDestination(binary);
          return yield* Effect.gen(function* () {
            yield* machine.validatePathWithinRoot({ root: home, path });
            const object = yield* machine.inspectPath(path);
            if (object.kind !== "regular") return { state: "unverifiable", reason: "Binary destination is not a regular file" } as const;
            const bytes = yield* machine.readFile({ path, maximumBytes: 512 * 1024 * 1024 });
            const permissions = yield* machine.permissions(path);
            const source = recipeSourceDetails(binary.source);
            const integrity = source.archive?.executableIntegrity ?? source.integrity!;
            return { state: "present", objectKind: "regular", digest: sha256BytesHex(bytes), executable: permissions.executableByOwner,
              installedVersion: verifyIntegrity(bytes, integrity)
                && binaryFormatProblem(bytes, platform, binary.architecture!) === undefined
                && (platform === "windows" || permissions.executableByOwner) ? binary.version : undefined } as const;
          }).pipe(Effect.catchTag("MachineFilesystemError", (error) =>
            isNotFoundFilesystemError(error) ? Effect.succeed({ state: "absent" } as const) : Effect.fail(error)));
        }
        const executable = verification.method === "executable-present"
          ? verification.executable
          : decoded.resource.target;
        const present = executable.includes("/") || executable.includes("\\")
          ? yield* machine.normalizePath({ path: executable }).pipe(
            Effect.flatMap((path) => machine.permissions(path)),
            Effect.as(true),
            Effect.catch(() => Effect.succeed(false)),
          )
          : yield* machine.findExecutable({
            name: executable,
            installMethods: yield* toolInstallMethods(desired.recipes),
          }).pipe(
            Effect.as(true),
            Effect.catch(() => Effect.succeed(false)),
          );
        if (!present) return { state: "absent" } as const;
        // The executable says nothing about its version; ask the installer
        // the plan would use, so a changed pin plans a reinstall.
        const recipe = selectToolRecipe(desired, platform);
        const installedVersion = recipe?.version === undefined
          ? undefined
          : yield* installedToolVersion({
            method: recipe.method,
            package: recipe.package,
            timeoutMilliseconds: installedVersionTimeoutMilliseconds,
            maximumOutputBytes: defaultSynchronizationExecutionLimits.maximumProcessOutputBytes,
          });
        return { state: "tool", installedVersion } as const;
      }).pipe(
        Effect.catch((error) =>
          Effect.succeed({ state: "unverifiable", reason: String(error) } as const)
        ),
      );
    case "credential":
      return Effect.gen(function*() {
        const machine = yield* MachineState;
        const reference = Schema.decodeUnknownSync(CredentialReference)(
          verification.method === "credential-present"
            ? verification.reference
            : desired.reference,
        );
        return yield* machine.loadCredential({ reference }).pipe(
          Effect.as({ state: "credential" } as const),
          Effect.catch(() => Effect.succeed({ state: "absent" } as const)),
        );
      });
  }
};

/**
 * The verification a removed resource's own shape requires.
 *
 * Every removed resource used to be given `digest` verification, but the
 * planner requires `symlink` verification for a symlink file and rejects the
 * mismatch, so a follower that had applied a symlink and then stopped
 * receiving it failed every plan and apply with a bare
 * `PlannerVerificationKindMismatchError` before any action was planned. The
 * record was never dropped, so the failure repeated forever and the follower
 * could neither converge nor remove anything.
 */
export const removedResourceVerification = (
  applied: AppliedResourceRecord,
  desired: DesiredResource,
): VerificationInput =>
  desired.kind === "file" && desired.symlinkTo !== undefined
    ? { method: "symlink", target: desired.symlinkTo }
    : { method: "digest", digest: Schema.decodeUnknownSync(ContentDigest)(applied.digest) };

export const removedResourceState = (
  applied: AppliedResourceRecord,
): {
  readonly resource: ProfileRevision["resources"][number];
  readonly desired: DesiredResource;
} | undefined => {
  const resource = {
    id: applied.resource,
    kind: applied.kind,
    policy: applied.policy,
    target: applied.target,
    dependsOn: [],
    blobs: [],
  } satisfies ProfileRevision["resources"][number];
  const digest = applied.digest;
  switch (applied.ownership) {
    case "WholeFile":
    case "SourceSection":
      return {
        resource,
        desired: {
          kind: "file",
          digest,
          executable: applied.executable,
          mode: applied.mode,
        },
      };
    case "Symlink":
      return {
        resource,
        desired: { kind: "file", digest, executable: false, mode: 0, symlinkTo: applied.symlinkTo },
      };
    case "DirectoryEntries":
      const directories = applied.ownedFiles
        .filter((file) => file.objectKind === "directory")
        .map((directory) => ({
          path: directory.path,
          mode: directory.mode,
        }));
      const files = applied.ownedFiles
        .filter((file) => file.objectKind !== "directory")
        .map((file) => ({
          path: file.path,
          digest: file.digest,
          executable: file.executable,
          mode: file.mode,
          symlinkTo: file.symlinkTo,
        }));
      return {
        resource,
        desired: applied.kind === "skill"
          ? {
            kind: "skill",
            digest,
            mode: applied.mode,
            directories,
            files,
          }
          : {
            kind: "directory",
            mode: applied.mode,
            directories,
            files,
          },
      };
    case "ConfigKeys":
      return {
        resource,
        desired: {
          kind: "config",
          digest,
          format: applied.configFormat,
          keys: applied.ownedKeys,
          holdsSecrets: applied.holdsSecrets,
        },
      };
    default: {
      const unexpected: never = applied;
      throw new Error(`Unknown applied resource ownership: ${String(unexpected)}`);
    }
  }
};

