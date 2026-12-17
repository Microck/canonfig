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

export function parseMarkdownDocument(source: string): MarkdownDocument {
  const normalized = source.replaceAll("\r\n", "\n");
  if (!normalized.startsWith("---\n")) return { data: {}, content: trimMarkdownBody(normalized) };
  const body = normalized.slice(4);
  const match = /^---[ \t]*(?:\n|$)/mu.exec(body);
  if (!match) throw new Error("Unterminated YAML frontmatter block.");
  const rawData = body.slice(0, match.index);
  const content = trimMarkdownBody(body.slice(match.index + match[0].length));
  if (rawData.trim() === "") return { data: {}, content };
  try {
    return { data: decodeFrontmatter(YAML.parse(rawData)), content };
  } catch (error) {
    throw new Error("YAML frontmatter must be an object of strings, numbers, booleans, lists and objects.", { cause: error });
  }
}

export function markdownWithFrontmatter(data: FrontmatterData, content: string): string {
  const frontmatter = YAML.stringify(data, { lineWidth: 0 }).trimEnd();
  return `---\n${frontmatter}\n---\n${trimMarkdownBody(content)}\n`;
}
