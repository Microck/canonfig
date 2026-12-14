import { readFileSync, writeFileSync } from "node:fs";

const pins = [
  "package.json", "website/package.json", "src/runtime/build-identity.ts", "src/cli/help.ts",
  "tools/release/validate-release.ts", "tests/packed-cli.test.ts", "tests/command-log.test.ts",
  "tests/foundation.test.ts", "tests/acceptance/export-import.test.ts", "tests/cli.test.ts",
  "README.md", "docs/release-runbook.md", "website/content/docs/tutorials/first-sync.mdx",
];

export function patchVersion(current: string, changelog: string) {
  const match = /^(\d+\.\d+)\.(\d+)$/.exec(current);
  if (!match || !changelog.includes("\n## Unreleased\n") || !changelog.includes("\n## v" + current + " - ")) {
    throw new Error("Expected an unreleased fix above the current stable release");
  }
  return match[1] + "." + (Number(match[2]) + 1);
}

if (import.meta.main) {
  const changelog = readFileSync("CHANGELOG.md", "utf8");
  const current = JSON.parse(readFileSync("package.json", "utf8")).version;
  const version = patchVersion(current, changelog);
  const date = new Date().toISOString().slice(0, 10);
  const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
  for (const entry of [lock, lock.packages[""], lock.packages.website]) {
    if (entry.version !== current) throw new Error("Unexpected lockfile version");
    entry.version = version;
  }
  for (const file of pins) {
    const source = readFileSync(file, "utf8");
    if (!source.includes(current)) throw new Error("Missing version in " + file);
    writeFileSync(file, source.replaceAll(current, version));
  }
  writeFileSync("package-lock.json", JSON.stringify(lock, null, 2) + "\n");
  writeFileSync("CHANGELOG.md", changelog.replace("\n## Unreleased\n", `\n## v${version} - ${date}\n`));
  console.log(version);
}
