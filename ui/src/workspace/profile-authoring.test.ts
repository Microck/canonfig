/// <reference types="node" />
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseDocument } from "yaml";
import type { GuiProfileSnapshot } from "../../../src/gui/contract/profile";
import { authoredItems, configEdits, decodeText, encodeText, fieldValue, itemWrite } from "./profile-authoring";

const snapshot = (path: string, text: string, config: GuiProfileSnapshot["config"] = {}): GuiProfileSnapshot => ({ config, reservedPaths: [], caseSensitive: true, supportedSurfaces: {}, items: [{ path: "canonfig.jsonc", digest: "config-digest", files: [{ path: "canonfig.jsonc", base64: encodeText("{}"), executable: false }] }, { path, digest: "item-digest", files: [{ path: path.startsWith("skills/") ? `${path}/SKILL.md` : path, base64: encodeText(text), executable: false }] }] });

describe("shared profile authoring", () => {
  for (const [path, text] of [
    ["AGENTS.md", "# Instructions\nKeep this exact.\n"],
    ["rules/style.md", "---\n# Keep this comment\ndescription: Style\npaths: [\"**/*.ts\"]\nactivation: path\n---\nUse TypeScript.\n"],
    ["agents/reviewer.md", "---\ndescription: Review\nmodel: default\ntools: [read, search]\nwritable: false\n---\nReview changes.\n"],
    ["commands/check.md", "---\ndescription: Check\nargumentHint: '[branch]'\n---\nRun tests.\n"],
    ["skills/review", "---\nname: review\ndescription: Review code\n---\nRead the diff.\n"],
  ] as const) it(`round trips field content and digests for ${path}`, () => {
    const state = snapshot(path, text);
    const entry = authoredItems(state)[0]!;
    assert.equal(entry.exact, undefined);
    const write = itemWrite(state, entry.resource, entry.resource);
    assert.equal(write.expectedDigest, "config-digest");
    assert.equal(write.changes[0]!.expectedDigest, "item-digest");
    const saved = decodeText(write.changes[0]!.files[0]!.base64);
    if (path === "AGENTS.md") assert.equal(saved, text);
    else {
      assert.deepEqual(parseDocument(saved.split("---\n")[1]).toJS(), parseDocument(text.split("---\n")[1]).toJS());
      assert.equal(saved.split("---\n")[2], text.split("---\n")[2]);
      if (text.includes("# Keep this comment")) assert.ok(saved.includes("# Keep this comment"));
    }
  });
  it("keeps unrepresented frontmatter in the exact editor", () => {
    const state = snapshot("rules/custom.md", "---\ndescription: Rule\ncustom: [one, two]\n---\nBody\n");
    const entry = authoredItems(state)[0]!;
    assert.ok(entry.exact);
    assert.deepEqual(itemWrite(state, entry.resource, entry.resource, entry.exact).changes[0]!.files, state.items[1]!.files);
  });
  it("keeps skill trees and binary executable assets intact", () => {
    const state = snapshot("skills/review", "---\nname: review\ndescription: Review\n---\nBody\n");
    const tree = { ...state, items: [state.items[0]!, { ...state.items[1]!, files: [...state.items[1]!.files, { path: "skills/review/assets/data.bin", base64: "/wAB", executable: true }] }] };
    const entry = authoredItems(tree)[0]!;
    assert.equal(entry.exact?.files[1]?.encoding, "base64");
    assert.deepEqual(itemWrite(tree, entry.resource, entry.resource, entry.exact).changes[0]!.files, tree.items[1]!.files);
  });
  const configurations: GuiProfileSnapshot["config"] = {
    mcp: { transport: "stdio", command: "node", args: ["server.js"] },
    credentials: { reference: "token" },
    hooks: { id: "test", event: "session_start", run: ["hooks/test.sh"], matcher: { capabilities: ["read"] }, onFailure: "warn" },
    settings: { nested: { truth: true }, count: 2, text: "value" },
    resources: { kind: "config", target: "~/.custom.json", format: "json", keys: { enabled: true } },
  };
  for (const [category, value] of Object.entries(configurations)) it(`round trips ${category} through fields`, () => {
    const state: GuiProfileSnapshot = { config: { [category]: category === "hooks" ? [value] : { test: value } }, reservedPaths: [], caseSensitive: true, supportedSurfaces: {}, items: [] };
    const entry = authoredItems(state)[0]!;
    assert.equal(entry.exact, undefined);
    assert.deepEqual(itemWrite(state, entry.resource, entry.resource).edits, []);
  });
  it("keeps MCP arguments with spaces and tool recipes in exact editors", () => {
    const state: GuiProfileSnapshot = { config: { mcp: { server: { command: "node", args: ["an argument"] } }, tools: { tool: { executable: "tool", recipes: [{ version: "1.0" }] } } }, reservedPaths: [], caseSensitive: true, supportedSurfaces: {}, items: [] };
    for (const entry of authoredItems(state)) {
      assert.ok(entry.exact);
      assert.deepEqual(itemWrite(state, entry.resource, entry.resource, entry.exact).edits, []);
    }
  });
  it("changes a portable target to a platform map and edits that map after reloading", () => {
    const config = { kind: "config", target: "~/settings.json", format: "json", keys: { enabled: true } };
    const state = snapshot("AGENTS.md", "", { resources: { prefs: config } });
    const entry = authoredItems(state).find(({ resource }) => resource.id === "resources/prefs")!;
    const detail = { Type: "config", Format: "json", "Linux target": "~/.config/prefs.json", "Windows target": "~/AppData/Roaming/prefs.json" };
    const target = { linux: detail["Linux target"], windows: detail["Windows target"] };
    assert.deepEqual(itemWrite(state, entry.resource, { ...entry.resource, detail }).edits, [
      { path: ["resources", "prefs", "target"], value: target },
    ]);
    const revised = snapshot("AGENTS.md", "", { resources: { prefs: { ...config, target } } });
    const saved = authoredItems(revised).find(({ resource }) => resource.id === "resources/prefs")!;
    assert.equal(saved.exact, undefined);
    assert.deepEqual(saved.resource.detail, detail);
    const edited = { ...saved.resource, detail: { ...saved.resource.detail, "Windows target": "" } };
    assert.deepEqual(itemWrite(revised, saved.resource, edited).edits, [{ path: ["resources", "prefs", "target", "windows"] }]);
  });
  it("enables the proxy and preserves the harness selection when a structured MCP draft switches to JSON", () => {
    const state: GuiProfileSnapshot = {
      config: { mcp: { server: { transport: "stdio", command: "node", args: ["mcp.js"] } } },
      reservedPaths: [], caseSensitive: true, supportedSurfaces: {}, items: [],
    };
    const entry = authoredItems(state)[0]!;
    const draft = { ...entry.resource, detail: { ...entry.resource.detail, Transport: "streamable-http", URL: "https://example.invalid/updated", "Target harnesses": "codex" } };
    const headers = { Authorization: { fromSecret: "docs.token" } };
    const exact = { files: [], json: JSON.stringify({ ...fieldValue(draft), proxy: true, headers }) };
    assert.deepEqual(itemWrite(state, entry.resource, draft, exact).edits, [
      { path: ["mcp", "server", "transport"], value: "streamable-http" },
      { path: ["mcp", "server", "command"] },
      { path: ["mcp", "server", "args"] },
      { path: ["mcp", "server", "url"], value: "https://example.invalid/updated" },
      { path: ["mcp", "server", "harnesses"], value: ["codex"] },
      { path: ["mcp", "server", "proxy"], value: true },
      { path: ["mcp", "server", "headers"], value: headers },
    ]);
  });
  it("renames a file and memberships in one digest checked write", () => {
    const state = snapshot("rules/old.md", "Old body\n", { groups: { work: ["rules/old"] } });
    const entry = authoredItems(state)[0]!;
    const write = itemWrite(state, entry.resource, { ...entry.resource, id: "rules/new", path: "rules/new.md" });
    assert.deepEqual(write.changes.map(({ path, expectedDigest, files }) => [path, expectedDigest, files.length]), [["rules/old.md", "item-digest", 0], ["rules/new.md", null, 1]]);
    assert.deepEqual(write.edits, [{ path: ["groups", "work"], value: ["rules/new"] }]);
  });
  it("preserves empty optional fields while changing another config field", () => {
    const state: GuiProfileSnapshot = { config: { mcp: { server: { transport: "stdio", command: "node", args: [] } } }, reservedPaths: [], caseSensitive: true, supportedSurfaces: {}, items: [] };
    const entry = authoredItems(state)[0]!;
    const next = { ...entry.resource, detail: { ...entry.resource.detail, Command: "bun" } };
    assert.deepEqual(itemWrite(state, entry.resource, next).edits, [{ path: ["mcp", "server", "command"], value: "bun" }]);
  });
  it("loads, changes and clears a server's target harnesses", () => {
    const state: GuiProfileSnapshot = { config: { mcp: { server: { transport: "stdio", command: "node", harnesses: ["codex"] } } }, reservedPaths: [], caseSensitive: true, supportedSurfaces: {}, items: [] };
    const entry = authoredItems(state)[0]!;
    assert.equal(entry.exact, undefined);
    assert.equal(entry.resource.detail["Target harnesses"], "codex");
    const edit = (harnesses: string) => itemWrite(state, entry.resource, {
      ...entry.resource, detail: { ...entry.resource.detail, "Target harnesses": harnesses },
    }).edits;
    const path = ["mcp", "server", "harnesses"];
    assert.deepEqual(edit("codex, claude-code"), [{ path, value: ["codex", "claude-code"] }]);
    assert.deepEqual(edit(""), [{ path }]);
  });
  it("writes supporting hook files with field edits in one transaction", () => {
    const state: GuiProfileSnapshot = { config: { hooks: [{ id: "test", event: "session_start", run: ["hooks/test.sh"], matcher: { capabilities: [] } }] }, reservedPaths: [], caseSensitive: true, supportedSurfaces: {}, items: [] };
    const entry = authoredItems(state)[0]!;
    const write = itemWrite(state, entry.resource, entry.resource, { files: [{ path: "hooks/test.sh", content: "#!/bin/sh\nexit 0\n", encoding: "text", executable: true }] });
    assert.deepEqual(write.edits, []);
    assert.deepEqual(write.changes, [{ path: "hooks/test.sh", expectedDigest: null, files: [{ path: "hooks/test.sh", base64: encodeText("#!/bin/sh\nexit 0\n"), executable: true }] }]);
  });
  it("writes each file tree member with its own original digest", () => {
    const state = snapshot("files/old.txt", "old\n");
    const entry = authoredItems(state)[0]!;
    const write = itemWrite(state, entry.resource, entry.resource, { files: [{ path: "files/new.txt", content: "new\n", encoding: "text", executable: false }] });
    assert.deepEqual(write.changes.map(({ path, expectedDigest, files }) => [path, expectedDigest, files.length]), [["files/old.txt", "item-digest", 0], ["files/new.txt", null, 1]]);
  });
  it("preserves the byte order mark in exact UTF-8 content", () => {
    assert.equal(encodeText(decodeText("77u/dGV4dA==")), "77u/dGV4dA==");
  });
  it("edits only changed JSONC leaves", () => {
    assert.deepEqual(configEdits(["mcp", "server"], { command: "old", args: ["a"] }, { command: "new", args: ["a"] }), [{ path: ["mcp", "server", "command"], value: "new" }]);
  });
  it("keeps full paths for files and hooks with a .md suffix so sibling files do not collide", () => {
    const state: GuiProfileSnapshot = {
      config: { hooks: [{ id: "README", event: "session_start", run: ["hooks/README.sh"] }] },
      reservedPaths: [], caseSensitive: true, supportedSurfaces: {},
      items: [
        { path: "canonfig.jsonc", digest: "config-digest", files: [{ path: "canonfig.jsonc", base64: encodeText("{}"), executable: false }] },
        { path: "files/guide/README", digest: "plain-digest", files: [{ path: "files/guide/README", base64: encodeText("Plain readme\n"), executable: false }] },
        { path: "files/guide/README.md", digest: "md-digest", files: [{ path: "files/guide/README.md", base64: encodeText("# Markdown readme\n"), executable: false }] },
        { path: "hooks/README.md", digest: "hook-md-digest", files: [{ path: "hooks/README.md", base64: encodeText("# Hook notes\n"), executable: false }] },
      ],
    };
    const entries = authoredItems(state);
    assert.deepEqual(entries.map(({ resource }) => resource.id), [
      "files/guide/README", "files/guide/README.md", "hooks/README.md", "hooks/README",
    ]);
    const markdown = entries.find(({ resource }) => resource.id === "files/guide/README.md")!;
    const write = itemWrite(state, markdown.resource, markdown.resource, {
      files: [{ path: "files/guide/README.md", content: "# Updated\n", encoding: "text", executable: false }],
    });
    assert.deepEqual(write.changes, [{
      path: "files/guide/README.md",
      expectedDigest: "md-digest",
      files: [{ path: "files/guide/README.md", base64: encodeText("# Updated\n"), executable: false }],
    }]);
    const removal = itemWrite(state, markdown.resource, markdown.resource, markdown.exact, true);
    assert.deepEqual(removal.changes, [{ path: "files/guide/README.md", expectedDigest: "md-digest", files: [] }]);
  });
  it("removes hidden transport and resource kind fields when switching modes", () => {
    const stdioState: GuiProfileSnapshot = {
      config: { mcp: { docs: { transport: "stdio", command: "npx", args: ["-y", "docs"], harnesses: ["codex"] } } },
      reservedPaths: [], caseSensitive: true, supportedSurfaces: {}, items: [],
    };
    const stdioEntry = authoredItems(stdioState)[0]!;
    const toSse = { ...stdioEntry.resource, detail: { ...stdioEntry.resource.detail, Transport: "sse", URL: "https://docs.example.com/sse" } };
    assert.deepEqual(itemWrite(stdioState, stdioEntry.resource, toSse).edits, [
      { path: ["mcp", "docs", "transport"], value: "sse" },
      { path: ["mcp", "docs", "command"] },
      { path: ["mcp", "docs", "args"] },
      { path: ["mcp", "docs", "url"], value: "https://docs.example.com/sse" },
    ]);

    const sseState: GuiProfileSnapshot = {
      config: { mcp: { docs: { transport: "sse", url: "https://docs.example.com/sse" } } },
      reservedPaths: [], caseSensitive: true, supportedSurfaces: {}, items: [],
    };
    const sseEntry = authoredItems(sseState)[0]!;
    const toStdio = { ...sseEntry.resource, detail: { ...sseEntry.resource.detail, Transport: "stdio", Command: "node", Args: "server.js" } };
    assert.deepEqual(itemWrite(sseState, sseEntry.resource, toStdio).edits, [
      { path: ["mcp", "docs", "transport"], value: "stdio" },
      { path: ["mcp", "docs", "url"] },
      { path: ["mcp", "docs", "command"], value: "node" },
      { path: ["mcp", "docs", "args"], value: ["server.js"] },
    ]);

    const resourceState: GuiProfileSnapshot = {
      config: { resources: { prefs: { kind: "config", target: "~/.prefs.json", format: "json", keys: { enabled: true } } } },
      reservedPaths: [], caseSensitive: true, supportedSurfaces: {}, items: [],
    };
    const resourceEntry = authoredItems(resourceState)[0]!;
    const toFile = { ...resourceEntry.resource, detail: { ...resourceEntry.resource.detail, Type: "file", Source: "files/prefs.json", Policy: "replace" } };
    assert.deepEqual(itemWrite(resourceState, resourceEntry.resource, toFile).edits, [
      { path: ["resources", "prefs", "kind"], value: "file" },
      { path: ["resources", "prefs", "format"] },
      { path: ["resources", "prefs", "keys"] },
      { path: ["resources", "prefs", "source"], value: "files/prefs.json" },
      { path: ["resources", "prefs", "policy"], value: "replace" },
    ]);
  });
  it("writes and removes a native plugin as one aggregate directory item", () => {
    const pluginFiles = [
      { path: "plugins/review/plugin.jsonc", base64: encodeText('{"version":1,"variants":[]}\n'), executable: false },
      { path: "plugins/review/package/index.mjs", base64: encodeText("export default {};\n"), executable: false },
    ];
    const state: GuiProfileSnapshot = {
      config: { groups: { work: ["plugins/review"] } },
      reservedPaths: [], caseSensitive: true, supportedSurfaces: {},
      items: [
        { path: "canonfig.jsonc", digest: "config-digest", files: [{ path: "canonfig.jsonc", base64: encodeText("{}"), executable: false }] },
        { path: "plugins/review", digest: "plugin-digest", files: pluginFiles },
      ],
    };
    const entry = authoredItems(state)[0]!;
    assert.equal(entry.resource.id, "plugins/review");
    assert.ok(entry.exact);
    const updatedFiles = [
      entry.exact.files[0]!,
      { ...entry.exact.files[1]!, content: "export default { ready: true };\n" },
    ];
    const edit = itemWrite(state, entry.resource, entry.resource, { files: updatedFiles });
    assert.deepEqual(edit.changes, [{
      path: "plugins/review",
      expectedDigest: "plugin-digest",
      files: [
        pluginFiles[0]!,
        { path: "plugins/review/package/index.mjs", base64: encodeText("export default { ready: true };\n"), executable: false },
      ],
    }]);
    const removal = itemWrite(state, entry.resource, entry.resource, entry.exact, true);
    assert.deepEqual(removal.changes, [{ path: "plugins/review", expectedDigest: "plugin-digest", files: [] }]);
    assert.deepEqual(removal.edits, [{ path: ["groups", "work"], value: [] }]);
  });
  it("renames an exact-JSON hook from either the name field or the JSON value and updates groups", () => {
    const hook = { id: "check", event: "after_tool", run: ["hooks/check.sh"], timeoutMs: 5000 };
    const state: GuiProfileSnapshot = {
      config: { hooks: [hook], groups: { work: ["hooks/check"] } },
      reservedPaths: [], caseSensitive: true, supportedSurfaces: {}, items: [],
    };
    const entry = authoredItems(state)[0]!;
    assert.ok(entry.exact?.json);
    const renamedByName = itemWrite(state, entry.resource, { ...entry.resource, id: "hooks/lint" }, entry.exact);
    assert.deepEqual(renamedByName.edits, [
      { path: ["hooks", 0, "id"], value: "lint" },
      { path: ["groups", "work"], value: ["hooks/lint"] },
    ]);
    const renamedByJson = itemWrite(state, entry.resource, entry.resource, {
      files: [],
      json: JSON.stringify({ ...hook, id: "lint" }, null, 2),
    });
    assert.deepEqual(renamedByJson.edits, [
      { path: ["hooks", 0, "id"], value: "lint" },
      { path: ["groups", "work"], value: ["hooks/lint"] },
    ]);
  });
  it("renames single-file and multi-file skills to a prefix-sharing name without duplicating the suffix", () => {
    const state = snapshot("skills/review", "---\nname: review\ndescription: Review code\n---\nRead the diff.\n", {
      groups: { work: ["skills/review"] },
    });
    const entry = authoredItems(state)[0]!;
    assert.equal(entry.exact, undefined);
    const singleRename = itemWrite(state, entry.resource, { ...entry.resource, id: "skills/review-pr", path: "skills/review-pr/" });
    assert.deepEqual(singleRename.changes.map(({ path, expectedDigest, files }) => [path, expectedDigest, files.map((file) => file.path)]), [
      ["skills/review", "item-digest", []],
      ["skills/review-pr", null, ["skills/review-pr/SKILL.md"]],
    ]);
    assert.equal(parseDocument(decodeText(singleRename.changes[1]!.files[0]!.base64).split("---\n")[1]).get("name"), "review-pr");
    assert.deepEqual(singleRename.edits, [{ path: ["groups", "work"], value: ["skills/review-pr"] }]);

    const tree: GuiProfileSnapshot = {
      ...state,
      items: [
        state.items[0]!,
        {
          path: "skills/review",
          digest: "tree-digest",
          files: [
            state.items[1]!.files[0]!,
            { path: "skills/review/references/checklist.md", base64: encodeText("Check\n"), executable: false },
          ],
        },
      ],
    };
    const treeEntry = authoredItems(tree)[0]!;
    assert.ok(treeEntry.exact);
    const multiRename = itemWrite(tree, treeEntry.resource, { ...treeEntry.resource, id: "skills/review-pr", path: "skills/review-pr/" }, {
      files: [
        ...treeEntry.exact.files,
        { path: "skills/review-pr/already.md", content: "Keep\n", encoding: "text", executable: false },
      ],
    });
    assert.deepEqual(multiRename.changes.map(({ path, files }) => [path, files.map((file) => file.path)]), [
      ["skills/review", []],
      ["skills/review-pr", ["skills/review-pr/SKILL.md", "skills/review-pr/references/checklist.md", "skills/review-pr/already.md"]],
    ]);
  });
  it("handles empty frontmatter without swallowing body up to a later horizontal rule", () => {
    const body = "Intro line\n\n---\n\nFooter line\n";
    const state = snapshot("rules/hr.md", `---\n---\n${body}`);
    const entry = authoredItems(state)[0]!;
    assert.equal(entry.exact, undefined);
    assert.equal(entry.resource.detail.Body, body);
    const updated = itemWrite(state, entry.resource, {
      ...entry.resource,
      detail: { ...entry.resource.detail, Description: "Added" },
    });
    const saved = decodeText(updated.changes[0]!.files[0]!.base64);
    assert.ok(saved.endsWith(`---\n${body}`));
    const [, frontmatter] = saved.split("---\n");
    assert.deepEqual(parseDocument(frontmatter ?? "").toJS(), { description: "Added" });
  });
  it("omits whitespace-only Args and Run fields instead of emitting ['']", () => {
    const mcpState: GuiProfileSnapshot = {
      config: { mcp: { server: { transport: "stdio", command: "node", args: ["a.js"] } } },
      reservedPaths: [], caseSensitive: true, supportedSurfaces: {}, items: [],
    };
    const mcpEntry = authoredItems(mcpState)[0]!;
    const clearedArgs = { ...mcpEntry.resource, detail: { ...mcpEntry.resource.detail, Args: "   \t\n  " } };
    assert.equal("args" in fieldValue(clearedArgs), false);

    const hookState: GuiProfileSnapshot = {
      config: { hooks: [{ id: "check", event: "session_start", run: ["hooks/check.sh"] }] },
      reservedPaths: [], caseSensitive: true, supportedSurfaces: {}, items: [],
    };
    const hookEntry = authoredItems(hookState)[0]!;
    const clearedRun = { ...hookEntry.resource, detail: { ...hookEntry.resource.detail, Run: "   " } };
    assert.equal("run" in fieldValue(clearedRun), false);
  });
  it("deduplicates group membership when renaming an item to an ID already in the group", () => {
    const state = snapshot("rules/a.md", "A\n", {
      groups: { work: ["rules/a", "rules/b"] },
    });
    const entry = authoredItems(state)[0]!;
    const write = itemWrite(state, entry.resource, {
      ...entry.resource,
      id: "rules/b",
      path: "rules/b.md",
      groups: ["work"],
    });
    assert.deepEqual(write.edits, [{ path: ["groups", "work"], value: ["rules/b"] }]);
  });
});
