const stagingPattern = /^\.cf-[0-9a-f]{12}\.tmp$/u;

/** Match generated files and abandoned Canonfig staging entries by kind so symlinks stay visible. */
export const isRuntimeArtifact = (name: string, kind: string): boolean =>
  (kind === "regular" || kind === "directory") && stagingPattern.test(name)
    ? true
    : kind === "directory"
    ? name === "__pycache__"
    : kind === "regular" && (name === ".DS_Store" || name.endsWith(".pyc") || name.endsWith(".pyo"));

/** The folder in Claude's skills directory where Claude Code keeps the skills of the signed-in account. It downloads them again when they go. */
export const claudeAccountSkills = "synced";

/** Marketplaces Codex fills by itself: the ones it ships with, and the ones it syncs from the signed-in account. It reinstalls them when they go. */
export const isCodexOwnMarketplace = (name: string): boolean => name.startsWith("openai-") || name.endsWith("-remote");
