Canonfig is a one-way configuration synchronizer for AI agent harnesses across Linux, macOS, and Windows (CLI and local browser UI `canonfig ui`). Canonical user-facing terminology lives in `GLOSSARY` in `ui/src/shared/shared.tsx`.

## CLI, GUI, and demo parity

- When adding a CLI command or flag for routine setup, operation, review, or recovery, add or extend the matching live GUI workflow (Source and Follower roles as applicable) in the same change. Keep scripting, machine-readable output, process supervision, and low-level overrides CLI-only.
- Do not instruct users to run CLI commands in the GUI unless strictly necessary; routine setup, review, sync, and recovery actions must be completable directly in the GUI.
- Keep the public `/demo/` build in parity with the live GUI by sharing `ui/src/workspace/` screens and updating simulated state/actions when a demo workflow changes.
- For GUI visual rules not covered by `npm run ui:lint`, read [ui/DESIGN.md](ui/DESIGN.md).

## Changelog

- Add a user-facing bullet under `## Unreleased` and a `###` topic heading at the top of `CHANGELOG.md` (creating `## Unreleased` if absent) for changes to commands, flags, exit codes, GUI flows, file formats, or user-visible bug fixes. Skip refactors, tests, CI, and website-only changes.
- Write one full sentence per change, put commands and paths in backticks, omit PR numbers, and never edit a released section ([docs/release-runbook.md](docs/release-runbook.md)).

## Adding a harness

- Whenever you add a Target Harness adapter, add matching compatibility coverage in `tools/compatibility/` (`monitor.ts`, `probe.ts`, `reader.ts`, `repair.ts`, `surfaces.ts`, `sync.ts`) in the same PR.
- Add release and documentation/source monitoring, plus an isolated Docker native or behavioral reader covering every declared surface that can be verified offline (paths, instructions, rules, skills, agents, commands, hooks, MCP, settings, preservation).
- If the harness publishes versioned Linux releases, register it as a two-version target with a known-good independent control in `probe.ts` and `repair.ts`, and add its adapter filename to `.github/workflows/compatibility-patch.yml`. If it only exposes a latest binary, register it as a single-version live target. Document any remaining unverifiable surfaces in [docs/harness-compatibility.md](docs/harness-compatibility.md).

## Verification

- CLI/root: `npm run typecheck && npm run lint && npm test`
- UI: `npm run ui:typecheck && npm run ui:lint` and `TSX_TSCONFIG_PATH=ui/tsconfig.app.json node --import tsx --test 'ui/src/**/*.test.ts' 'ui/src/**/*.test.tsx'`
