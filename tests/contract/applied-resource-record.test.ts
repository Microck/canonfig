import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";

import { ActionId, ContentDigest, ResourceId, RunId } from "../../src/domain/brand.ts";
import type { PublishedResource } from "../../src/domain/profile.ts";
import {
  AppliedResourceRecordSchema,
  createAppliedResourceRecord,
} from "../../src/domain/synchronization.ts";
import { removedResourceState, removedResourceVerification } from "../../src/synchronization/observation.ts";
import { holdItems, planRemoved } from "../../src/synchronization/resource-plans.ts";
import type { DesiredResource } from "../../src/synchronization/synchronization.types.ts";
import { actionProgressOutcome, blockedByPrerequisite, reduceActionResult, startActionProgress, type ActionResult } from "../../src/synchronization/executor.ts";

describe("Action result transitions", () => {
  const run = Schema.decodeUnknownSync(RunId)("action-result-contract");
  const resource = Schema.decodeUnknownSync(ResourceId)("action-resource");
  it.each([
    [{ kind: "failed", reason: "write failed" }, "Failed"],
  ] satisfies ReadonlyArray<readonly [ActionResult, string]>)("stops and never reports convergence after %j", (result, outcome) => {
    const progress = Effect.runSync(reduceActionResult(startActionProgress(new Set()), result));
    expect(actionProgressOutcome(run, progress).outcome).toBe(outcome);
    expect(Effect.runSync(Effect.flip(reduceActionResult(progress, { kind: "verified", resource })))).toMatchObject({
      _tag: "InvalidExecutionPlanError",
    });
  });

  it("keeps going after drift and reports it with what else needs a person", () => {
    const drift = { resource, target: "/disposable/target", desiredDigest: "a".repeat(64), observedDigest: "b".repeat(64), lastAppliedDigest: "c".repeat(64) } satisfies Extract<ActionResult, { kind: "drift" }>["drift"];
    const human = { reason: "no recipe for agent-tui", instructions: "install agent-tui" };
    let progress = Effect.runSync(reduceActionResult(startActionProgress(new Set()), { kind: "drift", drift }));
    progress = Effect.runSync(reduceActionResult(progress, { kind: "verified", resource }));
    progress = Effect.runSync(reduceActionResult(progress, { kind: "human", human }));
    expect(actionProgressOutcome(run, progress)).toEqual({ outcome: "FollowerDrift", run, conflicts: [drift], actions: [human] });
  });

  it("keeps going after an action that needs a person and reports every such action", () => {
    const first = { reason: "no recipe for agent-tui", instructions: "install agent-tui" };
    const second = { reason: "no recipe for tesseract", instructions: "install tesseract" };
    let progress = Effect.runSync(reduceActionResult(startActionProgress(new Set()), { kind: "human", human: first }));
    progress = Effect.runSync(reduceActionResult(progress, { kind: "verified", resource }));
    progress = Effect.runSync(reduceActionResult(progress, { kind: "human", human: second }));
    expect(actionProgressOutcome(run, progress)).toEqual({ outcome: "HumanActionRequired", run, actions: [first, second] });
  });

  it("blocks an action whose prerequisite needed a person, naming what it waits for", () => {
    const tool = Schema.decodeUnknownSync(ResourceId)("tools:agent-tui");
    const prerequisite = Schema.decodeUnknownSync(ActionId)("action:tools:agent-tui:0:human-action");
    const blocked = new Map([[prerequisite, tool]]);
    expect(blockedByPrerequisite({ resource, before: [] }, blocked)).toBeUndefined();
    expect(blockedByPrerequisite({ resource, before: [prerequisite] }, blocked)).toEqual({
      kind: "human",
      human: { reason: `${resource} waits for ${tool}, which has to be settled first`, instructions: `Resolve ${tool}, then run synchronization again.`, resource },
    });
  });

  it("adds only verified resource results to convergence", () => {
    let progress = Effect.runSync(reduceActionResult(startActionProgress(new Set()), { kind: "verified" }));
    progress = Effect.runSync(reduceActionResult(progress, { kind: "verified", resource }));
    expect(actionProgressOutcome(run, progress)).toEqual({ outcome: "Converged", run, verified: [resource] });
  });
});

const decode = Schema.decodeUnknownSync;
const digest = decode(ContentDigest)("a".repeat(64));
const resourceId = decode(ResourceId)("harness:codex:instructions");
const common = {
  resource: resourceId,
  revision: "local:ownership-test",
  digest,
  appliedAt: "2026-11-06T00:00:00Z",
  target: "/disposable/ownership-test",
};
const treeEntries = [
  { path: "nested", digest, executable: true, mode: 0o750, objectKind: "directory" },
  { path: "nested/file", digest, executable: false, mode: 0o640, objectKind: "regular" },
  { path: "link", digest, executable: false, mode: 0, objectKind: "symlink", symlinkTo: "nested/file" },
] as const;
const variants = [
  { ...common, ownership: "WholeFile", kind: "file", policy: "replace", executable: false, mode: 0o640 },
  { ...common, ownership: "Symlink", kind: "file", policy: "replace-if-unmodified", symlinkTo: "destination" },
  { ...common, ownership: "SourceSection", kind: "file", policy: "append-local", executable: false, mode: 0o600 },
  { ...common, ownership: "DirectoryEntries", kind: "directory", policy: "append-local", mode: 0o750, ownedFiles: treeEntries },
  { ...common, ownership: "DirectoryEntries", kind: "skill", policy: "replace-if-unmodified", mode: 0o750, ownedFiles: treeEntries },
  { ...common, ownership: "ConfigKeys", kind: "config", policy: "merge", ownedKeys: ["model"], configFormat: "toml" },
] as const;

const published = (kind: PublishedResource["kind"], policy: PublishedResource["policy"]): PublishedResource => ({
  id: resourceId,
  kind,
  policy,
  target: common.target,
  dependsOn: [],
  blobs: [],
});
const recordFor = (
  resource: PublishedResource,
  desired: DesiredResource,
  ownership: { readonly ownedFiles?: typeof treeEntries; readonly ownedKeys?: ReadonlyArray<string> } = {},
) => createAppliedResourceRecord({
  resource,
  desired,
  revision: common.revision,
  digest,
  appliedAt: common.appliedAt,
  ...ownership,
});

describe("Applied Resource Record ownership boundary", () => {
  it.each(variants)("accepts complete $ownership ownership for $kind", (record) => {
    expect(decode(AppliedResourceRecordSchema)(record)).toEqual(record);
  });

  it.each([
    { ...common },
    { ...variants[0], ownedKeys: ["model"] },
    { ...variants[0], symlinkTo: "destination" },
    { ...variants[1], executable: false, mode: 0o600 },
    { ...variants[1], symlinkTo: undefined },
    { ...variants[2], policy: "replace" },
    { ...variants[2], mode: undefined },
    { ...variants[3], ownedFiles: undefined },
    { ...variants[3], ownedFiles: [{ ...treeEntries[2], symlinkTo: undefined }] },
    { ...variants[4], policy: "append-local" },
    { ...variants[5], ownedKeys: undefined },
    { ...variants[5], configFormat: undefined },
  ])("rejects incomplete or contradictory ownership %#", (record) => {
    expect(() => decode(AppliedResourceRecordSchema)(record)).toThrow();
  });
});

describe("verified Applied Resource Record construction", () => {
  it("distinguishes whole files, Source sections and symlinks", () => {
    const desired = { kind: "file", digest, executable: false, mode: 0o640 } as const;
    expect(recordFor(published("file", "replace"), desired)).toEqual(variants[0]);
    expect(recordFor(published("file", "append-local"), desired)).toMatchObject({ ownership: "SourceSection", mode: 0o640 });
    const link = recordFor(published("file", "replace-if-unmodified"), { ...desired, symlinkTo: "destination", mode: 0 });
    expect(link).toEqual(variants[1]);
    expect(link).not.toHaveProperty("mode");
    expect(link).not.toHaveProperty("executable");
  });

  it("requires verified directory entries and keeps exact permissions", () => {
    const desired = { kind: "directory", mode: 0o750, directories: [], files: [] } as const;
    expect(() => recordFor(published("directory", "append-local"), desired)).toThrow();
    expect(recordFor(published("directory", "append-local"), desired, { ownedFiles: treeEntries })).toEqual(variants[3]);
  });

  it("records post-write config ownership, including an empty released key set", () => {
    const desired = { kind: "config", digest, format: "toml", keys: ["model", "release"], releases: ["release"] } as const;
    expect(recordFor(published("config", "merge"), desired, { ownedKeys: ["model"] })).toEqual(variants[5]);
    expect(recordFor(published("config", "merge"), desired, { ownedKeys: [] })).toMatchObject({ ownership: "ConfigKeys", ownedKeys: [] });
    expect(() => recordFor(published("config", "merge"), desired)).toThrow();
  });

  it("never records tools or credentials as applied filesystem ownership", () => {
    const desired = { kind: "tool", toolId: "tool", recipes: [], loginRequired: false } as const;
    expect(recordFor(published("tool", "ensure"), desired)).toBeUndefined();
    expect(recordFor(published("credential", "require-local"), { kind: "credential", reference: "TOKEN", instructions: "Set TOKEN" }))
      .toBeUndefined();
  });

  it("rejects resource/verification disagreement and incompatible policies", () => {
    const desired = { kind: "file", digest, executable: false, mode: 0o600 } as const;
    expect(() => recordFor(published("directory", "replace"), desired)).toThrow(/verified file differs from directory/);
    expect(() => recordFor(published("file", "merge"), desired)).toThrow();
    expect(() => recordFor(published("file", "append-local"), { ...desired, symlinkTo: "destination" })).toThrow();
  });
});

describe("Applied Resource Record retirement interpretation", () => {
  it.each(variants)(
    "always reconstructs $ownership $kind ownership",
    (record) => {
      const applied = decode(AppliedResourceRecordSchema)(record);
      const state = removedResourceState(applied);
      expect(state).toBeDefined();
      expect(state?.resource).toMatchObject({ id: resourceId, kind: record.kind, policy: record.policy, target: common.target });
      expect(state?.desired.kind).toBe(record.kind);
      if (state === undefined) throw new Error(`missing ${record.ownership} retirement state`);
      expect(planRemoved({
        resource: state.resource,
        desired: state.desired,
        observed: { state: "absent" },
        applied,
        platform: "linux",
      })).toMatchObject([{ kind: "remove-resource", detail: { target: common.target } }]);
    },
  );

  it("preserves directory, file and symlink entry evidence without permission defaults", () => {
    const state = removedResourceState(decode(AppliedResourceRecordSchema)(variants[3]));
    expect(state?.desired).toEqual({
      kind: "directory",
      mode: 0o750,
      directories: [{ path: "nested", mode: 0o750 }],
      files: [
        { path: "nested/file", digest, executable: false, mode: 0o640, symlinkTo: undefined },
        { path: "link", digest, executable: false, mode: 0, symlinkTo: "nested/file" },
      ],
    });
  });

  it("uses symlink verification rather than digest verification when retiring a link", () => {
    const applied = decode(AppliedResourceRecordSchema)(variants[1]);
    const state = removedResourceState(applied);
    expect(state).toBeDefined();
    if (state === undefined) throw new Error("symlink retirement state missing");
    expect(removedResourceVerification(applied, state.desired)).toEqual({ method: "symlink", target: "destination" });
  });

});

describe("Held items after an interrupted run", () => {
  const digest = (letter: string) => Schema.decodeUnknownSync(ContentDigest)(letter.repeat(64));
  const id = Schema.decodeUnknownSync(ResourceId)("harness:claude-code:skills");
  const file = (path: string, letter: string) => ({ path, digest: digest(letter), executable: false, mode: 0o600, objectKind: "regular" as const });
  const resource = { id, kind: "directory", policy: "replace-if-unmodified", target: "/home/me/.claude/skills", dependsOn: [], blobs: [] } satisfies PublishedResource;
  // Killed while writing a/SKILL.md from "a" to "b"; c/SKILL.md goes from "c" to "d" next.
  const wanted = [file("a/SKILL.md", "b"), file("c/SKILL.md", "d")];
  const desired = { kind: "directory", mode: 0o700, directories: [], files: wanted.map(({ objectKind: _, ...entry }) => entry) } satisfies DesiredResource;
  const applied = createAppliedResourceRecord({
    resource, revision: "local:1", digest: digest("e"), appliedAt: "2026-12-25T00:00:00.000Z", desired,
    ownedFiles: [file("a/SKILL.md", "a"), file("c/SKILL.md", "c")], pendingEntry: { kind: "entry", path: "a/SKILL.md", next: file("a/SKILL.md", "b") },
  });
  const held = (found: ReadonlyArray<ReturnType<typeof file>>) =>
    holdItems({ resource, desired, applied, observed: { state: "directory", mode: 0o700, files: found } }, () => false);

  it.each(["a", "b"])("knows the item it was writing, whether the write landed or not (%s)", (letter) => {
    const split = held([file("a/SKILL.md", letter), file("c/SKILL.md", "f")]);
    expect(split?.conflicts.map(({ target }) => target)).toEqual(["/home/me/.claude/skills/c"]);
    expect(split?.items.recorded).toEqual([expect.objectContaining({ path: "c/SKILL.md", digest: digest("c") })]);
    expect(split?.applied).not.toHaveProperty("pendingEntry", expect.anything());
  });

  it("holds the item it was writing if someone edited it since", () => {
    const split = held([file("a/SKILL.md", "f"), file("c/SKILL.md", "c")]);
    expect(split?.conflicts.map(({ target }) => target)).toEqual(["/home/me/.claude/skills/a"]);
    expect(split?.desired.files.map(({ path, digest: found }) => [path, found])).toEqual([["c/SKILL.md", digest("d")]]);
    expect(split?.items.recorded).toEqual([expect.objectContaining({ path: "a/SKILL.md", digest: digest("a") })]);
  });
});
