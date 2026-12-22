import path from "node:path";
import fs from "node:fs/promises";
import { prospectiveRealPath } from "../machine/real-path.ts";
import { CanonfigError } from "./errors.ts";
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function toPosix(value: string): string { return value.replaceAll("\\", "/").split(path.sep).join("/"); }
export function assertSafeRelativePath(value: string): string {
  if (value.length === 0 || hasControlCharacter(value)) {
    throw new CanonfigError("UNSAFE_PATH", `Unsafe repository-relative path: ${value}`);
  }
  const posixValue = toPosix(value);
  const normalized = path.posix.normalize(posixValue);
  if (
    normalized === "."
    || normalized === ".."
    || normalized.startsWith("../")
    || normalized.includes("/../")
    || path.posix.isAbsolute(normalized)
    || /^[A-Za-z]:/u.test(posixValue)
    || /^[A-Za-z]:/u.test(normalized)
  ) {
    throw new CanonfigError("UNSAFE_PATH", `Unsafe repository-relative path: ${value}`);
  }
  return normalized;
}
export function resolveInside(root: string, relativePath: string): string {
  const safe = assertSafeRelativePath(relativePath);
  const resolved = path.resolve(root, safe);
  const relative = path.relative(root, resolved);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new CanonfigError("PATH_ESCAPE", `Path escapes repository root: ${relativePath}`);
  return resolved;
}


function assertAbsoluteInside(realRoot: string, realCandidate: string, original: string): void {
  const relative = path.relative(realRoot, realCandidate);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new CanonfigError("SYMLINK_ESCAPE", `Path resolves outside repository root: ${original}`);
  }
}

/** Verify an existing path, or its nearest existing ancestor, remains inside root after symlink resolution. */
export async function assertRealPathInside(root: string, candidate: string): Promise<void> {
  const rootReal = await fs.realpath(root);
  assertAbsoluteInside(rootReal, await prospectiveRealPath(candidate), candidate);
}
