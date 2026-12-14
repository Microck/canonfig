# Harness compatibility

A release or documentation change is a reason to check a harness. It does not prove that sync broke.

The scheduled check uses the documentation links in each adapter. For Codex and Claude Code it also asks the previous and current stable Linux CLI to read an MCP server projected by Canonfig. Each CLI runs without network access in a disposable home. The check verifies the command argument, so recognizing the server name alone cannot pass.

Only a working previous version and a reproducible rejection by the current version qualify for repair. The current CLI must also read its own native configuration. An installation failure, timeout, or change to the inspection command needs investigation. A passing MCP check says nothing about other surfaces.

Canonfig already reports Human Action Required for unreadable configuration during sync. The affected file stays untouched and independent resources can still apply. A valid document whose meaning changed upstream may still parse, which is why the native checks matter.

## Operations

**Harness compatibility** runs daily at 04:36 UTC on main. Run it manually from Actions to refresh the report. The job summary lists changes and unavailable sources. Download the `harness-report` artifact for the fingerprints, report, per-surface results in `coverage.json` and repair queue. The first run establishes the baseline. If the previous report expires or disappears, the next run warns and establishes a new baseline while still testing the native CLIs. For release detection, Cursor, Antigravity and Devin rely on documentation changes. Other adapters also track npm, PyPI or GitHub releases.

To reproduce on Linux with Docker, Node 24 and Python 3.12, run these commands in a disposable checkout.

```sh
npm ci --ignore-scripts
python3.12 -m venv .venv
.venv/bin/pip install -r tools/compatibility/requirements.txt
npx vitest run tests/projection-adapters.test.ts tests/contract/harness-compatibility.test.ts
PATH="$PWD/.venv/bin:$PATH" node --import tsx tools/compatibility/monitor.ts
```

Save the resulting `state.json` as `previous/state.json` before comparing again. Use the command in a regression issue to check just its two versions. The probe checks the CLI's interpretation of the command argument. The fixture has no running server.

The repair job opens one issue per affected version and assigns Copilot Auto. GitHub opens a draft as work begins. Review the failing test, both native reads and the scope of any writes before marking it ready. Close the issue to suppress further attempts for that version. A failed assignment leaves the issue available for the next run. Rotate `CANONFIG_REPAIR_TOKEN` before expiry under repository Actions secrets. Use a fine-grained user token scoped to this repository with Actions, Contents, Issues and Pull requests read/write. Only the assignment and optional release steps use it. Copilot consumes the token owner's allowance.

## Patch releases

After reviewing and squash-merging a repair, run **Prepare compatibility patch** on main with the PR number. This requires approval on the final revision, green checks and a single fix since the last release tag. Only one native adapter, tests and the changelog may change. The workflow rechecks compatibility, updates pinned versions and opens a release PR. For any broader release follow the [release runbook](release-runbook.md).

Leave automatic merge off for manual publication. Opting in requests a squash merge with the release title after GitHub's required reviews and checks. It requires repository auto-merge and active main rulesets requiring approval and strict repository validation. Merging this PR starts publication to npm and GitHub. Never enable the option for a migration, ownership change or change involving authentication.

## Surface evidence

Every declared feature and settings destination gets a row. The monitor plans a real projection in a disposable home, checks for the fixture in the output, and applies edits twice to shared configuration with an unrelated key. The adapter golden tests separately check default paths, environment overrides and the exact output formats.

The report separates local contract checks from independent evidence. A failed local check or a rejected upstream schema fails the run. Verified means the named check succeeded, with its scope shown in the evidence column. Unverifiable means there is no independent reader for that behavior or its source could not be reached. A passing schema only verifies the shape of the sampled keys. It cannot prove that a harness executed a hook or applied a rule.


OpenCode’s native debug commands list the projected agent, command and skill in separate network-isolated containers. For the other harnesses the Agent Skills reference validator reads projected skill metadata, including commands translated into skills. Codex and OpenCode publish configuration schemas. SchemaStore supplies additional checks for Claude Code, Codex hooks and Qwen. Missing keys in a community schema count as unverifiable. The native MCP reads are the only checks with a previous-version comparison and a control, so only those checks can spend Copilot credits.

If patch preparation stops after pushing, retry the same workflow. It reuses a release branch only when its parent and generated files match, allowing the original release date. A closed or modified PR requires manual review.
