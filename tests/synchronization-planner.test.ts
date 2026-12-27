import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";

import {
  BlobId,
  ContentDigest,
  FollowerId,
  ProfileId,
  ProfileRevisionId,
  ResourceId,
} from "../src/domain/brand.ts";
import type { ProfileRevision, PublishedResource } from "../src/domain/profile.ts";
import type {
  ApplyPolicy,
  RecipeMethod,
  ResourceKind,
} from "../src/domain/resource.ts";
import type {
  AppliedResourceRecord,
  ObservedResourceState,
} from "../src/domain/synchronization.ts";
import { ObservedResourceStateSchema } from "../src/domain/synchronization.ts";
import {
  directoryEntriesDigest,
  sha256Hex,
} from "../src/profile/profile-codec.ts";
import {
  getConfigPath,
  parseConfigDocument,
  serializeConfigDocument,
  setConfigPath,
} from "../src/synchronization/config-codec.ts";
import { planSynchronization } from "../src/synchronization/planner.ts";
import { detectSkillDrift } from "../src/synchronization/resource-plans.ts";
import type {
  DesiredResource,
  SynchronizationPlannerInput,
} from "../src/synchronization/synchronization.types.ts";

const decode = Schema.decodeUnknownSync;
const digestA = decode(ContentDigest)("a".repeat(64));
const digestB = decode(ContentDigest)("b".repeat(64));
const digestC = decode(ContentDigest)("c".repeat(64));
const blobA = decode(BlobId)("d".repeat(64));
const blobB = decode(BlobId)("e".repeat(64));
const follower = decode(FollowerId)("follower-1");

describe("observed resource state schema", () => {
  it("requires final object kind for present paths, including directory members", () => {
    const isObservation = Schema.is(ObservedResourceStateSchema);
    const regular = { state: "present", digest: digestA, executable: false };
    const directory = { state: "directory", mode: 0o700, files: [] };
    expect(isObservation(regular)).toBe(false);
    expect(isObservation({ ...regular, objectKind: "regular" })).toBe(true);
    expect(isObservation(directory)).toBe(false);
    expect(isObservation({ ...directory, objectKind: "symlink" })).toBe(false);
    expect(isObservation({
      ...directory, objectKind: "directory", files: [{ path: "file", digest: digestA }],
    })).toBe(false);
    expect(isObservation({
      ...directory, objectKind: "directory", files: [{ path: "file", digest: digestA, objectKind: "regular" }],
    })).toBe(true);
    expect(isObservation({ state: "tool", installedVersion: "1.2.3" })).toBe(true);
    expect(isObservation({ state: "credential" })).toBe(true);
    expect(isObservation({ state: "unverifiable", reason: "unreadable target" })).toBe(true);
  });

  it("preserves exact regular-file modes", () => {
    expect(decode(ObservedResourceStateSchema)({
      state: "present",
      digest: digestA,
      executable: true,
      mode: 0o750,
      objectKind: "regular",
    })).toMatchObject({ mode: 0o750 });
  });
});

const desiredForKind = (kind: ResourceKind): DesiredResource => {
  switch (kind) {
    case "file":
      return { kind, digest: digestA, executable: false, mode: 0o600 };
    case "directory":
      return {
        kind,
        mode: 0o700,
        directories: [],
        files: [{ path: "one.txt", digest: digestA, executable: false, mode: 0o600 }],
      };
    case "config":
      return {
        kind,
        digest: digestA,
        format: "json",
        keys: ["editor.theme", "mcp.github"],
      };
    case "skill":
      return {
        kind,
        digest: digestA,
        mode: 0o700,
        directories: [],
        files: [{ path: "SKILL.md", digest: digestA, executable: false, mode: 0o600 }],
      };
    case "tool":
      return {
        kind,
        toolId: "ripgrep",
        recipes: [{
          platform: "linux",
          method: "apt",
          package: "ripgrep",
          version: "14.1.0",
        }],
        loginRequired: false,
      };
    case "credential":
      return {
        kind,
        reference: "github-token",
        instructions: "Run canonfig credential set github-token, then retry.",
      };
  }
};

const verificationFor = (
  desired: DesiredResource,
) => {
  switch (desired.kind) {
    case "file":
      return desired.symlinkTo === undefined
        ? { method: "digest" as const, digest: digestA }
        : { method: "symlink" as const, target: desired.symlinkTo };
    case "config":
      return { method: "digest" as const, digest: digestA };
    case "directory":
    case "skill":
      return { method: "digest" as const, digest: digestA };
    case "tool":
      return { method: "executable-present" as const, executable: desired.toolId };
    case "credential":
      return { method: "credential-present" as const, reference: desired.reference };
  }
};

const resource = (
  id: string,
  kind: ResourceKind,
  policy: ApplyPolicy,
  dependencies: ReadonlyArray<string> = [],
  blobs: ReadonlyArray<string> = [],
): PublishedResource => ({
  id: decode(ResourceId)(id),
  kind,
  policy,
  target: `~/.canonfig/${id}`,
  dependsOn: dependencies.map((dependency) => decode(ResourceId)(dependency)),
  blobs: blobs.map((blob) => decode(BlobId)(blob)),
});

describe("configuration codecs", () => {
  it.each([
    ["json", "{\n  \"local\": true\n}\n"],
    ["toml", "local = true\n"],
    ["yaml", "local: true\n"],
  ] as const)("preserves local keys and applies dotted paths in %s", (format, source) => {
    const document = parseConfigDocument(format, source);
    setConfigPath(document, "agent.model", "review-model");
    const encoded = serializeConfigDocument(format, document);
    const decoded = parseConfigDocument(format, encoded);

    expect(getConfigPath(decoded, "local")).toBe(true);
    expect(getConfigPath(decoded, "agent.model")).toBe("review-model");
    expect(Object.hasOwn(decoded, "agent.model")).toBe(false);
  });
});

const revision = (resources: ReadonlyArray<PublishedResource>): ProfileRevision => ({
  id: decode(ProfileRevisionId)("revision-1"),
  profileId: decode(ProfileId)("profile-1"),
  sequence: 1,
  canonicalBytes: "{}",
  digest: digestA,
  signature: "test-signature",
  publishedAt: "2026-08-15T00:00:00Z",
  resources,
  groups: [],
});

const plannerInput = (
  resources: ReadonlyArray<PublishedResource>,
  options: {
    readonly desired?: ReadonlyArray<DesiredResource> | undefined;
    readonly observed?: ReadonlyArray<ObservedResourceState> | undefined;
    readonly applied?: ReadonlyArray<AppliedResourceRecord> | undefined;
    readonly availableBlobs?: ReadonlyArray<string> | undefined;
  } = {},
): SynchronizationPlannerInput => ({
  revision: {
    ...revision(resources),
    desired: resources.map((entry, index) => ({
      resource: entry.id,
      desired: options.desired?.[index] ?? desiredForKind(entry.kind),
      verification: verificationFor(options.desired?.[index] ?? desiredForKind(entry.kind)),
    })),
    blobs: [
      { id: blobA, bytes: 100 },
      { id: blobB, bytes: 200 },
    ],
  },
  follower,
  observedState: {
    platform: "linux",
    resources: resources.map((entry, index) => ({
      resource: entry.id,
      observed: options.observed?.[index] ?? { state: "absent" },
    })),
    availableBlobs: (options.availableBlobs ?? []).map((blob) => decode(BlobId)(blob)),
  },
  appliedResources: options.applied ?? [],
});

const runPlan = (input: SynchronizationPlannerInput) =>
  Effect.runSync(planSynchronization(input));

describe("absent retired target handover", () => {
  it.each(["directory", "skill"] as const)("does not block an absent retired %s", (kind) => {
    const policy = kind === "skill" ? "replace-if-unmodified" : "mirror-owned";
    const old = resource("old", kind, policy);
    const next = { ...resource("next", "file", "replace"), target: old.target };
    const input = plannerInput([old, next], { applied: [{
      resource: old.id, revision: "previous", digest: digestA,
      appliedAt: "2026-08-15T00:00:00Z", kind, policy, target: old.target,
      ownership: "DirectoryEntries", mode: 0o700, ownedFiles: [],
    }] });
    const plan = runPlan({ ...input, revision: { ...input.revision, removedResources: [old.id] } });
    expect(plan.actions.some((action) => action.kind === "human-action")).toBe(false);
    expect(plan.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ resource: next.id, kind: "write-file" }),
    ]));
  });
});

describe("retirement order", () => {
  it("runs a retirement that depends on active resources after them, and the rest first", () => {
    const oldMirror = resource("old-mirror", "file", "replace");
    const mirror = resource("mirror", "file", "replace");
    const output = resource("output", "file", "replace", ["mirror"]);
    const projected = resource("projected", "file", "replace", ["mirror"]);
    const present = { state: "present", digest: digestA, executable: false, mode: 0o600, objectKind: "regular" } as const;
    const record = (subject: PublishedResource): AppliedResourceRecord => ({
      resource: subject.id, revision: "previous", digest: digestA, appliedAt: "2026-08-15T00:00:00Z",
      ownership: "WholeFile",
      kind: "file", policy: "replace", target: subject.target, executable: false, mode: 0o600,
    });
    const input = plannerInput([oldMirror, mirror, output, projected], {
      observed: [present, { state: "absent" }, present, { state: "absent" }],
      applied: [record(oldMirror), record(output)],
    });
    const plan = runPlan({ ...input, revision: { ...input.revision, removedResources: [oldMirror.id, output.id] } });
    expect(plan.actions.map((action) => [action.resource, action.kind])).toEqual([
      ["old-mirror", "remove-resource"],
      ["mirror", "write-file"],
      ["output", "remove-resource"],
      ["projected", "write-file"],
    ]);
    // Only what a write needs can hold it up, so a removal left for a person stops nothing unrelated.
    const [, writeMirror] = plan.actions.map((action) => action.id);
    expect(plan.actions.map((action) => action.before)).toEqual([[], [], [writeMirror], [writeMirror]]);
  });

  it("makes a write wait for the removal at the same place", () => {
    const old = resource("old", "file", "replace");
    const next = { ...resource("next", "file", "replace"), target: `${old.target}/nested` };
    const other = resource("other", "file", "replace");
    const present = { state: "present", digest: digestA, executable: false, mode: 0o600, objectKind: "regular" } as const;
    const input = plannerInput([old, next, other], {
      observed: [present, { state: "absent" }, { state: "absent" }],
      applied: [{ resource: old.id, revision: "previous", digest: digestA, appliedAt: "2026-08-15T00:00:00Z",
        ownership: "WholeFile", kind: "file", policy: "replace", target: old.target, executable: false, mode: 0o600 }],
    });
    const plan = runPlan({ ...input, revision: { ...input.revision, removedResources: [old.id] } });
    const removal = plan.actions.find((action) => action.resource === old.id)!.id;
    expect(plan.actions.find((action) => action.resource === next.id)!.before).toEqual([removal]);
    expect(plan.actions.find((action) => action.resource === other.id)!.before).toEqual([]);
  });

  it("respects declared dependsOn across alternating active and retired chains", () => {
    const res0 = resource("res-0", "file", "replace");
    const res1 = resource("res-1", "file", "replace", ["res-0"]);
    const res2 = resource("res-2", "file", "replace", ["res-1"]);
    const res3 = resource("res-3", "file", "replace", ["res-2"]);
    const present = { state: "present", digest: digestA, executable: false, mode: 0o600, objectKind: "regular" } as const;
    const record = (subject: PublishedResource): AppliedResourceRecord => ({
      resource: subject.id, revision: "previous", digest: digestA, appliedAt: "2026-08-15T00:00:00Z",
      ownership: "WholeFile",
      kind: "file", policy: "replace", target: subject.target, executable: false, mode: 0o600,
    });
    const input = plannerInput([res0, res1, res2, res3], {
      observed: [{ state: "absent" }, present, { state: "absent" }, present],
      applied: [record(res1), record(res3)],
    });
    const plan = runPlan({ ...input, revision: { ...input.revision, removedResources: [res1.id, res3.id] } });
    expect(plan.actions.map((action) => [action.resource, action.kind])).toEqual([
      ["res-0", "write-file"],
      ["res-1", "remove-resource"],
      ["res-2", "write-file"],
      ["res-3", "remove-resource"],
    ]);
    const [a0, a1, a2, a3] = plan.actions;
    expect(a1!.before).toEqual([a0!.id]);
    expect(a2!.before).toEqual([a1!.id]);
    expect(a3!.before).toEqual([a2!.id]);
  });

  it("runs a retired resource before an active successor sharing the same path even when another retired resource depends on the successor", () => {
    const sharedTarget = "~/.canonfig/shared-handover";
    const res0 = resource("res-0", "file", "replace");
    const res1 = { ...resource("res-1", "file", "replace", ["res-0"]), target: sharedTarget };
    const res2 = { ...resource("res-2", "file", "replace"), target: sharedTarget };
    const res3 = resource("res-3", "file", "replace", ["res-2"]);
    const present = { state: "present", digest: digestA, executable: false, mode: 0o600, objectKind: "regular" } as const;
    const record = (subject: PublishedResource): AppliedResourceRecord => ({
      resource: subject.id, revision: "previous", digest: digestA, appliedAt: "2026-08-15T00:00:00Z",
      ownership: "WholeFile",
      kind: "file", policy: "replace", target: subject.target, executable: false, mode: 0o600,
    });
    const input = plannerInput([res0, res1, res2, res3], {
      observed: [{ state: "absent" }, present, present, present],
      applied: [record(res1), record(res3)],
    });
    const plan = runPlan({ ...input, revision: { ...input.revision, removedResources: [res1.id, res3.id] } });
    expect(plan.actions.map((action) => [action.resource, action.kind])).toEqual([
      ["res-0", "write-file"],
      ["res-1", "remove-resource"],
      ["res-2", "write-file"],
      ["res-3", "remove-resource"],
    ]);
    const [a0, a1, a2, a3] = plan.actions;
    expect(a1!.before).toEqual([a0!.id]);
    expect(a2!.before).toEqual([a1!.id]);
    expect(a3!.before).toEqual([a2!.id]);
  });

  it("rejects a cycle between a retired resource depending on its own active path successor", () => {
    const sharedTarget = "~/.canonfig/cycle-handover";
    const retired = { ...resource("retired", "file", "replace", ["successor"]), target: sharedTarget };
    const successor = { ...resource("successor", "file", "replace"), target: sharedTarget };
    const present = { state: "present", digest: digestA, executable: false, mode: 0o600, objectKind: "regular" } as const;
    const input = plannerInput([retired, successor], {
      observed: [present, present],
      applied: [{
        resource: retired.id, revision: "previous", digest: digestA, appliedAt: "2026-08-15T00:00:00Z",
        ownership: "WholeFile",
        kind: "file", policy: "replace", target: sharedTarget, executable: false, mode: 0o600,
      }],
    });
    const error = Effect.runSync(Effect.flip(planSynchronization({
      ...input,
      revision: { ...input.revision, removedResources: [retired.id] },
    })));
    expect(error._tag).toBe("PlannerDependencyCycleError");
  });
});

describe("resource and Apply Policy coverage", () => {
  const cases: ReadonlyArray<{
    readonly kind: ResourceKind;
    readonly policy: ApplyPolicy;
    readonly action: string;
  }> = [
    { kind: "file", policy: "replace", action: "write-file" },
    { kind: "file", policy: "replace-if-unmodified", action: "write-file" },
    { kind: "directory", policy: "mirror-owned", action: "mirror-directory" },
    { kind: "directory", policy: "replace", action: "mirror-directory" },
    { kind: "config", policy: "merge", action: "write-config" },
    { kind: "config", policy: "replace", action: "write-file" },
    { kind: "skill", policy: "replace-if-unmodified", action: "mirror-directory" },
    { kind: "skill", policy: "replace", action: "mirror-directory" },
    { kind: "tool", policy: "ensure", action: "install-tool" },
    { kind: "credential", policy: "require-local", action: "human-action" },
  ];

  for (const entry of cases) {
    it(`plans ${entry.kind}/${entry.policy}`, () => {
      const plan = runPlan(plannerInput([
        resource("subject", entry.kind, entry.policy),
      ]));
      expect(plan.actions.map((action) => action.kind)).toEqual([entry.action]);
    });
  }

  it.each(["mirror-owned", "merge"] as const)(
    "rejects unsupported file policy %s before planning",
    (policy) => {
      const error = Effect.runSync(Effect.flip(planSynchronization(
        plannerInput([resource("file", "file", policy)]),
      )));
      expect(error._tag).toBe("PlannerPolicyKindMismatchError");
    },
  );

  it("produces an explicit no-op when desired state is already present", () => {
    const plan = runPlan(plannerInput(
      [resource("file", "file", "replace")],
      { observed: [{ state: "present", objectKind: "regular", digest: digestA, executable: false }] },
    ));
    expect(plan.actions[0]?.detail).toEqual({ kind: "no-op" });
  });

  it("observes empty directory roots directly", () => {
    const desired: DesiredResource = {
      kind: "directory",
      mode: 0o700,
      directories: [],
      files: [],
    };
    const observed = {
      state: "directory" as const,
      objectKind: "directory" as const,
      mode: 0o700,
      files: [],
    };
    const existing = runPlan(plannerInput(
      [resource("empty", "directory", "replace")],
      { desired: [desired], observed: [observed] },
    ));
    expect(existing.actions.map((action) => action.kind)).toEqual(["no-op"]);

    const missing = runPlan(plannerInput(
      [resource("empty", "directory", "replace")],
      { desired: [desired] },
    ));
    expect(missing.actions.map((action) => action.kind)).toEqual(["mirror-directory"]);
  });

  it("plans absent directory members as additions without treating them as drift", () => {
    const subject = resource("missing-member", "directory", "mirror-owned");
    const desired: DesiredResource = {
      kind: "directory",
      mode: 0o700,
      directories: [],
      files: [{ path: "new.txt", digest: digestA, executable: false, mode: 0o600 }],
    };
    const plan = runPlan(plannerInput([subject], {
      desired: [desired],
      observed: [{
        state: "directory",
        objectKind: "directory",
        mode: 0o700,
        files: [{ path: "new.txt", state: "absent" }],
      }],
    }));

    expect(plan.actions[0]?.detail).toEqual({
      kind: "mirror-directory",
      target: subject.target,
      adds: ["new.txt"],
      removes: [],
    });
  });

  it("does not remove an already-missing previously owned member", () => {
    const subject = resource("missing-owned", "directory", "mirror-owned");
    const previous = { path: "owned.txt", digest: digestA, executable: false, mode: 0o600, objectKind: "regular" as const };
    const plan = runPlan(plannerInput([subject], {
      desired: [{ kind: "directory", mode: 0o700, directories: [], files: [] }],
      observed: [{
        state: "directory",
        objectKind: "directory",
        mode: 0o700,
        files: [{ path: "owned.txt", state: "absent" }],
      }],
      applied: [{
        resource: subject.id,
        revision: "revision-previous",
        digest: digestA,
        appliedAt: "2026-08-15T00:00:00Z",
        ownership: "DirectoryEntries", kind: "directory", policy: "mirror-owned", target: subject.target, mode: 0o700,
        ownedFiles: [previous],
      }],
    }));

    expect(plan.actions.map((action) => action.kind)).toEqual(["no-op"]);
  });

  it.each(["symlink", "directory"] as const)("blocks merging into a %s without blocking unrelated files", (objectKind) => {
    const plan = runPlan(plannerInput([
      resource("before", "file", "replace"),
      resource("settings", "config", "merge"),
      resource("after", "file", "replace"),
    ], { observed: [
      { state: "absent" },
      { state: "present", digest: digestB, executable: false, objectKind },
      { state: "absent" },
    ] }));
    expect(plan.actions.filter((action) => action.resource === "settings").map((action) => action.kind)).toEqual(["human-action"]);
    expect(plan.actions.filter((action) => action.kind === "write-file")).toHaveLength(2);
  });

  it("preserves an unverifiable directory observation as drift", () => {
    const subject = resource("mixed-error", "directory", "mirror-owned");
    const plan = runPlan(plannerInput([subject], {
      observed: [{
        state: "unverifiable",
        reason: "permission denied: unreadable member",
      }],
    }));

    expect(plan.actions.map((action) => action.kind)).toEqual(["drift-conflict"]);
  });

  it.each(["replace", "mirror-owned", "replace-if-unmodified"] as const)(
    "blocks non-directory ancestors and declared directories under %s", (policy) => {
      const kind = policy === "replace-if-unmodified" ? "skill" : "directory";
      const plan = runPlan(plannerInput([resource("tree", kind, policy)], {
        desired: [{ kind, mode: 0o700,
          directories: [{ path: "d", mode: 0o700 }],
          files: [{ path: "d/f", digest: digestA }, { path: "e/g", digest: digestA }] }],
        observed: [{ state: "directory", objectKind: "directory", mode: 0o700, files: [
          { path: "d", digest: digestB, objectKind: "symlink", symlinkTo: "../outside-d" },
          { path: "e", digest: digestB, objectKind: "regular" },
        ] }],
      }));
      expect(plan.actions.map((action) => action.kind)).toEqual(["human-action"]);
      expect(plan.actions[0]?.detail).toMatchObject({
        reason: expect.stringContaining("d, e"),
      });
    },
  );

  it("plans a non-directory root as drift instead of applying a mirror", () => {
    const desired: DesiredResource = {
      kind: "directory",
      mode: 0o700,
      directories: [],
      files: [],
    };
    const plan = runPlan(plannerInput(
      [resource("root-conflict", "directory", "replace")],
      {
        desired: [desired],
        observed: [{
          state: "present",
          objectKind: "regular",
          digest: digestA,
          executable: false,
        }],
      },
    ));
    expect(plan.actions.map((action) => action.kind)).toEqual(["drift-conflict"]);
  });

  it.each(["directory", "skill"] as const)(
    "preserves implicit parent directories when replacing a %s",
    (kind) => {
      const subject = resource("tree", kind, "replace");
      const input = plannerInput([subject], {
        desired: [{
          kind,
          digest: digestA,
          mode: 0o700,
          directories: [],
          files: [{ path: "references/nested/keep.md", digest: digestA }],
        }],
        observed: [{
          state: "directory",
          objectKind: "directory",
          mode: 0o700,
          files: [
            { path: "references", digest: sha256Hex("canonfig:directory"), objectKind: "directory" },
            { path: "references/nested", digest: sha256Hex("canonfig:directory"), objectKind: "directory" },
            { path: "references/nested/keep.md", digest: digestB, objectKind: "regular" },
            { path: "obsolete", digest: sha256Hex("canonfig:directory"), objectKind: "directory" },
            { path: "obsolete/drop.md", digest: digestB, objectKind: "regular" },
          ],
        }],
      });
      const plan = runPlan(input);
      expect(plan.actions[0]?.detail).toMatchObject({
        kind: "mirror-directory",
        adds: ["references/nested/keep.md"],
        removes: ["obsolete", "obsolete/drop.md"],
      });
      const converged = runPlan({
        ...input,
        observedState: {
          ...input.observedState,
          resources: [{
            resource: subject.id,
            observed: {
              state: "directory",
              objectKind: "directory",
              mode: 0o700,
              files: [
                { path: "references", digest: sha256Hex("canonfig:directory"), objectKind: "directory" },
                { path: "references/nested", digest: sha256Hex("canonfig:directory"), objectKind: "directory" },
                { path: "references/nested/keep.md", digest: digestA, objectKind: "regular" },
              ],
            },
          }],
        },
      });
      expect(converged.actions.map((action) => action.kind)).toEqual(["no-op"]);
    },
  );

  it("treats an exact relative symlink as converged", () => {
    const subject = resource("directory", "directory", "mirror-owned");
    const desired = {
      kind: "directory" as const,
      mode: 0o700,
      directories: [],
      files: [{
        path: "link",
        digest: digestA,
        executable: true,
        mode: 0o777,
        symlinkTo: "../target",
      }],
    };
    const plan = runPlan(plannerInput([subject], {
      desired: [desired],
      observed: [{
        state: "directory",
        objectKind: "directory",
        mode: 0o700,
        files: [{
          path: "link",
          digest: digestA,
          executable: false,
          objectKind: "symlink",
          symlinkTo: "../target",
        }],
      }],
    }));

    expect(plan.actions.map((action) => action.kind)).toEqual(["no-op"]);
  });

  it("plans exact member and root permission changes", () => {
    const subject = resource("directory", "directory", "mirror-owned");
    const desired = {
      kind: "directory" as const,
      mode: 0o750,
      directories: [],
      files: [{
        path: "settings.json",
        digest: digestA,
        executable: false,
        mode: 0o600,
      }],
    };
    const memberMode = runPlan(plannerInput([subject], {
      desired: [desired],
      observed: [{
        state: "directory",
        objectKind: "directory",
        mode: desired.mode,
        files: [{
          path: "settings.json",
          digest: digestA,
          executable: false,
          mode: 0o640,
          objectKind: "regular",
        }],
      }],
    }));
    expect(memberMode.actions[0]?.detail).toMatchObject({
      kind: "mirror-directory",
      adds: ["settings.json"],
      removes: [],
    });

    const rootMode = runPlan(plannerInput([subject], {
      desired: [desired],
      observed: [{
        state: "directory",
        objectKind: "directory",
        mode: 0o700,
        files: [{
          path: "settings.json",
          digest: digestA,
          executable: false,
          mode: 0o600,
          objectKind: "regular",
        }],
      }],
    }));
    expect(rootMode.actions[0]?.detail).toEqual({
      kind: "mirror-directory",
      target: subject.target,
      adds: [],
      removes: [],
    });
  });

  it.each([
    {
      name: "regular to executable",
      desiredExecutable: true,
      observedExecutable: false,
      appliedExecutable: false,
      action: "write-file",
    },
    {
      name: "executable to regular",
      desiredExecutable: false,
      observedExecutable: true,
      appliedExecutable: true,
      action: "write-file",
    },
    {
      name: "local executable drift",
      desiredExecutable: false,
      observedExecutable: true,
      appliedExecutable: false,
      action: "drift-conflict",
    },
    {
      name: "matching executable intent",
      desiredExecutable: true,
      observedExecutable: true,
      appliedExecutable: true,
      action: "no-op",
    },
  ] as const)("plans same-byte executable mode state: $name", ({
    desiredExecutable,
    observedExecutable,
    appliedExecutable,
    action,
  }) => {
    const subject = resource("file", "file", "replace-if-unmodified");
    const desired = {
      kind: "file" as const,
      digest: digestA,
      executable: desiredExecutable,
      mode: desiredExecutable ? 0o700 : 0o600,
    };
    const planned = runPlan(plannerInput([subject], {
      desired: [desired],
      observed: [{
        state: "present",
        objectKind: "regular",
        digest: digestA,
        executable: observedExecutable,
        mode: observedExecutable ? 0o700 : 0o600,
      }],
      applied: [{
        resource: subject.id,
        revision: "previous",
        digest: digestA,
        appliedAt: "2026-08-15T00:00:00Z",
        ownership: "WholeFile",
        kind: "file",
        policy: "replace-if-unmodified",
        target: subject.target,
        executable: appliedExecutable,
        mode: appliedExecutable ? 0o700 : 0o600,
      }],
    }));
    expect(planned.actions[0]?.kind).toBe(action);
    if (action === "write-file") {
      expect(planned.actions[0]?.detail).toMatchObject({
        executable: desiredExecutable,
      });
    }
    if (action === "drift-conflict") {
      expect(planned.actions[0]?.detail).toMatchObject({
        desiredExecutable,
        observedExecutable,
      });
    }
  });

  it("treats a same-byte exact mode change as remote intent", () => {
    expect(detectSkillDrift({
      desiredDigest: digestA,
      observedDigest: digestA,
      lastAppliedDigest: digestA,
      desiredMode: 0o644,
      observedMode: 0o600,
      lastAppliedMode: 0o600,
    })).toBe("remote-only");
  });

  it("does not remove a file whose exact mode changed after apply", () => {
    const subject = resource("removed-file", "file", "replace");
    const input = plannerInput([subject], {
      desired: [{
        kind: "file",
        digest: digestA,
        executable: false,
        mode: 0o600,
      }],
      observed: [{
        state: "present",
        digest: digestA,
        executable: false,
        mode: 0o640,
        objectKind: "regular",
      }],
      applied: [{
        resource: subject.id,
        revision: "previous",
        digest: digestA,
        appliedAt: "2026-08-15T00:00:00Z",
        ownership: "WholeFile",
        kind: "file",
        policy: "replace",
        target: subject.target,
        executable: false,
        mode: 0o600,
      }],
    });
    const plan = runPlan({
      ...input,
      revision: {
        ...input.revision,
        removedResources: [subject.id],
      },
    });
    expect(plan.actions).toEqual([]);
  });

  it("ignores meaningless symlink modes for drift and removal safety", () => {
    const subject = resource("managed-link", "file", "replace-if-unmodified");
    const desired = {
      kind: "file" as const,
      digest: digestA,
      executable: false,
      mode: 0o600,
      symlinkTo: "../target",
    };
    const applied = {
      resource: subject.id,
      revision: "previous",
      digest: digestA,
      appliedAt: "2026-08-15T00:00:00Z",
      ownership: "Symlink" as const,
      kind: "file" as const,
      policy: "replace-if-unmodified" as const,
      target: subject.target,
      symlinkTo: "../target",
    };
    const input = plannerInput([subject], {
      desired: [desired],
      observed: [{
        state: "present",
        digest: digestA,
        executable: false,
        objectKind: "symlink",
        symlinkTo: "../target",
      }],
      applied: [applied],
    });

    expect(runPlan(input).actions[0]?.kind).toBe("no-op");
    expect(runPlan({
      ...input,
      revision: { ...input.revision, removedResources: [subject.id] },
    }).actions[0]?.kind).toBe("remove-resource");
  });

  it("applies a remote-only skill root mode change", () => {
    const subject = resource("skill-mode", "skill", "replace-if-unmodified");
    const treeDigest = directoryEntriesDigest([{
      path: "SKILL.md",
      digest: digestA,
      executable: false,
      mode: 0o600,
      objectKind: "regular",
    }]);
    const desired = {
      kind: "skill" as const,
      digest: treeDigest,
      mode: 0o750,
      directories: [],
      files: [{ path: "SKILL.md", digest: digestA, executable: false, mode: 0o600 }],
    };
    const plan = runPlan(plannerInput([subject], {
      desired: [desired],
      observed: [{
        state: "directory",
        mode: 0o700,
        objectKind: "directory",
        files: [{
          path: "SKILL.md",
          digest: digestA,
          executable: false,
          mode: 0o600,
          objectKind: "regular",
        }],
      }],
      applied: [{
        resource: subject.id,
        revision: "previous",
        digest: treeDigest,
        appliedAt: "2026-08-15T00:00:00Z",
        ownership: "DirectoryEntries",
        kind: "skill",
        policy: "replace-if-unmodified",
        target: subject.target,
        mode: 0o700,
        ownedFiles: [{ path: "SKILL.md", digest: digestA, executable: false, mode: 0o600, objectKind: "regular" }],
      }],
    }));

    expect(plan.actions[0]?.kind).toBe("mirror-directory");
  });

  it.each([
    ["file", "file"],
    ["skill", "skill"],
  ] as const)(
    "reinstalls a missing previously applied %s under replace-if-unmodified",
    (_name, kind) => {
      // Absence is not a local edit. Refusing to reinstall meant deleting a
      // managed skill stopped every run forever with `is missing or
      // unverifiable`, and Canonfig would never put it back.
      const subject = resource(kind, kind, "replace-if-unmodified");
      const plan = runPlan(plannerInput([subject], {
        desired: [desiredForKind(kind)],
        observed: [{ state: "absent" }],
        applied: [{
          resource: subject.id,
          revision: "previous",
          digest: digestA,
          appliedAt: "2026-08-15T00:00:00Z",
          ...(kind === "file" ? { ownership: "WholeFile" as const, executable: false, mode: 0o600 }
            : { ownership: "DirectoryEntries" as const, mode: 0o700, ownedFiles: [{ path: "SKILL.md", digest: digestA, executable: false, mode: 0o600, objectKind: "regular" as const }] }),
          kind,
          policy: "replace-if-unmodified",
          target: subject.target,
        }],
      }));
      expect(plan.actions.map((action) => action.kind)).toEqual([
        kind === "skill" ? "mirror-directory" : "write-file",
      ]);
      expect(plan.actions[0]?.detail).toMatchObject(kind === "skill"
        ? { kind: "mirror-directory", target: subject.target, adds: ["SKILL.md"], removes: [] }
        : { kind: "write-file", target: subject.target, digest: digestA });
    },
  );

  describe("an owned directory that lost some of its items", () => {
    // Two skills Canonfig wrote into one harness skills directory; "two" holds two files.
    const entry = (path: string, digest: typeof digestA) => ({ path, digest, executable: false, mode: 0o600 });
    const ownedFiles = [entry("one/SKILL.md", digestA), entry("two/SKILL.md", digestB), entry("two/README.md", digestC)]
      .map((file) => ({ ...file, objectKind: "regular" as const }));
    const planWith = (present: ReadonlyArray<{ readonly path: string; readonly digest: typeof digestA }>, mode = 0o700, directories: ReadonlyArray<string> = []) => {
      const subject = resource("skills", "directory", "replace-if-unmodified");
      return runPlan(plannerInput([subject], {
        desired: [{ kind: "directory", mode: 0o700, directories: [], files: ownedFiles.map(({ objectKind: _kind, ...file }) => file) }],
        observed: [{
          state: "directory", mode, objectKind: "directory",
          files: [
            ...["one", ...directories].map((path) => ({ path, digest: digestC, executable: true, mode: 0o700, objectKind: "directory" as const })),
            ...present.map((file) => ({ ...entry(file.path, file.digest), objectKind: "regular" as const })),
          ],
        }],
        applied: [{
          resource: subject.id, revision: "previous", digest: directoryEntriesDigest(ownedFiles), appliedAt: "2026-08-15T00:00:00Z",
          ownership: "DirectoryEntries", kind: "directory", policy: "replace-if-unmodified", target: subject.target, mode: 0o700, ownedFiles,
        }],
      }));
    };

    it("puts a whole missing item back when everything still there is unchanged", () => {
      const plan = planWith([{ path: "one/SKILL.md", digest: digestA }]);
      expect(plan.actions.map((action) => action.kind)).toEqual(["mirror-directory"]);
      expect(plan.actions[0]?.detail).toMatchObject({ kind: "mirror-directory", adds: ["two/README.md", "two/SKILL.md"], removes: [] });
    });

    it.each([
      ["an edited owned entry", [{ path: "one/SKILL.md", digest: digestC }], 0o700],
      ["an added entry", [{ path: "one/SKILL.md", digest: digestA }, { path: "one/notes.md", digest: digestC }], 0o700],
      ["a file missing from an item still there", [{ path: "one/SKILL.md", digest: digestA }, { path: "two/SKILL.md", digest: digestB }], 0o700],
      ["a changed root mode", [{ path: "one/SKILL.md", digest: digestA }], 0o755],
    ] as const)("still reports Follower Drift for %s", (_name, present, mode) => {
      expect(planWith(present, mode).actions.map((action) => action.kind)).toEqual(["drift-conflict"]);
    });

    it("still reports Follower Drift when an item is reduced to its empty directory", () => {
      expect(planWith([{ path: "one/SKILL.md", digest: digestA }], 0o700, ["two"]).actions.map((action) => action.kind))
        .toEqual(["drift-conflict"]);
    });
  });

  it.each([
    ["file", "file"],
    ["skill", "skill"],
  ] as const)(
    "still refuses to overwrite an unverifiable %s under replace-if-unmodified",
    (_name, kind) => {
      // Something is there and Canonfig cannot read it, which is a different
      // case from nothing being there at all.
      const subject = resource(kind, kind, "replace-if-unmodified");
      const plan = runPlan(plannerInput([subject], {
        desired: [desiredForKind(kind)],
        observed: [{ state: "unverifiable", reason: "permission denied" }],
        applied: [{
          resource: subject.id,
          revision: "previous",
          digest: digestA,
          appliedAt: "2026-08-15T00:00:00Z",
          ...(kind === "file" ? { ownership: "WholeFile" as const, executable: false, mode: 0o600 }
            : { ownership: "DirectoryEntries" as const, mode: 0o700, ownedFiles: [{ path: "SKILL.md", digest: digestA, executable: false, mode: 0o600, objectKind: "regular" as const }] }),
          kind,
          policy: "replace-if-unmodified",
          target: subject.target,
        }],
      }));
      // A skill reports this as drift, a file as a human action. Either way
      // Canonfig refuses to write over something it cannot read.
      expect(plan.actions.map((action) => action.kind)).toEqual([
        kind === "skill" ? "drift-conflict" : "human-action",
      ]);
      expect(plan.actions.some((action) =>
        action.kind === "write-file" || action.kind === "mirror-directory"
      )).toBe(false);
    },
  );

  it("reports a missing applied skill member as drift without rewriting the skill", () => {
    const subject = resource("skill", "skill", "replace-if-unmodified");
    const desired = {
      kind: "skill" as const,
      digest: digestA,
      mode: 0o700,
      directories: [],
      files: [{ path: "SKILL.md", digest: digestA, executable: false, mode: 0o600 }],
    };
    const plan = runPlan(plannerInput([subject], {
      desired: [desired],
      observed: [{ state: "directory", objectKind: "directory", mode: 0o700, files: [] }],
      applied: [{
        resource: subject.id,
        revision: "previous",
        digest: desired.digest,
        appliedAt: "2026-08-15T00:00:00Z",
        ownership: "DirectoryEntries", mode: 0o700,
        kind: "skill",
        policy: "replace-if-unmodified",
        target: subject.target,
        ownedFiles: desired.files.map((file) => ({ ...file, objectKind: "regular" as const })),
      }],
    }));
    expect(plan.actions.map((action) => action.kind)).toEqual(["drift-conflict"]);
    expect(plan.actions.some((action) => action.kind === "mirror-directory")).toBe(false);
  });

  it.each([
    ["symlink", "replace"],
    ["directory", "replace"],
    ["special", "replace"],
    ["symlink", "replace-if-unmodified"],
  ] as const)(
    "does not converge a %s at a regular-file target under %s",
    (objectKind, policy) => {
      const subject = resource("file", "file", policy);
      const plan = runPlan(plannerInput([subject], {
        observed: [{
          state: "present",
          digest: digestA,
          executable: false,
          objectKind,
          symlinkTo: objectKind === "symlink" ? "/outside" : undefined,
        }],
        applied: policy === "replace-if-unmodified"
          ? [{
            resource: subject.id,
            revision: "previous",
            digest: digestA,
            appliedAt: "2026-08-15T00:00:00Z",
            ownership: "WholeFile", mode: 0o600,
            kind: "file",
            policy,
            target: subject.target,
            executable: false,
          }]
          : [],
      }));
      expect(plan.actions[0]?.kind).not.toBe("no-op");
      expect(plan.actions[0]?.kind).toBe(
        policy === "replace-if-unmodified" ? "drift-conflict" : "write-file",
      );
    },
  );

  it("removes unchanged files recorded as owned by the previous revision", () => {
    const subject = resource("directory", "directory", "mirror-owned");
    const desired = {
      kind: "directory" as const,
      mode: 0o700,
      directories: [],
      files: [{ path: "kept.txt", digest: digestA, executable: false, mode: 0o600 }],
    };
    const previouslyOwned = [
      { path: "kept.txt", digest: digestA, executable: false, mode: 0o600, objectKind: "regular" as const },
      { path: "removed.txt", digest: digestB, executable: false, mode: 0o600, objectKind: "regular" as const },
    ];
    const previousDigest = decode(ContentDigest)(sha256Hex(
      previouslyOwned
        .map((file) => `${file.path}\0${file.digest}\0-`)
        .join("\n"),
    ));
    const input = plannerInput([subject], {
      desired: [desired],
      observed: [{ state: "directory", objectKind: "directory", mode: 0o700, files: previouslyOwned }],
      applied: [{
        resource: subject.id,
        revision: "revision-previous",
        digest: previousDigest,
        appliedAt: "2026-08-15T00:00:00Z",
        ownership: "DirectoryEntries", kind: "directory", policy: "mirror-owned", target: subject.target, mode: 0o700,
        ownedFiles: previouslyOwned.map(({ path, digest, mode }) => ({
          path,
          digest,
          mode,
          executable: false, objectKind: "regular",
        })),
      }],
    });

    const plan = runPlan(input);
    expect(plan.actions[0]?.detail).toEqual({
      kind: "mirror-directory",
      target: subject.target,
      adds: [],
      removes: ["removed.txt"],
    });
  });

  it("preserves an owned directory that contains desired descendants", () => {
    const subject = resource("directory", "directory", "mirror-owned");
    const desired = {
      kind: "directory" as const,
      mode: 0o700,
      directories: [],
      files: [{
        path: "locked/keep.txt",
        digest: digestA,
        executable: false,
        mode: 0o600,
      }],
    };
    const previouslyOwned = [
      {
        path: "locked",
        digest: sha256Hex("canonfig:directory"),
        executable: true,
        mode: 0o500,
        objectKind: "directory" as const,
      },
      {
        path: "locked/keep.txt",
        digest: digestA,
        executable: false,
        mode: 0o600,
        objectKind: "regular" as const,
      },
      {
        path: "locked/obsolete.txt",
        digest: digestB,
        executable: false,
        mode: 0o600,
        objectKind: "regular" as const,
      },
    ];
    const input = plannerInput([subject], {
      desired: [desired],
      observed: [{ state: "directory", objectKind: "directory", mode: 0o700, files: previouslyOwned }],
      applied: [{
        resource: subject.id,
        revision: "revision-previous",
        digest: digestA,
        appliedAt: "2026-08-15T00:00:00Z",
        ownership: "DirectoryEntries", kind: "directory", policy: "mirror-owned", target: subject.target, mode: 0o700,
        ownedFiles: previouslyOwned.map((file) => ({ ...file, objectKind: file.path === "locked" ? "directory" as const : "regular" as const })),
      }],
    });

    expect(runPlan(input).actions[0]?.detail).toEqual({
      kind: "mirror-directory",
      target: subject.target,
      adds: [],
      removes: ["locked/obsolete.txt"],
    });
  });

  it("removes an owned regular file that blocks a desired descendant", () => {
    const subject = resource("directory", "directory", "mirror-owned");
    const desired = {
      kind: "directory" as const,
      mode: 0o700,
      directories: [],
      files: [{
        path: "blocked/value.txt",
        digest: digestA,
        executable: false,
        mode: 0o600,
      }],
    };
    const blockingFile = {
      path: "blocked",
      digest: digestB,
      executable: false,
      mode: 0o600,
      objectKind: "regular" as const,
    };
    const input = plannerInput([subject], {
      desired: [desired],
      observed: [{ state: "directory", objectKind: "directory", mode: 0o700, files: [blockingFile] }],
      applied: [{
        resource: subject.id,
        revision: "revision-previous",
        digest: digestB,
        appliedAt: "2026-08-15T00:00:00Z",
        ownership: "DirectoryEntries", kind: "directory", policy: "mirror-owned", target: subject.target, mode: 0o700,
        ownedFiles: [blockingFile],
      }],
    });

    expect(runPlan(input).actions[0]?.detail).toEqual({
      kind: "mirror-directory",
      target: subject.target,
      adds: ["blocked/value.txt"],
      removes: ["blocked"],
    });
  });

  it("evaluates mirror removal ownership and drift per file", () => {
    const subject = resource("directory", "directory", "mirror-owned");
    const desired = {
      kind: "directory" as const,
      mode: 0o700,
      directories: [],
      files: [{ path: "kept.txt", digest: digestA, executable: false, mode: 0o600 }],
    };
    const observed = [
      { path: "kept.txt", digest: digestA, executable: false, mode: 0o600, objectKind: "regular" as const },
      { path: "clean.txt", digest: digestB, executable: false, mode: 0o600, objectKind: "regular" as const },
      { path: "modified.txt", digest: digestC, executable: false, mode: 0o600, objectKind: "regular" as const },
      { path: "unowned.txt", digest: digestC, executable: false, mode: 0o600, objectKind: "regular" as const },
    ];
    const input = plannerInput([subject], {
      desired: [desired],
      observed: [{ state: "directory", objectKind: "directory", mode: 0o700, files: observed }],
      applied: [{
        resource: subject.id,
        revision: "revision-previous",
        digest: digestA,
        appliedAt: "2026-08-15T00:00:00Z",
        ownership: "DirectoryEntries", kind: "directory", policy: "mirror-owned", target: subject.target, mode: 0o700,
        ownedFiles: [
          { path: "kept.txt", digest: digestA, mode: 0o600, executable: false, objectKind: "regular" },
          { path: "clean.txt", digest: digestB, mode: 0o600, executable: false, objectKind: "regular" },
          { path: "modified.txt", digest: digestB, mode: 0o600, executable: false, objectKind: "regular" },
        ],
      }],
    });

    expect(runPlan(input).actions[0]?.detail).toEqual({
      kind: "mirror-directory",
      target: subject.target,
      adds: [],
      removes: ["clean.txt"],
    });
  });
});

describe("transfer and apply separation", () => {
  it("requires each missing blob once even when multiple resources reuse it", () => {
    const resources = [
      resource("a", "file", "replace", [], [blobA]),
      resource("b", "file", "replace", [], [blobA, blobB]),
    ];
    const plan = runPlan(plannerInput(resources));
    expect(plan.requiredBlobs).toEqual([blobA, blobB]);
    expect(plan.actions.filter((action) => action.kind === "write-file")).toHaveLength(2);
  });

  it("prunes a config key the revision no longer declares", () => {
    // A merge config that declared canonical.removed and then dropped it left
    // the key on the follower with its old value, and the plan read no-op.
    // Only removing the whole resource ever removed an owned key.
    const subject = resource("settings", "config", "merge");
    const desired = desiredForKind("config");
    const plan = runPlan(plannerInput([subject], {
      desired: [desired],
      observed: [{
        state: "present",
        objectKind: "regular",
        digest: digestB,
        executable: false,
      }],
      applied: [{
        resource: subject.id,
        revision: "previous",
        digest: digestB,
        appliedAt: "2026-08-15T00:00:00Z",
        ownership: "ConfigKeys", configFormat: "json",
        kind: "config",
        policy: "merge",
        target: subject.target,
        ownedKeys: [...(desired.kind === "config" ? desired.keys : []), "canonical.removed"],
      }],
    }));

    expect(plan.actions.map((action) => action.kind)).toEqual(["write-config"]);
    expect(plan.actions[0]?.detail).toMatchObject({
      kind: "write-config",
      removes: ["canonical.removed"],
    });
  });

  it("plans two resources whose content is identical", () => {
    // A blob's id is the digest of its content, so two resources with the same
    // published specification share one blob. The planner rejected the repeat,
    // which made every plan fail for such a profile and left the follower
    // unable to converge or to remove anything.
    const resources = [
      resource("a-file", "file", "replace", [], [blobA]),
      resource("c-file", "file", "replace", [], [blobA]),
    ];
    const input = plannerInput(resources);
    const planned = Effect.runSync(planSynchronization({
      ...input,
      revision: {
        ...input.revision,
        blobs: [
          { id: blobA, bytes: 100 },
          { id: blobA, bytes: 100 },
          { id: blobB, bytes: 200 },
        ],
      },
    }));

    // Both files share one required blob and write directly from the revision bundle.
    expect(planned.requiredBlobs).toEqual([blobA]);
    expect(planned.actions.map((action) => `${action.resource}:${action.kind}`)).toEqual([
      "a-file:write-file",
      "c-file:write-file",
    ]);
  });

  it("rejects one blob id claiming two different sizes", () => {
    // Two different contents cannot share a digest, so this is an integrity
    // problem rather than the sharing above.
    const input = plannerInput([resource("a-file", "file", "replace", [], [blobA])]);
    const error = Effect.runSync(Effect.flip(planSynchronization({
      ...input,
      revision: {
        ...input.revision,
        blobs: [
          { id: blobA, bytes: 100 },
          { id: blobA, bytes: 101 },
        ],
      },
    })));

    expect(error._tag).toBe("DuplicatePlannerInputError");
  });

  it("reuses cached blobs without changing Apply Policy behavior", () => {
    const subject = resource("file", "file", "replace", [], [blobA]);
    const plan = runPlan(plannerInput(
      [subject],
      {
        observed: [{ state: "present", objectKind: "regular", digest: digestA, executable: false }],
        availableBlobs: [blobA],
      },
    ));
    expect(plan.requiredBlobs).toEqual([]);
    expect(plan.actions.map((action) => action.kind)).toEqual(["no-op"]);
  });

  it("lists a missing blob in requiredBlobs even when apply is a no-op", () => {
    const subject = resource("file", "file", "replace", [], [blobA]);
    const plan = runPlan(plannerInput(
      [subject],
      { observed: [{ state: "present", objectKind: "regular", digest: digestA, executable: false }] },
    ));
    expect(plan.requiredBlobs).toEqual([blobA]);
    expect(plan.actions.map((action) => action.kind)).toEqual(["no-op"]);
  });

  it.each([
    ["duplicate", ["a", "a"], "PlannerConflictingResourcePathError"],
    ["file-parent", ["a", "a/b"], "PlannerConflictingResourcePathError"],
    ["normalized-alias", ["a/./b"], "PlannerInvalidResourcePathError"],
  ] as const)("rejects an intra-resource %s before creating actions", (
    _name,
    paths,
    expectedTag,
  ) => {
    const subject = resource("tree", "directory", "mirror-owned", [], [blobA]);
    const base = plannerInput([subject], {
      desired: [{
        kind: "directory",
        mode: 0o700,
        directories: [],
        files: paths.map((path) => ({
          path,
          digest: digestA,
          executable: false,
          mode: 0o600,
        })),
      }],
    });
    const error = Effect.runSync(Effect.flip(planSynchronization(base)));
    expect(error._tag).toBe(expectedTag);
  });

  it("rejects authored traversal even when a resolved observation hides it", () => {
    const subject = { ...resource("file", "file", "replace", [], [blobA]), target: "~/../escape" };
    const base = plannerInput([subject]);
    const input = { ...base, observedState: { ...base.observedState,
      resources: base.observedState.resources.map((entry) => ({ ...entry, resolvedTarget: "/home/escape" })),
    } };
    const result = Effect.runSync(Effect.result(planSynchronization(input)));
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") expect(result.failure._tag).toBe("PlannerInvalidResourcePathError");
  });

  it("uses the follower platform case rules before planning a mirror", () => {
    const subject = resource("tree", "directory", "mirror-owned", [], [blobA]);
    const desired = {
      kind: "directory" as const,
      mode: 0o700,
      directories: [],
      files: [
        { path: "Readme.md", digest: digestA, executable: false, mode: 0o600 },
        { path: "README.md", digest: digestB, executable: false, mode: 0o600 },
      ],
    };
    const linuxInput = plannerInput([subject], { desired: [desired] });
    expect(runPlan(linuxInput).actions.map((action) => action.kind))
      .toEqual(["mirror-directory"]);
    const windowsInput = {
      ...linuxInput,
      observedState: { ...linuxInput.observedState, platform: "windows" as const },
    };
    const error = Effect.runSync(Effect.flip(planSynchronization(windowsInput)));
    expect(error._tag).toBe("PlannerConflictingResourcePathError");
    expect(error).toMatchObject({ resource: "tree", conflictsWith: "tree" });
  });

  it("rejects missing metadata for a required blob", () => {
    const input = plannerInput([
      resource("file", "file", "replace", [], [digestC]),
    ]);
    const error = Effect.runSync(Effect.flip(planSynchronization(input)));
    expect(error._tag).toBe("MissingBlobMetadataError");
  });
});

describe("dependency ordering", () => {
  it("topologically orders resources and action prerequisites deterministically", () => {
    const resources = [
      resource("leaf", "file", "replace", ["middle"]),
      resource("root", "file", "replace"),
      resource("middle", "file", "replace", ["root"]),
    ];
    const plan = runPlan(plannerInput(resources));
    expect(plan.actions.map((action) => action.resource)).toEqual([
      "root",
      "middle",
      "leaf",
    ]);
    expect(plan.actions[1]?.before).toEqual([plan.actions[0]?.id]);
    expect(plan.actions[2]?.before).toEqual([plan.actions[1]?.id]);
  });

  it("rejects missing resource dependencies", () => {
    const input = plannerInput([
      resource("leaf", "file", "replace", ["missing"]),
    ]);
    const error = Effect.runSync(Effect.flip(planSynchronization(input)));
    expect(error._tag).toBe("PlannerMissingDependencyError");
  });

  it("rejects resource dependency cycles", () => {
    const input = plannerInput([
      resource("a", "file", "replace", ["b"]),
      resource("b", "file", "replace", ["a"]),
    ]);
    const error = Effect.runSync(Effect.flip(planSynchronization(input)));
    expect(error._tag).toBe("PlannerDependencyCycleError");
    if (error._tag === "PlannerDependencyCycleError") {
      expect(error.cycle).toEqual(["a", "b", "a"]);
    }
  });
});

describe("three-way skill drift", () => {
  it.each([
    { name: "Source path move", desiredPath: "new/SKILL.md", declaredParent: false, observedMode: 0o700, observedDigest: digestA, action: "mirror-directory" },
    { name: "Source declares an implicit parent", desiredPath: "old/SKILL.md", declaredParent: false, observedMode: 0o700, observedDigest: digestA, action: "mirror-directory" },
    { name: "local file edit", desiredPath: "new/SKILL.md", declaredParent: false, observedMode: 0o700, observedDigest: digestB, action: "drift-conflict" },
    { name: "local declared-directory mode edit", desiredPath: "new/SKILL.md", declaredParent: true, observedMode: 0o755, observedDigest: digestA, action: "drift-conflict" },
  ])("handles $name against the correct tree", (entry) => {
    const subject = resource("skill", "skill", "replace-if-unmodified");
    const parent = { path: "old", digest: sha256Hex("canonfig:directory"), objectKind: "directory" as const, mode: 0o700, executable: true };
    const appliedFile = { path: "old/SKILL.md", digest: digestA, objectKind: "regular" as const, mode: 0o600, executable: false };
    const ownedFiles = [...(entry.declaredParent ? [parent] : []), appliedFile];
    const plan = runPlan(plannerInput([subject], {
      desired: [{
        kind: "skill",
        digest: digestB,
        mode: 0o700,
        directories: entry.desiredPath === "old/SKILL.md" ? [{ path: "old", mode: 0o750 }] : [],
        files: [{ ...appliedFile, path: entry.desiredPath }],
      }],
      observed: [{
        state: "directory",
        objectKind: "directory",
        mode: 0o700,
        files: [{ ...parent, mode: entry.observedMode }, { ...appliedFile, digest: entry.observedDigest }],
      }],
      applied: [{
        resource: subject.id,
        revision: "previous",
        digest: directoryEntriesDigest(ownedFiles),
        ownership: "DirectoryEntries", kind: "skill", policy: "replace-if-unmodified", target: subject.target,
        ownedFiles,
        mode: 0o700,
        appliedAt: "2026-08-14T00:00:00Z",
      }],
    }));
    expect(plan.actions.map((action) => action.kind)).toEqual([entry.action]);
  });

  const cases = [
    {
      name: "unchanged",
      desired: digestA,
      observed: digestA,
      applied: digestA,
      expected: "unchanged",
      action: "no-op",
    },
    {
      name: "local-only",
      desired: digestA,
      observed: digestB,
      applied: digestA,
      expected: "local-only",
      action: "drift-conflict",
    },
    {
      name: "remote-only",
      desired: digestB,
      observed: digestA,
      applied: digestA,
      expected: "remote-only",
      action: "mirror-directory",
    },
    {
      name: "converged",
      desired: digestB,
      observed: digestB,
      applied: digestA,
      expected: "converged",
      action: "no-op",
    },
    {
      name: "conflicting",
      desired: digestC,
      observed: digestB,
      applied: digestA,
      expected: "conflicting",
      action: "drift-conflict",
    },
  ] as const;

  for (const entry of cases) {
    it.each(["SKILL.md", "references/SKILL.md"])(`distinguishes ${entry.name} skill state at %s`, (path) => {
      expect(detectSkillDrift({
        desiredDigest: entry.desired,
        observedDigest: entry.observed,
        lastAppliedDigest: entry.applied,
      })).toBe(entry.expected);
      const subject = resource("skill", "skill", "replace-if-unmodified");
      const treeDigest = (digest: typeof digestA) => directoryEntriesDigest([{
        path,
        digest,
        executable: false,
        mode: 0o600,
        objectKind: "regular",
      }]);
      const plan = runPlan(plannerInput(
        [subject],
        {
          desired: [{
            kind: "skill",
            digest: entry.desired,
            mode: 0o700,
            directories: [],
            files: [{
              path,
              digest: entry.desired,
              executable: false,
              mode: 0o600,
            }],
          }],
          observed: [{
            state: "directory",
            mode: 0o700,
            objectKind: "directory",
            files: [...(path.includes("/") ? [{
              path: "references",
              digest: sha256Hex("canonfig:directory"),
              objectKind: "directory" as const,
              mode: 0o700,
              executable: true,
            }] : []), {
              path,
              digest: entry.observed,
              executable: false,
              mode: 0o600,
              objectKind: "regular",
            }],
          }],
          applied: [{
            resource: subject.id,
            revision: "previous",
            digest: treeDigest(entry.applied),
            ownership: "DirectoryEntries", kind: "skill", policy: "replace-if-unmodified", target: subject.target, mode: 0o700,
            ownedFiles: [{ path, digest: entry.applied, executable: false, mode: 0o600, objectKind: "regular" }],
            appliedAt: "2026-08-14T00:00:00Z",
          }],
        },
      ));
      expect(plan.actions.map((action) => action.kind)).toEqual([entry.action]);
      if (entry.action === "drift-conflict") {
        expect(plan.actions.some((action) => action.kind === "write-file")).toBe(false);
      }
    });
  }
});

describe("stable planning and bounded resolution", () => {
  it("is invariant to every unordered input collection", () => {
    const resources = [
      resource("b", "config", "merge", ["a"], [blobB]),
      resource("a", "file", "replace", [], [blobA]),
    ];
    const input = plannerInput(resources);
    const first = runPlan(input);
    const second = runPlan({
      ...input,
      revision: {
        ...input.revision,
        resources: [...input.revision.resources].reverse(),
        desired: [...input.revision.desired].reverse(),
        blobs: [...input.revision.blobs].reverse(),
      },
      observedState: {
        ...input.observedState,
        resources: [...input.observedState.resources].reverse(),
        availableBlobs: [...input.observedState.availableBlobs].reverse(),
      },
      appliedResources: [...input.appliedResources].reverse(),
    });
    expect(second).toEqual(first);
    expect(first.digest).toBe(sha256Hex(first.encoded));
  });

  it("refuses to invent bounds for a tool that declares none", () => {
    // The task used to be given the resource target as its only writable path,
    // which for a tool is the bare executable name, and no origins at all, so
    // the controlled executor could authorize no install action and the task
    // could only succeed if the tool was already present.
    const subject: PublishedResource = {
      ...resource("mac-only", "tool", "ensure"),
      target: "mac-only",
    };
    const plan = runPlan(plannerInput([subject], {
      desired: [{
        kind: "tool",
        toolId: "mac-only",
        recipes: [],
        loginRequired: false,
      }],
      observed: [{ state: "absent" }],
    }));

    expect(plan.actions.map((action) => action.kind)).toEqual(["human-action"]);
    expect(plan.agentTasks).toEqual([]);
    expect(plan.actions[0]?.detail).toMatchObject({
      reason: expect.stringContaining("no declared agent installation bounds"),
    });
  });

  it("leaves an absent tool alone on a platform none of its recipes target", () => {
    const subject: PublishedResource = { ...resource("unix-only", "tool", "ensure"), target: "unix-only" };
    const desired = {
      kind: "tool" as const,
      toolId: "unix-only",
      recipes: [{ platform: "linux" as const, method: "npm" as const, package: "unix-only", version: "1.0.0" }],
      loginRequired: false,
    };
    const onWindows = (observed: ObservedResourceState) => {
      const input = plannerInput([subject], { desired: [desired], observed: [observed] });
      return runPlan({ ...input, observedState: { ...input.observedState, platform: "windows" } });
    };

    expect(onWindows({ state: "absent" }).actions).toEqual([]);
    // Present tools are still checked, and the recipe platform still installs.
    expect(onWindows({ state: "tool" }).actions.map((action) => action.kind)).toEqual(["no-op"]);
    expect(runPlan(plannerInput([subject], { desired: [desired], observed: [{ state: "absent" }] }))
      .actions.map((action) => action.kind)).toEqual(["install-tool"]);
  });

  it("creates a stable bounded Agent Task only when deterministic installation is unavailable", () => {
    const subject = resource("tool", "tool", "ensure");
    const input = plannerInput(
      [subject],
      {
        desired: [{
          kind: "tool",
          toolId: "custom-tool",
          recipes: [],
          loginRequired: false,
          // Bounds are authored. Without them there is nowhere the agent may
          // install, so no task is created.
          agentInstall: {
            paths: ["~/.local/share/canonfig/tools/custom-tool"],
            origins: ["https://registry.npmjs.org"],
          },
        }],
      },
    );
    const plan = runPlan(input);
    expect(plan.actions[0]?.kind).toBe("agent-task");
    expect(plan.agentTasks).toEqual([{
      id: "agent:tool:0",
      resource: "tool",
      summary: "Find an installation recipe for custom-tool",
      desiredOutcome: "Converge tool tool",
      observedEvidence: ["Observed state: absent"],
      allowedPaths: ["~/.local/share/canonfig/tools/custom-tool"],
      allowedExecutables: ["custom-tool"],
      executableAuthorizations: [{
        executable: "custom-tool",
        behavior: "leaf",
      }],
      allowedOrigins: ["https://registry.npmjs.org"],
      forbidden: ["elevation", "login", "restart", "reboot"],
      timeLimitSeconds: 300,
      outputLimitBytes: 65_536,
      verification: { command: ["custom-tool", "--version"] },
    }]);
  });

  it("carries deterministic recipe versions into canonical install actions", () => {
    const subject = resource("tool", "tool", "ensure");
    const versioned = runPlan(plannerInput(
      [subject],
      {
        desired: [{
          kind: "tool",
          toolId: "ripgrep",
          recipes: [{
            platform: "linux",
            method: "apt",
            package: "ripgrep",
            version: "14.1.0",
            source: "package-lock.json",
          }],
          loginRequired: false,
        }],
      },
    ));
    const unversioned = runPlan(plannerInput(
      [subject],
      {
        desired: [{
          kind: "tool",
          toolId: "ripgrep",
          recipes: [{
            platform: "linux",
            method: "apt",
            package: "ripgrep",
          }],
          loginRequired: false,
        }],
      },
    ));

    expect(versioned.actions[0]?.detail).toEqual({
      kind: "install-tool",
      toolId: "ripgrep",
      method: "apt",
      package: "ripgrep",
      version: "14.1.0",
      source: "package-lock.json",
    });
    expect(JSON.parse(versioned.encoded).actions[0].detail.version).toBe("14.1.0");
    expect(unversioned.actions[0]?.detail).toEqual({
      kind: "human-action",
      reason: "Installing ripgrep requires a deterministic apt version",
      instructions: "The reviewed apt recipe for ripgrep has no exact version. Add a deterministic version to the profile, or install the tool manually, then rerun synchronization.",
    });
    expect(JSON.parse(unversioned.encoded).actions[0].detail.kind).toBe("human-action");
  });

  it("keeps a present tool without a matching binary recipe and refuses an absent one", () => {
    const subject = resource("tool", "tool", "ensure");
    const desired: DesiredResource = {
      kind: "tool", toolId: "tool", loginRequired: false,
      // Same platform, other architecture: a platform no recipe names is not this follower's tool at all.
      recipes: [{ platform: "linux", method: "binary", package: "tool", version: "1.0.0", architecture: process.arch === "arm64" ? "x64" : "arm64", entrypoint: "tool", source: "https://example.com/tool", integrity: `sha256-${Buffer.alloc(32).toString("base64")}` }],
    };
    const planFor = (observed: ObservedResourceState) =>
      runPlan(plannerInput([subject], { desired: [desired], observed: [observed] }));
    expect(planFor({ state: "tool" }).actions.map((action) => action.kind)).toEqual(["no-op"]);
    expect(planFor({ state: "absent" }).actions.map((action) => action.kind)).toEqual(["human-action"]);
  });

  it("reinstalls a present tool whose installer reports a version other than an exact pin", () => {
    const subject = resource("isort", "tool", "ensure");
    const desired: DesiredResource = {
      kind: "tool",
      toolId: "isort",
      recipes: [{ platform: "linux", method: "uv", package: "isort", version: "5.13.2", versionPolicy: "exact" }],
      loginRequired: false,
    };
    const present = (installedVersion?: string): ObservedResourceState => ({ state: "tool", installedVersion });
    const planFor = (observed: ObservedResourceState) =>
      runPlan(plannerInput([subject], { desired: [desired], observed: [observed] }));

    const changed = planFor(present("6.0.1"));
    expect(changed.actions[0]?.detail).toEqual({
      kind: "install-tool",
      toolId: "isort",
      method: "uv",
      package: "isort",
      version: "5.13.2",
      replaces: "6.0.1",
    });
    expect(JSON.parse(changed.encoded).actions[0].detail.replaces).toBe("6.0.1");
    // Equal versions, a PEP 440 case difference, and a version the installer
    // cannot report all leave the present tool alone.
    expect(planFor(present("5.13.2")).actions.map((action) => action.kind)).toEqual(["no-op"]);
    expect(planFor(present()).actions.map((action) => action.kind)).toEqual(["no-op"]);
    const prerelease = runPlan(plannerInput([subject], {
      desired: [{ ...desired, recipes: [{ ...desired.recipes[0]!, version: "6.0.0RC1" }] }],
      observed: [present("6.0.0rc1")],
    }));
    expect(prerelease.actions.map((action) => action.kind)).toEqual(["no-op"]);
  });

  describe("tool version policy", () => {
    const subject = resource("codex", "tool", "ensure");
    const codex = (versionPolicy?: "at-least" | "exact"): DesiredResource => ({
      kind: "tool",
      toolId: "codex",
      recipes: [{
        platform: "linux",
        method: "npm",
        package: "@openai/codex",
        version: "0.167.1",
        versionPolicy,
      }],
      loginRequired: false,
    });
    const planFor = (desired: DesiredResource, observed: ObservedResourceState) =>
      runPlan(plannerInput([subject], { desired: [desired], observed: [observed] }));
    // toEqual ignores an undefined `replaces`, so a fresh install compares without one.
    const install = (replaces?: string) => ({
      kind: "install-tool",
      toolId: "codex",
      method: "npm",
      package: "@openai/codex",
      version: "0.167.1",
      replaces,
    });

    it.each([undefined, "at-least"] as const)("keeps a newer installed version and says so (versionPolicy %s)", (versionPolicy) => {
      const plan = planFor(codex(versionPolicy), { state: "tool", installedVersion: "0.172.0" });
      const notice = 'Keeps @openai/codex 0.172.0, which is newer than the pinned 0.167.1 (versionPolicy "at-least"). Set versionPolicy to "exact" to install 0.167.1 instead.';
      expect(plan.actions.map((action) => action.detail)).toEqual([{ kind: "no-op", versionNotice: notice, keptNewerThan: "0.167.1" }]);
      expect(JSON.parse(plan.encoded).actions[0].detail.versionNotice).toBe(notice);
    });

    it("leaves an exactly matching installation alone without a notice", () => {
      expect(planFor(codex(), { state: "tool", installedVersion: "0.167.1" }).actions.map((action) => action.detail))
        .toEqual([{ kind: "no-op" }]);
    });

    it("upgrades an older installed version to the pin", () => {
      expect(planFor(codex(), { state: "tool", installedVersion: "0.160.0" }).actions.map((action) => action.detail))
        .toEqual([install("0.160.0")]);
    });

    it("installs a missing tool at the pin", () => {
      expect(planFor(codex(), { state: "absent" }).actions.map((action) => action.detail)).toEqual([install()]);
    });

    it("downgrades a newer installed version when the pin is exact", () => {
      expect(planFor(codex("exact"), { state: "tool", installedVersion: "0.172.0" }).actions.map((action) => action.detail))
        .toEqual([install("0.172.0")]);
    });

    it("installs the pin over a pre-release of the pinned version", () => {
      expect(planFor(codex(), { state: "tool", installedVersion: "0.167.1-alpha.3" }).actions.map((action) => action.detail))
        .toEqual([install("0.167.1-alpha.3")]);
    });

    it("keeps a pre-release of a newer version", () => {
      expect(planFor(codex(), { state: "tool", installedVersion: "0.173.0-alpha.1" }).actions.map((action) => action.kind))
        .toEqual(["no-op"]);
    });

    it("says an equivalent version is kept rather than newer", () => {
      const plan = planFor(codex(), { state: "tool", installedVersion: "0.167.1+build.7" });
      expect(plan.actions[0]?.detail).toMatchObject({ kind: "no-op", versionNotice: expect.stringContaining("equivalent to the pinned 0.167.1") });
      expect(JSON.parse(plan.encoded).actions[0].detail.keptNewerThan).toBeUndefined();
    });

    it("installs the pin when the installed version cannot be ordered", () => {
      const isort: DesiredResource = {
        kind: "tool",
        toolId: "isort",
        recipes: [{ platform: "linux", method: "uv", package: "isort", version: "5.13.2" }],
        loginRequired: false,
      };
      const plan = runPlan(plannerInput([resource("isort", "tool", "ensure")], {
        desired: [isort],
        observed: [{ state: "tool", installedVersion: "6.0.0rc1" }],
      }));
      expect(plan.actions[0]?.detail).toMatchObject({ kind: "install-tool", version: "5.13.2", replaces: "6.0.0rc1" });
    });

    it("upgrades an apt tool when installed version is below the Debian minimum", () => {
      const aptTool = (version: string): DesiredResource => ({
        kind: "tool",
        toolId: "demo-apt",
        recipes: [{ platform: "linux", method: "apt", package: "demo-apt", version, versionPolicy: "at-least" }],
        loginRequired: false,
      });
      const upgrade = runPlan(plannerInput([resource("demo-apt", "tool", "ensure")], {
        desired: [aptTool("1.2.0")],
        observed: [{ state: "tool", installedVersion: "1.2" }],
      }));
      expect(upgrade.actions[0]?.detail).toMatchObject({
        kind: "install-tool",
        method: "apt",
        package: "demo-apt",
        version: "1.2.0",
        replaces: "1.2",
      });
      const keptNewer = runPlan(plannerInput([resource("demo-apt", "tool", "ensure")], {
        desired: [aptTool("1.2.0")],
        observed: [{ state: "tool", installedVersion: "1.2.0-1" }],
      }));
      expect(keptNewer.actions[0]?.detail).toMatchObject({
        kind: "no-op",
        versionNotice: expect.stringContaining("newer than the pinned 1.2.0"),
      });
      const keptEquivalent = runPlan(plannerInput([resource("demo-apt", "tool", "ensure")], {
        desired: [aptTool("1.2")],
        observed: [{ state: "tool", installedVersion: "1.2-0" }],
      }));
      expect(keptEquivalent.actions[0]?.detail).toMatchObject({
        kind: "no-op",
        versionNotice: expect.stringContaining("equivalent to the pinned 1.2"),
      });
    });
  });

  it("routes remote npm-family artifacts without integrity to Human Action Required", () => {
    const subject = resource("tool", "tool", "ensure");
    const plan = runPlan(plannerInput(
      [subject],
      {
        desired: [{
          kind: "tool",
          toolId: "tool",
          recipes: [{
            platform: "linux",
            method: "npm",
            package: "tool",
            version: "1.2.3",
            source: "https://registry.npmjs.org/tool/-/tool-1.2.3.tgz",
          }],
          loginRequired: false,
        }],
      },
    ));
    expect(plan.actions).toEqual([
      expect.objectContaining({
        kind: "human-action",
        detail: expect.objectContaining({
          reason: "Installing tool requires a reviewed npm artifact integrity",
        }),
      }),
    ]);
    expect(plan.actions.some((action) => action.kind === "install-tool")).toBe(false);
  });

  it("routes reviewed source recipes to Human Action Required", () => {
    const subject = resource("tool", "tool", "ensure");
    const plan = runPlan(plannerInput(
      [subject],
      {
        desired: [{
          kind: "tool",
          toolId: "source-tool",
          recipes: [{
            platform: "linux",
            method: "source",
            package: "https://github.com/example/source-tool",
            version: "v7.0.0",
          }],
          loginRequired: false,
        }],
      },
    ));
    expect(plan.actions).toEqual([
      expect.objectContaining({
        kind: "human-action",
        detail: expect.objectContaining({
          kind: "human-action",
          reason: "Installing source-tool from source requires Human Action Required",
        }),
      }),
    ]);
    expect(plan.actions.some((action) => action.kind === "install-tool")).toBe(false);
  });

  it.each([
    "HTTPS://registry.npmjs.org/tool/-/tool-1.2.3.tgz",
    "https://REGISTRY.NPMJS.ORG/tool/-/tool-1.2.3.tgz",
    "https://registry.npmjs.org:443/tool/-/tool-1.2.3.tgz",
    "https://registry.npmjs.org/tool/../tool/-/tool-1.2.3.tgz",
    "https://registry.npmjs.org/tool/-/tool-1.2.3.tgz%23fragment",
    "https://registry.npmjs.org/tool/-/tool-1.2.3.tgz#fragment",
    "https://user:password@registry.npmjs.org/tool/-/tool-1.2.3.tgz",
  ])("rejects noncanonical npm artifact sources before planning: %s", (source) => {
    const subject = resource("tool", "tool", "ensure");
    expect(() => runPlan(plannerInput(
      [subject],
      {
        desired: [{
          kind: "tool",
          toolId: "tool",
          recipes: [{
            platform: "linux",
            method: "npm",
            package: "tool",
            version: "1.2.3",
            source: { source, integrity: "sha512-c2FtcGxl" },
          }],
          loginRequired: false,
        }],
      },
    ))).toThrow();
  });

  it.each(["npm", "pnpm", "bun"] as const)(
    "routes a %s custom tarball recipe to Human Action Required at planning",
    (method) => {
      const subject = resource("tool", "tool", "ensure");
      const toolId = `${method}-tool`;
      const plan = runPlan(plannerInput(
        [subject],
        {
          desired: [{
            kind: "tool",
            toolId,
            recipes: [{
              platform: "linux",
              method,
              package: toolId,
              version: "1.2.3",
              source: {
                source: `https://registry.npmjs.org/${toolId}/-/${toolId}-1.2.3.tgz`,
                integrity: "sha512-c2FtcGxl",
              },
            }],
            loginRequired: false,
          }],
        },
      ));
      expect(plan.actions).toEqual([
        expect.objectContaining({
          kind: "human-action",
          detail: expect.objectContaining({
            kind: "human-action",
            reason: `Installing ${toolId} with ${method} requires Human Action Required`,
          }),
        }),
      ]);
      expect(plan.actions.some((action) => action.kind === "install-tool")).toBe(false);
    },
  );

  it("routes Cargo scripts-disabled recipes to Human Action Required", () => {
    const subject = resource("tool", "tool", "ensure");
    const plan = runPlan(plannerInput(
      [subject],
      {
        desired: [{
          kind: "tool",
          toolId: "cargo-tool",
          recipes: [{
            platform: "linux",
            method: "cargo",
            package: "cargo-tool",
            version: "1.2.3",
          }],
          loginRequired: false,
        }],
      },
    ));
    expect(plan.actions).toEqual([
      expect.objectContaining({
        kind: "human-action",
        detail: expect.objectContaining({
          kind: "human-action",
          reason: "Installing cargo-tool with Cargo requires Human Action Required",
        }),
      }),
    ]);
    expect(plan.actions.some((action) => action.kind === "install-tool")).toBe(false);
  });


  it.each([
    ["npm", "@scope/tool", "latest"],
    ["pnpm", "@scope/tool", "^1.2.3"],
    ["bun", "@scope/tool", "1.2"],
    ["brew", "tool", "1.2/3"],
    ["homebrew", "tool", "1.2/3"],
    ["winget", "Example.Tool", "1.2/3"],
    ["uv", "tool", "1.2/3"],
    ["cargo", "tool", "latest"],
    ["apt", "tool", "1.2/3"],
    ["source", "tool", "../bad"],
  ] as const)(
    "rejects malformed %s recipe versions before creating an install action",
    (method, packageName, version) => {
      const subject = resource("tool", "tool", "ensure");
      const error = Effect.runSync(Effect.flip(planSynchronization(plannerInput(
        [subject],
        {
          desired: [{
            kind: "tool",
            toolId: "tool",
            recipes: [{
              platform: "linux",
              method,
              package: packageName,
              version,
            }],
            loginRequired: false,
          }],
        },
      ))));
      expect(error._tag).toBe("PlannerInvalidRecipeError");
    },
  );

  it.each([undefined, "1.2.3"] as const)(
    "rejects unknown %s recipe methods before creating an install action",
    (version) => {
      const subject = resource("tool", "tool", "ensure");
      const recipe = {
        platform: "linux",
        method: "apt" satisfies RecipeMethod,
        package: "tool",
      };
      // SAFETY: Deliberately mutates a valid recipe to verify hostile planner
      // input is rejected at runtime.
      Object.assign(recipe, {
        method: "unknown-installer",
      });
      const candidate = version === undefined
        ? recipe
        : Object.assign(recipe, { version });
      const error = Effect.runSync(Effect.flip(planSynchronization(plannerInput(
        [subject],
        {
          desired: [{
            kind: "tool",
            toolId: "tool",
            recipes: [candidate],
            loginRequired: false,
          }],
        },
      ))));
      expect(error._tag).toBe("PlannerInvalidRecipeError");
    },
  );

  it.each([
    ["dist-tag", "@scope/tool", "latest"],
    ["range", "@scope/tool", "^1.2.3"],
    ["URL", "@scope/tool", "https://registry.npmjs.org/tool.tgz"],
    ["Git", "@scope/tool", "git+https://github.com/example/tool.git#v1.2.3"],
    ["GitHub", "@scope/tool", "github:example/tool"],
    ["alias", "alias@npm:real-tool", "1.2.3"],
    ["file", "@scope/tool", "file:../tool"],
    ["workspace", "@scope/tool", "workspace:*"],
    ["link", "@scope/tool", "link:../tool"],
    ["encoded", "@scope/tool", "1.2.3%2Ftool"],
    ["option", "@scope/tool", "--ignore-scripts"],
    ["separator", "@scope/tool", "1.2.3;--ignore-scripts"],
  ])("rejects npm %s recipe before creating an install action", (_name, packageName, version) => {
    const subject = resource("tool", "tool", "ensure");
    const error = Effect.runSync(Effect.flip(planSynchronization(plannerInput(
      [subject],
      {
        desired: [{
          kind: "tool",
          toolId: "tool",
          recipes: [{
            platform: "linux",
            method: "npm",
            package: packageName,
            version,
          }],
          loginRequired: false,
        }],
      },
    ))));
    expect(error._tag).toBe("PlannerInvalidRecipeError");
  });
  it("escalates reviewed build-hook recipes when descendants cannot be sandboxed", () => {
    const subject = resource("tool", "tool", "ensure");
    const plan = runPlan(plannerInput(
      [subject],
      {
        desired: [{
          kind: "tool",
          toolId: "native-tool",
          recipes: [{
            platform: "linux",
            method: "npm",
            package: "native-tool",
            version: "1.0.0",
            buildPolicy: {
              mode: "required",
              reviewedBy: "reviewer",
              reviewedAt: "2026-08-16T00:00:00Z",
              executables: ["node-gyp"],
              paths: ["/tmp/native-tool"],
              origins: ["https://registry.npmjs.org"],
              capabilities: ["execute", "read-files", "write-files"],
              steps: [{
                executable: "node-gyp",
                arguments: ["rebuild"],
              }],
            },
          }],
          loginRequired: false,
        }],
      },
    ));
    expect(plan.actions).toEqual([
      expect.objectContaining({
        kind: "human-action",
        detail: expect.objectContaining({
          kind: "human-action",
          reason: "Installing native-tool requires reviewed build hooks",
        }),
      }),
    ]);
  });

  it("routes a reviewed uv sdist recipe to Human Action Required before execution", () => {
    const subject = resource("tool", "tool", "ensure");
    const plan = runPlan(plannerInput(
      [subject],
      {
        desired: [{
          kind: "tool",
          toolId: "sdist-tool",
          recipes: [{
            platform: "linux",
            method: "uv",
            package: "sdist-tool",
            version: "2.0.0",
            buildPolicy: {
              mode: "required",
              reviewedBy: "reviewer",
              reviewedAt: "2026-08-16T00:00:00Z",
              executables: ["python"],
              paths: ["/tmp/sdist-tool"],
              origins: ["https://pypi.org"],
              capabilities: ["execute", "read-files", "write-files"],
              steps: [{
                executable: "python",
                arguments: ["-m", "build"],
              }],
            },
          }],
          loginRequired: false,
        }],
      },
    ));
    expect(plan.actions).toEqual([
      expect.objectContaining({
        kind: "human-action",
        detail: expect.objectContaining({
          kind: "human-action",
          reason: "Installing sdist-tool requires reviewed build hooks",
        }),
      }),
    ]);
    expect(plan.actions.some((action) => action.kind === "install-tool")).toBe(false);
  });

  it("rejects duplicate planner evidence rather than depending on input order", () => {
    const input = plannerInput([resource("file", "file", "replace")]);
    const duplicate = {
      ...input,
      observedState: {
        ...input.observedState,
        resources: [
          input.observedState.resources[0],
          input.observedState.resources[0],
        ],
      },
    };
    const error = Effect.runSync(Effect.flip(planSynchronization(duplicate)));
    expect(error._tag).toBe("DuplicatePlannerInputError");
  });
});
