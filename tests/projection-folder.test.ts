import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, posix, win32 } from "node:path";

import { Effect, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import { classifyAuthoredResourceId, parseSurfaceResourceId, ResourceId, resourcesOwner, surfaceResourceId } from "../src/domain/brand.ts";

import {
  CanonicalFolderError,
  decodeFolderConfig,
  decodeLocalConfig,
  hookScript,
  type FolderResourceInput,
  type FolderTool,
  loadCanonicalFiles,
  loadCanonicalFolder,
  readSelectedAuthoredFiles,
} from "../src/projection/folder.ts";
import { nativeTools } from "../src/projection/adapters/tools.ts";
import type { RootContext } from "../src/projection/harness.ts";
import { projectResources } from "../src/projection/plan.ts";
import { ampPluginSource } from "../src/projection/templates/runtime.ts";
import { TARGET_IDS } from "../src/projection/model.ts";
import type { ConfigValue } from "../src/domain/resource.ts";

const roots: Array<string> = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const folder = (files: Record<string, string>): string => {
  const root = mkdtempSync(join(tmpdir(), "canonfig-folder-"));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
};

const minimal = "{ \"version\": 1, \"harnesses\": [\"claude-code\"] }";

describe("MCP server harness lists", () => {
  it.each([[[]], [["unknown-harness"]], ["codex"]])("rejects an invalid list %j in either config", (harnesses) => {
    const mcp = { docs: { transport: "streamable-http", url: "https://example.invalid/mcp", harnesses } };
    expect(() => decodeFolderConfig("canonfig.jsonc", JSON.stringify({ version: 1, harnesses: ["codex"], mcp })))
      .toThrow(/\["mcp"\]\["docs"\]\["harnesses"\]/u);
    expect(() => decodeLocalConfig("local.jsonc", JSON.stringify({ mcp })))
      .toThrow(/\["mcp"\]\["docs"\]\["harnesses"\]/u);
  });
});

describe("Canonical Folder loader", () => {
  it.each([
    [undefined, []],
    [false, []],
    [true, TARGET_IDS],
    [["codex"], ["codex"]],
    [["pi", "codex", "codex"], ["codex", "pi"]],
  ])("normalizes MCP preservation %j into harness membership", async (mcp, expected) => {
    const root = folder({ "canonfig.jsonc": minimal, "local/local.jsonc": JSON.stringify(mcp === undefined ? {} : { exclusions: { mcp } }) });
    const loaded = await loadCanonicalFolder(root);
    expect([...loaded.local.preserveMcp]).toEqual(expected);
  });

  it.each([[], ["not-a-harness"], ["codex", false], "codex", null].map((value) => ({ value })))("rejects invalid MCP preservation $value", async ({ value }) => {
    const root = folder({ "canonfig.jsonc": minimal, "local/local.jsonc": JSON.stringify({ exclusions: { mcp: value } }) });
    await expect(loadCanonicalFolder(root)).rejects.toThrow(/exclusions.*mcp/u);
  });

  it("includes normalized MCP membership in the plan input digest", async () => {
    const root = folder({ "canonfig.jsonc": minimal, "local/local.jsonc": '{"exclusions":{"mcp":["pi","codex","codex"]}}' });
    const first = await loadCanonicalFolder(root);
    writeFileSync(join(root, "local/local.jsonc"), '{"exclusions":{"mcp":["codex","pi"]}}');
    expect((await loadCanonicalFolder(root)).digest).toBe(first.digest);
    writeFileSync(join(root, "local/local.jsonc"), '{"exclusions":{"mcp":["codex"]}}');
    expect((await loadCanonicalFolder(root)).digest).not.toBe(first.digest);
  });

  it("loads the authoring allowlist into the Canonical Model", async () => {
    const root = folder({
      "canonfig.jsonc": `{
        // comments and trailing commas are fine
        "version": 1,
        "harnesses": ["claude-code", "codex"],
        "mcp": { "git": { "transport": "stdio", "command": "uvx", "args": ["mcp-server-git"] },
                 "off": { "transport": "stdio", "command": "x", "enabled": false } },
        "hooks": [{ "id": "format", "event": "after_tool", "run": ["hooks/format.sh", "--fix"] }],
        "settings": { "codex": { "model_reasoning_effort": "high" } },
      }`,
      "AGENTS.md": "Be brief.\n",
      "rules/style.md": "---\npaths: [\"**/*.ts\"]\n---\nTwo spaces.\n",
      "skills/deploy/SKILL.md": "---\nname: deploy\ndescription: Deploys\nlicense: MIT\n---\nBody.\n",
      "agents/reviewer.md": "---\ndescription: Reviews\n---\nReview.\n",
      "commands/ship.md": "---\ndescription: Ships\nargumentHint: \"<branch>\"\n---\nShip.\n",
      "hooks/format.sh": "#!/bin/sh\n",
      "state.sqlite": "not authoring input",
    });
    const loaded = await loadCanonicalFolder(root);
    expect(loaded.model.harnesses).toEqual(["claude-code", "codex"]);
    expect(loaded.model.instructions).toBe("Be brief.\n");
    expect(loaded.model.rules).toEqual([expect.objectContaining({ id: "style", paths: ["**/*.ts"], content: "Two spaces." })]);
    expect(loaded.model.skills.map((skill) => [skill.name, skill.files.map((file) => file.path)])).toEqual([["deploy", ["SKILL.md"]]]);
    expect(loaded.model.agents).toEqual([expect.objectContaining({ id: "reviewer", model: "inherit", tools: ["read", "search"], writable: false })]);
    expect(loaded.model.commands).toEqual([expect.objectContaining({ id: "ship", argumentHint: "<branch>" })]);
    expect(loaded.model.mcp.map(([name]) => name)).toEqual(["git"]);
    expect(loaded.model.hooks[0]?.run).toEqual([join(root, "hooks", "format.sh"), "--fix"]);
    expect(loaded.model.settings).toEqual({ codex: [{ path: "model_reasoning_effort", value: "high" }] });
    expect((await loadCanonicalFolder(root)).digest).toBe(loaded.digest);
  });

  it.each([
    ["omitted", "", ["read", "grep", "glob"]],
    ["empty", "tools: []\n", []],
  ] as const)("keeps %s agent tools restricted in the executable Amp plugin", async (_name, tools, expected) => {
    const root = folder({
      "canonfig.jsonc": minimal,
      "agents/reviewer.md": `---\ndescription: Reviews\n${tools}---\nReview the change.\n`,
    });
    const { model } = await loadCanonicalFolder(root);
    const source = ampPluginSource("", [], model.agents.map((agent) => ({ agent, tools: nativeTools("amp", agent) })));
    // Execute the generated module to inspect the permissions passed to Amp.
    const javascript = stripTypeScriptTypes(source);
    const plugin = await import(`data:text/javascript;base64,${Buffer.from(javascript).toString("base64")}`);
    const agents: Array<{ tools: string[] | "all" }> = [];
    const registered: Array<{ name: string }> = [];
    plugin.default({
      createAgent: (options: { tools: string[] | "all" }) => { agents.push(options); return {}; },
      registerTool: (tool: { name: string }) => { registered.push(tool); },
    });
    expect(agents.map((agent) => agent.tools)).toEqual([expected]);
  });

  it.each([
    ["an unknown key", "{ \"version\": 1, \"harnesses\": [], \"profile\": {} }"],
    ["an unknown harness", "{ \"version\": 1, \"harnesses\": [\"vim\"] }"],
    ["a null setting", "{ \"version\": 1, \"harnesses\": [], \"settings\": { \"codex\": { \"model\": null } } }"],
    ["an invalid key path", "{ \"version\": 1, \"harnesses\": [], \"settings\": { \"codex\": { \"a..b\": 1 } } }"],
    ["a hook script outside hooks/", "{ \"version\": 1, \"harnesses\": [], \"hooks\": [{ \"id\": \"x\", \"event\": \"stop\", \"run\": [\"../x.sh\"] }] }"],
  ])("rejects %s in canonfig.jsonc", async (_, content) => {
    await expect(loadCanonicalFolder(folder({ "canonfig.jsonc": content }))).rejects.toBeInstanceOf(CanonicalFolderError);
  });

  it("classifies cross-platform absolute hook commands, bare commands, and hooks/ scripts while rejecting invalid relative paths", async () => {
    const hook = (command: string) => ({ id: "format", event: "after_tool" as const, run: [command] });
    for (const command of [
      "prettier",
      "/opt/team/format",
      "C:\\Build\\format.exe",
      "C:/Build/format.exe",
      "\\\\server\\share\\format.exe",
    ]) {
      expect(hookScript(hook(command), "canonfig.jsonc")).toBeUndefined();
      const loaded = await loadCanonicalFolder(folder({
        "canonfig.jsonc": JSON.stringify({ version: 1, harnesses: [], hooks: [hook(command)] }),
      }));
      expect(loaded.model.hooks[0]?.run).toEqual([command]);
    }
    expect(hookScript(hook("hooks/format.sh"), "canonfig.jsonc")).toBe("hooks/format.sh");
    expect(hookScript(hook("hooks\\lib\\format.sh"), "canonfig.jsonc")).toBe("hooks/lib/format.sh");
    for (const invalid of ["./format.sh", "scripts/format.sh", "C:relative.exe", "\\relative.exe", "\\\\server"]) {
      expect(() => hookScript(hook(invalid), "canonfig.jsonc")).toThrow(CanonicalFolderError);
    }
  });

  it("refuses a link that leaves the folder", async () => {
    const outside = folder({ "secret.md": "---\ndescription: x\n---\nsecret\n" });
    const root = folder({ "canonfig.jsonc": minimal });
    mkdirSync(join(root, "agents"));
    symlinkSync(join(outside, "secret.md"), join(root, "agents", "leak.md"));
    await expect(loadCanonicalFolder(root)).rejects.toBeInstanceOf(CanonicalFolderError);
  });

  it("loads a folder reached through a linked parent directory", async () => {
    // macOS temp and home paths can pass through a link (/var is /private/var).
    const root = folder({ "canonfig.jsonc": minimal, "AGENTS.md": "Be brief.\n" });
    const linkParent = mkdtempSync(join(tmpdir(), "canonfig-folder-link-"));
    roots.push(linkParent);
    symlinkSync(root, join(linkParent, "via"));
    const loaded = await loadCanonicalFolder(join(linkParent, "via"));
    expect(loaded.model.instructions).toBe("Be brief.\n");
  });

  it("always loads local items, automatically shadows published items, and applies local exclusions", async () => {
    const root = folder({
      "canonfig.jsonc": "{ \"version\": 1, \"harnesses\": [\"codex\", \"qwen\"] }",
      "local/skills/mine/SKILL.md": "---\nname: mine\ndescription: Mine\n---\nMine.\n",
      "local/commands/extra.md": "---\ndescription: Extra\n---\nExtra.\n",
      "local/local.jsonc": "{ \"exclusions\": { \"harnesses\": [\"qwen\"] }, \"backups\": false }",
    });
    const loaded = await loadCanonicalFolder(root);
    expect(loaded.model.skills.map((skill) => skill.name)).toEqual(["mine"]);
    expect(loaded.model.commands.map((command) => command.id)).toEqual(["extra"]);
    expect(loaded.model.harnesses).toEqual(["codex"]);
    expect(loaded.shadowed).toEqual([]);

    mkdirSync(join(root, "skills", "mine"), { recursive: true });
    writeFileSync(join(root, "skills", "mine", "SKILL.md"), "---\nname: mine\ndescription: Published\n---\nP.\n");
    const shadowed = await loadCanonicalFolder(root);
    expect(shadowed.model.skills).toHaveLength(1);
    expect(shadowed.model.skills[0]?.description).toBe("Mine");
    expect(shadowed.shadowed).toEqual([expect.objectContaining({ category: "skills", item: "skills/mine" })]);
  });

  it("merges local settings over overlapping published settings keys and records shadowing", async () => {
    const root = folder({
      "canonfig.jsonc": JSON.stringify({
        version: 1,
        harnesses: ["codex"],
        settings: { codex: { model: "published", "tui.theme": "light", approval: "auto" } },
      }),
      "local/local.jsonc": JSON.stringify({
        settings: { codex: { model: "local-override", tui: { theme: "dark" } } },
      }),
    });
    const loaded = await loadCanonicalFolder(root);
    expect(loaded.model.settings.codex).toEqual([
      { path: "approval", value: "auto" },
      { path: "model", value: "local-override" },
      { path: "tui", value: { theme: "dark" } },
    ]);
    expect(loaded.shadowed).toEqual([
      expect.objectContaining({ category: "settings", item: "settings/codex" }),
      expect.objectContaining({ category: "settings", item: "settings/codex" }),
    ]);
  });

  it("validates local skill directories strictly because local items always load", async () => {
    const root = folder({
      "canonfig.jsonc": minimal,
      "local/skills/example/notes.txt": "no SKILL.md here\n",
    });
    await expect(loadCanonicalFolder(root)).rejects.toThrow("has no SKILL.md");
  });

  it("keeps the executable bit of skill files", async () => {
    const root = folder({
      "canonfig.jsonc": minimal,
      "skills/run/SKILL.md": "---\nname: run\ndescription: Runs\n---\nRun.\n",
      "skills/run/bin/go.sh": "#!/bin/sh\n",
    });
    chmodSync(join(root, "skills", "run", "bin", "go.sh"), 0o755);
    const loaded = await loadCanonicalFolder(root);
    expect(loaded.model.skills[0]?.files.map((file) => [file.path, file.executable])).toEqual([
      ["SKILL.md", false],
      ["bin/go.sh", true],
    ]);
  });

  it("reports the first skill error in folder order even when a later error needs no disk read", async () => {
    const root = folder({
      "canonfig.jsonc": minimal,
      "skills/first/SKILL.md": "---\nname: wrong\ndescription: First\n---\n",
      "skills/second": "not a directory",
    });
    await expect(loadCanonicalFolder(root)).rejects.toThrow("names the skill wrong, but its directory is first");
  });

  it("loads the same ordered skill trees from disk and from a mirror with implicit parents", async () => {
    const root = folder({
      "canonfig.jsonc": minimal,
      "skills/run/SKILL.md": "---\nname: run\ndescription: Runs\n---\nRun.\n",
      "skills/run/scripts/bin/go.sh": "#!/bin/sh\n",
      "skills/run/scripts/guide.md": "Notes\n",
      "skills/run/scripts-old/guide.md": "Older notes\n",
    });
    chmodSync(join(root, "skills/run/scripts/bin/go.sh"), 0o755);
    const disk = await loadCanonicalFolder(root);
    const { files, directories } = await readSelectedAuthoredFiles(root);
    const reversed = new Map([...files].reverse());
    expect(await loadCanonicalFiles(root, reversed)).toEqual(disk);

    // A standalone snapshot must also retain empty skill directories for validation.
    mkdirSync(join(root, "skills/unfinished"));
    const snapshot = await readSelectedAuthoredFiles(root);
    expect(snapshot.directories.size).toBe(directories.size + 1);
    await expect(loadCanonicalFolder(root, snapshot.files, snapshot.directories)).rejects.toThrow("has no SKILL.md");
  });
});

/**
 * canonfig.jsonc diagnostics reach the terminal, the command log and
 * --json envelopes, so they name the field and the reason but never echo
 * the rejected value: an author may have pasted a credential there.
 */
describe("canonfig.jsonc validation detail", () => {
  const failureOf = (text: string): string => {
    try {
      decodeFolderConfig("/home/operator/.canonfig/canonfig.jsonc", text);
    } catch (error) {
      expect(error).toBeInstanceOf(CanonicalFolderError);
      return error instanceof CanonicalFolderError ? error.message : "";
    }
    throw new Error("canonfig.jsonc decoded");
  };

  it("never echoes parser excerpts from the file", () => {
    const message = failureOf("{ \"version\": unquoted-secret-value }");
    expect(message).toContain("is not valid JSONC");
    expect(message).not.toContain("unquoted-secret-value");
  });

  it("drops rejected values from decoder failures", () => {
    const message = failureOf(JSON.stringify({
      version: 1,
      harnesses: [],
      mcp: { git: { transport: "stdio", command: { secret_marker: "MARKER-ABC-123" } } },
    }));
    expect(message).toContain("[\"mcp\"][\"git\"][\"command\"]");
    expect(message).not.toContain("MARKER-ABC-123");
  });

  it.each([
    {
      name: "index URL user information",
      fields: { indexPolicy: { url: "https://operator:profile-disposable-value@example.test/simple", reviewedBy: "reviewer", reviewedAt: "2026-09-30T00:00:00Z" } },
      field: "[\"indexPolicy\"][\"url\"]",
      reason: "recipe index policy must be a credential-free HTTPS simple-index URL",
    },
    {
      name: "index URL query credential",
      fields: { indexPolicy: { url: "https://example.test/simple?token=profile-disposable-value", reviewedBy: "reviewer", reviewedAt: "2026-09-30T00:00:00Z" } },
      field: "[\"indexPolicy\"][\"url\"]",
      reason: "recipe index policy must be a credential-free HTTPS simple-index URL",
    },
    {
      name: "symbolic index URL query credential",
      fields: { indexPolicy: { url: "https://example.test/simple?token=${API_TOKEN}", reviewedBy: "reviewer", reviewedAt: "2026-09-30T00:00:00Z" } },
      field: "[\"indexPolicy\"][\"url\"]",
      reason: "recipe index policy must be a credential-free HTTPS simple-index URL",
    },
    {
      name: "empty index URL query credential",
      fields: { indexPolicy: { url: "https://example.test/simple?token=", reviewedBy: "reviewer", reviewedAt: "2026-09-30T00:00:00Z" } },
      field: "[\"indexPolicy\"][\"url\"]",
      reason: "recipe index policy must be a credential-free HTTPS simple-index URL",
    },
    {
      name: "unsupported version",
      fields: { version: "profile-disposable-value/invalid" },
      field: "[\"version\"]",
      reason: "installer uv cannot honor requested version",
    },
    {
      name: "unknown version policy",
      fields: { versionPolicy: "profile-disposable-value" },
      field: "[\"versionPolicy\"]",
      reason: "Expected \"at-least\" | \"exact\"",
    },
    {
      name: "at-least policy on a source recipe",
      fields: { method: "source", version: "abc123", versionPolicy: "at-least" },
      field: "[\"versionPolicy\"]",
      reason: "source recipes always install their exact version; remove versionPolicy or set it to \"exact\"",
    },
    {
      name: "unsafe registry package",
      fields: { method: "npm", package: "https://operator:profile-disposable-value@example.test/tool.tgz" },
      field: "[\"package\"]",
      reason: "npm-family package must be an exact registry name",
    },
    {
      name: "missing build executable bounds",
      fields: {
        buildPolicy: {
          mode: "required", reviewedBy: "profile-disposable-value", reviewedAt: "2026-09-30T00:00:00Z",
          paths: [], origins: [], capabilities: ["execute"], steps: [],
        },
      },
      field: "[\"buildPolicy\"][\"executables\"]",
      reason: "Missing key",
    },
  ])("reports the field and an actionable reason for $name without the rejected value", ({ fields, field, reason }) => {
    const message = failureOf(JSON.stringify({
      version: 1,
      harnesses: [],
      tools: { tool: { executable: "tool", recipes: [{ platform: "linux", method: "uv", package: "tool", version: "1.2.3", ...fields }] } },
    }));
    expect(message).toContain(`["tools"]["tool"]["recipes"][0]${field}`);
    expect(message).toContain(reason);
    expect(message).not.toContain("profile-disposable-value");
  });
});

describe("tool version policy", () => {
  const decodeTool = (recipe: Partial<FolderTool["recipes"][number]>) =>
    decodeFolderConfig("/home/operator/.canonfig/canonfig.jsonc", JSON.stringify({
      version: 1,
      harnesses: [],
      tools: { codex: { executable: "codex", recipes: [{ platform: "macos", method: "npm", package: "@openai/codex", version: "0.167.1", ...recipe }] } },
    })).tools?.["codex"]?.recipes[0];

  it.each(["at-least", "exact"] as const)("accepts versionPolicy %s and keeps it on the recipe", (versionPolicy) => {
    expect(decodeTool({ versionPolicy })).toMatchObject({ versionPolicy });
  });

  it("leaves the policy unset when the recipe omits it", () => {
    expect(decodeTool({})).not.toHaveProperty("versionPolicy");
  });

  it("refuses at-least on a binary recipe, whose pin names reviewed bytes", () => {
    expect(() => decodeTool({
      method: "binary", package: "codex", version: "0.167.1", architecture: "arm64", entrypoint: "codex",
      source: { source: "https://example.test/codex", integrity: `sha256-${Buffer.alloc(32).toString("base64")}` },
      versionPolicy: "at-least",
    })).toThrow('binary recipes always install their exact version; remove versionPolicy or set it to "exact"');
  });
});

describe("tool secret environment", () => {
  it.each([
    { TOKEN: "literal" },
    { TOKEN: { fromSecret: "example", extra: true } },
    { "INVALID=NAME": { fromSecret: "example" } },
    { constructor: { fromSecret: "example" } },
    { TOKEN: { fromSecret: "example" }, token: { fromSecret: "other" } },
  ])("rejects invalid tool environment %j", (env) => {
    const tools = { example: { executable: "example", recipes: [], env } };
    expect(() => decodeFolderConfig("canonfig.jsonc", JSON.stringify({ version: 1, harnesses: [], tools })))
      .toThrow(/env/u);
  });
});

describe("authored resource targets", () => {
  const config = (resources: Readonly<Record<string, FolderResourceInput>>) =>
    JSON.stringify({ version: 1, harnesses: [], resources });

  it("identifies authored surface IDs independently of native harness IDs", () => {
    const authored = surfaceResourceId(resourcesOwner, "notes");
    const native = surfaceResourceId("codex", "instructions");
    const missingSurface = Schema.decodeUnknownSync(ResourceId)("harness:resources:");
    expect(parseSurfaceResourceId(authored)).toEqual({ harness: resourcesOwner, surface: "notes" });
    expect(classifyAuthoredResourceId(authored)).toBe("authored");
    expect(classifyAuthoredResourceId(native)).toBe("other");
    expect(classifyAuthoredResourceId(missingSurface)).toBe("invalid");
    expect(parseSurfaceResourceId(missingSurface)).toBeUndefined();
    expect(() => surfaceResourceId(resourcesOwner, "")).toThrow("Invalid projection resource owner or surface");
    expect(() => surfaceResourceId("codex:extra", "instructions")).toThrow("Invalid projection resource owner or surface");
    expect(parseSurfaceResourceId(surfaceResourceId("codex", "skill:name")))
      .toEqual({ harness: "codex", surface: "skill:name" });
  });

  it("keeps fromSecret references in config resources and refuses ones it would write literally", async () => {
    const keys = { "auth.api_key": { fromSecret: "kagi.key" }, tokens: ["plain", { fromSecret: "kagi.key" }] };
    const accepted = folder({ "canonfig.jsonc": config({ kagi: { kind: "config", target: "~/.config/kagi/config.toml", format: "toml", keys } }) });
    const { model } = await loadCanonicalFolder(accepted);
    expect(model.resources).toMatchObject([{ id: "kagi", keys: [
      { path: "auth.api_key", value: { fromSecret: "kagi.key" } },
      { path: "tokens", value: ["plain", { fromSecret: "kagi.key" }] },
    ] }]);
    const refusedValues: ReadonlyArray<ConfigValue> = [{ fromSecret: "kagi.key", extra: true }, { fromSecret: "../escape" }, { nested: { fromSecret: 7 } }];
    for (const value of refusedValues) {
      const refused = folder({ "canonfig.jsonc": config({ kagi: { kind: "config", target: "~/.config/kagi/config.toml", format: "toml", keys: { auth: value } } }) });
      await expect(loadCanonicalFolder(refused)).rejects.toThrow('resources.kagi key auth: write a shared secret as { "fromSecret": "<name>" }');
    }
  });

  it("refuses two targets that differ only in case, since the folder reaches case-insensitive file systems", async () => {
    const root = folder({
      "canonfig.jsonc": config({
        upper: { kind: "file", target: "~/Notes/a.md", source: "files/a.md" },
        lower: { kind: "file", target: "~/notes/a.md", source: "files/a.md" },
      }),
      "files/a.md": "a\n",
    });
    await expect(loadCanonicalFolder(root)).rejects.toThrow(/overlaps resources\.\w+\.target/u);
  });

  it("selects only the current platform's paths and allows different platforms to reuse a target", async () => {
    const resource = { kind: "config", format: "json", keys: { enabled: true } } as const;
    const root = folder({ "canonfig.jsonc": config({
      shared: { ...resource, target: { linux: "~/.shared", windows: "~/settings.json" } },
      mac: { ...resource, target: { macos: "~/.shared" } },
    }) });
    const { model } = await loadCanonicalFolder(root);
    for (const [platform, expected] of [["linux", "/home/dana/.shared"], ["macos", "/home/dana/.shared"], ["windows", "C:\\Users\\dana\\settings.json"]] as const) {
      const paths = platform === "windows" ? win32 : posix;
      const home = platform === "windows" ? "C:\\Users\\dana" : "/home/dana";
      const context = { platform, home, appData: paths.join(home, "data"), environment: () => undefined, join: paths.join };
      const projected = await Effect.runPromise(projectResources(model, context, "canonfig.jsonc"));
      expect(projected.map(({ surface }) => surface.target)).toEqual([expected]);
    }

    writeFileSync(join(root, "canonfig.jsonc"), config({
      windows: { ...resource, target: { windows: "~/.local/settings.json" } },
      portable: { ...resource, target: "~/.local" },
    }));
    await expect(loadCanonicalFolder(root)).rejects.toThrow(/overlaps.*on windows/u);
  });

  it.each([{}, { macos: "relative" }, { windows: "~/../escape" }, { win32: "~/tool.json" }])("rejects malformed target maps %j", async (target) => {
    const root = folder({ "canonfig.jsonc": config({ tool: { kind: "config", target, format: "json", keys: {} } }) });
    await expect(loadCanonicalFolder(root)).rejects.toThrow(/target/u);
  });

  it("refuses a case-only spelling of a harness directory on a Windows machine, and not on Linux", async () => {
    const root = folder({
      "canonfig.jsonc": config({ notes: { kind: "file", target: "~/.CODEX/notes.md", source: "files/notes.md" } }),
      "files/notes.md": "notes\n",
    });
    const { model } = await loadCanonicalFolder(root);
    const windows: RootContext = {
      platform: "windows",
      home: "C:\\Users\\dana",
      appData: "C:\\Users\\dana\\AppData\\Roaming",
      environment: () => undefined,
      join: (...segments) => win32.join(...segments),
    };
    const refused = await Effect.runPromise(Effect.flip(projectResources(model, windows, "canonfig.jsonc")));
    expect(refused.message).toContain("which belongs to OpenAI Codex");

    const linux: RootContext = { ...windows, platform: "linux", home: "/home/dana", appData: "/home/dana/.config", join: (...segments) => posix.join(...segments) };
    const projected = await Effect.runPromise(projectResources(model, linux, "canonfig.jsonc"));
    expect(projected.map((surface) => surface.surface.target)).toEqual(["/home/dana/.CODEX/notes.md"]);
  });
});
