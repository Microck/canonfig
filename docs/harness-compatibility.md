# Harness compatibility

A release or documentation change is a reason to check a harness. It does not prove that sync broke.

The scheduled check uses the documentation links in each adapter. For Codex and Claude Code it also asks the previous and current stable Linux CLI to read an MCP server projected by Canonfig. Each CLI runs without network access in a disposable home. The check verifies the command argument, so recognizing the server name alone cannot pass.

Only a working previous version and a reproducible rejection by the current version qualify for repair. The current CLI must also read its own native configuration. An installation failure, timeout, or change to the inspection command needs investigation. A passing MCP check says nothing about other surfaces.

Canonfig already reports Human Action Required for unreadable configuration during sync. The affected file stays untouched and independent resources can still apply. A valid document whose meaning changed upstream may still parse, which is why the native checks matter.

## Operations

**Harness compatibility** runs daily at 04:36 UTC on main. Run it manually from Actions to refresh the report. The job summary lists changes and unavailable sources. Download the `harness-report` artifact for the fingerprints, report and repair queue. The first run establishes the baseline. If the previous report expires or disappears, the next run warns and establishes a new baseline while still testing the native CLIs. Cursor, Antigravity and Devin use documentation alone. Other adapters also track npm, PyPI or GitHub releases.

To reproduce locally with Docker and Node 24, run `npm ci --ignore-scripts` and `node --import tsx tools/compatibility/monitor.ts` in a disposable checkout. Save the resulting `state.json` as `previous/state.json` before comparing again. Use the command in a regression issue to check just its two versions. The probe checks the CLI's interpretation of the command argument. The fixture has no running server.

The repair job opens one issue per affected version and assigns Copilot Auto. GitHub opens a draft as work begins. Review the failing test, both native reads and the scope of any writes before marking it ready. Close the issue to suppress further attempts for that version. A failed assignment leaves the issue available for the next run. Rotate `CANONFIG_REPAIR_TOKEN` before expiry under repository Actions secrets. Use a fine-grained user token scoped to this repository with Actions, Contents, Issues and Pull requests read/write. Only the assignment and optional release steps use it. Copilot consumes the token owner's allowance.

## Patch releases

After reviewing and squash-merging a repair, run **Prepare compatibility patch** on main with the PR number. This requires approval on the final revision, green checks and a single fix since the last release tag. Only one native adapter, tests and the changelog may change. The workflow rechecks compatibility, updates pinned versions and opens a release PR. For any broader release follow the [release runbook](release-runbook.md).

Leave automatic merge off for manual publication. Opting in requests a squash merge with the release title after GitHub's required reviews and checks. It requires repository auto-merge and active main rulesets requiring approval and strict repository validation. Merging this PR starts publication to npm and GitHub. Never enable the option for a migration, ownership change or change involving authentication.
