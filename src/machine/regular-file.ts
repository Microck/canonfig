import { createHash } from "node:crypto";
import { constants as filesystemConstants, type BigIntStats, type Dirent, type Stats } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";

import type { MachineDirectoryEntry, MachineObject } from "./machine-state.types.ts";
import { FileSizeLimitError } from "./machine-state.errors.ts";

export const sameIdentity = (
  left: { readonly dev: number | bigint; readonly ino: number | bigint },
  right: { readonly dev: number | bigint; readonly ino: number | bigint },
): boolean => left.dev === right.dev && left.ino === right.ino;

export const objectKind = (metadata: Stats | BigIntStats | Dirent): MachineObject["kind"] => {
  if (metadata.isSymbolicLink()) return "symlink";
  if (metadata.isFile()) return "regular";
  if (metadata.isDirectory()) return "directory";
  return "special";
};

export const directoryEntries = async (path: string): Promise<ReadonlyArray<MachineDirectoryEntry>> => {
  const children = await readdir(path, { withFileTypes: true }).catch((cause: unknown) => {
    // On filesystems without entry types, readdir can fail while inspecting a child.
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT"
      && "path" in cause && cause.path === path) return [];
    throw cause;
  });
  children.sort((left, right) => left.name.localeCompare(right.name));
  const entries: Array<MachineDirectoryEntry> = [];
  for (const child of children) {
    entries.push({ path: child.name, kind: objectKind(child) });
  }
  return entries;
};

export const pathEntryMetadata = async (path: string) => {
  const stats = await lstat(path, { bigint: true });
  return {
    objectKind: objectKind(stats),
    mode: Number(stats.mode & 0o7777n),
    identity: { dev: stats.dev, ino: stats.ino },
  };
};

const assertRegularFile = (path: string, opened: Stats): void => {
  if (!opened.isFile()) {
    throw new Error(`path is not a regular file: ${path}`);
  }
};

export const regularFileBytes = async (
  path: string,
  maximumBytes: number,
  prefixBytes?: number,
): Promise<Buffer> => {
  const handle = await open(
    path,
    filesystemConstants.O_RDONLY
      | filesystemConstants.O_NOFOLLOW
      | filesystemConstants.O_NONBLOCK,
  );
  try {
    const metadata = await handle.stat();
    assertRegularFile(path, metadata);
    if (metadata.size > maximumBytes) {
      throw new FileSizeLimitError({ path, maximumBytes });
    }
    if (prefixBytes !== undefined) {
      const bytes = Buffer.allocUnsafe(Math.min(metadata.size, prefixBytes));
      let total = 0;
      while (total < bytes.byteLength) {
        const result = await handle.read(bytes, total, bytes.byteLength - total, null);
        if (result.bytesRead === 0) break;
        total += result.bytesRead;
      }
      return bytes.subarray(0, total);
    }
    const chunks: Array<Buffer> = [];
    let total = 0;
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(1, maximumBytes)));
    while (true) {
      const result = await handle.read(chunk, 0, chunk.byteLength, null);
      if (result.bytesRead === 0) break;
      const bytes = Buffer.from(chunk.subarray(0, result.bytesRead));
      total += bytes.byteLength;
      if (total > maximumBytes) {
        throw new FileSizeLimitError({ path, maximumBytes });
      }
      chunks.push(bytes);
    }
    return Buffer.concat(chunks, total);
  } finally {
    await handle.close();
  }
};

export const regularFileDigest = async (
  path: string,
  maximumBytes: number,
): Promise<string> => {
  const handle = await open(
    path,
    filesystemConstants.O_RDONLY
      | filesystemConstants.O_NOFOLLOW
      | filesystemConstants.O_NONBLOCK,
  );
  try {
    const metadata = await handle.stat();
    assertRegularFile(path, metadata);
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    while (true) {
      const result = await handle.read(chunk, 0, chunk.byteLength, null);
      if (result.bytesRead === 0) break;
      total += result.bytesRead;
      if (total > maximumBytes) {
        throw new FileSizeLimitError({ path, maximumBytes });
      }
      hash.update(chunk.subarray(0, result.bytesRead));
    }
    return hash.digest("hex");
  } finally {
    await handle.close();
  }
};
