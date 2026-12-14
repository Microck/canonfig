const stagingPattern = /^\.cf-[0-9a-f]{12}\.tmp$/u;

/** Match generated files and abandoned Canonfig staging entries by kind so symlinks stay visible. */
export const isRuntimeArtifact = (name: string, kind: string): boolean =>
  (kind === "regular" || kind === "directory") && stagingPattern.test(name)
    ? true
    : kind === "directory"
    ? name === "__pycache__"
    : kind === "regular" && (name === ".DS_Store" || name.endsWith(".pyc") || name.endsWith(".pyo"));
