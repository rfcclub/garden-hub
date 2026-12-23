import test from 'node:test';
import assert from 'node:assert/strict';
import { createGithubReader } from './ghub-dashboard-github.mjs';

const repo = 'sample/project';
const head = 'a'.repeat(40);
const older = 'b'.repeat(40);

function reader(mergeableState, reviews, linkPresent = false) {
  return createGithubReader({ repositories: [repo], run: async args => args[1].includes('/reviews')
    ? { text: JSON.stringify(reviews), linkPresent }
    : { text: JSON.stringify({ head: { sha: head }, draft: false, mergeable_state: mergeableState }) } });
}
const review = (login, state, commit = head) => ({ user: { login }, state, commit_id: commit });

test('REVIEW-STATE-1: merge-ready needs a head approval and a clean merge state', async () => {
  const cases = [
    ['ready', 'clean', [review('one', 'APPROVED')]],
    ['approved', 'blocked', [review('one', 'APPROVED')]],
    ['open', 'clean', [review('one', 'APPROVED', older)]],
    ['open', 'clean', []],
    ['changes', 'clean', [review('one', 'APPROVED'), review('two', 'CHANGES_REQUESTED', older)]],
  ];
  for (const [expected, mergeable, reviews] of cases) {
    assert.equal((await reader(mergeable, reviews).reviewState(repo, '7')).state, expected);
  }
  assert.equal((await reader('clean', [review('one', 'APPROVED')], true).reviewState(repo, '7')).state, 'open');
});
