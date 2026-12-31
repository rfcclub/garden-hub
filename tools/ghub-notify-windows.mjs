// ghub-notify-windows - the Windows side of desktop notifications (#353).
//
// A notification is a Windows toast raised through the system's own toast API
// from PowerShell (no module and no third-party service). Clicking it starts
// the installed app with a `garden-hub://open?...` link, which the installer
// registers for the current user; the app then opens that conversation.
//
// The text goes to PowerShell as base64 on stdin, never on the command line
// and never through a shell, so message text cannot become a command.

import { execFile } from 'node:child_process';

export const APP_ID = 'GardenHub.Desktop';
export const PROTOCOL = 'garden-hub';

const TOAST_SCRIPT = `
$ErrorActionPreference = 'Stop'
$raw = [Console]::In.ReadToEnd().Trim()
$json = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($raw)) | ConvertFrom-Json
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$xml.LoadXml($json.xml)
$toast = New-Object Windows.UI.Notifications.ToastNotification $xml
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($json.appId).Show($toast)
`;

function escapeXml(text) {
  return String(text)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** The link a clicked notification opens: the conversation, or just the app. */
export function openLink(target) {
  if (!target || typeof target.id !== 'string' || target.id === '') return `${PROTOCOL}://open`;
  if (target.kind !== 'thread' && target.kind !== 'room') return `${PROTOCOL}://open`;
  return `${PROTOCOL}://open?${target.kind}=${encodeURIComponent(target.id)}`;
}

/** Read a `garden-hub://open?...` link; anything else names no conversation. */
export function parseOpenLink(value) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    return null;
  }
  if (url.protocol !== `${PROTOCOL}:` || url.hostname !== 'open') return null;
  const thread = url.searchParams.get('thread');
  const room = url.searchParams.get('room');
  if (thread && !room) return { kind: 'thread', id: thread };
  if (room && !thread) return { kind: 'room', id: room };
  return { kind: null, id: null };
}

/** The toast document for one notification. */
export function toastXml({ title, text, target }) {
  return `<toast activationType="protocol" launch="${escapeXml(openLink(target))}">`
    + '<visual><binding template="ToastGeneric">'
    + `<text>${escapeXml(title)}</text><text>${escapeXml(text)}</text>`
    + '</binding></visual></toast>';
}

/** The PowerShell call that raises a toast; `run` receives the file, args and stdin. */
export function toastCommand(notification) {
  const payload = JSON.stringify({ appId: APP_ID, xml: toastXml(notification) });
  return {
    file: 'powershell.exe',
    args: [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
      '-EncodedCommand', Buffer.from(TOAST_SCRIPT, 'utf16le').toString('base64'),
    ],
    input: Buffer.from(payload, 'utf8').toString('base64'),
  };
}

/** A poster that raises Windows toasts. Resolves true when the system accepted it. */
export function createWindowsPoster({ execFileImpl = execFile, platform = process.platform } = {}) {
  return function post(notification) {
    if (platform !== 'win32') return Promise.resolve(false);
    const command = toastCommand(notification);
    return new Promise((resolve) => {
      let child;
      try {
        child = execFileImpl(command.file, command.args, { windowsHide: true, timeout: 15_000 }, (error) => resolve(!error));
      } catch {
        resolve(false);
        return;
      }
      if (child && child.stdin) {
        child.stdin.on('error', () => {});
        child.stdin.end(command.input);
      }
    });
  };
}
