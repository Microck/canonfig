import { Effect, Schema } from "effect";
import { isAbsolute, join } from "node:path";

import {
  AutomaticRecipeMethod,
  type BuildPolicy,
  type RecipeIndexPolicy,
  type RecipeSource,
} from "../domain/resource.ts";
import type { PlannedAction } from "../domain/synchronization.ts";
import { parseNpmPackageSpecification } from "../domain/npm-package-spec.ts";
import {
  canonicalRecipeIndexUrl,
  defaultPythonIndex,
  isMissingAutomaticRecipeVersion,
  npmVersionFromTarballSource,
  recipeSourceDetails,
  recipeValidationIssue,
} from "../domain/recipe-versions.ts";
import { redactText } from "../cli/redaction.ts";
import type { MachineStateError } from "../machine/machine-state.errors.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import { temporaryEntryName } from "../machine/temporary-entries.ts";
import { sha256Hex } from "../profile/profile-codec.ts";
import { installedToolVersion, installedVersionMatches } from "./installed-tool-version.ts";
import { resolveInstallerInvocation } from "./installer-bindings.ts";
import {
  defaultNpmArtifactTransport,
  validateNpmArtifactProvenance,
  verifyNpmArtifactBytes,
} from "./npm-artifact.ts";
import type { ResourceExecutionContext } from "./resource-rollback.ts";
import { ActionExecutionError, InvalidExecutionPlanError } from "./synchronization.errors.ts";

const decoder = new TextDecoder();

const isUnboundedNonNpmPackage = (value: string): boolean =>
  /^(?:git\+|git:\/\/|github:|gitlab:|bitbucket:|git@|file:|link:|workspace:|https?:\/\/)/iu
    .test(value)
  || /(?:^|@)(?:npm:|git\+|git:\/\/|github:|gitlab:|bitbucket:|git@|file:|link:|workspace:|https?:\/\/)/iu
    .test(value);

const installerDiagnosticLines = 20;
const installerDiagnosticCharacters = 1_536;

/**
 * The installer's own explanation (npm EBADPLATFORM, uv's resolver or
 * no-wheel text), bounded to its last lines and redacted, so a failed install
 * says why rather than only which exit code it had.
 */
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
  readonly sourceUrl: string | undefined;
  readonly sourceIntegrity: string | undefined;
}

const isDisallowedPackageName = (method: AutomaticRecipeMethod, packageName: string): boolean =>
  packageName === "--"
  || /^\s*-{1,2}\S*/u.test(packageName)
  || /\s/u.test(packageName)
  || (
    method === "npm"
      ? parseNpmPackageSpecification(packageName).kind !== "registry"
      : isUnboundedNonNpmPackage(packageName)
  );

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
        message: `unknown installer method ${method}`,
      });
    }
    if (buildPolicy.mode === "required") {
      return yield* new InvalidExecutionPlanError({
        message:
          `recipe ${method}/${packageName} requires a bounded build policy; the process executor cannot confine lifecycle descendants`,
      });
    }
    if (method === "cargo" && buildPolicy.mode === "scripts-disabled") {
      return yield* new InvalidExecutionPlanError({
        message:
          `cargo recipe ${packageName} requires Human Action Required because Cargo has no disable-scripts mode`,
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
      || isMissingAutomaticRecipeVersion({
        method,
        package: packageName,
        version,
        source,
      })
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
    const effectiveVersion = version
      ?? (
        npmFamily && sourceDetailsValue.source !== undefined
          ? npmVersionFromTarballSource(packageName, sourceDetailsValue.source)
          : undefined
      );
    const sourceUrl = npmFamily
      && sourceDetailsValue.source !== undefined
      && sourceDetailsValue.source.startsWith("https://")
      ? sourceDetailsValue.source
      : undefined;
    return {
      method,
      packageName,
      version,
      buildPolicy,
      replaces,
      pythonIndex,
      npmFamily,
      effectiveVersion,
      sourceUrl,
      sourceIntegrity: sourceDetailsValue.integrity,
    };
  });

const verifyReviewedNpmArtifact = (
  context: ResourceExecutionContext,
  request: ValidatedInstallRequest,
  sourceUrl: string,
): Effect.Effect<string, MachineStateError | InvalidExecutionPlanError, MachineState> =>
  Effect.gen(function*() {
    if (request.method === "bun") {
      return yield* new InvalidExecutionPlanError({
        message:
          "bun cannot guarantee an offline local tarball installation; Human Action Required",
      });
    }
    const integrity = request.sourceIntegrity;
    if (integrity === undefined) {
      return yield* new InvalidExecutionPlanError({
        message:
          `reviewed ${request.method} package artifact ${sourceUrl} has no supported integrity; Human Action Required`,
      });
    }
    const machine = yield* MachineState;
    const directories = yield* machine.userDirectories();
    const cacheDirectory = join(
      directories.cache.absolute,
      "canonfig",
      "npm-artifacts",
    );
    const downloaded = yield* (context.npmArtifactTransport ?? defaultNpmArtifactTransport)
      .download({
        source: sourceUrl,
        packageName: request.packageName,
        version: request.effectiveVersion!,
        integrity,
        cacheDirectory,
        maximumBytes: 32 * 1024 * 1024,
        timeoutMilliseconds: context.limits.processTimeoutMilliseconds,
      }).pipe(
        Effect.mapError((error) =>
          new InvalidExecutionPlanError({
            message: `reviewed package artifact could not be verified: ${error.message}`,
          })
        ),
      );
    if (downloaded.source !== sourceUrl || downloaded.integrity !== integrity) {
      return yield* new InvalidExecutionPlanError({
        message: "verified npm artifact metadata changed before installation",
      });
    }
    const artifactPath = yield* machine.normalizePath({ path: downloaded.path });
    yield* machine.validatePathWithinRoot({
      root: directories.cache,
      path: artifactPath,
    });
    const symlinkTarget = yield* machine.readSymlink(artifactPath).pipe(
      Effect.catch(() => Effect.succeed(undefined)),
    );
    if (symlinkTarget !== undefined) {
      return yield* new InvalidExecutionPlanError({
        message: "verified npm artifact cache entry is a symlink",
      });
    }
    if (
      !Number.isSafeInteger(downloaded.bytes)
      || downloaded.bytes <= 0
      || downloaded.bytes > 32 * 1024 * 1024
    ) {
      return yield* new InvalidExecutionPlanError({
        message: "verified npm artifact size is outside the execution bound",
      });
    }
    const bytes = yield* machine.readFile({
      path: artifactPath,
      maximumBytes: downloaded.bytes,
    });
    if (bytes.byteLength !== downloaded.bytes || !verifyNpmArtifactBytes(bytes, integrity)) {
      return yield* new InvalidExecutionPlanError({
        message: "verified npm artifact changed or is corrupt before installation",
      });
    }
    const provenanceError = validateNpmArtifactProvenance(
      bytes,
      request.packageName,
      request.effectiveVersion,
    );
    if (provenanceError !== undefined) {
      return yield* new InvalidExecutionPlanError({
        message: `verified npm artifact provenance is not safe: ${provenanceError}; Human Action Required`,
      });
    }
    return artifactPath.absolute;
  });

const prepareNpmConfigFiles = () =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const directories = yield* machine.userDirectories();
    const configDirectory = yield* machine.normalizePath({
      path: join(directories.cache.absolute, "canonfig", "npm-config"),
    });
    yield* machine.ensureDirectory({ path: configDirectory });
    const entries: Array<{ name: string; value: string }> = [];
    // npm rejects loading the same path as both user and global config.
    // Reset these owned cache files so prior contents cannot affect an install.
    for (const level of ["user", "global"]) {
      const path = yield* machine.normalizePath({
        path: join(configDirectory.absolute, `${level}.npmrc`),
      });
      yield* machine.atomicWrite({ path, content: new Uint8Array(), mode: 0o600 });
      entries.push({ name: `NPM_CONFIG_${level.toUpperCase()}CONFIG`, value: path.absolute });
    }
    return entries;
  });

const buildPackageEnvironment = (
  request: ValidatedInstallRequest,
  npmConfiguration: ReadonlyArray<{ readonly name: string; readonly value: string }>,
  verifiedArtifactPath: string | undefined,
): ReadonlyArray<{ readonly name: string; readonly value: string }> | undefined => {
  const { method, pythonIndex } = request;
  if (method === "uv") {
    return [
      { name: "UV_CONFIG_FILE", value: process.platform === "win32" ? "NUL" : "/dev/null" },
      { name: "PIP_CONFIG_FILE", value: process.platform === "win32" ? "NUL" : "/dev/null" },
      { name: "UV_DEFAULT_INDEX", value: pythonIndex! },
      // Interpreter downloads are outside the reviewed package index.
      { name: "UV_PYTHON_DOWNLOADS", value: "never" },
      { name: "UV_INDEX_URL", value: pythonIndex! },
      { name: "PIP_INDEX_URL", value: pythonIndex! },
    ];
  }
  if (method === "npm" || method === "pnpm" || method === "bun") {
    return [
      ...npmConfiguration,
      { name: "NPM_CONFIG_LOCATION", value: "global" },
      { name: "NPM_CONFIG_REGISTRY", value: "https://registry.npmjs.org/" },
      ...(verifiedArtifactPath !== undefined
        ? [{ name: "NPM_CONFIG_OFFLINE", value: "true" }]
        : []),
      ...(method === "pnpm"
        ? [
          { name: "PNPM_CONFIG_REGISTRY", value: "https://registry.npmjs.org/" },
          ...(verifiedArtifactPath !== undefined
            ? [{ name: "PNPM_CONFIG_OFFLINE", value: "true" }]
            : []),
        ]
        : []),
      ...(method === "bun"
        ? [
          { name: "BUN_CONFIG_FILE", value: process.platform === "win32" ? "NUL" : "/dev/null" },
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
  verifiedArtifactPath: string | undefined,
): ReadonlyArray<string> => {
  const { method, packageName, version, buildPolicy, replaces, pythonIndex } = request;
  switch (method) {
    case "npm":
      return [
        "install",
        "--global",
        packageSpecifier,
        ...(buildPolicy.mode === "scripts-disabled" ? ["--ignore-scripts"] : []),
        ...(verifiedArtifactPath !== undefined ? ["--offline"] : []),
      ];
    case "pnpm":
    case "bun":
      return [
        "add",
        "--global",
        packageSpecifier,
        ...(buildPolicy.mode === "scripts-disabled" ? ["--ignore-scripts"] : []),
        ...(verifiedArtifactPath !== undefined ? ["--offline"] : []),
      ];
    case "brew":
    case "homebrew":
      return ["install", "--formula", "--", packageName];
    case "winget":
      return version === undefined
        ? ["install", "--id", packageName, "--silent"]
        : [
          "install", "--id", packageName, "--version", version, "--exact", "--silent",
          // winget's install flow upgrades but will not move to an older
          // version without --force (hash checks still apply).
          ...(replaces === undefined ? [] : ["--force"]),
        ];
    case "uv":
      return [
        "tool",
        "install",
        version === undefined ? packageName : `${packageName}==${version}`,
        // Every planned uv install is a fresh install or a repair: the
        // executable is missing, the version differs, or the qualified binding
        // is not this one. Without --reinstall, uv reports a tool it still
        // lists at the same version as "already installed" and exits 0 without
        // restoring a deleted entrypoint, so verification failed on every
        // apply. --reinstall installs normally when the tool is absent. It is
        // not --force, which would also overwrite an executable uv does not own.
        "--reinstall",
        ...(buildPolicy.mode === "scripts-disabled" ? ["--no-build"] : []),
        "--no-python-downloads",
        "--no-config",
        `--default-index=${pythonIndex!}`,
      ];
    case "apt":
      return [
        "install", "-y",
        // apt-get -y refuses a downgrade to the pinned version without it.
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
  installer: Effect.Success<ReturnType<typeof resolveInstallerInvocation>>,
  packageEnvironment: ReadonlyArray<{ readonly name: string; readonly value: string }> | undefined,
  machine: Effect.Success<typeof MachineState>,
): InstallerRunner =>
(arguments_) => {
  const execution = machine.runProcess({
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
  // Wait for the bounded subprocess to close before releasing its venv.
  // Cancellation is observed between commands; external installs are not rolled back.
  return request.method === "uv" ? Effect.uninterruptible(execution) : execution;
};

const verifyBrewFormulaPin = (
  context: ResourceExecutionContext,
  request: ValidatedInstallRequest,
  runInstaller: InstallerRunner,
): Effect.Effect<void, MachineStateError | ActionExecutionError> =>
  Effect.gen(function*() {
    // A pin is a package version, not a formula-name suffix. Query and
    // install the authored formula without an intervening auto-update.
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

const installUvToolInStagingVenv = (
  context: ResourceExecutionContext,
  request: ValidatedInstallRequest,
  arguments_: ReadonlyArray<string>,
  runInstaller: InstallerRunner,
): Effect.Effect<void, MachineStateError | ActionExecutionError, MachineState> =>
  Effect.gen(function*() {
    // UV's resolver deliberately ignores Requires-Python upper bounds. Its
    // installed-metadata check enforces the full range, including dependencies.
    // Resolve into a private disposable venv before exposing a managed tool.
    const machine = yield* MachineState;
    const directories = yield* machine.userDirectories();
    const preparation = yield* machine.normalizePath({
      path: join(directories.cache.absolute, "canonfig", "uv-preparation", sha256Hex(context.run)),
    });
    const staging = yield* machine.normalizePath({
      path: join(preparation.absolute, temporaryEntryName()),
    });
    const venv = join(staging.absolute, temporaryEntryName());
    const venvPython = process.platform === "win32"
      ? join(venv, "Scripts", "python.exe")
      : join(venv, "bin", "python");
    const cleanup = machine.removeTemporaryEntries({ directory: staging, recursive: false }).pipe(
      Effect.andThen(machine.removeEmptyDirectory({ path: staging })),
      Effect.andThen(machine.removeEmptyDirectory({ path: preparation }).pipe(
        Effect.catchTag("MachineFilesystemError", (error) =>
          /\b(?:ENOENT|ENOTEMPTY)\b/u.test(error.message) ? Effect.void : Effect.fail(error)
        ),
      )),
    );
    yield* Effect.acquireUseRelease(
      machine.ensureDirectory({ path: staging, mode: 0o700 }),
      () => Effect.gen(function*() {
        const found = yield* runInstaller([
          "python", "find", "--system", "--no-project", "--no-config", "--no-python-downloads",
        ]);
        const python = decoder.decode(found.standardOutput).trim();
        if (!isAbsolute(python) || python.includes("\n") || python.includes("\r") || python.includes("\0")) {
          return yield* new ActionExecutionError({
            action: context.action.id,
            message: "uv did not identify one installed Python interpreter; no tool was installed",
          });
        }
        yield* runInstaller([
          "venv", venv, "--python", python, "--no-config", "--no-python-downloads",
        ]);
        yield* runInstaller([
          "pip", "install", `${request.packageName}==${request.version!}`, "--python", venvPython,
          ...(request.buildPolicy.mode === "scripts-disabled" ? ["--no-build"] : []),
          "--no-python-downloads", "--no-config", `--default-index=${request.pythonIndex!}`,
        ]);
        yield* runInstaller([
          "pip", "check", "--python", venvPython, "--offline", "--no-config", "--no-python-downloads",
        ]);
        const frozen = yield* runInstaller([
          "pip", "freeze", "--python", venvPython, "--offline", "--no-config", "--no-python-downloads",
        ]);
        const constraints = yield* machine.normalizePath({
          path: join(staging.absolute, temporaryEntryName()),
        });
        yield* machine.atomicWrite({ path: constraints, content: frozen.standardOutput, mode: 0o600 });
        // Reuse the validated interpreter and prepared cache, not a fresh online
        // resolution that could introduce an unchecked package or dependency.
        yield* runInstaller([
          ...arguments_, "--python", python, "--offline", "--constraints", constraints.absolute,
        ]);
      }),
      () => cleanup,
    );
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
    const verifiedArtifactPath = request.sourceUrl !== undefined
      ? yield* verifyReviewedNpmArtifact(context, request, request.sourceUrl)
      : undefined;
    const installer = yield* resolveInstallerInvocation(request.method);
    const packageSpecifier = request.npmFamily && verifiedArtifactPath !== undefined
      ? verifiedArtifactPath
      : request.effectiveVersion === undefined
      ? request.packageName
      : `${request.packageName}@${request.effectiveVersion}`;
    const npmConfiguration = request.npmFamily ? yield* prepareNpmConfigFiles() : [];
    const packageEnvironment = buildPackageEnvironment(
      request,
      npmConfiguration,
      verifiedArtifactPath,
    );
    const arguments_ = buildInstallerArguments(request, packageSpecifier, verifiedArtifactPath);
    const machine = yield* MachineState;
    const runInstaller = createInstallerRunner(context, request, installer, packageEnvironment, machine);
    if (request.method === "brew" || request.method === "homebrew") {
      yield* verifyBrewFormulaPin(context, request, runInstaller);
    }
    if (request.method === "uv") {
      yield* installUvToolInStagingVenv(context, request, arguments_, runInstaller);
      return;
    }
    yield* runInstaller(arguments_);
  });

/**
 * After a pinned install, the installer must report the pinned version. An
 * installer can exit 0 and leave another version in place (winget skips an
 * older version without --force), and a version-agnostic verifier such as
 * `executable-present` cannot tell. A version the installer cannot report is
 * left to the declared verification.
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
