/// <reference types="node" />
import assert from "node:assert/strict";
import { it } from "node:test";
import {
  buildSplitDisplayRows,
  countDiffStats,
  effectiveSurfacesFor,
  flattenDiffItems,
  harnessDisplayStatus,
  middleTruncatePath,
  normalizeDiffFiles,
  type DiffLine,
  type HarnessIssueDetails,
} from "./harnesses";
import { mergeMapNodes } from "./model";

it("computes effective surfaces against supported categories and profile overrides", () => {
  const supported = { codex: ["instructions", "rules", "skills", "hooks", "mcp"] };
  assert.deepEqual(effectiveSurfacesFor("codex", {}, supported), ["instructions", "rules", "skills", "hooks", "mcp"]);
  assert.deepEqual(
    effectiveSurfacesFor("codex", { codex: ["instructions", "agents", "mcp"] }, supported),
    ["instructions", "mcp"],
  );
  assert.deepEqual(effectiveSurfacesFor("codex", { codex: [] }, supported), []);
});

it("classifies harness status across local exclusion, profile listing, and sync states", () => {
  const base = {
    id: "claude-code" as const,
    installed: true,
    listed: true,
    excluded: false,
    preserveMcp: false,
    root: "~/.claude",
    snapshot: "2026-09-02T08-14-02-117Z",
  };
  assert.equal(harnessDisplayStatus(base, true).label, "Managed here");
  assert.equal(harnessDisplayStatus(base, true).kind, "off");
  assert.equal(harnessDisplayStatus(base, false).label, "Managed there");
  assert.equal(harnessDisplayStatus(base, false).kind, "off");
  assert.equal(harnessDisplayStatus({ ...base, state: "converged" }, false).label, "Up to date");
  assert.equal(harnessDisplayStatus({ ...base, state: "converged" }, false).kind, "ok");
  assert.equal(harnessDisplayStatus({ ...base, excluded: true }, true).label, "Excluded here");
  assert.equal(harnessDisplayStatus({ ...base, listed: false }, true).label, "Installed, not listed");
  assert.equal(harnessDisplayStatus({ ...base, installed: false }, false).label, "Listed, not installed");
  assert.equal(harnessDisplayStatus({ ...base, root: null }, true).label, "Ready for first sync");
  assert.equal(harnessDisplayStatus({ ...base, state: "drift" }, true).label, "You edited this");
  assert.equal(harnessDisplayStatus({ ...base, state: "drift" }, false).label, "Edited on that machine");
  assert.equal(harnessDisplayStatus({ ...base, state: "human-action" }, false).label, "Needs you");
  assert.equal(harnessDisplayStatus({ ...base, state: "failed" }, false).label, "Update failed");
});

it("normalizes single and multi-file issues and counts hunks and line changes", () => {
  const single: HarnessIssueDetails = {
    category: "skills",
    title: "Local edit held",
    fileLabel: "skills/code-review/SKILL.md",
    fullPath: "~/.claude/skills/code-review/SKILL.md",
    summary: "Local edit held.",
    diff: [
      { kind: "ctx", oldLine: 1, newLine: 1, text: "header" },
      { kind: "del", oldLine: 2, text: "old" },
      { kind: "add", newLine: 2, text: "new 1" },
      { kind: "add", newLine: 3, text: "new 2" },
    ],
  };
  const files = normalizeDiffFiles(single);
  assert.equal(files.length, 1);
  assert.deepEqual(countDiffStats(files[0]!), { added: 2, removed: 1, hunks: 1 });

  const binaryStats = countDiffStats({
    fileLabel: "weights.bin",
    fullPath: "~/.claude/skills/model/weights.bin",
    binary: {
      profileSize: "12 KB",
      localSize: "14 KB",
      profileDigest: "sha256:aaa",
      localDigest: "sha256:bbb",
      reason: "Binary file cannot be shown as text.",
    },
  });
  assert.deepEqual(binaryStats, { added: 0, removed: 0, hunks: 0 });
});

it("expands hidden context lines behind hunk dividers and aligns split diff rows", () => {
  const lines: DiffLine[] = [
    { kind: "ctx", oldLine: 1, newLine: 1, text: "top" },
    {
      kind: "hunk",
      text: "@@ -5,2 +5,3 @@ section",
      hiddenLines: [
        { kind: "ctx", oldLine: 2, newLine: 2, text: "hidden A" },
        { kind: "ctx", oldLine: 3, newLine: 3, text: "hidden B" },
      ],
    },
    { kind: "del", oldLine: 5, text: "before" },
    { kind: "add", newLine: 5, text: "after 1" },
    { kind: "add", newLine: 6, text: "after 2" },
  ];

  const collapsed = flattenDiffItems(lines, 0, new Set());
  assert.equal(collapsed.length, 5);

  const expanded = flattenDiffItems(lines, 0, new Set(["0:1"]));
  assert.equal(expanded.length, 7);

  const split = buildSplitDisplayRows(collapsed);
  assert.equal(split.length, 4);
  assert.equal(split[0]?.kind, "pair");
  assert.equal(split[1]?.kind, "hunk");
  assert.equal(split[2]?.kind, "pair");
  assert.equal(split[2]?.kind === "pair" && split[2].left?.text, "before");
  assert.equal(split[2]?.kind === "pair" && split[2].right?.text, "after 1");
  assert.equal(split[3]?.kind === "pair" && split[3].left, undefined);
  assert.equal(split[3]?.kind === "pair" && split[3].right?.text, "after 2");
});

it("middle-truncates long paths while keeping prefix and tail", () => {
  const short = "~/.claude/skills/code-review/SKILL.md";
  assert.equal(middleTruncatePath(short, 50), short);
  const long = "/Users/developer/workspaces/company/canonfig-profile/skills/code-review/references/security.md";
  const cut = middleTruncatePath(long, 40);
  assert.ok(cut.length <= 40);
  assert.ok(cut.startsWith("/Users/developer"));
  assert.ok(cut.endsWith("security.md"));
});

it("preserves React Flow measured bounds across node rebuilds so patchboard cables stay mounted", () => {
  type TestNode = {
    id: string;
    position: { x: number; y: number };
    selected: boolean;
    measured?: { width?: number; height?: number };
  };
  const prev: TestNode[] = [
    { id: "f_d417", position: { x: 100, y: 200 }, selected: true, measured: { width: 1206, height: 666 } },
    { id: "interior-hub-f_d417", position: { x: 148, y: 250 }, selected: false, measured: { width: 272, height: 544 } },
  ];
  const built: TestNode[] = [
    { id: "f_d417", position: { x: 0, y: 0 }, selected: false },
    { id: "interior-hub-f_d417", position: { x: 160, y: 260 }, selected: false },
  ];

  const sameGraph = mergeMapNodes(prev, built, { graphChanged: false, interiorDragged: false });
  assert.deepEqual(sameGraph[0]?.measured, { width: 1206, height: 666 });
  assert.deepEqual(sameGraph[0]?.position, { x: 100, y: 200 });
  assert.equal(sameGraph[0]?.selected, true);
  assert.deepEqual(sameGraph[1]?.measured, { width: 272, height: 544 });
  assert.deepEqual(sameGraph[1]?.position, { x: 160, y: 260 });

  const changedGraph = mergeMapNodes(prev, built, { graphChanged: true, interiorDragged: true });
  assert.deepEqual(changedGraph[0]?.measured, { width: 1206, height: 666 });
  assert.deepEqual(changedGraph[0]?.position, { x: 0, y: 0 });
  assert.equal(changedGraph[0]?.selected, false);
});
