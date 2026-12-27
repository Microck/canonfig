import { test } from "@e2e-dev/web";
import { expect } from "e2e";

test("Shield can be paused and enabled again on the Source", async ({ app, screen }) => {
  await app.open("/demo/");
  await screen.getByRole("link", { name: "Shield", exact: true }).tap();
  const toggle = screen.getByRole("switch", { name: "Shield", exact: true });
  await toggle.tap();
  await expect(screen.getByRole("switch", { name: "Shield", checked: false })).toBeVisible();
  await toggle.tap();
  await expect(screen.getByRole("switch", { name: "Shield", checked: true })).toBeVisible();
  await screen.getByRole("button", { name: "Exclude commit-helper" }).tap();
  await screen.getByRole("button", { name: "Include commit-helper" }).tap();
  await expect(screen.getByRole("button", { name: "Exclude commit-helper" })).toBeVisible();
});

test("enabling Shield restarts the follower install watcher", async ({ app, screen }) => {
  await app.open("/demo/follower/sync");
  const watcher = screen.getByRole("switch", { name: "Watch native installs" });
  await watcher.tap();
  await expect(screen.getByRole("switch", { name: "Watch native installs", checked: false })).toBeVisible();
  await screen.getByRole("link", { name: "Shield", exact: true }).tap();
  const shield = screen.getByRole("switch", { name: "Shield", exact: true });
  await shield.tap();
  await expect(screen.getByRole("switch", { name: "Shield", checked: false })).toBeVisible();
  await shield.tap();
  await expect(screen.getByRole("switch", { name: "Shield", checked: true })).toBeVisible();
  await screen.getByRole("link", { name: "Overview", exact: true }).tap();
  await screen.getByRole("button", { name: "This machine: more actions" }).tap();
  await screen.getByRole("menuitem", { name: "Open Sync" }).tap();
  await expect(screen.getByText("Watching native installs", { exact: true })).toBeVisible();
});

test("the public demo automatically applies new Source changes", async ({ app, browser, screen }) => {
  await app.open("/demo/");
  await expect(browser).toHaveURL("/demo/source/overview");

  await expect(screen.getByText("Automatic apply", { exact: true, visible: true })).toBeVisible();
  await expect(screen.getByText("Off", { exact: true, visible: true })).toBeVisible();
  await screen.getByRole("button", { name: "Local sync", exact: true }).tap();
  await expect(screen.getByRole("heading", { name: "Local sync", exact: true })).toBeVisible();
  await expect(screen.getByRole("button", { name: "Plan local changes" })).toBeVisible();
  const automaticApply = screen.getByRole("switch", { name: "Apply changes automatically" });
  await expect(screen.getByRole("switch", { name: "Apply changes automatically", checked: false })).toBeVisible();
  await automaticApply.tap();
  await expect(screen.getByText("Watching the Canonfig folder", { exact: true })).toBeVisible();
  const applied = screen.getByRole("heading", { name: "Local changes applied", exact: true });
  await expect(applied).toBeVisible({ timeout: 10_000 });
  await screen.getByRole("link", { name: "Overview", exact: true }).tap();
  await expect(screen.getByText("On", { exact: true, visible: true })).toBeVisible();

  await screen.getByRole("link", /^Profile/).tap();
  await screen.getByRole("button", /rules\/typescript\.md/).tap();
  await screen.getByRole("textbox", { name: "Body", exact: true }).fill("Prefer named exports.");
  await screen.getByRole("button", { name: "Save to the folder" }).tap();
  await expect(screen.getByText("Saved rules/typescript", { exact: true })).toBeVisible();
  await screen.getByRole("link", { name: "Local sync" }).tap();
  await expect(applied).toBeVisible({ timeout: 10_000 });
  await expect(screen.getByText("1 change", { exact: true })).toBeVisible();

  await automaticApply.tap();
  await expect(screen.getByRole("switch", { name: "Apply changes automatically", checked: false })).toBeVisible();

  await app.open("/demo/follower/sync");
  await expect(screen.getByRole("heading", { name: "Sync", exact: true })).toBeVisible();
  await expect(automaticApply).not.toBeVisible();
});

test("the public demo shows how to review a Follower Machine's drift", async ({ app, screen }) => {
  await app.open("/demo/source/machines/list");
  await screen.getByText("studio", { exact: true, visible: true }).tap();
  await expect(screen.getByRole("heading", { name: "Settle the local edit on studio" })).toBeVisible();
  await expect(screen.getByText("canonfig local changes", { exact: true, visible: true })).toBeVisible();
});

test("the public demo saves and reopens a platform-specific resource target", async ({ app, screen }) => {
  await app.open("/demo/");
  await screen.getByRole("link", /^Profile/).tap();
  const resource = screen.getByRole("button", /resources[./]ruff/);
  await resource.tap();

  await screen.getByRole("checkbox", { name: "Use different paths by platform" }).tap();
  const linux = screen.getByRole("textbox", { name: "Linux target" });
  const macos = screen.getByRole("textbox", { name: "macOS target" });
  const windows = screen.getByRole("textbox", { name: "Windows target" });
  await expect(linux).toHaveValue("~/.config/ruff/ruff.toml");
  await macos.fill("");
  await windows.fill("~/AppData/Roaming/ruff/ruff.toml");
  await screen.getByRole("button", { name: "Save to the folder" }).tap();
  await expect(screen.getByText("Saved resources/ruff", { exact: true })).toBeVisible();

  await screen.getByRole("link", { name: "Overview", exact: true }).tap();
  await screen.getByRole("link", /^Profile/).tap();
  await resource.tap();
  await expect(screen.getByRole("checkbox", { name: "Use different paths by platform", checked: true })).toBeVisible();
  await expect(linux).toHaveValue("~/.config/ruff/ruff.toml");
  await expect(macos).toHaveValue("");
  await expect(windows).toHaveValue("~/AppData/Roaming/ruff/ruff.toml");
});

test("the public demo automatically retires an applied rule", async ({ app, screen }) => {
  await app.open("/demo/source/sync");
  await screen.getByRole("switch", { name: "Apply changes automatically" }).tap();
  await expect(screen.getByRole("heading", { name: "Local changes applied", exact: true })).toBeVisible({ timeout: 10_000 });

  await screen.getByRole("link", /^Profile/).tap();
  await screen.getByRole("button", /rules\/typescript\.md/).tap();
  await screen.getByRole("button", { name: "Remove…", exact: true }).tap();
  await screen.getByRole("button", { name: "Remove item", exact: true }).tap();
  await expect(screen.getByText("Removed rules/typescript", { exact: true })).toBeVisible();
  await screen.getByRole("link", { name: "Local sync" }).tap();
  await expect(screen.getByRole("button", /^Done Remove rules\/typescript/)).toBeVisible({ timeout: 10_000 });
});


test("the public demo saves and runs a backup with sessions and skills", async ({ app, screen }) => {
  await app.open("/demo/source/backups");
  await screen.getByRole("button", { name: /^nightly/ }).tap();
  await screen.getByRole("region", { name: "Backups" }).getByRole("button", { name: "Settings", exact: true }).tap();
  const settings = screen.getByRole("dialog", { name: "nightly" });
  await settings.getByRole("radio", { name: /^Choose categories/ }).tap();
  await settings.getByRole("checkbox", { name: "Sessions", exact: true }).tap();
  await settings.getByRole("checkbox", { name: "Skills", exact: true }).tap();
  await expect(settings.getByRole("checkbox", { name: "Caches", exact: true, checked: false })).toBeVisible();
  await settings.getByRole("button", { name: "Save", exact: true }).tap();
  await expect(screen.getByText("Canonfig folder, sessions and skills", { exact: false })).toBeVisible();
  await screen.getByRole("button", { name: "Back up now", exact: true }).tap();
  await expect(screen.getByText("Backed up nightly", { exact: true })).toBeVisible();
});

test("the public demo reapplies a restored harness after it is included again", async ({ app, screen }) => {
  await app.open("/demo/source/sync");
  const automaticApply = screen.getByRole("switch", { name: "Apply changes automatically" });
  const applied = screen.getByRole("heading", { name: "Local changes applied", exact: true });
  await automaticApply.tap();
  await expect(applied).toBeVisible({ timeout: 10_000 });
  await automaticApply.tap();

  await screen.getByRole("link", { name: "Backups", exact: true }).tap();
  await screen.getByRole("button", { name: /^nightly/ }).tap();
  await screen.getByRole("button", { name: "Back up now", exact: true }).tap();
  await expect(screen.getByText("Backed up nightly", { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "Review retention" }).tap();
  const retention = screen.getByRole("dialog", { name: /Delete .* old copies of nightly/ });
  await retention.getByRole("button", { name: "Delete old copies" }).tap();
  await screen.getByRole("button", { name: "Review retention" }).tap();
  await screen.getByRole("dialog", { name: "All copies are within retention" }).getByRole("button", { name: "Done" }).tap();
  await screen.getByRole("button", { name: /^Before Canonfig/ }).tap();
  await screen.getByRole("button", { name: "Restore…", exact: true }).last().tap();
  const confirm = screen.getByRole("dialog", { name: "Put OpenAI Codex, Claude Code back?" });
  await confirm.getByRole("button", { name: "Put back", exact: true }).tap();
  await expect(screen.getByText("Restored OpenAI Codex, Claude Code", { exact: true })).toBeVisible();

  await screen.getByRole("link", { name: "Local settings", exact: true }).tap();
  await screen.getByRole("checkbox", { name: "Include Claude Code on this machine" }).tap();
  await screen.getByRole("link", { name: "Local sync", exact: true }).tap();
  await expect(screen.getByRole("button", { name: "Apply changes", exact: true })).toBeVisible();
  await automaticApply.tap();
  await expect(applied).toBeVisible({ timeout: 10_000 });
});


test("the public demo retires projections when a surface or harness is unlisted", async ({ app, screen }) => {
  await app.open("/demo/source/sync");
  await screen.getByRole("switch", { name: "Apply changes automatically" }).tap();
  await expect(screen.getByRole("heading", { name: "Local changes applied", exact: true })).toBeVisible({ timeout: 10_000 });

  const localSync = screen.getByRole("link", { name: "Local sync", exact: true });
  await screen.getByRole("link", /^Profile/).tap();
  await screen.getByRole("link", /^Harnesses/).tap();
  await screen.getByRole("button", { name: "What Claude Code gets: Everything" }).tap();
  const rules = screen.getByRole("menuitemcheckbox", { name: "Rules", exact: true });
  await rules.tap();
  await rules.press("Escape");
  await localSync.tap();
  await expect(screen.getByRole("button", /^Done Remove rules\/typescript/)).toBeVisible({ timeout: 10_000 });

  await screen.getByRole("link", /^Profile/).tap();
  await screen.getByRole("link", /^Harnesses/).tap();
  await screen.getByRole("checkbox", { name: "List Claude Code", exact: true }).tap();
  await localSync.tap();
  await expect(screen.getByRole("button", /^Done Remove settings\/claude-code/)).toBeVisible({ timeout: 10_000 });
});

test("the public demo shows automatic local shadowing and applies without blocking", async ({ app, screen }) => {
  await app.open("/demo/source/local-settings");
  await expect(screen.getByRole("button", /Overrides atlas's mcp\/docs here/)).toBeVisible();

  const localSync = screen.getByRole("link", { name: "Local sync", exact: true });
  await localSync.tap();
  await screen.getByRole("switch", { name: "Apply changes automatically" }).tap();
  await expect(screen.getByRole("heading", { name: "Local changes applied", exact: true })).toBeVisible({ timeout: 10_000 });
});

test("the quick tour finishes on Overview even with Get started hidden", async ({ app, screen, browser }) => {
  await app.open("/demo/source/overview");
  await screen.getByRole("button", { name: "Hide Get started" }).tap();
  await app.open("/demo/source/overview?tour=1");
  for (const title of ["This is your Source", "Profile: what gets synced", "Machines"]) {
    await expect(screen.getByRole("heading", { name: title, exact: true })).toBeVisible();
    await screen.getByRole("button", { name: "Next", exact: true }).tap();
  }
  await expect(screen.getByRole("heading", { name: "Your next steps" })).toBeVisible();
  await screen.getByRole("button", { name: "Done", exact: true }).tap();
  await expect(browser).toHaveURL("/demo/source/overview");
  await expect(screen.getByRole("button", { name: "Hide Get started" })).not.toBeVisible();
});

test("demo setup simulates the logout setting without asking for a command", async ({ app, screen }) => {
  await app.open("/demo/source/settings/setup");
  await screen.getByRole("button", { name: "Simulate setup" }).tap();
  await expect(screen.getByText(/Nothing changes on your computer/)).toBeVisible();
  await expect(screen.getByText(/sudo loginctl/)).not.toBeVisible();
  await screen.getByRole("button", { name: "Simulate and finish setup" }).tap();
  await expect(screen.getByText("Setup complete in this demo workspace", { exact: true })).toBeVisible();
});

test("the Follower shortcut opens Sync for review before checking or applying", async ({ app, screen }) => {
  await app.open("/demo/follower/overview");
  await expect(screen.getByText("Review and apply the latest revision", { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "This machine: more actions" }).tap();
  await screen.getByRole("menuitem", { name: "Open Sync" }).tap();
  await screen.getByRole("button", { name: "Check for updates", exact: true }).tap();
  await expect(screen.getByText("Revision 8 is still the latest", { exact: true })).toBeVisible();
  await expect(screen.getByRole("button", { name: "Apply changes", exact: true })).toBeEnabled();
});
