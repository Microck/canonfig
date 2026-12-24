/// <reference types="node" />
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseRoute, roleHref, workspaceHref, type WorkspaceRole } from "./routes.ts";
import type { View } from "./store";

const pages: [WorkspaceRole, View, string][] = [
  ["source", "overview", "overview"],
  ["source", "profile", "profile"],
  ["source", "machines", "machines"],
  ["source", "revisions", "revisions"],
  ["source", "sync", "sync"],
  ["source", "local", "local-settings"],
  ["source", "backups", "backups"],
  ["source", "shield", "shield"],
  ["source", "history", "settings/history"],
  ["source", "secrets", "secrets"],
  ["source", "service", "settings/service"],
  ["source", "setup", "settings/setup"],
  ["source", "doctor", "settings/health"],
  ["source", "version", "settings/version"],
  ["follower", "overview", "overview"],
  ["follower", "machines", "machines"],
  ["follower", "sync", "sync"],
  ["follower", "schedule", "schedule"],
  ["follower", "local", "local-settings"],
  ["follower", "backups", "backups"],
  ["follower", "shield", "shield"],
  ["follower", "secrets", "secrets"],
  ["follower", "tunnel", "settings/tunnel"],
  ["follower", "agent", "settings/agent"],
  ["follower", "doctor", "settings/health"],
  ["follower", "machine", "settings/enrollment"],
  ["follower", "version", "settings/version"],
  ["follower", "setup", "settings/setup"],
];

describe("canonical workspace routes", () => {
  for (const [role, view, segment] of pages) {
    it(`round-trips /${role}/${segment}`, () => {
      const href = `/${role}/${segment}`;
      assert.equal(workspaceHref(role, view), href);
      assert.deepEqual(parseRoute(href), {
        kind: "workspace", role, view, profileTab: "items", machinesMode: "map", focus: null,
      });
    });
  }

  it("round-trips profile tabs and both machine list routes", () => {
    for (const profileTab of ["harnesses", "groups", "defaults"] as const) {
      const href = workspaceHref("source", "profile", { profileTab });
      assert.equal(href, `/source/profile/${profileTab}`);
      assert.deepEqual(parseRoute(href), {
        kind: "workspace", role: "source", view: "profile", profileTab, machinesMode: "map", focus: null,
      });
    }
    for (const role of ["source", "follower"] as const) {
      const href = workspaceHref(role, "machines", { machinesMode: "list" });
      assert.equal(href, `/${role}/machines/list`);
      assert.deepEqual(parseRoute(href), {
        kind: "workspace", role, view: "machines", profileTab: "items", machinesMode: "list", focus: null,
      });
    }
  });

  it("encodes focused rows without treating their IDs as URL syntax", () => {
    const focus = "machine/a?b=c & #日本語";
    const href = workspaceHref("source", "machines", { machinesMode: "list", focus });
    const route = parseRoute(href);
    assert.equal(route.kind, "workspace");
    if (route.kind !== "workspace") throw new Error("Expected a workspace route");
    assert.equal(route.focus, focus);
    assert.equal(route.machinesMode, "list");
    assert.equal(new URL(href, "http://canonfig.local").hash, "");
  });

  it("keeps explicit empty focus distinct from the default selection", () => {
    const route = parseRoute(workspaceHref("follower", "sync", { focus: "" }));
    assert.equal(route.kind, "workspace");
    if (route.kind !== "workspace") throw new Error("Expected a workspace route");
    assert.equal(route.focus, "");
  });

  it("does not reinterpret role or variant query parameters", () => {
    assert.deepEqual(parseRoute("/source/profile?role=follower&variant=b"), parseRoute("/source/profile"));
    assert.deepEqual(parseRoute("/setup?role=source"), { kind: "setup" });
  });

  it("rejects unknown pages and pages belonging to the other role", () => {
    for (const href of [
      "/source/settings/tunnel", "/source/settings/enrollment", "/source/settings/agent", "/source/profile/items",
      "/source/machines/map", "/source/doctor", "/source/profile/", "/source", "/source/no-such-page",
      "/follower/profile", "/follower/profile/groups", "/follower/profile/harnesses", "/follower/revisions", "/follower/settings/service",
      "/follower/local", "/follower/machine",
    ]) {
      const route = parseRoute(href);
      assert.equal(route.kind, "workspace", href);
      if (route.kind !== "workspace") throw new Error("Expected a namespaced route");
      assert.equal(route.view, "not-found", href);
    }
    for (const href of ["/no-such-page", "/settings/agent", "/setup/extra", "/unconfigured", "/Source/overview"]) {
      assert.deepEqual(parseRoute(href), { kind: "not-found" }, href);
    }
    assert.throws(() => workspaceHref("follower", "profile"), /No follower route/);
    assert.throws(() => workspaceHref("source", "agent"), /No source route/);
  });

  it("keeps local-only navigation separate from enrollment and authoring", () => {
    for (const view of ["sync", "backups"] as const) {
      assert.equal(workspaceHref("unconfigured", view), `/local/${view}`);
      assert.deepEqual(parseRoute(`/local/${view}`), {
        kind: "workspace", role: "unconfigured", view, profileTab: "items", machinesMode: "map", focus: null,
      });
    }
    assert.throws(() => workspaceHref("unconfigured", "profile"), /No unconfigured route/);
  });

  it("gives the demo switcher canonical role entry points", () => {
    assert.equal(roleHref("source"), "/source/overview");
    assert.equal(roleHref("follower"), "/follower/overview");
    assert.equal(roleHref("unconfigured"), "/setup");
    assert.deepEqual(parseRoute("/setup"), { kind: "setup" });
  });
});
