import { describe, expect, it } from "vitest";
import { assertAutomaticSelection, automaticSkillUpdates, type AutomaticSkillOperations } from "../../src/skills/automatic.ts";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseSkillsArguments, runSkillsCli } from "../../src/skills/cli.ts";
import type { TrackedSkill, SkillCheck, SkillConfig, SkillLocation } from "../../src/skills/manager.ts";

const skill: TrackedSkill = { name: "demo", path: "skills/demo", source: "https://example.invalid/skills.git", ref: "main", subdir: "demo", commit: "a".repeat(40), digest: "b".repeat(64) };
const check: SkillCheck = { name: "demo", path: skill.path, previousCommit: skill.commit, nextCommit: "c".repeat(40), previousDigest: skill.digest, nextDigest: "d".repeat(64), status: "update-available", added: [], changed: ["SKILL.md"], removed: [] };
const location: SkillLocation = { root: process.cwd(), config: "skills-sources.json" };

interface RecordedHarness {
  readonly operations: AutomaticSkillOperations;
  readonly checkCalls: Array<{ readonly location: SkillLocation; readonly names: readonly string[] }>;
  readonly updateCalls: Array<{ readonly location: SkillLocation; readonly names: readonly string[] }>;
  readonly sleepCalls: Array<{ readonly milliseconds: number; readonly signal: AbortSignal | undefined }>;
  readonly passes: Array<{ readonly checks: readonly SkillCheck[]; readonly pass: number }>;
  readonly onPass: (checks: readonly SkillCheck[], pass: number) => void;
}

function createHarness(overrides?: {
  readonly list?: () => Promise<SkillConfig>;
  readonly update?: AutomaticSkillOperations["update"];
  readonly sleep?: AutomaticSkillOperations["sleep"];
}): RecordedHarness {
  const checkCalls: Array<{ readonly location: SkillLocation; readonly names: readonly string[] }> = [];
  const updateCalls: Array<{ readonly location: SkillLocation; readonly names: readonly string[] }> = [];
  const sleepCalls: Array<{ readonly milliseconds: number; readonly signal: AbortSignal | undefined }> = [];
  const passes: Array<{ readonly checks: readonly SkillCheck[]; readonly pass: number }> = [];
  const operations: AutomaticSkillOperations = {
    list: async () => overrides?.list ? overrides.list() : { version: 1 as const, skills: [{ ...skill }] },
    check: async (targetLocation, names) => {
      checkCalls.push({ location: targetLocation, names });
      return [check];
    },
    update: async (targetLocation, names, ops, guard, expected) => {
      updateCalls.push({ location: targetLocation, names });
      if (overrides?.update) return overrides.update(targetLocation, names, ops, guard, expected);
      guard?.({ version: 1, skills: [{ ...skill }] });
      return [check];
    },
    sleep: async (milliseconds, signal) => {
      sleepCalls.push({ milliseconds, signal });
      if (overrides?.sleep) await overrides.sleep(milliseconds, signal);
    },
  };
  return {
    operations,
    checkCalls,
    updateCalls,
    sleepCalls,
    passes,
    onPass: (checks, pass) => { passes.push({ checks, pass }); },
  };
}

describe("automatic upstream skill updates", () => {
  it("emits the documented zero-pass JSON envelope without data", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "canonfig-auto-empty-"));
    try {
      await writeFile(path.join(root, "skills-sources.json"), JSON.stringify({ version: 1, skills: [] }));
      const output: string[] = [];
      let exit = -1;
      await runSkillsCli(["auto", "--root", root, "--json"], {
        writeStdout: (text) => { output.push(text); },
        writeStderr: (text) => { throw new Error(text); },
        setExitCode: (code) => { exit = code; },
      });
      expect(output).toHaveLength(1);
      const envelope = JSON.parse(output[0]!);
      expect(envelope).toMatchObject({ command: "skills.auto", exitCode: 0, message: "No automatic update pass ran" });
      expect(envelope).not.toHaveProperty("data");
      expect(exit).toBe(0);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("previews only once by default, without an update or timer", async () => {
    const harness = createHarness();
    expect(await automaticSkillUpdates(location, [], { apply: false, once: false, intervalSeconds: 86400, onPass: harness.onPass }, harness.operations)).toBe(1);
    expect(harness.checkCalls).toEqual([{ location, names: ["demo"] }]);
    expect(harness.updateCalls).toHaveLength(0);
    expect(harness.sleepCalls).toHaveLength(0);
    expect(harness.passes).toEqual([{ checks: [check], pass: 1 }]);
  });

  it("applies one pass for a scheduler without sleeping", async () => {
    const harness = createHarness();
    expect(await automaticSkillUpdates(location, [], { apply: true, once: true, intervalSeconds: 60, onPass: harness.onPass }, harness.operations)).toBe(1);
    expect(harness.updateCalls).toHaveLength(1);
    expect(harness.sleepCalls).toHaveLength(0);
  });

  it("runs non-overlapping passes and cancels during the wait", async () => {
    const controller = new AbortController();
    const harness = createHarness({
      sleep: async (_milliseconds, signal) => {
        controller.abort();
        expect(signal?.aborted).toBe(true);
        throw new Error("aborted");
      },
    });
    expect(await automaticSkillUpdates(location, [], { apply: true, once: false, intervalSeconds: 60, signal: controller.signal, onPass: harness.onPass }, harness.operations)).toBe(1);
    expect(harness.updateCalls).toHaveLength(1);
    expect(harness.sleepCalls).toEqual([{ milliseconds: 60000, signal: controller.signal }]);
  });

  it("holds the command lease during each pass and never while it sleeps", async () => {
    const controller = new AbortController();
    let held = 0;
    const hold = () => { held += 1; return () => { held -= 1; }; };
    const harness = createHarness({
      update: async () => { expect(held).toBe(1); return [check]; },
      sleep: async () => { expect(held).toBe(0); controller.abort(); throw new Error("aborted"); },
    });
    expect(await automaticSkillUpdates(location, [], { apply: true, once: false, intervalSeconds: 60, signal: controller.signal, onPass: harness.onPass, hold }, harness.operations)).toBe(1);
    expect(harness.sleepCalls).toHaveLength(1);
    expect(held).toBe(0);
  });

  it("stops on a local-edit, fetch, recovery or write failure without retry", async () => {
    const harness = createHarness({
      update: async () => { throw new Error("Local edits"); },
    });
    await expect(automaticSkillUpdates(location, [], { apply: true, once: false, intervalSeconds: 60, onPass: harness.onPass }, harness.operations)).rejects.toThrow("Local edits");
    expect(harness.sleepCalls).toHaveLength(0);
  });

  it("freezes the selected source identities but permits updater-owned baselines to advance", () => {
    expect(() => assertAutomaticSelection([{ ...skill, commit: "d".repeat(40), digest: "e".repeat(64) }], [skill])).not.toThrow();
    for (const patch of [{ ref: "other" }, { path: "other" }, { source: "https://example.invalid/other.git" }, { subdir: "other" }]) {
      expect(() => assertAutomaticSelection([{ ...skill, ...patch }], [skill])).toThrow("changed or removed");
    }
    expect(() => assertAutomaticSelection([], [skill])).toThrow("changed or removed");
    expect(() => assertAutomaticSelection([skill, { ...skill, name: "new" }], [skill])).not.toThrow();
  });

  it("validates the frozen identity inside the update transaction", async () => {
    const harness = createHarness({
      update: async (_location, _names, _operations, guard) => {
        guard?.({ version: 1, skills: [{ ...skill, ref: "changed" }] });
        return [check];
      },
    });
    await expect(automaticSkillUpdates(location, [], { apply: true, once: true, intervalSeconds: 60, onPass: harness.onPass }, harness.operations)).rejects.toThrow("changed or removed");
  });

  it("rejects unknown selections and invalid intervals before mutation", async () => {
    const harness = createHarness();
    await expect(automaticSkillUpdates(location, ["unknown"], { apply: true, once: true, intervalSeconds: 60, onPass: harness.onPass }, harness.operations)).rejects.toThrow("not tracked");
    for (const intervalSeconds of [0, 59, 1.5, Infinity, 604801]) {
      await expect(automaticSkillUpdates(location, [], { apply: true, once: true, intervalSeconds, onPass: harness.onPass }, harness.operations)).rejects.toThrow("interval");
    }
    expect(harness.updateCalls).toHaveLength(0);
  });

  it("parses explicit automatic operation flags without accepting them elsewhere", () => {
    expect(parseSkillsArguments(["auto", "--apply", "--once", "--interval", "60"])).toMatchObject({ command: "auto", apply: true, once: true, intervalSeconds: 60 });
    expect(parseSkillsArguments(["auto", "--dry-run"])).toMatchObject({ apply: false, intervalSeconds: 86400 });
    for (const args of [["auto", "--interval", "1h"], ["auto", "--apply", "--dry-run"], ["update", "--once"], ["list", "--interval", "60"]]) {
      expect(() => parseSkillsArguments(args)).toThrow();
    }
  });

  it("does nothing for an empty or pre-aborted selection", async () => {
    const controller = new AbortController();
    controller.abort();
    const abortedHarness = createHarness();
    expect(await automaticSkillUpdates(location, [], { apply: true, once: false, intervalSeconds: 60, signal: controller.signal, onPass: abortedHarness.onPass }, abortedHarness.operations)).toBe(0);
    const emptyHarness = createHarness({ list: async () => ({ version: 1, skills: [] }) });
    expect(await automaticSkillUpdates(location, [], { apply: true, once: false, intervalSeconds: 60, onPass: emptyHarness.onPass }, emptyHarness.operations)).toBe(0);
    expect(abortedHarness.updateCalls).toHaveLength(0);
    expect(emptyHarness.updateCalls).toHaveLength(0);
  });
});
