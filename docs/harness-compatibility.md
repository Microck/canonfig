# Harness compatibility

A release or documentation change is a reason to check a harness. It does not prove that sync broke.

The scheduled check follows each adapter's documentation links and compares two stable Linux releases for nine harnesses. Each CLI runs without external network access in a disposable home. The monitor also fingerprints configuration and discovery code in the Codex, Qwen, Pi, Oh My Pi, Hermes, OpenCode, Kilo and Kimi repositories. Source changes alone never trigger repairs.

Only a working previous version and a reproducible rejection by the current version qualify for repair. The current CLI must also pass the same check with a known-good native fixture. An installation failure, timeout, or change to the inspection command needs investigation. A passing MCP check says nothing about other surfaces.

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

Save the resulting `state.json` as `previous/state.json` before comparing again. Use the command in a regression issue to check just its two versions. MCP probes check the command argument. The fixture has no running MCP server.

The repair job opens one issue per affected feature and version and assigns Copilot Auto. GitHub opens a draft as work begins. Review the failing test, both native reads and the scope of any writes before marking it ready. Close the issue to suppress further attempts for that version. A failed assignment leaves the issue available for the next run. Rotate `CANONFIG_REPAIR_TOKEN` before expiry under repository Actions secrets. Use a fine-grained user token scoped to this repository with Actions, Contents, Issues and Pull requests read/write. Only the assignment and optional release steps use it. Copilot consumes the token owner's allowance.

## Patch releases

After reviewing and squash-merging a repair, run **Prepare compatibility patch** on main with the PR number. This requires approval on the final revision, green checks and a single fix since the last release tag. Only one native adapter, tests and the changelog may change. The workflow rechecks compatibility, updates pinned versions and opens a release PR. For any broader release follow the [release runbook](release-runbook.md).

Leave automatic merge off for manual publication. Opting in requests a squash merge with the release title after GitHub's required reviews and checks. It requires repository auto-merge and active main rulesets requiring approval and strict repository validation. Merging this PR starts publication to npm and GitHub. Never enable the option for a migration, ownership change or change involving authentication.

If patch preparation stops after pushing, retry the same workflow. It reuses a release branch only when its parent and generated files match, allowing the original release date. A closed or modified PR requires manual review.

## Surface evidence

Every declared feature and settings destination gets a row. The monitor plans a real projection in a disposable home, checks for the fixture in the output, and applies edits twice to shared configuration with an unrelated key. The adapter golden tests separately check default paths, environment overrides and the exact output formats.

The report separates local contract checks from independent evidence. A failed local check or a rejected upstream schema fails the run. Verified means the named check succeeded, with its scope shown in the evidence column. Unverifiable means there is no independent reader for that behavior or its source could not be reached. A passing schema only verifies the shape of the sampled keys. It cannot prove that a harness executed a hook or applied a rule.

The Agent Skills reference validator reads projected skill metadata, including commands translated into skills. Codex and OpenCode publish configuration schemas. SchemaStore supplies additional checks for Claude Code, Codex hooks and Qwen. Missing keys in a community schema count as unverifiable.

| Harness | Checks on both releases |
| --- | --- |
| Codex | MCP lookup, `CODEX_HOME` path override, preserved `model`, instructions, translated rule link and agent description in the model request |
| Claude Code | MCP lookup, `CLAUDE_CONFIG_DIR` path override, instructions, skill and agent descriptions, slash command expansion, conditional rule, hook execution and preserved `env` |
| OpenCode and Kilo | Config directory, agent prompt, command template, skill discovery, MCP argument, projected `model` and preserved `username` through native debug commands |
| Pi | Agent directory, instructions, translated rule link, skill, prompt template, extension loading, MCP schema validation, projected `defaultModel` and preserved `theme` through Pi's modules |
| Qwen | MCP argument, `QWEN_HOME` path override, `qwen hooks list`, plus instructions, translated rule link, slash command expansion and preserved `model.name` against a loopback endpoint |
| Oh My Pi | Agent directory, instructions, rules, skill, agent, slash command, extension loading, MCP config, projected `hideThinkingBlock` and preserved `defaultThinkingLevel` through Oh My Pi's Bun modules |
| Grok Build | Config path and `GROK_HOME` override, instructions, translated rule link, skill, command, agent, hook, MCP server, projected and preserved `[compat]` settings with zero warnings through `grok inspect --json` and `grok mcp list` |
| GitHub Copilot CLI | Instructions, conditional rules, skill and translated command discovery, MCP argument, `COPILOT_HOME` path override, projected `banner` and preserved `theme` through Copilot CLI commands |

The remaining harnesses have no versioned Linux reader in this job (Cursor, Devin and Antigravity are desktop or cloud products; Kimi's legacy PyPI CLI is deprecated; Amp uses non-semver versions; Factory Droid and Hermes are not yet packaged in this runner). A listed agent, hook or skill proves discovery only. Desktop-only behavior, OpenCode/Kilo plugin execution and instructions, Qwen agent discovery, and Copilot CLI agents/hooks still need separate verification. The OpenCode and Kilo readers omit plugins during `debug config`.

## What the checks prove

The local preservation check runs two real syncs against SQLite in a disposable Linux home. It checks an unrelated key and compares the resulting config bytes. For the nine native harnesses, preservation is also verified independently by reading the preserved key back through the harness itself (or observing its effect in the model request or hook environment). Schema checks validate file structure, native checks inspect the harness's own discovery output, and behavioral checks inspect what the harness sends to a loopback model endpoint or executes locally. Missing readers remain visible.

The behavioral checks use synthetic files and no external network. Claude Code reads a TypeScript file and a Python file in separate containers. The rule must appear only after the TypeScript read. A marker file records hook execution and the preserved environment variable. Codex, Claude Code and Qwen send their instructions to the local endpoint. Changes to tracked upstream source files only appear in the report.
