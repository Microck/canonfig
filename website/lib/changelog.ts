import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface ChangelogSection {
  readonly heading: string;
  readonly items: ReadonlyArray<string>;
}

export interface ChangelogRelease {
  readonly version: string;
  readonly major: number;
  readonly date: string;
  readonly slug: string;
  readonly sections: ReadonlyArray<ChangelogSection>;
}

function locateChangelog(): string {
  const candidates = [
    join(process.cwd(), '..', 'CHANGELOG.md'),
    join(process.cwd(), 'CHANGELOG.md'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('Could not locate CHANGELOG.md relative to website workspace');
}

function parseReleaseHeader(line: string): { version: string; major: number; date: string; slug: string } | null {
  const match = /^## v(\d+)\.(\d+)\.(\d+)(?:\s+-\s+(\d{4}-\d{2}-\d{2}))?\s*$/.exec(line);
  if (!match) return null;
  const [, majorText, minorText, patchText, date = ''] = match;
  if (!majorText || !minorText || !patchText) return null;
  const version = `${majorText}.${minorText}.${patchText}`;
  return {
    version,
    major: Number(majorText),
    date,
    slug: `v${majorText}-${minorText}-${patchText}`,
  };
}

function parseSections(lines: ReadonlyArray<string>): ReadonlyArray<ChangelogSection> {
  const sections: Array<{ heading: string; items: Array<string> }> = [];
  let current: { heading: string; items: Array<string> } | null = null;
  let fence: string | null = null;

  for (const rawLine of lines) {
    const fenceMatch = /^(`{3,}|~{3,})/.exec(rawLine);
    if (fenceMatch?.[1]) {
      const marker = fenceMatch[1];
      if (fence === null) {
        fence = marker;
      } else if (marker[0] === fence[0] && marker.length >= fence.length) {
        fence = null;
      }
      continue;
    }
    if (fence !== null) continue;

    if (rawLine.startsWith('### ')) {
      current = { heading: rawLine.slice(4).trim(), items: [] };
      sections.push(current);
      continue;
    }

    if (rawLine.startsWith('- ')) {
      if (current === null) {
        current = { heading: 'Changes', items: [] };
        sections.push(current);
      }
      current.items.push(rawLine.slice(2).trim());
      continue;
    }

    // Continuation lines of a wrapped Markdown bullet in CHANGELOG.md.
    if (current !== null && current.items.length > 0 && /^\s+\S/.test(rawLine)) {
      const lastIndex = current.items.length - 1;
      const previous = current.items[lastIndex] ?? '';
      current.items[lastIndex] = `${previous} ${rawLine.trim()}`;
    }
  }

  return sections.filter((section) => section.items.length > 0);
}

/**
 * Parses shipped releases from root CHANGELOG.md at build time.
 * Skips the Unreleased section and ignores headings inside fenced code blocks.
 */
export function loadChangelog(): ReadonlyArray<ChangelogRelease> {
  const text = readFileSync(locateChangelog(), 'utf8');
  const lines = text.split(/\r?\n/);
  let fence: string | null = null;
  const boundaries: Array<{ index: number; line: string }> = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const fenceMatch = /^(`{3,}|~{3,})/.exec(line);
    if (fenceMatch?.[1]) {
      const marker = fenceMatch[1];
      if (fence === null) {
        fence = marker;
      } else if (marker[0] === fence[0] && marker.length >= fence.length) {
        fence = null;
      }
      continue;
    }
    if (fence === null && line.startsWith('## ')) {
      boundaries.push({ index, line });
    }
  }

  const releases: Array<ChangelogRelease> = [];
  for (let position = 0; position < boundaries.length; position += 1) {
    const entry = boundaries[position];
    if (!entry) continue;
    const header = parseReleaseHeader(entry.line);
    if (!header) continue;
    const nextBoundary = boundaries[position + 1]?.index ?? lines.length;
    const sections = parseSections(lines.slice(entry.index + 1, nextBoundary));
    if (sections.length === 0) continue;
    releases.push({ ...header, sections });
  }
  return releases;
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function stripInlineMarkdown(value: string): string {
  return value
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1');
}

/** Generates an RSS 2.0 XML feed for the latest Canonfig releases. */
export function buildChangelogRss(releases: ReadonlyArray<ChangelogRelease>, origin: string): string {
  const base = origin.endsWith('/') ? origin.slice(0, -1) : origin;
  const changelogUrl = `${base}/changelog/`;
  const feedUrl = `${base}/changelog/rss.xml`;
  const recent = releases.slice(0, 25);

  const items = recent.map((release) => {
    const link = `${changelogUrl}#${release.slug}`;
    const summary = release.sections
      .map((section) => `${section.heading}: ${section.items.map(stripInlineMarkdown).join(' ')}`)
      .join('\n\n');
    const pubDate = release.date ? new Date(`${release.date}T00:00:00Z`).toUTCString() : '';
    return [
      '    <item>',
      `      <title>Canonfig v${escapeXml(release.version)}</title>`,
      `      <link>${escapeXml(link)}</link>`,
      `      <guid isPermaLink="true">${escapeXml(link)}</guid>`,
      pubDate ? `      <pubDate>${escapeXml(pubDate)}</pubDate>` : '',
      `      <description>${escapeXml(summary)}</description>`,
      '    </item>',
    ]
      .filter(Boolean)
      .join('\n');
  });

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">',
    '  <channel>',
    '    <title>Canonfig Changelog</title>',
    `    <link>${escapeXml(changelogUrl)}</link>`,
    `    <atom:link href="${escapeXml(feedUrl)}" rel="self" type="application/rss+xml" />`,
    '    <description>Release notes for Canonfig, the one-way AI agent configuration synchronizer.</description>',
    '    <language>en</language>',
    ...items,
    '  </channel>',
    '</rss>',
    '',
  ].join('\n');
}
