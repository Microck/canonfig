import { Fragment, type ReactNode } from 'react';
import type { Metadata } from 'next';
import { loadChangelog, type ChangelogBlock, type ChangelogRelease } from '@/lib/changelog';
import { shareImage } from '@/lib/site';
import { REPO, SiteFooter, SiteNav } from '../chrome';
import '../page.css';
import './changelog.css';

const TITLE = 'Changelog';
const DESCRIPTION = 'Every shipped Canonfig release, newest first, generated directly from CHANGELOG.md.';

export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  alternates: {
    canonical: '/changelog/',
    types: {
      'application/rss+xml': '/changelog/rss.xml',
    },
  },
  openGraph: {
    type: 'website',
    siteName: 'Canonfig',
    title: `${TITLE} | Canonfig`,
    description: DESCRIPTION,
    url: '/changelog/',
    images: [shareImage],
  },
};

function resolveHref(rawHref: string, version: string): string | null {
  if (rawHref.startsWith('https://') || rawHref.startsWith('http://') || rawHref.startsWith('/')) {
    return rawHref;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(rawHref)) return null;
  const cleaned = rawHref.replace(/^\.\//, '');
  return `${REPO}/blob/v${version}/${cleaned}`;
}

/** Renders inline code spans, bold text, and Markdown links safely as React nodes. */
function renderInline(text: string, version: string): ReactNode {
  const tokenPattern = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\))/g;
  const parts = text.split(tokenPattern);
  return parts.map((part, index) => {
    if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
      return <code key={index}>{part.slice(1, -1)}</code>;
    }
    if (part.startsWith('**') && part.endsWith('**') && part.length >= 4) {
      return <strong key={index}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith('[')) {
      const linkMatch = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(part);
      if (linkMatch?.[1] && linkMatch[2]) {
        const href = resolveHref(linkMatch[2], version);
        if (href) {
          return (
            <a key={index} href={href}>
              {linkMatch[1]}
            </a>
          );
        }
        return <Fragment key={index}>{linkMatch[1]}</Fragment>;
      }
    }
    return <Fragment key={index}>{part}</Fragment>;
  });
}

function renderBlock(block: ChangelogBlock, blockIndex: number, version: string): ReactNode {
  switch (block.type) {
    case 'paragraph':
      return <p key={blockIndex}>{renderInline(block.text, version)}</p>;
    case 'list':
      return (
        <ul key={blockIndex}>
          {block.items.map((item, itemIndex) => (
            <li key={itemIndex}>{renderInline(item, version)}</li>
          ))}
        </ul>
      );
    case 'code':
      return (
        <pre key={blockIndex} className="cl-code">
          <code>{block.code}</code>
        </pre>
      );
  }
}

function ReleaseEntry({ release }: { release: ChangelogRelease }) {
  return (
    <article id={release.slug} className="cl-release">
      <div className="cl-meta">
        <h2 className="cl-version">
          <a href={`#${release.slug}`}>v{release.version}</a>
        </h2>
        {release.date ? (
          <time className="cl-date sa-mono" dateTime={release.date}>
            {release.date}
          </time>
        ) : null}
        <a className="cl-gh" href={`${REPO}/releases/tag/v${release.version}`}>
          GitHub release
        </a>
      </div>
      <div className="cl-body">
        {release.sections.map((section, sectionIndex) => (
          <div key={section.heading ?? `intro-${sectionIndex}`} className="cl-group">
            {section.heading ? <h3>{section.heading}</h3> : null}
            {section.blocks.map((block, blockIndex) => renderBlock(block, blockIndex, release.version))}
          </div>
        ))}
      </div>
    </article>
  );
}

export default function ChangelogPage() {
  const releases = loadChangelog();
  const latestMajor = releases[0]?.major ?? 8;
  const recent = releases.filter((release) => release.major >= latestMajor - 1);
  const older = releases.filter((release) => release.major < latestMajor - 1);

  const olderMajors = Array.from(new Set(older.map((release) => release.major)));

  return (
    <>
      <SiteNav current="changelog" />
      <main id="main" className="sa-grid cl">
        <div className="cl-inner">
          <header className="cl-header">
            <h1>Changelog</h1>
            <p className="cl-lead">
              Every shipped Canonfig release, newest first. Upgrade notes and breaking changes are called out at the top of each major release.
            </p>
            <div className="cl-actions">
              <a className="sa-btn sa-btn-ghost" href="/changelog/rss.xml">
                RSS feed
              </a>
              <a className="sa-btn sa-btn-ghost" href={`${REPO}/releases`}>
                GitHub Releases
              </a>
            </div>
          </header>

          <section aria-label="Recent releases" className="cl-list">
            {recent.map((release) => (
              <ReleaseEntry key={release.version} release={release} />
            ))}
          </section>

          {olderMajors.length > 0 ? (
            <section aria-label="Earlier releases" className="cl-archive">
              <h2 className="cl-archive-title">Earlier major versions</h2>
              {olderMajors.map((major) => {
                const group = older.filter((release) => release.major === major);
                const newest = group[0]?.version ?? `${major}.0.0`;
                const oldest = group[group.length - 1]?.version ?? newest;
                return (
                  <details key={major} className="cl-major">
                    <summary className="cl-major-summary">
                      <span>
                        Version {major}.x{' '}
                        <span className="cl-major-range sa-mono">
                          (v{oldest} to v{newest}, {group.length} {group.length === 1 ? 'release' : 'releases'})
                        </span>
                      </span>
                      <span className="faq-icon" aria-hidden="true" />
                    </summary>
                    <div className="cl-list">
                      {group.map((release) => (
                        <ReleaseEntry key={release.version} release={release} />
                      ))}
                    </div>
                  </details>
                );
              })}
            </section>
          ) : null}
        </div>
      </main>
      <SiteFooter showClosing={false} />
    </>
  );
}
