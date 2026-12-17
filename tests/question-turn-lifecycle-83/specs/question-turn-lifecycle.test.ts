import { expect, test } from 'vitest';
import { runNodeCase } from '../../support/node-case.mjs';

// Orca executes vitest; the question lifecycle lives in `node:test`
// (tools/ghub-transport-questions.test.mjs). Each required scenario ID in this
// change gets one vitest assertion that selects the named Node case and
// validates its TAP summary, so a missing or renamed case is an infrastructure
// failure rather than a silent pass.
//
// Two spec scenarios are both asserted by PERMISSION-13, which pins the two
// halves of an unconfirmed and a confirmed cancellation in one case; the other
// eight map one spec id to one Node case.
const FIXTURE = 'tools/ghub-transport-questions.test.mjs';
const CASES = {
  'a-question-is-answerable-only-while-its-turn-is-alive-the-turn-ends-normally':
    'PERMISSION-12: a question is cancelled when its turn ends normally',
  'a-question-is-answerable-only-while-its-turn-is-alive-the-harness-confirms-a-cancellation':
    'PERMISSION-13: a question is cancelled when the hub cancels the turn, but not before the harness confirms',
  'a-question-is-answerable-only-while-its-turn-is-alive-a-cancellation-the-harness-has-not-confirmed':
    'PERMISSION-13: a question is cancelled when the hub cancels the turn, but not before the harness confirms',
  'a-question-is-answerable-only-while-its-turn-is-alive-a-prompt-that-fails':
    'PERMISSION-17: a failed prompt ends its turn, so a stale question cannot outlive it',
  'a-question-is-answerable-only-while-its-turn-is-alive-one-session-s-turn-ends-while-another-is-in-flight':
    'PERMISSION-15: one turn ending leaves another turn\'s question answerable',
  'a-question-outside-any-turn-is-not-attributed-to-a-turn-a-question-asked-before-any-prompt':
    'PERMISSION-16: a question asked outside any turn has no turn to end, and stop still cancels it',
  'a-question-outside-any-turn-is-not-attributed-to-a-turn-a-question-with-no-session-provenance':
    'PERMISSION-1c: a question with no session provenance is never cancelled by a turn ending',
  'a-dropped-transport-cancels-every-question-and-stops-claiming-to-work-the-peer-closes-without-a-protocol-goodbye':
    'PERMISSION-14: a dropped peer cancels every question and stops claiming it is working',
  'a-dropped-transport-cancels-every-question-and-stops-claiming-to-work-an-ordered-shutdown-is-not-a-drop':
    'PERMISSION-18: an ordered stop reports stopped, not failed, and the close it causes is not a drop',
  'a-dropped-transport-cancels-every-question-and-stops-claiming-to-work-a-peer-that-cannot-signal-a-drop':
    'PERMISSION-19: a peer that cannot signal a close still works, and stop still ends its questions',
};

for (const [id, name] of Object.entries(CASES)) {
  test(id, () => {
    expect(runNodeCase(FIXTURE, name)).toBe(1);
  });
}
