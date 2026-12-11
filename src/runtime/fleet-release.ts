import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { Schema } from "effect";

import { FleetIntegrity, FleetVersion } from "../domain/fleet-update.ts";

const registry = "https://registry.npmjs.org";
const packageName = "@microck/canonfig";

const Metadata = Schema.Struct({
  name: Schema.Literal(packageName),
  version: FleetVersion,
  dist: Schema.Struct({
    integrity: FleetIntegrity,
    tarball: Schema.String,
  }),
});

/** Downloads bytes from the official npm registry without redirects or caller-chosen URLs. */
async function download(url: string, maximum: number, signal?: AbortSignal): Promise<Buffer> {
  const response = await fetch(url, {
    redirect: "error",
    signal: signal === undefined
      ? AbortSignal.timeout(60_000)
      : AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
  });
  if (!response.ok || response.body === null) {
    throw new Error(`Official release download failed (${response.status})`);
  }
  const reader = response.body.getReader();
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maximum) throw new Error("Official release exceeds the download limit");
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel();
  }
  return Buffer.concat(chunks, size);
}

export interface VerifiedFleetRelease {
  readonly version: string;
  readonly integrity: string;
  readonly tarball: string;
}

export type FleetReleaseVerifier = (
  version: string,
  signal?: AbortSignal,
) => Promise<VerifiedFleetRelease>;

export const verifyFleetRelease: FleetReleaseVerifier = async (version, signal) => {
  Schema.decodeUnknownSync(FleetVersion)(version);
  const metadata = Schema.decodeUnknownSync(Schema.fromJsonString(Metadata))(
    (await download(`${registry}/@microck%2fcanonfig/${version}`, 4_194_304, signal)).toString(),
  );
  const tarball = `${registry}/@microck/canonfig/-/canonfig-${version}.tgz`;
  if (metadata.version !== version || metadata.dist.tarball !== tarball) {
    throw new Error("Official release identity mismatch");
  }
  return { version, integrity: metadata.dist.integrity, tarball };
};

export async function downloadFleetRelease(
  release: VerifiedFleetRelease,
  directory: string,
  signal?: AbortSignal,
): Promise<string> {
  const bytes = await download(release.tarball, 33_554_432, signal);
  const observed = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  if (observed !== release.integrity) {
    throw new Error("Follower release tarball integrity mismatch");
  }
  const path = join(directory, `canonfig-${release.version}.tgz`);
  writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
  return path;
}
