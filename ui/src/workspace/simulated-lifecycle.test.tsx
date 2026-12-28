/// <reference types="node" />
import assert from "node:assert/strict";
import { matchesGlob } from "node:path";
import { after, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, useLayoutEffect, type ReactNode } from "react";
import type { Setup } from "@/onboarding/onboarding";
import type { Workspace } from "./workspace-types";
GlobalRegistrator.register({ url: "http://localhost/follower/sync" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
// Navigation preference modules need the isolated browser before loading.
const { SimulatedWorkspaceProvider } = await import("./simulated-store");
const { SharedStateProvider, seedSharedValue, sharedKey, useSharedReader, useSharedState, useWorkspace } = await import("./store");
const { createRoot } = await import("react-dom/client");
after(async () => { await GlobalRegistrator.unregister(); });
let ws: Workspace;
function Probe() {
  const current = useWorkspace();
  useLayoutEffect(() => { ws = current; }, [current]);
  return null;
}
async function fixture(role: "source" | "follower", setup: Setup | null = null, page?: ReactNode) {
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<SimulatedWorkspaceProvider route={{ kind: "workspace", role, view: role === "source" ? "profile" : "sync", focus: null, profileTab: "items", machinesMode: "map" }} navigate={() => {}} setup={setup}><Probe />{page}</SimulatedWorkspaceProvider>));
  return async () => { await act(async () => root.unmount()); container.remove(); };
}
async function wait(ms: number) { await act(async () => { await delay(ms); }); }

it("uses the seeded shared value for the first edit and keeps the draft across pages", async () => {
  const draftKey = sharedKey("default");
  const seed = [seedSharedValue(draftKey, "seed")];
  const container = document.createElement("div");
  const root = createRoot(container);
  function EditPage() {
    const [draft, setDraft] = useSharedState(draftKey);
    return <button onClick={() => setDraft((current) => `${current} draft`)}>{draft}</button>;
  }
  function ReadPage() {
    const readDraft = useSharedReader(draftKey);
    return <p>{readDraft()}</p>;
  }
  try {
    await act(async () => root.render(<SharedStateProvider initial={() => seed}><EditPage /></SharedStateProvider>));
    const edit = container.querySelector("button");
    assert.ok(edit);
    assert.equal(edit.textContent, "seed");
    await act(async () => edit.click());
    await act(async () => root.render(<SharedStateProvider initial={() => seed}><ReadPage /></SharedStateProvider>));
    assert.equal(container.textContent, "seed draft");
  } finally {
    await act(async () => root.unmount());
  }
});

it("checks the demo's pinned tools and raises only the chosen ones", async () => {
  const close = await fixture("source");
  try {
    await act(async () => ws.toolUpdates.check());
    assert.equal(ws.toolUpdates.busy, true);
    await wait(750);
    const checked = ws.toolUpdates.report?.recipes ?? [];
    assert.deepEqual(new Set(checked.map(({ tool, status }) => `${tool} ${status}`)), new Set(["gh manual", "biome outdated", "typescript held", "cuda-toolkit manual"]));
    assert.deepEqual(checked.filter(({ verificationWarning }) => verificationWarning).map(({ tool }) => tool), ["biome", "biome", "biome"]);
    await act(async () => { await ws.toolUpdates.raise("demo", checked.filter(({ tool }) => tool === "biome")); });
    const biome = ws.resources.find(({ id }) => id === "tools/biome");
    assert.equal(biome?.detail.Linux, "npm install -g @biomejs/biome@2.3.8");
    assert.equal(biome?.detail["verify.expectContains"], "2.2.0");
    assert.ok(ws.pending.some(({ id, change }) => id === "tools/biome" && change === "modified"));
    assert.equal(ws.pending.some(({ id }) => id === "tools/typescript"), false);
    await act(async () => ws.toolUpdates.check());
    await wait(750);
    assert.ok(ws.toolUpdates.report?.recipes.filter(({ tool }) => tool === "biome").every(({ status }) => status === "current"));
  } finally { await close(); }
});

it("keeps Source and Follower onboarding choices ahead of demo defaults", async () => {
  const closeSource = await fixture("source", {
    role: "source", profileName: "My Profile", harnesses: [], imported: [], service: "manual", port: 17342, scan: false,
  });
  try {
    assert.equal(ws.serviceInstalled, false);
    assert.deepEqual(ws.skillSources, []);
  } finally {
    await closeSource();
  }
  const closeFollower = await fixture("follower", { role: "follower", name: "My Follower", tunnel: false, schedule: false, excluded: [] });
  try {
    assert.equal(ws.tunnelConfigured, false);
    assert.equal(ws.followerSchedule, null);
  } finally {
    await closeFollower();
  }
});

it("moves a detached change into this machine's own skills", async () => {
  const close = await fixture("follower");
  try {
    const change = ws.shield.data?.changes.find(({ item }) => item === "skills/code-review");
    assert.ok(change);
    await act(async () => { await ws.shield.run({ action: "decide-change", decision: "detach", item: change.item, digest: change.digest }); });
    assert.equal(ws.shield.data?.changes.some(({ item }) => item === change.item), false);
    assert.ok(ws.local.some(({ id }) => id === "skills/code-review"));
  } finally { await close(); }
});

it("reviews exactly the selected private copies and leaves a missing replacement alone", async () => {
  const { ShieldView } = await import("./shield");
  const { TooltipProvider } = await import("../components/ui/tooltip");
  const close = await fixture("source", null, <TooltipProvider><ShieldView /></TooltipProvider>);
  const click = async (label: string) => {
    const button = [...document.querySelectorAll("button")].find(entry => entry.textContent === label || entry.getAttribute("aria-label") === label);
    assert.ok(button, label);
    await act(async () => button.click());
  };
  try {
    assert.equal(document.querySelector<HTMLButtonElement>('[aria-label="Select notes"]')?.disabled, true);
    await click("Select review-pr");
    await click("Review archive (1)");
    const review = document.querySelector('[role="dialog"]');
    assert.match(review?.textContent ?? "", /skills\/review-pr/u);
    assert.doesNotMatch(review?.textContent ?? "", /release-check/u);
    await click("Archive selected");
    assert.deepEqual(ws.shield.data?.duplicates.map(copy => copy.name), ["release-check", "notes"]);
    assert.ok(ws.shield.archiveDirectory?.includes(".backups/codex-skills"));
  } finally { await close(); }
});

it("goes back to the synced version of a held item", async () => {
  for (const role of ["source", "follower"] as const) {
    const close = await fixture(role);
    try {
      const [item] = ws.shield.data?.held ?? [];
      assert.ok(item?.droppable);
      await act(async () => { await ws.shield.run({ action: "drop-held", path: item.path, digest: item.digest }); });
      assert.deepEqual(ws.shield.data?.held, []);
    } finally { await close(); }
  }
});

it("matches live globstar filters in demo previews and inspections", async () => {
  const close = await fixture("follower");
  try {
    const paths = ["extra/notes/note.md", "extra/notes/archive/old.md"];
    const policy = { ...ws.backup.status!.policies.nightly!, extraDirectory: { name: "notes", path: "/Users/maria/.agent" },
      include: ["extra/notes/**/*.md"] };
    const walkedExcluded = (path: string, exclude: readonly string[]) => {
      const below = path.slice("extra/notes/".length).split("/");
      return below.some((_, index) => exclude.some(glob => matchesGlob(`extra/notes/${below.slice(0, index + 1).join("/")}`, glob)));
    };
    for (const exclude of [[], ["**/note.md"], ["extra/notes/**/old.md"], ["extra/notes/archive"]]) {
      const selected = paths.filter(path => policy.include.some(glob => matchesGlob(path, glob)) && !walkedExcluded(path, exclude));
      await act(async () => {
        const checked = await ws.backup.run({ action: "preview", policy: { ...policy, exclude } });
        assert.deepEqual(checked?.preview?.roots.at(-1), { prefix: "extra/notes/", files: selected.length });
        assert.deepEqual(checked?.preview?.unmatched, []);
      });
    }
    await act(async () => { await ws.backup.run({ action: "configure", name: "nightly", policy, paused: true, allowCredentials: false }); });
    await act(async () => { await ws.backup.run({ action: "run", name: "nightly" }); });
    await act(async () => {
      const checked = await ws.backup.run({ action: "inspect", name: "nightly", paths });
      assert.deepEqual(checked?.inspection?.matches.map(file => file.path), paths);
    });
    const { extraDirectory: _, ...nightlyBase } = ws.backup.status!.policies.nightly!;
    const sessionsOnly = {
      ...nightlyBase,
      folder: false,
      harnesses: { mode: "selected" as const, targets: ["codex" as const], categories: ["sessions" as const] },
      include: ["harnesses/codex/.codex/sessions/**"],
      exclude: [],
    };
    await act(async () => {
      const checked = await ws.backup.run({ action: "preview", policy: sessionsOnly });
      assert.deepEqual(checked?.preview?.roots, [{ prefix: "harnesses/codex/", files: 1 }]);
      assert.deepEqual(checked?.preview?.unmatched, []);
    });
    await act(async () => { await ws.backup.run({ action: "configure", name: "nightly", policy: sessionsOnly, paused: true, allowCredentials: false }); });
    await act(async () => { await ws.backup.run({ action: "run", name: "nightly" }); });
    await act(async () => {
      const checked = await ws.backup.run({
        action: "inspect",
        name: "nightly",
        paths: ["harnesses/codex/.codex/sessions/recent.jsonl", "harnesses/codex/.codex/AGENTS.md"],
      });
      assert.deepEqual(checked?.inspection?.matches.map(file => file.path), ["harnesses/codex/.codex/sessions/recent.jsonl"]);
      assert.deepEqual(checked?.inspection?.missing, ["harnesses/codex/.codex/AGENTS.md"]);
    });
    const excludedCategory = { ...sessionsOnly, folder: true, include: [], exclude: ["harnesses/codex/.codex/sessions"] };
    await act(async () => {
      const checked = await ws.backup.run({ action: "preview", policy: excludedCategory });
      assert.ok(checked?.preview?.warnings.some(warning => warning.includes("Found no session files")));
    });
    await act(async () => { await ws.backup.run({ action: "configure", name: "nightly", policy: excludedCategory, paused: true, allowCredentials: false }); });
    await act(async () => { assert.equal(await ws.backup.run({ action: "run", name: "nightly" }), null); });
    assert.match(ws.backup.action.error!.message, /Found no session files/u);
  } finally { await close(); }
});

it("rejects invalid demo inspection paths before returning matches", async () => {
  const close = await fixture("source");
  try {
    for (const path of ["folder/*", "folder/../recovery/credentials.json", "/absolute", "recovery/credentials.json", "extra/notes/CON"]) {
      await act(async () => {
        assert.equal(await ws.backup.run({ action: "inspect", name: "nightly", paths: ["folder/AGENTS.md", path] }), null);
      });
      assert.match(ws.backup.action.error!.message, /exact archive-relative/u);
    }
  } finally { await close(); }
});

it("previews a local extra folder and checks the chosen copy after a policy edit", async () => {
  const close = await fixture("follower", { role: "follower", name: "My Follower", tunnel: false, schedule: false, excluded: [] });
  try {
    const policy = { ...ws.backup.status!.policies.nightly!, extraDirectory: { name: "notes", path: "/Users/maria/.agent" },
      include: ["extra/**", "unknown/**"], exclude: ["extra/notes/archive/**"] };
    await act(async () => {
      const checked = await ws.backup.run({ action: "preview", policy });
      assert.deepEqual(checked?.preview?.unmatched, ["unknown/**"]);
      assert.deepEqual(checked?.preview?.roots.at(-1), { prefix: "extra/notes/", files: 1 });
    });
    const configure = { action: "configure", name: "nightly", policy, paused: true, allowCredentials: false } as const;
    await act(async () => { await ws.backup.run(configure); });
    assert.ok(ws.backup.status?.local.policies.nightly?.extraDirectory);
    assert.equal(ws.backup.status?.declared.nightly?.folder, true);
    await act(async () => { await ws.backup.run({ action: "run", name: "nightly" }); });
    await act(async () => { await ws.backup.run({ action: "list", name: "nightly" }); });
    const [latest, previous] = ws.backup.listings.nightly!.snapshots;
    assert.ok(latest && previous);
    assert.equal(latest.owner, previous.owner);
    assert.equal(latest.owner, ws.backup.status?.owner);
    await act(async () => { await ws.backup.run({ ...configure, policy: ws.backup.status!.declared.nightly! }); });
    const paths = ["extra/notes/note.md", "extra/notes/archive/old.md", "folder/AGENTS.md"];
    await act(async () => {
      const check = (snapshot: string) => ws.backup.run({ action: "inspect", name: "nightly", snapshot, paths });
      const current = (await check(latest.id))?.inspection;
      assert.deepEqual(current?.matches.map(file => file.path), [paths[0]]);
      assert.deepEqual(current?.missing, paths.slice(1));
      assert.deepEqual((await check(previous.id))?.inspection?.missing, paths.slice(0, 2));
    });
  } finally { await close(); }
});

it("blocks a Source backup restore while local apply is running", async () => {
  const close = await fixture("source");
  try {
    const snapshot = ws.snapshots.find((entry) => entry.harnesses.includes("claude-code"));
    assert.ok(snapshot);
    await act(async () => { ws.applyPlan(); });
    assert.equal(ws.phase, "running");
    await act(async () => { ws.restore(snapshot.id); });
    assert.equal(ws.phase, "running");
    assert.ok(!ws.excluded.includes("claude-code"));
  } finally { await close(); }
});

for (const role of ["source", "follower"] as const) {
  it("offers another apply for local edits after the " + role + " demo finishes syncing", async () => {
    const { LocalView, SyncView } = await import("./follower");
    const { TooltipProvider } = await import("../components/ui/tooltip");
    const close = await fixture(role, null, <TooltipProvider><LocalView /><SyncView /></TooltipProvider>);
    const apply = async () => {
      const button = document.querySelector<HTMLButtonElement>('[data-tour="sync-apply"]');
      assert.ok(button && !button.disabled, "Apply changes is available");
      await act(async () => button.click());
      await wait(3700);
    };
    const amp = "~/.config/amp/AGENTS.md";
    const ampRows = () => [...document.querySelectorAll('[data-tour="local-kept"] > *')].filter(row => row.textContent?.includes(amp)).length;
    try {
      const retained = ws.plan.find(step => step.target === amp)?.adoption?.retained;
      await apply();
      assert.equal(ws.phase, "done");
      if (role === "follower") assert.equal(ampRows(), 1, "Amp is shown once after adoption");
      await act(async () => ws.setLocal(items => items.map(item => item.category === "instructions" || item.category === "skills"
        ? { ...item, detail: { ...item.detail, Body: "Edit after sync" } } : item)));
      const states = () => ws.localDelivery.map(({ item, state }) => [item, state]);
      assert.deepEqual(states(), [["AGENTS.md", "pending"], ["skills/pdf-tools", "pending"]]);
      assert.ok(document.body.textContent?.includes(role === "source" ? "Open Local sync" : "Open Sync"));
      assert.equal(ws.phase, "plan");
      assert.deepEqual(ws.plan.filter(step => step.action !== "skip-drift").map(step => step.resource), ["instructions", "skills/pdf-tools"]);
      if (role === "follower") {
        assert.equal(ampRows(), 1, "Amp is still shown once while planning a retry");
        assert.ok(retained);
        assert.deepEqual(ws.kept.filter(entry => entry.target === amp), [{ category: "instructions", target: amp, text: retained }]);
      }
      await apply();
      assert.equal(ws.phase, "done");
      assert.deepEqual(states(), [["AGENTS.md", "delivered"], ["skills/pdf-tools", "delivered"]]);
      if (role === "follower") assert.equal(ampRows(), 1, "Amp is shown once after retry");
    } finally { await close(); }
  });
}

it("plans local delivery for a newly enabled harness and surfaces added during apply", async () => {
  const close = await fixture("source");
  const states = () => ws.localDelivery.map(({ item, state }) => [item, state]);
  try {
    await act(async () => ws.setSurfaces({ "oh-my-pi": ["skills"] }));
    await act(async () => { ws.applyPlan(); });
    await wait(3700);
    assert.equal(ws.phase, "done");
    await act(async () => ws.setExcluded([]));
    assert.deepEqual(states(), [["AGENTS.md", "delivered"], ["skills/pdf-tools", "pending"]]);
    assert.deepEqual(ws.plan.map(step => [step.resource, step.target]), [["skills/pdf-tools", "Oh My Pi"]]);
    await act(async () => { ws.applyPlan(); });
    await act(async () => ws.setSurfaces({ "oh-my-pi": ["skills", "instructions"] }));
    await wait(3700);
    assert.equal(ws.phase, "plan");
    assert.deepEqual(states(), [["AGENTS.md", "pending"], ["skills/pdf-tools", "delivered"]]);
    assert.deepEqual(ws.plan.map(step => [step.resource, step.target]), [["instructions", "Oh My Pi"]]);
    await act(async () => ws.setExcluded(["oh-my-pi"]));
    assert.equal(ws.phase, "done");
    assert.deepEqual(states(), [["AGENTS.md", "delivered"], ["skills/pdf-tools", "delivered"]]);
  } finally { await close(); }
});

it("plans local delivery again only for the harnesses restored on the Source", async () => {
  const close = await fixture("source");
  try {
    const snapshot = ws.snapshots.find(entry => entry.harnesses.includes("claude-code"));
    assert.ok(snapshot);
    await act(async () => { ws.applyPlan(); });
    await wait(3700);
    assert.equal(ws.phase, "done");
    await act(async () => { ws.restore(snapshot.id); });
    assert.ok(ws.excluded.includes("claude-code"));
    assert.ok(ws.localDelivery.every(entry => entry.state === "delivered"));
    await act(async () => ws.setExcluded(ids => ids.filter(id => id !== "claude-code")));
    assert.deepEqual(ws.localDelivery.map(({ state }) => state), ["pending", "pending"]);
    assert.deepEqual(ws.plan.filter(step => step.category === "skills" || step.category === "instructions")
      .map(step => [step.resource, step.target]), [["instructions", "Claude Code"], ["skills/pdf-tools", "Claude Code"]]);
    await act(async () => { ws.applyPlan(); });
    await wait(3700);
    assert.ok(ws.localDelivery.every(entry => entry.state === "delivered"));
  } finally { await close(); }
});

it("counts the three skill files separately in the first sync receipt", async () => {
  const close = await fixture("follower", { role: "follower", name: "Laptop", tunnel: false, schedule: false, excluded: [] });
  try {
    await act(async () => { ws.applyPlan(); });
    await wait(3700);
    assert.match(ws.demoSyncSummary ?? "", /Verified .*7 files written/);
  } finally { await close(); }
});

it("keeps local delivery beside the revision's adoption and leaves held entries untouched", async () => {
  const close = await fixture("follower");
  try {
    await act(async () => { ws.setLocal(items => items.map(item => item.id === "instructions" ? { ...item, detail: { Body: "New text" } } : item)); });
    const delivery = () => ws.localDelivery.find(entry => entry.item === "AGENTS.md");
    assert.equal(delivery()?.state, "pending");
    assert.ok(ws.plan.find(step => step.resource === "instructions")?.adoption);
    const local = ws.plan.find(step => step.resource === "local/instructions");
    assert.ok(local);
    assert.match(local.target, /OpenAI Codex/u);
    assert.match(local.target, /Claude Code/u);
    await act(async () => { ws.applyPlan(); });
    assert.equal(ws.plan.find((item) => item.action === "skip-drift")?.status, undefined);
    await wait(3700);
    assert.equal(ws.phase, "done");
    assert.equal(delivery()?.state, "delivered");
    assert.equal(ws.plan.find(step => step.resource === local.resource)?.status, "done");
    assert.equal(ws.plan.find((item) => item.action === "skip-drift")?.status, undefined);
    assert.equal(ws.plan.find((item) => item.action === "skip-drift")?.appliedRevision, 7, "Held evidence must retain its own older revision");
    assert.ok(ws.plan.filter((item) => item.action !== "skip-drift").every((item) => item.status === "done"));
  } finally { await close(); }
});

it("store commands reject apply after unenrollment", async () => {
  const close = await fixture("follower");
  try {
    await act(async () => { ws.unenroll(); });
    assert.throws(() => ws.applyPlan(), { name: "Error", _tag: "TransitionError" });
  } finally { await close(); }
});

it("publication clears only the frozen edits, not edits saved while it runs", async () => {
  const close = await fixture("source");
  try {
    const resource = ws.resources.find((item) => item.change); assert.ok(resource);
    await act(async () => { ws.publish("test", () => {}); });
    await act(async () => {
      ws.setResources((items) => items.map((item) => item.id === resource.id ? { ...item, summary: "Newer unpublished edit", change: "modified" } : item));
      ws.markProfileEdit({ area: "defaults", id: "defaults", change: "modified" });
    });
    await wait(1750);
    assert.ok(ws.pending.some((item) => item.id === resource.id), "Newer item was marked published");
    assert.ok(ws.pending.some((item) => item.area === "defaults"), "Newer defaults were marked published");
  } finally { await close(); }
});

it("older delivery completions cannot settle a newer revision delivery", async () => {
  const close = await fixture("source");
  try {
    const reachable = ws.followers.filter((item) => item.state !== "offline"); assert.ok(reachable.length > 1);
    await act(async () => { ws.publish("first", () => {}); });
    await wait(1700);
    await act(async () => {
      ws.markProfileEdit({ area: "defaults", id: "defaults", change: "modified" });
      ws.publish("second", () => {});
    });
    await wait(2500);
    assert.ok(ws.syncing.includes(reachable[1].id), "Old delivery removed newer delivery's progress");
    assert.notEqual(ws.followers.find((item) => item.id === reachable[1].id)?.revision, ws.latest, "New revision must still be delivering");
  } finally { await close(); }
});

it("records demo publications in History and restores one as a new revision", async () => {
  const close = await fixture("source");
  try {
    const before = ws.history.status!;
    await act(async () => { await ws.history.run({ action: "enable", branch: "work" }); });
    assert.equal(ws.history.status!.remote, before.remote);
    assert.equal(ws.history.status!.backlog, before.entries.length);
    await act(async () => { ws.markProfileEdit({ area: "defaults", id: "defaults", change: "modified" }); });
    await act(async () => { ws.publish("maria", () => {}); });
    await wait(1_700);
    assert.deepEqual(ws.history.status!.entries.map(({ sequence }) => sequence), [8, 7, 6, 5, 4]);
    let result: Awaited<ReturnType<typeof ws.history.run>> = null;
    const oldest = ws.history.status!.entries.at(-1)!;
    await act(async () => {
      const restoring = ws.history.run({ action: "restore", revision: oldest.id, reviewer: "maria" });
      await delay(1_700);
      result = await restoring;
    });
    assert.ok(result !== null && "backup" in result);
    assert.equal(ws.latest, 9);
    assert.equal(ws.pending.length, 0);
    assert.equal(ws.history.status!.entries[0]?.subject, "Revision 9: restore revision 4");
  } finally { await close(); }
});
