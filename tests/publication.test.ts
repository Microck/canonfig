import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { Effect, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import { ResourceId, SourceSignature } from "../src/domain/brand.ts";
import type { ProfileResourceInput, ProfileRevision } from "../src/domain/profile.ts";
import type { ConfigValue } from "../src/domain/resource.ts";
import { sourceTextEnd } from "../src/domain/text-composition.ts";
import { InvalidPublicationInputError, PublicationSourceError } from "../src/profile/profile-catalog.errors.ts";
import { publicationCredentialIssue } from "../src/profile/publication-credentials.ts";
import { compileFolder, previewPublication, makePublication, type ProfileRevisionSigner } from "../src/profile/publication.ts";
import { StateRepository } from "../src/state/state-repository.service.ts";
import { linuxMachineStateLayer } from "../src/machine/linux.layer.ts";
import { readAuthoringItems } from "../src/projection/authoring.ts";
import { stateRepositoryLayer } from "../src/state/state-repository.layer.ts";
import { loadCanonicalFolder } from "../src/projection/folder.ts";

/**
 * `canonfig source publish` compiles the Canonical Folder. Every case builds
 * a real folder on disk, signs with a real Ed25519 key and stores into real
 * SQLite; nothing is mocked.
 */

const temporaryDirectories: Array<string> = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const write = (path: string, content: string | Buffer, mode?: number) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  if (mode !== undefined) chmodSync(path, mode);
};

interface Workspace {
  readonly directory: string;
  /** The Source's `~/.canonfig/`. */
  readonly folder: string;
  readonly database: string;
}

/** The Source's canonfig.jsonc: one item of every kind. */
const baseConfig = {
  profile: { id: "workstation", name: "Workstation" },
  harnesses: ["claude-code", "codex"],
  mcp: {
    docs: { transport: "streamable-http", url: "https://example.invalid/mcp", headers: { Authorization: { fromEnv: "DOCS_MCP_TOKEN" } } },
    git: { transport: "stdio", command: "uvx", args: ["mcp-server-git"], requires: ["tools/uv"] },
  },
  hooks: [{ id: "format", event: "after_tool", run: ["hooks/format.sh"], timeoutMs: 5000 }],
  settings: { codex: { model_reasoning_effort: "high" } },
  tools: {
    uv: {
      executable: "uv",
      recipes: [{ platform: "linux", method: "uv", package: "uv", version: "0.4.0" }],
    },
  },
  credentials: { "docs-token": { reference: "DOCS_MCP_TOKEN" } },
  groups: { work: ["mcp/docs", "skills/deploy"] },
  scheduleDefault: "daily@09:00",
  local: { appendLocal: ["skills"] },
} satisfies Readonly<Record<string, ConfigValue>>;

/** A Source's `~/.canonfig/` with the base config plus `config`, its files, and its state database. */
const workspace = (config: Readonly<Record<string, ConfigValue>> = {}): Workspace => {
  const directory = mkdtempSync(join(tmpdir(), "canonfig-publication-"));
  temporaryDirectories.push(directory);
  const folder = join(directory, ".canonfig");
  writeConfig(folder, { ...baseConfig, ...config });
  write(join(folder, "AGENTS.md"), "# Global instructions\n");
  write(join(folder, "rules", "style.md"), "---\ndescription: Style\n---\nUse two spaces.\n");
  write(join(folder, "skills", "deploy", "SKILL.md"), "---\nname: deploy\ndescription: Deploy\n---\nRun scripts/run.sh.\n");
  write(join(folder, "skills", "deploy", "scripts", "run.sh"), "#!/bin/sh\necho deploy\n", 0o755);
  write(join(folder, "agents", "reviewer.md"), "---\ndescription: Reviews\n---\nReview.\n");
  write(join(folder, "commands", "ship.md"), "---\ndescription: Ship\n---\nShip it.\n");
  write(join(folder, "hooks", "format.sh"), "#!/bin/sh\nexit 0\n", 0o755);
  return { directory, folder, database: join(directory, "state.sqlite") };
};

/** Write canonfig.jsonc; an undefined entry is left out, as JSON.stringify drops it. */
const writeConfig = (folder: string, config: Readonly<Record<string, ConfigValue | undefined>>) =>
  write(join(folder, "canonfig.jsonc"), `// Source folder\n${JSON.stringify({ version: 1, ...config }, undefined, 2)}\n`);

const makeSigner = () => {
  const keys = generateKeyPairSync("ed25519");
  const calls = { signed: 0, verified: 0 };
  const signer: ProfileRevisionSigner = {
    keyId: "test-source-key",
    sign: (payload) => Effect.sync(() => {
      calls.signed += 1;
      return Schema.decodeUnknownSync(SourceSignature)(
        `ed25519:${sign(null, Buffer.from(payload), keys.privateKey).toString("base64url")}`,
      );
    }),
    verify: (payload, signature) => Effect.sync(() => {
      calls.verified += 1;
      return verify(null, Buffer.from(payload), keys.publicKey, Buffer.from(signature.slice("ed25519:".length), "base64url"));
    }),
  };
  return { signer, calls };
};

const publishAt = (
  fixture: Workspace,
  signer: ProfileRevisionSigner,
  publishedAt = "2026-11-03T12:00:00Z",
): Promise<ProfileRevision> =>
  Effect.runPromise(Effect.gen(function*() {
    const repository = yield* StateRepository;
    return yield* makePublication(signer, repository).publish({ folder: fixture.folder, reviewer: "reviewer@example.test", publishedAt });
  }).pipe(Effect.provide(stateRepositoryLayer(fixture.database))));

const publishFailure = (fixture: Workspace, signer: ProfileRevisionSigner) =>
  Effect.runPromise(Effect.gen(function*() {
    const repository = yield* StateRepository;
    return yield* Effect.flip(makePublication(signer, repository).publish({ folder: fixture.folder, reviewer: "reviewer@example.test", publishedAt: "2026-11-03T12:00:00Z" }));
  }).pipe(Effect.provide(stateRepositoryLayer(fixture.database))));

/** Rows publication would have written; a refused publish leaves all of them empty. */
const persisted = (database: string) => {
  const connection = new DatabaseSync(database);
  try {
    return connection.prepare(`
      SELECT
        (SELECT COUNT(*) FROM profile_revisions) AS revisions,
        (SELECT COUNT(*) FROM revision_blobs) AS blobs,
        (SELECT COUNT(*) FROM revision_approvals) AS approvals
    `).get();
  } finally {
    connection.close();
  }
};

const resourceOf = (revision: ProfileRevision, id: string) => revision.resources.find((resource) => resource.id === id);

describe("publishing the Canonical Folder", () => {
  it("publishes shared-secret references without reading machine secret values", async () => {
    const fixture = workspace({
      mcp: { ...baseConfig.mcp, github: { transport: "streamable-http", url: "https://example.invalid/mcp", headers: { Authorization: { fromSecret: "github.token" } } } },
    });
    const privateValue = "private-credential-not-for-publication";
    write(join(fixture.folder, "secrets.json"), privateValue);
    write(join(fixture.folder, "credentials", "github"), privateValue);
    const revision = await publishAt(fixture, makeSigner().signer);
    expect(resourceOf(revision, "mcp:github")?.spec).toMatchObject({
      kind: "config", keys: [{ path: "mcp.github", value: {
        transport: "streamable-http", url: "https://example.invalid/mcp",
        headers: { Authorization: { fromSecret: "github.token" } },
      } }],
    });
    expect(JSON.stringify(revision)).not.toContain(privateValue);
    expect(revision.resources.some((resource) => resource.target.includes("credentials"))).toBe(false);
  });

  it("signs one resource per item, with groups, schedule and the folder-wide items", async () => {
    const fixture = workspace();
    const signing = makeSigner();
    const revision = await publishAt(fixture, signing.signer);

    expect(revision.profileId).toBe("workstation");
    expect(revision.sequence).toBe(1);
    expect(revision.resources.map((resource) => resource.id).sort()).toEqual([
      "agents:reviewer",
      "commands:ship",
      "credentials:docs-token",
      "harnesses",
      "hook-scripts:format.sh",
      "hooks:format",
      "instructions",
      "local-policy",
      "mcp:docs",
      "mcp:git",
      "rules:style",
      "settings:codex",
      "skills:deploy",
      "tools:uv",
    ]);
    expect(resourceOf(revision, "instructions")).toMatchObject({ kind: "file", target: "AGENTS.md" });
    expect(resourceOf(revision, "skills:deploy")).toMatchObject({ kind: "skill", target: "skills/deploy", groups: ["work"] });
    expect(resourceOf(revision, "mcp:docs")).toMatchObject({ kind: "config", target: "canonfig.jsonc#mcp.docs", groups: ["work"] });
    expect(resourceOf(revision, "mcp:git")).toMatchObject({ dependsOn: ["tools:uv"] });
    expect(resourceOf(revision, "mcp:git")?.groups).toBeUndefined();
    expect(resourceOf(revision, "hooks:format")).toMatchObject({ dependsOn: ["hook-scripts:format.sh"] });
    expect(resourceOf(revision, "hook-scripts:format.sh")?.spec).toMatchObject({ kind: "file", executable: true });
    expect(resourceOf(revision, "tools:uv")).toMatchObject({ kind: "tool", target: "uv" });
    expect(resourceOf(revision, "credentials:docs-token")).toMatchObject({ kind: "credential", target: "DOCS_MCP_TOKEN" });
    expect(revision.groups).toEqual([{ name: "work" }]);
    expect(revision.scheduleDefault).toEqual({ type: "daily", at: "09:00", timezone: "local" });
    expect(signing.calls).toEqual({ signed: 1, verified: 1 });
  });

  it("requires current plugin review and signs grouped payloads with executable intent and tool dependencies", async () => {
    const fixture = workspace({ groups: { work: ["plugins/review-proof"] } });
    const signing = makeSigner();
    const root = join(fixture.folder, "plugins", "review-proof");
    const declaration = { version: 1, variants: [{
      id: "linux", harness: "oh-my-pi", platforms: ["linux"], directory: "package",
      entry: "index.mjs", requires: ["tools/uv"],
    }] };
    write(join(root, "plugin.jsonc"), JSON.stringify(declaration));
    write(join(root, "package", "package.json"), '{"name":"review-proof"}');
    write(join(root, "package", "index.mjs"), "export default function () {}\n");
    write(join(root, "package", "check.sh"), "#!/bin/sh\necho reviewed\n", 0o755);

    expect((await publishFailure(fixture, signing.signer)).message).toContain("needs review of digest");
    expect(signing.calls.signed).toBe(0);
    expect(persisted(fixture.database)).toMatchObject({ revisions: 0, blobs: 0, approvals: 0 });
    const [plugin] = (await loadCanonicalFolder(fixture.folder)).model.plugins;
    write(join(root, "plugin.jsonc"), JSON.stringify({ ...declaration, review: { reviewer: "fixture", digest: plugin!.digest } }));

    const revision = await publishAt(fixture, signing.signer);
    const payloads = revision.resources.filter((resource) => resource.id.startsWith("plugin-files:review-proof:"));
    expect(payloads.map((resource) => resource.target).sort()).toEqual([
      "plugins/review-proof/package/check.sh", "plugins/review-proof/package/index.mjs", "plugins/review-proof/package/package.json",
    ]);
    expect(payloads.every((resource) => resource.groups?.includes("work"))).toBe(true);
    expect(payloads.find((resource) => resource.target.endsWith("check.sh"))?.spec).toMatchObject({ kind: "file", executable: true });
    expect(resourceOf(revision, "plugins:review-proof")).toMatchObject({ groups: ["work"], dependsOn: expect.arrayContaining(["tools:uv", ...payloads.map((resource) => resource.id)]) });
    expect(signing.calls).toEqual({ signed: 1, verified: 1 });

    write(join(root, "package", "index.mjs"), "export default function () { throw Error('changed'); }\n");
    expect((await publishFailure(fixture, signing.signer)).message).toContain("needs review of digest");
    expect(signing.calls.signed).toBe(1);
  });

  it("publishes managed trees without Python caches or Finder metadata", async () => {
    const fixture = workspace({ resources: {
      notes: { kind: "directory", target: "~/notes", source: "files/notes" },
      bytecode: { kind: "file", target: "~/helper.pyc", source: "files/helper.pyc" },
    } });
    write(join(fixture.folder, "files", "notes", "readme.md"), "Keep this.\n");
    write(join(fixture.folder, "files", "helper.pyc"), "explicit file");
    for (const path of [
      "skills/__pycache__/helper.pyc", "skills/.DS_Store", "skills/deploy/.DS_Store", "skills/deploy/scripts/helper.pyo",
      "skills/deploy/scripts/__pycache__/helper.cpython-312.pyc", "agents/.DS_Store",
      "files/notes/.DS_Store", "files/notes/helpers/__pycache__/helper.pyc", "files/notes/helper.pyc",
    ]) write(join(fixture.folder, path), "generated");

    const revision = await publishAt(fixture, makeSigner().signer);
    expect(resourceOf(revision, "skills:deploy")?.spec).toMatchObject({
      files: [{ path: "SKILL.md" }, { path: "scripts/run.sh" }],
    });
    expect(revision.resources.filter(({ id }) => id.startsWith("files:")).map(({ target }) => target))
      .toEqual(["files/helper.pyc", "files/notes/readme.md"]);
    expect(resourceOf(revision, "agents:reviewer")).toBeDefined();
  });

  it("does not infer execute intent from a disabled-only hook", async () => {
    const fixture = workspace({
      hooks: [{ id: "format", event: "after_tool", run: ["hooks/format.sh"], enabled: false }],
    });
    chmodSync(join(fixture.folder, "hooks", "format.sh"), 0o600);
    const revision = await publishAt(fixture, makeSigner().signer);
    expect(resourceOf(revision, "hook-scripts:format.sh")?.spec)
      .toMatchObject({ kind: "file", executable: false });
  });

  it("publishes hooks with their authored positions, whatever their ids sort to", async () => {
    const fixture = workspace({
      hooks: [
        { id: "zeta", event: "after_tool", run: ["hooks/format.sh"] },
        { id: "alpha", event: "after_tool", run: ["hooks/format.sh"] },
      ],
    });
    const revision = await publishAt(fixture, makeSigner().signer);
    const position = (id: string) => {
      const spec = resourceOf(revision, `hooks:${id}`)?.spec;
      return spec?.kind === "config" ? spec.keys[0]?.value : undefined;
    };
    expect(position("zeta")).toMatchObject({ position: 0, hook: { id: "zeta" } });
    expect(position("alpha")).toMatchObject({ position: 1, hook: { id: "alpha" } });
  });

  it("never publishes what lies outside the authoring allowlist", async () => {
    const fixture = workspace();
    const secret = "machine-local-only-bytes";
    write(join(fixture.folder, "notes.txt"), secret);
    write(join(fixture.folder, "setup.json"), secret);
    write(join(fixture.folder, "installers", "npm.json"), secret);
    write(join(fixture.folder, ".backups", "2026", "manifest.json"), secret);
    write(join(fixture.folder, "local", "skills", "mine", "SKILL.md"), `---\nname: mine\ndescription: ${secret}\n---\n`);
    const revision = await publishAt(fixture, makeSigner().signer);

    expect(revision.canonicalBytes).not.toContain(secret);
    expect(revision.canonicalBytes).not.toContain("notes.txt");
    expect(revision.resources.some((resource) => resource.id.includes("mine"))).toBe(false);
  });

  it.each([
    ["an undeclared canonfig.jsonc key", (folder: string) => writeConfig(folder, { ...baseConfig, extra: true }), "extra"],
    ["a file in rules/ that is not a document", (folder: string) => write(join(folder, "rules", "notes.txt"), "x"), "only <id>.md documents"],
    ["a hook script no hook runs", (folder: string) => write(join(folder, "hooks", "orphan.sh"), "#!/bin/sh\n", 0o755), "is not run by any hook"],
    ["a group naming an undeclared item", (folder: string) => writeConfig(folder, { ...baseConfig, groups: { work: ["skills/missing"] } }), "skills/missing"],
    ["a folder without a profile", (folder: string) => writeConfig(folder, { ...baseConfig, profile: undefined }), "\"profile\""],
  ] as const)("refuses %s before signing", async (_name, change, message) => {
    const fixture = workspace();
    change(fixture.folder);
    const signing = makeSigner();
    const failure = await publishFailure(fixture, signing.signer);
    expect(failure).toBeInstanceOf(InvalidPublicationInputError);
    if (failure instanceof InvalidPublicationInputError) expect(failure.reason).toContain(message);
    expect(signing.calls.signed).toBe(0);
    expect(persisted(fixture.database)).toEqual({ revisions: 0, blobs: 0, approvals: 0 });
  });

  it.skipIf(process.platform === "win32").each([
    ["the instructions", "AGENTS.md"],
    ["a skill file", "skills/deploy/scripts/run.sh"],
    ["a hook script", "hooks/format.sh"],
  ])("refuses %s linked to a file outside the folder", async (_name, path) => {
    const fixture = workspace();
    const outside = join(fixture.directory, "outside-secret.txt");
    write(outside, "outside the Canonical Folder");
    rmSync(join(fixture.folder, path));
    symlinkSync(outside, join(fixture.folder, path));
    const signing = makeSigner();
    const failure = await publishFailure(fixture, signing.signer);
    expect([InvalidPublicationInputError, PublicationSourceError].some((type) => failure instanceof type)).toBe(true);
    expect(String(failure.message)).toMatch(/link|outside/u);
    expect(signing.calls.signed).toBe(0);
    expect(persisted(fixture.database)).toEqual({ revisions: 0, blobs: 0, approvals: 0 });
  });

  // A follower maps `files:a:b.txt` back to files/a/b.txt and refuses a
  // segment of only dots, so either name would fail every follower's sync.
  // Windows cannot create these names.
  it.skipIf(process.platform === "win32").each([
    ["a ':' in a file name", "a:b.txt"],
    ["a segment of only dots", ".../b.txt"],
  ])("refuses %s under files/ before signing", async (_name, path) => {
    const fixture = workspace({ resources: { notes: { kind: "directory", target: "~/notes", source: "files/notes" } } });
    write(join(fixture.folder, "files", "notes", ...path.split("/")), "x\n");
    const signing = makeSigner();
    const failure = await publishFailure(fixture, signing.signer);
    expect(failure).toBeInstanceOf(InvalidPublicationInputError);
    if (failure instanceof InvalidPublicationInputError) expect(failure.reason).toContain(`files/notes/${path} needs path segments`);
    expect(signing.calls.signed).toBe(0);
    expect(persisted(fixture.database)).toEqual({ revisions: 0, blobs: 0, approvals: 0 });
  });

  it.each([
    ["a separate password argument", { mcp: { tool: { transport: "stdio", command: "tool", args: ["--password", "publication-disposable-value"] } } }],
    ["an equals token argument", { mcp: { tool: { transport: "stdio", command: "tool", args: ["--api-token=publication-disposable-value"] } } }],
    ["URL user information", { mcp: { remote: { transport: "streamable-http", url: "https://operator:publication-disposable-value@example.test/mcp" } } }],
    ["a URL secret query", { mcp: { remote: { transport: "streamable-http", url: "https://example.test/mcp?api_key=publication-disposable-value" } } }],
    ["an authorization header", { mcp: { remote: { transport: "streamable-http", url: "https://example.test/mcp", headers: { Authorization: "Bearer publication-disposable-value" } } } }],
    ["a literal environment entry", { mcp: { tool: { transport: "stdio", command: "tool", env: { API_TOKEN: "publication-disposable-value" } } } }],
    ["a credential-named setting", { settings: { codex: { api_key: "publication-disposable-value" } } }],
    ["a nested credential field", { settings: { codex: { authentication: { clientSecret: "publication-disposable-value" } } } }],
  ] as const)("rejects %s before signing or storing anything", async (_name, items) => {
    const fixture = workspace();
    writeConfig(fixture.folder, { profile: { id: "workstation", name: "W" }, harnesses: ["codex"], ...items });
    rmSync(join(fixture.folder, "hooks"), { recursive: true });
    const signing = makeSigner();
    const failure = await publishFailure(fixture, signing.signer);
    expect(failure).toBeInstanceOf(InvalidPublicationInputError);
    expect(String(failure.message)).toContain("literal credential");
    expect(String(failure.message)).not.toContain("publication-disposable-value");
    expect(signing.calls).toEqual({ signed: 0, verified: 0 });
    expect(persisted(fixture.database)).toEqual({ revisions: 0, blobs: 0, approvals: 0 });
  });

  it("judges credentials by value, not by an item named like one", async () => {
    // An MCP server or hook called `api-key` is a name; its values are
    // environment references, so it publishes.
    const fixture = workspace({
      mcp: { "api-key": { transport: "streamable-http", url: "https://example.invalid/mcp", headers: { Authorization: { fromEnv: "API_KEY" } } } },
      hooks: [{ id: "api-token", event: "after_tool", run: ["hooks/format.sh"] }],
      groups: {},
    });
    const revision = await publishAt(fixture, makeSigner().signer);
    expect(resourceOf(revision, "mcp:api-key")).toBeDefined();
    expect(resourceOf(revision, "hooks:api-token")).toBeDefined();
  });

  it("republishes equal content as the same revision and anything else as the next sequence", async () => {
    const fixture = workspace();
    const signing = makeSigner();
    const first = await publishAt(fixture, signing.signer);
    const equal = await publishAt(fixture, signing.signer, "2026-11-03T13:00:00Z");
    expect(equal).toEqual(first);
    expect(signing.calls.signed).toBe(1);

    write(join(fixture.folder, "AGENTS.md"), "# Changed instructions\n");
    const changed = await publishAt(fixture, signing.signer, "2026-11-03T14:00:00Z");
    expect(changed.sequence).toBe(2);
    expect(changed.id).not.toBe(first.id);

    // Restoring older content is a new latest revision, not a rollback.
    write(join(fixture.folder, "AGENTS.md"), "# Global instructions\n");
    const restored = await publishAt(fixture, signing.signer, "2026-11-03T15:00:00Z");
    expect(restored.sequence).toBe(3);
    expect(restored.digest).toBe(first.digest);
    expect(restored.id).toBe(`${first.id}:3`);
  });

  it("previews the complete delta against the latest signed revision without publishing", async () => {
    const fixture = workspace();
    const { signer, calls } = makeSigner();
    const base = await publishAt(fixture, signer);
    const preview = () => Effect.runPromise(Effect.gen(function*() {
      return yield* previewPublication(fixture.folder, yield* StateRepository);
    }).pipe(Effect.provide(stateRepositoryLayer(fixture.database))));
    expect((await preview()).changes).toEqual({ previousRevision: base.id, added: [], changed: [], removed: [] });
    write(join(fixture.folder, "skills", "deploy", "scripts", "run.sh"), "#!/bin/sh\necho changed\n", 0o755);
    write(join(fixture.folder, "AGENTS.md"), "Unrelated change");
    write(join(fixture.folder, "skills", "extra", "SKILL.md"), "---\nname: extra\ndescription: Extra\n---\n");
    rmSync(join(fixture.folder, "rules", "style.md"));
    const review = await preview();
    expect(review.changes.previousRevision).toBe(base.id);
    expect(review.changes.added).toEqual(["skills:extra"]);
    expect(review.changes.changed.sort()).toEqual(["instructions", "skills:deploy"]);
    expect(review.changes.removed).toEqual(["rules:style"]);
    expect(calls.signed).toBe(1);
    expect(persisted(fixture.database)).toMatchObject({ revisions: 1, approvals: 1 });
    const next = await publishAt(fixture, signer);
    expect(next.digest).toBe(review.reviewDigest);
    expect((await preview()).changes).toEqual({ previousRevision: next.id, added: [], changed: [], removed: [] });
    writeConfig(fixture.folder, { ...baseConfig, scheduleDefault: "daily@12:00" });
    expect((await preview()).changes.changed).toEqual(["profile"]);
  });

  it("publishes only the content a review named", async () => {
    const fixture = workspace();
    const signing = makeSigner();
    const review = () => Effect.runPromise(compileFolder(fixture.folder)).then(({ encoded }) => encoded.digest);
    const publishReviewed = (reviewedDigest: string) => Effect.runPromise(Effect.gen(function*() {
      const repository = yield* StateRepository;
      return yield* Effect.result(makePublication(signing.signer, repository).publish({ folder: fixture.folder, reviewer: "reviewer@example.test", reviewedDigest, publishedAt: "2026-11-03T12:00:00Z" }));
    }).pipe(Effect.provide(stateRepositoryLayer(fixture.database))));

    const reviewed = await review();
    write(join(fixture.folder, "AGENTS.md"), "# Edited after review\n");
    const stale = await publishReviewed(reviewed);
    expect(stale._tag).toBe("Failure");
    expect(String(stale._tag === "Failure" && stale.failure.message)).toContain("changed after it was validated");
    expect(persisted(fixture.database)).toEqual({ revisions: 0, blobs: 0, approvals: 0 });

    const current = await review();
    const published = await publishReviewed(current);
    expect(published._tag).toBe("Success");
    const revision = published._tag === "Success" ? published.success : undefined;
    expect(revision?.digest).toBe(current);
    expect(revision?.canonicalBytes).toContain(createHash("sha256").update("# Edited after review\n").digest("hex"));
    const approval = new DatabaseSync(fixture.database).prepare("SELECT proposal_digest AS digest FROM revision_approvals").get();
    expect(approval).toEqual({ digest: current });
  });

  it("keeps one profile per Source", async () => {
    const fixture = workspace();
    const signing = makeSigner();
    await publishAt(fixture, signing.signer);
    const config = readFileSync(join(fixture.folder, "canonfig.jsonc"), "utf8");
    write(join(fixture.folder, "canonfig.jsonc"), config.replace("\"workstation\"", "\"laptop\""));
    const failure = await publishFailure(fixture, signing.signer);
    expect(failure).toBeInstanceOf(InvalidPublicationInputError);
    expect(String(failure.message)).toContain("this Source publishes profile workstation");
  });

  it.each([
    ["an unlisted harness", baseConfig.harnesses, { hermes: ["mcp"] }, "surfaces names hermes, which harnesses does not list"],
    ["a category the harness cannot take", [...baseConfig.harnesses, "hermes"], { hermes: ["rules"] }, "surfaces.hermes: Hermes Agent does not support rules"],
  ])("refuses to publish a surfaces selection with %s", async (_case, harnesses, surfaces, message) => {
    const fixture = workspace({ harnesses, surfaces });
    const failure = await publishFailure(fixture, makeSigner().signer);
    expect(String(failure.message)).toContain(message);
  });

  it("publishes a valid surfaces selection", async () => {
    const fixture = workspace({ surfaces: { codex: ["mcp", "skills", "commands"] } });
    const published = await publishAt(fixture, makeSigner().signer);
    expect(published.resources.map((resource) => resource.id)).toContain("surfaces");
  });

  // A file read stream yields 64 KiB chunks; each case puts its point across the first boundary.
  const readChunk = 64 * 1024;
  const appendLocalNotes = {
    resources: { notes: { kind: "file", target: "~/notes/TEAM.md", source: "files/notes.md", policy: "append-local" } },
  };

  it("compiles the reviewed bytes after the Canonical Folder changes", async () => {
    const { directory, folder, database } = workspace(appendLocalNotes);
    const notesPath = join(folder, "files", "notes.md");
    write(notesPath, "Reviewed notes.\n");
    const items = await Effect.runPromise(readAuthoringItems({ folder, scope: "canonical", statePath: database }).pipe(
      Effect.provide(linuxMachineStateLayer({ environment: [{ name: "HOME", value: directory }] })),
    ));
    const files = new Map(items.flatMap((item) => item.files.map((file) => [file.path, file] as const)));
    const original = await Effect.runPromise(compileFolder(folder));

    writeConfig(folder, { ...baseConfig, ...appendLocalNotes, profile: { id: "workstation", name: "Renamed workstation" } });
    write(notesPath, "Revised notes.\n");
    write(join(folder, "skills", "deploy", "scripts", "run.sh"), "#!/bin/sh\necho changed\n", 0o755);
    const current = await Effect.runPromise(compileFolder(folder));
    expect(current.encoded.digest).not.toBe(original.encoded.digest);

    const reviewed = await Effect.runPromise(Effect.gen(function*() {
      return yield* previewPublication(folder, yield* StateRepository, files);
    }).pipe(Effect.provide(stateRepositoryLayer(database))));
    expect(reviewed.profile).toEqual(original.profile);
    expect(reviewed.reviewDigest).toBe(original.encoded.digest);
    expect(reviewed.changes.previousRevision).toBeNull();
    expect(persisted(database)).toMatchObject({ revisions: 0, approvals: 0, blobs: 0 });
  });

  it.each([
    ["a reserved marker cut between read chunks", Buffer.from(`${"a".repeat(readChunk - 10)}${sourceTextEnd}\n`), "append-local Source text contains a reserved Canonfig marker"],
    ["a UTF-8 sequence cut short at the end", Buffer.concat([Buffer.from("a".repeat(readChunk - 1)), Buffer.from([0xe2, 0x82])]), "append-local requires UTF-8 text"],
  ])("refuses an append-local file with %s", async (_name, content, message) => {
    const fixture = workspace(appendLocalNotes);
    write(join(fixture.folder, "files", "notes.md"), content);
    const signing = makeSigner();
    const failure = await publishFailure(fixture, signing.signer);
    expect(failure).toBeInstanceOf(InvalidPublicationInputError);
    if (failure instanceof InvalidPublicationInputError) expect(failure.reason).toContain(`resources.notes cannot use append-local: ${message}`);
    expect(signing.calls.signed).toBe(0);
  });

  it("publishes an append-local file with a character cut between read chunks", async () => {
    const fixture = workspace(appendLocalNotes);
    // "€" is three bytes, the first one the last of the first chunk.
    write(join(fixture.folder, "files", "notes.md"), `${"a".repeat(readChunk - 1)}€\n`);
    const revision = await publishAt(fixture, makeSigner().signer);
    expect(resourceOf(revision, "resources:notes")).toBeDefined();
  });

  it("publishes case-distinct MCP item names in separate groups", async () => {
    const fixture = workspace({
      mcp: {
        Docs: { transport: "streamable-http", url: "https://staging.example.invalid/docs" },
        docs: { transport: "streamable-http", url: "https://production.example.invalid/docs" },
      },
      groups: { design: ["mcp/Docs"], engineering: ["mcp/docs"] },
    });
    const revision = await publishAt(fixture, makeSigner().signer);
    expect(resourceOf(revision, "mcp:Docs")).toMatchObject({ kind: "config", target: "canonfig.jsonc#mcp.Docs", groups: ["design"] });
    expect(resourceOf(revision, "mcp:docs")).toMatchObject({ kind: "config", target: "canonfig.jsonc#mcp.docs", groups: ["engineering"] });
  });

  const backupPolicy = (path: string): ConfigValue => ({
    destination: { kind: "local", path },
    folder: true,
    harnesses: { mode: "none", targets: [] },
    compression: "balanced",
    sourceIdentity: false,
    sharedSecrets: false,
    includeCredentials: false,
    include: [],
    exclude: [],
    retention: { last: 2, daily: 0, weekly: 0 },
    maximumBytes: 65_536,
    maximumFiles: 20,
  });

  it("rejects a machine-local extra directory in a Source backup policy before signing", async () => {
    const fixture = workspace({ backupPolicies: { team: {
      ...backupPolicy("/var/backups/team"), passwordReference: "vault", extraDirectory: { name: "notes", path: "/home/user/.agent" },
    } } });
    const signing = makeSigner();
    const failure = await publishFailure(fixture, signing.signer);
    expect(failure).toMatchObject({ reason: expect.stringContaining("extraDirectory") });
    expect(signing.calls.signed).toBe(0);
  });

  it.each([
    "/var/backups/team",
    "C:\\Team backups",
    "C:/Team backups",
    "\\\\server\\share\\backups",
  ])("publishes a backup policy with cross-platform absolute local destination %s", async (path) => {
    const fixture = workspace({
      backupPolicies: { team: backupPolicy(path) },
      groups: { windows: ["backupPolicies/team"] },
    });
    const revision = await publishAt(fixture, makeSigner().signer);
    expect(resourceOf(revision, "backupPolicies:team")).toMatchObject({
      kind: "config",
      target: "canonfig.jsonc#backupPolicies.team",
      groups: ["windows"],
    });
  });

  it.each(["backups/team", "./backups", "C:relative", "\\backups", "\\\\server"])(
    "refuses a backup policy with non-absolute local destination %s before signing",
    async (path) => {
      const fixture = workspace({
        backupPolicies: { team: backupPolicy(path) },
        groups: { windows: ["backupPolicies/team"] },
      });
      const signing = makeSigner();
      const failure = await publishFailure(fixture, signing.signer);
      expect(failure).toBeInstanceOf(InvalidPublicationInputError);
      if (failure instanceof InvalidPublicationInputError) {
        expect(failure.reason).toContain("backupPolicies.team: Local backup destination must be an absolute path");
      }
      expect(signing.calls.signed).toBe(0);
      expect(persisted(fixture.database)).toEqual({ revisions: 0, blobs: 0, approvals: 0 });
    },
  );

  it.each([
    "/opt/team/format",
    "C:\\Build\\format.exe",
    "C:/Build/format.exe",
    "\\\\server\\share\\format.exe",
  ])("publishes a hook with cross-platform absolute executable path %s", async (command) => {
    const fixture = workspace({
      hooks: [{ id: "format", event: "after_tool", run: [command] }],
      groups: { windows: ["hooks/format"] },
    });
    rmSync(join(fixture.folder, "hooks"), { recursive: true });
    const revision = await publishAt(fixture, makeSigner().signer);
    expect(resourceOf(revision, "hooks:format")).toMatchObject({
      kind: "config",
      target: "canonfig.jsonc#hooks.format",
      groups: ["windows"],
      dependsOn: [],
    });
  });

  it.each(["./format.sh", "scripts/format.sh", "C:relative.exe", "\\relative.exe", "\\\\server"])(
    "refuses a hook with invalid command path %s before signing",
    async (command) => {
      const fixture = workspace({
        hooks: [{ id: "format", event: "after_tool", run: [command] }],
        groups: { windows: ["hooks/format"] },
      });
      rmSync(join(fixture.folder, "hooks"), { recursive: true });
      const signing = makeSigner();
      const failure = await publishFailure(fixture, signing.signer);
      expect(failure).toBeInstanceOf(InvalidPublicationInputError);
      if (failure instanceof InvalidPublicationInputError) {
        expect(failure.reason).toContain("must be a command name, an absolute path, or a script under hooks/");
      }
      expect(signing.calls.signed).toBe(0);
      expect(persisted(fixture.database)).toEqual({ revisions: 0, blobs: 0, approvals: 0 });
    },
  );

  it("rejects literal credentials and invalid secret names in secretBindings during publication", () => {
    const resourceWith = (secret: string): ReadonlyArray<ProfileResourceInput> => [{
      id: Schema.decodeUnknownSync(ResourceId)("harness:codex"),
      kind: "config",
      target: "canonfig.jsonc#harness",
      spec: {
        kind: "config",
        format: "json",
        keys: [{
          path: "harness",
          value: { secretBindings: [{ name: "API_TOKEN", secret }] },
        }],
      },
    }];
    expect(publicationCredentialIssue(resourceWith("shared-mcp-token"))).toBeUndefined();
    expect(publicationCredentialIssue(resourceWith("Bearer ghp_literal123"))).toContain("secretBindings[0].secret");
    expect(publicationCredentialIssue(resourceWith("token:literal-secret"))).toContain("secretBindings[0].secret");
  });

  it("refuses a folder whose revision metadata exceeds the transport budget", async () => {
    const fixture = workspace();
    const notes = join(fixture.folder, "skills", "deploy", "notes");
    mkdirSync(notes, { recursive: true });
    for (let index = 0; index < 12_000; index += 1) writeFileSync(join(notes, `note-${index}.md`), "fixture");
    const signing = makeSigner();
    const failure = await publishFailure(fixture, signing.signer);
    expect(failure).toBeInstanceOf(InvalidPublicationInputError);
    expect(String(failure.message)).toContain("transport limit");
    expect(signing.calls.signed).toBe(0);
    expect(persisted(fixture.database)).toEqual({ revisions: 0, blobs: 0, approvals: 0 });
  }, 60_000);

});