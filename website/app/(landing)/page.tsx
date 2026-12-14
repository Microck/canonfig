import { Fragment, type ReactNode } from 'react';
import type { Metadata } from 'next';
import { shareImage } from '@/lib/site';
import { DEMO, SiteFooter, SiteNav } from './chrome';
import HeroDiagram from './demos/hero';
import { HarnessStrip } from './demos/harness-strip';
import { ProjectionPreview } from './demos/projection';
import { PublishScene } from './demos/publish';
import SafetyCards from './demos/safety';
import { DitherBand } from './dither-band';
import { InstallBox } from './install-box';
import './page.css';

const TITLE = 'Canonfig: one AI agent setup on every machine';
const DESCRIPTION =
  'Keep your instructions, skills, MCP servers, hooks, and settings in ~/.canonfig/. Canonfig writes native config files for Claude Code, Codex, and 14 other agents on one machine or across all of them.';

export const metadata: Metadata = {
  title: { absolute: TITLE },
  description: DESCRIPTION,
  alternates: {
    canonical: '/',
    types: {
      'application/rss+xml': '/changelog/rss.xml',
    },
  },
  openGraph: {
    type: 'website',
    siteName: 'Canonfig',
    title: TITLE,
    description: DESCRIPTION,
    url: '/',
    images: [shareImage],
  },
};

/**
 * Links into /docs are plain <a> elements, not next/link: the docs are a
 * separate visual system whose stylesheet must not stay loaded on this page
 * (app/layout.tsx).
 */
export default function HomePage() {
  return (
    <>
      <SiteNav current="home" />
      <main id="main">
        <Hero />
        <HarnessStrip />
        <Projection />
        <Safety />
        <Machines />
        <Surface />
        <Faq />
      </main>
      <SiteFooter showClosing />
    </>
  );
}

// The headline's words in reading order; the emphasised clause is green.
const HEADLINE = [
  { words: ['Use', 'the', 'same', 'AI', 'setup'], em: false },
  { words: ['on', 'every', 'machine.'], em: true },
];

// Intro timing (page.css `.intro`): one word every 80ms, then the lead,
// install box, actions, and map once the words have landed.
const WORD_STAGGER_MS = 80;
const LEAD_DELAY_MS = 420;

function Hero() {
  let word = 0;
  return (
    <section className="sa-grid hero" aria-labelledby="hero-title">
      <div className="hero-inner">
        <h1 className="hero-title" id="hero-title">
          {HEADLINE.map(({ words, em }) => {
            // The space sits outside each word: a moving word is inline-block,
            // which would swallow a trailing space of its own.
            const spans = words.map((text) => (
              <Fragment key={text}>
                <span className="intro intro-word" style={{ '--animation-delay': `${word++ * WORD_STAGGER_MS}ms` }}>
                  {text}
                </span>{' '}
              </Fragment>
            ));
            return em ? <em key="em">{spans}</em> : spans;
          })}
        </h1>
        <p className="hero-lead intro" style={{ '--animation-delay': `${LEAD_DELAY_MS}ms` }}>
          Keep your instructions, skills, MCP servers, hooks, and settings in <code>~/.canonfig/</code>. Canonfig translates that folder into each agent&apos;s native config files on one computer or across all of them.
        </p>
        <div className="hero-install intro" style={{ '--animation-delay': `${LEAD_DELAY_MS + 90}ms` }}>
          <InstallBox defaultTab="npm" align="start" />
        </div>
        <div className="hero-actions intro" style={{ '--animation-delay': `${LEAD_DELAY_MS + 160}ms` }}>
          <a className="sa-btn sa-btn-primary" href={DEMO}>
            Try the interactive demo
          </a>
          <a className="sa-btn sa-btn-ghost" href="/docs/tutorials/first-sync/">
            First sync tutorial
          </a>
        </div>
      </div>

      {/* The map stands on the GUI's dithered horizon, full width and faded
          out on every side, so the texture has no edge of its own. */}
      <div className="hero-map intro intro-fade" style={{ '--animation-delay': `${LEAD_DELAY_MS + 220}ms` }}>
        <DitherBand />
        <div className="hero-stage">
          <HeroDiagram />
        </div>
      </div>
    </section>
  );
}

function Projection() {
  return (
    <Section id="projection">
      <SectionHead
        title="One folder, every harness."
        lead="Author your setup once in ~/.canonfig/. Canonfig writes only the files and keys it owns for each installed agent, and leaves logins, sessions, and history untouched."
      />
      <ProjectionPreview />
    </Section>
  );
}

function Safety() {
  return (
    <Section id="safety">
      <SectionHead title="What happens when you sync?" />
      <SafetyCards />
    </Section>
  );
}

/** The publish scene (demos/publish.tsx), framed as the link into the demo. */
function Machines() {
  return (
    <Section id="machines">
      <SectionHead
        title="Run it from the terminal or your browser."
        lead="Launch canonfig ui on any machine to inspect plans, publish signed revisions, zoom into each machine's harness patchboard, and review hand-edit diffs."
      />
      <a className="shot" href={DEMO}>
        <PublishScene />
        <span className="shot-caption">Try the interactive browser demo</span>
      </a>
    </Section>
  );
}

/** What Canonfig does and does not do, verified against v8.0.0. */
function Surface() {
  const does = [
    'Projects ~/.canonfig/ into 16 harnesses on one machine or many',
    'Applies local edits automatically with canonfig watch',
    'Ships a local browser workspace and machine map via canonfig ui',
    'Signs and versions every revision, then verifies files after writing',
    'Shares named secrets only with canonfig:secrets machines',
    'Runs on Linux, macOS, and Windows with native OS schedules',
  ];
  const doesNot = [
    'Copy changes back from followers',
    'Touch logins, sessions, or chat history',
    'Require a hosted service or resident follower daemon',
    'Publish files outside the ~/.canonfig/ allowlist',
  ];

  return (
    <Section id="surface">
      <div className="checks">
        <div>
          <h2 className="sa-label" data-tone="ok">
            Canonfig
          </h2>
          <ul className="check-list" data-tone="ok">
            {does.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
        <div>
          <h2 className="sa-label">It doesn&apos;t</h2>
          <ul className="check-list" data-tone="off">
            {doesNot.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      </div>
    </Section>
  );
}

interface FaqItem {
  readonly question: string;
  readonly answer: ReactNode;
}

const FAQ_ITEMS: ReadonlyArray<FaqItem> = [
  {
    question: 'Can I use Canonfig on just one computer?',
    answer: (
      <>
        Yes. You can author <code>~/.canonfig/</code> locally without setting up a Source service or enrolling other machines, and Canonfig will project your shared instructions, skills, MCP servers, hooks, and settings into every installed harness on that computer. Run <code>canonfig watch enable</code> to apply edits automatically whenever you save a file in the folder.
      </>
    ),
  },
  {
    question: 'Will it overwrite my existing config, logins, or chat history?',
    answer: (
      <>
        Before Canonfig first writes to a harness, it saves what it is about to replace into a private Takeover Snapshot under <code>~/.canonfig/.backups/</code>, and <code>canonfig restore</code> puts those files back. Every harness also has a fixed never-touch list for auth files, sessions, and history, and in shared files such as <code>~/.claude.json</code> Canonfig modifies only the keys it owns. See the{' '}
        <a href="/docs/reference/harnesses/">harness reference</a>.
      </>
    ),
  },
  {
    question: 'How do MCP API keys and shared secrets work?',
    answer: (
      <>
        Structured configuration in <code>canonfig.jsonc</code> is checked for recognizable literal credentials and blocks publication before anything is signed; keep secrets out of authored files such as <code>AGENTS.md</code> and hook scripts. Reference environment variables with <code>{'{ "fromEnv": "NAME" }'}</code>, or store named secrets in owner-only local credential files with <code>canonfig secrets set</code> and reference them with <code>fromSecret</code>. Shared secrets are transferred only to followers enrolled in the <code>canonfig:secrets</code> group over the pinned HTTPS connection. See{' '}
        <a href="/docs/how-to/share-mcp-credentials/">Share MCP credentials</a>.
      </>
    ),
  },
  {
    question: 'How is this different from a dotfiles repo with stow, chezmoi, or git?',
    answer: (
      <>
        Dotfiles tools copy identical files into fixed paths. AI harnesses disagree on file locations, formats (TOML, JSON, JSONC, YAML, Markdown, TypeScript plugins), hook event names, and shared state files that mix user logins with MCP settings. Canonfig translates one canonical folder into all 16 native formats, verifies every written surface, isolates machine-local overrides in <code>~/.canonfig/local/</code>, and handles Linux, macOS, and Windows path differences.
      </>
    ),
  },
  {
    question: 'What happens if I edit a managed file directly on a follower?',
    answer: (
      <>
        Canonfig detects the edit as Follower Drift, keeps your hand-edited file intact, and stops the sync at that resource instead of overwriting your work. Resources applied before the conflict stay applied; later resources are skipped until you resolve it. You can inspect the diff in <code>canonfig ui</code> or run <code>canonfig sync --plan</code> to choose whether to keep the local change or take the Source&apos;s version. See{' '}
        <a href="/docs/how-to/recover/#resolve-follower-drift">Resolve Follower Drift</a>.
      </>
    ),
  },
  {
    question: 'Does Canonfig require a cloud service or open ports on the internet?',
    answer: (
      <>
        No. Your Source Machine serves signed Profile Revisions over loopback HTTPS by default, and remote followers connect through an ephemeral on-demand SSH tunnel (<code>canonfig tunnel</code>) or directly over a private Tailscale or Headscale tailnet with pinned TLS and signing keys. Scheduled syncs run through systemd, launchd, or Windows Task Scheduler with no resident follower daemon. See{' '}
        <a href="/docs/how-to/connect-over-tailnet/">Connect over a tailnet</a>.
      </>
    ),
  },
  {
    question: 'How do updates and version compatibility work?',
    answer: (
      <>
        Run <code>canonfig update apply --apply</code> to update a user-owned global npm installation within the same major version, or roll out the Source&apos;s release to enrolled followers with <code>canonfig source update --apply</code>. A Source Machine and its Follower Machines must stay on the same <code>major.minor</code> release line. See the{' '}
        <a href="/changelog/">changelog</a> for upgrade notes across releases.
      </>
    ),
  },
];

function Faq() {
  return (
    <Section id="faq">
      <SectionHead
        title="Common questions"
        lead="How Canonfig handles single-machine setups, backups, secrets, hand edits, and transport."
      />
      <div className="faq">
        {FAQ_ITEMS.map((item) => (
          <details key={item.question} className="faq-item">
            <summary className="faq-summary">
              <span>{item.question}</span>
              <span className="faq-icon" aria-hidden="true" />
            </summary>
            <p className="faq-answer">{item.answer}</p>
          </details>
        ))}
      </div>
    </Section>
  );
}

/* ------------------------------------------------------------- primitives --- */

function Section({ id, children }: { id: string; children: ReactNode }) {
  return (
    <section id={id} className="sa-grid sa-section">
      <div>{children}</div>
    </section>
  );
}

function SectionHead({ title, lead }: { title: string; lead?: string }) {
  return (
    <div className="sa-head">
      <h2>{title}</h2>
      {lead ? <p className="sa-head-lead">{lead}</p> : null}
    </div>
  );
}
