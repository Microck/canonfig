export const CliExitCode = {
  success: 0,
  internal: 1,
  usageOrConfiguration: 2,
  humanActionRequired: 3,
  conflictOrDrift: 4,
  authenticationOrRevocation: 5,
  transport: 6,
  verificationOrApplyFailure: 7,
} as const;

export type CliExitCode = (typeof CliExitCode)[keyof typeof CliExitCode];

const failureExitCodes = [
  ["internal", CliExitCode.internal],
  ["usage-or-configuration", CliExitCode.usageOrConfiguration],
  ["human-action-required", CliExitCode.humanActionRequired],
  ["conflict-or-drift", CliExitCode.conflictOrDrift],
  ["authentication-or-revocation", CliExitCode.authenticationOrRevocation],
  ["transport", CliExitCode.transport],
  ["verification-or-apply-failure", CliExitCode.verificationOrApplyFailure],
] as const;

export type CliFailureCategory = (typeof failureExitCodes)[number][0];
export const cliFailureCategories = failureExitCodes.map(([category]) => category);

export const exitCodeForFailure = (category: CliFailureCategory): Exclude<CliExitCode, 0> => {
  const match = failureExitCodes.find(([name]) => name === category);
  if (match === undefined) throw new RangeError(`Unknown CLI failure category: ${category}`);
  return match[1];
};

export const failureCategoryForExitCode = (exitCode: Exclude<CliExitCode, 0>): CliFailureCategory => {
  const match = failureExitCodes.find(([, code]) => code === exitCode);
  if (match === undefined) throw new RangeError(`Unknown CLI exit code: ${exitCode}`);
  return match[0];
};
