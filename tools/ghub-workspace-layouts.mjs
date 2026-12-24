// Saved workspace layouts (#182): an agent proposes a panel layout, the owner previews and
// approves it, and the dashboard restores it after a restart in the same workspace only.
//
// The saved file holds a layout reference and its approved revision: panel titles, the
// built-in view each panel opens, the data sources it reads and the local action IDs it may
// show. It never holds rows, tokens or pending commands; the page fetches current data
// through the routes it already uses. The file lives where the owner configuration names it,
// and a path inside the agent workspace is refused, so agent-written content cannot approve.
import { createHash } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import canonicalize from 'canonicalize';
import { layoutReplaces, layoutShows } from './ghub-layout-rules.ts';

export const LAYOUT_SCHEMA = 1;
// Data projections the dashboard already authorizes (#172, #173). A layout only names them.
export const LAYOUT_SOURCES = Object.freeze(['works', 'queue', 'events', 'agents', 'sessions', 'github', 'milestones']);
// Built-in views a panel may open by local navigation.
export const LAYOUT_VIEWS = Object.freeze(['floor', 'track', 'mail', 'project', 'crew', 'meeting', 'shift', 'status', 'review', 'escalations']);
// Local actions only. Nothing here writes, and none is replayed on reload.
export const LAYOUT_ACTIONS = Object.freeze(['open-view', 'refresh']);
export const LAYOUT_LIMITS = Object.freeze({ components: 12, title: 80, workspace: 400, fileBytes: 256 * 1024 });

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const PROPOSAL_KEYS = new Set(['schema', 'workspace', 'version', 'dataSources', 'actionIds', 'components']);
const COMPONENT_KEYS = new Set(['id', 'type', 'title', 'view', 'source']);

const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const flag = value => (value ? 1 : 0);

function uniqueList(value, allowed, field, { min = 0 } = {}) {
  if (!Array.isArray(value) || value.length < min || value.length > allowed.length) throw new Error(`${field} must be a list of known names`);
  if (!value.every(item => typeof item === 'string' && allowed.includes(item))) throw new Error(`${field} must contain only known names`);
  if (new Set(value).size !== value.length) throw new Error(`${field} must not repeat a name`);
  return [...value];
}

// Returns { ok: true, layout } with a clean copy, or { ok: false, error }. Unknown keys are
// refused, so a manifest cannot carry HTML, scripts, URLs or file paths in a field we ignore.
export function validateLayoutProposal(raw) {
  try {
    if (!plainObject(raw)) throw new Error('a layout must be an object');
    for (const key of Object.keys(raw)) if (!PROPOSAL_KEYS.has(key)) throw new Error(`unknown layout field: ${key.slice(0, 40)}`);
    if (raw.schema !== LAYOUT_SCHEMA) throw new Error(`schema must be ${LAYOUT_SCHEMA}`);
    if (typeof raw.workspace !== 'string' || raw.workspace === '' || raw.workspace.length > LAYOUT_LIMITS.workspace) throw new Error('workspace must be a non-empty string');
    if (typeof raw.version !== 'string' || !VERSION_PATTERN.test(raw.version)) throw new Error('version must be a short version string');
    const dataSources = uniqueList(raw.dataSources, LAYOUT_SOURCES, 'dataSources', { min: 1 });
    const actionIds = uniqueList(raw.actionIds, LAYOUT_ACTIONS, 'actionIds');
    const list = raw.components;
    if (!Array.isArray(list) || list.length === 0 || list.length > LAYOUT_LIMITS.components) throw new Error(`components must hold 1 to ${LAYOUT_LIMITS.components} panels`);
    const ids = new Set();
    const components = list.map(component => {
      if (!plainObject(component)) throw new Error('each component must be an object');
      for (const key of Object.keys(component)) if (!COMPONENT_KEYS.has(key)) throw new Error(`unknown component field: ${key.slice(0, 40)}`);
      if (component.type !== 'panel') throw new Error('component type must be panel');
      if (typeof component.id !== 'string' || !ID_PATTERN.test(component.id) || ids.has(component.id)) throw new Error('component ids must be unique short names');
      ids.add(component.id);
      if (typeof component.title !== 'string' || component.title.trim() === '' || component.title.length > LAYOUT_LIMITS.title) throw new Error(`component title must be 1 to ${LAYOUT_LIMITS.title} characters`);
      if (!LAYOUT_VIEWS.includes(component.view)) throw new Error('component view must be a built-in view');
      if (!dataSources.includes(component.source)) throw new Error('component source must be one of the layout dataSources');
      return { id: component.id, type: 'panel', title: component.title, view: component.view, source: component.source };
    });
    if (components.length > 0 && !actionIds.includes('open-view')) throw new Error('panels open their view, so actionIds must include open-view');
    return { ok: true, layout: { schema: LAYOUT_SCHEMA, workspace: raw.workspace, version: raw.version, dataSources, actionIds, components } };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

export function layoutDigest(layout) {
  return createHash('sha256').update(canonicalize(layout)).digest('hex');
}

function inside(child, parent) {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

// filePath: owner-configured store file. workspace: the one workspace this server reads,
// named out of band (never from a request). grantedSources: the sources the owner
// configuration grants now; a saved layout naming any other source is disabled.
export function createLayoutStore({ filePath, workspace, grantedSources = LAYOUT_SOURCES, clock = () => new Date() }) {
  const granted = new Set(grantedSources);
  const usable = typeof workspace === 'string' && workspace !== '' && typeof filePath === 'string' && isAbsolute(filePath);
  const unusableReason = !usable ? 'not-configured' : inside(filePath, workspace) ? 'store-in-workspace' : null;

  // Every read goes back to the file, so a restart, a hand edit or a removed file is seen
  // at once. A file that cannot be parsed is reported, and never overwritten.
  function read() {
    let text;
    try {
      text = readFileSync(filePath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return { ok: true, data: { schema: LAYOUT_SCHEMA, workspaces: {} } };
      return { ok: false };
    }
    if (text.length > LAYOUT_LIMITS.fileBytes) return { ok: false };
    try {
      const data = JSON.parse(text);
      if (!plainObject(data) || !plainObject(data.workspaces)) return { ok: false };
      return { ok: true, data };
    } catch {
      return { ok: false };
    }
  }

  function write(data) {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    const temp = `${filePath}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, filePath);
  }

  const allGranted = layout => layout.dataSources.every(source => granted.has(source));

  // A saved revision is shown only when it belongs to this workspace, still validates and
  // is still granted. If the newest fails, the previous approved one is tried.
  function judge(saved) {
    if (!plainObject(saved) || !Number.isInteger(saved.revision)) return { shown: false, reason: 'invalid' };
    const checked = validateLayoutProposal(saved.layout);
    const matches = flag(checked.ok && checked.layout.workspace === workspace);
    const valid = flag(checked.ok);
    const grantedNow = flag(checked.ok && allGranted(checked.layout));
    if (layoutShows(matches, valid, grantedNow) === 1) return { shown: true, layout: checked.layout };
    return { shown: false, reason: !valid ? 'invalid' : !matches ? 'workspace-mismatch' : 'revoked' };
  }

  function active() {
    if (unusableReason) return { status: 'unavailable', reason: unusableReason };
    const file = read();
    if (!file.ok) return { status: 'unavailable', reason: 'store-unreadable' };
    const entry = file.data.workspaces[workspace];
    if (!plainObject(entry) || !plainObject(entry.current)) return { status: 'none' };
    const current = judge(entry.current);
    if (current.shown) {
      return { status: 'active', revision: entry.current.revision, approvedAt: entry.current.approvedAt ?? null, digest: layoutDigest(current.layout), layout: current.layout };
    }
    const previous = plainObject(entry.previous) ? judge(entry.previous) : { shown: false };
    if (previous.shown && current.reason === 'invalid') {
      return { status: 'active', fallback: true, reason: current.reason, revision: entry.previous.revision, approvedAt: entry.previous.approvedAt ?? null, digest: layoutDigest(previous.layout), layout: previous.layout };
    }
    return { status: 'disabled', reason: current.reason };
  }

  function preview(raw) {
    const checked = validateLayoutProposal(raw);
    if (!checked.ok) return { status: 'invalid', error: checked.error };
    if (checked.layout.workspace !== workspace) return { status: 'invalid', error: 'the layout names another workspace' };
    const missing = checked.layout.dataSources.filter(source => !granted.has(source));
    return { status: 'valid', layout: checked.layout, digest: layoutDigest(checked.layout), grantsMissing: missing };
  }

  // owner: the caller proved the owner credential. digest: what the owner previewed.
  function approve(raw, digest, owner) {
    if (unusableReason) return { status: 'unavailable', reason: unusableReason };
    const seen = preview(raw);
    const valid = flag(seen.status === 'valid' && seen.grantsMissing.length === 0);
    const previewed = flag(valid === 1 && typeof digest === 'string' && digest === seen.digest);
    if (layoutReplaces(flag(owner), valid, previewed) !== 1) {
      if (!owner) return { status: 'refused', reason: 'not-owner' };
      if (seen.status !== 'valid') return { status: 'invalid', error: seen.error };
      if (seen.grantsMissing.length) return { status: 'invalid', error: `not granted: ${seen.grantsMissing.join(', ')}` };
      return { status: 'refused', reason: 'not-previewed' };
    }
    const file = read();
    if (!file.ok) return { status: 'unavailable', reason: 'store-unreadable' };
    const prior = file.data.workspaces[workspace];
    const priorCurrent = plainObject(prior) && plainObject(prior.current) ? prior.current : null;
    const keep = priorCurrent && judge(priorCurrent).shown ? priorCurrent : (plainObject(prior) && plainObject(prior.previous) ? prior.previous : null);
    const revision = Math.max(priorCurrent?.revision ?? 0, prior?.previous?.revision ?? 0) + 1;
    const current = { revision, approvedAt: clock().toISOString(), layout: seen.layout };
    file.data.schema = LAYOUT_SCHEMA;
    file.data.workspaces[workspace] = keep ? { current, previous: keep } : { current };
    write(file.data);
    return { status: 'active', revision, approvedAt: current.approvedAt, digest: seen.digest, layout: seen.layout };
  }

  function disable() {
    if (unusableReason) return { status: 'unavailable', reason: unusableReason };
    const file = read();
    if (!file.ok) return { status: 'unavailable', reason: 'store-unreadable' };
    if (file.data.workspaces[workspace] !== undefined) {
      delete file.data.workspaces[workspace];
      write(file.data);
    }
    return { status: 'none' };
  }

  return { active, preview, approve, disable };
}
