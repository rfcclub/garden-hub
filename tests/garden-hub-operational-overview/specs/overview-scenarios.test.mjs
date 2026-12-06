import { spawnSync } from 'node:child_process';
import { expect, test } from 'vitest';
import { checkNodeResult } from '../../dashboard-safe-rowid-20/specs/node-adapter.mjs';

// Orca invokes Vitest, whereas the dashboard's executable cases use node:test.
// Run the named cases rather than treating an unmatched child exit as GREEN.
function nodeCase(file, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const result = spawnSync(process.execPath, [
    '--test', '--test-reporter=tap', `--test-name-pattern=^${escaped}$`, file,
  ], { cwd: process.cwd(), encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 });
  expect(checkNodeResult(result, name)).toBe(1);
}

const work = 'tools/ghub-dashboard-overview-work.test.mjs';
const milestones = 'tools/ghub-dashboard-overview-milestones.test.mjs';
const ui = 'tools/ghub-dashboard-overview-ui.test.mjs';
const base = 'tools/ghub-dashboard.test.mjs';
const uiVisible = 'Floor displays recorded work, projects, review issues and milestone progress as inert text';
const uiUnavailable = 'Floor reports unavailable work and GitHub sources without claiming empty results';

test('bounded-observed-work-available-configured-work', () => {
  nodeCase(work, 'OVERVIEW-WORK-1: only allowlisted non-terminal recorded states cross the HTTP boundary');
  nodeCase(ui, uiVisible);
});

test('bounded-observed-work-data-outside-scope-or-beyond-the-cap', () => {
  nodeCase(work, 'OVERVIEW-WORK-2: the cap follows scope filtering and exposes omitted matching work');
});

test('bounded-observed-work-no-readable-work-source', () => {
  nodeCase(work, 'OVERVIEW-WORK-3: a readable empty database differs from an unavailable source');
  nodeCase(ui, uiUnavailable);
});

test('bounded-observed-work-work-response-across-navigation', () => {
  nodeCase(ui, 'returning to Floor preserves a pending first work observation (settles after return)');
  nodeCase(ui, 'returning to Floor preserves a pending first work observation (settles away)');
  nodeCase(ui, 'work observation failure while away is reported on return without a duplicate request');
});

test('milestone-progress-available-milestones', () => {
  nodeCase(milestones, 'OVERVIEW-MILESTONE-1: selected repository yields bounded counts and honest zero progress');
  nodeCase(ui, uiVisible);
});

test('milestone-progress-unavailable-or-incomplete-milestones', () => {
  nodeCase(milestones, 'OVERVIEW-MILESTONE-2: scope errors never invoke the GitHub reader');
  nodeCase(milestones, 'OVERVIEW-MILESTONE-3: Link or a full page is incomplete even without another fetch');
  nodeCase(milestones, 'OVERVIEW-MILESTONE-4: malformed or inaccessible data is unavailable without private diagnostics');
  nodeCase(ui, uiUnavailable);
});

test('milestone-progress-milestone-response-across-navigation', () => {
  nodeCase(ui, 'returning to Floor preserves a pending first milestone response (settles after return)');
  nodeCase(ui, 'returning to Floor preserves a pending first milestone response (settles away)');
  nodeCase(ui, 'pagehide preserves an in-flight milestone response without rendering it until return');
});

test('existing-read-only-boundaries-external-content', () => {
  nodeCase(work, 'OVERVIEW-WORK-1: only allowlisted non-terminal recorded states cross the HTTP boundary');
  nodeCase(ui, uiVisible);
});

test('existing-read-only-boundaries-existing-dashboard', () => {
  nodeCase(work, 'OVERVIEW-WORK-4: the overview remains GET-only and rejects an untrusted origin');
  nodeCase(base, 'DASH-006: the page and its assets are served with a restrictive policy');
  nodeCase(base, 'DASH-007: only GET from a loopback host and origin is accepted');
  nodeCase(base, 'DASH-008: pagination is bounded and a malformed cursor is rejected');
  nodeCase('tools/ghub-dashboard-slice2.test.mjs', 'Project HTTP: an allowed repo returns real projected issues and pull requests');
  nodeCase('tools/ghub-dashboard-slice2-review.test.mjs', 'Review HTTP: changed head and review on another commit are explicit');
});

test('an unmatched node:test selection cannot become a passing scenario', () => {
  expect(() => nodeCase(work, 'no such operational overview case')).toThrow(/TAP subtest names do not match/);
});
