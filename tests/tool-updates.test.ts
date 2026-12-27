import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { afterEach, expect, it } from "vitest";
import { renderHumanSummary } from "../src/cli/human-summary.ts";
import { linuxMachineStateLayer } from "../src/machine/linux.layer.ts";
import { assertionNamesPin, type ToolUpdateInput } from "../src/domain/recipe-versions.ts";
import { updateToolPins } from "../src/profile/tool-updates.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

type JsonFixture = Record<string, Schema.Json>;

/** A Canonical Folder whose tools are looked up in a local registry that serves `answers` by path. */
async function fixture(tools: Record<string, ReadonlyArray<JsonFixture> | { recipes: ReadonlyArray<JsonFixture>; verify: JsonFixture }>, answers: JsonFixture, onRequest: (configPath: string) => void = () => {}) {
  const home = mkdtempSync(join(tmpdir(), "canonfig-tool-updates-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const folder = join(home, ".canonfig");
  mkdirSync(folder);
  const configPath = join(folder, "canonfig.jsonc");
  const entries = Object.fromEntries(Object.entries(tools).map(([id, tool]) => [id, { executable: id, ..."recipes" in tool ? tool : { recipes: tool } }]));
  writeFileSync(configPath, `{\n  // Keep this comment.\n  "version": 1,\n  "harnesses": [],\n  "tools": ${JSON.stringify(entries, null, 4)}\n}\n`);

  const requests: string[] = [];
  const registry = createServer((request, response) => {
    const path = request.url ?? "";
    requests.push(path);
    onRequest(configPath);
    if (path === "/broken/latest") { response.statusCode = 503; response.end(); return; }
    if (path === "/moved/latest") { response.statusCode = 302; response.setHeader("Location", "/tool/latest"); response.end(); return; }
    response.statusCode = path in answers ? 200 : 404;
    response.end(JSON.stringify(answers[path] ?? {}));
  });
  registry.listen(0, "127.0.0.1");
  await once(registry, "listening");
  cleanups.push(() => registry.close());
  const address = registry.address();
  if (address === null || !(address instanceof Object)) throw new Error("The registry did not listen on a port");
  const origin = `http://127.0.0.1:${address.port}`;
  const layer = linuxMachineStateLayer({ environment: [{ name: "HOME", value: home }] });
  const run = (input: Partial<ToolUpdateInput> = {}) =>
    updateToolPins(folder, { names: [], apply: false, ...input }, { npm: origin, pypi: origin, crates: origin, homebrew: origin })
      .pipe(Effect.provide(layer));
  return { run, requests, config: () => readFileSync(configPath, "utf8") };
}

const npm = (name: string, version: string, more: JsonFixture = {}) => ({ platform: "linux", method: "npm", package: name, version, ...more });
const statuses = (report: { recipes: ReadonlyArray<{ tool: string; latest: string | null; status: string; breaking: boolean }> }) =>
  report.recipes.map(({ tool, latest, status, breaking }) => [tool, latest, status, ...(breaking ? ["breaking"] : [])]);

it("reads the newest stable version from each registry's own format", async () => {
  const { run, config } = await fixture({
    scoped: [npm("@scope/tool", "1.0.0")],
    python: [{ platform: "linux", method: "uv", package: "Some_Tool", version: "2.0" }],
    crate: [{ platform: "linux", method: "cargo", package: "ripgrep", version: "14.0.0" }],
    formula: [{ platform: "macos", method: "brew", package: "ffmpeg", version: "7.1" }],
    early: [npm("early", "0.3.1")],
    ahead: [npm("ahead", "3.0.0")],
  }, {
    "/@scope%2ftool/latest": { version: "1.4.0" },
    "/pypi/some-tool/json": { info: { version: "2.0.0" } },
    "/api/v1/crates/ripgrep": { crate: { max_stable_version: "15.0.0" } },
    "/api/formula/ffmpeg.json": { versions: { stable: "7.1" }, revision: 2 },
    "/early/latest": { version: "0.4.0" },
    "/ahead/latest": { version: "2.9.0" },
  });
  const before = config();
  const report = await Effect.runPromise(run());
  expect(statuses(report)).toEqual([
    ["scoped", "1.4.0", "outdated"],
    ["python", "2.0.0", "current"],
    ["crate", "15.0.0", "outdated", "breaking"],
    ["formula", "7.1_2", "outdated"],
    ["early", "0.4.0", "outdated", "breaking"],
    ["ahead", "2.9.0", "current"],
  ]);
  expect(report.applied).toBe(false);
  expect(config()).toBe(before);
});

// A post-release is stable, but the installer cannot order it against the pin, so it is listed for a person to check.
it("never raises a pin to a pre-release", async () => {
  const uv = (name: string) => ({ platform: "linux", method: "uv", package: name, version: "1.0.0" });
  const { run, config } = await fixture({
    beta: [npm("beta", "1.0.0")], built: [npm("built", "1.0.0")], candidate: [uv("candidate")], dev: [uv("dev")], post: [uv("post")],
  }, {
    "/beta/latest": { version: "2.0.0-beta.1" },
    "/built/latest": { version: "1.0.1+build-7" },
    "/pypi/candidate/json": { info: { version: "2.0.0rc1" } },
    "/pypi/dev/json": { info: { version: "2.0.0.dev3" } },
    "/pypi/post/json": { info: { version: "1.0.0.post1" } },
  });
  const report = await Effect.runPromise(run({ apply: true }));
  expect(statuses(report)).toEqual([
    ["beta", null, "manual"], ["built", "1.0.1+build-7", "outdated"], ["candidate", null, "manual"], ["dev", null, "manual"], ["post", "1.0.0.post1", "manual"],
  ]);
  expect(config()).not.toMatch(/beta\.1|rc1|dev3/u);
});

it("raises one tool's pin on every platform, asks once, and changes nothing else", async () => {
  const { run, requests, config } = await fixture({
    tool: [npm("tool", "1.0.0"), npm("tool", "1.0.0", { platform: "macos" }), { platform: "windows", method: "winget", package: "Vendor.Tool", version: "1.0.0" }],
    other: [npm("other", "1.0.0")],
  }, { "/tool/latest": { version: "2.0.0" }, "/other/latest": { version: "2.0.0" } });
  const before = config();
  const report = await Effect.runPromise(run({ names: ["tool"], apply: true }));
  expect(report.applied).toBe(true);
  expect(statuses(report)).toEqual([["tool", "2.0.0", "outdated", "breaking"], ["tool", "2.0.0", "outdated", "breaking"], ["tool", null, "manual"]]);
  expect(requests).toEqual(["/tool/latest"]);
  let raised = 0;
  expect(config()).toBe(before.replaceAll('"version": "1.0.0"', (pin) => raised++ < 2 ? '"version": "2.0.0"' : pin));
});

it("recognizes versions after a label without matching inside a different release", () => {
  expect(assertionNamesPin("Version:1.2.3", "1.2.3")).toBe(true);
  for (const other of ["1:1.2.3", "1.2.30", "1.2.3-rc", "Version:1:1.2.3"]) {
    expect(assertionNamesPin(other, "1.2.3")).toBe(false);
  }
});

it("warns before and after raising only pins named in the verification, without editing it", async () => {
  const { run, config } = await fixture({
    tool: {
      recipes: [
        npm("tool", "5.4.2"),
        npm("tool", "5.4.2", { platform: "windows", versionPolicy: "exact" }),
        npm("tool", "5.4.20", { platform: "macos" }),
      ],
      verify: { method: "command", command: ["tool", "--version"], expectContains: "5.4.2" },
    },
    other: {
      recipes: [npm("other", "5.4.2")],
      verify: { method: "command", command: ["other", "check"], expectContains: "private assertion 15.4.2" },
    },
  }, { "/tool/latest": { version: "7.1.2" }, "/other/latest": { version: "7.1.2" } });
  const before = config();
  const preview = await Effect.runPromise(run());
  const warning = expect.stringMatching(/verify\.expectContains.*unchanged.*before publishing/u);
  expect(preview.recipes.map(({ verificationWarning }) => verificationWarning)).toEqual([warning, warning, undefined, undefined]);
  expect(preview.recipes[1]?.status).toBe("held");
  expect(JSON.stringify(preview)).not.toContain("private assertion");
  expect(renderHumanSummary("tools.check", "", 0, preview)).toContain("verify.expectContains");
  expect(config()).toBe(before);

  const applied = await Effect.runPromise(run({ names: ["tool"], apply: true }));
  expect(applied.recipes.map(({ verificationWarning }) => verificationWarning)).toEqual([warning, warning, undefined]);
  expect(renderHumanSummary("tools.update", "", 0, applied)).toContain("before publishing");
  expect(config()).toBe(before.replace('"version": "5.4.2"', '"version": "7.1.2"')
    .replace('"version": "5.4.2"', '"version": "7.1.2"').replace('"version": "5.4.20"', '"version": "7.1.2"'));
});

it("holds exact pins until named and never raises a version whose bytes are pinned too", async () => {
  const integrity = `sha512-${"a".repeat(86)}==`;
  const { run, config } = await fixture({
    exact: [npm("exact", "1.0.0", { versionPolicy: "exact" })],
    tarball: [npm("tarball", "1.0.0", { source: { source: "https://registry.npmjs.org/tarball/-/tarball-1.0.0.tgz", integrity } })],
    download: [{ platform: "linux", method: "binary", package: "download", version: "1.0.0", source: "https://example.com/download" }],
  }, { "/exact/latest": { version: "1.1.0" }, "/tarball/latest": { version: "1.1.0" } });
  const before = config();
  const everything = await Effect.runPromise(run({ apply: true }));
  expect(statuses(everything)).toEqual([["exact", "1.1.0", "held"], ["tarball", "1.1.0", "manual"], ["download", null, "manual"]]);
  expect(everything.applied).toBe(false);
  expect(config()).toBe(before);
  const named = await Effect.runPromise(run({ names: ["exact", "tarball"], apply: true }));
  expect(statuses(named)).toEqual([["exact", "1.1.0", "outdated"], ["tarball", "1.1.0", "manual"]]);
  expect(config().match(/"version": "1\.1\.0"/gu)).toHaveLength(1);
});

it("reports a registry that did not answer as unknown and still raises the others", async () => {
  const { run, config } = await fixture({
    broken: [npm("broken", "1.0.0")], moved: [npm("moved", "1.0.0")], garbled: [npm("garbled", "1.0.0")], gone: [npm("gone", "1.0.0")], tool: [npm("tool", "1.0.0")],
  }, { "/garbled/latest": { name: "garbled" }, "/tool/latest": { version: "1.0.1" } });
  const report = await Effect.runPromise(run({ apply: true }));
  expect(statuses(report)).toEqual([
    ["broken", null, "unanswered"], ["moved", null, "unanswered"], ["garbled", null, "unanswered"], ["gone", null, "manual"], ["tool", "1.0.1", "outdated"],
  ]);
  expect(config().match(/"version": "1\.0\.1"/gu)).toHaveLength(1);
});

it("refuses an unknown tool before any request", async () => {
  const { run, requests } = await fixture({ tool: [npm("tool", "1.0.0")] }, {});
  expect(await Effect.runPromise(Effect.flip(run({ names: ["missing"] })))).toMatchObject({ _tag: "AuthoringInvalid", message: "no tool is named missing" });
  expect(requests).toEqual([]);
});

it.each(["1.0.1", "1.0.0"])("refuses a file edited while the registry answered %s", async (latest) => {
  const edited = await fixture({ tool: [npm("tool", "1.0.0")] }, { "/tool/latest": { version: latest } }, (path) => {
    writeFileSync(path, readFileSync(path, "utf8").replace("Keep this comment", "Edited by hand"));
  });
  expect(await Effect.runPromise(Effect.flip(edited.run({ apply: true })))).toMatchObject({ _tag: "AuthoringConflict" });
  expect(edited.config()).toContain('"version": "1.0.0"');
  expect(edited.config()).toContain("Edited by hand");
});
