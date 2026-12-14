import { Ajv, type ValidateFunction } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import { spawnSync } from "node:child_process";
import { mkdir, unlink, writeFile, rmdir } from "node:fs/promises";
import { posix } from "node:path";
import type { ConfigDocument } from "../../src/synchronization/config-codec.ts";
import type { Evidence } from "./surfaces.ts";

const schemas = new Map([
  [".codex/config.toml", "https://developers.openai.com/codex/config-schema.json"],
  [".codex/hooks.json", "https://www.schemastore.org/codex-hooks.json"],
  [".claude/settings.json", "https://www.schemastore.org/claude-code-settings.json"],
  [".config/opencode/opencode.json", "https://opencode.ai/config.json"],
  [".qwen/settings.json", "https://www.schemastore.org/qwen-code-settings.json"],
]);

async function readSchema(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error("HTTP " + response.status);
  return response.json();
}

async function load(url: string) {
  const schema = await readSchema(url);
  const Validator = url === "https://opencode.ai/config.json" ? Ajv2020 : Ajv;
  const validator = new Validator({ strict: false, validateFormats: false });
  if (Validator === Ajv2020) validator.addSchema(await readSchema("https://models.dev/model-schema.json"));
  return { validate: validator.compile(schema), keys: new Set(Object.keys(schema.properties)) };
}

const validators = new Map<string, ReturnType<typeof load>>();

export function schemaEvidence(validate: ValidateFunction, keys: ReadonlySet<string>, document: ConfigDocument, source: "vendor" | "community") {
  // Community schemas can lag the CLI, for example Qwen's hooks.
  if (!Object.keys(document).every(key => keys.has(key))) return source === "community" ? "unverifiable" : "failed";
  return validate(document) ? "verified" : "failed";
}

export async function checkSchema(row: Evidence, relative: string, document: ConfigDocument) {
  const url = schemas.get(relative);
  if (!url) return;
  const pending = validators.get(url) ?? load(url);
  validators.set(url, pending);
  try {
    const { validate, keys } = await pending;
    row.upstream = schemaEvidence(validate, keys, document, url.startsWith("https://www.schemastore.org/") ? "community" : "vendor");
    row.detail += " · [schema](" + url + ")";
    if (!Object.keys(document).every(key => keys.has(key))) row.detail += " omits projected keys";
    if (row.upstream === "failed" && validate.errors?.length) row.detail += " " + validate.errors[0]!.instancePath + " " + validate.errors[0]!.message;
  } catch (error) {
    console.error(url, error);
    row.detail += " · schema unavailable";
  }
}

export async function checkSkill(row: Evidence, home: string, path: string, content: string | Uint8Array) {
  const name = posix.basename(posix.dirname(path));
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error("Invalid skill directory");
  const directory = posix.join(home, name);
  const file = posix.join(directory, "SKILL.md");
  await mkdir(directory);
  await writeFile(file, content);
  try {
    const run = spawnSync("skills-ref", ["validate", directory], { encoding: "utf8", timeout: 10_000 });
    row.upstream = run.error || run.status === null ? "unverifiable" : run.status === 0 ? "verified" : "failed";
    row.detail += row.upstream === "unverifiable" ? " · skills-ref unavailable" : " · skills-ref metadata";
    if (row.upstream === "failed") console.error(run.stdout, run.stderr);
  } finally {
    await unlink(file);
    await rmdir(directory);
  }
}
