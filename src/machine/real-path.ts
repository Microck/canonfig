import { readlink, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

import { Schema } from "effect";

// An operand such as npm/cli may have a regular file as its existing prefix.
const unresolved = Schema.is(Schema.Struct({ code: Schema.Literals(["ENOENT", "ENOTDIR"]) }));

/** Resolve future writes too. A missing target can still have a symlink at its name. */
export async function prospectiveRealPath(path: string): Promise<string> {
  const suffix: string[] = [];
  let candidate = resolve(path);
  while (true) {
    try {
      return join(await realpath(candidate), ...suffix.reverse());
    } catch (error) {
      if (!unresolved(error)) throw error;
      const parent = dirname(candidate);
      if (parent === candidate) throw error;
      const target = await readlink(candidate).catch((cause: unknown) => {
        if (unresolved(cause)) return undefined;
        throw cause;
      });
      if (target !== undefined) {
        // Preserve .. until the OS has resolved any links before it.
        candidate = isAbsolute(target) ? target : parent + sep + target;
      } else {
        suffix.push(basename(candidate));
        candidate = parent;
      }
    }
  }
}
