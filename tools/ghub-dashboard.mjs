#!/usr/bin/env node
import { createGithubReader, GithubInputError } from './ghub-dashboard-github.mjs';
import { createGithubApprover, ApproveError } from './ghub-github-approve.mjs';
// ghub-dashboard - read-only dashboard for Garden Hub.
//
// A loopback-only HTTP server plus static assets in ../dashboard/. Every
// agent, project and repository name is an allowlist entry from a JSON
// configuration file (see docs/dashboard.md). Without configuration every value is a
// neutral label: "Other agent", "Other project", "Other repository",
// "Other event", "Other reason". Event payloads never cross the boundary.
//
// The work database path has no default. Set GHUB_WORK_DB; without it
// /api/works reports source "unavailable". Lane provider labels come from the
// work lane's log next to that database (logs/server.log), or GHUB_LANE_LOG;
// only order id, provider and model are read out of it.
//
// Columns read from the works table:
//   repo TEXT, issue INTEGER, state TEXT, blocked_reason TEXT,
//   pr_url TEXT, updated_at TEXT
// Only rows with state = 'blocked' are read, newest updated_at first, one
// bounded keyset page at a time. A pull-request URL is returned only when it is
// https://github.com/<owner>/<name>/pull/<number> for a configured repository.

import { createServer } from 'node:http';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  closeSync, constants as fsConstants, fstatSync, lstatSync, openSync,
  readFileSync, realpathSync, statSync,
} from 'node:fs';
import { isIP } from 'node:net';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { readWorkOrderStatus } from './ghub-work-order-status.mjs';
import { createLaneProviderSource } from './ghub-lane-providers.mjs';
import { pageEvents, storeDir } from './ghub-log.mjs';
import {
  createAgentRegistrySource, createAgentRuntimeSource, createAgentMeshRegistrySource, readAgents,
  latestReports,
} from './ghub-agents.mjs';
import {
  createEscalationFileSource, createEscalationHttpSource, readEscalations,
} from './ghub-escalations.mjs';
import { createReasonixLiveSessionSource } from './ghub-reasonix-live.mjs';
import { createCompositeSessionSource, createEventLogSessionSource, readSessions, unsupportedCapabilities } from './ghub-sessions.mjs';
import { readSessionChanges } from './ghub-session-changes.mjs';
import { createAssignmentApi } from './ghub-assignment-api.mjs';
import {
  COMMAND_TYPES, TransportHostError, createTransportHost, matchTransportRead, matchTransportWrite,
} from './ghub-transport-host.mjs';
import { readBody as readTransportBody } from './ghub-assignment-api.mjs';
import { parseTranscriptLimit, readTranscript, transcriptHttpStatus, validTranscriptSessionId } from './ghub-transcript.mjs';
import { createDashboardMail, DashboardMailError } from './ghub-dashboard-mail.mjs';
import { createRoomService, RoomError } from './ghub-rooms.mjs';
import { createPairingStore } from './ghub-pairing.mjs';
import { approvalAdmitted, deviceMayApprove } from './ghub-device-approve-rules.ts';
import { qrSvg } from './ghub-qr.mjs';
import { normalizeHubAddress, pairingPayload } from './ghub-hub-address.mjs';
import { chatAccess } from './ghub-chat-rules.ts';
import { readForgeStatus } from './ghub-forge.mjs';
import { readMeshActivity } from './ghub-mesh-activity.mjs';
import { AttachmentError } from './ghub-attachments.mjs';
import { createMeshTransport } from './ghub-mesh-transport.mjs';
import { createHarnessTransport } from './ghub-transport-harness.mjs';
import { LAYOUT_SOURCES, createLayoutStore } from './ghub-workspace-layouts.mjs';
import { TransportError } from './ghub-transport.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DASHBOARD_DIR = join(ROOT, 'dashboard');

const NEUTRAL = {
  agent: 'Other agent',
  project: 'Other project',
  repository: 'Other repository',
  eventType: 'Other event',
  reason: 'Other reason',
};

const ASSETS = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/approve-all.js', ['approve-all.js', 'text/javascript; charset=utf-8']],
  ['/workspace-layout.js', ['workspace-layout.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
]);

const AUTH_ASSETS = new Map([
  ['/auth', ['auth.html', 'text/html; charset=utf-8']],
  ['/auth.js', ['auth.js', 'text/javascript; charset=utf-8']],
  ['/auth.css', ['auth.css', 'text/css; charset=utf-8']],
  ['/favicon.svg', ['favicon.svg', 'image/svg+xml']],
  ['/favicon.ico', ['favicon.ico', 'image/x-icon']],
]);

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
    "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

const LOOPBACK_NAME = '(?:127\\.0\\.0\\.1|localhost|\\[::1\\])';
const HOST_PATTERN = new RegExp(`^${LOOPBACK_NAME}(?::[0-9]{1,5})?$`);
const ORIGIN_PATTERN = new RegExp(`^http://${LOOPBACK_NAME}(?::[0-9]{1,5})?$`);
const PAGE_LIMIT_PATTERN = /^(?:[1-9]|[1-9][0-9]|100)$/;
const CURSOR_PATTERN = /^[A-Za-z0-9_-]+$/;
const REPOSITORY_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const DEFAULT_QUEUE_STALE_SECONDS = 3600;
const DEFAULT_SESSION_STALE_SECONDS = 900;
// Keep seconds * 1000 within the browser timer's signed 32-bit limit.
const DEFAULT_QUEUE_REFRESH_SECONDS = 60;
const MAX_QUEUE_REFRESH_SECONDS = 2147483;
const DEFAULT_BIND_HOST = '127.0.0.1';
const DEFAULT_SESSION_TTL_SECONDS = 43200;
const MAX_ACTIVE_SESSIONS = 64;
const MAX_REVOKED_SESSIONS = 2048;
const MAX_TOKEN_FILE_BYTES = 4096;
const MAX_MAIL_BODY_BYTES = 32 * 1024;
const SESSION_COOKIE_NAME = 'ghub_session';
const SESSION_COOKIE_PATTERN = /^([A-Za-z0-9_-]{16,64})\.([0-9]{1,15})\.([A-Za-z0-9_-]{43})$/;
const HOSTNAME_HOST_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::([0-9]{1,5}))?$/;
const IPV6_HOST_PATTERN = /^\[([0-9a-fA-F:]+)\](?::([0-9]{1,5}))?$/;
const BARE_HOSTNAME_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/;

function validateBooleanOption(value, field) {
  if (typeof value !== 'boolean') fail(`${field} must be a boolean`);
  return value;
}

// --- configuration --------------------------------------------------------

// A configuration error's message is printed verbatim on stderr before the
// process exits, so it names the offending field but never echoes the
// configured value: those are allowlist entries the operator may not want in
// a log or terminal scrollback.
export class DashboardConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DashboardConfigError';
  }
}

function fail(message) {
  throw new DashboardConfigError(message);
}

function stringList(value, field) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail(`${field} must be an array of strings`);
  const result = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim() === '') fail(`${field} must contain non-empty strings`);
    result.push(entry.trim());
  }
  return result;
}

function cliAgentList(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 32) fail('cliAgents must be an array of at most 32 registrations');
  return value.map(entry => {
    if (!entry || typeof entry.name !== 'string' || !entry.name.trim() ||
        typeof entry.registration !== 'string' || !entry.registration.trim() ||
        !['local', 'remote'].includes(entry.group)) fail('Invalid CLI registration');
    return { name: entry.name, registration: entry.registration, group: entry.group };
  });
}

function blockedReasonList(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail('blockedReasons must be an array');
  return value.map((entry) => {
    let pattern;
    let label;
    if (typeof entry === 'string') {
      pattern = entry;
      label = entry;
    } else if (entry && typeof entry === 'object' && typeof entry.pattern === 'string') {
      pattern = entry.pattern;
      label = typeof entry.label === 'string' && entry.label !== '' ? entry.label : entry.pattern;
    } else {
      fail('blockedReasons entries must be a pattern string or an object with a pattern');
    }
    try {
      // Keep the compiled expression reachable for the server.
      new RegExp(pattern); // eslint-disable-line no-new
    } catch {
      fail('blockedReasons pattern is not a valid regular expression');
    }
    return { pattern, label };
  });
}

function ownerActionableList(value) {
  return stringList(value, 'ownerActionable').map((pattern) => {
    try {
      new RegExp(pattern); // eslint-disable-line no-new
    } catch {
      fail(`ownerActionable pattern is not a valid regular expression: ${pattern}`);
    }
    return pattern;
  });
}

function sessionStaleAfterSeconds(value) {
  if (value === undefined) return DEFAULT_SESSION_STALE_SECONDS;
  if (!Number.isSafeInteger(value) || value <= 0) fail('sessionStaleAfterSeconds must be a positive whole number of seconds');
  return value;
}

function queueStaleAfterSeconds(value) {
  if (value === undefined) return DEFAULT_QUEUE_STALE_SECONDS;
  if (!Number.isSafeInteger(value) || value <= 0) fail('queueStaleAfterSeconds must be a positive whole number of seconds');
  return value;
}

function transportCommandsList(value) {
  if (value === undefined) return [];
  const entries = stringList(value, 'transportCommands');
  for (const entry of entries) {
    if (!COMMAND_TYPES.includes(entry)) {
      fail(`transportCommands entries must be one of: ${COMMAND_TYPES.join(', ')}`);
    }
  }
  return [...new Set(entries)];
}

function queueRefreshSeconds(value) {
  if (value === undefined) return DEFAULT_QUEUE_REFRESH_SECONDS;
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_QUEUE_REFRESH_SECONDS) {
    fail(`queueRefreshSeconds must be a whole number from 1 to ${MAX_QUEUE_REFRESH_SECONDS}`);
  }
  return value;
}

function validatePortText(portText, field) {
  if (!/^[1-9][0-9]{0,4}$/.test(portText)) fail(`${field} contains an invalid port`);
  const port = Number(portText);
  if (port < 1 || port > 65535) fail(`${field} contains an invalid port`);
}

function validateAllowedHost(entry, field) {
  if (typeof entry !== 'string' || entry === '') {
    fail(`${field} must contain non-empty host strings`);
  }
  if (/\s/.test(entry)) fail(`${field} entries must not contain whitespace`);
  if (entry.includes('*')) fail(`${field} entries must not contain wildcards`);
  if (entry.includes('://')) fail(`${field} entries must not include a scheme`);
  if (/[/?#@\\]/.test(entry)) fail(`${field} entries must not include a path, query, fragment, or userinfo`);

  const ipv6Match = IPV6_HOST_PATTERN.exec(entry);
  if (ipv6Match) {
    if (isIP(ipv6Match[1]) !== 6) fail(`${field} contains an invalid IPv6 host`);
    if (ipv6Match[2] !== undefined) validatePortText(ipv6Match[2], field);
  } else {
    const hostMatch = HOSTNAME_HOST_PATTERN.exec(entry);
    if (!hostMatch || entry.includes('..')) fail(`${field} contains an invalid host`);
    if (hostMatch[1] !== undefined) validatePortText(hostMatch[1], field);
  }

  let parsed;
  try {
    parsed = new URL(`http://${entry}`);
  } catch {
    fail(`${field} contains an invalid host`);
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '' || parsed.hostname === '') {
    fail(`${field} contains an invalid host`);
  }
  return entry.toLowerCase();
}

function allowedHostsList(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail('allowedHosts must be an array of strings');
  const result = [];
  const seen = new Set();
  for (const entry of value) {
    const normalized = validateAllowedHost(entry, 'allowedHosts');
    if (!seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result;
}

function validateAllowedOrigin(entry) {
  if (typeof entry !== 'string' || entry === '') {
    fail('allowedOrigins must contain non-empty origin strings');
  }
  if (/\s/.test(entry)) fail('allowedOrigins entries must not contain whitespace');
  if (entry.includes('*')) fail('allowedOrigins entries must not contain wildcards');
  const match = /^(https?):\/\/(.+)$/.exec(entry);
  if (!match) fail('allowedOrigins entries must use http:// or https://');
  const hostPart = match[2];
  if (/[/?#@\\]/.test(hostPart)) {
    fail('allowedOrigins entries must not include a path, query, fragment, or userinfo');
  }
  validateAllowedHost(hostPart, 'allowedOrigins');
  let parsed;
  try {
    parsed = new URL(entry);
  } catch {
    fail('allowedOrigins contains an invalid origin');
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || parsed.username !== '' || parsed.password !== ''
    || parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '' || parsed.hostname === '') {
    fail('allowedOrigins contains an invalid origin');
  }
  return parsed.origin;
}

function allowedOriginsList(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail('allowedOrigins must be an array of strings');
  const result = [];
  const seen = new Set();
  for (const entry of value) {
    const normalized = validateAllowedOrigin(entry);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result;
}

function validateBindHost(value) {
  if (value === undefined) return DEFAULT_BIND_HOST;
  if (typeof value !== 'string' || value === '') fail('bindHost must be a non-empty string');
  if (/\s/.test(value)) fail('bindHost must not contain whitespace');
  if (value.includes('*')) fail('bindHost must not contain wildcards');
  if (value.includes('://') || /[/?#@\\]/.test(value)) {
    fail('bindHost must be a bare host or IP address');
  }
  if (isIP(value) === 0 && (!BARE_HOSTNAME_PATTERN.test(value) || value.includes('..'))) {
    fail('bindHost must be a valid host or IP address');
  }
  return value;
}

function isLoopbackBindHost(host) {
  return host === '127.0.0.1' || host === '::1' || host.toLowerCase() === 'localhost';
}

function validateTokenFilePath(value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '') fail('tokenFile must be a non-empty string');
  return value;
}

function validateSessionTtlSeconds(value) {
  if (value === undefined) return DEFAULT_SESSION_TTL_SECONDS;
  if (!Number.isSafeInteger(value) || value <= 0) {
    fail('sessionTtlSeconds must be a positive whole number of seconds');
  }
  return value;
}

function validateSecureCookies(value) {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') fail('secureCookies must be a boolean');
  return value;
}

function validateOptionalNonEmptyString(value, field) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '') fail(`${field} must be a non-empty string`);
  return value.trim();
}

export function readTokenFile(path) {
  if (typeof path !== 'string' || path.trim() === '') {
    fail('tokenFile must be a non-empty path');
  }
  let linkStat;
  try {
    linkStat = lstatSync(path);
  } catch {
    fail('tokenFile cannot be read');
  }
  if (linkStat.isSymbolicLink()) {
    fail('tokenFile must not be a symlink');
  }
  if (!linkStat.isFile()) {
    fail('tokenFile must be a regular file');
  }
  if ((linkStat.mode & 0o077) !== 0) {
    fail('tokenFile permissions must be 0600 or stricter');
  }
  let fd;
  let text;
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    fd = openSync(path, flags);
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      fail('tokenFile must be a regular file');
    }
    if ((stat.mode & 0o077) !== 0) {
      fail('tokenFile permissions must be 0600 or stricter');
    }
    if (stat.size > MAX_TOKEN_FILE_BYTES) {
      fail('tokenFile is too large');
    }
    text = readFileSync(fd, 'utf8');
  } catch (error) {
    if (error instanceof DashboardConfigError) throw error;
    fail('tokenFile cannot be read');
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore close error */ }
    }
  }
  const token = text.replace(/\r?\n$/, '');
  if (token === '') {
    fail('tokenFile must not be empty');
  }
  if (/\s/.test(token)) {
    fail('tokenFile must not contain whitespace');
  }
  return token;
}

// Saved workspace layouts (#182), off unless the owner names a store file. The file and the
// granted sources live in this owner configuration, outside agent-written workspace content.
function workspaceLayouts(value) {
  if (value === undefined || value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => key !== 'file' && key !== 'sources')) fail('workspaceLayouts must be an object with file and optional sources');
  if (typeof value.file !== 'string' || !isAbsolute(value.file) || value.file.length > 400) fail('workspaceLayouts.file must be an absolute path');
  const sources = value.sources === undefined ? [...LAYOUT_SOURCES] : value.sources;
  if (!Array.isArray(sources) || !sources.every(source => LAYOUT_SOURCES.includes(source))) {
    fail(`workspaceLayouts.sources must list only: ${LAYOUT_SOURCES.join(', ')}`);
  }
  return { file: value.file, sources: [...new Set(sources)] };
}

// The owner's decision: the web view reached over the private network needs no
// token for chat. On by default on a private network, as the owner decided:
// every machine that can reach the hub's port can send as the owner, so the
// private network's own access rules decide who that is. Set it false to
// require the dashboard token for chat too.
function chatNoTokenWeb(value) {
  if (value === undefined) return true;
  if (typeof value !== 'boolean') fail('chatNoTokenWeb must be a boolean');
  return value;
}

// Chat attachment limits (#336). Each is optional and falls back to its default.
const ATTACHMENT_LIMIT_KEYS = ['maxFileBytes', 'maxFiles', 'quotaBytes', 'unattachedSeconds'];
function attachmentLimits(value) {
  if (value === undefined || value === null) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !ATTACHMENT_LIMIT_KEYS.includes(key))) {
    fail(`attachments must be an object with only: ${ATTACHMENT_LIMIT_KEYS.join(', ')}`);
  }
  const limits = {};
  for (const [key, number] of Object.entries(value)) {
    if (!Number.isSafeInteger(number) || number < 1) fail(`attachments.${key} must be a positive integer`);
    limits[key] = number;
  }
  return limits;
}

function approveFromDashboard(value) {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') fail('approveFromDashboard must be a boolean');
  return value;
}

// `also`: further labels that put an issue in the approval list. `skip`: labels that keep it out.
function approvalLabels(value) {
  if (value === undefined) return { requested: 'orca:intent', approved: 'orca:approved', also: [], skip: ['orca:backlog'] };
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![value.requested, value.approved].every(label => typeof label === 'string' && label.trim() === label && label.length > 0 && label.length <= 50) ||
      value.requested === value.approved) fail('approvalLabels must specify distinct requested and approved labels');
  const extra = (list, fallback) => {
    if (list === undefined) return fallback;
    if (!Array.isArray(list) || list.length > 10 ||
        !list.every(label => typeof label === 'string' && label.trim() === label && label.length > 0 && label.length <= 50 &&
          label !== value.approved)) fail('approvalLabels also and skip must be short lists of labels');
    return [...list];
  };
  return { requested: value.requested, approved: value.approved, also: extra(value.also, []), skip: extra(value.skip, ['orca:backlog']) };
}

function intentPath(value) {
  if (value === undefined) return 'openspec/changes/{change}/intent.md';
  if (value === null) return null;
  if (typeof value !== 'string' || value.length > 400 ||
      !value.split('/').every(segment => segment === '{change}' || (/^[A-Za-z0-9._-]+$/.test(segment) && segment !== '.' && segment !== '..')) ||
      value.split('/').filter(segment => segment === '{change}').length > 1) fail('intentPath must be a relative path with at most one {change} segment');
  return value;
}

function isLoopbackDeviceHost(hostname) {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return lower === 'localhost' || lower.endsWith('.localhost') || lower === '::1' ||
    /^127\./.test(lower) || /^::ffff:127\./.test(lower);
}

function validateDeviceAddress(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') fail('deviceAddress must be a string');
  const normalized = normalizeHubAddress(value);
  if (!normalized.ok) fail('deviceAddress must be a valid https URL (or http loopback URL)');
  const parsed = new URL(normalized.url);
  if (parsed.protocol !== 'https:' && !isLoopbackDeviceHost(parsed.hostname)) {
    fail('deviceAddress must use https (http is allowed only for loopback)');
  }
  return normalized.url;
}

// Returns a plain, validated configuration object.
export function normalizeConfig(raw) {
  if (raw === undefined || raw === null) {
    return {
      approvalLabels: approvalLabels(undefined), intentPath: intentPath(undefined), approveFromDashboard: false,
      agents: [], cliAgents: [], reviewers: [], reviewersObservedAt: null, workers: [], workersObservedAt: null, projects: [], repositories: [], eventTypes: [], blockedReasons: [],
      ownerActionable: [], harnesses: [], sessionStaleAfterSeconds: DEFAULT_SESSION_STALE_SECONDS,
      queueStaleAfterSeconds: DEFAULT_QUEUE_STALE_SECONDS,
      queueRefreshSeconds: DEFAULT_QUEUE_REFRESH_SECONDS,
      transportCommands: [],
      allowedHosts: [],
      allowedOrigins: [],
      bindHost: DEFAULT_BIND_HOST,
      tokenFile: undefined,
      sessionTtlSeconds: DEFAULT_SESSION_TTL_SECONDS,
      secureCookies: false,
      mailDir: undefined,
      mailActor: undefined,
      mailPeers: [],
      pairingDir: undefined,
      deviceAddress: null,
      chatNoTokenWeb: true,
      attachments: {},
      meshUrl: undefined,
      meshIdentityUrl: undefined,
      meshAgent: undefined,
      workspaceLayouts: null,
    };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) fail('configuration must be an object');
  return {
    approvalLabels: approvalLabels(raw.approvalLabels),
    approveFromDashboard: approveFromDashboard(raw.approveFromDashboard),
    intentPath: intentPath(raw.intentPath),
    agents: stringList(raw.agents, 'agents'),
    cliAgents: cliAgentList(raw.cliAgents),
    reviewers: [...new Set(stringList(raw.reviewers, 'reviewers'))],
    workers: [...new Set(stringList(raw.workers, 'workers'))],
    workersObservedAt: typeof raw.workersObservedAt === 'string' && Number.isFinite(Date.parse(raw.workersObservedAt)) ? new Date(raw.workersObservedAt).toISOString() : null,
    reviewersObservedAt: typeof raw.reviewersObservedAt === 'string' && Number.isFinite(Date.parse(raw.reviewersObservedAt)) ? new Date(raw.reviewersObservedAt).toISOString() : null,
    projects: stringList(raw.projects, 'projects'),
    repositories: stringList(raw.repositories, 'repositories'),
    eventTypes: stringList(raw.eventTypes, 'eventTypes'),
    harnesses: stringList(raw.harnesses, 'harnesses'),
    sessionStaleAfterSeconds: sessionStaleAfterSeconds(raw.sessionStaleAfterSeconds),
    blockedReasons: blockedReasonList(raw.blockedReasons),
    ownerActionable: ownerActionableList(raw.ownerActionable),
    queueStaleAfterSeconds: queueStaleAfterSeconds(raw.queueStaleAfterSeconds),
    queueRefreshSeconds: queueRefreshSeconds(raw.queueRefreshSeconds),
    transportCommands: transportCommandsList(raw.transportCommands),
    allowedHosts: allowedHostsList(raw.allowedHosts),
    allowedOrigins: allowedOriginsList(raw.allowedOrigins),
    bindHost: validateBindHost(raw.bindHost),
    tokenFile: validateTokenFilePath(raw.tokenFile),
    sessionTtlSeconds: validateSessionTtlSeconds(raw.sessionTtlSeconds),
    secureCookies: validateSecureCookies(raw.secureCookies),
    mailDir: validateOptionalNonEmptyString(raw.mailDir, 'mailDir'),
    mailActor: validateOptionalNonEmptyString(raw.mailActor, 'mailActor'),
    mailPeers: stringList(raw.mailPeers, 'mailPeers'),
    pairingDir: validateOptionalNonEmptyString(raw.pairingDir, 'pairingDir'),
    deviceAddress: validateDeviceAddress(raw.deviceAddress),
    chatNoTokenWeb: chatNoTokenWeb(raw.chatNoTokenWeb),
    attachments: attachmentLimits(raw.attachments),
    meshUrl: validateOptionalNonEmptyString(raw.meshUrl, 'meshUrl'),
    meshIdentityUrl: validateOptionalNonEmptyString(raw.meshIdentityUrl, 'meshIdentityUrl'),
    meshAgent: validateOptionalNonEmptyString(raw.meshAgent, 'meshAgent'),
    workspaceLayouts: workspaceLayouts(raw.workspaceLayouts),
  };
}

export function loadConfigFile(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new DashboardConfigError('the configuration file cannot be read');
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new DashboardConfigError('the configuration file is not valid JSON');
  }
  let config;
  try {
    config = normalizeConfig(raw);
    for (const repository of config.repositories) {
      if (!REPOSITORY_PATTERN.test(repository)) {
        fail('repositories entries must look like "owner/name"');
      }
    }
  } catch (error) {
    if (error instanceof DashboardConfigError) {
      throw new DashboardConfigError(`the configuration file is invalid: ${error.message}`);
    }
    throw error;
  }
  return config;
}

function compileConfig(raw) {
  const config = normalizeConfig(raw);
  for (const repository of config.repositories) {
    if (!REPOSITORY_PATTERN.test(repository)) {
      fail('repositories entries must look like "owner/name"');
    }
  }
  const lower = (list) => new Map(list.map((value) => [value.toLowerCase(), value]));
  return {
    approvalLabels: config.approvalLabels,
    approveFromDashboard: config.approveFromDashboard,
    intentPath: config.intentPath,
    agents: lower(config.agents),
    cliAgents: config.cliAgents,
    reviewers: config.reviewers,
    workers: config.workers,
    workersObservedAt: config.workersObservedAt,
    reviewersObservedAt: config.reviewersObservedAt,
    projects: lower(config.projects),
    repositories: config.repositories,
    repositoryLabels: lower(config.repositories),
    eventTypes: new Set(config.eventTypes),
    harnesses: lower(config.harnesses),
    sessionStaleAfterSeconds: config.sessionStaleAfterSeconds,
    blockedReasons: config.blockedReasons.map(({ pattern, label }) => ({ regex: new RegExp(pattern), label })),
    ownerActionable: config.ownerActionable.map((pattern) => new RegExp(pattern)),
    queueStaleAfterSeconds: config.queueStaleAfterSeconds,
    queueRefreshSeconds: config.queueRefreshSeconds,
    transportCommands: config.transportCommands,
    allowedHosts: config.allowedHosts,
    allowedOrigins: config.allowedOrigins,
    bindHost: config.bindHost,
    tokenFile: config.tokenFile,
    sessionTtlSeconds: config.sessionTtlSeconds,
    secureCookies: config.secureCookies,
    mailDir: config.mailDir,
    mailActor: config.mailActor,
    mailPeers: config.mailPeers,
    pairingDir: config.pairingDir,
    deviceAddress: config.deviceAddress,
    chatNoTokenWeb: config.chatNoTokenWeb,
    attachments: config.attachments,
    meshUrl: config.meshUrl,
    meshIdentityUrl: config.meshIdentityUrl,
    meshAgent: config.meshAgent,
    workspaceLayouts: config.workspaceLayouts,
    // Every accepted pull-request URL is built from the repository allowlist.
    pullRequestPatterns: config.repositories.map(
      (repository) => new RegExp(`^https://github\\.com/${repository.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/pull/[0-9]+$`, 'i'),
    ),
  };
}

// --- sanitising -----------------------------------------------------------

function labelFor(value, allowed, neutral) {
  if (typeof value !== 'string') return neutral;
  const match = allowed.get(value.toLowerCase());
  return match === undefined ? neutral : match;
}

function safeEvent(event, config) {
  const parsedTs = typeof event.ts === 'string' ? Date.parse(event.ts) : NaN;
  return {
    ts: Number.isFinite(parsedTs) ? new Date(parsedTs).toISOString() : null,
    type: typeof event.type === 'string' && config.eventTypes.has(event.type) ? event.type : NEUTRAL.eventType,
    agent: labelFor(event.agent_id, config.agents, NEUTRAL.agent),
    project: labelFor(event.project, config.projects, NEUTRAL.project),
  };
}

function safeReason(value, config) {
  if (typeof value !== 'string') return NEUTRAL.reason;
  const matched = config.blockedReasons.find(({ regex }) => regex.test(value));
  return matched ? matched.label : NEUTRAL.reason;
}

function safePrUrl(value, config) {
  if (typeof value !== 'string') return null;
  return config.pullRequestPatterns.some((pattern) => pattern.test(value)) ? value : null;
}

// A works page is a keyset window ordered by (instant, issue, rowid): the
// instant is the numeric julianday of updated_at, so mixed offsets compare as
// times rather than as text, rows without a timestamp (or with an unparseable
// one) sort last, and rowid makes the key unique because an issue number
// repeats across repositories. The cursor is an ordering position, not a
// snapshot: rows inserted or moved ahead can be missed, and already returned
// rows moved behind can repeat. One extra row reveals whether a next page exists.
const WORKS_COLUMNS =
  'SELECT rowid AS work_rowid, repo, state, blocked_reason, pr_url, updated_at,' +
  ' julianday(updated_at) AS updated_jd,' +
  // An issue that is not a positive integer within the exactly representable
  // range sorts as 0, so every row has a comparable key and one odd row can
  // neither end the paging nor make the read fail on an out-of-range integer.
  " CASE WHEN typeof(issue) = 'integer' AND issue BETWEEN 1 AND 9007199254740991" +
  ' THEN issue ELSE 0 END AS sort_issue FROM works';
// Keep rowids exactly representable in the existing numeric cursor. Filtering
// before LIMIT prevents a single unsafe value from making the page unavailable.
const WORKS_ELIGIBLE =
  "WHERE state = 'blocked' AND rowid BETWEEN -9007199254740991 AND 9007199254740991";
const WORKS_ORDER =
  'ORDER BY (updated_jd IS NULL), updated_jd DESC, sort_issue DESC, rowid DESC';

// Rows strictly after the cursor row in WORKS_ORDER. Rows without a usable
// instant come last, so every one of them is reachable once the cursor instant
// is set. Parameters are bound in WORKS_ORDER order.
function worksAfterCursor(after) {
  if (after.instant === null) {
    return {
      where: 'updated_jd IS NULL AND (sort_issue < ? OR (sort_issue = ? AND rowid < ?))',
      params: [after.issue, after.issue, after.rowid],
    };
  }
  return {
    where:
      '((updated_jd IS NOT NULL AND (updated_jd < ? OR (updated_jd = ? AND (sort_issue < ?' +
      ' OR (sort_issue = ? AND rowid < ?))))) OR updated_jd IS NULL)',
    params: [after.instant, after.instant, after.issue, after.issue, after.rowid],
  };
}

function readWorks(dbPath, config, { limit, after }) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const condition = after ? worksAfterCursor(after) : null;
    const statement = condition
      ? db.prepare(`${WORKS_COLUMNS} ${WORKS_ELIGIBLE} AND ${condition.where} ${WORKS_ORDER} LIMIT ?`)
      : db.prepare(`${WORKS_COLUMNS} ${WORKS_ELIGIBLE} ${WORKS_ORDER} LIMIT ?`);
    const rows = condition
      ? statement.all(...condition.params, limit + 1)
      : statement.all(limit + 1);
    const visible = rows.slice(0, limit);
    const works = visible.map((row) => {
      // Render the same SQLite instant used for ordering. The Julian-day
      // conversion also produces valid extended ISO years via toISOString().
      const updatedMs = typeof row.updated_at !== 'string'
        ? NaN
        : Number.isFinite(row.updated_jd)
          ? Math.round((row.updated_jd - 2440587.5) * 86_400_000)
          : Date.parse(row.updated_at);
      return {
        repository: labelFor(row.repo, config.repositoryLabels, NEUTRAL.repository),
        issue: row.sort_issue > 0 ? row.sort_issue : null,
        state: 'blocked',
        reason: safeReason(row.blocked_reason, config),
        pr_url: safePrUrl(row.pr_url, config),
        updated_at: Number.isFinite(updatedMs) ? new Date(updatedMs).toISOString() : null,
      };
    });
    const last = visible[visible.length - 1];
    // The cursor must be a usable keyset: a row whose ordering values cannot be
    // compared ends the page rather than producing a cursor that the next
    // request would reject.
    const usable =
      last !== undefined &&
      Number.isSafeInteger(last.sort_issue) &&
      Number.isSafeInteger(last.work_rowid) &&
      (last.updated_jd === null || Number.isFinite(last.updated_jd));
    return {
      works,
      next: rows.length > limit && usable
        ? { instant: last.updated_jd ?? null, issue: last.sort_issue, rowid: last.work_rowid }
        : null,
    };
  } finally {
    db.close();
  }
}

// The overview describes records in the work database, not live workers.
// Filter repository and state before the cap so out-of-scope records cannot
// hide configured work; retain an extra row to disclose an incomplete sample.
const OVERVIEW_LIMIT = 1000;
function readWorkOverview(dbPath, config) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const repositories = [...config.repositoryLabels.keys()];
    if (repositories.length === 0) return { works: [], truncated: false };
    const placeholders = repositories.map(() => '?').join(',');
    const rows = db.prepare(
      'SELECT repo, issue, state, julianday(updated_at) AS updated_jd FROM works' +
      " WHERE typeof(repo) = 'text' AND lower(repo) IN (" + placeholders + ')' +
      " AND state IN ('queued', 'running', 'checkpointed', 'in-review', 'revising', 'blocked')" +
      " AND typeof(issue) = 'integer' AND issue BETWEEN 1 AND 9007199254740991" +
      ' ORDER BY julianday(updated_at) DESC, rowid DESC LIMIT ?',
    ).all(...repositories, OVERVIEW_LIMIT + 1);
    return {
      works: rows.slice(0, OVERVIEW_LIMIT).map(row => {
        const updatedMs = row.updated_jd === null ? NaN : Math.round((row.updated_jd - 2440587.5) * 86400000);
        const updated = new Date(updatedMs);
        return {
          repository: config.repositoryLabels.get(row.repo.toLowerCase()),
          issue: row.issue,
          state: row.state,
          updated_at: Number.isFinite(updated.getTime()) ? updated.toISOString() : null,
        };
      }),
      truncated: rows.length > OVERVIEW_LIMIT,
    };
  } finally {
    db.close();
  }
}

// --- workload view --------------------------------------------------------

// Read-only view of work_orders. Open work (claimed, open, waiting) sorts
// before finished work, and are never cut by the limit; only finished rows are.
// An out-of-allowlist repository keeps its row but is withheld by name and link.
const WORK_ORDERS_LIMIT = 200;
const WORK_ORDER_OPEN_STATES = ['claimed', 'open', 'waiting'];
function isoFromText(value) {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}
function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}
function readWorkOrders(dbPath, config) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const columns = 'SELECT order_id, kind, repo, issue, pr_number, assignee, state, review_round, claimed_at, updated_at FROM work_orders';
    // Every open row is returned. Finished rows fill what is left of the limit.
    const openRows = db.prepare(
      columns + " WHERE state IN ('claimed', 'open', 'waiting') ORDER BY CASE state WHEN 'claimed' THEN 0 WHEN 'open' THEN 1 ELSE 2 END, julianday(updated_at) DESC, rowid DESC",
    ).all();
    const room = Math.max(0, WORK_ORDERS_LIMIT - openRows.length);
    const doneRows = db.prepare(
      columns + " WHERE state IS NULL OR state NOT IN ('claimed', 'open', 'waiting') ORDER BY julianday(updated_at) DESC, rowid DESC LIMIT ?",
    ).all(room + 1);
    const rows = [...openRows, ...doneRows.slice(0, room)];
    // Open rows are never cut, so only withheld finished rows make the page incomplete.
    const truncated = doneRows.length > room;
    return {
      orders: rows.map((row) => {
        const repository = typeof row.repo === 'string' ? config.repositoryLabels.get(row.repo.toLowerCase()) : undefined;
        const pr = positiveInteger(row.pr_number);
        const safeRepo = repository !== undefined && !repository.split('/').some((s) => s === '.' || s === '..');
        return {
          order_id: String(row.order_id),
          kind: typeof row.kind === 'string' ? row.kind : null,
          repository: repository ?? null,
          repository_withheld: repository === undefined,
          issue: positiveInteger(row.issue),
          pull_request: pr,
          pull_request_url: pr !== null && safeRepo ? `https://github.com/${repository}/pull/${pr}` : null,
          assignee: typeof row.assignee === 'string' && row.assignee !== '' ? row.assignee : null,
          state: typeof row.state === 'string' ? row.state : 'unknown',
          open: WORK_ORDER_OPEN_STATES.includes(row.state),
          review_round: Number.isSafeInteger(row.review_round) ? row.review_round : null,
          claimed_at: isoFromText(row.claimed_at),
          updated_at: isoFromText(row.updated_at),
        };
      }),
      truncated,
      limit: WORK_ORDERS_LIMIT,
    };
  } finally {
    db.close();
  }
}

// --- needs-the-owner queue ------------------------------------------------

const QUEUE_LIMIT = 100;
const DEFERRED_CATEGORIES = [
  { id: 'pending-approvals', label: 'Pending intent approvals' },
  { id: 'pending-confirmations', label: 'Pending confirmations' },
  { id: 'pending-escalations', label: 'Pending escalations' },
  { id: 'provider-quota', label: 'Provider quota near a ceiling' },
  { id: 'unreachable-machines', label: 'Unreachable machines' },
];

// A local mtime is only a signal of activity, never proof of source sync. If a
// WAL exists, it may have changed while the main database file remained old.
function localFilesAreOld(dbPath, thresholdMs) {
  try {
    if (statSync(dbPath).mtimeMs >= thresholdMs) return false;
    try {
      if (statSync(`${dbPath}-wal`).mtimeMs >= thresholdMs) return false;
    } catch (error) {
      if (error?.code !== 'ENOENT') return false;
    }
    return true;
  } catch {
    return false;
  }
}

function queueLink(row, repository, config) {
  // Config is trusted as an allowlist, but a dot segment would be normalized
  // by a browser and would no longer name the configured repository.
  if (repository.split('/').some((segment) => segment === '.' || segment === '..')) return null;
  const prUrl = safePrUrl(row.pr_url, config);
  const prefix = `https://github.com/${repository}/pull/`;
  if (prUrl && prUrl.toLowerCase().startsWith(prefix.toLowerCase()) && /^[1-9][0-9]*$/.test(prUrl.slice(prefix.length))) {
    return { href: prUrl, label: 'Pull request', kind: 'pull-request' };
  }
  return { href: `https://github.com/${repository}/issues/${row.safe_issue}`, label: 'Issue', kind: 'issue' };
}

function queueItem(row, repository, config, nowMs) {
  // Use SQLite's interpretation for both ordering and display. Date.parse on
  // an offsetless string uses the host timezone and can invert the order.
  const candidateMs = row.updated_jd === null ? NaN : Math.round((row.updated_jd - 2440587.5) * 86400000);
  const observedMs = Number.isFinite(candidateMs) && candidateMs <= nowMs ? candidateMs : null;
  const ageSeconds = observedMs === null ? null : Math.floor((nowMs - observedMs) / 1000);
  return {
    // Rowid distinguishes rows even when repository/issue are duplicated.
    // It can change after VACUUM, rebuilding, or delete and reinsertion.
    id: `works:${row.row_key}`,
    source: 'works',
    category: 'blocked-work',
    repository,
    issue: row.safe_issue,
    description: safeReason(row.blocked_reason, config).slice(0, 160),
    observed_at: observedMs === null ? null : new Date(observedMs).toISOString(),
    age_seconds: ageSeconds,
    age_meaning: 'source-updated',
    first_seen: null,
    provenance: 'ownerActionable rule on works.blocked_reason',
    link: queueLink(row, repository, config),
    stale: ageSeconds === null || ageSeconds > config.queueStaleAfterSeconds,
  };
}

function readQueueCategory(dbPath, config, nowMs) {
  const base = {
    id: 'blocked-work',
    label: 'Blocked work',
    source: 'works',
    resolved_when: 'source state, rule or repository selection changes',
    limit: QUEUE_LIMIT,
  };
  const empty = (status, configured) => ({
    ...base, status, rule_configured: configured, complete: false, truncated: false, stale_items: 0, items: [],
  });
  if (config.ownerActionable.length === 0) return empty('rule-missing', false);
  if (!dbPath) return empty('unavailable', true);

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    // Both the freshness signal and matching rows come from one snapshot.
    db.exec('BEGIN');
    const nowJd = nowMs / 86400000 + 2440587.5;
    const timing = db.prepare(
      'SELECT COUNT(*) AS total, MAX(julianday(updated_at)) AS latest,' +
      ' SUM(CASE WHEN julianday(updated_at) IS NULL OR julianday(updated_at) > ? THEN 1 ELSE 0 END) AS unknown' +
      ' FROM works',
    ).get(nowJd);
    const statement = db.prepare(
      'SELECT CAST(rowid AS TEXT) AS row_key, repo, blocked_reason, pr_url, julianday(updated_at) AS updated_jd,' +
      " CASE WHEN typeof(issue) = 'integer' AND issue BETWEEN 1 AND 9007199254740991 THEN issue ELSE NULL END AS safe_issue" +
      " FROM works WHERE state = 'blocked'" +
      ' ORDER BY CASE WHEN julianday(updated_at) IS NULL OR julianday(updated_at) > ? THEN 0 ELSE 1 END,' +
      ' julianday(updated_at), rowid',
    );
    const items = [];
    let truncated = false;
    for (const row of statement.iterate(nowJd)) {
      const repository = typeof row.repo === 'string' ? config.repositoryLabels.get(row.repo.toLowerCase()) : undefined;
      if (repository === undefined || row.safe_issue === null || typeof row.blocked_reason !== 'string') continue;
      if (!config.ownerActionable.some((regex) => regex.test(row.blocked_reason))) continue;
      if (items.length === QUEUE_LIMIT) {
        truncated = true;
        break;
      }
      items.push(queueItem(row, repository, config, nowMs));
    }
    db.exec('COMMIT');
    const thresholdMs = nowMs - config.queueStaleAfterSeconds * 1000;
    const latestMs = timing.latest === null ? NaN : Math.round((timing.latest - 2440587.5) * 86400000);
    const stale = timing.total > 0 && timing.unknown === 0 && Number.isFinite(latestMs) &&
      latestMs < thresholdMs && localFilesAreOld(dbPath, thresholdMs);
    // There is no upstream freshness checkpoint. Even recent local activity is
    // insufficient to claim the list is complete or the source is current.
    return {
      ...base,
      status: stale ? 'stale' : 'unknown',
      rule_configured: true,
      complete: false,
      truncated,
      stale_items: items.filter((item) => item.stale).length,
      items,
    };
  } catch {
    return empty('unavailable', true);
  } finally {
    db?.close();
  }
}

// --- HTTP -----------------------------------------------------------------

function respond(res, status, type, body, extra = {}) {
  res.writeHead(status, { 'Content-Type': type, ...SECURITY_HEADERS, ...extra });
  res.end(body);
}

function json(res, status, value, extra) {
  respond(res, status, 'application/json; charset=utf-8', JSON.stringify(value), extra);
}

function pageParameter(searchParams, defaultLimit = '60') {
  const limitText = searchParams.get('limit') ?? defaultLimit;
  const cursor = searchParams.get('cursor');
  if (!PAGE_LIMIT_PATTERN.test(limitText)) return { error: true };
  if (cursor !== null && (cursor.length > 512 || !CURSOR_PATTERN.test(cursor))) return { error: true };
  return { limit: Number(limitText), cursor };
}

// An attachment upload is the raw file: its own limit, apart from the 32 KiB
// message body. The check on Content-Length refuses early; the running count
// refuses a body that lies about it.
function readAttachmentBytes(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      reject(new DashboardMailError(413, 'Attachment is too large', 'attachment-too-large'));
      return;
    }
    let size = 0;
    let settled = false;
    const chunks = [];
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        settled = true;
        chunks.length = 0;
        req.pause();
        reject(new DashboardMailError(413, 'Attachment is too large', 'attachment-too-large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', () => {
      if (settled) return;
      settled = true;
      reject(new DashboardMailError(400, 'Invalid request', 'invalid-request'));
    });
  });
}

// Headers for a served attachment. Images show inline; PDF and text download.
// Nothing a file holds can run: nosniff, no script, and a sandboxed policy.
function attachmentHeaders(meta) {
  const inline = meta.type.startsWith('image/');
  const fallback = meta.name.replace(/[^A-Za-z0-9._ -]/g, '_');
  return {
    'Content-Type': meta.type === 'text/plain' ? 'text/plain; charset=utf-8' : meta.type,
    'Content-Length': String(meta.size),
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(meta.name)}`,
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cache-Control': 'private, no-store',
  };
}

function readMailBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    const chunks = [];
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_MAIL_BODY_BYTES) {
        settled = true;
        chunks.length = 0;
        req.pause();
        reject(new DashboardMailError(413, 'Request body too large', 'payload-too-large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', () => {
      if (settled) return;
      settled = true;
      reject(new DashboardMailError(400, 'Invalid request', 'invalid-request'));
    });
  });
}

// The cursor carries only the ordering values of the last row shown, never a
// repository name, so a name that is neutralised in the payload is not leaked
// through the opaque cursor either.
function encodeWorksCursor(key) {
  return Buffer.from(
    JSON.stringify({ instant: key.instant, issue: key.issue, rowid: key.rowid }),
  ).toString('base64url');
}

function readWorksCursor(cursor) {
  if (cursor === null) return null;
  let decoded;
  try {
    decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
  if (!decoded || typeof decoded !== 'object') return undefined;
  const instant = decoded.instant;
  if (instant !== null && (typeof instant !== 'number' || !Number.isFinite(instant))) return undefined;
  if (!Number.isSafeInteger(decoded.issue) || !Number.isSafeInteger(decoded.rowid)) return undefined;
  return { instant, issue: decoded.issue, rowid: decoded.rowid };
}

// An Origin is a different origin when scheme, host or port differ, even on
// loopback: `Host: localhost:7000` with `Origin: http://127.0.0.1:7000` is not
// the same origin. Compare the normalised scheme+host+port of both sides.
function originOf(host) {
  return `http://${host.toLowerCase()}`;
}
function normalizedOrigin(value) {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function parseStrictOrigin(value) {
  if (typeof value !== 'string' || value === '' || /\s/.test(value)) return null;
  if (!/^(https?):\/\/([^/?#@\\]+)$/.test(value)) return null;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || parsed.username !== '' || parsed.password !== ''
    || parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '' || parsed.hostname === '') {
    return null;
  }
  return parsed;
}

function originHostMatches(originUrl, host) {
  if (!originUrl || typeof host !== 'string' || host === '') return false;
  try {
    return new URL(`${originUrl.protocol}//${host.toLowerCase()}`).host === originUrl.host;
  } catch {
    return false;
  }
}

function parseSessionCookieHeader(cookieHeader) {
  if (typeof cookieHeader !== 'string' || cookieHeader === '') return { state: 'missing' };
  const matches = [];
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (trimmed === '') continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const name = trimmed.slice(0, eq).trim();
    if (name === SESSION_COOKIE_NAME) {
      matches.push(trimmed.slice(eq + 1).trim());
    }
  }
  if (matches.length === 0) return { state: 'missing' };
  if (matches.length > 1) return { state: 'duplicate' };
  if (matches[0] === '') return { state: 'missing' };
  return { state: 'present', value: matches[0] };
}

function buildSessionCookie(value, { maxAge, secure }) {
  const parts = [
    `${SESSION_COOKIE_NAME}=${value}`,
    'HttpOnly',
    'SameSite=Strict',
    'Path=/',
    `Max-Age=${maxAge}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

// timingSafeEqual throws ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH when the two
// buffers differ in length, and a caller-supplied value may be any length, so
// the length is compared first. A mismatch is a failed comparison, never an
// exception: callers turn that into 400/401 instead of an unhandled 500.
function constantTimeEquals(given, expected) {
  if (given.length !== expected.length) return false;
  return timingSafeEqual(given, expected);
}

function tokenMatches(header, token) {
  if (typeof header !== 'string' || typeof token !== 'string' || token === '') return false;
  const match = /^Bearer ([^\s]+)$/.exec(header);
  if (!match) return false;
  return constantTimeEquals(Buffer.from(match[1]), Buffer.from(token));
}

function localReasonix({ port, runtimeId, tokenFile }, dashboardToken, now) {
  if (typeof port !== 'string' || !/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) {
    fail('Invalid local runtime port');
  }
  if (!runtimeId || !tokenFile || !dashboardToken) fail('Incomplete runtime configuration');
  const token = readTokenFile(tokenFile);
  if (token === dashboardToken) fail('Use separate runtime and dashboard tokens');
  const baseUrl = 'http://127.0.0.1:' + port;
  const origin = new URL(baseUrl).origin;
  return createReasonixLiveSessionSource({
    baseUrl, runtimeId, now: () => new Date(now()),
    client(url, { signal }) {
      if (new URL(url).origin !== origin) throw new Error('Unexpected runtime origin');
      return fetch(url, { method: 'GET', redirect: 'error', signal,
        headers: { Authorization: 'Bearer ' + token } });
    },
  });
}

export function createDashboardServer(options = {}) {
  const {
    config: rawConfig,
    configPath,
    dbPath,
    eventsDir,
    githubRunner,
    assignmentsDir,
    assignmentIdentities,
    staleAfterSeconds,
    sessionSource: injectedSource,
    agentSources: injectedAgentSources,
    agentRuntimeUrl,
    agentRegistryPath,
    agentRegistrySocket,
    escalationSources: injectedEscalationSources,
    escalationSourceUrl,
    escalationFilePath,
    sessionStaleAfterSeconds: injectedStale,
    transportAdapter = null,
    transportStateDir,
    transportCommands: injectedTransportCommands,
    changesWorkspace,
    changesRunGit,
    transcriptSource,
    transcriptMapping,
    meshTransport = null,
    meshUrl,
    meshIdentityUrl,
    meshAgent,
    now,
  } = options;
  const config = compileConfig(configPath ? loadConfigFile(configPath) : rawConfig);
  const laneLogPath = options.laneLogPath ?? process.env.GHUB_LANE_LOG
    ?? (dbPath ? join(dirname(dbPath), 'logs', 'server.log') : undefined);
  const laneProviders = laneLogPath ? createLaneProviderSource(laneLogPath) : null;
  const forgeUrl = options.forgeUrl ?? process.env.GHUB_FORGE_URL ?? null;
  const meshActivityDb = options.meshActivityDb ?? process.env.GHUB_MESH_DB ?? null;

  const envAllowedHosts = process.env.GHUB_DASHBOARD_ALLOWED_HOSTS;
  const resolvedAllowedHosts = options.allowedHosts !== undefined
    ? allowedHostsList(options.allowedHosts)
    : config.allowedHosts.length > 0
      ? config.allowedHosts
      : (envAllowedHosts !== undefined && envAllowedHosts !== ''
        ? allowedHostsList(envAllowedHosts.split(','))
        : []);

  const envAllowedOrigins = process.env.GHUB_DASHBOARD_ALLOWED_ORIGINS;
  const resolvedAllowedOrigins = options.allowedOrigins !== undefined
    ? allowedOriginsList(options.allowedOrigins)
    : config.allowedOrigins.length > 0
      ? config.allowedOrigins
      : (envAllowedOrigins !== undefined && envAllowedOrigins !== ''
        ? allowedOriginsList(envAllowedOrigins.split(','))
        : []);

  const envBindHost = process.env.GHUB_DASHBOARD_BIND;
  const resolvedBindHost = options.bindHost !== undefined
    ? validateBindHost(options.bindHost)
    : config.bindHost !== DEFAULT_BIND_HOST
      ? config.bindHost
      : (envBindHost !== undefined && envBindHost !== ''
        ? validateBindHost(envBindHost)
        : DEFAULT_BIND_HOST);

  const envTokenFile = process.env.GHUB_DASHBOARD_TOKEN_FILE;
  const resolvedTokenFile = options.tokenFile !== undefined
    ? validateTokenFilePath(options.tokenFile)
    : config.tokenFile !== undefined
      ? config.tokenFile
      : (envTokenFile !== undefined && envTokenFile !== ''
        ? validateTokenFilePath(envTokenFile)
        : undefined);

  const resolvedSessionTtlSeconds = options.sessionTtlSeconds !== undefined
    ? validateSessionTtlSeconds(options.sessionTtlSeconds)
    : config.sessionTtlSeconds;

  const resolvedSecureCookies = options.secureCookies !== undefined
    ? validateSecureCookies(options.secureCookies)
    : config.secureCookies;

  const envMailDir = process.env.GHUB_MAIL_DIR;
  const resolvedMailDir = options.mailDir !== undefined
    ? (options.mailDir === null ? undefined : validateOptionalNonEmptyString(options.mailDir, 'mailDir'))
    : config.mailDir !== undefined
      ? config.mailDir
      : (envMailDir !== undefined && envMailDir !== ''
        ? validateOptionalNonEmptyString(envMailDir, 'mailDir')
        : undefined);

  const envMailActor = process.env.GHUB_MAIL_ACTOR;
  const resolvedMailActor = options.mailActor !== undefined
    ? validateOptionalNonEmptyString(options.mailActor, 'mailActor')
    : config.mailActor !== undefined
      ? config.mailActor
      : (envMailActor !== undefined && envMailActor !== ''
        ? validateOptionalNonEmptyString(envMailActor, 'mailActor')
        : 'owner');

  const envMailPeers = process.env.GHUB_MAIL_PEERS;
  const resolvedMailPeers = options.mailPeers !== undefined
    ? stringList(options.mailPeers, 'mailPeers')
    : config.mailPeers.length > 0
      ? config.mailPeers
      : (envMailPeers !== undefined && envMailPeers !== ''
        ? stringList(envMailPeers.split(',').map((entry) => entry.trim()).filter(Boolean), 'mailPeers')
        : []);

  const envPairingDir = process.env.GHUB_PAIRING_DIR;
  const resolvedPairingDir = options.pairingDir !== undefined
    ? (options.pairingDir === null ? undefined : validateOptionalNonEmptyString(options.pairingDir, 'pairingDir'))
    : config.pairingDir !== undefined
      ? config.pairingDir
      : (envPairingDir !== undefined && envPairingDir !== ''
        ? validateOptionalNonEmptyString(envPairingDir, 'pairingDir')
        : (resolvedMailDir === undefined ? undefined : join(resolvedMailDir, 'pairing')));

  const resolvedChatNoTokenWeb = options.chatNoTokenWeb !== undefined
    ? validateBooleanOption(options.chatNoTokenWeb, 'chatNoTokenWeb')
    : config.chatNoTokenWeb;

  // Colony Mesh transport (#236). Off unless a transport is injected or a Mesh
  // gateway/identity URL is configured: the hub only joins the Mesh under its
  // own registered identity when the operator has said where the Mesh is.
  const envMeshUrl = process.env.GHUB_MESH_URL;
  const resolvedMeshUrl = meshUrl !== undefined
    ? validateOptionalNonEmptyString(meshUrl, 'meshUrl')
    : config.meshUrl !== undefined
      ? config.meshUrl
      : (envMeshUrl !== undefined && envMeshUrl !== '' ? envMeshUrl : undefined);
  const envMeshIdentityUrl = process.env.GHUB_MESH_IDENTITY_URL;
  const resolvedMeshIdentityUrl = meshIdentityUrl !== undefined
    ? validateOptionalNonEmptyString(meshIdentityUrl, 'meshIdentityUrl')
    : config.meshIdentityUrl !== undefined
      ? config.meshIdentityUrl
      : (envMeshIdentityUrl !== undefined && envMeshIdentityUrl !== '' ? envMeshIdentityUrl : undefined);
  const envMeshAgent = process.env.GHUB_MESH_AGENT;
  const resolvedMeshAgent = meshAgent !== undefined
    ? validateOptionalNonEmptyString(meshAgent, 'meshAgent')
    : config.meshAgent !== undefined
      ? config.meshAgent
      : (envMeshAgent !== undefined && envMeshAgent !== ''
        ? validateOptionalNonEmptyString(envMeshAgent, 'meshAgent')
        : 'garden-hub');
  const resolvedMeshTransport = meshTransport !== null && meshTransport !== undefined
    ? meshTransport
    : (resolvedMeshUrl === undefined && resolvedMeshIdentityUrl === undefined
      ? null
      : createMeshTransport({
          ...(resolvedMeshIdentityUrl === undefined ? {} : { identityUrl: resolvedMeshIdentityUrl }),
          ...(resolvedMeshUrl === undefined ? {} : { meshUrl: resolvedMeshUrl }),
          agent: resolvedMeshAgent,
          harness: resolvedMeshAgent,
          cwd: process.env.GHUB_MESH_IDENTITY_CWD || process.cwd(),
        }));

  if (!isLoopbackBindHost(resolvedBindHost) && resolvedAllowedHosts.length === 0) {
    fail('non-loopback bindHost requires allowedHosts');
  }

  const remoteAuthEnabled = resolvedAllowedHosts.length > 0
    || resolvedAllowedOrigins.length > 0
    || !isLoopbackBindHost(resolvedBindHost);

  // Credential precedence: options.sessionToken > tokenFile > GHUB_DASHBOARD_TOKEN.
  let sessionToken;
  if (typeof options.sessionToken === 'string' && options.sessionToken !== '') {
    sessionToken = options.sessionToken;
  } else if (resolvedTokenFile !== undefined) {
    sessionToken = readTokenFile(resolvedTokenFile);
  } else if (typeof process.env.GHUB_DASHBOARD_TOKEN === 'string' && process.env.GHUB_DASHBOARD_TOKEN !== '') {
    sessionToken = process.env.GHUB_DASHBOARD_TOKEN;
  } else {
    sessionToken = undefined;
  }

  if (remoteAuthEnabled && (typeof sessionToken !== 'string' || sessionToken === '' || /\s/.test(sessionToken))) {
    fail('remote access requires a valid session token or tokenFile');
  }

  const transportToken = options.transportToken !== undefined ? options.transportToken : sessionToken;
  const allowedHostSet = new Set(resolvedAllowedHosts);
  const allowedOriginSet = new Set(resolvedAllowedOrigins);
  const allowedOriginHostSet = new Set(resolvedAllowedOrigins.map((entry) => new URL(entry).host.toLowerCase()));

  const store = eventsDir ?? storeDir();
  const github = createGithubReader({ repositories: config.repositories, run: githubRunner, approvalLabels: config.approvalLabels, intentPath: config.intentPath });
  // Off unless the operator turns it on. This is the one route that writes to GitHub.
  const approver = config.approveFromDashboard && config.approvalLabels !== null
    ? createGithubApprover({ repositories: config.repositories, labels: config.approvalLabels, request: options.approveRequest })
    : null;
  const clock = typeof now === 'function' ? now : () => new Date();
  // The layout workspace is the one named out of band for the changes view, never a request value.
  const layoutWorkspace = typeof changesWorkspace === 'string' ? changesWorkspace : undefined;
  const layouts = config.workspaceLayouts
    ? createLayoutStore({ filePath: config.workspaceLayouts.file, workspace: layoutWorkspace, grantedSources: config.workspaceLayouts.sources, clock })
    : null;
  if (injectedSource != null && options.sessionSources != null) {
    throw new TypeError('Choose either sessionSource or sessionSources');
  }
  if (options.reasonix != null && (injectedSource != null || options.sessionSources != null)) {
    fail('Runtime configuration conflicts with injected sources');
  }
  const eventLog = () => createEventLogSessionSource({ dir: store, now: clock });
  // What the configured CLI agents last said about themselves. null when the
  // event store cannot be read, so the page does not take it for silence.
  const cliReports = () => {
    try {
      const { events } = pageEvents(store, { limit: 100, maxBytes: 262144 });
      return latestReports(events, config.cliAgents, { now: clock() });
    } catch {
      return null;
    }
  };
  const sources = options.reasonix == null ? options.sessionSources
    : [eventLog(), localReasonix(options.reasonix, sessionToken, clock)];
  const sessionSource = injectedSource ?? (sources == null ? eventLog() : createCompositeSessionSource(sources));
  // Agent sources are read-only and opt-in: an unset address or path means the
  // source is not asked, and the page then says no source is configured.
  const agentSources = injectedAgentSources ?? [
    ...(agentRuntimeUrl ? [createAgentRuntimeSource({ baseUrl: agentRuntimeUrl, now: clock })] : []),
    ...(agentRegistrySocket ? [createAgentMeshRegistrySource({ socketPath: agentRegistrySocket, now: clock })]
      : agentRegistryPath ? [createAgentRegistrySource({ path: agentRegistryPath, now: clock })] : []),
  ];
  const escalationSources = injectedEscalationSources ?? [
    ...(escalationSourceUrl ? [createEscalationHttpSource({ url: escalationSourceUrl })] : []),
    ...(escalationFilePath ? [createEscalationFileSource({ path: escalationFilePath })] : []),
  ];
  const sessionStale = injectedStale ?? config.sessionStaleAfterSeconds;
  const assignments = createAssignmentApi({
    stateRoot: assignmentsDir,
    identities: assignmentIdentities,
    ...(staleAfterSeconds === undefined ? {} : { staleAfterSeconds }),
    ...(now === undefined ? {} : { now }),
  });
  // The transport host (issue #23) shares the dashboard bearer token. Without
  // a state directory, a token, or an adapter it refuses every write; command
  // types stay disabled until the operator enables them in configuration.
  const transportHost = createTransportHost({
    stateRoot: transportStateDir,
    token: transportToken,
    enabledCommands: injectedTransportCommands ?? config.transportCommands,
    adapter: transportAdapter,
    ...(now === undefined ? {} : { now }),
  });

  // Device pairing (#236). Off unless a store directory is configured; the
  // code is single use and expires after ten minutes, the hub keeps only
  // digests, and each device can be revoked.
  const pairing = resolvedPairingDir === undefined
    ? null
    : createPairingStore({ dir: resolvedPairingDir, ...(now === undefined ? {} : { now }) });

  // Agents and lane workers the dashboard's status view already observes. The
  // mail service only reads their ids, so a message can be addressed to any of
  // them from the same view that shows their status. The last /api/agents
  // answer is remembered here, so no extra read is issued for chat.
  let lastAgentRecipients = [];
  const mailRecipients = () => {
    const seen = [];
    const add = (id, extra = {}) => {
      if (typeof id !== 'string' || id === '' || id === resolvedMailActor) return;
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) || id.includes('..')) return;
      if (seen.some((entry) => entry.id === id)) return;
      seen.push({ id, name: extra.name || id, ...extra });
    };
    for (const entry of lastAgentRecipients) add(entry.id, entry);
    for (const name of config.agents.values()) add(name, { kind: 'agent' });
    for (const name of config.workers) add(name, { kind: 'worker' });
    for (const name of config.reviewers) add(name, { kind: 'worker' });
    for (const [name, original] of config.harnesses) add(original, { kind: 'agent', harness: name });
    return seen;
  };

  const resolvedAttachmentLimits = options.attachments !== undefined
    ? attachmentLimits(options.attachments)
    : config.attachments;

  const dashboardMail = createDashboardMail({
    mailDir: resolvedMailDir,
    attachmentLimits: resolvedAttachmentLimits,
    actor: resolvedMailActor,
    peers: resolvedMailPeers,
    transportHost,
    recipientProvider: mailRecipients,
    recipientAddresses: config.cliAgents.map((agent) => agent.registration),
    ...(resolvedMeshTransport === null ? {} : { meshTransport: resolvedMeshTransport }),
    ...(now === undefined ? {} : { now }),
  });

  // Chat rooms (#334): fixed members and one shared timeline over the same mail
  // service, so every delivery uses the existing send path.
  const roomService = dashboardMail.configured
    ? createRoomService({ dir: join(resolvedMailDir, 'rooms'), mail: dashboardMail, ...(now === undefined ? {} : { now }) })
    : null;
  if (roomService !== null && typeof dashboardMail.onMeshSynced === 'function') {
    dashboardMail.onMeshSynced(() => roomService.sweep());
  }

  // Per-server HMAC-SHA256 key and bounded session tables.
  const sessionSigningKey = randomBytes(32);
  const activeSessions = new Map();
  const revokedSessions = new Set();

  function signSessionPayload(payload) {
    return createHmac('sha256', sessionSigningKey).update(payload).digest('base64url');
  }

  function isSecureCookieRequest(req) {
    return Boolean(resolvedSecureCookies || req.socket?.encrypted);
  }

  function isAllowedHost(host) {
    if (typeof host !== 'string' || host === '') return false;
    if (!remoteAuthEnabled) return HOST_PATTERN.test(host);
    const lower = host.toLowerCase();
    if (allowedHostSet.size > 0) return allowedHostSet.has(lower);
    return allowedOriginHostSet.has(lower) || HOST_PATTERN.test(host);
  }

  function isAllowedOrigin(origin, host, { requireHostMatch = false } = {}) {
    if (typeof origin !== 'string') return false;
    if (!remoteAuthEnabled) {
      if (!ORIGIN_PATTERN.test(origin)) return false;
      if (requireHostMatch) return normalizedOrigin(origin) === originOf(host);
      return true;
    }
    const parsed = parseStrictOrigin(origin);
    if (!parsed) return false;
    if (allowedOriginSet.size > 0 && !allowedOriginSet.has(parsed.origin)) return false;
    return originHostMatches(parsed, host);
  }

  function createSessionRecord() {
    const nowMs = clock().getTime();
    for (const [existingSid, record] of activeSessions) {
      if (nowMs >= record.expMs) activeSessions.delete(existingSid);
    }
    while (activeSessions.size >= MAX_ACTIVE_SESSIONS) {
      const oldest = activeSessions.keys().next().value;
      activeSessions.delete(oldest);
    }
    const sid = randomBytes(16).toString('base64url');
    const expSec = Math.floor(nowMs / 1000) + resolvedSessionTtlSeconds;
    const expMs = expSec * 1000;
    activeSessions.set(sid, { createdAtMs: nowMs, expMs });
    const payload = `${sid}.${expSec}`;
    const sig = signSessionPayload(payload);
    return {
      sid,
      cookieValue: `${payload}.${sig}`,
      expiresAt: new Date(expMs).toISOString(),
    };
  }

  function revokeSessionId(sid) {
    activeSessions.delete(sid);
    if (revokedSessions.has(sid)) return;
    while (revokedSessions.size >= MAX_REVOKED_SESSIONS) {
      const oldest = revokedSessions.keys().next().value;
      revokedSessions.delete(oldest);
    }
    revokedSessions.add(sid);
  }

  function verifySignedCookieValue(value) {
    const match = SESSION_COOKIE_PATTERN.exec(value);
    if (!match) return null;
    const [, sid, expText, sig] = match;
    const expectedSig = signSessionPayload(`${sid}.${expText}`);
    if (!constantTimeEquals(Buffer.from(sig), Buffer.from(expectedSig))) {
      return null;
    }
    const expSec = Number(expText);
    if (!Number.isSafeInteger(expSec)) return null;
    return { sid, expSec };
  }

  function verifySessionCookie(req) {
    const parsedCookie = parseSessionCookieHeader(req.headers.cookie);
    if (parsedCookie.state === 'missing') {
      return { ok: false, status: 401, error: 'Unauthorized', reason: 'missing-session' };
    }
    if (parsedCookie.state === 'duplicate') {
      return { ok: false, status: 400, error: 'Bad request', reason: 'tampered-session' };
    }
    const verified = verifySignedCookieValue(parsedCookie.value);
    if (!verified) {
      return { ok: false, status: 400, error: 'Bad request', reason: 'tampered-session' };
    }
    if (revokedSessions.has(verified.sid)) {
      return { ok: false, status: 410, error: 'Gone', reason: 'replayed-session' };
    }
    const nowMs = clock().getTime();
    if (nowMs >= verified.expSec * 1000) {
      activeSessions.delete(verified.sid);
      return { ok: false, status: 401, error: 'Unauthorized', reason: 'session-expired' };
    }
    const record = activeSessions.get(verified.sid);
    if (!record || nowMs >= record.expMs) {
      activeSessions.delete(verified.sid);
      return { ok: false, status: 401, error: 'Unauthorized', reason: 'session-expired' };
    }
    return { ok: true, sid: verified.sid, expiresAt: new Date(record.expMs).toISOString() };
  }

  async function handleSessionLogin(req, res, host, origin) {
    if (origin === undefined || !isAllowedOrigin(origin, host, { requireHostMatch: true })) {
      return json(res, 403, { error: 'Forbidden', reason: 'invalid-origin' });
    }
    if (typeof sessionToken !== 'string' || sessionToken === '') {
      return json(res, 503, { error: 'Authentication not configured' });
    }
    let bodyText;
    try {
      bodyText = await readTransportBody(req);
    } catch (error) {
      const status = error && typeof error.status === 'number' ? error.status : 400;
      return json(res, status, { error: status === 413 ? 'Request body too large' : 'Invalid request' });
    }
    let input;
    try {
      input = JSON.parse(bodyText);
    } catch {
      return json(res, 400, { error: 'Invalid request body' });
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return json(res, 400, { error: 'Invalid request body' });
    }
    if (typeof input.token !== 'string' || !tokenMatches(`Bearer ${input.token}`, sessionToken)) {
      return json(res, 401, { error: 'Unauthorized', reason: 'invalid-credentials' });
    }
    const created = createSessionRecord();
    const setCookie = buildSessionCookie(created.cookieValue, {
      maxAge: resolvedSessionTtlSeconds,
      secure: isSecureCookieRequest(req),
    });
    return json(res, 200, { authenticated: true, expires_at: created.expiresAt }, { 'Set-Cookie': setCookie });
  }

  function handleSessionStatus(req, res) {
    const cookieResult = verifySessionCookie(req);
    if (cookieResult.ok) {
      return json(res, 200, {
        authenticated: true,
        remote_auth: remoteAuthEnabled,
        expires_at: cookieResult.expiresAt,
      });
    }
    if (cookieResult.reason !== 'missing-session') {
      return json(res, cookieResult.status, {
        authenticated: false,
        error: cookieResult.error,
        reason: cookieResult.reason,
      });
    }
    if (tokenMatches(req.headers.authorization, sessionToken)) {
      return json(res, 200, {
        authenticated: true,
        remote_auth: remoteAuthEnabled,
        expires_at: null,
      });
    }
    return json(res, 401, {
      authenticated: false,
      error: 'Unauthorized',
      reason: 'missing-session',
    });
  }

  function handleSessionLogout(req, res, host, origin) {
    if (origin === undefined || !isAllowedOrigin(origin, host, { requireHostMatch: true })) {
      return json(res, 403, { error: 'Forbidden', reason: 'invalid-origin' });
    }
    const parsedCookie = parseSessionCookieHeader(req.headers.cookie);
    if (parsedCookie.state === 'present') {
      const verified = verifySignedCookieValue(parsedCookie.value);
      if (verified) {
        revokeSessionId(verified.sid);
      }
    }
    const clearCookie = buildSessionCookie('', {
      maxAge: 0,
      secure: isSecureCookieRequest(req),
    });
    return json(res, 200, { authenticated: false }, { 'Set-Cookie': clearCookie });
  }

  // One issue per request, from the list the owner is looking at.
  // GET reads the saved layout and works on a read-only deployment. Preview, approve and
  // disable need the exact origin and the owner credential, like every other write.
  async function handleWorkspaceLayout(req, res, url, host, origin) {
    const routes = { '/api/workspace-layouts/active': 'GET', '/api/workspace-layouts/preview': 'POST', '/api/workspace-layouts/approve': 'POST', '/api/workspace-layouts/disable': 'POST' };
    const method = routes[url.pathname];
    if (!method) return json(res, 404, { error: 'Not found' });
    if (req.method !== method) return json(res, 405, { error: 'Method not allowed' }, { Allow: method });
    const statusCode = answer => (answer.status === 'unavailable' ? 503 : answer.status === 'invalid' ? 400 : answer.status === 'refused' ? 409 : 200);
    if (method === 'GET') {
      try {
        return json(res, 200, layouts.active());
      } catch {
        return json(res, 200, { status: 'unavailable', reason: 'store-unreadable' });
      }
    }
    if (origin === undefined || !isAllowedOrigin(origin, host, { requireHostMatch: true })) {
      return json(res, 403, { error: 'Forbidden', reason: 'invalid-origin' });
    }
    if (typeof sessionToken !== 'string' || sessionToken === '') {
      return json(res, 503, { error: 'Saving a layout requires an authenticated host', reason: 'auth-not-configured' });
    }
    if (!verifySessionCookie(req).ok && !tokenMatches(req.headers.authorization, sessionToken)) {
      return json(res, 401, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
    }
    if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '')) {
      return json(res, 415, { error: 'Content-Type must be application/json' });
    }
    let body;
    try {
      body = JSON.parse(await readTransportBody(req));
    } catch {
      return json(res, 400, { error: 'Invalid request' });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { error: 'Invalid request' });
    try {
      let answer;
      if (url.pathname === '/api/workspace-layouts/preview') answer = layouts.preview(body.layout);
      else if (url.pathname === '/api/workspace-layouts/approve') answer = layouts.approve(body.layout, body.digest, true);
      else answer = layouts.disable();
      return json(res, statusCode(answer), answer);
    } catch {
      return json(res, 503, { status: 'unavailable', reason: 'store-unwritable' });
    }
  }

  async function handleApprove(req, res, host, origin) {
    if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
    // The bearer can be added by a proxy, so a page on another origin must be refused here.
    if (origin === undefined || !isAllowedOrigin(origin, host, { requireHostMatch: true })) {
      return json(res, 403, { error: 'Forbidden', reason: 'invalid-origin' });
    }
    if (typeof sessionToken !== 'string' || sessionToken === '') {
      return json(res, 503, { error: 'Approval requires an authenticated host', reason: 'auth-not-configured' });
    }
    if (!verifySessionCookie(req).ok && !tokenMatches(req.headers.authorization, sessionToken)) {
      return json(res, 401, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
    }
    if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '')) {
      return json(res, 415, { error: 'Content-Type must be application/json' });
    }
    let body;
    try {
      body = JSON.parse(await readTransportBody(req));
    } catch {
      return json(res, 400, { error: 'Invalid request' });
    }
    const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body).sort().join() : '';
    if (keys !== 'number,repo,updatedAt' || !Number.isSafeInteger(body.number) || body.number < 1 ||
        typeof body.updatedAt !== 'string' || body.updatedAt.length > 40 || typeof body.repo !== 'string') {
      return json(res, 400, { error: 'Invalid request' });
    }
    if (!approver.has(body.repo)) return json(res, 403, { error: 'Repository not configured' });
    try {
      const result = await approver.approve(body.repo, body.number, body.updatedAt);
      console.log(`Garden Hub dashboard: approve ${body.repo}#${body.number} ${result.status}${result.reason ? ' ' + result.reason : ''}`);
      return json(res, result.status === 'approved' ? 200 : 409, result);
    } catch (error) {
      const reason = error instanceof ApproveError ? error.reason : 'unavailable';
      console.log(`Garden Hub dashboard: approve ${body.repo}#${body.number} failed ${reason}`);
      return json(res, 502, { error: 'GitHub write failed', reason });
    }
  }

  // The work orders with their attempt evidence and rosters, as the dashboard and
  // a paired device (#372) both read them.
  function workOrdersPage() {
    const observedAt = new Date().toISOString();
    const unavailable = { source: 'unavailable', observed_at: observedAt, orders: [], truncated: null };
    if (!dbPath) return unavailable;
    try {
      const page = readWorkOrders(dbPath, config);
      const repositories = [...config.repositoryLabels.keys()];
      const attemptEvidence = repositories.length ? readWorkOrderStatus(dbPath, {
        repositories, nowMs: Date.parse(observedAt), liveOnly: true,
      }) : { available: false, rows: [], activeCounts: null };
      const providers = laneProviders ? laneProviders(page.orders.map(order => order.order_id)) : {};
      const laneSlots = laneProviders?.slots();
      return { source: 'available', observed_at: observedAt, ...page,
        ...(Object.keys(providers).length ? { lane_providers: providers } : {}),
        ...(laneSlots ? { lane_slots: laneSlots } : {}),
        attempt_evidence: attemptEvidence,
        worker_roster: config.workers.length ? { agents: config.workers, observed_at: config.workersObservedAt } : null,
        reviewer_roster: config.reviewers.length ? { agents: config.reviewers, observed_at: config.reviewersObservedAt } : null,
      };
    } catch {
      return unavailable;
    }
  }

  // Lane and Forge status for a paired client (#372). Read-only, and only for a
  // device's own unrevoked token.
  async function handleDeviceStatus(req, res, url, host, origin) {
    if (pairing === null) return json(res, 404, { error: 'Not found' });
    if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
    if (origin !== undefined && !isAllowedOrigin(origin, host, { requireHostMatch: true })) {
      return json(res, 403, { error: 'Forbidden', reason: 'invalid-origin' });
    }
    const device = deviceFromRequest(req);
    if (device === null || device.revoked_at) {
      return json(res, 401, { error: 'Unauthorized', reason: 'invalid-credentials' }, { 'WWW-Authenticate': 'Bearer' });
    }
    if (url.pathname === '/api/device/lanes') return json(res, 200, workOrdersPage());
    if (url.pathname === '/api/device/activity') {
      const activity = readMeshActivity(meshActivityDb, url.searchParams.get('since'), now?.());
      return activity === null ? json(res, 404, { error: 'Not found', reason: 'not-configured' }) : json(res, 200, activity);
    }
    return json(res, 200, await readForgeStatus(forgeUrl));
  }

  // Approving waiting issues from a paired client (#265). Only a paired device's
  // own token is accepted: never the owner token, a session cookie or the
  // no-token web view. The master switch (approveFromDashboard), the device's
  // own grant and its live revocation state are decided by deviceMayApprove,
  // and the same issue check as the dashboard route runs in the approver.
  const deviceApprovalsInFlight = new Set();
  async function handleDeviceApproval(req, res, url, host, origin) {
    if (approver === null || pairing === null) return json(res, 404, { error: 'Not found' });
    const isList = url.pathname === '/api/device/approvals';
    const wanted = isList ? 'GET' : 'POST';
    if (req.method !== wanted) return json(res, 405, { error: 'Method not allowed' }, { Allow: wanted });
    if (origin === undefined || !isAllowedOrigin(origin, host, { requireHostMatch: true })) {
      return json(res, 403, { error: 'Forbidden', reason: 'invalid-origin' });
    }
    const device = deviceFromRequest(req);
    if (device === null) {
      return json(res, 401, { error: 'Unauthorized', reason: 'invalid-credentials' }, { 'WWW-Authenticate': 'Bearer' });
    }
    // Real values: the switch is on when the approver exists, the token counts when it names a device.
    const permitted = device => deviceMayApprove(approver !== null ? 1 : 0, device !== null ? 1 : 0,
      device?.can_approve === true ? 1 : 0, device?.revoked_at ? 1 : 0);
    if (permitted(device) !== 1) return json(res, 403, { error: 'Forbidden', reason: 'approval-not-granted' });
    if (isList) {
      const issues = [];
      let partial = false;
      for (const repo of github.repositories()) {
        try {
          const project = await github.project(repo);
          if (project.partial) partial = true;
          for (const issue of project.issues) {
            if (issue.intentApprovalRequested !== true || typeof issue.updatedAt !== 'string') continue;
            if (issues.length >= 100) { partial = true; continue; }
            issues.push({ repo: project.repo, number: issue.number, title: issue.title, updatedAt: issue.updatedAt,
              url: `https://github.com/${project.repo}/issues/${issue.number}` });
          }
        } catch {
          partial = true;
        }
      }
      return json(res, 200, { source: 'available', partial, issues });
    }
    if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '')) {
      return json(res, 415, { error: 'Content-Type must be application/json' });
    }
    let body;
    try {
      body = JSON.parse(await readTransportBody(req));
    } catch {
      return json(res, 400, { error: 'Invalid request' });
    }
    const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body).sort().join() : '';
    if (keys !== 'number,repo,updatedAt' || !Number.isSafeInteger(body.number) || body.number < 1 ||
        typeof body.updatedAt !== 'string' || body.updatedAt.length > 40 || typeof body.repo !== 'string') {
      return json(res, 400, { error: 'Invalid request' });
    }
    if (!approver.has(body.repo)) return json(res, 403, { error: 'Repository not configured' });
    // The device may have been revoked while the body was read.
    const current = deviceFromRequest(req);
    if (current === null) return json(res, 401, { error: 'Unauthorized', reason: 'invalid-credentials' }, { 'WWW-Authenticate': 'Bearer' });
    if (permitted(current) !== 1) return json(res, 403, { error: 'Forbidden', reason: 'approval-not-granted' });
    const key = `${body.repo.toLowerCase()}#${body.number}`;
    if (approvalAdmitted(1, deviceApprovalsInFlight.has(key) ? 1 : 0) !== 1) {
      return json(res, 409, { status: 'refused', reason: 'in-progress' });
    }
    deviceApprovalsInFlight.add(key);
    const record = entry => {
      try { pairing.recordApproval(current, { repo: body.repo, number: body.number, ...entry }); } catch { /* the answer still goes out */ }
      console.log(`Garden Hub dashboard: device approve ${current.id} ${body.repo}#${body.number} ${entry.status}${entry.reason ? ' ' + entry.reason : ''}`);
    };
    try {
      const result = await approver.approve(body.repo, body.number, body.updatedAt);
      record({ status: result.status, ...(result.reason ? { reason: result.reason } : {}) });
      return json(res, result.status === 'approved' ? 200 : 409, result);
    } catch (error) {
      const reason = error instanceof ApproveError ? error.reason : 'unavailable';
      record({ status: 'failed', reason });
      return json(res, 502, { error: 'GitHub write failed', reason });
    } finally {
      deviceApprovalsInFlight.delete(key);
    }
  }

  function transportJsonError(res, error) {
    if (error instanceof TransportHostError) {
      return json(res, error.status, { error: error.message });
    }
    return json(res, 502, { error: 'Transport command failed' });
  }

  // Receipts are evidence about commands, so reading one is as privileged as
  // issuing one. A read requires the same bearer token as a write, and an
  // Origin, when the client sends one, must name this host exactly. The
  // dashboard's own same-origin GETs omit Origin, so an absent header is not
  // refused here; the token is what authenticates the client.
  // Returns null when the read may proceed, or { status, error, extra } for the
  // refusal the caller must send.
  function refuseTransportRead(req, host, originHeader) {
    if (!transportHost.configured) {
      return { status: 503, error: 'Transport commands unavailable' };
    }
    if (!tokenMatches(req.headers.authorization, transportToken)) {
      return { status: 401, error: 'Unauthorized', extra: { 'WWW-Authenticate': 'Bearer' } };
    }
    if (originHeader !== undefined
      && !isAllowedOrigin(originHeader, host, { requireHostMatch: true })) {
      return { status: 403, error: 'Forbidden' };
    }
    return null;
  }

  async function handleTransportRequest(req, res, url, host, originHeader) {
    // The route is matched by path first, so a method the route does not
    // serve is answered with 405 instead of falling through without a reply.
    const writeRoute = req.method === 'POST' ? matchTransportWrite(url) : null;
    const readRoute = req.method === 'GET' ? matchTransportRead(url) : null;
    if (!writeRoute && !readRoute) {
      const allow = matchTransportWrite(url) ? 'GET, POST' : 'GET';
      return json(res, 405, { error: 'Method not allowed' }, { Allow: allow });
    }
    if (readRoute) {
      const refusal = refuseTransportRead(req, host, originHeader);
      if (refusal) return json(res, refusal.status, { error: refusal.error }, refusal.extra);
      try {
        if (readRoute.kind === 'list') {
          return json(res, 200, transportHost.listReceipts());
        }
        if (readRoute.kind === 'capabilities') {
          return json(res, 200, transportHost.capabilities());
        }
        if (readRoute.kind === 'questions') {
          return json(res, 200, transportHost.listQuestions());
        }
        const receipt = transportHost.getReceipt(readRoute.commandId);
        if (!receipt) return json(res, 404, { error: 'Not found' });
        return json(res, 200, { source: 'available', receipt });
      } catch (error) {
        return transportJsonError(res, error);
      }
    }
    // A write needs the exact origin, authentication and an enabled command
    // type before any receipt exists; the host checks them in that order.
    let bodyText;
    try {
      bodyText = await readTransportBody(req);
    } catch {
      return json(res, 400, { error: 'Invalid request' });
    }
    let input;
    try {
      input = bodyText.trim() === '' ? {} : JSON.parse(bodyText);
    } catch {
      return json(res, 400, { error: 'Invalid request body' });
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return json(res, 400, { error: 'Invalid request body' });
    }
    try {
      const receipt = await transportHost.execute({
        headers: { authorization: req.headers.authorization, origin: originHeader },
        host,
        commandId: input.commandId,
        type: input.type,
        params: input.params ?? {},
      });
      return json(res, 200, { source: 'available', receipt });
    } catch (error) {
      return transportJsonError(res, error);
    }
  }

  // A paired device authenticates with its own bearer token (#236). The hub
  // stores only the token digest, so the presented token is hashed and looked
  // up; a revoked or expired device is refused by the proven deviceUsable rule.
  function bearerOf(req) {
    const raw = req.headers.authorization;
    if (typeof raw !== 'string') return null;
    const match = /^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(raw);
    return match ? match[1] : null;
  }
  function deviceFromRequest(req) {
    if (pairing === null) return null;
    const token = bearerOf(req);
    if (token === null) return null;
    return pairing.authenticate(token);
  }
  // Pairing and device management need the owner: the dashboard session token,
  // a session cookie, or the no-token private-network web view when enabled.
  // A credential that was presented and did not authenticate is never treated
  // as anonymous: it is refused with 401 invalid-credentials even when the
  // no-token web view is on (chatAccess).
  function ownerRequest(req) {
    const cookieResult = verifySessionCookie(req);
    if (cookieResult.ok) return { ok: true, via: 'session' };
    if (cookieResult.reason !== 'missing-session') return { ok: false, status: cookieResult.status, reason: cookieResult.reason };
    if (tokenMatches(req.headers.authorization, sessionToken)) return { ok: true, via: 'token' };
    const hasAuthHeader = typeof req.headers.authorization === 'string' && req.headers.authorization !== '';
    const allowed = chatAccess(0, 0, hasAuthHeader ? 1 : 0, resolvedChatNoTokenWeb && remoteAuthEnabled ? 1 : 0);
    if (allowed === 1) return { ok: true, via: 'private-network' };
    return { ok: false, status: 401, reason: hasAuthHeader ? 'invalid-credentials' : 'missing-session' };
  }

  async function readJsonObject(req) {
    let text;
    try {
      text = await readMailBody(req);
    } catch (error) {
      return { error };
    }
    if (text.trim() === '') return { value: {} };
    try {
      const value = JSON.parse(text);
      if (!value || typeof value !== 'object' || Array.isArray(value)) return { invalid: true };
      return { value };
    } catch {
      return { invalid: true };
    }
  }

  async function handlePairingRequest(req, res, url, host, originHeader) {
    if (pairing === null) return json(res, 404, { error: 'Not found' });
    if (originHeader !== undefined && !isAllowedOrigin(originHeader, host, { requireHostMatch: true })) {
      return json(res, 403, { error: 'Forbidden', reason: 'invalid-origin' });
    }
    // POST /api/pairing/code: the owner asks the hub for a fresh single-use code
    // (shown as a QR code). Issuing replaces any previous code.
    if (url.pathname === '/api/pairing/code') {
      if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
      if (originHeader === undefined || !isAllowedOrigin(originHeader, host, { requireHostMatch: true })) {
        return json(res, 403, { error: 'Forbidden', reason: 'invalid-origin' });
      }
      const owner = ownerRequest(req);
      if (!owner.ok) return json(res, owner.status, { error: 'Unauthorized', reason: owner.reason });
      try {
        // When deviceAddress is configured at startup, always use it for the QR;
        // if it overflows QR size, fall back to the bare code and never to originHeader.
        const address = config.deviceAddress
          ? { ok: true, url: config.deviceAddress }
          : normalizeHubAddress(originHeader);
        const issued = await pairing.issueCode({ hubAddress: address.ok ? address.url : null });
        // A payload too long for the largest QR falls back to the bare code.
        const carriesAddress = address.ok && qrSvg(issued.qr) !== null;
        const text = carriesAddress ? issued.qr : pairingPayload(issued.code);
        const svg = qrSvg(text);
        return json(res, 200, {
          source: 'available',
          code: issued.code,
          qr: text,
          qr_svg: svg,
          hub_address: carriesAddress ? address.url : null,
          expires_at: issued.expires_at,
          expires_in_seconds: issued.expires_in_seconds,
        });
      } catch (error) {
        return json(res, 503, { error: 'Pairing store unavailable', reason: 'pairing-unavailable' });
      }
    }
    // POST /api/pairing/redeem: the device exchanges the code for its own token.
    // No owner credential: the code is the credential, single use and short
    // lived, and wrong codes are rate limited.
    if (url.pathname === '/api/pairing/redeem') {
      if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
      if (originHeader === undefined || !isAllowedOrigin(originHeader, host, { requireHostMatch: true })) {
        return json(res, 403, { error: 'Forbidden', reason: 'invalid-origin' });
      }
      const parsed = await readJsonObject(req);
      if (parsed.error) return mailJsonError(res, parsed.error);
      if (parsed.invalid) return json(res, 400, { error: 'Invalid request body', reason: 'invalid-body' });
      try {
        const result = await pairing.redeem({ code: parsed.value.code, label: parsed.value.label });
        if (!result.ok) {
          const extra = result.reason === 'rate-limited' && result.retry_after_seconds
            ? { 'Retry-After': String(result.retry_after_seconds) } : undefined;
          return json(res, result.status, {
            error: result.reason === 'rate-limited' ? 'Too many wrong codes' : 'Pairing refused',
            reason: result.reason,
            ...(result.attempts_remaining !== undefined ? { attempts_remaining: result.attempts_remaining } : {}),
            ...(result.retry_after_seconds !== undefined ? { retry_after_seconds: result.retry_after_seconds } : {}),
          }, extra);
        }
        return json(res, 200, {
          source: 'available',
          device: result.device,
          token: result.token,
          token_ttl_seconds: result.token_ttl_seconds,
        });
      } catch {
        return json(res, 503, { error: 'Pairing store unavailable', reason: 'pairing-unavailable' });
      }
    }
    // GET /api/pairing/devices: list paired devices (no tokens, only digests).
    // DELETE /api/pairing/devices/:id: revoke one device.
    if (url.pathname === '/api/pairing/devices') {
      if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
      const owner = ownerRequest(req);
      if (!owner.ok) return json(res, owner.status, { error: 'Unauthorized', reason: owner.reason });
      return json(res, 200, pairing.listDevices());
    }
    // POST /api/pairing/devices/:id/approval: the operator grants or withdraws
    // the permission to approve waiting issues for one device (#265).
    const approvalMatch = /^\/api\/pairing\/devices\/([^/]+)\/approval$/.exec(url.pathname);
    if (approvalMatch) {
      if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
      if (originHeader === undefined || !isAllowedOrigin(originHeader, host, { requireHostMatch: true })) {
        return json(res, 403, { error: 'Forbidden', reason: 'invalid-origin' });
      }
      const owner = ownerRequest(req);
      if (!owner.ok) return json(res, owner.status, { error: 'Unauthorized', reason: owner.reason });
      let grantId;
      try {
        grantId = decodeURIComponent(approvalMatch[1]);
      } catch {
        return json(res, 400, { error: 'Invalid device id', reason: 'invalid-device' });
      }
      const parsed = await readJsonObject(req);
      if (parsed.error || parsed.invalid || typeof parsed.value.enabled !== 'boolean') {
        return json(res, 400, { error: 'Invalid request', reason: 'invalid-request' });
      }
      try {
        const result = await pairing.setApproval(grantId, parsed.value.enabled);
        if (!result.ok) return json(res, result.status, { error: result.reason, reason: result.reason });
        return json(res, 200, { source: 'available', device: result.device });
      } catch {
        return json(res, 503, { error: 'Pairing store unavailable', reason: 'pairing-unavailable' });
      }
    }
    const deviceMatch = /^\/api\/pairing\/devices\/([^/]+)$/.exec(url.pathname);
    if (deviceMatch) {
      if (req.method !== 'DELETE' && req.method !== 'POST') {
        return json(res, 405, { error: 'Method not allowed' }, { Allow: 'DELETE, POST' });
      }
      if (originHeader === undefined || !isAllowedOrigin(originHeader, host, { requireHostMatch: true })) {
        return json(res, 403, { error: 'Forbidden', reason: 'invalid-origin' });
      }
      const owner = ownerRequest(req);
      if (!owner.ok) return json(res, owner.status, { error: 'Unauthorized', reason: owner.reason });
      let deviceId;
      try {
        deviceId = decodeURIComponent(deviceMatch[1]);
      } catch {
        return json(res, 400, { error: 'Invalid device id', reason: 'invalid-device' });
      }
      try {
        const result = await pairing.revoke(deviceId);
        if (!result.ok) return json(res, result.status, { error: result.reason, reason: result.reason });
        return json(res, 200, { source: 'available', device: result.device });
      } catch {
        return json(res, 503, { error: 'Pairing store unavailable', reason: 'pairing-unavailable' });
      }
    }
    return json(res, 404, { error: 'Not found' });
  }

  function mailJsonError(res, error) {
    if (error instanceof DashboardMailError || error instanceof AttachmentError) {
      const extra = error.status === 413 ? { Connection: 'close' } : undefined;
      return json(res, error.status, {
        error: error.message,
        ...(error.reason ? { reason: error.reason } : {}),
      }, extra);
    }
    if (error instanceof RoomError) {
      return json(res, error.status, { error: error.message, reason: error.reason });
    }
    return json(res, 500, { error: 'Mail request failed' });
  }

  // Room routes (#334). Every change is a POST so the paired clients, which
  // forward only GET and POST, can use them under the same access rule as send.
  async function handleRoomRoute(req, res, url) {
    const match = /^\/api\/mail\/rooms(?:\/([^/]+)(?:\/(rename|delete|members\/add|members\/remove|messages|read))?)?$/.exec(url.pathname);
    if (!match) return null;
    if (roomService === null) return json(res, 503, { error: 'Mail store unavailable', reason: 'mail-unavailable' });
    let roomId;
    try {
      roomId = match[1] === undefined ? undefined : decodeURIComponent(match[1]);
    } catch {
      return json(res, 400, { error: 'Invalid room id', reason: 'room-not-found' });
    }
    const action = match[2];
    const wantsGet = action === undefined;
    if (wantsGet ? req.method !== 'GET' && !(roomId === undefined && req.method === 'POST')
      : req.method !== 'POST') {
      return json(res, 405, { error: 'Method not allowed' }, { Allow: wantsGet ? (roomId === undefined ? 'GET, POST' : 'GET') : 'POST' });
    }
    try {
      if (req.method === 'GET') {
        return json(res, 200, roomId === undefined ? await roomService.listRooms() : await roomService.getRoom(roomId));
      }
      let input = {};
      const bodyText = await readMailBody(req);
      if (bodyText.trim() !== '') {
        try {
          input = JSON.parse(bodyText);
        } catch {
          return json(res, 400, { error: 'Invalid request body', reason: 'invalid-body' });
        }
      }
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return json(res, 400, { error: 'Invalid request body', reason: 'invalid-body' });
      }
      if (roomId === undefined) return json(res, 200, await roomService.createRoom({ name: input.name, members: input.members }));
      if (action === 'rename') return json(res, 200, await roomService.renameRoom(roomId, input.name));
      if (action === 'delete') return json(res, 200, await roomService.deleteRoom(roomId));
      if (action === 'members/add') return json(res, 200, await roomService.addMember(roomId, input.member));
      if (action === 'members/remove') return json(res, 200, await roomService.removeMember(roomId, input.member));
      if (action === 'messages') return json(res, 200, await roomService.postMessage(roomId, { commandId: input.commandId, body: input.body }));
      if (action === 'read') return json(res, 200, await roomService.markRead(roomId));
      return json(res, 404, { error: 'Not found' });
    } catch (error) {
      return mailJsonError(res, error);
    }
  }

  async function handleMailRequest(req, res, url, host, originHeader) {
    // Who may use chat (#236). A paired desktop or mobile device presents its
    // own bearer token; the web view reached over the private network needs no
    // token when the owner turns that on, because the private network's access
    // rules decide who reaches the port. The decision itself is the proven
    // chatAccess rule: a valid credential is accepted, an explicitly presented
    // credential that failed is refused (even when the no-token web view is
    // on), and only a request with no credential at all falls back to the
    // web view's setting.
    const hasAuthHeader = typeof req.headers.authorization === 'string' && req.headers.authorization !== '';
    const device = pairing === null ? null : deviceFromRequest(req);
    const cookieResult = verifySessionCookie(req);
    const sessionOk = cookieResult.ok || tokenMatches(req.headers.authorization, sessionToken);
    const cookieBroken = !cookieResult.ok && cookieResult.reason !== 'missing-session';
    const invalidCredential = !device && !sessionOk && (hasAuthHeader || cookieBroken);
    const webAllowed = resolvedChatNoTokenWeb && remoteAuthEnabled;

    // A native client sends no browser Origin; a valid paired device token is
    // accepted without one, while a hostile Origin is refused for every
    // request. A web POST still needs the exact Origin, so a cross-site form
    // post cannot ride a cookie.
    if (originHeader !== undefined && !isAllowedOrigin(originHeader, host, { requireHostMatch: true })) {
      return json(res, 403, { error: 'Forbidden', reason: 'invalid-origin' });
    }
    if (req.method === 'POST' && (url.pathname === '/api/mail/messages' || url.pathname === '/api/mail/attachments' || url.pathname === '/api/mail/mesh/sync'
      || url.pathname.startsWith('/api/mail/rooms'))
      && originHeader === undefined && device === null) {
      return json(res, 403, { error: 'Forbidden', reason: 'invalid-origin' });
    }

    const access = chatAccess(device ? 1 : 0, sessionOk ? 1 : 0, invalidCredential ? 1 : 0, webAllowed ? 1 : 0);
    if (access !== 1) {
      if (cookieBroken) {
        return json(res, cookieResult.status, {
          error: cookieResult.error,
          reason: cookieResult.reason,
        });
      }
      if (!webAllowed && !invalidCredential && (typeof sessionToken !== 'string' || sessionToken === '')) {
        return json(res, 503, { error: 'Mail requires an authenticated host', reason: 'auth-not-configured' });
      }
      return json(res, 401, {
        error: 'Unauthorized',
        reason: invalidCredential ? 'invalid-credentials' : 'missing-session',
      }, { 'WWW-Authenticate': 'Bearer' });
    }

    if (url.pathname.startsWith('/api/mail/rooms')) {
      const handled = await handleRoomRoute(req, res, url);
      if (handled !== null) return handled;
    }

    const threadMatch = /^\/api\/mail\/threads\/([^/]+)$/.exec(url.pathname);
    const commandMatch = /^\/api\/mail\/commands\/([^/]+)$/.exec(url.pathname);

    // GET /api/mail/mesh: the hub's Mesh identity, the addresses it has
    // resolved and the inbox cursor. No credential, no message text.
    if (url.pathname === '/api/mail/mesh') {
      if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
      if (!dashboardMail.configured) return json(res, 503, { error: 'Mail store unavailable', reason: 'mail-unavailable' });
      try {
        return json(res, 200, dashboardMail.meshInfo());
      } catch (error) {
        return mailJsonError(res, error);
      }
    }

    // POST /api/mail/mesh/sync: read the hub's Mesh inbox for inbound items and
    // re-read the recorded events of the tracked conversations. A POST because
    // it advances the inbox cursor and writes inbound messages to the store.
    if (url.pathname === '/api/mail/mesh/sync') {
      if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
      if (!dashboardMail.configured) return json(res, 503, { error: 'Mail store unavailable', reason: 'mail-unavailable' });
      try {
        return json(res, 200, await dashboardMail.syncMesh());
      } catch (error) {
        return mailJsonError(res, error);
      }
    }

    if (url.pathname === '/api/mail/peers') {
      if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
      if (!dashboardMail.configured) return json(res, 503, { error: 'Mail store unavailable', reason: 'mail-unavailable' });
      try {
        return json(res, 200, dashboardMail.listPeers());
      } catch (error) {
        return mailJsonError(res, error);
      }
    }

    // Every addressable recipient: configured peers plus the agents and lane
    // workers the status view observed. Same view that shows their status.
    if (url.pathname === '/api/mail/recipients') {
      if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
      if (!dashboardMail.configured) return json(res, 503, { error: 'Mail store unavailable', reason: 'mail-unavailable' });
      try {
        return json(res, 200, dashboardMail.listRecipients());
      } catch (error) {
        return mailJsonError(res, error);
      }
    }

    if (url.pathname === '/api/mail/threads') {
      if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
      if (!dashboardMail.configured) return json(res, 503, { error: 'Mail store unavailable', reason: 'mail-unavailable' });
      const page = pageParameter(url.searchParams, '20');
      if (page.error) return json(res, 400, { error: 'Invalid page', reason: 'invalid-page' });
      try {
        return json(res, 200, await dashboardMail.listThreads(page));
      } catch (error) {
        return mailJsonError(res, error);
      }
    }

    if (threadMatch) {
      if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
      if (!dashboardMail.configured) return json(res, 503, { error: 'Mail store unavailable', reason: 'mail-unavailable' });
      let threadId;
      try {
        threadId = decodeURIComponent(threadMatch[1]);
      } catch {
        return json(res, 400, { error: 'Invalid threadId', reason: 'invalid-thread-id' });
      }
      const page = pageParameter(url.searchParams, '20');
      const latest = url.searchParams.get('latest');
      if (page.error || (latest !== null && (latest !== '1' || page.cursor !== null))) {
        return json(res, 400, { error: 'Invalid page', reason: 'invalid-page' });
      }
      try {
        return json(res, 200, await dashboardMail.getThreadHistory(threadId, { ...page, latest: latest === '1' }));
      } catch (error) {
        return mailJsonError(res, error);
      }
    }

    if (commandMatch) {
      if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
      if (!dashboardMail.configured) return json(res, 503, { error: 'Mail store unavailable', reason: 'mail-unavailable' });
      let commandId;
      try {
        commandId = decodeURIComponent(commandMatch[1]);
      } catch {
        return json(res, 400, { error: 'Invalid commandId', reason: 'invalid-command-id' });
      }
      try {
        const receipt = dashboardMail.getReceipt(commandId);
        if (!receipt) return json(res, 404, { error: 'Not found', reason: 'receipt-not-found' });
        return json(res, 200, { source: 'available', receipt });
      } catch (error) {
        return mailJsonError(res, error);
      }
    }

    // Attachments (#336) have their own upload and fetch routes, apart from the
    // message route and its body limit. Both sit behind the chat access rule above.
    if (url.pathname === '/api/mail/attachments') {
      if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
      if (!dashboardMail.configured) return json(res, 503, { error: 'Mail store unavailable', reason: 'mail-unavailable' });
      try {
        const bytes = await readAttachmentBytes(req, dashboardMail.attachments.limits.maxFileBytes);
        const stored = dashboardMail.attachments.add({ bytes, name: url.searchParams.get('name') ?? '' });
        return json(res, 201, { source: 'available', attachment: stored });
      } catch (error) {
        return mailJsonError(res, error);
      }
    }

    const attachmentMatch = /^\/api\/mail\/attachments\/([^/]+)$/.exec(url.pathname);
    if (attachmentMatch) {
      if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
      if (!dashboardMail.configured) return json(res, 503, { error: 'Mail store unavailable', reason: 'mail-unavailable' });
      try {
        const { meta, bytes } = dashboardMail.attachments.read(attachmentMatch[1]);
        return respond(res, 200, attachmentHeaders(meta)['Content-Type'], bytes, attachmentHeaders(meta));
      } catch (error) {
        return mailJsonError(res, error);
      }
    }

    if (url.pathname === '/api/mail/messages') {
      if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
      if (!dashboardMail.configured) return json(res, 503, { error: 'Mail store unavailable', reason: 'mail-unavailable' });
      let bodyText;
      try {
        bodyText = await readMailBody(req);
      } catch (error) {
        return mailJsonError(res, error);
      }
      let input;
      try {
        input = JSON.parse(bodyText);
      } catch {
        return json(res, 400, { error: 'Invalid request body', reason: 'invalid-body' });
      }
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return json(res, 400, { error: 'Invalid request body', reason: 'invalid-body' });
      }
      try {
        const receipt = await dashboardMail.sendMessage({
          commandId: input.commandId,
          to: input.to,
          body: input.body,
          threadId: input.threadId,
          replyTo: input.replyTo,
          attachments: input.attachments,
        });
        if (receipt && receipt.fanout === true && Array.isArray(receipt.results)) {
          // A fan-out answers with a per-recipient result list as well as the
          // overall receipt, so the page can show what happened to each one.
          return json(res, 200, { source: 'available', receipt, results: receipt.results });
        }
        return json(res, 200, { source: 'available', receipt });
      } catch (error) {
        return mailJsonError(res, error);
      }
    }

    return json(res, 404, { error: 'Not found' });
  }

  const server = createServer((req, res) => {
    const host = req.headers.host;
    const origin = req.headers.origin;
    if (!isAllowedHost(host)) {
      return json(res, 403, { error: 'Forbidden', reason: 'invalid-origin' });
    }
    if (origin !== undefined && !isAllowedOrigin(origin, host)) {
      return json(res, 403, { error: 'Forbidden', reason: 'invalid-origin' });
    }

    let url;
    try {
      url = new URL(req.url, 'http://127.0.0.1');
    } catch {
      return json(res, 400, { error: 'Invalid request' });
    }

    // Public auth routes: served before the remote authentication gate.
    const authAsset = AUTH_ASSETS.get(url.pathname);
    if (authAsset) {
      if (req.method !== 'GET') {
        return json(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
      }
      let body;
      try {
        body = readFileSync(join(DASHBOARD_DIR, authAsset[0]));
      } catch {
        return json(res, 503, { error: 'Dashboard assets unavailable' });
      }
      return respond(res, 200, authAsset[1], body);
    }

    if (url.pathname === '/api/session') {
      if (req.method === 'GET') return handleSessionStatus(req, res);
      if (req.method === 'POST') return void handleSessionLogin(req, res, host, origin);
      return json(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, POST' });
    }

    if (url.pathname === '/api/session/logout') {
      if (req.method === 'POST') return handleSessionLogout(req, res, host, origin);
      return json(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
    }

    if (url.pathname.startsWith('/api/pairing/')) {
      return void handlePairingRequest(req, res, url, host, origin);
    }

    // Paired-device approval routes (#265) authenticate with the device token
    // alone, so they run before the owner gate and never accept its credentials.
    if (url.pathname === '/api/device/lanes' || url.pathname === '/api/device/forge' || url.pathname === '/api/device/activity') {
      return void handleDeviceStatus(req, res, url, host, origin);
    }

    if (url.pathname === '/api/device/approvals' || url.pathname === '/api/device/approve') {
      return void handleDeviceApproval(req, res, url, host, origin);
    }

    // Chat routes (#236) run their own proven access rule before the gate:
    // a paired device token, a dashboard session, or the no-token
    // private-network web view when the owner enables it. handleMailRequest
    // refuses an explicitly presented invalid credential and refuses every
    // anonymous request when chatNoTokenWeb is false, so the gate is not
    // skipped for them.
    if (url.pathname.startsWith('/api/mail/')) {
      return void handleMailRequest(req, res, url, host, origin);
    }

    // Full-surface auth gate when remote allowlist is configured: every other
    // route requires a valid session cookie or Bearer sessionToken before any
    // route handler runs.
    if (remoteAuthEnabled) {
      const cookieResult = verifySessionCookie(req);
      if (!cookieResult.ok) {
        if (cookieResult.reason !== 'missing-session') {
          return json(res, cookieResult.status, {
            error: cookieResult.error,
            reason: cookieResult.reason,
          });
        }
        if (!tokenMatches(req.headers.authorization, sessionToken)) {
          const hasAuthHeader = typeof req.headers.authorization === 'string' && req.headers.authorization !== '';
          return json(res, 401, {
            error: 'Unauthorized',
            reason: hasAuthHeader ? 'invalid-credentials' : 'missing-session',
          }, { 'WWW-Authenticate': 'Bearer' });
        }
      }
    }

    if (approver && url.pathname === '/api/github/approve') {
      return void handleApprove(req, res, host, origin);
    }

    if (layouts && url.pathname.startsWith('/api/workspace-layouts/')) {
      return void handleWorkspaceLayout(req, res, url, host, origin);
    }

    // Assignment writes, transport commands, the approval and the layout writes above are the only
    // non-GET routes. Each authenticates its own identity and exact origin
    // before touching its store.
    if (req.method !== 'GET') {
      if (assignments.matchWrite(url) && assignments.handleWrite(req, res, url, json)) return;
      if (matchTransportWrite(url)) {
        return void handleTransportRequest(req, res, url, host, origin);
      }
      return json(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
    } else if (assignments.handleRead(url, json, res)) {
      return;
    } else if (matchTransportRead(url)) {
      return void handleTransportRequest(req, res, url, host, origin);
    }

    const asset = ASSETS.get(url.pathname);
    if (asset) {
      let body;
      try {
        body = readFileSync(join(DASHBOARD_DIR, asset[0]));
      } catch {
        return json(res, 503, { error: 'Dashboard assets unavailable' });
      }
      return respond(res, 200, asset[1], body);
    }

    if (url.pathname === '/api/github/repos') {
      return json(res, 200, { repositories: github.repositories(), integrations: { approvals: config.approvalLabels !== null && config.repositories.length > 0, lanes: Boolean(dbPath), ...(approver ? { approve: true } : {}), ...(layouts ? { workspaceLayouts: true } : {}) } });
    }

    const githubErrorPayload = (error, inputMessage) => {
      if (error instanceof GithubInputError) return { error: inputMessage };
      if (error && (error.reason === 'rate-limited' || error.reason === 'auth-failed')) {
        return { error: 'GitHub data unavailable', reason: error.reason };
      }
      return { error: 'GitHub data unavailable' };
    };

    if (url.pathname === '/api/github/milestones') {
      const names = url.searchParams.getAll('repo');
      if (names.length !== 1) return json(res, 400, { error: 'Invalid repository' });
      return void github.milestones(names[0]).then(
        result => json(res, 200, result),
        error => json(res, error instanceof GithubInputError ? error.status : 503,
          githubErrorPayload(error, 'Invalid repository')),
      );
    }

    if (url.pathname === '/api/github/project') {
      const names = url.searchParams.getAll('repo');
      if (names.length !== 1) return json(res, 400, { error: 'Invalid repository' });
      return void github.project(names[0]).then(
        result => json(res, 200, result),
        error => json(res, error instanceof GithubInputError ? error.status : 503,
          githubErrorPayload(error, 'Invalid repository')),
      );
    }

    if (url.pathname === '/api/github/review-state') {
      const names = url.searchParams.getAll('repo');
      const numbers = url.searchParams.getAll('number');
      if (names.length !== 1 || numbers.length !== 1) return json(res, 400, { error: 'Invalid request' });
      return void github.reviewState(names[0], numbers[0]).then(
        result => json(res, 200, result),
        error => json(res, error instanceof GithubInputError ? error.status : 503,
          githubErrorPayload(error, 'Invalid request')),
      );
    }

    if (url.pathname === '/api/github/review') {
      const names = url.searchParams.getAll('repo');
      const numbers = url.searchParams.getAll('number');
      if (names.length !== 1 || numbers.length !== 1) return json(res, 400, { error: 'Invalid request' });
      return void github.review(names[0], numbers[0]).then(
        result => json(res, 200, result),
        error => json(res, error instanceof GithubInputError ? error.status : 503,
          githubErrorPayload(error, 'Invalid request')),
      );
    }

    if (url.pathname === '/api/sessions') {
      // The loopback Host/Origin check above is not authentication. Without a
      // configured token there is no authenticated host, so the route reports
      // the capability unsupported instead of serving sessions.
      if (typeof sessionToken !== 'string' || sessionToken === '') {
        return json(res, 503, {
          error: 'Sessions require an authenticated host',
          unsupported: unsupportedCapabilities(),
        });
      }
      const cookieResult = verifySessionCookie(req);
      if (!cookieResult.ok && !tokenMatches(req.headers.authorization, sessionToken)) {
        if (cookieResult.reason !== 'missing-session') {
          return json(res, cookieResult.status, {
            error: cookieResult.error,
            reason: cookieResult.reason,
          });
        }
        return json(res, 401, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
      }
      if (origin !== undefined && !isAllowedOrigin(origin, host, { requireHostMatch: true })) {
        return json(res, 400, { error: 'Origin does not match this host' });
      }
      return void readSessions({
        sessionSource,
        now: clock(),
        staleAfterSeconds: sessionStale,
        harnesses: config.harnesses,
      }).then(
        result => json(res, result.source === 'unavailable' ? 503 : 200, result),
        () => json(res, 503, {
          source: 'unavailable', adapter: null, observed_at: null, complete: false,
          incomplete_reasons: ['source-unavailable'], sessions: [],
          unsupported: unsupportedCapabilities(),
        }),
      );
    }

    if (url.pathname === '/api/agents') {
      if (typeof sessionToken !== 'string' || sessionToken === '') {
        return json(res, 503, { error: 'Agents require an authenticated host' });
      }
      const cookieResult = verifySessionCookie(req);
      if (!cookieResult.ok && !tokenMatches(req.headers.authorization, sessionToken)) {
        if (cookieResult.reason !== 'missing-session') {
          return json(res, cookieResult.status, { error: cookieResult.error, reason: cookieResult.reason });
        }
        return json(res, 401, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
      }
      if (origin !== undefined && !isAllowedOrigin(origin, host, { requireHostMatch: true })) {
        return json(res, 400, { error: 'Origin does not match this host' });
      }
      return void readAgents({ sources: agentSources, now: clock }).then(
        result => {
          if (Array.isArray(result.agents)) {
            lastAgentRecipients = result.agents
              .filter((agent) => agent && typeof agent.id === 'string' && agent.id !== '')
              .map((agent) => ({
                id: agent.id,
                name: typeof agent.name === 'string' && agent.name !== '' ? agent.name : agent.id,
                kind: 'agent',
                harness: typeof agent.harness === 'string' ? agent.harness : null,
                state: typeof agent.state === 'string' ? agent.state : 'unknown',
                online: typeof agent.online === 'boolean' ? agent.online : null,
              }));
          }
          return json(res, 200, { ...result, cli_agents: config.cliAgents, reports: cliReports() });
        },
        () => json(res, 503, { error: 'Agents unavailable', complete: false, agents: [] }),
      );
    }

    if (url.pathname === '/api/escalations') {
      if (typeof sessionToken !== 'string' || sessionToken === '') {
        return json(res, 503, {
          error: 'Escalations require an authenticated host',
          available: false,
          complete: false,
          incomplete_reasons: ['auth-not-configured'],
          unavailable: [],
          sources: [],
          items: [],
          resolved: null,
          ownerPending: null,
          unclassified: null,
        });
      }
      const cookieResult = verifySessionCookie(req);
      if (!cookieResult.ok && !tokenMatches(req.headers.authorization, sessionToken)) {
        if (cookieResult.reason !== 'missing-session') {
          return json(res, cookieResult.status, { error: cookieResult.error, reason: cookieResult.reason });
        }
        return json(res, 401, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
      }
      if (origin !== undefined && !isAllowedOrigin(origin, host, { requireHostMatch: true })) {
        return json(res, 400, { error: 'Origin does not match this host' });
      }
      return void readEscalations({ sources: escalationSources, now: clock }).then(
        result => json(res, 200, result),
        () => json(res, 503, {
          error: 'Escalations unavailable',
          available: false,
          complete: false,
          incomplete_reasons: ['source-unavailable'],
          unavailable: [],
          sources: [],
          items: [],
          resolved: null,
          ownerPending: null,
          unclassified: null,
        }),
      );
    }

    if (url.pathname === '/api/sessions/transcript') {
      // Read-only transcript of one session with an authorized mapping. Same
      // authentication and Origin checks as the session list; GET only.
      if (typeof sessionToken !== 'string' || sessionToken === '') {
        return json(res, 503, { error: 'Sessions require an authenticated host' });
      }
      const cookieResult = verifySessionCookie(req);
      if (!cookieResult.ok && !tokenMatches(req.headers.authorization, sessionToken)) {
        if (cookieResult.reason !== 'missing-session') {
          return json(res, cookieResult.status, { error: cookieResult.error, reason: cookieResult.reason });
        }
        return json(res, 401, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
      }
      if (origin !== undefined && !isAllowedOrigin(origin, host, { requireHostMatch: true })) {
        return json(res, 400, { error: 'Origin does not match this host' });
      }
      if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
      const ids = url.searchParams.getAll('session');
      const limit = parseTranscriptLimit(url.searchParams.get('limit'));
      if (ids.length !== 1 || !validTranscriptSessionId(ids[0]) || limit === null) {
        return json(res, 400, { error: 'Invalid request' });
      }
      return void readTranscript({
        transcriptSource, mapping: transcriptMapping, sessionId: ids[0], limit,
        now: clock, staleAfterSeconds: sessionStale,
      }).then(
        result => json(res, transcriptHttpStatus(result), result),
        () => json(res, 503, {
          source: 'unavailable', state: 'unavailable', session_id: ids[0], observed_at: null, entries: [],
          truncated: false, truncated_reason: null, incomplete_reasons: ['source-unavailable'],
        }),
      );
    }

    if (url.pathname === '/api/sessions/changes') {
      // The changes view reads one session workspace. The workspace comes from
      // the operator's configuration (an injected resolver or a configured
      // path), never from the query string: a request cannot name a directory
      // for the server to read. Authentication and origin allowlist match the
      // session page (#155).
      if (typeof sessionToken !== 'string' || sessionToken === '') {
        return json(res, 503, { error: 'Sessions require an authenticated host' });
      }
      const cookieResult = verifySessionCookie(req);
      if (!cookieResult.ok && !tokenMatches(req.headers.authorization, sessionToken)) {
        if (cookieResult.reason !== 'missing-session') {
          return json(res, cookieResult.status, {
            error: cookieResult.error,
            reason: cookieResult.reason,
          });
        }
        return json(res, 401, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
      }
      // A mismatched Origin is an authorization refusal, so it is 403 like the
      // transport reads (`refuseTransportRead`) and writes (`checkExactOrigin`),
      // not a malformed-request 400 (`CHANGES-15`).
      if (origin !== undefined && !isAllowedOrigin(origin, host, { requireHostMatch: true })) {
        return json(res, 403, { error: 'Forbidden' });
      }
      const workspace = typeof changesWorkspace === 'function' ? changesWorkspace(url) : changesWorkspace;
      return void readSessionChanges({
        workspace,
        now: clock,
        ...(changesRunGit === undefined ? {} : { runGit: changesRunGit }),
      }).then(
        result => json(res, result.source === 'available' ? 200 : 503, result),
        () => json(res, 503, {
          source: 'unavailable', reason: 'read-failed',
          message: 'The workspace could not be read', workspace: null,
          observed_at: null, files: [], total: 0, truncated: false,
          dropped: { total: 0 }, incomplete_reasons: ['read-failed'],
        }),
      );
    }

    if (url.pathname === '/api/events') {
      const page = pageParameter(url.searchParams);
      if (page.error) return json(res, 400, { error: 'Invalid page' });
      try {
        const result = pageEvents(store, { limit: page.limit, cursor: page.cursor });
        // `source: 'available'` keeps its meaning - the store could be read -
        // and the loss the page scanned travels next to it: a range with a
        // record the reader withheld is not reported as complete.
        return json(res, 200, {
          source: 'available',
          events: result.events.map((event) => safeEvent(event, config)),
          next: result.cursor ?? null,
          dropped: result.dropped,
          incomplete_reasons: result.incomplete_reasons,
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'invalid cursor') {
          return json(res, 400, { error: 'Invalid page' });
        }
        // Nothing was read, so no loss was measured: `dropped` is null rather
        // than 0, which would read as a complete range.
        return json(res, 200, {
          source: 'unavailable',
          events: [],
          next: null,
          dropped: null,
          incomplete_reasons: ['source-unavailable'],
        });
      }
    }

    if (url.pathname === '/api/work-overview') {
      const observedAt = new Date().toISOString();
      if (!dbPath) return json(res, 200, { source: 'unavailable', observed_at: observedAt, works: [], truncated: false });
      try {
        const overview = readWorkOverview(dbPath, config);
        return json(res, 200, { source: 'available', observed_at: observedAt, ...overview });
      } catch {
        return json(res, 200, { source: 'unavailable', observed_at: observedAt, works: [], truncated: false });
      }
    }

    if (url.pathname === '/api/work-orders') {
      if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
      return json(res, 200, workOrdersPage());
    }

    if (url.pathname === '/api/works') {
      const page = pageParameter(url.searchParams);
      if (page.error) return json(res, 400, { error: 'Invalid page' });
      const after = readWorksCursor(page.cursor);
      if (after === undefined) return json(res, 400, { error: 'Invalid page' });
      if (!dbPath) return json(res, 200, { source: 'unavailable', works: [] });
      let result;
      try {
        result = readWorks(dbPath, config, { limit: page.limit, after });
      } catch {
        return json(res, 200, { source: 'unavailable', works: [] });
      }
      return json(res, 200, {
        source: 'available',
        works: result.works,
        next: result.next ? encodeWorksCursor(result.next) : null,
      });
    }

    if (url.pathname === '/api/queue') {
      const nowMs = Date.now();
      const category = readQueueCategory(dbPath, config, nowMs);
      return json(res, 200, {
        source: category.status === 'rule-missing' ? 'unknown' : category.status === 'unavailable' ? 'unavailable' : 'available',
        generated_at: new Date(nowMs).toISOString(),
        refresh_seconds: config.queueRefreshSeconds,
        categories: [category],
        deferred: DEFERRED_CATEGORIES.filter(entry => config.approvalLabels !== null || entry.id !== 'pending-approvals').map((entry) => ({ ...entry, status: 'deferred' })),
      });
    }

    return json(res, 404, { error: 'Not found' });
  });

  server.dashboardBindHost = resolvedBindHost;
  // The Hub stays online on Mesh while the service runs, not only when a
  // request arrives; the timer ends with the server.
  if (typeof resolvedMeshTransport?.startKeepAlive === 'function') {
    server.on('listening', () => resolvedMeshTransport.startKeepAlive());
    server.on('close', () => resolvedMeshTransport.stopKeepAlive?.());
  }
  return server;
}

// --- CLI ------------------------------------------------------------------

let main = false;
try {
  main = realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
} catch {
  /* imported as a module */
}

if (main) {
  const portText = process.env.GHUB_DASHBOARD_PORT || '47820';
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error('Garden Hub dashboard: invalid port');
    process.exitCode = 1;
  } else {
    let server;
    let transport = null;
    let configError = null;
    let transportError = null;
    try {
      const transportStateDir = process.env.GHUB_TRANSPORT_STATE_DIR || undefined;
      const transportCommands = (process.env.GHUB_TRANSPORT_COMMANDS || '')
        .split(',').map((entry) => entry.trim()).filter(Boolean);
      // The changes view reads one workspace, named by the operator out of
      // band. It is never taken from a request, so a caller cannot point the
      // server at a directory of its choosing (#94).
      const changesWorkspace = process.env.GHUB_SESSION_WORKSPACE || undefined;
      // The production owner of the peer (issue #86). The hub never starts a
      // harness on demand: the operator names one out of band, and an unset
      // variable is the honest "no peer" state that the capability read and
      // the command refusal both report.
      // A command line that cannot be split is a start-up failure like a
      // rejected configuration: one line and no URL, never a stack trace.
      transport = createHarnessTransport();
      const reasonix = {
        port: process.env.GHUB_REASONIX_PORT,
        runtimeId: process.env.GHUB_REASONIX_RUNTIME_ID,
        tokenFile: process.env.GHUB_REASONIX_TOKEN_FILE,
      };
      server = createDashboardServer({
        reasonix: Object.values(reasonix).some(value => value !== undefined) ? reasonix : undefined,
        configPath: process.env.GHUB_DASHBOARD_CONFIG || undefined,
        dbPath: process.env.GHUB_WORK_DB || undefined,
        ...(transportStateDir ? { transportStateDir } : {}),
        ...(transportCommands.length > 0 ? { transportCommands } : {}),
        ...(changesWorkspace ? { changesWorkspace } : {}),
        ...(process.env.GHUB_AGENT_RUNTIME_URL ? { agentRuntimeUrl: process.env.GHUB_AGENT_RUNTIME_URL } : {}),
        ...(process.env.GHUB_AGENT_REGISTRY ? { agentRegistryPath: process.env.GHUB_AGENT_REGISTRY } : {}),
        ...(process.env.GHUB_AGENT_REGISTRY_SOCKET ? { agentRegistrySocket: process.env.GHUB_AGENT_REGISTRY_SOCKET } : {}),
        ...(process.env.GHUB_ESCALATION_URL ? { escalationSourceUrl: process.env.GHUB_ESCALATION_URL } : {}),
        ...(process.env.GHUB_ESCALATION_FILE ? { escalationFilePath: process.env.GHUB_ESCALATION_FILE } : {}),
        ...(transport ? { transportAdapter: transport.adapter } : {}),
      });
    } catch (error) {
      // A first run fails here when the configuration file is missing,
      // unparseable or invalid. Report the one-line cause instead of an
      // uncaught throw and a module stack trace, and never print a URL. A
      // harness command line that cannot be split fails the same way.
      if (error instanceof TransportError && error.code === 'invalid-command') {
        transportError = 'invalid-command';
      } else if (error instanceof DashboardConfigError) {
        configError = error;
      } else {
        // Any other failure reached us after `createHarnessTransport` may have
        // spawned the child, and the re-throw below leaves the process: a
        // harness started for a server that was never built would outlive the
        // failure, so stop it before the error escapes.
        if (transport) transport.peer.close();
        throw error;
      }
    }
    // A harness the operator named is started before the route serves anything,
    // so a harness that cannot start is a start-up failure rather than a
    // command that fails later. The adapter's own start is the ACP handshake.
    if (!configError && transport && !transportError) {
      try {
        await transport.adapter.start();
      } catch {
        transportError = true;
      }
    }
    if (configError) {
      // The configuration is rejected before anything serves; a harness that
      // was already started has nothing to serve and must not be left running.
      if (transport) transport.peer.close();
      console.error(`Garden Hub dashboard: ${configError.message}`);
      process.exitCode = 1;
    } else if (transportError === 'invalid-command') {
      // The command line itself is malformed; there is no child to stop and
      // the harness output never crossed a boundary, so nothing else is said.
      console.error('Garden Hub dashboard: the transport harness command is invalid');
      process.exitCode = 1;
    } else if (transportError) {
      // One line, no URL, and no command line or harness output: the message
      // names the component that failed, which is what the operator can act on.
      console.error('Garden Hub dashboard: the transport harness could not start');
      transport.peer.close();
      process.exitCode = 1;
    } else {
      const listenHost = server.dashboardBindHost ?? DEFAULT_BIND_HOST;
      const displayHost = listenHost.includes(':') ? `[${listenHost}]` : listenHost;
      // A harness child outlives neither a failed bind nor an ordered close.
      const stopTransport = () => {
        if (transport) transport.peer.close();
      };
      server
        .listen(port, listenHost, function ready() {
          console.log(`Garden Hub dashboard: http://${displayHost}:${this.address().port}/`);
        })
        .on('error', () => {
          console.error(`Garden Hub dashboard could not start on ${listenHost === DEFAULT_BIND_HOST ? 'loopback' : listenHost}`);
          process.exitCode = 1;
          stopTransport();
        });
      // The dashboard installs no signal handler (SIGTERM ends it outright, as
      // documented); a killed hub leaves the child to see its stdin close,
      // which is the protocol's own EOF.
      server.on('close', stopTransport);
    }
  }
}
