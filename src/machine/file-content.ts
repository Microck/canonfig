import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { isAbsolute } from "node:path";

import type { FileContent } from "./machine-state.types.ts";

/**
 * Fill an already-open private temporary file. The caller owns flush, native
 * permissions, rename, and cleanup. No target is replaced until this returns.
 * Keep one chunk in memory even when the original file is several gigabytes.
 */
export const writeFileContent = async (
  destination: FileHandle,
  content: FileContent,
): Promise<void> => {
  if (content instanceof Uint8Array) {
    await destination.writeFile(content);
    return;
  }
  const path = content.file;
  if (!isAbsolute(path) || path.includes("\0")) {
    throw new Error("file source must be an absolute path without NUL bytes");
  }
  await copyVerifiedFileContent(path, content, async (chunk, offset, length) =>
    (await destination.write(chunk, offset, length, null)).bytesWritten);
};

export const copyVerifiedFileContent = async (
  path: string,
  content: Exclude<FileContent, Uint8Array>,
  write: (chunk: Buffer, offset: number, length: number) => number | Promise<number>,
): Promise<void> => {
  const maximumBytes = content.maximumBytes ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 0) {
    throw new Error("file source byte limit must be a nonnegative safe integer");
  }
  const source = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await source.stat();
    if (!opened.isFile()) {
      throw new Error(`file source is not a regular file: ${path}`);
    }
    if (opened.size > maximumBytes) {
      throw new Error(`file source exceeds the ${maximumBytes}-byte limit: ${path}`);
    }
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    while (true) {
      const { bytesRead } = await source.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > opened.size) throw new Error(`file source changed during copy: ${path}`);
      hash.update(chunk.subarray(0, bytesRead));
      let offset = 0;
      while (offset < bytesRead) {
        const bytesWritten = await write(chunk, offset, bytesRead - offset);
        if (bytesWritten === 0) throw new Error(`file copy made no write progress: ${path}`);
        offset += bytesWritten;
      }
    }
    if (total !== opened.size) {
      throw new Error(`file source changed during copy: ${path}`);
    }
    if (hash.digest("hex") !== content.digest) {
      throw new Error(`file source digest mismatch: ${path}`);
    }
  } finally {
    await source.close();
  }
};
