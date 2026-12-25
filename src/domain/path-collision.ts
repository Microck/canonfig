/** Detect exact, case-folded, and file/directory prefix collisions across candidate authoring paths. */
export const authoringPathCollision = (paths: ReadonlyArray<string>): { readonly path: string; readonly message: string } | undefined => {
  const files = new Map<string, string>();
  const directories = new Map<string, string>();
  for (const path of paths) {
    const folded = path.normalize("NFC").toLowerCase();
    const existingFile = files.get(folded);
    if (existingFile !== undefined) {
      return { path, message: `Authoring path ${path} collides with ${existingFile}.` };
    }
    const existingDir = directories.get(folded);
    if (existingDir !== undefined) {
      return { path, message: `Authoring path ${path} collides with directory prefix of ${existingDir}.` };
    }
    files.set(folded, path);
    let slash = folded.indexOf("/");
    while (slash !== -1) {
      const prefix = folded.slice(0, slash);
      const blockingFile = files.get(prefix);
      if (blockingFile !== undefined) {
        return { path, message: `Authoring path ${path} collides with file ${blockingFile}.` };
      }
      if (!directories.has(prefix)) directories.set(prefix, path);
      slash = folded.indexOf("/", slash + 1);
    }
  }
  return undefined;
};
