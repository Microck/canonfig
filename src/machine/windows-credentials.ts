import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { release } from "node:os";
import { dirname, join, win32 } from "node:path";
import { promisify } from "node:util";

import { Effect, Option, Schedule } from "effect";
import type { MachineStateError } from "./machine-state.errors.ts";
import type { ProcessResult } from "./machine-state.types.ts";

const build = Number(release().split(".")[2]);
const windows10Arm64 = process.platform === "win32" && process.arch === "arm64"
  && build >= 19000 && build < 22000;
// The first PowerShell Core call compiles the native helper once. Under QEMU
// that cold compile can outlast an ordinary Windows credential operation.
export const windowsCredentialTimeoutMilliseconds = windows10Arm64 ? 600_000 : 30_000;

export const windowsPowerShellExecutable = (
  environment: NodeJS.ProcessEnv = process.env,
): string => {
  if (environment.CANONFIG_POWERSHELL !== undefined) return environment.CANONFIG_POWERSHELL;
  if (windows10Arm64) {
    return win32.join(environment.ProgramFiles ?? "C:\\Program Files", "PowerShell", "7", "pwsh.exe");
  }
  return win32.join(
    environment.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
};

/*
 * Fixed PowerShell programs for the Windows native vault. Values arrive over
 * UTF-8 stdin, never in the script, environment, or process arguments.
 * Both PowerShell editions use the native generic Credential Manager API,
 * with chunked payloads rather than PasswordVault's smaller password limit.
 */
export const windowsCredentialNativeSource = String.raw`
using System;
using System.ComponentModel;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;

public static class CanonfigWinCred
{
    private const uint Generic = 1;
    private const uint LocalMachine = 2;
    private const int ChunkSize = 2560;
    private const int MaximumLength = 1024 * 1024;
    private const int NotFound = 1168;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct Credential
    {
        public uint Flags;
        public uint Type;
        [MarshalAs(UnmanagedType.LPWStr)] public string TargetName;
        [MarshalAs(UnmanagedType.LPWStr)] public string Comment;
        public long LastWritten;
        public uint CredentialBlobSize;
        public IntPtr CredentialBlob;
        public uint Persist;
        public uint AttributeCount;
        public IntPtr Attributes;
        [MarshalAs(UnmanagedType.LPWStr)] public string TargetAlias;
        [MarshalAs(UnmanagedType.LPWStr)] public string UserName;
    }

    [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredWrite(ref Credential credential, uint flags);

    [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredRead(string target, uint type, uint flags, out IntPtr credential);

    [DllImport("advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredDelete(string target, uint type, uint flags);

    [DllImport("advapi32.dll", EntryPoint = "CredEnumerateW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredEnumerate(string filter, uint flags, out uint count, out IntPtr credentials);

    [DllImport("advapi32.dll", EntryPoint = "CredFree")]
    private static extern void CredFree(IntPtr credential);

    private sealed class Header
    {
        public string Id;
        public int Length;
        public string Digest;
        public int Parts;
    }

    private static string PartPrefix(string target)
    {
        return target + ".canonfig.v1.";
    }

    private static string PartName(string target, string id, int index)
    {
        return PartPrefix(target) + id + "." + index.ToString(CultureInfo.InvariantCulture);
    }

    private static string HexDigest(byte[] bytes)
    {
        const string digits = "0123456789ABCDEF";
        char[] characters = new char[bytes.Length * 2];
        for (int i = 0; i < bytes.Length; i++)
        {
            characters[i * 2] = digits[bytes[i] >> 4];
            characters[i * 2 + 1] = digits[bytes[i] & 15];
        }
        return new string(characters);
    }

    private static byte[] ReadBytes(string target, bool allowMissing)
    {
        IntPtr pointer;
        if (!CredRead(target, Generic, 0, out pointer))
        {
            int error = Marshal.GetLastWin32Error();
            if (allowMissing && error == NotFound) return null;
            throw new Win32Exception(error);
        }
        Credential credential = new Credential();
        try
        {
            credential = Marshal.PtrToStructure<Credential>(pointer);
            if (credential.CredentialBlobSize > ChunkSize)
                throw new InvalidOperationException("Credential blob exceeds the native size limit");
            byte[] bytes = new byte[credential.CredentialBlobSize];
            if (bytes.Length != 0) Marshal.Copy(credential.CredentialBlob, bytes, 0, bytes.Length);
            return bytes;
        }
        finally
        {
            if (credential.CredentialBlobSize != 0)
                Marshal.Copy(new byte[credential.CredentialBlobSize], 0, credential.CredentialBlob, (int)credential.CredentialBlobSize);
            CredFree(pointer);
        }
    }

    private static void WriteBytes(string target, byte[] bytes)
    {
        GCHandle pinned = GCHandle.Alloc(bytes, GCHandleType.Pinned);
        try
        {
            Credential credential = new Credential {
                Type = Generic, TargetName = target, UserName = "canonfig",
                CredentialBlobSize = (uint)bytes.Length,
                CredentialBlob = bytes.Length == 0 ? IntPtr.Zero : pinned.AddrOfPinnedObject(),
                Persist = LocalMachine
            };
            if (!CredWrite(ref credential, 0)) throw new Win32Exception(Marshal.GetLastWin32Error());
        }
        finally { pinned.Free(); }
    }

    private static Header ReadHeader(string target, bool allowMissing)
    {
        byte[] bytes = ReadBytes(target, allowMissing);
        if (bytes == null) return null;
        try
        {
            string[] fields = Encoding.ASCII.GetString(bytes).Split(':');
            Guid id;
            int length, parts;
            if (fields.Length != 6 || fields[0] != "canonfig-wincred" || fields[1] != "1"
                || !Guid.TryParseExact(fields[2], "N", out id)
                || !int.TryParse(fields[3], NumberStyles.None, CultureInfo.InvariantCulture, out length)
                || !int.TryParse(fields[5], NumberStyles.None, CultureInfo.InvariantCulture, out parts)
                || length < 0 || length > MaximumLength
                || parts != (length + ChunkSize - 1) / ChunkSize
                || fields[4].Length != 64)
                throw new InvalidOperationException("Credential root is invalid");
            foreach (char digit in fields[4])
                if (!Uri.IsHexDigit(digit)) throw new InvalidOperationException("Credential digest is invalid");
            return new Header { Id = fields[2], Length = length, Digest = fields[4], Parts = parts };
        }
        finally { Array.Clear(bytes, 0, bytes.Length); }
    }

    private static void Delete(string target, bool allowMissing)
    {
        if (!CredDelete(target, Generic, 0))
        {
            int error = Marshal.GetLastWin32Error();
            if (!allowMissing || error != NotFound) throw new Win32Exception(error);
        }
    }

    private static void CleanupParts(string target, string id, int count)
    {
        for (int i = 0; i < count; i++)
        {
            try { Delete(PartName(target, id, i), true); }
            catch (Win32Exception) { /* A failed cleanup must not mask the write or delete error. */ }
        }
    }

    // A credential belongs to a Windows user, even across separate login
    // sessions. Keep the root and its parts alive for the whole native call.
    private static T WithCredentialLock<T>(string target, Func<T> use)
    {
        string sid;
        using (WindowsIdentity identity = WindowsIdentity.GetCurrent()) sid = identity.User.Value;
        string key;
        using (SHA256 sha = SHA256.Create())
            key = HexDigest(sha.ComputeHash(Encoding.UTF8.GetBytes(target.ToUpperInvariant())));
        using (Mutex mutex = new Mutex(false, @"Global\CanonfigWinCred-" + sid + "-" + key))
        {
            try { mutex.WaitOne(); }
            catch (AbandonedMutexException) { /* Windows transferred ownership to this operation. */ }
            try { return use(); }
            finally { mutex.ReleaseMutex(); }
        }
    }

    // A killed writer can leave chunks without ever publishing their root.
    // Only the generation named by the current root may survive a sweep.
    private static void ReclaimRetiredParts(string target, string keepId)
    {
        string prefix = PartPrefix(target);
        uint count;
        IntPtr credentials;
        if (!CredEnumerate(prefix + "*", 0, out count, out credentials))
        {
            int error = Marshal.GetLastWin32Error();
            if (error == NotFound) return;
            throw new Win32Exception(error);
        }
        try
        {
            Win32Exception firstFailure = null;
            byte[] zero = new byte[ChunkSize];
            for (uint index = 0; index < count; index++)
            {
                IntPtr pointer = Marshal.ReadIntPtr(credentials, checked((int)index * IntPtr.Size));
                Credential credential = Marshal.PtrToStructure<Credential>(pointer);
                if (credential.CredentialBlob != IntPtr.Zero && credential.CredentialBlobSize <= ChunkSize)
                    Marshal.Copy(zero, 0, credential.CredentialBlob, (int)credential.CredentialBlobSize);
                string name = credential.TargetName;
                if (credential.Type != Generic || !name.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                    continue;
                string[] part = name.Substring(prefix.Length).Split('.');
                Guid generation;
                int ordinal;
                if (part.Length != 2 || !Guid.TryParseExact(part[0], "N", out generation)
                    || !int.TryParse(part[1], NumberStyles.None, CultureInfo.InvariantCulture, out ordinal)
                    || ordinal >= (MaximumLength + ChunkSize - 1) / ChunkSize
                    || !string.Equals(name, PartName(target, generation.ToString("N"), ordinal), StringComparison.OrdinalIgnoreCase))
                    continue;
                if (string.Equals(part[0], keepId, StringComparison.OrdinalIgnoreCase)) continue;
                try { Delete(name, true); }
                catch (Win32Exception error) { if (firstFailure == null) firstFailure = error; }
            }
            if (firstFailure != null) throw firstFailure;
        }
        finally { CredFree(credentials); }
    }

    public static void Store(string target, string value)
    {
        WithCredentialLock(target, () => { StoreLocked(target, value); return true; });
    }

    private static void StoreLocked(string target, string value)
    {
        Header previous = ReadHeader(target, true);
        ReclaimRetiredParts(target, previous == null ? null : previous.Id);
        byte[] bytes = new UTF8Encoding(false, true).GetBytes(value);
        if (bytes.Length > MaximumLength)
        {
            Array.Clear(bytes, 0, bytes.Length);
            throw new InvalidOperationException("Credential exceeds the size limit");
        }
        string id = Guid.NewGuid().ToString("N");
        int count = (bytes.Length + ChunkSize - 1) / ChunkSize;
        int written = 0;
        bool committed = false;
        try
        {
            for (int i = 0; i < count; i++)
            {
                int size = Math.Min(ChunkSize, bytes.Length - i * ChunkSize);
                byte[] part = new byte[size];
                try
                {
                    Buffer.BlockCopy(bytes, i * ChunkSize, part, 0, size);
                    WriteBytes(PartName(target, id, i), part);
                    written++;
                }
                finally { Array.Clear(part, 0, part.Length); }
            }
            byte[] digest;
            using (SHA256 sha = SHA256.Create()) digest = sha.ComputeHash(bytes);
            string root = "canonfig-wincred:1:" + id + ":"
                + bytes.Length.ToString(CultureInfo.InvariantCulture) + ":"
                + HexDigest(digest) + ":" + count.ToString(CultureInfo.InvariantCulture);
            Array.Clear(digest, 0, digest.Length);
            byte[] metadata = Encoding.ASCII.GetBytes(root);
            try { WriteBytes(target, metadata); }
            finally { Array.Clear(metadata, 0, metadata.Length); }
            committed = true;
        }
        finally
        {
            Array.Clear(bytes, 0, bytes.Length);
            if (!committed) CleanupParts(target, id, written);
        }
        if (previous != null) CleanupParts(target, previous.Id, previous.Parts);
    }

    public static string Load(string target)
    {
        return WithCredentialLock(target, () => LoadLocked(target));
    }

    private static string LoadLocked(string target)
    {
        Header header = ReadHeader(target, false);
        byte[] bytes = new byte[header.Length];
        try
        {
            for (int i = 0; i < header.Parts; i++)
            {
                byte[] part = ReadBytes(PartName(target, header.Id, i), false);
                try
                {
                    int size = Math.Min(ChunkSize, bytes.Length - i * ChunkSize);
                    if (part.Length != size) throw new InvalidOperationException("Credential part is invalid");
                    Buffer.BlockCopy(part, 0, bytes, i * ChunkSize, size);
                }
                finally { Array.Clear(part, 0, part.Length); }
            }
            byte[] digest;
            using (SHA256 sha = SHA256.Create()) digest = sha.ComputeHash(bytes);
            try
            {
                if (!string.Equals(HexDigest(digest), header.Digest, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("Credential digest does not match");
            }
            finally { Array.Clear(digest, 0, digest.Length); }
            return new UTF8Encoding(false, true).GetString(bytes);
        }
        finally { Array.Clear(bytes, 0, bytes.Length); }
    }

    public static void Remove(string target)
    {
        WithCredentialLock(target, () => {
            Header header = ReadHeader(target, true);
            if (header != null) Delete(target, false);
            ReclaimRetiredParts(target, null);
            if (header == null) throw new Win32Exception(NotFound);
            return true;
        });
    }
}
`;
// Keep the cold compiler independent of PowerShell's edition. The .NET Framework
// x86 compiler also runs under Windows 10 ARM64's x86 emulation.
const readerPlatform = windows10Arm64 ? "x86" : "anycpu";
const readerSource = windowsCredentialNativeSource + String.raw`
public static class CredentialReader
{
    public static int Main()
    {
        try
        {
            string value = CanonfigWinCred.Load(Environment.GetEnvironmentVariable("CANONFIG_TARGET"));
            using (var output = new System.IO.StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false, true)))
                output.Write(value);
            return 0;
        }
        catch (Exception) { return 1; }
    }
}
`;
const readerName = `CanonfigWinCred-${createHash("sha256").update(readerSource).update(readerPlatform).digest("hex").slice(0, 16)}.exe`;

export function windowsCredentialReader(
  directory: string,
  compile: (source: string, executable: string) => Promise<void>,
) {
  const executable = join(directory, readerName);
  return Effect.gen(function*() {
    if (existsSync(executable)) return executable;
    yield* Effect.tryPromise(() => mkdir(directory, { recursive: true }));
    const { withSqliteWriteLock } = yield* Effect.tryPromise(() => import("../state/sqlite-write-lock.ts"));
    // A killed compiler releases its transaction. The next reader sees either
    // the complete published executable or a cache miss, never a partial build.
    yield* withSqliteWriteLock(join(directory, "wincred-build.sqlite"), Effect.tryPromise(async () => {
      if (existsSync(executable)) return;
      const staging = await mkdtemp(join(directory, "wincred-"));
      try {
        const source = join(staging, "reader.cs");
        const output = join(staging, readerName);
        await writeFile(source, readerSource);
        await compile(source, output);
        await rename(output, executable);
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    }).pipe(Effect.uninterruptible), (cause) => cause).pipe(
      Effect.retry({
        while: (cause) => cause instanceof Error && "errcode" in cause && cause.errcode === 5, // SQLITE_BUSY
        schedule: Schedule.spaced("50 millis"),
      }),
      Effect.timeout(windowsCredentialTimeoutMilliseconds),
    );
    return executable;
  });
}

const compileWindowsCredentialReader = (systemRoot: string) => async (source: string, executable: string) => {
  const compiler = win32.join(systemRoot, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe");
  await promisify(execFile)(compiler, ["/nologo", "/target:exe", `/platform:${readerPlatform}`, `/out:${executable}`, source], {
    cwd: dirname(source), windowsHide: true, timeout: windowsCredentialTimeoutMilliseconds,
  });
};

export function readWindowsCredential(
  directory: string, systemRoot: string,
  run: (executable: string) => Effect.Effect<ProcessResult, MachineStateError>,
  fallback: () => Effect.Effect<ProcessResult, MachineStateError>,
) {
  return Effect.gen(function*() {
    const reader = yield* windowsCredentialReader(directory, compileWindowsCredentialReader(systemRoot)).pipe(Effect.option);
    if (Option.isNone(reader)) return yield* fallback();
    const read = yield* run(reader.value).pipe(Effect.catchTag("ProcessStartError", () => Effect.succeed(undefined)));
    // Main returns 1 for a vault failure. Other exit codes can come from the
    // CLR loader before Main ever runs. Only reads may be retried this way.
    if (read?.exitCode === 0 || read?.exitCode === 1) return read;
    return yield* fallback();
  });
}

export const windowsCredentialAssemblyScript = (source = windowsCredentialNativeSource): string => {
  const assemblyName = `CanonfigWinCred-${createHash("sha256").update(source).digest("hex").slice(0, 16)}`;
  const prelude = [
    "$ErrorActionPreference='Stop'",
    "[Console]::InputEncoding=[System.Text.UTF8Encoding]::new($false)",
    "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)",
  ];
  const native = [
    "$nativeData=if($env:LOCALAPPDATA){$env:LOCALAPPDATA}else{[Environment]::GetFolderPath('LocalApplicationData')}",
    "if(-not $nativeData){throw 'Windows local application data directory is unavailable'}",
    "$assemblyRoot=Join-Path $nativeData 'canonfig\\native'",
    `$assembly=Join-Path $assemblyRoot ('${assemblyName}-'+$PSVersionTable.PSEdition+'-'+[Environment]::Version.Major+'.dll')`,
    "if(-not (Test-Path -LiteralPath $assembly)){",
    "$null=New-Item -ItemType Directory -Force -Path $assemblyRoot",
    "$staging=Join-Path $assemblyRoot ([IO.Path]::GetRandomFileName()+'.dll')",
    `$source=@'\n${source}\n'@`,
    "Add-Type -TypeDefinition $source -OutputAssembly $staging",
    "try{Move-Item -LiteralPath $staging -Destination $assembly}",
    "catch{Remove-Item -LiteralPath $staging -Force;if(-not (Test-Path -LiteralPath $assembly)){throw}}",
    "}",
    "$null=[Reflection.Assembly]::LoadFrom($assembly)",
  ].join("\n");
  return [...prelude, native].join(";");
};

const credentialCommand = {
  store: "[CanonfigWinCred]::Store($env:CANONFIG_TARGET,[Console]::In.ReadToEnd())",
  load: "[Console]::Out.Write([CanonfigWinCred]::Load($env:CANONFIG_TARGET))",
  remove: "[CanonfigWinCred]::Remove($env:CANONFIG_TARGET)",
};

export const windowsCredentialScript = (operation: keyof typeof credentialCommand): string =>
  windowsCredentialAssemblyScript() + "\n" + credentialCommand[operation];
