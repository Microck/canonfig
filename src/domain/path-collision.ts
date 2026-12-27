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

const MAXIMUM_PATH_BYTES = 1024;
const encoder = new TextEncoder();

/**
 * Why a path cannot be an archive entry, or undefined. Entries are relative,
 * `/`-separated and portable to Linux, macOS and Windows, so extracting an
 * archive anywhere can neither escape the extraction directory nor lose a
 * file to a name the platform refuses.
 */
export const archivePathProblem = (value: string): string | undefined => {
  if (value.length === 0 || value.includes("\\") || value.startsWith("/") || /^[a-z]:/iu.test(value)) {
    return "is not a relative path with / separators";
  }
  if (value.length > MAXIMUM_PATH_BYTES || encoder.encode(value).byteLength > MAXIMUM_PATH_BYTES) return `is longer than ${MAXIMUM_PATH_BYTES} bytes`;
  const segments = value.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return "has an empty, . or .. segment";
  }
  const unportable = (segment: string) =>
    [...segment].some((character) => character.charCodeAt(0) < 0x20)
    || /[:<>"|?*]/u.test(segment)
    || /[. ]$/u.test(segment)
    || /^(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³])(?:\.|$)/iu.test(segment);
  return segments.some(unportable) ? "has a name some operating systems cannot store" : undefined;
};
