import { Fragment, type ReactNode } from 'react';
import type { Metadata } from 'next';
import { loadChangelog, type ChangelogRelease } from '@/lib/changelog';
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

/** Renders inline code spans, bold text, and Markdown links safely as React nodes. */
function renderInline(text: string): ReactNode {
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
        const href = linkMatch[2].startsWith('http') || linkMatch[2].startsWith('/')
          ? linkMatch[2]
          : `${REPO}/blob/main/${linkMatch[2]}`;
        return (
          <a key={index} href={href}>
            {linkMatch[1]}
          </a>
        );
      }
    }
    return <Fragment key={index}>{part}</Fragment>;
  });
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
        {release.sections.map((section) => (
          <div key={section.heading} className="cl-group">
            <h3>{section.heading}</h3>
            <ul>
              {section.items.map((item, itemIndex) => (
                <li key={itemIndex}>{renderInline(item)}</li>
              ))}
            </ul>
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
