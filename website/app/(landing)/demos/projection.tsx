'use client';

import { useId, useRef, useState, type KeyboardEvent } from 'react';
import { HarnessLogo, type HarnessLogoId } from './harnesses';
import './projection.css';

interface FolderEntry {
  readonly path: string;
  readonly role: string;
  readonly local?: boolean;
}

const FOLDER_ENTRIES: ReadonlyArray<FolderEntry> = [
  { path: 'AGENTS.md', role: 'Global instructions' },
  { path: 'rules/<id>.md', role: 'Scoped rules' },
  { path: 'skills/<name>/', role: 'Agent skills' },
  { path: 'agents/<id>.md', role: 'Subagents' },
  { path: 'commands/<id>.md', role: 'Slash commands' },
  { path: 'hooks/', role: 'Lifecycle scripts' },
  { path: 'canonfig.jsonc', role: 'MCP servers, hooks, settings, tools, groups' },
  { path: 'local/', role: 'Machine-only overrides (never published)', local: true },
];

interface HarnessMapping {
  readonly id: string;
  readonly name: string;
  readonly logo: HarnessLogoId;
  readonly root: string;
  readonly writes: ReadonlyArray<{ readonly target: string; readonly detail: string }>;
  readonly untouched: ReadonlyArray<string>;
  readonly note?: string;
}

// Verified against website/content/docs/reference/harnesses.mdx and src/projection/adapters/.
const MAPPINGS: ReadonlyArray<HarnessMapping> = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    logo: 'claude-code',
    root: '~/.claude/',
    writes: [
      { target: 'CLAUDE.md', detail: 'instructions' },
      { target: 'rules/, skills/, agents/, commands/', detail: 'mirrored folders' },
      { target: 'settings.json', detail: 'hooks and declared settings keys' },
      { target: '~/.claude.json', detail: 'mcpServers key only' },
    ],
    untouched: ['.credentials.json', 'projects/', 'sessions/', 'history.jsonl', 'all other keys in ~/.claude.json'],
  },
  {
    id: 'codex',
    name: 'Codex',
    logo: 'openai-codex',
    root: '~/.codex/',
    writes: [
      { target: 'AGENTS.md', detail: 'instructions plus rule links' },
      { target: '~/.agents/skills/', detail: 'shared skills and translated commands' },
      { target: 'agents/<id>.toml', detail: 'subagents' },
      { target: 'hooks.json', detail: 'lifecycle hooks' },
      { target: 'config.toml', detail: 'mcp_servers and declared settings keys' },
    ],
    untouched: ['auth.json', 'history.jsonl', 'sessions/', 'log/', 'rules/ (Codex execution policy)'],
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    logo: 'opencode',
    root: '~/.config/opencode/',
    writes: [
      { target: 'AGENTS.md', detail: 'instructions plus rule links' },
      { target: 'skills/, agents/, commands/', detail: 'mirrored folders' },
      { target: 'plugins/canonfig.ts', detail: 'all 12 canonical hook events' },
      { target: 'opencode.json', detail: 'mcp and declared settings keys' },
    ],
    untouched: ['~/.local/share/opencode/ (auth.json)', '~/.cache/opencode/', 'provider key'],
  },
  {
    id: 'cursor',
    name: 'Cursor',
    logo: 'cursor',
    root: '~/.cursor/',
    writes: [
      { target: '~/.agents/skills/', detail: 'shared skills' },
      { target: 'agents/, commands/', detail: 'subagents and slash commands' },
      { target: 'hooks.json', detail: 'lifecycle hooks' },
      { target: 'mcp.json', detail: 'mcpServers key only' },
      { target: 'cli-config.json', detail: 'declared settings keys' },
    ],
    untouched: ['chats/', 'worktrees/', 'extensions/'],
    note: 'Cursor keeps user instructions outside the filesystem, so Canonfig reports them as unsupported and skips them cleanly.',
  },
  {
    id: 'copilot-cli',
    name: 'Copilot CLI',
    logo: 'github-copilot',
    root: '~/.copilot/',
    writes: [
      { target: 'copilot-instructions.md', detail: 'instructions' },
      { target: 'instructions/, skills/, agents/', detail: 'rules, skills, and subagents' },
      { target: 'hooks/canonfig.json', detail: 'lifecycle hooks' },
      { target: 'mcp-config.json', detail: 'mcpServers key only' },
      { target: 'settings.json', detail: 'declared settings keys' },
    ],
    untouched: ['config.json', 'mcp-secrets/', 'session-state/', 'permissions-config.json', 'providers.json'],
  },
  {
    id: 'oh-my-pi',
    name: 'Oh My Pi',
    logo: 'oh-my-pi',
    root: '~/.omp/agent/',
    writes: [
      { target: 'AGENTS.md', detail: 'instructions' },
      { target: 'rules/, skills/, agents/, commands/', detail: 'mirrored folders' },
      { target: 'extensions/canonfig.ts', detail: 'lifecycle hooks' },
      { target: 'mcp.json', detail: 'mcpServers key only' },
      { target: 'config.yml', detail: 'declared settings keys' },
    ],
    untouched: ['agent.db (login)', 'history.db', 'models.db', 'sessions/', 'memories/'],
  },
];

/**
 * Interactive projection explorer: shows what lives in ~/.canonfig/ on the left
 * and the exact files Canonfig writes vs never touches for a selected harness.
 */
export function ProjectionPreview() {
  const baseId = useId();
  const [selectedId, setSelectedId] = useState(MAPPINGS[0]!.id);
  const tabRefs = useRef<Partial<Record<string, HTMLButtonElement | null>>>({});

  const current = MAPPINGS.find((item) => item.id === selectedId) ?? MAPPINGS[0]!;

  function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % MAPPINGS.length;
    if (event.key === 'ArrowLeft') nextIndex = (index - 1 + MAPPINGS.length) % MAPPINGS.length;
    if (event.key === 'Home') nextIndex = 0;
    if (event.key === 'End') nextIndex = MAPPINGS.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const next = MAPPINGS[nextIndex];
    if (!next) return;
    setSelectedId(next.id);
    tabRefs.current[next.id]?.focus();
  }

  return (
    <div className="proj">
      <div className="proj-pane proj-source">
        <div className="proj-pane-head">
          <code className="proj-root">~/.canonfig/</code>
          <span className="proj-tag">You edit this folder</span>
        </div>
        <ul className="proj-tree">
          {FOLDER_ENTRIES.map((entry) => (
            <li key={entry.path} data-local={entry.local || undefined}>
              <code>{entry.path}</code>
              <span>{entry.role}</span>
            </li>
          ))}
        </ul>
      </div>

      <div className="proj-pane proj-target">
        <div className="proj-tabs" role="tablist" aria-label="Target harness projection">
          {MAPPINGS.map((mapping, index) => {
            const active = mapping.id === current.id;
            return (
              <button
                key={mapping.id}
                ref={(node) => {
                  tabRefs.current[mapping.id] = node;
                }}
                type="button"
                role="tab"
                id={`${baseId}-tab-${mapping.id}`}
                aria-selected={active}
                aria-controls={`${baseId}-panel-${mapping.id}`}
                tabIndex={active ? 0 : -1}
                className="proj-tab"
                data-active={active || undefined}
                onClick={() => setSelectedId(mapping.id)}
                onKeyDown={(event) => handleKeyDown(event, index)}
              >
                <HarnessLogo logo={mapping.logo} className="proj-tab-logo" />
                <span>{mapping.name}</span>
              </button>
            );
          })}
        </div>

        <div
          role="tabpanel"
          id={`${baseId}-panel-${current.id}`}
          aria-labelledby={`${baseId}-tab-${current.id}`}
          className="proj-panel"
        >
          <div className="proj-pane-head">
            <code className="proj-root">{current.root}</code>
            <a className="proj-all-link" href="/docs/reference/harnesses/">
              All 17 harnesses
            </a>
          </div>

          <div className="proj-group">
            <h3 className="sa-label" data-tone="ok">
              Canonfig writes
            </h3>
            <ul className="proj-writes">
              {current.writes.map((row) => (
                <li key={row.target}>
                  <code>{row.target}</code>
                  <span>{row.detail}</span>
                </li>
              ))}
            </ul>
          </div>

          <div className="proj-group">
            <h3 className="sa-label">Never touches</h3>
            <ul className="proj-untouched">
              {current.untouched.map((path) => (
                <li key={path}>
                  <code>{path}</code>
                </li>
              ))}
            </ul>
          </div>

          {current.note ? <p className="proj-note">{current.note}</p> : null}
        </div>
      </div>
    </div>
  );
}
