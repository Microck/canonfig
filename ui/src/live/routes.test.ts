/// <reference types="node" />
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isRouteForRole, navigationForRole } from "../workspace/nav";
import { parseRoute, workspaceHref } from "../workspace/routes";

const source = ["overview", "profile", "machines", "revisions", "sync", "local", "backups", "history", "shield", "secrets", "service", "setup", "doctor", "version"];
const follower = ["overview", "machines", "sync", "schedule", "local", "backups", "shield", "secrets", "tunnel", "agent", "doctor", "machine", "version", "setup"];

describe("shared live workspace navigation", () => {
  for (const role of ["source", "follower"] as const) {
    it(`keeps ${role} navigation addressable and role-scoped`, () => {
      const navigation = navigationForRole(role, true);
      const entries = [...navigation.main, ...navigation.settings];
      const paths = entries.map((entry) => workspaceHref(role, entry.view));
      assert.deepEqual(entries.map((entry) => entry.view).sort(), [...(role === "source" ? source : follower)].sort());
      assert.equal(new Set(paths).size, entries.length);
      for (const href of paths) {
        assert.equal(isRouteForRole(parseRoute(href), role), true);
        assert.equal(isRouteForRole(parseRoute(href), role === "source" ? "follower" : "source"), false);
      }
    });
  }
  it("gates tabs by session role and keeps unknown routes unavailable", () => {
    for (const tab of ["harnesses", "groups", "defaults"]) {
      assert.equal(isRouteForRole(parseRoute(`/source/profile/${tab}`), "source"), true);
      assert.equal(isRouteForRole(parseRoute(`/source/profile/${tab}`), "follower"), false);
    }
    assert.equal(isRouteForRole(parseRoute("/source/backups"), "source"), true);
    assert.equal(isRouteForRole(parseRoute("/source/missing"), "source"), false);
    assert.equal(isRouteForRole(parseRoute("/follower/machines/list"), "follower"), true);
  });
  it("permits only setup and deliberate local-only pages for an unconfigured session", () => {
    assert.equal(isRouteForRole(parseRoute("/setup"), "unconfigured"), true);
    assert.equal(isRouteForRole(parseRoute("/source/overview"), "unconfigured"), false);
    for (const view of ["sync", "backups"]) {
      assert.equal(isRouteForRole(parseRoute(`/local/${view}`), "unconfigured"), true);
      assert.equal(isRouteForRole(parseRoute(`/local/${view}`), "source"), false);
      assert.equal(isRouteForRole(parseRoute(`/local/${view}`), "follower"), false);
    }
    assert.equal(isRouteForRole(parseRoute("/local/profile"), "unconfigured"), false);
    assert.equal(isRouteForRole(parseRoute("/setup"), "source"), false);
  });
  it("retains Source backups in demo navigation", () => {
    assert.equal(navigationForRole("source", false).main.some((entry) => entry.view === "backups"), true);
  });
});
