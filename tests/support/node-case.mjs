// Test-only bridge from Orca's vitest selection to a `node:test` case.
//
// Orca executes vitest and identifies each required scenario by exactly one
// executed assertion. The behaviour in this repository lives in `node:test`
// files, so a wrapper selects one named case and validates its TAP summary: a
// Node child returning zero is not enough, because Node reports a synthetic
// passing file subtest when no requested name matched.
//
// A named case may be a leaf test or a test that owns subtests. Node reports a
// cancelled subtest (`cancelledByParent`, or a timeout, which Node also counts
// as cancelled) as `not ok` with `code: 'ERR_TEST_FAILURE'` while counting it
// under `# cancelled` rather than `# fail`, so neither a cancelled subtest nor
// the parent that rolls its children up is itself evidence of a failed
// assertion. RED means exactly one subtest in the selected case's subtree
// failed an assertion; every other non-zero outcome is infrastructure.
import { AssertionError } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

// Node counts a test under `# cancelled` (not `# fail`) for these failure
// types: a subtest that outlived its parent, and a timeout. An aborted test is
// counted as a failure, so it is deliberately absent here.
const CANCELLED_FAILURE_TYPES = ['cancelledByParent', 'testTimeoutFailure'];

export function runRaw(fixture, name) {
  const file = fileURLToPath(new URL(`../../${fixture}`, import.meta.url));
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // `NODE_TEST_CONTEXT` marks a process that is already inside a test run; a
  // child that inherits it makes `node --test` skip the file and report no TAP
  // at all. The bridge must always start a fresh run, so drop it.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, [
    '--test', '--test-reporter=tap', `--test-name-pattern=^${escaped}$`, file,
  ], { cwd: root, encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024, env });
}

function infrastructureError(result, message) {
  const stdout = typeof result?.stdout === 'string' ? result.stdout : String(result?.stdout ?? '');
  const stderr = typeof result?.stderr === 'string' ? result.stderr : String(result?.stderr ?? '');
  return new Error(`${message}\n--- node stdout ---\n${stdout}\n--- node stderr ---\n${stderr}`);
}

function exactTotal(result, tap, field, expected) {
  const matches = [...tap.matchAll(new RegExp(`^# ${field} (\\d+)$`, 'gm'))];
  if (matches.length !== 1 || Number(matches[0][1]) !== expected) {
    throw infrastructureError(result, `Missing, ambiguous or unexpected TAP ${field} total`);
  }
}

// Node prints a subtest as a `# Subtest:` header followed by its children and
// only then its own `ok`/`not ok` line, so nesting comes from the indentation
// of the header and result lines -- not from the order tests finish in.
//
// A header is not load-bearing: the reporter emits one for every test it
// starts, but a result line whose name is not escaped into a header by the same
// reporter (a changed or trimmed reporter, a wrapper that rewrites the stream)
// must not turn every case into infrastructure. A result line with no open
// header at its indentation becomes its own node instead.
function parseTap(result, tap) {
  const lines = tap.replace(/\r\n/g, '\n').split('\n');
  const roots = [];
  const stack = [];
  let current = null;
  let inDiagnostic = false;

  for (const line of lines) {
    const header = line.match(/^(\s*)# Subtest: (.+)$/);
    if (header) {
      const indent = header[1].length;
      const node = { indent, name: header[2], outcome: null, fields: [], children: [] };
      while (stack.length > 0 && stack[stack.length - 1].indent >= indent) stack.pop();
      if (stack.length > 0) stack[stack.length - 1].children.push(node);
      else roots.push(node);
      stack.push(node);
      current = null;
      inDiagnostic = false;
      continue;
    }

    const outcome = line.match(/^(\s*)(ok|not ok) (\d+) - (.+)$/);
    if (outcome) {
      const indent = outcome[1].length;
      while (stack.length > 0 && stack[stack.length - 1].indent > indent) stack.pop();
      // A completed node at this same indentation is a sibling that has already
      // reported: pop it so this line attaches to the shared parent instead of
      // clearing the stack and orphaning the tree.
      while (stack.length > 0 && stack[stack.length - 1].indent === indent &&
             stack[stack.length - 1].outcome !== null && stack[stack.length - 1].name !== outcome[4]) {
        stack.pop();
      }
      let node = stack[stack.length - 1];
      if (!node || node.indent !== indent || node.name !== outcome[4]) {
        // No open header for this result line: this reporter prints leaf
        // results without one. The line still names a test at a known
        // indentation, so it becomes a node of its own rather than an error.
        node = { indent, name: outcome[4], outcome: null, fields: [], children: [] };
        if (stack.length > 0 && stack[stack.length - 1].indent < indent) {
          stack[stack.length - 1].children.push(node);
        } else {
          roots.push(node);
          stack.length = 0;
        }
        stack.push(node);
      }
      node.outcome = outcome[2];
      node.number = outcome[3];
      current = node;
      inDiagnostic = false;
      continue;
    }

    if (line.trim() === '---') {
      inDiagnostic = true;
    } else if (line.trim() === '...') {
      inDiagnostic = false;
    } else if (current && inDiagnostic) {
      current.fields.push(line.trim());
    }
  }

  return roots;
}

function descendantsOf(node) {
  return node.children.flatMap((child) => [child, ...descendantsOf(child)]);
}

function everyNode(roots) {
  return roots.flatMap((node) => [node, ...descendantsOf(node)]);
}

function hasField(node, field) {
  return node.fields.includes(field);
}

function isSuite(node) {
  return hasField(node, "type: 'suite'");
}

function isCancelled(node) {
  return CANCELLED_FAILURE_TYPES.some((type) => hasField(node, `failureType: '${type}'`));
}

// A failing assertion is the only outcome Orca may read as RED: Node unwraps
// the user's `AssertionError` into these four fields.
function isAssertionFailure(node) {
  return !isSuite(node) &&
    hasField(node, "failureType: 'testCodeFailure'") &&
    hasField(node, "code: 'ERR_ASSERTION'") &&
    hasField(node, "name: 'AssertionError'");
}

// A parent reports its children's failures as its own by rolling them up, so a
// roll-up is not a second failure.
function isRollUp(node) {
  return hasField(node, "failureType: 'subtestsFailed'");
}

// Node counts reported suites separately from tests, so `# tests`, `# pass`,
// `# fail` and `# cancelled` only count non-suite nodes; a parent test that
// owns subtests is still counted as a test. Only the counters the RED /
// GREEN classification depends on are pinned, so a Node version that adds or
// omits a counter does not turn every case into infrastructure.
function verifyTotals(result, tap, roots) {
  const nodes = everyNode(roots);
  const tests = nodes.filter((node) => !isSuite(node));
  exactTotal(result, tap, 'tests', tests.length);
  exactTotal(result, tap, 'pass', tests.filter((node) => node.outcome === 'ok').length);
  exactTotal(result, tap, 'fail', tests.filter((node) =>
    node.outcome === 'not ok' && !isCancelled(node)).length);
  exactTotal(result, tap, 'cancelled', tests.filter(isCancelled).length);
  exactTotal(result, tap, 'skipped', 0);
  exactTotal(result, tap, 'todo', 0);
}

export function checkNodeResult(result, name) {
  if (typeof name !== 'string' || !name || /[\r\n]/.test(name)) {
    throw infrastructureError(result, 'An exact single-line subtest name is required');
  }
  if (!result || result.error || result.signal !== null || typeof result.stdout !== 'string' ||
      typeof result.stderr !== 'string' || ![0, 1].includes(result.status)) {
    throw infrastructureError(result, 'The node:test child could not complete normally');
  }
  const tap = result.stdout;
  if (/^(?:ok|not ok)\s+\d+\s+-.*#\s*(?:SKIP|TODO)\b/im.test(tap)) {
    throw infrastructureError(result, 'TAP contains a skipped or TODO test');
  }

  const roots = parseTap(result, tap);
  if (roots.length !== 1 || roots[0].name !== name) {
    throw infrastructureError(result, 'TAP subtest names do not match the expected case');
  }
  const selected = roots[0];
  const expectedOutcome = result.status === 0 ? 'ok' : 'not ok';
  if (selected.outcome !== expectedOutcome) {
    throw infrastructureError(result, 'TAP result does not match the requested case and child exit');
  }
  verifyTotals(result, tap, roots);

  if (selected.outcome === 'ok') {
    return 1;
  }

  // RED means the selected case's subtree holds exactly one failed assertion
  // and nothing else that failed. A cancelled subtest is not a failure -- Node
  // reports it as `not ok` but counts it under `# cancelled` -- and a parent
  // rolling its children up is not a second failure.
  const subtree = [selected, ...descendantsOf(selected)];
  const assertionFailures = subtree.filter(isAssertionFailure);
  const otherFailures = subtree.filter((node) =>
    node.outcome === 'not ok' && !isCancelled(node) && !isRollUp(node) && !isAssertionFailure(node));

  if (assertionFailures.length !== 1 || otherFailures.length !== 0) {
    throw infrastructureError(result, 'The failed Node case is not a uniquely identified assertion failure');
  }

  throw new AssertionError({ message: `The named Node subtest failed an assertion:\n--- node stdout ---\n${tap}\n--- node stderr ---\n${result.stderr}` });
}

export function runNodeCase(fixture, name) {
  return checkNodeResult(runRaw(fixture, name), name);
}
