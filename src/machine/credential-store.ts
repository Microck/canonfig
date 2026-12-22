import { createHash } from "node:crypto";
import { constants as filesystemConstants } from "node:fs";
import { chmod, lstat, mkdir, open, realpath, rename, rm } from "node:fs/promises";
import { dirname, join, resolve, win32 } from "node:path";

import { Effect, Redacted, Schema } from "effect";

import {
  CredentialReference,
  type CredentialReference as CredentialReferenceType,
} from "../domain/brand.ts";
import {
  CredentialStorageError,
  type MachineStateError,
} from "./machine-state.errors.ts";
import { temporaryEntryName } from "./temporary-entries.ts";
import type {
  CredentialStorageCapability,
  LoadCredentialInput,
  MachinePlatform,
  StoreCredentialInput,
} from "./machine-state.types.ts";

const decode = Schema.decodeUnknownSync;
const localFilePrefix = "local-file:";
export const maximumCredentialBytes = 1024 * 1024;

export interface PrivateCredentialStoreOptions {
  readonly platform: MachinePlatform;
  /** Autonomous outside-folder credentials directory (e.g. ~/.local/share/canonfig/credentials). */
  readonly directory: string;
  /**
   * Additional Canonfig-owned credential directories accepted when loading or
   * removing existing references (such as the platform default store when a
   * host wrapper overrides XDG_DATA_HOME). New credentials still write to `directory`.
   */
  readonly additionalDirectories?: ReadonlyArray<string> | undefined;
  /** Optional platform hook invoked once per directory creation (e.g. Windows icacls owner-only ACL). */
  readonly restrictDirectory?: (directory: string) => Effect.Effect<void, MachineStateError>;
  /** Optional platform hook invoked on credential files before and after atomic rename. */
  readonly restrictFile?: (file: string) => Effect.Effect<void, MachineStateError>;
  /** Optional test seam: when false, reports the store unavailable. */
  readonly available?: boolean | undefined;
  readonly unavailableRecovery?: string | undefined;
}

export interface PrivateCredentialStore {
  readonly capability: () => Effect.Effect<CredentialStorageCapability, MachineStateError>;
  readonly store: (
    input: StoreCredentialInput,
  ) => Effect.Effect<CredentialReferenceType, MachineStateError>;
  readonly load: (
    input: LoadCredentialInput,
  ) => Effect.Effect<Redacted.Redacted<string>, MachineStateError>;
  readonly remove: (
    reference: CredentialReferenceType,
  ) => Effect.Effect<void, MachineStateError>;
}

const errorCode = (cause: unknown): string | undefined =>
  cause instanceof Error && "code" in cause ? String(cause.code) : undefined;

const errorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

const pathApiFor = (platform: MachinePlatform) =>
  platform === "windows" ? win32 : { resolve, dirname, join };

const resolveOwnedPath = (
  reference: CredentialReferenceType,
  roots: ReadonlyArray<string>,
  platform: MachinePlatform,
): Effect.Effect<{ readonly path: string; readonly root: string }, CredentialStorageError> => {
  const value = String(reference);
  if (!value.startsWith(localFilePrefix)) {
    return Effect.fail(new CredentialStorageError({
      operation: "resolve credential reference",
      reference: value,
      message: "credential reference is not owned by the private credential store",
    }));
  }
  const api = pathApiFor(platform);
  const resolved = api.resolve(value.slice(localFilePrefix.length));
  const parent = api.dirname(resolved);
  const matchedRoot = roots.find((root) =>
    platform === "windows"
      ? parent.toLowerCase() === root.toLowerCase()
      : parent === root
  );
  if (matchedRoot === undefined) {
    return Effect.fail(new CredentialStorageError({
      operation: "resolve credential reference",
      reference: value,
      message: `credential reference is outside the private credential directory (${roots[0]}). If XDG_DATA_HOME or LOCALAPPDATA changed since the secret was stored, unset it or re-sync secrets.`,
    }));
  }
  return Effect.succeed({ path: resolved, root: matchedRoot });
};

/**
 * Autonomous, outside-folder private credential storage.
 *
 * Credentials live outside ~/.canonfig/ (XDG data dir on Linux, Application Support
 * on macOS, LOCALAPPDATA on Windows) so they never enter publications or exports.
 * POSIX uses 0700/0600 permissions; Windows locks the directory once with owner-only
 * inheriting icacls.exe ACLs without elevation or native FFI.
 */
export const createPrivateCredentialStore = (
  options: PrivateCredentialStoreOptions,
): PrivateCredentialStore => {
  const api = pathApiFor(options.platform);
  const root = api.resolve(options.directory);
  const ownedRoots = [
    root,
    ...(options.additionalDirectories ?? [])
      .map((directory) => api.resolve(directory))
      .filter((directory) =>
        options.platform === "windows"
          ? directory.toLowerCase() !== root.toLowerCase()
          : directory !== root
      ),
  ];
  const securedDirectories = new Set<string>();

  const ensureDirectory = Effect.gen(function*() {
    yield* Effect.tryPromise({
      try: async () => {
        await mkdir(root, { recursive: true, mode: 0o700 });
        const rootStats = await lstat(root);
        if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
          throw new Error(`private credential directory must be a real directory: ${root}`);
        }
        if (options.platform !== "windows") {
          await chmod(root, 0o700);
        }
      },
      catch: (cause) =>
        new CredentialStorageError({
          operation: "prepare private credential directory",
          reference: root,
          message: errorMessage(cause),
        }),
    });
    if (options.restrictDirectory !== undefined && !securedDirectories.has(root)) {
      yield* options.restrictDirectory(root).pipe(
        Effect.mapError((cause) =>
          cause._tag === "CredentialStorageError"
            ? cause
            : new CredentialStorageError({
              operation: "restrict private credential directory",
              reference: root,
              message: cause.message,
            })
        ),
      );
      securedDirectories.add(root);
    }
  });

  const requireAvailable = (operation: string): Effect.Effect<void, CredentialStorageError> =>
    options.available === false
      ? Effect.fail(new CredentialStorageError({
        operation,
        reference: root,
        message: options.unavailableRecovery ?? "private credential storage is unavailable",
      }))
      : Effect.void;

  return {
    capability: () =>
      options.available === false
        ? Effect.succeed({
          kind: "unavailable" as const,
          recovery: options.unavailableRecovery ?? "private credential storage is unavailable",
        })
        : Effect.succeed({
          kind: "local-file" as const,
          path: { platform: options.platform, absolute: root },
        }),

    store: Effect.fn("MachineState.storeCredential")(function*(input: StoreCredentialInput) {
      yield* requireAvailable("store credential");
      if (input.name.trim().length === 0) {
        return yield* new CredentialStorageError({
          operation: "store credential",
          reference: "local-file",
          message: "credential name must not be empty",
        });
      }
      const raw = Redacted.value(input.value);
      const bytes = new TextEncoder().encode(raw);
      if (bytes.byteLength > maximumCredentialBytes) {
        return yield* new CredentialStorageError({
          operation: "store credential",
          reference: input.name,
          message: `credential exceeds the ${maximumCredentialBytes}-byte limit`,
        });
      }
      const key = createHash("sha256").update(input.name).digest("hex");
      const target = api.join(root, `${key}.credential`);
      const reference = decode(CredentialReference)(`${localFilePrefix}${target}`);
      yield* ensureDirectory;
      if (input.beforeStore !== undefined) {
        yield* input.beforeStore(reference);
      }
      const temporary = api.join(root, temporaryEntryName());
      const mapStorageError = (cause: unknown) =>
        new CredentialStorageError({
          operation: "store credential",
          reference: String(reference),
          message: errorMessage(cause),
        });
      const restrictFilePath = (path: string) =>
        options.restrictFile === undefined
          ? Effect.void
          : options.restrictFile(path).pipe(
            Effect.mapError((cause) =>
              cause._tag === "CredentialStorageError" ? cause : mapStorageError(cause)
            ),
          );
      yield* Effect.gen(function*() {
        yield* Effect.tryPromise({
          try: async () => {
            let handle: Awaited<ReturnType<typeof open>> | undefined;
            try {
              handle = await open(temporary, "wx", 0o600);
              await handle.writeFile(bytes);
              if (options.platform !== "windows") {
                await handle.chmod(0o600);
              }
              await handle.sync().catch((cause: NodeJS.ErrnoException) => {
                if (cause.code === "EPERM" || cause.code === "EINVAL") return;
                throw cause;
              });
              await handle.close();
              handle = undefined;
            } finally {
              if (handle !== undefined) await handle.close().catch(() => undefined);
            }
          },
          catch: mapStorageError,
        });
        yield* restrictFilePath(temporary);
        yield* Effect.tryPromise({
          try: async () => {
            await rename(temporary, target);
            if (options.platform !== "windows") {
              let directoryHandle: Awaited<ReturnType<typeof open>> | undefined;
              try {
                directoryHandle = await open(root, "r");
                await directoryHandle.sync();
              } catch (cause) {
                const code = errorCode(cause);
                if (code !== "EINVAL" && code !== "EPERM" && code !== "EBADF" && code !== "EROFS") {
                  throw cause;
                }
              } finally {
                if (directoryHandle !== undefined) {
                  await directoryHandle.close().catch(() => undefined);
                }
              }
            }
          },
          catch: mapStorageError,
        });
        yield* restrictFilePath(target);
      }).pipe(
        Effect.ensuring(Effect.promise(() => rm(temporary, { force: true }).catch(() => undefined))),
      );
      return reference;
    }),

    load: Effect.fn("MachineState.loadCredential")(function*(input: LoadCredentialInput) {
      yield* requireAvailable("load credential");
      const { path, root: matchedRoot } = yield* resolveOwnedPath(input.reference, ownedRoots, options.platform);
      const bytes = yield* Effect.tryPromise({
        try: async () => {
          const rootStats = await lstat(matchedRoot);
          if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
            throw new Error(`private credential directory must be a real directory: ${matchedRoot}`);
          }
          const entryStats = await lstat(path);
          if (entryStats.isSymbolicLink()) {
            throw new Error("credential entry must not be a symbolic link");
          }
          if (!entryStats.isFile()) {
            throw new Error("credential entry must be a regular file");
          }
          const openFlags = filesystemConstants.O_RDONLY
            | (options.platform !== "windows" ? (filesystemConstants.O_NOFOLLOW ?? 0) : 0);
          const handle = await open(path, openFlags);
          try {
            const handleStats = await handle.stat();
            if (!handleStats.isFile()) {
              throw new Error("credential entry must be a regular file");
            }
            if (handleStats.size > maximumCredentialBytes) {
              throw new Error("credential exceeds the private credential size limit");
            }
            const [realRoot, realPath] = await Promise.all([realpath(matchedRoot), realpath(path)]);
            const realParent = api.dirname(realPath);
            const withinRoot = options.platform === "windows"
              ? realParent.toLowerCase() === realRoot.toLowerCase()
              : realParent === realRoot;
            if (!withinRoot) {
              throw new Error(`credential file resolves outside the private credential directory (${matchedRoot})`);
            }
            if (options.platform !== "windows") {
              const afterStats = await lstat(path);
              if (
                afterStats.isSymbolicLink()
                || afterStats.dev !== handleStats.dev
                || afterStats.ino !== handleStats.ino
              ) {
                throw new Error("credential entry changed during read");
              }
            }
            return await handle.readFile();
          } finally {
            await handle.close().catch(() => undefined);
          }
        },
        catch: (cause) =>
          new CredentialStorageError({
            operation: "load credential",
            reference: String(input.reference),
            message: errorMessage(cause),
          }),
      });
      if (bytes.byteLength > maximumCredentialBytes) {
        return yield* new CredentialStorageError({
          operation: "load credential",
          reference: String(input.reference),
          message: "credential exceeds the private credential size limit",
        });
      }
      return Redacted.make(new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes));
    }),

    remove: Effect.fn("MachineState.removeCredential")(function*(reference: CredentialReferenceType) {
      yield* requireAvailable("remove credential");
      const { path, root: matchedRoot } = yield* resolveOwnedPath(reference, ownedRoots, options.platform);
      yield* Effect.tryPromise({
        try: async () => {
          try {
            const rootStats = await lstat(matchedRoot);
            if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
              throw new Error(`private credential directory must be a real directory: ${matchedRoot}`);
            }
          } catch (cause) {
            if (errorCode(cause) === "ENOENT") return;
            throw cause;
          }
          try {
            await rm(path, { force: false });
          } catch (cause) {
            if (errorCode(cause) !== "ENOENT") throw cause;
          }
        },
        catch: (cause) =>
          new CredentialStorageError({
            operation: "remove credential",
            reference: String(reference),
            message: errorMessage(cause),
          }),
      });
    }),
  };
};
