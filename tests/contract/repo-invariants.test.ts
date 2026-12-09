import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

const repoRoot = resolve(import.meta.dirname, "../..");
const uiRoot = join(repoRoot, "ui");
const uiOxlintEntry = join(uiRoot, "node_modules", "oxlint", "bin", "oxlint");
const uiOxlintConfig = join(uiRoot, ".oxlintrc.json");

const tempDirs: Array<string> = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const parseSemver = (version: string): readonly [number, number, number] => {
  const parts = version.split(".").map((segment) => Number(segment));
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
};

const compareSemver = (a: readonly [number, number, number], b: readonly [number, number, number]): number => {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  return a[2] - b[2];
};

interface LintRunResult {
  readonly exitCode: number;
  readonly output: string;
}

const runUiOxlint = (filename: string, source: string): LintRunResult => {
  const dir = mkdtempSync(join(tmpdir(), "canonfig-ui-lint-"));
  tempDirs.push(dir);
  const filePath = join(dir, filename);
  writeFileSync(filePath, source, "utf8");
  const result = spawnSync(process.execPath, [uiOxlintEntry, "--config", uiOxlintConfig, filePath], {
    cwd: uiRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    exitCode: result.status ?? 1,
    output: `${result.stdout ?? ""}\n${result.stderr ?? ""}`,
  };
};

describe("repository mechanical invariants", () => {
  it("enforces CHANGELOG.md structure, ordering, and Unreleased hygiene", () => {
    const text = readFileSync(join(repoRoot, "CHANGELOG.md"), "utf8");
    expect(text).not.toContain("\u2014");

    const lines = text.split(/\r?\n/u);
    let fence: string | null = null;
    const h2Sections: Array<{ readonly heading: string; readonly start: number }> = [];

    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? "";
      const marker = /^(`{3,}|~{3,})/u.exec(line)?.[1];
      if (marker !== undefined) {
        if (fence === null) {
          fence = marker;
          continue;
        }
        if (marker[0] === fence[0] && marker.length >= fence.length) {
          fence = null;
          continue;
        }
      }
      if (fence === null && line.startsWith("## ")) {
        h2Sections.push({ heading: line, start: index });
      }
    }

    expect(h2Sections.length).toBeGreaterThan(0);

    let previousVersion: readonly [number, number, number] | null = null;
    for (let index = 0; index < h2Sections.length; index += 1) {
      const section = h2Sections[index];
      if (section === undefined) continue;
      const nextStart = h2Sections[index + 1]?.start ?? lines.length;
      const sectionLines = lines.slice(section.start + 1, nextStart);
      const body = sectionLines.join("\n").trim();
      expect(body.length, `Section ${section.heading} must not be empty`).toBeGreaterThan(0);

      let seenTopicHeading = false;
      for (const sectionLine of sectionLines) {
        if (sectionLine.startsWith("### ")) seenTopicHeading = true;
        if (sectionLine.startsWith("- ")) {
          expect(
            seenTopicHeading,
            `Section ${section.heading} has a bullet before any '### <Topic>' heading: ${sectionLine}`,
          ).toBe(true);
        }
      }

      if (section.heading === "## Unreleased") {
        expect(index).toBe(0);
        expect(body).not.toMatch(/\(#\d+\)/u);
        continue;
      }

      const match = /^## v(\d+\.\d+\.\d+) - (\d{4}-\d{2}-\d{2})$/u.exec(section.heading);
      expect(match, `Invalid changelog heading: ${section.heading}`).not.toBeNull();
      const versionText = match?.[1];
      if (versionText === undefined) continue;
      const version = parseSemver(versionText);
      if (previousVersion !== null) {
        expect(compareSemver(previousVersion, version)).toBeGreaterThan(0);
      }
      previousVersion = version;
    }
  });

  it("keeps banned unused shadcn primitives deleted from ui/src/components/ui", () => {
    for (const removed of ["badge.tsx", "tabs.tsx", "progress.tsx", "separator.tsx", "scroll-area.tsx"]) {
      expect(existsSync(join(uiRoot, "src/components/ui", removed))).toBe(false);
    }
  });

  it("has no broken relative markdown links in root docs or missing files in .coderabbit.yaml", () => {
    for (const relDoc of ["README.md", "CONTRIBUTING.md", "AGENTS.md"]) {
      const docPath = join(repoRoot, relDoc);
      const text = readFileSync(docPath, "utf8");
      for (const match of text.matchAll(/\]\(([^)\s]+)\)/gu)) {
        const target = match[1];
        if (target === undefined) continue;
        if (/^(?:https?:|mailto:|#)/u.test(target)) continue;
        const targetPath = target.split("#")[0] ?? "";
        if (targetPath.length === 0) continue;
        const resolved = resolve(dirname(docPath), targetPath);
        expect(existsSync(resolved), `Broken relative link in ${relDoc}: ${target}`).toBe(true);
      }
    }

    const coderabbitPath = join(repoRoot, ".coderabbit.yaml");
    if (existsSync(coderabbitPath)) {
      const coderabbit = readFileSync(coderabbitPath, "utf8");
      for (const match of coderabbit.matchAll(/files:\s*"([^"]+)"/gu)) {
        const list = match[1] ?? "";
        for (const entry of list.split(",").map((item) => item.trim()).filter(Boolean)) {
          expect(existsSync(join(repoRoot, entry)), `Missing file in .coderabbit.yaml: ${entry}`).toBe(true);
        }
      }
    }
  });

  it("points generated starter canonfig.jsonc at public docs instead of unshipped ADRs", () => {
    const setupFolder = readFileSync(join(repoRoot, "src/setup/setup.folder.ts"), "utf8");
    expect(setupFolder).not.toContain("docs/adr/");
  });

  it.each([
    ["no-toast-position", "sample.tsx", 'import { toast } from "sonner";\ntoast.success("Saved", { position: "top-right" });\n'],
    ["no-toast-exclamation", "sample.tsx", 'import { toast } from "sonner";\ntoast.success("Saved!");\n'],
    ["no-em-dash", "sample.tsx", 'export const label = "Source \u2014 Follower";\n'],
    ["no-third-party-icons", "sample.tsx", 'import { Check } from "lucide-react";\nexport const icon = Check;\n'],
    ["no-raw-snap-easing", "sample.tsx", "export const ease = [0.175, 0.885, 0.32, 1.1];\n"],
    ["no-non-composited-motion-prop", "sample.tsx", 'export const Box = () => <div animate={{ width: 120 }} />;\n'],
    ["no-ascii-ellipsis-in-copy", "sample.tsx", 'export const Btn = () => <button>Updating...</button>;\n'],
    ["no-ascii-ellipsis-in-copy", "sample-expr.tsx", 'export const Btn = ({ busy }: { busy: boolean }) => <button>{busy ? "Updating..." : "Update"}</button>;\n'],
    ["no-ascii-ellipsis-in-copy", "sample-attr.tsx", 'export const Field = () => <input placeholder="Search..." />;\n'],
    ["no-chained-type-assertions", "sample.tsx", "export const fake = ({} as unknown as { ok: boolean });\n"],
    ["no-dither-css-var-escape", "sample.tsx", 'export const swatch = "var(--dither-color-gold)";\n'],
  ] as const)("enforces canonfig-ui/%s via ui/.oxlintrc.json", (ruleName, filename, source) => {
    const result = runUiOxlint(filename, source);
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain(`canonfig-ui(${ruleName})`);
  });
});
