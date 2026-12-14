'use client';

import { useId, useRef, useState, type KeyboardEvent } from 'react';

export const INSTALL_COMMAND = 'npm install -g @microck/canonfig';

export const AGENT_PROMPT = [
  'Set up Canonfig on this computer.',
  '1. Install it: npm install -g @microck/canonfig@latest',
  "2. Install its agent skills: npx skills add https://github.com/Microck/canonfig.git --skill '*' --global --yes",
  '3. Follow the skill named setup-canonfig. If new skills only load after a restart, read ~/.agents/skills/setup-canonfig/SKILL.md.',
].join('\n');

type TabId = 'npm' | 'agent';

const TABS: ReadonlyArray<{
  readonly id: TabId;
  readonly label: string;
  readonly copyLabel: string;
  readonly text: string;
  readonly note: string;
}> = [
  {
    id: 'npm',
    label: 'npm',
    copyLabel: 'npm install command',
    text: INSTALL_COMMAND,
    note: 'Requires Node.js 24.15+ or 26+. Run canonfig ui or canonfig setup plan after installing.',
  },
  {
    id: 'agent',
    label: 'Agent prompt',
    copyLabel: 'agent setup prompt',
    text: AGENT_PROMPT,
    note: 'Paste into Claude Code, Codex, or any agent with shell access. It inspects first and waits for approval before writing.',
  },
];

/**
 * Interactive install block for the landing page. Lets visitors copy either
 * the global npm install command or the 3-step prompt for their coding agent.
 */
export function InstallBox({ defaultTab = 'npm', align = 'start' }: { defaultTab?: TabId; align?: 'start' | 'center' }) {
  const baseId = useId();
  const [active, setActive] = useState<TabId>(defaultTab);
  const [copiedTab, setCopiedTab] = useState<TabId | null>(null);
  const timerRef = useRef<number | null>(null);
  const tabRefs = useRef<Partial<Record<TabId, HTMLButtonElement | null>>>({});

  const current = TABS.find((tab) => tab.id === active) ?? TABS[0]!;
  const isCopied = copiedTab === current.id;

  function selectTab(next: TabId) {
    setActive(next);
    setCopiedTab(null);
  }

  function handleTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % TABS.length;
    if (event.key === 'ArrowLeft') nextIndex = (index - 1 + TABS.length) % TABS.length;
    if (event.key === 'Home') nextIndex = 0;
    if (event.key === 'End') nextIndex = TABS.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const target = TABS[nextIndex];
    if (!target) return;
    selectTab(target.id);
    tabRefs.current[target.id]?.focus();
  }

  async function copyCurrent() {
    try {
      await navigator.clipboard.writeText(current.text);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      setCopiedTab(current.id);
      timerRef.current = window.setTimeout(() => {
        setCopiedTab(null);
        timerRef.current = null;
      }, 1600);
    } catch {
      // Clipboard access can be denied or unavailable; the text remains selectable.
      setCopiedTab(null);
    }
  }

  return (
    <div className="install" data-align={align}>
      <div className="install-card">
        <div className="install-bar">
          <div className="install-tabs" role="tablist" aria-label="Install method">
            {TABS.map((tab, index) => {
              const selected = tab.id === active;
              return (
                <button
                  key={tab.id}
                  ref={(node) => {
                    tabRefs.current[tab.id] = node;
                  }}
                  type="button"
                  role="tab"
                  id={`${baseId}-tab-${tab.id}`}
                  aria-selected={selected}
                  aria-controls={`${baseId}-panel-${tab.id}`}
                  tabIndex={selected ? 0 : -1}
                  className="install-tab"
                  data-active={selected || undefined}
                  onClick={() => selectTab(tab.id)}
                  onKeyDown={(event) => handleTabKeyDown(event, index)}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>
          <button
            type="button"
            className="install-copy"
            data-copied={isCopied || undefined}
            onClick={copyCurrent}
          >
            {isCopied ? 'Copied' : 'Copy'}
            <span className="sa-sr">{isCopied ? '' : ` ${current.copyLabel}`}</span>
          </button>
        </div>
        <div
          role="tabpanel"
          id={`${baseId}-panel-${current.id}`}
          aria-labelledby={`${baseId}-tab-${current.id}`}
          className="install-body"
          data-mode={current.id}
        >
          {current.id === 'npm' ? (
            <code className="install-line">
              <span className="sa-term-prompt" aria-hidden="true">
                {'$ '}
              </span>
              {INSTALL_COMMAND}
            </code>
          ) : (
            <pre className="install-prompt">{AGENT_PROMPT}</pre>
          )}
        </div>
      </div>
      <p className="install-note">{current.note}</p>
    </div>
  );
}
