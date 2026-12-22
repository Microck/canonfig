import { lstat, readlink, realpath } from "node:fs/promises";
import { dirname, join, parse, resolve } from "node:path";

import { Schema } from "effect";

// An operand such as npm/cli may have a regular file as its existing prefix.
const unresolved = Schema.is(Schema.Struct({ code: Schema.Literals(["ENOENT", "ENOTDIR"]) }));
const maximumSymlinkDepth = 40;
const separatorPattern = process.platform === "win32" ? /[\\/]+/u : /\/+/u;

const splitPath = (value: string) => {
  const parsed = parse(value);
  const root = parsed.root;
  const segments = value
    .slice(root.length)
    .split(separatorPattern)
    .filter((segment) => segment.length > 0 && segment !== ".");
  return { root, segments };
};

const isAbsoluteRoot = (root: string): boolean =>
  root.length > 0 && (process.platform !== "win32" || !/^[A-Za-z]:$/u.test(root));

const effectiveRoot = (root: string, anchor: string): string => {
  if (process.platform === "win32" && (root === "\\" || root === "/")) {
    return parse(resolve(anchor)).root;
  }
  return resolve(root);
};

/**
 * Resolve future writes too without lexically collapsing `<symlink>/..` before
 * consulting the filesystem. Walks components incrementally from root/base,
 * resolving existing and dangling symlinks before applying `..` segments, and
 * lexically normalizes only the non-existent tail.
 */
export async function prospectiveRealPath(inputPath: string, base?: string): Promise<string> {
  const target = splitPath(inputPath);
  const fallbackBase = base ?? process.cwd();
  let current: string;
  const pending: Array<string> = [];

  if (isAbsoluteRoot(target.root)) {
    current = effectiveRoot(target.root, fallbackBase);
    for (let index = target.segments.length - 1; index >= 0; index -= 1) {
      pending.push(target.segments[index]!);
    }
  } else {
    const anchorPath = target.root.length > 0 ? resolve(target.root) : fallbackBase;
    const anchor = splitPath(anchorPath);
    if (isAbsoluteRoot(anchor.root)) {
      current = effectiveRoot(anchor.root, process.cwd());
      const combined = [...anchor.segments, ...target.segments];
      for (let index = combined.length - 1; index >= 0; index -= 1) {
        pending.push(combined[index]!);
      }
    } else {
      const cwd = splitPath(process.cwd());
      current = effectiveRoot(cwd.root, process.cwd());
      const combined = [...cwd.segments, ...anchor.segments, ...target.segments];
      for (let index = combined.length - 1; index >= 0; index -= 1) {
        pending.push(combined[index]!);
      }
    }
  }

  const tail: Array<string> = [];
  let symlinks = 0;

  while (pending.length > 0) {
    const segment = pending.pop()!;
    if (segment === "..") {
      if (tail.length > 0) tail.pop();
      else current = dirname(current);
      continue;
    }
    if (tail.length > 0) {
      tail.push(segment);
      continue;
    }
    const next = join(current, segment);
    let status;
    try {
      status = await lstat(next);
    } catch (error) {
      if (unresolved(error)) {
        tail.push(segment);
        continue;
      }
      throw error;
    }
    if (status.isSymbolicLink()) {
      symlinks += 1;
      if (symlinks > maximumSymlinkDepth) {
        const loop = new Error(`Too many levels of symbolic links while resolving ${inputPath}`);
        Object.defineProperty(loop, "code", { value: "ELOOP", enumerable: true });
        throw loop;
      }
      const linkTarget = splitPath(await readlink(next));
      if (isAbsoluteRoot(linkTarget.root)) {
        current = effectiveRoot(linkTarget.root, current);
        tail.length = 0;
      }
      for (let index = linkTarget.segments.length - 1; index >= 0; index -= 1) {
        pending.push(linkTarget.segments[index]!);
      }
      continue;
    }
    current = next;
  }

  let realCurrent = current;
  try {
    realCurrent = await realpath(current);
  } catch (error) {
    if (!unresolved(error)) throw error;
  }
  return tail.length > 0 ? join(realCurrent, ...tail) : realCurrent;
}
