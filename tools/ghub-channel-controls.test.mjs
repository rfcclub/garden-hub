import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createChannelControls } from './ghub-channel-controls.mjs';

const OPERATOR = 'operator-1';
const CHAT = 'private-chat-1';

function stateRoot() {
  return mkdtempSync(join(tmpdir(), 'ghub-controls-'));
}

function clock(start = '2026-05-01T12:00:00.000Z') {
  let current = new Date(start).getTime();
  return {
    now: () => new Date(current),
    advance: (ms) => {
      current += ms;
    },
  };
}

function catalog() {
  return {
    version: 1,
    defaultModel: 'garden-mini',
    models: [
      { id: 'garden-mini', efforts: ['low', 'medium'] },
      { id: 'garden-pro', efforts: ['low', 'medium', 'high'] },
    ],
  };
}

// A fake messaging endpoint: it only records what the operator would have received.
function fakeEndpoint() {
  const sent = [];
  return { sent, deliver: (value) => sent.push(value) };
}

function scriptedRuntime(script = {}) {
  const calls = [];
  const runtime = {
    calls,
    compact: async ({ conversationId }) => {
      calls.push(['compact', conversationId]);
      return script.compact ? script.compact({ conversationId }) : { status: 'completed' };
    },
    wrapUp: async ({ conversationId }) => {
      calls.push(['wrapup', conversationId]);
      return script.wrapUp ? script.wrapUp({ conversationId }) : { status: 'completed' };
    },
    // The fake runtime implements the whole interface; tests drop a method
    // explicitly when they exercise its unavailable path.
    applyModel: async ({ model }) => {
      calls.push(['applyModel', model]);
      return script.applyModel ? script.applyModel({ model }) : { status: 'completed' };
    },
  };
  return runtime;
}

function controls({
  root = stateRoot(),
  run = scriptedRuntime(),
  time = clock(),
  deadlineMs = 60_000,
  pause = () => false,
  end = fakeEndpoint(),
  channel = {},
} = {}) {
  const controller = createChannelControls({
    stateRoot: root,
    operatorId: OPERATOR,
    chatId: CHAT,
    catalog: catalog(),
    runtime: run,
    now: time.now,
    deadlineMs,
    modelPause: pause,
    ...channel,
  });
  return { controller, run, time, root, end };
}

function ask(controller, text, overrides = {}) {
  return controller.handleIncoming({ userId: OPERATOR, chatId: CHAT, text, ...overrides });
}

test('CTRL-001: /compact reports the runtime outcome, never an acknowledgement', async () => {
  let attempt = 0;
  const { controller, run, end } = controls({
    run: scriptedRuntime({
      compact: () => {
        attempt += 1;
        return attempt === 1
          ? { status: 'completed', summary: 'trimmed history' }
          : { status: 'failed', error: 'local store was read-only' };
      },
    }),
  });

  const completed = await ask(controller, '/compact');
  end.deliver(completed);
  assert.equal(completed.kind, 'control');
  assert.equal(completed.command, 'compact');
  assert.equal(completed.status, 'completed');
  assert.deepEqual(run.calls, [['compact', completed.detail.conversationId]]);

  const failed = await ask(controller, '/compact');
  end.deliver(failed);
  assert.equal(failed.status, 'failed');
  assert.match(failed.detail.error, /read-only/);
  assert.equal(end.sent.length, 2, 'each requested command gets its own report');
});

test('CTRL-002: an uncertain compaction is visible and never replayed', async () => {
  const { controller, run } = controls({
    run: scriptedRuntime({ compact: () => ({ status: 'uncertain', error: 'connection reset' }) }),
  });

  const result = await ask(controller, '/compact');
  assert.equal(result.status, 'uncertain');
  assert.equal(result.pending.command, 'compact');
  assert.equal(run.calls.length, 1);

  // Nothing replays the ambiguous operation behind the operator's back.
  await ask(controller, '/model');
  assert.equal(run.calls.length, 1, 'an ambiguous operation is not retried automatically');
  assert.equal(controller.pending().command, 'compact');
});

test('CTRL-003: /new selects a conversation and keeps the previous one after restart', async () => {
  const root = stateRoot();
  const first = controls({ root });
  const opened = await ask(first.controller, '/new');
  assert.equal(opened.status, 'completed');
  const second = controls({ root });
  const replaced = await ask(second.controller, '/new');

  assert.equal(replaced.status, 'completed');
  const previous = replaced.detail.previousConversationId;
  assert.notEqual(previous, replaced.detail.conversationId);

  const restarted = controls({ root });
  const state = restarted.controller.state();
  assert.equal(state.activeConversationId, replaced.detail.conversationId);
  assert.deepEqual(
    state.conversations.map((conversation) => conversation.id).sort(),
    [opened.detail.previousConversationId, opened.detail.conversationId, replaced.detail.conversationId].sort(),
    'every conversation stays readable',
  );
  assert.equal(
    state.conversations.find((conversation) => conversation.id === replaced.detail.conversationId).status,
    'active',
  );
});

test('CTRL-004: /wrapup and the /wrap-up alias run the wrap-up workflow', async () => {
  let attempt = 0;
  const { controller, run } = controls({
    run: scriptedRuntime({
      wrapUp: () => {
        attempt += 1;
        return attempt === 1
          ? { status: 'completed' }
          : { status: 'failed', error: 'no transcript' };
      },
    }),
  });

  const first = await ask(controller, '/wrapup');
  const alias = await ask(controller, '/wrap-up');
  assert.equal(first.status, 'completed');
  assert.equal(alias.status, 'failed');
  assert.equal(alias.command, 'wrapup');
  assert.deepEqual(
    run.calls,
    [['wrapup', 'conv-1'], ['wrapup', 'conv-1']],
    'the alias runs the same workflow',
  );
});

test('CTRL-005: /summary wraps up before compacting the same conversation', async () => {
  const { controller, run } = controls();
  const result = await ask(controller, '/summary');

  assert.equal(result.status, 'completed');
  assert.deepEqual(
    run.calls.map((call) => call[0]),
    ['wrapup', 'compact'],
  );
  assert.equal(run.calls[0][1], run.calls[1][1], 'compaction targets the wrapped-up conversation');
  assert.equal(run.calls[0][1], result.detail.conversationId);
});

test('CTRL-006: /summary reports partial completion when compaction cannot run', async () => {
  const { controller, run } = controls({
    run: scriptedRuntime({ compact: () => ({ status: 'failed', error: 'busy store' }) }),
  });
  const result = await ask(controller, '/summary');

  assert.equal(result.status, 'partial');
  assert.deepEqual(result.detail.completed, ['wrapup']);
  assert.deepEqual(result.detail.failed, ['compact']);
  assert.match(result.detail.error, /busy store/);
  assert.equal(run.calls.length, 2);
});

test('CTRL-007: /summary does not compact after a failed wrap-up', async () => {
  const { controller, run } = controls({
    run: scriptedRuntime({ wrapUp: () => ({ status: 'failed', error: 'agent refused' }) }),
  });
  const result = await ask(controller, '/summary');

  assert.equal(result.status, 'failed');
  assert.equal(result.detail.step, 'wrapup');
  assert.deepEqual(run.calls, [['wrapup', 'conv-1']], 'compaction never starts without a verified wrap-up');
});

test('CTRL-008: /model lists advertised choices and rejects unsupported ones', async () => {
  const { controller } = controls();
  const listed = await ask(controller, '/model');

  assert.equal(listed.status, 'listed');
  assert.equal(listed.detail.current, 'garden-mini');
  assert.deepEqual(listed.detail.models.map((model) => model.id), ['garden-mini', 'garden-pro']);
  assert.match(listed.detail.note, /advertised/);
  assert.match(listed.detail.note, /not verified/);

  const rejected = await ask(controller, '/model garden-ultra');
  assert.equal(rejected.status, 'rejected');
  assert.equal(controller.state().model, 'garden-mini', 'a rejected choice changes nothing');
});

test('CTRL-009: /model persists a confirmed choice and reports an uncertain update', async () => {
  const root = stateRoot();
  const confirmed = controls({ root });
  const selected = await ask(confirmed.controller, '/model garden-pro');
  assert.equal(selected.status, 'selected');
  assert.equal(selected.detail.verified, true);
  assert.equal(controls({ root }).controller.state().model, 'garden-pro');

  const paused = controls({ root, pause: () => true });
  const blocked = await ask(paused.controller, '/model garden-mini');
  assert.equal(blocked.status, 'paused');
  assert.equal(paused.controller.state().model, 'garden-pro');

  const uncertainRoot = stateRoot();
  const uncertain = controls({
    root: uncertainRoot,
    run: scriptedRuntime({ applyModel: () => ({ status: 'uncertain', error: 'timeout' }) }),
  });
  const reported = await ask(uncertain.controller, '/model garden-pro');
  assert.equal(reported.status, 'uncertain');
  assert.equal(reported.pending.command, 'model');
  await ask(uncertain.controller, '/model');
  assert.equal(uncertain.run.calls.filter((call) => call[0] === 'applyModel').length, 1, 'no blind retry');
  const restarted = controls({ root: uncertainRoot }).controller;
  assert.equal(restarted.state().model, 'garden-mini', 'only a confirmed value is persisted');
  assert.equal(restarted.pending().reason, 'uncertain-model');
});

test('CTRL-010: /think lists efforts for the selected model and rejects unsupported values', async () => {
  const { controller } = controls();
  await ask(controller, '/model garden-mini');
  const listed = await ask(controller, '/think');
  assert.equal(listed.status, 'listed');
  assert.equal(listed.detail.current, 'medium');
  assert.deepEqual(listed.detail.efforts, ['low', 'medium']);

  const rejected = await ask(controller, '/think high');
  assert.equal(rejected.status, 'rejected', 'garden-mini does not advertise high effort');

  const selected = await ask(controller, '/think low');
  assert.equal(selected.status, 'selected');
  assert.equal(controller.state().effort, 'low');

  await ask(controller, '/model garden-pro');
  const pro = await ask(controller, '/think high');
  assert.equal(pro.status, 'selected');
});

test('CTRL-011: only the operator in the intended private chat controls the conversation', async () => {
  const { controller, run } = controls({ run: scriptedRuntime() });
  const stranger = await ask(controller, '/compact', { userId: 'someone-else' });
  const wrongChat = await ask(controller, '/compact', { chatId: 'group-chat-9' });

  assert.equal(stranger.kind, 'ignored');
  assert.equal(wrongChat.kind, 'ignored');
  assert.deepEqual(run.calls, []);

  const normal = await controller.handleIncoming({
    userId: 'someone-else',
    chatId: CHAT,
    text: 'please look at the failing test',
  });
  assert.deepEqual(normal, { kind: 'message', text: 'please look at the failing test' });
});

test('CTRL-012: a control during an operation is busy and normal messages still arrive', async () => {
  let release;
  const run = scriptedRuntime({
    compact: ({ conversationId }) => new Promise((resolve) => {
      release = () => resolve({ status: 'completed', conversationId });
    }),
  });
  const { controller } = controls({ run });

  const first = ask(controller, '/compact');
  const during = await ask(controller, '/compact');
  assert.equal(during.status, 'busy');
  assert.equal(during.detail.inflight, 'compact');

  const message = await ask(controller, 'keep this note', { text: 'keep this note' });
  assert.equal(message.kind, 'message');

  release();
  const completed = await first;
  assert.equal(completed.status, 'completed');
  assert.equal(run.calls.length, 1, 'the busy control is not queued or replayed');
});

test('CTRL-013: an overdue operation surfaces as uncertain without a blind retry', async () => {
  const root = stateRoot();
  let release;
  const run = scriptedRuntime({
    compact: ({ conversationId }) => new Promise((resolve) => {
      release = () => resolve({ status: 'completed', conversationId });
    }),
  });
  const time = clock();
  const { controller } = controls({ root, run, time, deadlineMs: 30_000 });

  const inFlight = ask(controller, '/compact');
  time.advance(30_001);

  const overdue = await ask(controller, '/compact');
  assert.equal(overdue.status, 'uncertain');
  assert.equal(overdue.detail.reason, 'deadline-exceeded');
  assert.equal(overdue.pending.command, 'compact');
  assert.equal(run.calls.length, 1, 'the expired operation is not replayed');

  release();
  const settled = await inFlight;
  assert.equal(settled.status, 'uncertain', 'a late completion does not claim success');
  assert.equal(controller.state().pending.status, 'uncertain');

  const restarted = controls({ root, run: scriptedRuntime(), time }).controller;
  assert.equal(restarted.pending().command, 'compact');
  assert.equal(restarted.state().activeConversationId, controller.state().activeConversationId);
});

test('CTRL-014: an interrupted operation is visible after restart and never replayed', async () => {
  const root = stateRoot();
  const run = scriptedRuntime({ compact: () => new Promise(() => {}) });
  const time = clock();
  const crashed = controls({ root, run, time });

  ask(crashed.controller, '/compact').catch(() => {});
  assert.equal(run.calls.length, 1);

  const freshRun = scriptedRuntime();
  const restarted = controls({ root, run: freshRun, time }).controller;
  assert.deepEqual(freshRun.calls, [], 'restart never resumes the ambiguous operation');
  assert.equal(restarted.pending().status, 'uncertain');
  assert.equal(restarted.pending().reason, 'interrupted-restart');

  const retried = await ask(restarted, '/compact');
  assert.equal(retried.status, 'completed', 'an explicit retry is allowed');
  assert.deepEqual(freshRun.calls.map((call) => call[0]), ['compact']);
});

test('CTRL-015: unsupported slash text is reported and other text is preserved', async () => {
  const { controller, run } = controls();
  const unsupported = await ask(controller, '/deploy');
  assert.equal(unsupported.kind, 'control');
  assert.equal(unsupported.status, 'unsupported');
  assert.deepEqual(run.calls, []);

  const plain = await ask(controller, 'ship it');
  assert.deepEqual(plain, { kind: 'message', text: 'ship it' });
});

test('CTRL-016: control state is private, minimal and written atomically', async () => {
  const root = stateRoot();
  const { controller } = controls({ root });
  await ask(controller, '/new');

  const names = readdirSync(root);
  assert.deepEqual(names, ['channel-controls.json'], 'no temporary files are left behind');
  const persisted = JSON.parse(readFileSync(join(root, names[0]), 'utf8'));
  assert.equal(persisted.version, 1);
  assert.ok(persisted.activeConversationId);
  assert.equal(persisted.inflight, null);
  assert.ok(!existsSync(join(root, 'messages')));
});

test('CTRL-017: a runtime settling after the deadline never reports success', async () => {
  const time = clock();
  let releaseCompact;
  const marking = controls({
    run: scriptedRuntime({
      compact: ({ conversationId }) => new Promise((resolve) => {
        releaseCompact = () => resolve({ status: 'completed', conversationId });
      }),
    }),
    time,
    deadlineMs: 30_000,
  });
  const pendingCompaction = ask(marking.controller, '/compact');
  time.advance(30_001);
  releaseCompact();
  const compacted = await pendingCompaction;
  assert.equal(compacted.status, 'uncertain', 'a late completion is not success');
  assert.equal(compacted.detail.reason, 'deadline-exceeded');
  assert.deepEqual(marking.controller.pending(), {
    command: 'compact',
    status: 'uncertain',
    reason: 'deadline-exceeded',
  });

  const summaryTime = clock();
  let releaseSummaryCompact;
  const summarizing = controls({
    run: scriptedRuntime({
      compact: ({ conversationId }) => new Promise((resolve) => {
        releaseSummaryCompact = () => resolve({ status: 'completed', conversationId });
      }),
    }),
    time: summaryTime,
    deadlineMs: 30_000,
  });
  const pendingSummary = ask(summarizing.controller, '/summary');
  await new Promise((resolve) => setImmediate(resolve));
  summaryTime.advance(30_001);
  releaseSummaryCompact();
  const summarized = await pendingSummary;
  assert.equal(summarized.status, 'uncertain', 'a late compaction is not reported as completed');
  assert.equal(summarized.pending.reason, 'deadline-exceeded');
  assert.deepEqual(summarizing.run.calls.map((call) => call[0]), ['wrapup', 'compact']);

  const modelTime = clock();
  let releaseModel;
  const root = stateRoot();
  const modeling = controls({
    root,
    run: scriptedRuntime({
      applyModel: () => new Promise((resolve) => {
        releaseModel = () => resolve({ status: 'completed' });
      }),
    }),
    time: modelTime,
    deadlineMs: 30_000,
  });
  const pendingModel = ask(modeling.controller, '/model garden-pro');
  modelTime.advance(30_001);
  releaseModel();
  const modeled = await pendingModel;
  assert.equal(modeled.status, 'uncertain', 'a late model update is not verified');
  assert.equal(modeled.command, 'model');
  assert.equal(controls({ root, run: scriptedRuntime(), time: modelTime }).controller.state().model, 'garden-mini');
});

test('CTRL-018: a busy response names the command and blocks a same-model selection', async () => {
  let release;
  const { controller } = controls({
    run: scriptedRuntime({
      compact: ({ conversationId }) => new Promise((resolve) => {
        release = () => resolve({ status: 'completed', conversationId });
      }),
    }),
  });

  const first = ask(controller, '/compact');
  const duplicate = await ask(controller, '/compact');
  assert.equal(duplicate.status, 'busy');
  assert.equal(duplicate.command, 'compact');

  const sameModel = await ask(controller, '/model garden-mini');
  assert.equal(sameModel.status, 'busy', 'the current model is not reported as selected while busy');
  assert.equal(sameModel.command, 'model');
  assert.equal(sameModel.detail.inflight, 'compact');

  const newConversation = await ask(controller, '/new');
  assert.equal(newConversation.status, 'busy');
  assert.equal(newConversation.command, 'new');

  release();
  assert.equal((await first).status, 'completed');
});

test('CTRL-019: leading whitespace still recognises a command', async () => {
  const { controller } = controls();

  const listed = await ask(controller, '  /model');
  assert.equal(listed.kind, 'control');
  assert.equal(listed.command, 'model');
  assert.equal(listed.status, 'listed');

  const selected = await ask(controller, ' /think low  ');
  assert.equal(selected.status, 'selected');
  assert.equal(selected.command, 'think');
});

test('CTRL-020: unusable configuration is rejected when the controller is built', () => {
  const base = {
    stateRoot: stateRoot(),
    operatorId: OPERATOR,
    chatId: CHAT,
    catalog: catalog(),
    runtime: scriptedRuntime(),
  };

  assert.throws(() => createChannelControls({ ...base, operatorId: '' }), /operatorId/);
  assert.throws(() => createChannelControls({ ...base, operatorId: undefined }), /operatorId/);
  assert.throws(() => createChannelControls({ ...base, chatId: '   ' }), /chatId/);
  assert.throws(
    () => createChannelControls({ ...base, catalog: { ...catalog(), defaultModel: 'garden-ghost' } }),
    /defaultModel/,
  );
});

test('CTRL-021: a missing model runtime reports unavailable instead of a verified change', async () => {
  const root = stateRoot();
  const run = scriptedRuntime();
  delete run.applyModel;
  const { controller } = controls({ root, run });

  const result = await ask(controller, '/model garden-pro');
  assert.equal(result.status, 'failed', 'a missing runtime never counts as a completed change');
  assert.equal(result.detail.error, 'model-unavailable');
  assert.equal(controller.state().model, 'garden-mini', 'nothing is persisted without confirmation');

  const restarted = controls({ root }).controller;
  assert.equal(restarted.state().model, 'garden-mini');
  assert.equal(restarted.pending(), null);
});

test('CTRL-022: /summary settles as uncertain at the wrap-up boundary when wrap-up is overdue', async () => {
  const time = clock();
  let releaseWrapUp;
  const { controller, run } = controls({
    run: scriptedRuntime({
      wrapUp: ({ conversationId }) => new Promise((resolve) => {
        releaseWrapUp = () => resolve({ status: 'completed', conversationId });
      }),
    }),
    time,
    deadlineMs: 30_000,
  });

  const summarized = ask(controller, '/summary');
  await new Promise((resolve) => setImmediate(resolve));
  time.advance(30_001);
  releaseWrapUp();

  const result = await summarized;
  assert.equal(result.status, 'uncertain', 'an overdue wrap-up is not a verified step');
  assert.equal(result.detail.reason, 'deadline-exceeded');
  assert.equal(result.pending.reason, 'deadline-exceeded');
  assert.deepEqual(run.calls.map((call) => call[0]), ['wrapup'], 'compaction never starts after an overdue wrap-up');
  assert.deepEqual(controller.pending(), {
    command: 'summary',
    status: 'uncertain',
    reason: 'deadline-exceeded',
  });
});

test('an active control becomes uncertain on readiness loss and is not replayed after recovery', async () => {
  const diagnostics = [];
  let settle;
  const runtime = scriptedRuntime({ compact: () => new Promise((resolve) => { settle = resolve; }) });
  const { controller, root } = controls({ run: runtime, channel: { onDiagnostic: (event) => diagnostics.push(event) } });
  const active = ask(controller, '/compact');
  assert.equal(runtime.calls.length, 1);

  controller.observeChannelReadiness('failed', { cause: 'worker-exited', detail: 'sensitive fixture text' });
  controller.observeChannelReadiness('failed', { cause: 'worker-exited' });
  const interrupted = await active;
  assert.equal(interrupted.status, 'uncertain');
  assert.deepEqual(interrupted.pending, { command: 'compact', status: 'uncertain', reason: 'channel-readiness-lost' });
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'channel-controls.json'), 'utf8')).pending, interrupted.pending);
  const reopened = controls({ root, run: runtime, channel: { initialReadiness: 'failed' } }).controller;
  assert.deepEqual(reopened.pending(), interrupted.pending);
  assert.equal((await ask(controller, '/new')).status, 'unavailable');
  assert.equal((await ask(controller, '/wrapup')).status, 'unavailable');
  assert.equal(runtime.calls.length, 1);

  // Recovery is a positive observation from the adapter, not merely an ACK.
  controller.observeChannelReadiness('ready');
  settle({ status: 'completed' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(controller.pending(), interrupted.pending);
  assert.equal(runtime.calls.length, 1, 'no replay after readiness returns');
  assert.deepEqual(diagnostics.map(({ event, cause, inputStatus, activeControl }) => ({
    event, cause, inputStatus, activeControl,
  })), [
    { event: 'channel-readiness-lost', cause: 'worker-exited', inputStatus: 'uncertain', activeControl: 'compact' },
    { event: 'channel-readiness-restored', cause: 'ready-observed', inputStatus: 'uncertain', activeControl: null },
  ]);
  assert.doesNotMatch(JSON.stringify(diagnostics), /sensitive fixture text|operator-1|private-chat-1|conv-1/);
  assert.equal((await ask(controller, '/wrapup')).status, 'completed');
  assert.deepEqual(runtime.calls.map(([command]) => command), ['compact', 'wrapup']);
});

test('readiness-loss diagnostics carry bounded causes and do not leak input or worker state', async () => {
  const diagnostics = [];
  const runtime = scriptedRuntime({ compact: () => new Promise(() => {}) });
  const { controller } = controls({ run: runtime, channel: { onDiagnostic: (event) => diagnostics.push(event) } });

  for (const cause of ['worker-exited', 'probe-failed', 'transport-unavailable']) {
    const active = ask(controller, '/compact');
    controller.observeChannelReadiness('failed', { cause, detail: `${cause} detail` });
    assert.deepEqual(diagnostics.at(-1), {
      event: 'channel-readiness-lost',
      from: 'ready',
      to: 'failed',
      cause,
      activeControl: 'compact',
      persistence: 'recorded',
      inputStatus: 'uncertain',
    });
    controller.observeChannelReadiness('ready');
    assert.deepEqual(diagnostics.at(-1), {
      event: 'channel-readiness-restored',
      from: 'failed',
      to: 'ready',
      cause: 'ready-observed',
      activeControl: null,
      persistence: 'not-needed',
      inputStatus: 'uncertain',
    });
    assert.equal((await active).status, 'uncertain');
  }

  controller.observeChannelReadiness('failed', { cause: 'worker-exited', detail: 'final' });
  controller.observeChannelReadiness('ready');
  assert.deepEqual(diagnostics.at(-1), {
    event: 'channel-readiness-restored',
    from: 'failed',
    to: 'ready',
    cause: 'ready-observed',
    activeControl: null,
    persistence: 'not-needed',
    inputStatus: 'uncertain',
  });

  assert.doesNotMatch(JSON.stringify(diagnostics), /detail|operator-1|private-chat-1|conv-1/);
});

test('late results cannot change the selected model or start a summary follow-up after readiness loss', async () => {
  let finishModel;
  let finishWrapUp;
  const run = scriptedRuntime({
    applyModel: () => new Promise((resolve) => { finishModel = resolve; }),
    wrapUp: () => new Promise((resolve) => { finishWrapUp = resolve; }),
  });
  const { controller } = controls({ run, channel: { onDiagnostic: () => {} } });

  const select = ask(controller, '/model garden-pro');
  controller.observeChannelReadiness('failed');
  assert.equal((await select).status, 'uncertain');
  controller.observeChannelReadiness('ready');

  const summary = ask(controller, '/summary');
  await Promise.resolve(); // the first summary step has entered the runtime
  finishModel({ status: 'completed' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(controller.state().model, 'garden-mini');
  controller.observeChannelReadiness('failed');
  assert.equal((await summary).status, 'uncertain');

  controller.observeChannelReadiness('ready');
  finishWrapUp({ status: 'completed' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(run.calls.map(([command]) => command), ['applyModel', 'wrapup']);
  assert.equal(controller.pending().command, 'summary');
});

test('initially unavailable adapters wait for a positive readiness observation and do not replay', async () => {
  const { controller, run } = controls({ channel: { initialReadiness: 'failed', onDiagnostic: () => {} } });
  assert.equal((await ask(controller, '/wrapup')).status, 'unavailable');
  assert.deepEqual(run.calls, []);
  assert.equal(controller.pending(), null);
  assert.deepEqual(await ask(controller, 'normal adapter-owned text'), { kind: 'message', text: 'normal adapter-owned text' });
  assert.throws(() => controller.observeChannelReadiness('starting'), /ready or failed/);
  controller.observeChannelReadiness('ready');
  assert.deepEqual(run.calls, []);
  assert.equal((await ask(controller, '/wrapup')).status, 'completed');
});

test('readiness loss still settles uncertain and reports a bounded diagnostic if persistence fails', async () => {
  const diagnostics = [];
  const run = scriptedRuntime({ compact: () => new Promise(() => {}) });
  const { controller, root } = controls({ run, channel: { onDiagnostic: (event) => diagnostics.push(event) } });
  const active = ask(controller, '/compact');
  const displaced = `${root}.displaced`;
  renameSync(root, displaced);
  try {
    controller.observeChannelReadiness('failed', { cause: 'untrusted fixture cause' });
    const result = await active;
    assert.equal(result.status, 'uncertain');
    assert.equal(result.detail.persistence, 'write-failed');
    assert.equal(diagnostics[0].persistence, 'write-failed');
    assert.equal(diagnostics[0].cause, 'unknown');
    assert.doesNotMatch(JSON.stringify(diagnostics), /untrusted fixture cause|displaced|ENOENT/);
  } finally {
    renameSync(displaced, root);
  }
  // The last persisted record is still the original in-flight marker, not a success.
  assert.equal(JSON.parse(readFileSync(join(root, 'channel-controls.json'), 'utf8')).inflight, 'compact');
  const reopened = controls({ root, run, channel: { initialReadiness: 'failed' } }).controller;
  assert.equal(reopened.pending().status, 'uncertain');
  assert.equal(reopened.pending().reason, 'interrupted-restart');
});

// A runtime whose compact/wrapUp calls stay outstanding until the test
// releases them, so two admissions can be attempted on the same tick.
function deferredRuntime() {
  const releases = [];
  const run = scriptedRuntime({
    compact: ({ conversationId }) => new Promise((resolve) => {
      releases.push(() => resolve({ status: 'completed', conversationId }));
    }),
    wrapUp: ({ conversationId }) => new Promise((resolve) => {
      releases.push(() => resolve({ status: 'completed', conversationId }));
    }),
  });
  return { run, release: () => releases.shift()() };
}

test('ADM-001: scheduled work is admitted only into an idle conversation and holds the slot', async () => {
  const { run, release } = deferredRuntime();
  const { controller } = controls({ run });
  const conversationId = controller.state().activeConversationId;

  const admitted = controller.admitScheduled(conversationId, {
    command: 'digest',
    perform: () => run.compact({ conversationId }),
  });
  assert.equal(admitted.admitted, true);
  assert.equal(admitted.command, 'digest');
  assert.equal(admitted.conversationId, conversationId);

  // The slot is occupied synchronously, before any runtime work is observed.
  assert.equal((await ask(controller, '/model garden-pro')).status, 'busy');

  release();
  const outcome = await admitted.completion;
  assert.equal(outcome.status, 'completed');
  assert.equal(controller.pending(), null);
  assert.equal((await ask(controller, '/model garden-pro')).status, 'selected');
});

test('ADM-002: foreground input admitted first makes a simultaneous scheduled admission busy', async () => {
  const { run, release } = deferredRuntime();
  const { controller } = controls({ run });
  const conversationId = controller.state().activeConversationId;

  const foreground = ask(controller, '/compact');
  const scheduled = controller.admitScheduled(conversationId, {
    command: 'digest',
    perform: () => run.compact({ conversationId }),
  });

  assert.equal(scheduled.admitted, false);
  assert.equal(scheduled.reason, 'busy');
  assert.deepEqual(scheduled.busy, { command: 'compact', kind: 'control' });
  assert.equal(controller.pending(), null, 'a refused admission leaves no pending record');

  release();
  assert.equal((await foreground).status, 'completed', 'foreground work is neither altered nor interrupted');
  assert.equal(run.calls.length, 1, 'the refused scheduled work never reached the runtime');

  const retry = controller.admitScheduled(conversationId, {
    command: 'digest',
    perform: () => run.compact({ conversationId }),
  });
  assert.equal(retry.admitted, true);
  release();
  assert.equal((await retry.completion).status, 'completed');
});

test('ADM-003: a scheduled admission made first makes simultaneous foreground input busy', async () => {
  const { run, release } = deferredRuntime();
  const { controller } = controls({ run });
  const conversationId = controller.state().activeConversationId;

  const admitted = controller.admitScheduled(conversationId, {
    command: 'digest',
    perform: () => run.compact({ conversationId }),
  });
  assert.equal(admitted.admitted, true);

  const foreground = await ask(controller, '/compact');
  assert.equal(foreground.status, 'busy');
  assert.equal(foreground.detail.inflight, 'digest');

  release();
  assert.equal((await admitted.completion).status, 'completed');
  assert.equal(run.calls.length, 1);
});

test('ADM-004: an already-active turn blocks scheduled admission', async () => {
  const { run, release } = deferredRuntime();
  const { controller } = controls({ run });
  const conversationId = controller.state().activeConversationId;

  const active = ask(controller, '/wrapup');
  const scheduled = controller.admitScheduled(conversationId, {
    command: 'digest',
    perform: () => run.compact({ conversationId }),
  });
  assert.equal(scheduled.admitted, false);
  assert.equal(scheduled.reason, 'busy');
  assert.deepEqual(scheduled.busy, { command: 'wrapup', kind: 'control' });

  release();
  assert.equal((await active).status, 'completed');
  assert.equal(run.calls.length, 1);
});

test('ADM-005: pending work blocks scheduled admission without reaching the runtime', async () => {
  const { controller, run } = controls({
    run: scriptedRuntime({ compact: () => ({ status: 'uncertain', error: 'store busy' }) }),
  });
  const conversationId = controller.state().activeConversationId;

  const compact = await ask(controller, '/compact');
  assert.equal(compact.status, 'uncertain');
  assert.equal(controller.pending().status, 'uncertain');

  let performed = 0;
  const scheduled = controller.admitScheduled(conversationId, {
    command: 'digest',
    perform: () => {
      performed += 1;
      return { status: 'completed' };
    },
  });
  assert.equal(scheduled.admitted, false);
  assert.equal(scheduled.reason, 'busy');
  assert.deepEqual(scheduled.busy, { command: 'compact', kind: 'pending' });
  assert.equal(performed, 0);
  assert.equal(run.calls.length, 1, 'the uncertain control is not replayed either');
  assert.equal(controller.pending().status, 'uncertain', 'pending work stays visible and unchanged');
});

test('ADM-006: competing scheduled requests admit only the first', async () => {
  const { run, release } = deferredRuntime();
  const { controller } = controls({ run });
  const conversationId = controller.state().activeConversationId;

  const first = controller.admitScheduled(conversationId, {
    command: 'digest',
    perform: () => run.compact({ conversationId }),
  });
  const second = controller.admitScheduled(conversationId, {
    command: 'digest',
    perform: () => run.compact({ conversationId }),
  });

  assert.equal(first.admitted, true);
  assert.equal(second.admitted, false);
  assert.equal(second.reason, 'busy');
  assert.deepEqual(second.busy, { command: 'digest', kind: 'scheduled' });

  release();
  assert.equal((await first.completion).status, 'completed');
  const retry = controller.admitScheduled(conversationId, {
    command: 'digest',
    perform: () => run.compact({ conversationId }),
  });
  assert.equal(retry.admitted, true);
  release();
  await retry.completion;
  assert.equal(run.calls.length, 2, 'only the admitted requests ran');
});

test('ADM-007: a stale conversation id is refused and changes nothing', async () => {
  const { controller } = controls();
  const first = await ask(controller, '/new');
  const next = await ask(controller, '/new');

  const admitted = controller.admitScheduled(first.detail.conversationId, {
    command: 'digest',
    perform: () => assert.fail('the runtime is never reached for a stale conversation'),
  });
  assert.equal(admitted.admitted, false);
  assert.equal(admitted.reason, 'conversation-mismatch');
  assert.equal(controller.state().activeConversationId, next.detail.conversationId);
  assert.equal(controller.pending(), null);
});

test('ADM-008: an admitted scheduled turn persists and surfaces as uncertain after restart', async () => {
  const root = stateRoot();
  const { run } = deferredRuntime();
  const { controller } = controls({ root, run });
  const conversationId = controller.state().activeConversationId;

  const admitted = controller.admitScheduled(conversationId, {
    command: 'digest',
    perform: () => run.compact({ conversationId }),
  });
  assert.equal(admitted.admitted, true);

  const freshRun = scriptedRuntime();
  const restarted = controls({ root, run: freshRun }).controller;
  assert.deepEqual(freshRun.calls, [], 'restart never resumes the scheduled work');
  assert.deepEqual(restarted.pending(), {
    command: 'digest',
    status: 'uncertain',
    reason: 'interrupted-restart',
  });

  const blocked = restarted.admitScheduled(conversationId, { command: 'digest' });
  assert.equal(blocked.admitted, false);
  assert.equal(blocked.reason, 'busy');
  assert.deepEqual(blocked.busy, { command: 'digest', kind: 'pending' });
  assert.equal((await ask(restarted, '/model')).status, 'listed', 'read-only controls remain interactive');
});

test('ADM-009: an uncertain scheduled outcome stays visible and is never replayed', async () => {
  const root = stateRoot();
  let performed = 0;
  const { controller, run } = controls({ root });
  const conversationId = controller.state().activeConversationId;

  const admitted = controller.admitScheduled(conversationId, {
    command: 'digest',
    perform: () => {
      performed += 1;
      return { status: 'uncertain', error: 'ack not observed' };
    },
  });
  const outcome = await admitted.completion;
  assert.equal(outcome.status, 'uncertain', 'an acknowledgement is not proof of completion');
  assert.deepEqual(controller.pending(), {
    command: 'digest',
    status: 'uncertain',
    reason: 'digest-uncertain',
  });

  const again = controller.admitScheduled(conversationId, {
    command: 'digest',
    perform: () => {
      performed += 1;
      return { status: 'completed' };
    },
  });
  assert.equal(again.admitted, false);
  assert.equal(again.reason, 'busy');
  assert.equal(performed, 1, 'nothing replays the ambiguous work');
  assert.equal(run.calls.length, 0);

  const restarted = controls({ root }).controller;
  assert.equal(restarted.pending().reason, 'digest-uncertain');
});

test('ADM-010: a failed outcome frees the slot without claiming completion', async () => {
  const { controller, run } = controls({ run: scriptedRuntime() });
  const conversationId = controller.state().activeConversationId;

  const failing = controller.admitScheduled(conversationId, {
    command: 'digest',
    perform: () => ({ status: 'failed', error: 'store read-only' }),
  });
  const outcome = await failing.completion;
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.detail.error, /read-only/);
  assert.equal(controller.pending(), null);

  const missing = controller.admitScheduled(conversationId, { command: 'digest' });
  assert.equal(missing.admitted, true, 'the slot is free again after a terminal outcome');
  const missingOutcome = await missing.completion;
  assert.equal(missingOutcome.status, 'failed');
  assert.equal(missingOutcome.detail.error, 'scheduled-unavailable');
  assert.equal(controller.pending(), null, 'a missing workflow never leaves the slot stuck');
  assert.equal(run.calls.length, 0);
});

test('ADM-011: a channel that is not ready refuses scheduled admission', async () => {
  const { controller, run } = controls({
    run: scriptedRuntime(),
    channel: { initialReadiness: 'failed', onDiagnostic: () => {} },
  });

  const admitted = controller.admitScheduled(controller.state().activeConversationId, {
    command: 'digest',
    perform: () => run.compact({ conversationId: 'conv-1' }),
  });
  assert.equal(admitted.admitted, false);
  assert.equal(admitted.reason, 'not-ready');
  assert.deepEqual(run.calls, []);
  assert.equal(controller.pending(), null);
});

test('ADM-012: unusable admission arguments are rejected before any state changes', () => {
  const { controller } = controls();
  assert.throws(() => controller.admitScheduled('', { command: 'digest' }), /conversationId/);
  assert.throws(() => controller.admitScheduled(controller.state().activeConversationId, {}), /command/);
  assert.equal(controller.pending(), null);
});
