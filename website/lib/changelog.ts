import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export type ChangelogBlock =
  | { readonly type: 'paragraph'; readonly text: string }
  | { readonly type: 'list'; readonly items: ReadonlyArray<string> }
  | { readonly type: 'code'; readonly lang: string; readonly code: string };

export interface ChangelogSection {
  readonly heading: string | null;
  readonly blocks: ReadonlyArray<ChangelogBlock>;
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

interface MutableSection {
  heading: string | null;
  blocks: Array<ChangelogBlock>;
}

function parseSections(lines: ReadonlyArray<string>): ReadonlyArray<ChangelogSection> {
  const sections: Array<MutableSection> = [];
  let current: MutableSection | null = null;
  let paragraphLines: Array<string> = [];
  let listItems: Array<string> = [];
  let fence: { marker: string; lang: string; lines: Array<string> } | null = null;

  const ensureSection = (): MutableSection => {
    if (current === null) {
      current = { heading: null, blocks: [] };
      sections.push(current);
    }
    return current;
  };

  const flushParagraph = (): void => {
    if (paragraphLines.length === 0) return;
    ensureSection().blocks.push({ type: 'paragraph', text: paragraphLines.join(' ') });
    paragraphLines = [];
  };

  const flushList = (): void => {
    if (listItems.length === 0) return;
    ensureSection().blocks.push({ type: 'list', items: listItems });
    listItems = [];
  };

  for (const rawLine of lines) {
    const fenceMatch = /^(`{3,}|~{3,})(.*)$/.exec(rawLine);
    if (fenceMatch?.[1]) {
      const marker = fenceMatch[1];
      if (fence === null) {
        flushParagraph();
        flushList();
        fence = { marker, lang: (fenceMatch[2] ?? '').trim(), lines: [] };
        continue;
      }
      if (marker[0] === fence.marker[0] && marker.length >= fence.marker.length) {
        ensureSection().blocks.push({
          type: 'code',
          lang: fence.lang,
          code: fence.lines.join('\n'),
        });
        fence = null;
        continue;
      }
    }

    if (fence !== null) {
      fence.lines.push(rawLine);
      continue;
    }

    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      flushParagraph();
      flushList();
      continue;
    }

    if (/^---+$/.test(trimmed)) {
      flushParagraph();
      flushList();
      continue;
    }

    if (rawLine.startsWith('### ')) {
      flushParagraph();
      flushList();
      current = { heading: rawLine.slice(4).trim(), blocks: [] };
      sections.push(current);
      continue;
    }

    if (/^[-*] /.test(rawLine)) {
      flushParagraph();
      listItems.push(rawLine.slice(2).trim());
      continue;
    }

    // Continuation lines of a wrapped Markdown bullet stay attached to that bullet.
    if (listItems.length > 0 && /^\s+\S/.test(rawLine)) {
      const lastIndex = listItems.length - 1;
      const previous = listItems[lastIndex] ?? '';
      listItems[lastIndex] = `${previous} ${trimmed}`;
      continue;
    }

    flushList();
    paragraphLines.push(trimmed);
  }

  flushParagraph();
  flushList();
  if (fence !== null && fence.lines.length > 0) {
    ensureSection().blocks.push({
      type: 'code',
      lang: fence.lang,
      code: fence.lines.join('\n'),
    });
  }

  return sections.filter((section) => section.blocks.length > 0);
}

/**
 * Parses shipped releases from root CHANGELOG.md at build time.
 * Skips the Unreleased section and preserves prose, bullet lists, and code blocks.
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

function formatBlockForRss(block: ChangelogBlock): string {
  switch (block.type) {
    case 'paragraph':
      return stripInlineMarkdown(block.text);
    case 'list':
      return block.items.map((item) => `- ${stripInlineMarkdown(item)}`).join('\n');
    case 'code':
      return block.code;
  }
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
      .map((section) => {
        const body = section.blocks.map(formatBlockForRss).join('\n\n');
        return section.heading ? `${section.heading}:\n${body}` : body;
      })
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
