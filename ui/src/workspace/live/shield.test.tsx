/// <reference types="node" />
import assert from "node:assert/strict";
import { after, it } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { Schema } from "effect";
import { GuiRequestError, type WorkspaceBackend } from "../../gui-client";
import type { ShieldSlice } from "../workspace-types";
import { LiveResourceCache, LiveResourcesContext } from "./resource";
import { useLiveShield } from "./shield";
GlobalRegistrator.register();
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
after(async () => { await GlobalRegistrator.unregister(); });
const session = { role: "follower" as const, machineName: "test", folderPath: "/tmp/test", version: "9.6.0" };
const status = { enabled: true, hard: false, scope: "local" as const, destination: "/fixture/local", projected: [], excludedPlugins: [], note: "" };
let shield: ShieldSlice;
function Probe({ backend, reload }: { backend: WorkspaceBackend; reload: () => void }) {
  const next = useLiveShield(backend, session, reload);
  useLayoutEffect(() => { shield = next; }, [next]);
  return null;
}

it("reads the page again after a refused decision, so the next one is made on the current version", async () => {
  let digest = "seen";
  const backend: WorkspaceBackend = {
    session: async () => session,
    status: async () => ({ shield: status, machineRole: { role: "follower" }, lifecycle: {}, tunnel: null }),
    operation: async () => assert.fail("Unexpected operation"),
    request: async (_path, schema, _signal, init) => {
      if (init?.method !== "POST") {
        const change = { item: "skills/review", state: "merged", conflicts: [], difference: "", published: true, digest };
        return Schema.decodeUnknownSync(schema)({ hookHarnesses: [], duplicates: [], status, log: [], plugins: [], changes: [change], held: [] });
      }
      throw new GuiRequestError({ category: "usage-or-configuration", exitCode: 2, message: "skills/review changed since you opened it." });
    },
  };
  const cache = new LiveResourceCache();
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(
    <LiveResourcesContext value={{ cache, paths: ["/api/shield"] }}><Probe backend={backend} reload={() => cache.invalidate()} /></LiveResourcesContext>,
  ));
  try {
    assert.equal(shield.data?.changes[0]?.digest, "seen");
    // A sync stores a newer edit while the dialog is open.
    digest = "current";
    let done: boolean | undefined;
    await act(async () => { done = await shield.run({ action: "decide-change", decision: "drop", item: "skills/review", digest: "seen" }); });
    assert.equal(done, false);
    assert.equal(shield.data?.changes[0]?.digest, "current");
    assert.match(shield.action.error?.message ?? "", /changed since you opened it/u);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
