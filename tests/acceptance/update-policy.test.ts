import { afterEach, describe, expect, it } from "vitest";
import { parseVersion, update } from "../../src/runtime/update/core.ts";
import { createGuiUpdateFixture, previous, type GuiUpdateFixture } from "../gui/update-fixture.ts";

const machines: GuiUpdateFixture[] = [];
afterEach(async () => {
  for (const machine of machines.splice(0)) await machine.cleanup();
});

const [major, minor, patch] = parseVersion(previous);
const nextPatch = `${major}.${minor}.${patch + 1}`;
const nextMinor = `${major}.${minor + 1}.2`;
const nextMajor = `${major + 1}.3.2`;

async function fixture(releases: readonly string[]) {
  const machine = await createGuiUpdateFixture({ fixtureRuntime: true, releases });
  machines.push(machine);
  return machine;
}

describe("update release policy with real npm and an isolated registry", () => {
  it("picks a newer same-major minor and reports but never selects a newer major", async () => {
    const machine = await fixture([nextPatch, nextMinor, nextMajor, `${major}.${minor + 2}.0-beta.1`]);
    const result = await update(machine.root, false, "manual", {
      home: machine.home,
      npmCli: machine.npmCli,
    });
    expect(result).toMatchObject({ status: "available", candidate: nextMinor });
    expect(result.detail).toContain("Source and Followers only pair on the same major.minor");
    expect(result.detail).toContain("a new major is available");
    expect(result.detail).toContain(`npm install --global @microck/canonfig@${nextMajor}`);
  }, 60_000);

  it("remains current when only a newer major or prerelease exists", async () => {
    const machine = await fixture([nextMajor, `${major}.${minor + 1}.0-rc.1`]);
    expect(await update(machine.root, false, "manual", {
      home: machine.home,
      npmCli: machine.npmCli,
    })).toMatchObject({
      status: "current",
      candidate: previous,
      detail: expect.stringContaining("a new major is available"),
    });
  }, 60_000);

  it("activates a newer same-major release, retains a backup, and reports current on re-check", async () => {
    const machine = await fixture([nextMinor]);
    const result = await update(machine.root, true, "manual", {
      home: machine.home,
      npmCli: machine.npmCli,
    });
    expect(result).toMatchObject({ status: "updated", candidate: nextMinor });
    expect(machine.version()).toBe(nextMinor);
    expect(result.detail).toContain("Retained previous package at");
    expect(result.detail).toContain("Source and Followers only pair on the same major.minor");

    const recheck = await update(machine.root, false, "manual", {
      home: machine.home,
      npmCli: machine.npmCli,
    });
    expect(recheck).toMatchObject({ status: "current", candidate: nextMinor });
  }, 60_000);
});
