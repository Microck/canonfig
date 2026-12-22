import { Schema } from "effect";
import YAML from "yaml";

import { ConfigValue } from "../domain/resource.ts";

/** Frontmatter values are config values: YAML null fails decoding instead of passing through. */
export type FrontmatterData = Readonly<Record<string, ConfigValue>>;

export interface MarkdownDocument {
  readonly data: FrontmatterData;
  readonly content: string;
}

const decodeFrontmatter = Schema.decodeUnknownSync(Schema.Record(Schema.String, ConfigValue));

/** Trim leading and trailing blank lines while preserving indentation on the first non-blank line. */
export function trimMarkdownBody(content: string): string {
  const normalized = content.replaceAll("\r\n", "\n");
  if (normalized.trim() === "") return "";
  return normalized.replace(/^(?:[ \t]*\n)+/u, "").replace(/(?:\n[ \t]*)+$/u, "");
}

const FRONTMATTER_LINE = /^---[ \t]*$/u;
const FRONTMATTER_OPEN = /^---[ \t]*\n/u;
const FRONTMATTER_PREFIX = /^---[ \t]*(?:\n|$)/u;

/**
 * Find the closing frontmatter delimiter scanning strictly on LF line breaks so
 * CR, LS (U+2028), and PS (U+2029) inside YAML scalars never split frontmatter.
 */
function findClosingDelimiter(body: string): { readonly rawData: string; readonly rest: string } | undefined {
  let offset = 0;
  while (offset <= body.length) {
    const newline = body.indexOf("\n", offset);
    const end = newline === -1 ? body.length : newline;
    const line = body.slice(offset, end);
    if (FRONTMATTER_LINE.test(line)) {
      return {
        rawData: body.slice(0, offset),
        rest: newline === -1 ? "" : body.slice(newline + 1),
      };
    }
    if (newline === -1) break;
    offset = newline + 1;
  }
  return undefined;
}

/** Avoid appending LF right after a lone CR, which would turn it into CRLF and strip it on re-parse. */
export function terminateMarkdownBody(body: string): string {
  return body.endsWith("\r") ? body : `${body}\n`;
}

export function parseMarkdownDocument(source: string): MarkdownDocument {
  const withoutBom = source.startsWith("\uFEFF") ? source.slice(1) : source;
  const normalized = withoutBom.replaceAll("\r\n", "\n");
  const open = FRONTMATTER_OPEN.exec(normalized);
  if (!open) return { data: {}, content: trimMarkdownBody(normalized) };
  const closed = findClosingDelimiter(normalized.slice(open[0].length));
  if (!closed) throw new Error("Unterminated YAML frontmatter block.");
  const content = trimMarkdownBody(closed.rest);
  if (closed.rawData.trim() === "") return { data: {}, content };
  try {
    return { data: decodeFrontmatter(YAML.parse(closed.rawData)), content };
  } catch (error) {
    throw new Error("YAML frontmatter must be an object of strings, numbers, booleans, lists and objects.", { cause: error });
  }
}

export function markdownWithFrontmatter(data: FrontmatterData, content: string): string {
  const body = terminateMarkdownBody(trimMarkdownBody(content));
  if (Object.keys(data).length === 0) return `---\n---\n${body}`;
  // Strip only YAML.stringify's single trailing newline so block scalars keep trailing newlines.
  const serialized = YAML.stringify(data, { lineWidth: 0 });
  const frontmatter = serialized.endsWith("\n") ? serialized.slice(0, -1) : serialized;
  return `---\n${frontmatter}\n---\n${body}`;
}

/** Format body-only markdown, adding empty frontmatter when the body starts with `---` so it round-trips cleanly. */
export function markdownWithoutFrontmatter(content: string): string {
  const trimmed = trimMarkdownBody(content);
  if (FRONTMATTER_PREFIX.test(trimmed)) return markdownWithFrontmatter({}, trimmed);
  return terminateMarkdownBody(trimmed);
}
