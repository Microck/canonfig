import { chmod, link, lstat, mkdir, open, rename, rm, rmdir, symlink, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, join } from "node:path";

import { writeFileContent } from "./file-content.ts";
import { UnconfirmedPublicationError } from "./machine-state.errors.ts";
import type { FileContent, FileIdentity, SafeRootMutation } from "./machine-state.types.ts";
import { sameIdentity } from "./regular-file.ts";
import { temporaryEntryName } from "./temporary-entries.ts";

const errorCode = (cause: unknown): string | undefined =>
  cause instanceof Error && "code" in cause ? String(cause.code) : undefined;
const messageOf = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);

export const removeManagedLeaf = async (path: string): Promise<void> => {
  try {
    const metadata = await lstat(path);
    if (metadata.isDirectory() && !metadata.isSymbolicLink()) {
      await rmdir(path);
    } else {
      await unlink(path);
    }
  } catch (cause) {
    if (errorCode(cause) !== "ENOENT") throw cause;
  }
};

export const prepareManagedLeafKind = async (
  path: string,
  kind: "directory" | "non-directory",
): Promise<void> => {
  try {
    const metadata = await lstat(path);
    const directory = metadata.isDirectory() && !metadata.isSymbolicLink();
    if (kind === "directory" ? !directory : directory) {
      await removeManagedLeaf(path);
    }
  } catch (cause) {
    if (errorCode(cause) !== "ENOENT") throw cause;
  }
};

export const syncHandle = (
  handle: Awaited<ReturnType<typeof open>>,
): Promise<void> =>
  handle.sync().then(
    () => undefined,
    (cause: NodeJS.ErrnoException) => {
      if (
        process.platform === "win32"
        && (cause.code === "EPERM" || cause.code === "EINVAL")
      ) {
        return undefined;
      }
      throw cause;
    },
  );

/** Atomically stage, sync, chmod, and publish a file into an existing parent directory. */
export const atomicWriteLeaf = async (
  parent: string,
  path: string,
  content: FileContent,
  mode: number,
  { noReplace }: { readonly noReplace?: boolean | undefined } = {},
): Promise<FileIdentity> => {
  const target = join(parent, basename(path));
  const temporary = join(parent, temporaryEntryName());
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(temporary, "wx", mode);
    await writeFileContent(handle, content);
    await syncHandle(handle);
    await handle.chmod(mode);
    const written = await handle.stat({ bigint: true });
    await handle.close();
    handle = undefined;
    if (noReplace === true) {
      await link(temporary, target);
    } else {
      await prepareManagedLeafKind(target, "non-directory");
      await rename(temporary, target);
    }
    const published: FileIdentity = { dev: written.dev, ino: written.ino };
    try {
      const directory = await open(parent, "r");
      try {
        await syncHandle(directory);
      } finally {
        await directory.close();
      }
    } catch (cause) {
      throw new UnconfirmedPublicationError({
        path,
        state: "in-place",
        published,
        message: `the directory entry could not be flushed to disk: ${messageOf(cause)}`,
      });
    }
    return published;
  } finally {
    if (handle !== undefined) await handle.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
  }
};

/** Apply one leaf mutation inside an existing parent directory. */
export const mutatePosixLeaf = async (
  parent: string,
  path: string,
  mutation: SafeRootMutation,
  defaultMode: number,
): Promise<FileIdentity | undefined> => {
  const target = join(parent, basename(path));
  if (mutation.kind === "write") {
    return await atomicWriteLeaf(
      parent,
      path,
      mutation.content,
      mutation.permissions?.mode ?? mutation.mode ?? defaultMode,
    );
  }
  let identity: FileIdentity | undefined;
  switch (mutation.kind) {
    case "remove":
      await removeManagedLeaf(target);
      break;
    case "directory": {
      await prepareManagedLeafKind(target, "directory");
      const mode = mutation.permissions === undefined ? mutation.mode : mutation.permissions.mode;
      await mkdir(target, { recursive: true, mode: mode | 0o700 });
      await chmod(target, mode);
      const entry = await lstat(target, { bigint: true });
      identity = { dev: entry.dev, ino: entry.ino };
      break;
    }
    case "symlink": {
      const temporary = join(parent, temporaryEntryName());
      try {
        await symlink(mutation.target, temporary);
        await prepareManagedLeafKind(target, "non-directory");
        await rename(temporary, target);
      } finally {
        await unlink(temporary).catch(() => undefined);
      }
      break;
    }
  }
  const directory = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await syncHandle(directory);
  } finally {
    await directory.close();
  }
  return identity;
};

export const removeMatchingFile = async (path: string, identity?: FileIdentity): Promise<void> => {
  if (identity !== undefined) {
    const current = await lstat(path, { bigint: true }).catch((cause: unknown) => {
      if (errorCode(cause) === "ENOENT" || errorCode(cause) === "ENOTDIR") return undefined;
      throw cause;
    });
    if (current === undefined || !sameIdentity(current, identity)) return;
  }
  await rm(path, { force: true });
};

export const setPosixLeafMode = async (
  path: string,
  mode: number,
  identity?: FileIdentity,
): Promise<void> => {
  const entry = await lstat(path, { bigint: true });
  if (identity !== undefined && !sameIdentity(entry, identity)) {
    throw new Error("the path no longer names the expected file or directory");
  }
  if (!entry.isDirectory() && !entry.isFile()) {
    throw new Error("permissions require a regular file or directory");
  }
  await chmod(path, mode);
};
