// Read-only, bounded GitHub projections for the local dashboard.
import { createGithubTransport } from './ghub-github-transport.mjs';

const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,98}\/[A-Za-z0-9._-]{1,100}$/;
const validRepository = value => typeof value === 'string' && REPOSITORY.test(value) &&
  !['.', '..'].includes(value.split('/')[1]);
const SHA = /^[a-f0-9]{40}$/;
const isSha = value => typeof value === 'string' && SHA.test(value);

const MAX_JSON_BYTES = 1024 * 1024;
const MAX_DIFF_BYTES = 256 * 1024;
const MAX_ROWS = 100;
const MAX_IN_FLIGHT = 4;
const TIMEOUT_MS = 10_000;
const COARSE_REASONS = new Set(['rate-limited', 'auth-failed']);
const transportReason = error => (error && COARSE_REASONS.has(error.reason) ? error.reason : null);

export class GithubInputError extends Error {
  constructor(status) {
    super('Invalid request');
    this.status = status;
  }
}

const boundedText = (value, limit) => typeof value === 'string' ? value.slice(0, limit) : '';
function utf8Prefix(value, maxBytes) {
  let text = Buffer.from(value, 'utf8').subarray(0, maxBytes).toString('utf8');
  while (Buffer.byteLength(text, 'utf8') > maxBytes) text = text.slice(0, -1);
  return text;
}
function numberOf(value) {
  if (typeof value !== 'string' || !/^[1-9]\d{0,8}$/.test(value)) throw new GithubInputError(400);
  return Number(value);
}
function prProjection(value, number) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.number !== number ||
      !isSha(value.head?.sha) || typeof value.title !== 'string' ||
      !['open', 'closed'].includes(value.state) ||
      (value.body != null && typeof value.body !== 'string')) throw new Error('unavailable');
  const title = value.title;
  const body = typeof value.body === 'string' ? value.body : '';
  return {
    number, title: title.slice(0, 500), titleTruncated: title.length > 500,
    body: body.slice(0, 12000), bodyTruncated: body.length > 12000,
    bodyMissing: !Object.hasOwn(value, 'body'),
    state: boundedText(value.state, 30), stateTruncated: typeof value.state === 'string' && value.state.length > 30,
    head: value.head.sha,
    base: isSha(value.base?.sha) ? value.base.sha : null,
  };
}

// This is a bounded recognition check, not a full patch validator. Each
// visible file section must have a recognisable change, not just a header.
function recognizableDiff(text) {
  if (!text.startsWith('diff --git ')) return false;
  const sections = text.split(/(?=^diff --git )/m);
  return sections.length > 0 && sections.every(section => {
    if (!/^diff --git [^\r\n]+ [^\r\n]+\r?\n/.test(section)) return false;
    const hunk = section.search(/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m);
    // After the hunk header, +++ and --- can be actual changed content.
    const hasHunkChange = hunk >= 0 && section.slice(hunk).split(/\r?\n/).slice(1)
      .some(line => line.startsWith('+') || line.startsWith('-'));
    const patch = /^--- .+$/m.test(section) && /^\+\+\+ .+$/m.test(section) && hasHunkChange;
    const rename = /^rename from .+$/m.test(section) && /^rename to .+$/m.test(section);
    const mode = /^old mode \d{6}\r?$/m.test(section) && /^new mode \d{6}\r?$/m.test(section);
    const binary = /^Binary files .+ and .+ differ\r?$/m.test(section) ||
      (/^GIT binary patch\r?$/m.test(section) && /^(?:literal|delta) \d+\r?$/m.test(section));
    // Git omits hunks for added or deleted empty files. Accept that form only
    // with an index naming the SHA-1 empty blob and the zero side.
    const index = section.match(/^index ([a-f0-9]{7,40})\.\.([a-f0-9]{7,40})(?: .*)?\r?$/m);
    const emptyBlob = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';
    const emptyFile = index && (
      (/^new file mode \d{6}\r?$/m.test(section) && /^0+$/.test(index[1]) && emptyBlob.startsWith(index[2])) ||
      (/^deleted file mode \d{6}\r?$/m.test(section) && emptyBlob.startsWith(index[1]) && /^0+$/.test(index[2]))
    );
    return patch || rename || mode || binary || emptyFile;
  });
}

export function createGithubReader({ repositories, run,
  approvalLabels = { requested: 'orca:intent', approved: 'orca:approved', also: [], skip: ['orca:backlog'] },
  intentPath = 'openspec/changes/{change}/intent.md',
}) {
  const intentPattern = intentPath === null ? null : new RegExp('^' + intentPath.split('/').map(segment =>
    segment === '{change}' ? '[A-Za-z0-9][A-Za-z0-9._-]{0,99}' : segment.replaceAll('.', '\\.')
  ).join('/') + '$');
  // Preserve the dashboard's existing configuration acceptance rules. Values
  // unsafe for an API path are never exposed or passed to the child process.
  const allowed = new Map(repositories.filter(validRepository).map(value => [value.toLowerCase(), value]));
  run ??= createGithubTransport([...allowed.values()], intentPattern);
  let inFlight = 0;

  function repoName(value) {
    if (!validRepository(value)) throw new GithubInputError(400);
    const canonical = allowed.get(value.toLowerCase());
    if (!canonical) throw new GithubInputError(403);
    return canonical;
  }
  async function withinLimit(operation) {
    if (inFlight >= MAX_IN_FLIGHT) throw new Error('unavailable');
    inFlight++;
    try { return await operation(); } finally { inFlight--; }
  }
  async function output(args, limit = MAX_JSON_BYTES) {
    const result = await run(args, limit);
    if (!result || typeof result.text !== 'string') throw new Error('unavailable');
    return { text: utf8Prefix(result.text, limit),
      truncated: !!result.truncated || Buffer.byteLength(result.text, 'utf8') > limit,
      linkPresent: result.linkPresent === true };
  }
  async function readJson(args) {
    const result = await output(args);
    if (result.truncated) throw new Error('unavailable');
    return { value: JSON.parse(result.text), linkPresent: result.linkPresent };
  }
  const api = path => ['api', path, '--hostname', 'github.com'];

  // Only a single matching changed intent file on the selected same-repository
  // head is sufficient. The PR description is never used as an intent source.
  async function readIntent(repo, number, head, sourceRepo, onReason) {
    const unavailable = { status: 'unavailable' };
    if (!intentPattern) return { status: 'disabled' };
    if (typeof sourceRepo !== 'string' || sourceRepo.toLowerCase() !== repo.toLowerCase()) return unavailable;
    try {
      const { value: files, linkPresent } = await readJson(api(`repos/${repo}/pulls/${number}/files?per_page=100`));
      if (linkPresent || !Array.isArray(files) || files.length >= MAX_ROWS) return unavailable;
      // A malformed row can hide a second intent, so do not infer uniqueness
      // from only the well-formed subset. Removed files are valid but cannot
      // supply intent at the selected head.
      if (files.some(file => !file || typeof file !== 'object' || Array.isArray(file) ||
          typeof file.filename !== 'string' || !file.filename ||
          !['added', 'removed', 'modified', 'renamed', 'copied', 'changed', 'unchanged'].includes(file.status))) {
        return unavailable;
      }
      const candidates = files.filter(file => intentPattern.test(file.filename) &&
        ['added', 'modified', 'renamed', 'copied', 'changed'].includes(file.status));
      if (candidates.length !== 1) return unavailable;
      const sourcePath = candidates[0].filename;
      const encodedPath = sourcePath.split('/').map(encodeURIComponent).join('/');
      const { value: file } = await readJson(api(`repos/${repo}/contents/${encodedPath}?ref=${head}`));
      if (!file || file.type !== 'file' || file.path !== sourcePath || file.encoding !== 'base64' ||
          typeof file.content !== 'string') return unavailable;
      const encoded = file.content.replace(/\s/g, '');
      if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) return unavailable;
      const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(encoded, 'base64'));
      return { status: 'available', sourcePath, head, text: text.slice(0, 12000), truncated: text.length > 12000 };
    } catch (error) {
      const reason = transportReason(error);
      if (reason && onReason) onReason(reason);
      return unavailable;
    }
  }

  return {
    repositories: () => [...allowed.values()],
    async milestones(value) {
      const repo = repoName(value);
      return withinLimit(async () => {
        const { value: rows, linkPresent } = await readJson(api(`repos/${repo}/milestones?state=all&per_page=100`));
        if (!Array.isArray(rows)) throw new Error('unavailable');
        let partial = linkPresent || rows.length >= MAX_ROWS;
        const milestones = rows.slice(0, MAX_ROWS).map(row => {
          if (!row || typeof row !== 'object' || Array.isArray(row) ||
              !Number.isSafeInteger(row.number) || row.number <= 0 || typeof row.title !== 'string' ||
              !['open', 'closed'].includes(row.state) || !Number.isSafeInteger(row.open_issues) || row.open_issues < 0 ||
              !Number.isSafeInteger(row.closed_issues) || row.closed_issues < 0 ||
              !Number.isSafeInteger(row.open_issues + row.closed_issues)) throw new Error('unavailable');
          if (row.title.length > 500) partial = true;
          const total = row.open_issues + row.closed_issues;
          return { number: row.number, title: row.title.slice(0, 500), state: row.state,
            open: row.open_issues, closed: row.closed_issues, progress: total === 0 ? null : row.closed_issues / total };
        });
        return { repo, fetchedAt: new Date().toISOString(), partial, milestones };
      });
    },
    async project(value) {
      const repo = repoName(value);
      return withinLimit(async () => {
        const { value: rows, linkPresent } = await readJson(api(`repos/${repo}/issues?state=open&per_page=100`));
        if (!Array.isArray(rows)) throw new Error('unavailable');
        const issues = [];
        const pullRequests = [];
        let partial = linkPresent || rows.length >= MAX_ROWS;
        for (const row of rows.slice(0, MAX_ROWS)) {
          if (!row || typeof row !== 'object' || Array.isArray(row) ||
              !Number.isSafeInteger(row.number) || row.number < 1 ||
              typeof row.title !== 'string' || !['open', 'closed'].includes(row.state) ||
              (Object.hasOwn(row, 'pull_request') &&
               (!row.pull_request || typeof row.pull_request !== 'object' || Array.isArray(row.pull_request)))) {
            throw new Error('unavailable');
          }
          const title = row.title;
          const item = {
            number: row.number, title: title.slice(0, 500), titleTruncated: title.length > 500,
            state: boundedText(row.state, 30),
          };
          if (item.titleTruncated || (typeof row.state === 'string' && row.state.length > 30)) partial = true;
          if (row.pull_request) pullRequests.push(item);
          else {
            const labels = Array.isArray(row.labels) && row.labels.every(label => typeof label?.name === 'string')
              ? row.labels.map(label => label.name) : null;
            // GitHub label names are case-insensitive, and the approve route compares them that way.
            const lower = labels?.map(label => label.toLowerCase());
            const has = label => lower.includes(label.toLowerCase());
            item.intentApprovalRequested = labels && approvalLabels
              ? [approvalLabels.requested, ...(approvalLabels.also ?? [])].some(has) &&
                !has(approvalLabels.approved) && !(approvalLabels.skip ?? []).some(has)
              : null;
            if (typeof row.updated_at === 'string') item.updatedAt = boundedText(row.updated_at, 40);
            if (typeof row.created_at === 'string') item.createdAt = boundedText(row.created_at, 40);
            issues.push(item);
          }
        }
        return { repo, fetchedAt: new Date().toISOString(), partial, issues, pullRequests };
      });
    },
    // Two reads only: enough to colour a work order without fetching the diff.
    async reviewState(value, inputNumber) {
      const repo = repoName(value);
      const number = numberOf(inputNumber);
      return withinLimit(async () => {
        const path = `repos/${repo}/pulls/${number}`;
        const { value: pr } = await readJson(api(path));
        const { value: rows, linkPresent } = await readJson(api(`${path}/reviews?per_page=100`));
        if (!pr || !isSha(pr.head?.sha) || !Array.isArray(rows)) throw new Error('unavailable');
        const latest = new Map();
        for (const row of rows) {
          if (['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(row?.state) && row.user?.login) latest.set(row.user.login, row);
        }
        const verdicts = [...latest.values()];
        const partial = linkPresent || rows.length >= MAX_ROWS;
        let state = 'open';
        if (verdicts.some(row => row.state === 'CHANGES_REQUESTED')) state = 'changes';
        else if (!partial && verdicts.some(row => row.state === 'APPROVED' && row.commit_id === pr.head.sha)) {
          // "clean" is GitHub's own verdict: no conflict, required and reported checks pass.
          state = pr.mergeable_state === 'clean' && pr.draft !== true ? 'ready' : 'approved';
        }
        return { repo, number, state, fetchedAt: new Date().toISOString() };
      });
    },
    async review(value, inputNumber) {
      const repo = repoName(value);
      const number = numberOf(inputNumber);
      return withinLimit(async () => {
        const path = `repos/${repo}/pulls/${number}`;
        const { value: initial } = await readJson(api(path));
        const pr = prProjection(initial, number);
        const failureReasons = new Set();
        const noteReason = error => {
          const reason = transportReason(error);
          if (reason) failureReasons.add(reason);
        };
        let rows = [], reviewsPartial = false;
        try {
          const result = await readJson(api(`${path}/reviews?per_page=100`));
          if (!Array.isArray(result.value)) throw new Error('unavailable');
          rows = result.value;
          reviewsPartial = result.linkPresent || rows.length >= MAX_ROWS;
        } catch (error) {
          // The PR identity is known, but its review list could not be read.
          noteReason(error);
          reviewsPartial = true;
        }
        const reviews = [];
        let reviewMetadataTruncated = false;
        for (const row of rows.slice(0, MAX_ROWS)) {
          if (!row || typeof row !== 'object' || Array.isArray(row) ||
              !['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED', 'PENDING'].includes(row.state) ||
              (row.user != null && (typeof row.user !== 'object' || Array.isArray(row.user) ||
                typeof row.user.login !== 'string' || !row.user.login)) ||
              (row.commit_id != null && !isSha(row.commit_id)) ||
              (row.body != null && typeof row.body !== 'string') ||
              (row.submitted_at != null && typeof row.submitted_at !== 'string')) {
            reviewsPartial = true;
            continue;
          }
          if (['user', 'commit_id', 'body', 'submitted_at'].some(key => !Object.hasOwn(row, key))) reviewsPartial = true;
          const commit = isSha(row.commit_id) ? row.commit_id : null;
          const body = typeof row.body === 'string' ? row.body : '';
          if ((typeof row.user?.login === 'string' && row.user.login.length > 100) ||
              (typeof row.state === 'string' && row.state.length > 30) ||
              (typeof row.submitted_at === 'string' && row.submitted_at.length > 40)) reviewMetadataTruncated = true;
          reviews.push({ author: row.user == null ? null : boundedText(row.user.login, 100), state: boundedText(row.state, 30),
            commit, matchesHead: commit ? commit === pr.head : null,
            body: body.slice(0, 4000), bodyTruncated: body.length > 4000,
            submittedAt: boundedText(row.submitted_at, 40) });
        }
        let diff = '', diffAvailable = false, diffTruncated = false;
        try {
          const result = await output([...api(path), '-H', 'Accept: application/vnd.github.v3.diff'], MAX_DIFF_BYTES);
          // Truncation is an independent observation: an incomplete header
          // can make this prefix unrecognizable without undoing the byte cap.
          diffTruncated = result.truncated;
          // Unexpected JSON, HTML or empty output is not evidence of a diff.
          // Empty PRs remain unavailable until a trustworthy emptiness check
          // exists; this intentionally errs on the side of incomplete.
          if (!recognizableDiff(result.text)) throw new Error('unavailable');
          diff = result.text;
          diffAvailable = true;
        } catch (error) { noteReason(error); /* Expose only an unavailable state. */ }
        let intent = !intentPattern ? { status: 'disabled' } : pr.base ? await readIntent(repo, number, pr.head, initial.head?.repo?.full_name, reason => failureReasons.add(reason))
          : { status: 'unavailable' };
        let headChanged = null, baseChanged = null;
        try {
          const final = prProjection((await readJson(api(path))).value, number);
          headChanged = final.head !== pr.head;
          if (pr.base && final.base) baseChanged = final.base !== pr.base;
        } catch (error) { noteReason(error); /* Unknown if the second metadata read fails. */ }
        // File listing and diff depend on both refs. Two matching observations
        // are a useful check but are not an atomic snapshot.
        if (intentPattern && (headChanged !== false || baseChanged !== false)) intent = { status: 'unavailable' };
        const incompleteReasons = [];
        if (!diffAvailable) incompleteReasons.push('diff-unavailable');
        if (diffTruncated) incompleteReasons.push('diff-truncated');
        if (reviewsPartial) incompleteReasons.push('reviews-partial');
        if (pr.titleTruncated) incompleteReasons.push('pr-title-truncated');
        if (pr.bodyMissing) incompleteReasons.push('pr-description-unavailable');
        if (pr.bodyTruncated) incompleteReasons.push('pr-description-truncated');
        if (pr.stateTruncated) incompleteReasons.push('pr-state-truncated');
        if (reviews.some(review => review.bodyTruncated)) incompleteReasons.push('review-body-truncated');
        if (reviewMetadataTruncated) incompleteReasons.push('review-metadata-truncated');
        if (intent.status === 'unavailable') incompleteReasons.push('intent-unavailable');
        else if (intent.truncated) incompleteReasons.push('intent-truncated');
        if (headChanged === null) incompleteReasons.push('head-unverified');
        else if (headChanged) incompleteReasons.push('head-changed');
        if (baseChanged === null) incompleteReasons.push('base-unverified');
        else if (baseChanged) incompleteReasons.push('base-changed');
        for (const reason of failureReasons) incompleteReasons.push(reason);
        return { repo, ...pr, reviews, reviewsPartial, diff, diffAvailable, diffTruncated,
          headChanged, baseChanged, intent, complete: incompleteReasons.length === 0, incompleteReasons,
          fetchedAt: new Date().toISOString() };
      });
    },
  };
}
