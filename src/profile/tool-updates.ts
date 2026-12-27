import { join } from "node:path";

import { Effect, Schema } from "effect";

import {
  effectiveVersionPolicy,
  recipeSourceDetails,
  recipeValidationIssue,
  toolVerificationWarning,
  type ToolRecipeCheck,
  type ToolUpdateInput,
  type ToolUpdateReport,
} from "../domain/recipe-versions.ts";
import type { ToolRecipeRef } from "../domain/resource.ts";
import { AuthoringInvalid, conflict, editAuthoringConfig, readAuthoringItem, type AuthoringTarget } from "../projection/authoring.ts";
import { decodeFolderConfig } from "../projection/folder.ts";
import { compareInstalledVersion, pythonPackageName } from "../synchronization/installed-tool-version.ts";

/**
 * `canonfig tools check` and `canonfig tools update`: compare the exact
 * versions pinned under `tools` in `canonfig.jsonc` with the newest stable
 * version in each recipe's registry, and raise the pins that are behind.
 * Nothing is installed or published.
 */

/** Registry origins. Tests point these at a local server; nothing else overrides them. */
export interface ToolRegistries {
  readonly npm: string;
  readonly pypi: string;
  readonly crates: string;
  readonly homebrew: string;
}

const publicRegistries: ToolRegistries = {
  npm: "https://registry.npmjs.org",
  pypi: "https://pypi.org",
  crates: "https://crates.io",
  homebrew: "https://formulae.brew.sh",
};

interface Lookup {
  readonly url: string;
  readonly version: (json: string) => string | null;
}

/** No newest version is known: a person must check, or the registry did not answer. */
interface Unknown {
  readonly status: "manual" | "unanswered";
  readonly detail: string;
}
type Answer = { readonly latest: string } | Unknown;

/** Registries fall back to a pre-release when a package has no stable version, and npm's `latest` can be set to one. */
const stable = (version: string, preRelease: RegExp): string | null =>
  preRelease.test(version.split("+", 1)[0]!) ? null : version;

const NpmRelease = Schema.fromJsonString(Schema.Struct({ version: Schema.String }));
const PypiProject = Schema.fromJsonString(Schema.Struct({ info: Schema.Struct({ version: Schema.String }) }));
// Null when a crate has only pre-releases.
const Crate = Schema.fromJsonString(Schema.Struct({ crate: Schema.Struct({ max_stable_version: Schema.NullOr(Schema.String) }) }));
const Formula = Schema.fromJsonString(Schema.Struct({ versions: Schema.Struct({ stable: Schema.NullOr(Schema.String) }), revision: Schema.Int }));

/** Where to read a recipe's newest version, or why no registry can answer. */
const lookupFor = (recipe: ToolRecipeRef, registries: ToolRegistries): Lookup | Unknown => {
  switch (recipe.method) {
    case "npm":
    case "pnpm":
    case "bun":
      return {
        url: `${registries.npm}/${recipe.package.replace("/", "%2f")}/latest`,
        version: (json) => stable(Schema.decodeUnknownSync(NpmRelease)(json).version, /-/u),
      };
    case "uv":
      if (recipe.indexPolicy !== undefined) return { status: "manual", detail: "It installs from its own package index. Check that index." };
      return {
        // PyPI redirects other spellings of a name, and redirects are refused.
        url: `${registries.pypi}/pypi/${pythonPackageName(recipe.package)}/json`,
        // PEP 440 spells these a, b, c, rc, alpha, beta, pre, preview and dev; `post` releases are stable.
        version: (json) => stable(Schema.decodeUnknownSync(PypiProject)(json).info.version, /[abc]|pre|dev/iu),
      };
    case "cargo":
      return {
        url: `${registries.crates}/api/v1/crates/${recipe.package}`,
        version: (json) => Schema.decodeUnknownSync(Crate)(json).crate.max_stable_version,
      };
    case "brew":
    case "homebrew":
      if (recipe.package.includes("/")) return { status: "manual", detail: "It comes from a Homebrew tap. Check the tap." };
      return {
        url: `${registries.homebrew}/api/formula/${recipe.package}.json`,
        // The installer compares pins with `<stable>_<revision>`.
        version: (json) => {
          const { versions, revision } = Schema.decodeUnknownSync(Formula)(json);
          return versions.stable === null || revision === 0 ? versions.stable : `${versions.stable}_${revision}`;
        },
      };
    case "apt":
      return { status: "manual", detail: "The newest apt version depends on each machine's repositories." };
    case "winget":
      return { status: "manual", detail: "winget has no version lookup that works on every platform." };
    case "binary":
      return { status: "manual", detail: "A new version needs a reviewed download address and checksum." };
    case "source":
      return { status: "manual", detail: "A new version needs a reviewed revision." };
  }
};

const readLatest = async ({ url, version }: Lookup, signal: AbortSignal): Promise<Answer> => {
  const host = new URL(url).hostname;
  try {
    const response = await fetch(url, {
      redirect: "error",
      // crates.io refuses requests without a User-Agent that names the client.
      headers: { Accept: "application/json", "User-Agent": "canonfig (https://github.com/Microck/canonfig)" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    if (response.status === 404) {
      return { status: "manual", detail: `${host} has no package with this name.` };
    }
    if (!response.ok) {
      return { status: "unanswered", detail: `${host} answered with HTTP ${response.status}.` };
    }
    const latest = version(await response.text());
    return latest === null ? { status: "manual", detail: `${host} lists no stable version.` } : { latest };
  } catch (error) {
    if (Schema.isSchemaError(error)) {
      return { status: "unanswered", detail: `${host} sent an answer Canonfig cannot read.` };
    }
    return { status: "unanswered", detail: `${host} could not be reached.` };
  }
};

const isBreaking = (pinned: string, latest: string): boolean => {
  const [from, to] = [pinned.split(/\D+/u), latest.split(/\D+/u)];
  return from[0] !== to[0] || from[0] === "0" && from[1] !== to[1];
};

const compareRecipe = (
  recipe: ToolRecipeRef,
  answer: Answer,
  named: boolean,
): Pick<ToolRecipeCheck, "latest" | "status" | "breaking" | "detail"> => {
  if (!("latest" in answer)) return { latest: null, breaking: false, ...answer };
  const { latest } = answer;
  const manual = (detail: string, breaking = false) => ({ latest, status: "manual" as const, breaking, detail });
  if (recipe.version === undefined) return manual("The recipe pins no version.");
  const order = compareInstalledVersion(recipe.method, recipe.version, latest);
  if (order === undefined) return manual("The two versions cannot be compared.");
  if (order >= 0) return { latest, status: "current", breaking: false, detail: null };
  const breaking = isBreaking(recipe.version, latest);
  const { integrity } = recipeSourceDetails(recipe.source);
  // Raising only the version would leave a digest or tarball of the old release.
  if (integrity !== undefined || recipe.artifactDigest !== undefined || recipeValidationIssue({ ...recipe, version: latest }) !== undefined) {
    return manual("The recipe also pins the download, so change both together.", breaking);
  }
  return effectiveVersionPolicy(recipe) === "exact" && !named
    ? { latest, status: "held", breaking, detail: "versionPolicy is exact, so this pin changes only when you name the tool." }
    : { latest, status: "outdated", breaking, detail: null };
};

export const updateToolPins = Effect.fn("ToolUpdates.update")(function*(
  folder: string,
  { names, apply }: ToolUpdateInput,
  registries: ToolRegistries = publicRegistries,
) {
  const target: AuthoringTarget = { folder, scope: "canonical", statePath: join(folder, "state.sqlite") };
  const path = "canonfig.jsonc";
  const item = yield* readAuthoringItem(target, path);
  const file = item.files[0];
  const tools = file === undefined ? {} : (yield* Effect.try({
    try: () => decodeFolderConfig(path, new TextDecoder("utf-8", { fatal: true }).decode(file.content)),
    catch: (error) => new AuthoringInvalid({ path, message: error instanceof Error ? error.message : String(error) }),
  })).tools ?? {};
  const missing = names.filter((name) => !Object.hasOwn(tools, name));
  if (missing.length > 0) {
    return yield* new AuthoringInvalid({ path, message: `no tool is named ${missing.join(", ")}` });
  }

  const selected = Object.entries(tools)
    .filter(([tool]) => names.length === 0 || names.includes(tool))
    .flatMap(([tool, { recipes, verify }]) => recipes.map((recipe, index) => ({ tool, index, recipe, verify, lookup: lookupFor(recipe, registries) })));
  // One tool usually has the same package on several platforms: ask once.
  const lookups = new Map(selected.flatMap(({ lookup }) => "url" in lookup ? [[lookup.url, lookup] as const] : []));
  const deadline = AbortSignal.timeout(60_000);
  const answers = new Map(yield* Effect.forEach(
    lookups.values(),
    (lookup) => Effect.promise((signal) => readLatest(lookup, AbortSignal.any([signal, deadline]))).pipe(
      Effect.map((answer) => [lookup.url, answer] as const),
    ),
    { concurrency: 8 },
  ));

  const recipes = selected.map(({ tool, index, recipe, verify, lookup }): ToolRecipeCheck => {
    const check = compareRecipe(recipe, "url" in lookup ? answers.get(lookup.url)! : lookup, names.includes(tool));
    return {
      tool,
      index,
      platform: recipe.platform,
      method: recipe.method,
      package: recipe.package,
      pinned: recipe.version ?? null,
      ...check,
      verificationWarning: toolVerificationWarning(check.status, recipe.version, verify?.method === "command" ? verify.expectContains : undefined),
    };
  });
  const edits = recipes.filter(({ status }) => status === "outdated")
    .map(({ tool, index, latest }) => ({ path: ["tools", tool, "recipes", index, "version"], value: latest }));
  // The digest refuses the edit if canonfig.jsonc changed while the registries answered.
  if (apply && edits.length > 0) yield* editAuthoringConfig(target, item.digest, edits);
  // With nothing to raise, a changed file would still make this report describe pins that are gone.
  else if (apply && (yield* readAuthoringItem(target, path)).digest !== item.digest) return yield* conflict(path);
  return { digest: item.digest, applied: apply && edits.length > 0, recipes } satisfies ToolUpdateReport;
});
