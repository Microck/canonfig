# Adding a Target Harness

Follow these steps in order when adding a new Target Harness to Canonfig. Every adapter is pure: it maps a `RootContext` to absolute paths and a `CanonicalModel` to surface content, while the projection engine handles observation, takeover snapshots, drift checks, and atomic writes.

## 1. Verify upstream behavior from primary sources

Before writing code, inspect the harness's official documentation and, when public, its source repository. Record the exact facts for each item below:

- **Id and executable:** lowercase kebab-case `TargetId`, display name, and binary name(s) for `detect.ts`. Put shared binary names (such as `agent`) in `genericExecutables` so detection also requires the harness root to exist.
- **Root and environment overrides:** default global directory under `~` (and Windows `%APPDATA%` when it differs), plus any env var that relocates it.
- **Owned surfaces:** exact paths and formats (`json`, `toml`, `yaml`) for instructions, rules (native directory or linked from instructions), skills (private directory vs shared `~/.agents/skills/`), agents, commands (native directory vs translated into skills), hooks, MCP servers, and settings.
- **Never-touch state and credentials:** auth files, API-key stores, browser state, SQLite databases, sessions, logs, caches, and plugin caches. Add generic-named credential files or directories to `layout.credentials` so full backups exclude them by default.
- **Format specifics:** MCP key path, transport/field names, env reference syntax, unsupported MCP options, hook event names, hook timeout unit (ms vs whole seconds), hook prompt/session advisory JSON output, and subagent frontmatter/tool names.
- **Distribution:** npm package, versioned Linux binary, GitHub release tarballs, or latest-only installer script.

**Done when:** every path, key, and schema rule is backed by an upstream doc or source URL listed in `descriptor.docs`.

## 2. Wire the core adapter and runtime

Touch every file below that applies to the harness:

| File | What to add |
| --- | --- |
| `src/projection/model.ts` | Append the id to `TARGET_IDS`. |
| `src/domain/config-path.ts` | Add the MCP key path to `nativeMcpKeys` if it is not already present (for example, nested `mcp.servers` or escaped `amp\.mcpServers`). Without this, `exclusions.mcp` (`preserveMcp`) and `configOwnership` will not recognize the MCP map. |
| `src/projection/adapters/shared-hooks.ts` | Add the `ReadonlyMap<HookEvent, string>` event table when the harness shares the declarative hook helpers. |
| `src/projection/adapters/tools.ts` | Add the harness's native tool names per `Capability` to `maps`. |
| `src/projection/adapters/<name>.ts` | Implement `HarnessAdapter` (`descriptor`, `layout`, `project`). Set `verifiedAt: VERIFIED_AT`, declare `neverTouch` and `credentials`, set `sharedSkills`, and list every global reader in `skillSources` in the harness's real precedence order. |
| `src/projection/adapters/index.ts` | Import, export, and register the adapter in `ADAPTERS` (checked by `satisfies Record<TargetId, HarnessAdapter>`). |
| `src/projection/templates/runtime.ts` | List the events whose hook output reaches the model in `HOOK_CONTEXT_EVENTS`, and update `hookRunnerSource` if the harness needs its own context shape, custom blocking or stop-continuation JSON instead of exit code 2, or a generated plugin/extension shim. Add the harness to the hook output table in `website/content/docs/reference/canonfig-folder.mdx`. |
| `src/runtime/mcp-check.ts` | Update `startupTimeout` or `launchOf` if the harness uses a new MCP timeout field, literal-only config values (no `${VAR}` expansion), or a non-standard SSE/stdio shape so `canonfig doctor` exercises it accurately. |
| `src/backup/backup.types.ts` | Add the harness's relative session store paths (or `[]`) to `sessionStores` (checked by `satisfies Record<TargetId, readonly string[]>`). |
| `src/backup/backup-categories.ts` | Add any harness-specific `configuration`, `plugins`, `memory`, `history`, `credentials`, or `caches` store paths to `stores`. |
| `src/projection/detect.ts` | Only if the harness installs outside standard `PATH` / package-manager directories (such as T3-bundled Antigravity). |

**Done when:** `npm run typecheck` passes with zero errors across `src/`.

## 3. Register GUI metadata, demo parity, and brand marks

| File | What to add |
| --- | --- |
| `ui/src/shared/metadata.ts` | Append the id to `HarnessId` (in `TARGET_IDS` order) and add the matching display name to `HARNESS_NAMES`. Both live and `/demo/` screens read from `HARNESS_NAMES`. |
| `ui/src/shared/machine-map/logos/<id>.png` | Add a 48x48 PNG brand mark. `ui/src/shared/machine-map/harness-logo.tsx` discovers it automatically via `import.meta.glob`. |
| `website/public/harnesses/<logo>.svg` | Add a monochrome `fill="currentColor"` SVG mask for the landing page logo strip. |
| `website/app/(landing)/demos/harnesses.tsx` | Append `{ name, logo }` to `HARNESSES`. |
| `website/app/(landing)/page.tsx` and `website/app/(landing)/demos/projection.tsx` | Update the supported harness count. |

**Done when:** `npm run ui:typecheck && npm run ui:lint` passes.

## 4. Add offline compatibility monitoring and Docker verification

Add compatibility coverage in the same PR. Pick the track that matches how the harness distributes releases:

- **Two-version native target** (versioned npm package, versioned Linux binary, or versioned GitHub release tarballs whose config/discovery modules run offline in Docker):
  1. `tools/compatibility/monitor.ts`: add to `npmSources` (`undefined` if not on npm), add key upstream source files to `sourceFiles`, and register GitHub release polling in `githubReleaseRepos` + `urls` if not on npm.
  2. `tools/compatibility/probe.ts`: add to `packages` (npm) or `NativeTarget` + `isNativeTarget` + `buildImage` (non-npm), add the runner invocation in `read()`, and add an independent known-good native fixture in `controls`.
  3. `tools/compatibility/reader.ts`: add a `discover<Name>()` function that exercises the harness's own CLI or source modules offline (`--network=none`) for every verifiable surface (`paths`, `instructions`, `rules`, `skills`, `agents`, `commands`, `hooks`, `mcp`, `settings`, `preservation`).
  4. `tools/compatibility/repair.ts`: register the verified feature list under `controlled`.
  5. `tools/compatibility/surfaces.ts`: add a valid setting entry to `nativeSettings` if the harness has a settings surface.
  6. `tools/compatibility/sync.ts`: add a real preserved-key seed to `nativePreservedSeeds`, and include the id in `usesSharedMcpSettings` when MCP and settings live in the same config file.
  7. `.github/workflows/compatibility-patch.yml`: add the adapter filename stem to both adapter-allowlist regexes.
- **Single-version live target** (only exposes a latest binary installer): register in `repair.ts` (`liveFeatures`), `probe.ts` (`buildLiveImage` and `controls`), `reader.ts`, `monitor.ts`, `surfaces.ts`, and `sync.ts`. Do not add it to `.github/workflows/compatibility-patch.yml`.

Document the new target, its checked surfaces, any remaining `unverifiable` surfaces, and the updated target counts in `docs/harness-compatibility.md`.

**Done when:** `node --import tsx tools/compatibility/probe.ts <id> <prev> <latest>` (or `<id>` for a live target) exits 0 with `pass` on every declared feature.

## 5. Add tests

| File | What to cover |
| --- | --- |
| `tests/projection-adapters.test.ts` | Add to `SHARED_SKILLS` when `sharedSkills: true`, update the `overridden` roots snapshot, and add a `golden("<id>")` inline snapshot. |
| `tests/projection-translation.test.ts` | Add the harness to the hook event coverage table, assert native MCP fields and gap warnings, and add a prompt/session advisory runner case when supported. |
| `tests/projection-import.test.ts` | Add private skill root import and a focused import test for instructions, agents, commands, and MCP config (especially nested or unusual key shapes). |
| `tests/contract/harness-compatibility.test.ts` | Add a `repairRequest` assertion (for two-version targets) and a two-sync `syncFixture` roundtrip test proving projected keys and preserved local keys coexist. |

**Done when:** all four focused suites pass without modifying or weakening any existing assertions.

## 6. Update user documentation and changelog

- `README.md`: add the harness id to the supported list under `### harnesses`.
- `website/content/docs/how-to/choose-harnesses.mdx`: update the harness count and executable table.
- `website/content/docs/reference/harnesses.mdx`: update the harness count, summary table, per-harness ownership/never-touch section, settings file table, and unsupported MCP fields table.
- `CHANGELOG.md`: add one full sentence under `## Unreleased` and a `###` topic heading naming the id and key paths in backticks (no PR number).

## 7. Run full verification

Run every check before opening the pull request:

```sh
npm run typecheck && npm run lint && npm test
npm run ui:typecheck && npm run ui:lint
TSX_TSCONFIG_PATH=ui/tsconfig.app.json node --import tsx --test 'ui/src/**/*.test.ts' 'ui/src/**/*.test.tsx'
node --import tsx tools/compatibility/probe.ts <id> <prev> <latest>
```

## Common gotchas

- **`VERIFIED_AT` invariant:** `tests/projection-adapters.test.ts` checks that every adapter uses the shared `VERIFIED_AT` constant from `src/projection/adapters/shared.ts`.
- **Surface vs `neverTouch` overlap:** no surface target may equal, contain, or sit inside any `neverTouch` path. If a config file lives inside a subdirectory (such as `~/.zcode/cli/config.json`), list sibling state paths (`cli/db`, `cli/plugins`) in `neverTouch` rather than the parent `cli/` directory.
- **Shared MCP + settings config file:** when MCP and settings target the same file, add the harness to `usesSharedMcpSettings` in `tools/compatibility/sync.ts` so preservation seeds the real config file instead of falling back to a generic `local_key`.
- **Nested MCP key paths:** `import.ts` matches MCP keys with `/mcp/iu` and reads them via `getConfigPath`, while `plan.ts` and `executor.ts` look up exact membership in `nativeMcpKeys`. Always add non-standard MCP key paths to `nativeMcpKeys`.
- **ESM top-level `await` in Docker `tsx` readers:** if `probe.ts` runs `reader.ts` through `tsx` in `/tmp`, write the script as `/tmp/reader.mts` so Node/esbuild treats it as ESM.
- **Oxlint anti-slop rules:** avoid conditional empty object spreads (`...(cond ? { a } : {})`), runtime `typeof` on typed values, `unknown` parameters/returns, and unannotated type assertions. Build key-value pairs as typed `Array<[string, ConfigValue]>` and convert with `Object.fromEntries`.
