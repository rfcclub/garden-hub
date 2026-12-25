// ghub-secure-store - the operating system's secure storage for a paired
// device's token (#236).
//
// A paired desktop or mobile client keeps its own device token in the
// operating system's secure storage and never writes it to a file of its own,
// a log, an event or a page:
//
//   darwin   Keychain, through the `security` tool (generic password, service
//            `garden-hub-chat`, account `device-token`).
//   win32    DPAPI (CurrentUser) through PowerShell's ProtectedData, written
//            as a ciphertext file under %LOCALAPPDATA%\garden-hub. The
//            plaintext token never leaves the process.
//   linux    libsecret, through `secret-tool`.
//
// Any other platform is refused: there is no plaintext fallback, so a client
// that cannot reach secure storage reports it and keeps no token.
//
// Every external command is invoked without a shell and with the token on
// stdin (or an argument list) rather than in a log line. `run` is injectable
// so the tests drive the exact argv each platform receives.

import { execFileSync } from 'node:child_process';

export const SECURE_STORE_SERVICE = 'garden-hub-chat';
export const SECURE_STORE_ACCOUNT = 'device-token';

export class SecureStoreError extends Error {
  constructor(message, reason = 'secure-store-unavailable') {
    super(message);
    this.name = 'SecureStoreError';
    this.reason = reason;
  }
}

function defaultRun(command, args, { input } = {}) {
  return execFileSync(command, args, {
    encoding: 'utf8',
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 15_000,
    windowsHide: true,
  });
}

function parseToken(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (trimmed === '') return null;
  // A device token is 32 random bytes in base64url (43 characters). Anything
  // else that came back from the store is not a token this client issued.
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(trimmed)) return null;
  return trimmed;
}

const DPAPI_PATH_EXPR = "Join-Path $env:LOCALAPPDATA 'garden-hub'";

/**
 * The OS secure-storage adapter for one platform. `platform` defaults to
 * process.platform; `run` defaults to execFileSync without a shell.
 */
export function createSecureStore({
  platform = process.platform,
  run = defaultRun,
  service = SECURE_STORE_SERVICE,
  account = SECURE_STORE_ACCOUNT,
} = {}) {
  if (typeof run !== 'function') throw new SecureStoreError('run must be a function', 'invalid-runner');

  const platformName = String(platform);
  const supported = platformName === 'darwin' || platformName === 'win32' || platformName === 'linux';

  function notSupported() {
    return { ok: false, reason: 'platform-unsupported' };
  }

  function save(token) {
    if (!supported) return notSupported();
    if (parseToken(token) === null) throw new SecureStoreError('Device token is invalid', 'invalid-token');
    try {
      if (platformName === 'darwin') {
        run('security', ['add-generic-password', '-U', '-a', account, '-s', service, '-w', token]);
        return { ok: true };
      }
      if (platformName === 'linux') {
        run('secret-tool', ['store', '--label', `Garden Hub chat (${service})`, 'service', service, 'account', account], { input: token });
        return { ok: true };
      }
      // Windows: DPAPI encrypts for the current user; only the ciphertext is
      // written, to %LOCALAPPDATA%\garden-hub\device-token.bin.
      const script = [
        "$ErrorActionPreference = 'Stop'",
        '$token = [Console]::In.ReadToEnd().Trim()',
        '$dir = ' + DPAPI_PATH_EXPR,
        'New-Item -ItemType Directory -Force -Path $dir | Out-Null',
        '$bytes = [Text.Encoding]::UTF8.GetBytes($token)',
        '$cipher = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
        '[IO.File]::WriteAllBytes((Join-Path $dir \'device-token.bin\'), $cipher)',
      ].join('; ');
      run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { input: token });
      return { ok: true };
    } catch {
      return { ok: false, reason: 'secure-store-failed' };
    }
  }

  function load() {
    if (!supported) return null;
    try {
      let text;
      if (platformName === 'darwin') {
        text = run('security', ['find-generic-password', '-a', account, '-s', service, '-w']);
      } else if (platformName === 'linux') {
        text = run('secret-tool', ['lookup', 'service', service, 'account', account]);
      } else {
        const script = [
          "$ErrorActionPreference = 'Stop'",
          '$dir = ' + DPAPI_PATH_EXPR,
          '$file = Join-Path $dir \'device-token.bin\'',
          'if (-not (Test-Path -LiteralPath $file)) { exit 3 }',
          '$cipher = [IO.File]::ReadAllBytes($file)',
          '$plain = [Security.Cryptography.ProtectedData]::Unprotect($cipher, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
          '[Console]::Out.Write([Text.Encoding]::UTF8.GetString($plain))',
        ].join('; ');
        text = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
      }
      return parseToken(text);
    } catch {
      return null;
    }
  }

  function clear() {
    if (!supported) return notSupported();
    try {
      if (platformName === 'darwin') {
        run('security', ['delete-generic-password', '-a', account, '-s', service]);
      } else if (platformName === 'linux') {
        run('secret-tool', ['clear', 'service', service, 'account', account]);
      } else {
        const script = [
          "$ErrorActionPreference = 'Stop'",
          '$dir = ' + DPAPI_PATH_EXPR,
          '$file = Join-Path $dir \'device-token.bin\'',
          'if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force }',
        ].join('; ');
        run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
      }
      return { ok: true };
    } catch {
      return { ok: false, reason: 'secure-store-failed' };
    }
  }

  return {
    platform: platformName,
    supported,
    service,
    account,
    save,
    load,
    clear,
  };
}
