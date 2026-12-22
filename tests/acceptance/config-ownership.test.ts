import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import { ActionId, ProfileId, ProfileRevisionId, ResourceId, RunId } from "../../src/domain/brand.ts";
import { configPathsOverlap } from "../../src/domain/config-path.ts";
import {
  normalizeMachineProfile,
  ProfileContractError,
  ProfileResourceInputSchema,
  PublishedResourceSpecSchema,
  validateMachineProfile,
  type MachineProfile,
} from "../../src/domain/profile.ts";
import { ConfigValue } from "../../src/domain/resource.ts";
import { linuxMachineStateLayer } from "../../src/machine/linux.layer.ts";
import { sha256BytesHex, sha256Hex } from "../../src/profile/profile-codec.ts";
import {
  configFailureDetail, ConfigOwnershipError, editConfigText, getConfigPath, parseConfigDocument, removeConfigPath, serializeConfigDocument,
  setConfigPath, type ConfigDocument,
} from "../../src/synchronization/config-codec.ts";
import { defaultSynchronizationExecutionLimits } from "../../src/synchronization/executor.ts";
import { planRemoved, planResource } from "../../src/synchronization/resource-plans.ts";
import { observeFollowerResource, removedResourceState, removedResourceVerification } from "../../src/synchronization/observation.ts";
import { prepareResourceAction, verifyResource, type ResourceExecutionContext } from "../../src/synchronization/resource-executors.ts";
import type { ResourcePlanningContext } from "../../src/synchronization/synchronization.types.ts";

const decode = Schema.decodeUnknownSync;
const resourceId = decode(ResourceId)("client-config");
const digest = sha256Hex("config-test");
const roots: Array<string> = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** Decode, normalize and validate one resource the way publication does. */
const profileWith = (resource: typeof ProfileResourceInputSchema.Encoded): MachineProfile => {
  const profile = normalizeMachineProfile({
    id: decode(ProfileId)("portable-config"), version: 2, name: "Portable config", groups: [],
    resources: [decode(ProfileResourceInputSchema)(resource)],
  });
  const errors = validateMachineProfile(profile);
  if (errors.length > 0) throw new ProfileContractError(errors);
  return profile;
};

const profileWithKeys = (keys: ReadonlyArray<{ readonly path: string; readonly value: ConfigValue }>) =>
  profileWith({
    id: resourceId, kind: "config", target: "~/.example/settings.json",
    spec: { kind: "config", format: "json", keys },
    verify: { method: "digest", digest },
  });

const planning = (
  desiredKeys: ReadonlyArray<string>, oldKeys: ReadonlyArray<string> = [],
): ResourcePlanningContext => ({
  resource: { id: resourceId, kind: "config", policy: "merge", target: "~/.example/settings.json", dependsOn: [], blobs: [] },
  desired: { kind: "config", format: "json", digest, keys: desiredKeys },
  observed: { state: "present", objectKind: "regular", digest, executable: false },
  platform: "linux",
  applied: { resource: resourceId, revision: "previous", digest, appliedAt: "2026-01-01T00:00:00Z",
    ownership: "ConfigKeys", kind: "config", policy: "merge", target: "~/.example/settings.json", configFormat: "json", ownedKeys: oldKeys },
});

const mcp = { command: "example-tool", args: ["--stdio"], env: { EXAMPLE_MODE: "read-only" }, enabled: true };
const hooks = [{ matcher: "Edit", hooks: [{ type: "command", command: "example-check", timeout: 30 }] }];

describe("portable recursive configuration", () => {
  it("shares nested values across folder and published resource decoding without changing arrays", () => {
    const value = { server: mcp, hooks, values: [true, 2, "third", { nested: [1, false] }] };
    expect(decode(ConfigValue)(value)).toEqual(value);
    const profile = profileWithKeys([{ path: "settings", value }]);
    expect(profile.resources[0]?.spec).toMatchObject({ keys: [{ path: "settings", value }] });
    expect(decode(PublishedResourceSpecSchema)(profile.resources[0]?.spec)).toEqual(profile.resources[0]?.spec);
  });

  it.each(["json", "toml", "yaml"] as const)("round trips complete MCP entries and hook objects through %s", (format) => {
    const document: ConfigDocument = {};
    setConfigPath(document, "mcpServers.example", mcp);
    setConfigPath(document, "hooks.PreToolUse", hooks);
    const parsed = parseConfigDocument(format, serializeConfigDocument(format, document));
    expect(getConfigPath(parsed, "mcpServers.example")).toEqual(mcp);
    expect(getConfigPath(parsed, "hooks.PreToolUse")).toEqual(hooks);
  });

  it.each([null, Number.NaN, Infinity, -Infinity])("rejects unsupported values rather than coercing %s", (value) => {
    expect(() => decode(ConfigValue)(value)).toThrow();
    expect(() => decode(ConfigValue)({ nested: [value] })).toThrow();
  });

  it.each(["__proto__", "constructor", "prototype"])("rejects reserved fields without silently dropping %s", (key) => {
    const value = JSON.parse(`{"${key}":{"polluted":true}}`);
    expect(() => decode(ConfigValue)(value)).toThrow();
    expect(() => decode(ConfigValue)({ nested: [value] })).toThrow();
  });

  it.each(["", "a..b", ".a", "a.", "a\0b", "__proto__.polluted", "constructor.prototype.polluted"])(
    "rejects invalid ownership and traversal paths: %s", (path) => {
      expect(() => profileWithKeys([{ path, value: true }])).toThrow();
      const document: ConfigDocument = {};
      expect(() => setConfigPath(document, path, true)).toThrow();
      expect(() => getConfigPath(document, path)).toThrow();
      expect(() => removeConfigPath(document, path)).toThrow();
      expect(document).toEqual({});
    },
  );

  it.each([["mcp.server", "mcp.server"], ["mcp.server", "mcp.server.command"]])(
    "rejects duplicate or overlapping authored keys %s and %s", (left, right) => {
      expect(() => profileWithKeys([{ path: left, value: mcp }, { path: right, value: "other" }])).toThrow();
    },
  );

  it("keeps distinct sibling names independent", () => {
    expect(configPathsOverlap("mcp.foo", "mcp.foobar")).toBe(false);
    expect(() => profileWithKeys([{ path: "mcp.foo", value: mcp }, { path: "mcp.foobar", value: mcp }])).not.toThrow();
  });

  it("preserves reviewed agent installation bounds when canonicalizing a profile", () => {
    const profile = profileWith({
      id: "example", kind: "tool", target: "example",
      spec: { kind: "tool", toolId: "example", recipes: [], agentInstall: {
        paths: ["~/.local/bin", "~/.local/bin", "~/.cache/example"],
        origins: ["https://example.invalid", "https://example.invalid"],
      } },
      verify: { method: "executable-present", executable: "example" },
    });
    expect(profile.resources[0]?.spec).toMatchObject({ agentInstall: {
      paths: ["~/.cache/example", "~/.local/bin"], origins: ["https://example.invalid"],
    } });
    expect(normalizeMachineProfile(profile)).toEqual(profile);
  });
});

describe("config subtree ownership", () => {
  it("keeps an old parent whose child is now declared and names it in the plan", () => {
    const [action] = planResource(planning(["mcp.server.command"], ["mcp.server"]));
    expect(action).toMatchObject({ kind: "write-config", detail: { retains: ["mcp.server"] } });
    expect(action?.detail).not.toHaveProperty("removes");
    expect(action?.detail).toHaveProperty("retentionNotice", expect.stringContaining("mcp.server"));
  });
  it("prunes an unrelated old subtree while retaining a narrowed parent", () => {
    expect(planResource(planning(["mcp.server.command"], ["mcp.server", "mcp.other"]))).toMatchObject([
      { kind: "write-config", detail: { removes: ["mcp.other"], retains: ["mcp.server"] } },
    ]);
  });
  it("blocks only this resource when its follower file does not parse", () => {
    const context = planning(["mcp.server"]);
    const [action] = planResource({
      ...context,
      observed: { state: "unverifiable", reason: "~/.example/settings.json is not valid JSON: expected a JSON value at line 3 column 8" },
    });
    expect(action).toMatchObject({ kind: "human-action", detail: { reason: expect.stringContaining("~/.example/settings.json") } });
  });
});

describe("in-place config edits", () => {
  const sets = (entries: Record<string, ConfigValue>) =>
    Object.entries(entries).map(([path, value]) => ({ path, value }));

  it.each(["child = { key = 1 }", "child.key = 1"])("prunes empty TOML tables after removing %s", (entry) => {
    const edited = editConfigText("toml", '[parent]\n' + entry + '\n[other]\nkeep = true\n', {
      removes: ["parent.child.key"], sets: [],
    });
    expect(parseConfigDocument("toml", edited)).toEqual({ other: { keep: true } });
  });

  it("removes shadowed JSONC keys when pruning their last visible parent", () => {
    const edited = editConfigText("json", '{"a":0,"keep":true,"a":{"b":1,"b":2}}', {
      removes: ["a.b"], sets: [],
    });
    expect(parseConfigDocument("json", edited)).toEqual({ keep: true });
  });

  it("edits and prunes YAML mappings through boolean, numeric and null keys", () => {
    const edited = editConfigText("yaml", "true:\n  1: old\n  null: remove\nfalse: remove\n", {
      removes: ["false"], sets: sets({ true: { "1": "new" } }),
    });
    expect(edited).toBe("true:\n  1: new\n");
  });

  it.each(["1", "true"])("edits the visible YAML key and removes shadowed forms of %s", (key) => {
    const text = `group:\n  ${key}: hidden\n  "${key}": old\nkeep: 1\n`;
    const path = "group." + key;
    const updated = editConfigText("yaml", text, { sets: sets({ [path]: "new" }) });
    expect(parseConfigDocument("yaml", updated)).toEqual({ group: { [key]: "new" }, keep: 1 });
    expect(parseConfigDocument("yaml", editConfigText("yaml", updated, { removes: [path], sets: [] })))
      .toEqual({ keep: 1 });
  });

  it("reads a commented JSON file as JSONC and keeps its comments when merging", () => {
    const text = [
      "{",
      "  // user comment: keep my theme",
      "  \"theme\": \"Dracula\", /* inline */",
      "  \"mcpServers\": {",
      "    \"local-only\": { \"command\": \"local\" },",
      "  },",
      "  \"ratio\": 1.0",
      "}",
      "",
    ].join("\n");
    expect(parseConfigDocument("json", text)).toEqual({ theme: "Dracula", mcpServers: { "local-only": { command: "local" } }, ratio: 1 });
    const edited = editConfigText("json", text, { sets: sets({ "mcpServers.docs": mcp }) });
    expect(edited).toContain("// user comment: keep my theme");
    expect(edited).toContain("/* inline */");
    expect(edited).toContain("\"ratio\": 1.0");
    expect(parseConfigDocument("json", edited)).toEqual({
      theme: "Dracula",
      mcpServers: { "local-only": { command: "local" }, docs: mcp },
      ratio: 1,
    });
    const removed = editConfigText("json", edited, { removes: ["mcpServers.docs"], sets: [] });
    expect(parseConfigDocument("json", removed)).toEqual(parseConfigDocument("json", text));
    expect(removed).toContain("// user comment: keep my theme");
  });

  it("reports the line and column of JSON it cannot parse", () => {
    expect(() => parseConfigDocument("json", "{\n  // comment\n  \"a\": }\n")).toThrow(/line 3 column 8/u);
  });

  it("parses and edits JSONC with surrogate-pair emoji in comments before trailing commas", () => {
    const text = '{ // 📚\n"theme": "local", /* 🚀 */\n}\n';
    expect(parseConfigDocument("json", text)).toEqual({ theme: "local" });
    const edited = editConfigText("json", text, { sets: sets({ model: "small" }) });
    expect(edited).toContain("// 📚");
    expect(edited).toContain("/* 🚀 */");
    expect(parseConfigDocument("json", edited)).toEqual({ theme: "local", model: "small" });
  });

  it("keeps TOML comments, float literals and unrelated values byte-exact", () => {
    const text = [
      "# Local Codex settings - keep this comment",
      "model = \"local-model\"",
      "ratio = 1.0",
      "released = 1979-05-27T07:32:00Z",
      "",
      "[mcp_servers.local_only]",
      "command = \"local-mcp\" # keep",
      "",
      "[mcp_servers.docs]",
      "command = \"old\"",
      "",
    ].join("\n");
    const edited = editConfigText("toml", text, {
      sets: sets({ "mcp_servers.docs": { command: "npx", args: ["-y"] }, ratio: 2, "canonfig.hooks": hooks }),
    });
    expect(edited).toContain("# Local Codex settings - keep this comment");
    expect(edited).toContain("command = \"local-mcp\" # keep");
    expect(edited).toContain("released = 1979-05-27T07:32:00Z");
    expect(edited).toContain("ratio = 2.0");
    expect(getConfigPath(parseConfigDocument("toml", edited), "mcp_servers.docs")).toEqual({ command: "npx", args: ["-y"] });
    expect(getConfigPath(parseConfigDocument("toml", edited), "canonfig.hooks")).toEqual(hooks);
    const removed = editConfigText("toml", edited, { removes: ["mcp_servers.docs", "canonfig.hooks"], sets: [] });
    expect(removed).toContain("command = \"local-mcp\" # keep");
    expect(parseConfigDocument("toml", removed)).not.toHaveProperty("canonfig");
  });

  it("refuses to write null into TOML instead of dropping it", () => {
    expect(() => editConfigText("toml", "a = 1\n", { sets: [{ path: "b", value: null }] }))
      .toThrow(/TOML has no null value/u);
  });

  it("keeps unowned TOML inline-table floats, dates and 64-bit integers exact when editing a sibling", () => {
    const text = 'profiles.work = { temperature = 1.0, cutoff = 2025-12-01, id = 9007199254740993 }\n';
    const edited = editConfigText("toml", text, { sets: sets({ "profiles.work.model": "small" }) });
    expect(edited).toBe('profiles.work = { temperature = 1.0, cutoff = 2025-12-01, id = 9007199254740993, model = "small" }\n');
    const updated = editConfigText("toml", edited, { sets: sets({ "profiles.work.model": "large" }) });
    expect(updated).toBe('profiles.work = { temperature = 1.0, cutoff = 2025-12-01, id = 9007199254740993, model = "large" }\n');
    const removed = editConfigText("toml", updated, { removes: ["profiles.work.model"], sets: [] });
    expect(removed).toBe(text);
    const longKey = "k".repeat(4097);
    const withLongKey = `profiles.work = { ${longKey} = 1.0, model = "old" }\n`;
    expect(editConfigText("toml", withLongKey, { sets: sets({ "profiles.work.model": "new" }) }))
      .toBe(`profiles.work = { ${longKey} = 1.0, model = "new" }\n`);
  });

  it("keeps YAML comments and anchors and quotes YAML 1.1 keywords it writes", () => {
    const text = [
      "# Hermes local config - keep this comment",
      "defaults: &defaults",
      "  timeout: 1.0 # inline",
      "server:",
      "  <<: *defaults",
      "  name: local",
      "other:",
      "  timeout: 1.0",
      "",
    ].join("\n");
    const edited = editConfigText("yaml", text, {
      sets: sets({ "hooks.flags": { yes: "yes", no_bool: "no", on: "on", date: "2001-12-14" }, "other.timeout": 3 }),
    });
    expect(edited).toContain("# Hermes local config - keep this comment");
    expect(edited).toContain("defaults: &defaults");
    expect(edited).toContain("<<: *defaults");
    expect(edited).toContain("timeout: 1.0 # inline");
    expect(edited).toContain("timeout: 3.0");
    expect(edited).toContain("\"yes\": \"yes\"");
    expect(edited).toContain("no_bool: \"no\"");
    expect(edited).toContain("\"on\": \"on\"");
    expect(edited).toContain("date: \"2001-12-14\"");
    expect(serializeConfigDocument("yaml", { off: "off" })).toBe("\"off\": \"off\"\n");
  });

  it("keeps unowned 64-bit YAML integers exact and allows owned large numbers", () => {
    const text = "chat_id: 9007199254740993\nratio: 1.5\n";
    const large = 1000000000000000100;
    const edited = editConfigText("yaml", text, {
      sets: sets({
        model: "small",
        limit: 9007199254740992,
        big: large,
        nested: { list: [large, 1e21] },
        ratio: large,
      }),
    });
    expect(edited).toContain("chat_id: 9007199254740993\n");
    expect(edited).toContain("limit: 9007199254740992\n");
    expect(edited).toContain("big: 1000000000000000100\n");
    expect(edited).toContain("ratio: 1000000000000000100\n");
    expect(editConfigText("yaml", edited, {
      sets: sets({ limit: 9007199254740992, big: large, nested: { list: [large, 1e21] }, ratio: large }),
    })).toBe(edited);
    const removed = editConfigText("yaml", edited, { removes: ["model", "limit", "big", "nested", "ratio"], sets: [] });
    expect(removed).toBe("chat_id: 9007199254740993\n");
  });

  it("fails rather than change a YAML alias that shares an owned value", () => {
    const text = "defaults: &defaults\n  timeout: 1\nserver: *defaults\n";
    expect(() => editConfigText("yaml", text, { sets: sets({ "defaults.timeout": 2 }) }))
      .toThrow(/without changing values outside the owned keys/u);
  });

  it("names the authored path when replacing an anchored null would change an unowned alias", () => {
    const text = "users:\n  operator: &login null\nlocal: *login\n";
    const attempt = () => editConfigText("yaml", text, { sets: sets({ "users.operator.login": "private-value" }) });
    expect(attempt).toThrow(ConfigOwnershipError);
    try {
      attempt();
    } catch (error) {
      if (!(error instanceof ConfigOwnershipError)) throw error;
      const diagnostic = configFailureDetail(true, error);
      expect(diagnostic).toContain("users.operator.login");
      expect(diagnostic).not.toContain("private-value");
    }
  });

  it("replaces a null JSON parent while keeping neighboring text", () => {
    const text = '{ "users": { "operator": null /* login */, "other": true } }';
    const edit = { sets: sets({ "users.operator.login": "local" }) };
    const written = editConfigText("json", text, edit);
    expect(written).toBe('{ "users": { "operator": {"login":"local"} /* login */, "other": true } }');
    expect(editConfigText("json", written, edit)).toBe(written);
    expect(() => editConfigText("json", '{"users":{"operator":false}}', edit)).toThrow(/non-object/u);
    expect(() => editConfigText("yaml", "users:\n  operator: []\n", edit)).toThrow(/non-object/u);
  });

  it("addresses a literal dotted key with an escaped path", () => {
    const document: ConfigDocument = {};
    setConfigPath(document, "amp\\.mcpServers.docs", "x");
    expect(document).toEqual({ "amp.mcpServers": { docs: "x" } });
    expect(configPathsOverlap("amp\\.mcpServers", "amp.mcpServers")).toBe(false);
    expect(() => profileWithKeys([{ path: "amp\\mcpServers", value: true }])).toThrow();
    expect(parseConfigDocument("toml", editConfigText("toml", "", { sets: sets({ "amp\\.mcpServers.docs": "x" }) })))
      .toEqual({ "amp.mcpServers": { docs: "x" } });
  });
});

describe.runIf(process.platform === "linux")("native config ownership transitions", () => {
  it.each([
    { oldKey: "mcp.server.command", newKey: "mcp.server", newValue: mcp },
    { oldKey: "mcp.server", newKey: "mcp.server.command", newValue: "new-command" },
  ])("prunes $oldKey before writing $newKey idempotently", async ({ oldKey, newKey, newValue }) => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-config-transition-"));
    roots.push(root);
    const home = join(root, "home");
    mkdirSync(home);
    const target = join(home, "settings.json");
    const original = JSON.stringify({ mcp: { server: { command: "old", obsolete: true }, local: { url: "local" } }, theme: "local-theme" });
    writeFileSync(target, original);
    const desired: ConfigDocument = {};
    setConfigPath(desired, newKey, newValue);
    const content = new TextEncoder().encode(serializeConfigDocument("json", desired));
    const artifactDigest = sha256BytesHex(content);
    const context: ResourceExecutionContext = {
      run: decode(RunId)("config-transition"),
      action: { id: decode(ActionId)("config-write"), resource: resourceId, kind: "write-config", before: [],
        detail: { kind: "write-config", target, keys: [newKey], removes: [oldKey] } },
      resource: { id: resourceId, kind: "config", policy: "merge", target, dependsOn: [], blobs: [] },
      desired: { kind: "config", format: "json", digest: artifactDigest, keys: [newKey] },
      verification: { method: "digest", digest: artifactDigest },
      artifacts: new Map([[artifactDigest, { digest: artifactDigest, content }]]),
      limits: defaultSynchronizationExecutionLimits,
    };
    const layer = linuxMachineStateLayer({ environment: [{ name: "HOME", value: home }], credentialDirectory: join(root, "credentials") });
    await Effect.runPromise(Effect.gen(function*() {
      const prepared = yield* prepareResourceAction(context);
      yield* prepared.execute;
      const result = parseConfigDocument("json", readFileSync(target, "utf8"));
      expect(getConfigPath(result, newKey)).toEqual(newValue);
      expect(getConfigPath(result, "mcp.local")).toEqual({ url: "local" });
      expect(result.theme).toBe("local-theme");
      const once = readFileSync(target, "utf8");
      const again = yield* prepareResourceAction({ ...context, run: decode(RunId)("config-transition-again"), action: { ...context.action, detail: { kind: "write-config", target, keys: [newKey] } } });
      yield* again.execute;
      expect(readFileSync(target, "utf8")).toBe(once);
    }).pipe(Effect.provide(layer)));
  });
});

describe("config files that hold resolved secrets", () => {
  const secret = "synthetic-config-secret-7f3a";
  const secretPlanning = (mode: number, applied: boolean): ResourcePlanningContext => {
    const base = planning(["auth.token"], ["auth.token"]);
    return {
      ...base,
      desired: { kind: "config", format: "json", digest, keys: ["auth.token"], holdsSecrets: true },
      observed: { state: "present", objectKind: "regular", digest, executable: false, mode, appliedKeysDigest: digest },
      applied: applied ? base.applied : undefined,
    };
  };

  it("rewrites a matching file whose mode is no longer owner-only, and adopts one once", () => {
    expect(planResource(secretPlanning(0o600, true))).toMatchObject([{ kind: "no-op" }]);
    expect(planResource(secretPlanning(0o644, true))).toMatchObject([{ kind: "write-config", detail: { keys: ["auth.token"] } }]);
    // Before Canonfig owns the file it writes it once, even when the values already match.
    expect(planResource(secretPlanning(0o600, false))).toMatchObject([{ kind: "write-config" }]);
  });

  it.runIf(process.platform === "linux")("writes owner-only, verifies the mode, and withholds parser text that could quote the secret", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-config-secret-"));
    roots.push(root);
    const home = join(root, "home");
    mkdirSync(home);
    const target = join(home, "credentials.yaml");
    writeFileSync(target, "theme: dark\n", { mode: 0o644 });
    const content = new TextEncoder().encode(serializeConfigDocument("yaml", { auth: { token: secret } }));
    const artifactDigest = sha256BytesHex(content);
    const context: ResourceExecutionContext = {
      run: decode(RunId)("config-secret"),
      action: { id: decode(ActionId)("config-secret-write"), resource: resourceId, kind: "write-config", before: [],
        detail: { kind: "write-config", target, keys: ["auth.token"] } },
      resource: { id: resourceId, kind: "config", policy: "merge", target, dependsOn: [], blobs: [] },
      desired: { kind: "config", format: "yaml", digest: artifactDigest, keys: ["auth.token"], holdsSecrets: true },
      verification: { method: "digest", digest: artifactDigest },
      artifacts: new Map([[artifactDigest, { digest: artifactDigest, content }]]),
      limits: defaultSynchronizationExecutionLimits,
    };
    const layer = linuxMachineStateLayer({ environment: [{ name: "HOME", value: home }], credentialDirectory: join(root, "credentials") });
    await Effect.runPromise(Effect.gen(function*() {
      const prepared = yield* prepareResourceAction(context);
      yield* prepared.execute;
      expect(parseConfigDocument("yaml", readFileSync(target, "utf8"))).toEqual({ theme: "dark", auth: { token: secret } });
      expect(statSync(target).mode & 0o777).toBe(0o600);
      expect(yield* verifyResource(context)).toEqual({ passed: true, method: "config-keys+permissions" });
      chmodSync(target, 0o644);
      expect(yield* verifyResource(context)).toMatchObject({ passed: false });

      // A broken file that holds the secret: neither observation nor the merge may quote it.
      writeFileSync(target, `auth: ${secret}\n  token: [\n`);
      const observed = yield* observeFollowerResource({ resource: { ...context.resource, id: resourceId } }, context.desired, context.verification);
      expect(observed).toMatchObject({ state: "unverifiable", reason: expect.stringContaining("is not valid YAML") });
      expect(JSON.stringify(observed)).not.toContain(secret);
      const merge = yield* Effect.flip(prepareResourceAction({ ...context, run: decode(RunId)("config-secret-broken") }));
      expect(merge.message).toContain("withheld because the file holds shared secrets");
      expect(merge.message).not.toContain(secret);
    }).pipe(Effect.provide(layer)));
  });

  it.runIf(process.platform !== "win32").each([
    {
      format: "json" as const,
      extension: "json",
      desiredDoc: { a: { x: 1 }, b: "two" },
      matchingOnDisk: '{\n  "b": "two",\n  "a": { "x": 1 }\n}\n',
      extraTopLevelOnDisk: '{\n  "a": { "x": 1 },\n  "b": "two",\n  "unmanaged": true\n}\n',
      extraNestedOnDisk: '{\n  "a": { "x": 1, "extra": 9 },\n  "b": "two"\n}\n',
    },
    {
      format: "toml" as const,
      extension: "toml",
      desiredDoc: { a: { x: 1 }, b: "two" },
      matchingOnDisk: 'b = "two"\n\n[a]\nx = 1\n',
      extraTopLevelOnDisk: 'b = "two"\nunmanaged = true\n\n[a]\nx = 1\n',
      extraNestedOnDisk: 'b = "two"\n\n[a]\nx = 1\nextra = 9\n',
    },
    {
      format: "yaml" as const,
      extension: "yaml",
      desiredDoc: { a: { x: 1 }, b: "two" },
      matchingOnDisk: 'b: two\na:\n  x: 1\n',
      extraTopLevelOnDisk: 'a:\n  x: 1\nb: two\nunmanaged: true\n',
      extraNestedOnDisk: 'a:\n  x: 1\n  extra: 9\nb: two\n',
    },
  ])("detects extra unmanaged $format keys under policy replace on apply and retirement while preserving merge semantics", async (fixtureCase) => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-config-replace-"));
    roots.push(root);
    const home = join(root, "home");
    mkdirSync(home);
    const target = join(home, "settings." + fixtureCase.extension);
    const desiredBytes = new TextEncoder().encode(serializeConfigDocument(fixtureCase.format, fixtureCase.desiredDoc));
    const desiredDigest = sha256BytesHex(desiredBytes);
    const desired = {
      kind: "config" as const,
      format: fixtureCase.format,
      digest: desiredDigest,
      keys: ["a.x", "b"],
    };
    const verification = { method: "digest" as const, digest: desiredDigest };
    const replaceResource = {
      id: resourceId,
      kind: "config" as const,
      policy: "replace" as const,
      target,
      dependsOn: [],
      blobs: [],
    };
    const mergeResource = { ...replaceResource, policy: "merge" as const };
    const appliedReplace = {
      resource: resourceId,
      revision: decode(ProfileRevisionId)("rev-1"),
      digest: desiredDigest,
      appliedAt: "2026-08-15T12:00:00Z",
      ownership: "ConfigKeys" as const,
      kind: "config" as const,
      policy: "replace" as const,
      target,
      configFormat: fixtureCase.format,
      ownedKeys: ["a.x", "b"],
    };
    const layer = linuxMachineStateLayer({
      environment: [{ name: "HOME", value: home }],
      credentialDirectory: join(root, "credentials"),
    });

    await Effect.runPromise(Effect.gen(function*() {
      writeFileSync(target, fixtureCase.matchingOnDisk);
      const exactObserved = yield* observeFollowerResource({ resource: replaceResource }, desired, verification, appliedReplace);
      expect(exactObserved).toMatchObject({ state: "present", digest: desiredDigest });
      expect(planResource({ resource: replaceResource, desired, observed: exactObserved, applied: appliedReplace, platform: "linux" }))
        .toMatchObject([{ kind: "no-op" }]);
      const removed = removedResourceState(appliedReplace)!;
      const exactRetiredObserved = yield* observeFollowerResource(
        { resource: removed.resource },
        removed.desired,
        removedResourceVerification(appliedReplace, removed.desired),
        appliedReplace,
      );
      expect(planRemoved({ resource: removed.resource, desired: removed.desired, observed: exactRetiredObserved, applied: appliedReplace, platform: "linux" }))
        .toMatchObject([{ kind: "remove-resource", detail: { target, keys: [] } }]);

      for (const extraContent of [fixtureCase.extraTopLevelOnDisk, fixtureCase.extraNestedOnDisk]) {
        writeFileSync(target, extraContent);
        const replaceObserved = yield* observeFollowerResource({ resource: replaceResource }, desired, verification, appliedReplace);
        expect(replaceObserved.state).toBe("present");
        if (replaceObserved.state === "present") {
          expect(replaceObserved.digest).not.toBe(desiredDigest);
        }
        expect(planResource({ resource: replaceResource, desired, observed: replaceObserved, applied: appliedReplace, platform: "linux" }))
          .toMatchObject([{ kind: "write-file", detail: { target, digest: desiredDigest } }]);

        const retiredObserved = yield* observeFollowerResource(
          { resource: removed.resource },
          removed.desired,
          removedResourceVerification(appliedReplace, removed.desired),
          appliedReplace,
        );
        expect(planRemoved({ resource: removed.resource, desired: removed.desired, observed: retiredObserved, applied: appliedReplace, platform: "linux" }))
          .toEqual([]);

        const mergeObserved = yield* observeFollowerResource({ resource: mergeResource }, desired, verification);
        expect(mergeObserved).toMatchObject({ state: "present", digest: desiredDigest });
        expect(planResource({ resource: mergeResource, desired, observed: mergeObserved, platform: "linux" }))
          .toMatchObject([{ kind: "no-op" }]);
      }
    }).pipe(Effect.provide(layer)));
  });
});
