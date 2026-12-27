import { Effect, Schema } from "effect";
import { join, win32 } from "node:path";

import { normalizeInstallerMethod } from "../domain/installer-method.ts";
import { parseNpmPackageSpecification } from "../domain/npm-package-spec.ts";
import {
  canonicalRecipeIndexUrl,
  defaultPythonIndex,
  isMissingAutomaticRecipeVersion,
  recipeSourceDetails,
  recipeValidationIssue,
} from "../domain/recipe-versions.ts";
import {
  AutomaticRecipeMethod,
  type BuildPolicy,
  type RecipeIndexPolicy,
  type RecipeSource,
} from "../domain/resource.ts";
import type { PlannedAction } from "../domain/synchronization.ts";
import { redactText } from "../cli/redaction.ts";
import { HumanActionRequiredError, type MachineStateError } from "../machine/machine-state.errors.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import type { InstallDestinationHint, MachinePath } from "../machine/machine-state.types.ts";
import { installedToolVersion, installedVersionMatches } from "./installed-tool-version.ts";
import type { ResourceExecutionContext } from "./resource-helpers.ts";
import { ActionExecutionError, InvalidExecutionPlanError } from "./synchronization.errors.ts";

const decoder = new TextDecoder();

/** One resolved package-manager binary plus any fixed prefix arguments (e.g. Windows node + npm-cli.js). */
export interface InstallerInvocation {
  readonly executable: MachinePath;
  readonly arguments: ReadonlyArray<string>;
}

const isWindowsShim = (path: string): boolean => /\.(?:cmd|bat)$/iu.test(path);

const windowsShimEntrypointsFor = (
  method: string,
): ReadonlyArray<ReadonlyArray<string>> | undefined => {
  if (method === "npm") return [["node_modules", "npm", "bin", "npm-cli.js"]];
  if (method === "pnpm") {
    return [
      ["node_modules", "pnpm", "bin", "pnpm.cjs"],
      ["node_modules", "corepack", "dist", "pnpm.js"],
    ];
  }
  return undefined;
};

/**
 * Resolves an installer method directly from PATH. On Windows, npm.cmd and
 * pnpm.cmd are resolved to [node.exe, entrypoint] when both files exist beside
 * the shim so Canonfig never spawns cmd.exe.
 */
export const resolveInstallerInvocation = (
  method: string,
): Effect.Effect<InstallerInvocation, MachineStateError, MachineState> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const normalized = yield* Effect.try({
      try: () => normalizeInstallerMethod(method),
      catch: () =>
        new HumanActionRequiredError({
          action: "install tool",
          recovery: `Unsupported installer method: ${method}`,
        }),
    });
    const name = normalized === "apt" ? "apt-get" : normalized;
    const found = yield* machine.findExecutable({ name });
    if (found.path.platform === "windows" && isWindowsShim(found.path.absolute)) {
      const candidates = windowsShimEntrypointsFor(normalized);
      if (candidates !== undefined) {
        const directory = win32.dirname(found.path.absolute);
        const isRegular = (absolute: string) =>
          machine.normalizePath({ path: absolute }).pipe(
            Effect.flatMap(machine.inspectPath),
            Effect.map((object) => object.kind === "regular"),
            Effect.orElseSucceed(() => false),
          );
        let entrypoint: string | undefined;
        for (const parts of candidates) {
          const candidate = win32.join(directory, ...parts);
          if (yield* isRegular(candidate)) {
            entrypoint = candidate;
            break;
          }
        }
        if (entrypoint !== undefined) {
          const beside = win32.join(directory, "node.exe");
          const nodeExecutable = (yield* isRegular(beside))
            ? beside
            : yield* machine.findExecutable({ name: "node" }).pipe(
              Effect.map((node) => (/\.exe$/iu.test(node.path.absolute) ? node.path.absolute : undefined)),
              Effect.orElseSucceed(() => undefined),
            );
          if (nodeExecutable !== undefined) {
            return {
              executable: yield* machine.normalizePath({ path: nodeExecutable }),
              arguments: [entrypoint],
            };
          }
        }
      }
      return yield* new HumanActionRequiredError({
        action: `resolve Windows ${normalized} installer`,
        recovery: `PATH resolved ${normalized} to command shim ${found.path.absolute} without a matching node.exe entrypoint; install Node.js with npm or add a native executable to PATH.`,
      });
    }
    return { executable: found.path, arguments: [] };
  });

/** Hints telling executable discovery which package-manager bin folders to inspect. */
export const toolInstallMethods = (
  recipes: ReadonlyArray<{ readonly platform: string; readonly method: string }>,
): Effect.Effect<ReadonlyArray<InstallDestinationHint>, never, MachineState> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const platform = yield* machine.userDirectories().pipe(
      Effect.map((directories) => directories.home.platform),
      Effect.catch(() => Effect.succeed(undefined)),
    );
    const methods = [
      ...new Set(recipes.filter((recipe) => recipe.platform === platform).map((recipe) => recipe.method)),
    ];
    return yield* Effect.forEach(methods, (method) =>
      ["npm", "pnpm", "brew", "homebrew"].includes(method)
        ? resolveInstallerInvocation(method).pipe(
          Effect.map((installer): InstallDestinationHint => ({ method, installer: installer.executable })),
          Effect.catch(() => Effect.succeed<InstallDestinationHint>({ method })),
        )
        : Effect.succeed<InstallDestinationHint>({ method }));
  });

const isUnboundedNonNpmPackage = (value: string): boolean =>
  /^(?:git\+|git:\/\/|github:|gitlab:|bitbucket:|git@|file:|link:|workspace:|https?:\/\/)/iu.test(value)
  || /(?:^|@)(?:npm:|git\+|git:\/\/|github:|gitlab:|bitbucket:|git@|file:|link:|workspace:|https?:\/\/)/iu.test(value);

const installerDiagnosticLines = 20;
const installerDiagnosticCharacters = 1_536;

const installerDiagnostic = (
  standardError: Uint8Array,
  standardOutput: Uint8Array,
): string => {
  const text = decoder.decode(standardError).trim() || decoder.decode(standardOutput).trim();
  if (text.length === 0) return "";
  const tail = text.split(/\r?\n/u)
    .filter((line) => line.trim().length > 0)
    .slice(-installerDiagnosticLines)
    .join("\n");
  const bounded = tail.length > installerDiagnosticCharacters
    ? `…${tail.slice(-installerDiagnosticCharacters)}`
    : tail;
  return redactText(bounded);
};

const BrewFormulaInfo = Schema.fromJsonString(Schema.Struct({
  formulae: Schema.Array(Schema.Struct({
    versions: Schema.Struct({ stable: Schema.String }),
    revision: Schema.Number,
  })),
}));

const versionedInstallMethods: ReadonlySet<AutomaticRecipeMethod> = new Set([
  "npm",
  "pnpm",
  "bun",
  "brew",
  "homebrew",
  "winget",
  "uv",
  "cargo",
  "apt",
]);

interface ValidatedInstallRequest {
  readonly method: AutomaticRecipeMethod;
  readonly packageName: string;
  readonly version: string | undefined;
  readonly buildPolicy: BuildPolicy;
  readonly replaces: string | undefined;
  readonly pythonIndex: string | undefined;
  readonly npmFamily: boolean;
  readonly effectiveVersion: string | undefined;
}

const isDisallowedPackageName = (method: AutomaticRecipeMethod, packageName: string): boolean => {
  if (method === "npm" || method === "pnpm" || method === "bun") {
    return parseNpmPackageSpecification(packageName)?.kind !== "registry";
  }
  return isUnboundedNonNpmPackage(packageName);
};

const validateInstallRequest = (
  method: string,
  packageName: string,
  version: string | undefined,
  buildPolicy: BuildPolicy,
  source: RecipeSource | undefined,
  indexPolicy: RecipeIndexPolicy | undefined,
  replaces: string | undefined,
): Effect.Effect<ValidatedInstallRequest, InvalidExecutionPlanError> =>
  Effect.gen(function*() {
    if (method === "source") {
      return yield* new InvalidExecutionPlanError({
        message: `source recipe ${packageName} requires Human Action Required; no bounded source installer is available`,
      });
    }
    if (!Schema.is(AutomaticRecipeMethod)(method)) {
      return yield* new InvalidExecutionPlanError({
        message: `unsupported automatic installer method ${method}`,
      });
    }
    if (buildPolicy.mode !== "scripts-disabled" && buildPolicy.mode !== "required") {
      return yield* new InvalidExecutionPlanError({
        message: `recipe ${method}/${packageName} requires a bounded build policy`,
      });
    }
    if (method === "cargo" && buildPolicy.mode === "scripts-disabled") {
      return yield* new InvalidExecutionPlanError({
        message: `cargo recipe ${packageName} requires Human Action Required because Cargo has no disable-scripts mode`,
      });
    }
    if (version !== undefined && !versionedInstallMethods.has(method)) {
      return yield* new InvalidExecutionPlanError({
        message: `installer ${method} cannot honor requested version ${version}`,
      });
    }
    if (isDisallowedPackageName(method, packageName)) {
      return yield* new InvalidExecutionPlanError({
        message: `ambiguous or source dependency ${packageName} requires a separately bounded execution plan`,
      });
    }
    const recipeError = recipeValidationIssue({
      method,
      package: packageName,
      version,
      source,
      indexPolicy,
    })?.reason;
    if (
      recipeError !== undefined
      || isMissingAutomaticRecipeVersion({ method, package: packageName, version, source })
    ) {
      return yield* new InvalidExecutionPlanError({
        message: recipeError ?? `automatic installer ${method} requires an exact version`,
      });
    }
    const pythonIndex = method === "uv"
      ? canonicalRecipeIndexUrl(indexPolicy?.url ?? defaultPythonIndex)
      : undefined;
    if (method === "uv" && pythonIndex === undefined) {
      return yield* new InvalidExecutionPlanError({
        message: `uv recipe ${packageName} has an invalid reviewed Python index policy`,
      });
    }
    const npmFamily = method === "npm" || method === "pnpm" || method === "bun";
    const sourceDetailsValue = recipeSourceDetails(source);
    if (npmFamily && (sourceDetailsValue.source !== undefined || sourceDetailsValue.integrity !== undefined)) {
      return yield* new InvalidExecutionPlanError({
        message: `${method} recipe ${packageName} specifies a custom tarball source or integrity digest; native ${method} installation installs pinned package@version directly — use a binary recipe for integrity-pinned artifacts`,
      });
    }
    return {
      method,
      packageName,
      version,
      buildPolicy,
      replaces,
      pythonIndex,
      npmFamily,
      effectiveVersion: version,
    };
  });

const nullDevice = (): string => (process.platform === "win32" ? "NUL" : "/dev/null");

const buildPackageEnvironment = (
  request: ValidatedInstallRequest,
  npmConfigDirectory?: string,
): ReadonlyArray<{ readonly name: string; readonly value: string }> | undefined => {
  const { method, pythonIndex } = request;
  if (method === "uv") {
    return [
      { name: "UV_CONFIG_FILE", value: nullDevice() },
      { name: "PIP_CONFIG_FILE", value: nullDevice() },
      { name: "UV_DEFAULT_INDEX", value: pythonIndex! },
      { name: "UV_PYTHON_DOWNLOADS", value: "never" },
      { name: "UV_INDEX_URL", value: pythonIndex! },
      { name: "PIP_INDEX_URL", value: pythonIndex! },
    ];
  }
  if (method === "npm" || method === "pnpm" || method === "bun") {
    // Distinct paths per config level: npm v11 rejects pointing user and global
    // config at the same null-device path. Missing files read as empty.
    const userConfig = npmConfigDirectory === undefined
      ? join("canonfig", "npm-config", "user.npmrc")
      : join(npmConfigDirectory, "user.npmrc");
    const globalConfig = npmConfigDirectory === undefined
      ? join("canonfig", "npm-config", "global.npmrc")
      : join(npmConfigDirectory, "global.npmrc");
    return [
      { name: "NPM_CONFIG_USERCONFIG", value: userConfig },
      { name: "NPM_CONFIG_GLOBALCONFIG", value: globalConfig },
      { name: "NPM_CONFIG_LOCATION", value: "global" },
      { name: "NPM_CONFIG_REGISTRY", value: "https://registry.npmjs.org/" },
      ...(method === "pnpm"
        ? [{ name: "PNPM_CONFIG_REGISTRY", value: "https://registry.npmjs.org/" }]
        : []),
      ...(method === "bun"
        ? [
          { name: "BUN_CONFIG_FILE", value: nullDevice() },
          { name: "BUN_CONFIG_REGISTRY", value: "https://registry.npmjs.org/" },
        ]
        : []),
    ];
  }
  if (method === "brew" || method === "homebrew") {
    return [{ name: "HOMEBREW_NO_AUTO_UPDATE", value: "1" }];
  }
  return undefined;
};

const buildInstallerArguments = (
  request: ValidatedInstallRequest,
  packageSpecifier: string,
): ReadonlyArray<string> => {
  const { method, packageName, version, buildPolicy, replaces, pythonIndex } = request;
  switch (method) {
    case "npm":
      return [
        "install",
        "--global",
        packageSpecifier,
        ...(buildPolicy.mode === "scripts-disabled" ? ["--ignore-scripts"] : []),
      ];
    case "pnpm":
    case "bun":
      return [
        "add",
        "--global",
        packageSpecifier,
        ...(buildPolicy.mode === "scripts-disabled" ? ["--ignore-scripts"] : []),
      ];
    case "brew":
    case "homebrew":
      return ["install", "--formula", "--", packageName];
    case "winget":
      return version === undefined
        ? ["install", "--id", packageName, "--silent"]
        : [
          "install", "--id", packageName, "--version", version, "--exact", "--silent",
          ...(replaces === undefined ? [] : ["--force"]),
        ];
    case "uv":
      return [
        "tool",
        "install",
        version === undefined ? packageName : `${packageName}==${version}`,
        "--reinstall",
        ...(buildPolicy.mode === "scripts-disabled" ? ["--no-build"] : []),
        "--no-python-downloads",
        "--no-config",
        `--default-index=${pythonIndex!}`,
      ];
    case "apt":
      return [
        "install", "-y",
        ...(replaces === undefined ? [] : ["--allow-downgrades"]),
        version === undefined ? packageName : `${packageName}=${version}`,
      ];
    case "cargo":
      return version !== undefined
        ? ["install", packageName, "--version", version, "--locked"]
        : ["install", packageName];
    default:
      return ["install", packageName];
  }
};

type InstallerRunner = (
  arguments_: ReadonlyArray<string>,
) => Effect.Effect<{ readonly standardOutput: Uint8Array; readonly standardError: Uint8Array }, MachineStateError | ActionExecutionError>;

const createInstallerRunner = (
  context: ResourceExecutionContext,
  request: ValidatedInstallRequest,
  installer: InstallerInvocation,
  packageEnvironment: ReadonlyArray<{ readonly name: string; readonly value: string }> | undefined,
  machine: Effect.Success<typeof MachineState>,
): InstallerRunner =>
(arguments_) =>
  machine.runProcess({
    executable: installer.executable,
    arguments: [...installer.arguments, ...arguments_],
    timeoutMilliseconds: context.limits.processTimeoutMilliseconds,
    maximumOutputBytes: context.limits.maximumProcessOutputBytes,
    environment: packageEnvironment,
    environmentUnset: request.method === "uv"
      ? [
        "HTTP_PROXY", "HTTPS_PROXY", "FTP_PROXY", "ALL_PROXY", "NO_PROXY",
        "NETRC", "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE", "SSL_CERT_FILE",
        "SSL_CERT_DIR", "PYTHONHTTPSVERIFY", "PYTHON_KEYRING_BACKEND", "KEYRING_BACKEND",
        "VIRTUAL_ENV", "CONDA_PREFIX",
      ]
      : undefined,
    environmentUnsetPrefixes: request.method === "uv"
      ? ["UV_", "PIP_"]
      : request.npmFamily
      ? ["NPM_CONFIG_", "PNPM_CONFIG_", "BUN_CONFIG_"]
      : undefined,
  }).pipe(Effect.flatMap((result) => {
    if (result.exitCode === 0) return Effect.succeed(result);
    const diagnostic = installerDiagnostic(result.standardError, result.standardOutput);
    return Effect.fail(new ActionExecutionError({
      action: context.action.id,
      message: diagnostic.length === 0
        ? `installer ${request.method} exited with ${String(result.exitCode)} and printed no diagnostic`
        : `installer ${request.method} exited with ${String(result.exitCode)}; its last output lines:\n${diagnostic}`,
    }));
  }));

const verifyBrewFormulaPin = (
  context: ResourceExecutionContext,
  request: ValidatedInstallRequest,
  runInstaller: InstallerRunner,
): Effect.Effect<void, MachineStateError | ActionExecutionError> =>
  Effect.gen(function*() {
    const info = yield* runInstaller(["info", "--json=v2", "--formula", "--", request.packageName]);
    const metadata = yield* Schema.decodeUnknownEffect(BrewFormulaInfo)(decoder.decode(info.standardOutput)).pipe(
      Effect.mapError(() => new ActionExecutionError({
        action: context.action.id,
        message: `Homebrew returned invalid formula metadata for ${request.packageName}; no tool was installed`,
      })),
    );
    const formula = metadata.formulae[0];
    if (
      metadata.formulae.length !== 1 || formula === undefined
      || formula.versions.stable.length === 0
      || !Number.isSafeInteger(formula.revision) || formula.revision < 0
    ) {
      return yield* new ActionExecutionError({
        action: context.action.id,
        message: `Homebrew did not report one stable formula version for ${request.packageName}; no tool was installed`,
      });
    }
    const available = formula.revision === 0
      ? formula.versions.stable
      : `${formula.versions.stable}_${formula.revision}`;
    if (request.version === undefined || !installedVersionMatches(request.method, available, request.version)) {
      return yield* new ActionExecutionError({
        action: context.action.id,
        message: `Homebrew formula ${request.packageName} provides ${available}, not the pinned ${request.version}; no tool was installed. Human Action Required: select a formula providing the exact pin or review the recipe version.`,
      });
    }
  });

export const installInvocation = (
  context: ResourceExecutionContext,
  method: string,
  packageName: string,
  version?: string | undefined,
  buildPolicy: BuildPolicy = { mode: "scripts-disabled" },
  source?: RecipeSource | undefined,
  indexPolicy?: RecipeIndexPolicy | undefined,
  replaces?: string | undefined,
): Effect.Effect<
  void,
  MachineStateError | ActionExecutionError | InvalidExecutionPlanError,
  MachineState
> =>
  Effect.gen(function*() {
    const request = yield* validateInstallRequest(
      method,
      packageName,
      version,
      buildPolicy,
      source,
      indexPolicy,
      replaces,
    );
    const installer = yield* resolveInstallerInvocation(request.method).pipe(
      Effect.catchTag("ExecutableNotFoundError", (error) => Effect.fail(new ActionExecutionError({
        action: context.action.id,
        message: `The ${request.method} recipe for ${context.resource.target} needs ${error.executable}, which was not found (searched: ${error.searched.join(", ")}). Make the tool available on PATH or choose a recipe supported on this machine.`,
      }))),
    );
    const packageSpecifier = request.effectiveVersion === undefined
      ? request.packageName
      : `${request.packageName}@${request.effectiveVersion}`;
    const machine = yield* MachineState;
    const npmConfigDirectory = request.npmFamily
      ? join((yield* machine.userDirectories()).cache.absolute, "canonfig", "npm-config")
      : undefined;
    const packageEnvironment = buildPackageEnvironment(request, npmConfigDirectory);
    const arguments_ = buildInstallerArguments(request, packageSpecifier);
    const runInstaller = createInstallerRunner(context, request, installer, packageEnvironment, machine);
    if (request.method === "brew" || request.method === "homebrew") {
      yield* verifyBrewFormulaPin(context, request, runInstaller);
    }
    yield* runInstaller(arguments_);
  });

/**
 * After a pinned install, the installer must report the pinned version. A
 * version the installer cannot report is left to the declared verification.
 */
export const confirmInstalledVersion = (
  context: ResourceExecutionContext,
  detail: Extract<PlannedAction["detail"], { readonly kind: "install-tool" }>,
) => Effect.gen(function*() {
  if (detail.version === undefined) return;
  const installed = yield* installedToolVersion({
    method: detail.method,
    package: detail.package,
    timeoutMilliseconds: context.limits.processTimeoutMilliseconds,
    maximumOutputBytes: context.limits.maximumProcessOutputBytes,
  });
  if (installed === undefined && (detail.method === "brew" || detail.method === "homebrew")) {
    return yield* new ActionExecutionError({
      action: context.action.id,
      message: `Homebrew did not report an installed version for ${detail.package} after installation; the pinned ${detail.version} was not verified`,
    });
  }
  if (installed === undefined || installedVersionMatches(detail.method, installed, detail.version)) return;
  return yield* new ActionExecutionError({
    action: context.action.id,
    message:
      `installer ${detail.method} exited successfully but reports ${detail.package} ${installed} installed, not the pinned ${detail.version}`,
  });
});
