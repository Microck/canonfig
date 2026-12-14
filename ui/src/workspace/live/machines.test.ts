/// <reference types="node" />
import assert from "node:assert/strict";
import { it } from "node:test";
import { harnessesFromHealth, healthView } from "./machines";

it("keeps only the checks that need attention and the items that failed", () => {
  const view = healthView({
    recordedAt: "2026-11-18T10:00:00.000Z", version: "7.8.0", status: "unhealthy",
    probes: [
      { name: "runtime", status: "pass", message: "runtime is supported" },
      { name: "scheduler", status: "warning", message: "the last unattended run failed" },
      { name: "mcp", status: "fail", message: "1 of 2 MCP server(s) failed", details: {
        github: "pass · codex · 49 tools · 800 ms",
        stale: "fail · codex · command not found: /old/wrapper.mjs · 10 ms",
      } },
      { name: "mcp-config", status: "warning", message: "1 MCP configuration warning (MCP_PRESERVE_ACTIVE)", details: {
        MCP_PRESERVE_ACTIVE: "warning · exclusions.mcp is active for codex in local/local.jsonc",
      } },
    ],
  });
  assert.deepEqual(view.problems, [
    { check: "scheduler", status: "warning", message: "the last unattended run failed", items: [] },
    { check: "mcp", status: "fail", message: "1 of 2 MCP server(s) failed", items: ["stale: codex · command not found: /old/wrapper.mjs · 10 ms"] },
    { check: "mcp-config", status: "warning", message: "1 MCP configuration warning (MCP_PRESERVE_ACTIVE)", items: ["MCP_PRESERVE_ACTIVE: exclusions.mcp is active for codex in local/local.jsonc"] },
  ]);
});

it("parses reported harnesses, roots, exclusions, and preserved MCP from doctor probes", () => {
  const harnesses = harnessesFromHealth({
    recordedAt: "2026-12-13T10:00:00.000Z",
    version: "8.0.0",
    status: "degraded",
    probes: [
      {
        name: "harnesses",
        status: "warning",
        message: "listed but not installed: amp",
        details: {
          listed: "codex,claude-code,amp,oh-my-pi",
          excluded: "oh-my-pi",
          detected: "codex,claude-code,cursor,oh-my-pi",
          notInstalled: "amp",
          snapshots: 2,
          latestSnapshot: "2026-10-24T09-00-07-918Z",
          "root.codex": "~/.codex",
          "root.claude-code": "~/.claude",
        },
      },
      {
        name: "mcp-config",
        status: "warning",
        message: "1 MCP configuration warning (MCP_PRESERVE_ACTIVE)",
        details: {
          MCP_PRESERVE_ACTIVE: "warning · exclusions.mcp is active for codex in local/local.jsonc; native MCP configs will not sync.",
        },
      },
    ],
  });
  assert.deepEqual(harnesses, [
    { id: "codex", installed: true, listed: true, excluded: false, preserveMcp: true, root: "~/.codex", snapshot: "2026-10-24T09-00-07-918Z" },
    { id: "claude-code", installed: true, listed: true, excluded: false, preserveMcp: false, root: "~/.claude", snapshot: "2026-10-24T09-00-07-918Z" },
    { id: "amp", installed: false, listed: true, excluded: false, preserveMcp: false, root: null, snapshot: null },
    { id: "oh-my-pi", installed: true, listed: true, excluded: true, preserveMcp: false, root: null, snapshot: null },
    { id: "cursor", installed: true, listed: false, excluded: false, preserveMcp: false, root: null, snapshot: null },
  ]);
});

it("treats all-harnesses MCP preservation and skipped or missing harness probes accurately", () => {
  const allPreserved = harnessesFromHealth({
    recordedAt: "2026-12-13T10:00:00.000Z",
    version: "8.0.0",
    status: "healthy",
    probes: [
      { name: "harnesses", status: "pass", message: "1 listed harness(es) installed", details: { listed: "codex", excluded: "", detected: "codex", notInstalled: "" } },
      { name: "mcp-config", status: "warning", message: "MCP_PRESERVE_ACTIVE", details: { MCP_PRESERVE_ACTIVE: "warning · exclusions.mcp is active for all harnesses (codex) in local/local.jsonc; native MCP configs will not sync." } },
    ],
  });
  assert.equal(allPreserved?.[0]?.preserveMcp, true);

  const skipped = harnessesFromHealth({
    recordedAt: "2026-12-13T10:00:00.000Z",
    version: "8.0.0",
    status: "healthy",
    probes: [{ name: "harnesses", status: "skipped", message: "canonfig.jsonc does not exist yet" }],
  });
  assert.equal(skipped, undefined);

  const empty = harnessesFromHealth({
    recordedAt: "2026-12-13T10:00:00.000Z",
    version: "8.0.0",
    status: "healthy",
    probes: [{ name: "harnesses", status: "pass", message: "0 listed harness(es) installed", details: { listed: "", excluded: "", detected: "", notInstalled: "" } }],
  });
  assert.deepEqual(empty, []);
});
