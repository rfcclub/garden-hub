// ghub-session-changes - the changes view for one session workspace (#94).
//
// The event log carries no workspace for a session, and the ACP adapter never
// reads a harness's files. So this reader is explicit about what it needs: a
// workspace path the caller already trusts (the operator's own configuration),
// never a path taken from a session record or a relayed instruction.
//
// It reads a workspace, not a pull request: `git status` for what changed and
// `git diff --numstat` for how much. The GitHub-backed diff reader
// (ghub-dashboard-github.mjs) answers a different question and is not reused.
//
// Two honesty rules, because a changes view is easy to make lie:
//
//   1. An unreadable workspace is reported as `unavailable`, never as a clean
//      one. A git failure, a missing directory or output that cannot be
//      parsed each produce a stated reason; an empty `files` array with
//      `source: "available"` is only ever a workspace git could read and that
//      really has no changes.
//   2. A bounded read says it was bounded. `truncated` and `dropped` report
//      what the cap withheld, the same discipline the session page follows.
//
// What crosses the boundary is a path and two counts. No file content and no
// diff hunks are read here: the view says what changed and how much, and a
// caller who wants the patch asks for it through its own authenticated read.

import { execFile } from 'node:child_process';

// A workspace path is the operator's, so it is passed as one argv element to
// git and never through a shell. `--` separates it from any revision.
const GIT_TIMEOUT_MS = 5000;
const MAX_FILES = 500;
const MAX_PATH_LENGTH = 1024;

// The status codes `git status --porcelain=v1` reports, mapped to one word so
// a reader does not have to know git's two-letter codes. Both sides of a
// rename are represented on purpose: a rename is one change with two paths.
const STATUS_WORDS = new Map([
  ['M', 'modified'],
  ['A', 'added'],
  ['D', 'deleted'],
  ['R', 'renamed'],
  ['C', 'copied'],
  ['U', 'unmerged'],
  ['?', 'untracked'],
  ['!', 'ignored'],
]);

export class SessionChangesError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SessionChangesError';
    this.code = code;
  }
}

function git(args, { runner, cwd, input }) {
  if (typeof runner === 'function') return runner(args, { cwd, input });
  return new Promise((resolve, reject) => {
    const child = execFile('git', ['-C', cwd, ...args], {
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      // No shell: the workspace path is one argv element, never interpolated.
      shell: false,
      encoding: 'utf8',
    }, (error, stdout) => {
      if (error) {
        reject(new SessionChangesError('git-failed', error.message));
        return;
      }
      resolve(stdout);
    });
    if (input !== undefined && child.stdin) child.stdin.end(input);
  });
}

// A porcelain code is two characters: the index status then the worktree
// status. Either side may be a space, so the word comes from whichever side
// actually reported a change -- `" M"` is a worktree modification, not an
// unclassified change.
function statusWord(code) {
  if (typeof code !== 'string') return 'changed';
  for (const letter of code) {
    if (letter === ' ') continue;
    const word = STATUS_WORDS.get(letter);
    if (word !== undefined) return word;
  }
  return 'changed';
}

/**
 * Parse `git status --porcelain=v1 -z` output into `{ status, path }` rows.
 *
 * The `-z` form is NUL-delimited so a path with a space, a quote or a newline
 * is one record instead of several. For a rename/copy the `-z` format reverses
 * the field order git prints without `-z`: the record after the status field is
 * the *destination* and the next NUL-delimited field is the *source* (git-status
 * documents this as "from -> to becomes to from"). The v1 format carries no
 * similarity score, so the destination field has no score prefix to strip. Both
 * paths are kept, because dropping one half of a rename is a change the owner
 * would not see; the row is rendered `source -> destination`.
 */
export function parsePorcelainZ(text) {
  if (typeof text !== 'string') throw new SessionChangesError('invalid-output', 'git status output must be a string');
  const records = text.split('\u0000').filter((entry) => entry !== '');
  const files = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    const code = record.slice(0, 2);
    const path = record.slice(3);
    if (path === '') continue;
    if (code.startsWith('R') || code.startsWith('C')) {
      // `-z` writes the destination first, so the next record is the source.
      const source = records[index + 1];
      index += 1;
      files.push({ status: statusWord(code), path: source === undefined ? path : `${source} -> ${path}` });
      continue;
    }
    files.push({ status: statusWord(code), path });
  }
  return files;
}

/**
 * Parse `git diff --numstat -z` into a path -> { added, removed } map.
 *
 * A binary file is reported by git as `-\t-\t<path>`; that is a real change
 * whose size git will not count, so it is kept with null counts rather than
 * reported as zero (which would read as an empty edit).
 *
 * A rename (and, with `status.renames=copies`, a copy) carries its two paths
 * in the following NUL-delimited fields, source first and destination second,
 * with an empty path field of its own. The counts belong to the destination,
 * which is the path the status row's `-> ...` half names; reading the record
 * as path-less would drop the rename's line counts entirely.
 */
export function parseNumstatZ(text) {
  if (typeof text !== 'string') throw new SessionChangesError('invalid-output', 'git diff output must be a string');
  const records = text.split('\u0000').filter((entry) => entry !== '');
  const counts = new Map();
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    const firstTab = record.indexOf('\t');
    const secondTab = record.indexOf('\t', firstTab + 1);
    if (firstTab < 0 || secondTab < 0) continue;
    const added = record.slice(0, firstTab);
    const removed = record.slice(firstTab + 1, secondTab);
    let path = record.slice(secondTab + 1);
    if (path === '') {
      // A rename/copy record: the next two fields are source then destination.
      const destination = records[index + 2];
      if (destination === undefined) continue;
      path = destination;
      index += 2;
    }
    counts.set(path, {
      added: added === '-' ? null : Number.parseInt(added, 10),
      removed: removed === '-' ? null : Number.parseInt(removed, 10),
    });
  }
  return counts;
}

function unavailable(reason, message, observedAt) {
  return {
    source: 'unavailable',
    reason,
    message,
    workspace: null,
    observed_at: observedAt,
    files: [],
    total: 0,
    truncated: false,
    dropped: { total: 0 },
    incomplete_reasons: [reason],
  };
}

/**
 * Read the changes in one session workspace.
 *
 * Options:
 *   workspace   the workspace path (required; the operator's own)
 *   now         clock, injected in tests
 *   limit       cap on returned file rows (default 500)
 *   runGit      injected `(args, { cwd }) => Promise<string>`; tests pass one
 *
 * The result always has the same shape, so a client never has to guess:
 * `source` is `available` or `unavailable`, and an unavailable read carries a
 * `reason` and a `message` and never an empty-but-available file list.
 */
export async function readSessionChanges({
  workspace,
  now = () => new Date(),
  limit = MAX_FILES,
  runGit,
} = {}) {
  const observedAt = (() => {
    const value = typeof now === 'function' ? now() : now;
    const instant = value instanceof Date ? value.getTime() : Date.parse(value);
    return Number.isFinite(instant) ? new Date(instant).toISOString() : new Date().toISOString();
  })();

  if (typeof workspace !== 'string' || workspace.trim() === '') {
    return unavailable('no-workspace', 'No workspace is configured for this session', observedAt);
  }
  const cwd = workspace.trim();
  if (cwd.length > MAX_PATH_LENGTH) {
    return unavailable('invalid-workspace', 'The configured workspace path is too long', observedAt);
  }
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new SessionChangesError('invalid-limit', 'limit must be a positive whole number');
  }

  let statusText;
  let numstatText;
  try {
    // Both reads happen before anything is projected: a workspace whose
    // status succeeds but whose numstat fails is unreadable, not "changed
    // files with no sizes".
    statusText = await git(['status', '--porcelain=v1', '-z', '--untracked-files=normal'], { runner: runGit, cwd });
    try {
      numstatText = await git(['diff', '--numstat', '-z', 'HEAD'], { runner: runGit, cwd });
    } catch (diffError) {
      if (!(diffError instanceof SessionChangesError) || diffError.code !== 'git-failed') throw diffError;
      // An unborn repository (no commits yet) rejects `HEAD` with exit 128;
      // confirm `HEAD` is absent before falling back to the empty tree so real
      // `git diff` errors on a committed repository still fail closed.
      let headExists = false;
      try {
        await git(['rev-parse', '--verify', '--quiet', 'HEAD'], { runner: runGit, cwd });
        headExists = true;
      } catch (revError) {
        if (!(revError instanceof SessionChangesError) || revError.code !== 'git-failed') throw diffError;
      }
      if (headExists) throw diffError;
      const emptyTree = (await git(['hash-object', '-t', 'tree', '--stdin'], { runner: runGit, cwd, input: '' })).trim();
      numstatText = await git(['diff', '--numstat', '-z', emptyTree], { runner: runGit, cwd });
    }
  } catch (error) {
    if (error instanceof SessionChangesError && error.code === 'git-failed') {
      return unavailable('git-failed', 'The workspace could not be read by git', observedAt);
    }
    throw error;
  }

  let statusRows;
  let counts;
  try {
    statusRows = parsePorcelainZ(statusText);
    counts = parseNumstatZ(numstatText);
  } catch {
    // Output that cannot be parsed is a read that failed, never a quiet empty
    // list: an unreadable diff rendered as an empty one is the defect.
    return unavailable('unreadable-diff', 'The workspace reported output this reader could not parse', observedAt);
  }

  const rows = statusRows.map((row) => {
    // A rename's numstat row is keyed by the target path.
    const target = row.status === 'renamed' || row.status === 'copied'
      ? row.path.split(' -> ').at(-1)
      : row.path;
    const count = counts.get(target);
    return {
      status: row.status,
      path: row.path.slice(0, MAX_PATH_LENGTH),
      added: count?.added ?? null,
      removed: count?.removed ?? null,
    };
  });

  const truncated = rows.length > limit;
  const shown = truncated ? rows.slice(0, limit) : rows;
  return {
    source: 'available',
    reason: null,
    message: null,
    workspace: cwd,
    observed_at: observedAt,
    files: shown,
    total: rows.length,
    truncated,
    dropped: { total: truncated ? rows.length - shown.length : 0 },
    incomplete_reasons: truncated ? ['truncated'] : [],
  };
}

// --- HTTP route -----------------------------------------------------------

export const SESSION_CHANGES_PATH = '/api/sessions/changes';

/**
 * The read is authenticated like the session page and takes its workspace from
 * the injected resolver (the operator's configuration), never from the query
 * string: a request cannot choose a directory to read.
 */
export function matchSessionChangesRead(url) {
  if (url.pathname === SESSION_CHANGES_PATH) return { kind: 'changes' };
  return null;
}
