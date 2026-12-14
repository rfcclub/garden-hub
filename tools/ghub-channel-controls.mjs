import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Operator-facing controls for one persistent assistant conversation, driven
// from a messaging channel. Every command reports the outcome it actually
// observed; a channel acknowledgement is never treated as success.

const STATE_FILE = 'channel-controls.json';
const STATE_VERSION = 1;
const READINESS_LOST = 'channel-readiness-lost';
const READINESS_FAILURE_CAUSES = new Set(['worker-exited', 'probe-failed', 'transport-unavailable']);

function validateReadiness(state) {
  if (state !== 'ready' && state !== 'failed') throw new TypeError('readiness must be ready or failed');
}

function writeJsonAtomically(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  renameSync(temporary, path);
}

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function readState(path) {
  if (!existsSync(path)) return null;
  try {
    const stored = JSON.parse(readFileSync(path, 'utf8'));
    return stored && stored.version === STATE_VERSION ? stored : null;
  } catch {
    return null;
  }
}

function nextConversationId(conversations) {
  const highest = conversations.reduce((max, conversation) => {
    const value = Number.parseInt(String(conversation.id).split('-')[1], 10);
    return Number.isFinite(value) && value > max ? value : max;
  }, 0);
  return `conv-${highest + 1}`;
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

function uncertainReason(command) {
  return command === 'model' ? 'uncertain-model' : `${command}-uncertain`;
}

export function createChannelControls({
  stateRoot,
  operatorId,
  chatId,
  catalog,
  runtime,
  now = () => new Date(),
  deadlineMs = 60_000,
  modelPause = () => false,
  initialReadiness = 'ready',
  onDiagnostic = (event) => console.warn(JSON.stringify(event)),
}) {
  validateReadiness(initialReadiness);
  if (!stateRoot) throw new Error('stateRoot is required');
  if (typeof operatorId !== 'string' || !operatorId.trim()) throw new Error('operatorId is required');
  if (typeof chatId !== 'string' || !chatId.trim()) throw new Error('chatId is required');
  if (!catalog || !Array.isArray(catalog.models)) throw new Error('catalog with models is required');
  if (!catalog.models.some((model) => model && model.id === catalog.defaultModel)) {
    throw new Error('catalog.defaultModel must be one of catalog.models');
  }

  const statePath = join(stateRoot, STATE_FILE);

  let current = readState(statePath);
  if (!current) {
    const firstId = nextConversationId([]);
    current = {
      version: STATE_VERSION,
      activeConversationId: firstId,
      conversations: [{ id: firstId, status: 'active' }],
      model: catalog.defaultModel,
      effort: 'medium',
      pending: null,
    };
    ensureDir(stateRoot);
    writeJsonAtomically(statePath, current);
  }

  // A persisted in-flight operation means the process stopped mid-command. Its
  // outcome is unknown, so it is surfaced as uncertain and never replayed.
  if (current.inflight) {
    const interrupted = current.inflight;
    if (!current.pending || current.pending.command !== interrupted) {
      current.pending = { command: interrupted, status: 'uncertain', reason: 'interrupted-restart' };
    }
    current.inflight = null;
    ensureDir(stateRoot);
    writeJsonAtomically(statePath, current);
  }
  delete current.inflight;

  let inflight = null;
  // Readiness belongs to this adapter connection, not the persisted control state.
  let channelReadiness = initialReadiness;

  function persist() {
    writeJsonAtomically(statePath, { ...current, inflight: inflight ? inflight.command : null });
  }

  function modelEntry(id) {
    return catalog.models.find((model) => model.id === id) || null;
  }

  function effortsFor(modelId) {
    const entry = modelEntry(modelId);
    return entry && Array.isArray(entry.efforts) ? [...entry.efforts] : [];
  }

  function busy(command) {
    return { kind: 'control', command, status: 'busy', detail: { inflight: inflight.command } };
  }

  // The admission result for scheduled work. It is deliberately not a control
  // reply: it names what holds the conversation without promising delivery.
  function heldBy(holder, kind) {
    return { admitted: false, reason: 'busy', busy: { command: holder, kind } };
  }

  // One in-process operation slot. An overlapping control is reported busy and
  // never queued, so nothing is replayed behind the operator's back.
  function begin(command, conversationId, { kind = 'control' } = {}) {
    current.pending = null;
    const operation = { command, conversationId, kind, startTime: now().getTime() };
    operation.promise = new Promise((resolve) => {
      operation.settle = resolve;
    });
    inflight = operation;
    persist();
    return operation;
  }

  function finish(operation, response) {
    if (inflight !== operation) return;
    inflight = null;
    persist();
    operation.settle(response);
  }

  // Trusted adapter observation, not an incoming-message command. The adapter
  // supplies only current readiness facts; this controller never starts a worker.
  function observeChannelReadiness(next, { cause } = {}) {
    validateReadiness(next);
    if (next === channelReadiness) return;
    const previous = channelReadiness;
    channelReadiness = next;

    const active = inflight;
    let persistence = 'not-needed';
    if (next === 'failed' && active) {
      const pending = { command: active.command, status: 'uncertain', reason: READINESS_LOST };
      current.pending = pending;
      const response = {
        kind: 'control',
        command: active.command,
        status: 'uncertain',
        detail: { conversationId: active.conversationId, reason: READINESS_LOST },
        pending: { ...pending },
      };
      try {
        finish(active, response);
        persistence = 'recorded';
      } catch {
        // finish fenced the old operation before attempting the write. Settle
        // even if the disk still holds the original in-flight marker.
        persistence = 'write-failed';
        active.settle({ ...response, detail: { ...response.detail, persistence } });
      }
    }

    // Deliberately no raw exceptions, text, model arguments, paths or identities.
    // Diagnostic sink failures must not undo the already-recorded transition.
    try {
      onDiagnostic({
        event: next === 'failed' ? READINESS_LOST : 'channel-readiness-restored',
        from: previous,
        to: next,
        cause: next === 'ready' ? 'ready-observed' : READINESS_FAILURE_CAUSES.has(cause) ? cause : 'unknown',
        activeControl: active?.command ?? null,
        persistence,
        inputStatus: current.pending?.status === 'uncertain' ? 'uncertain' : 'no-active-control',
      });
    } catch { /* The adapter may use another diagnostics sink. */ }
  }

  // A runtime that answers after its deadline is not evidence of success, even
  // when nothing else has run yet to expire the operation.
  function lateOutcome(operation) {
    if (now().getTime() - operation.startTime <= deadlineMs) return null;
    const pending = { command: operation.command, status: 'uncertain', reason: 'deadline-exceeded' };
    current.pending = pending;
    return {
      kind: 'control',
      command: operation.command,
      status: 'uncertain',
      detail: { reason: 'deadline-exceeded', conversationId: operation.conversationId },
      pending: { ...pending },
    };
  }

  // Maps a runtime outcome onto what the operator is actually told.
  function report(operation, result, { detail = {} } = {}) {
    const { command, conversationId } = operation;
    if (result && result.status === 'completed') {
      return {
        kind: 'control',
        command,
        status: 'completed',
        detail: { conversationId, ...detail },
        pending: null,
      };
    }
    if (result && result.status === 'uncertain') {
      const pending = { command, status: 'uncertain', reason: uncertainReason(command) };
      current.pending = pending;
      return {
        kind: 'control',
        command,
        status: 'uncertain',
        detail: { conversationId, ...detail, error: result.error },
        pending: { ...pending },
      };
    }
    return {
      kind: 'control',
      command,
      status: 'failed',
      detail: { conversationId, ...detail, error: result && result.error },
      pending: null,
    };
  }

  // The runtime call is started on the same tick the command is admitted, so a
  // caller can tell an admitted operation from one that never reached the runtime.
  function runOperation(operation, perform) {
    let started;
    try {
      started = Promise.resolve(perform());
    } catch (error) {
      started = Promise.reject(error);
    }
    started
      .then((result) => {
        if (inflight !== operation) return;
        finish(operation, lateOutcome(operation) || report(operation, result));
      })
      .catch((error) => {
        if (inflight !== operation) return;
        finish(operation, lateOutcome(operation) || report(operation, { status: 'failed', error: errorText(error) }));
      });
    return operation.promise;
  }

  // An overdue operation is closed out as uncertain before anything else runs.
  function expireOverdue() {
    if (!inflight) return null;
    if (now().getTime() - inflight.startTime <= deadlineMs) return null;

    const overdue = inflight;
    const pending = { command: overdue.command, status: 'uncertain', reason: 'deadline-exceeded' };
    current.pending = pending;
    const response = {
      kind: 'control',
      command: overdue.command,
      status: 'uncertain',
      detail: { reason: 'deadline-exceeded', conversationId: overdue.conversationId },
      pending: { ...pending },
    };
    finish(overdue, response);
    return { command: overdue.command, response };
  }

  function listModels() {
    return {
      kind: 'control',
      command: 'model',
      status: 'listed',
      detail: {
        current: current.model,
        models: catalog.models.map((model) => ({ id: model.id })),
        note: 'Models are advertised catalog choices; account availability is not verified.',
      },
    };
  }

  function selectModel(choice) {
    if (modelPause()) {
      return { kind: 'control', command: 'model', status: 'paused', detail: { current: current.model } };
    }

    if (!modelEntry(choice)) {
      return { kind: 'control', command: 'model', status: 'rejected', detail: { current: current.model } };
    }

    if (inflight) return busy('model');

    const unresolved = current.pending && current.pending.command === 'model';
    if (current.model === choice && !unresolved) {
      return {
        kind: 'control',
        command: 'model',
        status: 'selected',
        detail: { model: choice, verified: true },
      };
    }

    const operation = begin('model', current.activeConversationId);
    const settle = (result) => {
      if (inflight !== operation) return;
      const late = lateOutcome(operation);
      if (late) {
        finish(operation, late);
        return;
      }
      if (result && result.status === 'completed') {
        // Only a confirmed update is persisted; an uncertain one is never assumed.
        current.model = choice;
        finish(operation, {
          kind: 'control',
          command: 'model',
          status: 'selected',
          detail: { model: choice, verified: true },
          pending: null,
        });
        return;
      }
      finish(operation, report(operation, result, { detail: { model: choice } }));
    };

    let started;
    try {
      started = typeof runtime.applyModel === 'function'
        ? Promise.resolve(runtime.applyModel({ model: choice }))
        : Promise.resolve({ status: 'failed', error: 'model-unavailable' });
    } catch (error) {
      started = Promise.reject(error);
    }
    started
      .then(settle)
      .catch((error) => {
        if (inflight !== operation) return;
        const late = lateOutcome(operation);
        if (late) {
          finish(operation, late);
          return;
        }
        finish(operation, report(operation, { status: 'failed', error: errorText(error) }, { detail: { model: choice } }));
      });
    return operation.promise;
  }

  function selectEffort(choice) {
    const efforts = effortsFor(current.model);
    if (!efforts.includes(choice)) {
      return {
        kind: 'control',
        command: 'think',
        status: 'rejected',
        detail: { current: current.effort, model: current.model, efforts },
      };
    }
    current.effort = choice;
    persist();
    return { kind: 'control', command: 'think', status: 'selected', detail: { effort: choice } };
  }

  function startNewConversation() {
    if (inflight) return busy('new');
    const previousConversationId = current.activeConversationId;
    const newConversationId = nextConversationId(current.conversations);

    current.conversations = current.conversations.map((conversation) =>
      conversation.id === previousConversationId ? { ...conversation, status: 'archived' } : conversation,
    );
    current.conversations.push({ id: newConversationId, status: 'active' });
    current.activeConversationId = newConversationId;
    current.pending = null;
    persist();

    return {
      kind: 'control',
      command: 'new',
      status: 'completed',
      detail: { conversationId: newConversationId, previousConversationId },
      pending: null,
    };
  }

  function startSummary() {
    const operation = begin('summary', current.activeConversationId);
    const { conversationId } = operation;

    Promise.resolve()
      .then(() => {
        if (inflight !== operation) return;
        if (typeof runtime.wrapUp !== 'function') {
          return { status: 'failed', error: 'wrapup-unavailable', step: 'wrapup' };
        }
        return runtime.wrapUp({ conversationId });
      })
      .then(async (wrapped) => {
        if (inflight !== operation) return;
        // The wrap-up step must be verified within the deadline. An overdue
        // step is uncertain, and compaction never starts on top of it.
        const lateWrapUp = lateOutcome(operation);
        if (lateWrapUp) {
          finish(operation, lateWrapUp);
          return;
        }

        if (!wrapped || wrapped.status !== 'completed') {
          const step = { step: 'wrapup', error: (wrapped && wrapped.error) || 'wrapup-not-confirmed' };
          if (wrapped && wrapped.status === 'uncertain') {
            const pending = { command: 'summary', status: 'uncertain', reason: uncertainReason('summary') };
            current.pending = pending;
            finish(operation, {
              kind: 'control',
              command: 'summary',
              status: 'uncertain',
              detail: { conversationId, ...step },
              pending: { ...pending },
            });
            return;
          }
          finish(operation, {
            kind: 'control',
            command: 'summary',
            status: 'failed',
            detail: { conversationId, ...step },
            pending: null,
          });
          return;
        }

        let compacted;
        try {
          compacted = typeof runtime.compact === 'function'
            ? await runtime.compact({ conversationId })
            : { status: 'failed', error: 'compact-unavailable' };
        } catch (error) {
          compacted = { status: 'failed', error: errorText(error) };
        }

        if (inflight !== operation) return;
        const late = lateOutcome(operation);
        if (late) {
          finish(operation, late);
          return;
        }

        const completed = ['wrapup'];
        if (compacted && compacted.status === 'completed') {
          finish(operation, {
            kind: 'control',
            command: 'summary',
            status: 'completed',
            detail: { conversationId, completed: [...completed, 'compact'] },
            pending: null,
          });
          return;
        }

        const detail = {
          conversationId,
          completed,
          failed: ['compact'],
          error: (compacted && compacted.error) || 'compact-not-confirmed',
        };
        if (compacted && compacted.status === 'uncertain') {
          const pending = { command: 'summary', status: 'uncertain', reason: uncertainReason('summary') };
          current.pending = pending;
          finish(operation, {
            kind: 'control',
            command: 'summary',
            status: 'partial',
            detail,
            pending: { ...pending },
          });
          return;
        }
        finish(operation, { kind: 'control', command: 'summary', status: 'partial', detail, pending: null });
      })
      .catch((error) => {
        if (inflight !== operation) return;
        // A rejection that arrives after the deadline is uncertain, exactly
        // like a late completion: the runtime may already have done the work.
        const late = lateOutcome(operation);
        if (late) {
          finish(operation, late);
          return;
        }
        finish(operation, {
          kind: 'control',
          command: 'summary',
          status: 'failed',
          detail: { conversationId, step: 'wrapup', error: errorText(error) },
          pending: null,
        });
      });

    return operation.promise;
  }

  async function handleIncoming({ userId, chatId: incomingChatId, text } = {}) {
    const body = typeof text === 'string' ? text : '';
    // Padding around a command is noise, not part of the command word.
    const trimmed = body.trim();

    if (userId !== operatorId || incomingChatId !== chatId) {
      return trimmed.startsWith('/') ? { kind: 'ignored' } : { kind: 'message', text: body };
    }

    if (!trimmed.startsWith('/')) {
      return { kind: 'message', text: body };
    }

    const [head, ...rest] = trimmed.split(' ');
    const command = head.slice(1);
    const argument = rest.join(' ').trim();

    if (channelReadiness === 'failed') {
      return { kind: 'control', command, status: 'unavailable', detail: { reason: 'channel-not-ready' } };
    }

    const overdue = expireOverdue();
    if (overdue && overdue.command === command) {
      return overdue.response;
    }

    switch (command) {
      case 'model':
        return argument ? selectModel(argument) : listModels();

      case 'think':
        return argument ? selectEffort(argument) : {
          kind: 'control',
          command: 'think',
          status: 'listed',
          detail: { current: current.effort, model: current.model, efforts: effortsFor(current.model) },
        };

      case 'new':
        return startNewConversation();

      case 'compact': {
        if (inflight) return busy('compact');
        const operation = begin('compact', current.activeConversationId);
        return runOperation(operation, () => {
          if (typeof runtime.compact !== 'function') {
            return { status: 'failed', error: 'compact-unavailable' };
          }
          return runtime.compact({ conversationId: operation.conversationId });
        });
      }

      case 'wrapup':
      case 'wrap-up': {
        if (inflight) return busy('wrapup');
        const operation = begin('wrapup', current.activeConversationId);
        return runOperation(operation, () => {
          if (typeof runtime.wrapUp !== 'function') {
            return { status: 'failed', error: 'wrapup-unavailable' };
          }
          return runtime.wrapUp({ conversationId: operation.conversationId });
        });
      }

      case 'summary': {
        if (inflight) return busy('summary');
        return startSummary();
      }

      default:
        return { kind: 'control', command, status: 'unsupported' };
    }
  }

  function pending() {
    if (!current.pending) return null;
    const { command, status, reason } = current.pending;
    return { command, status, reason };
  }

  function state() {
    return {
      activeConversationId: current.activeConversationId,
      model: current.model,
      effort: current.effort,
      conversations: current.conversations.map((conversation) => ({
        id: conversation.id,
        status: conversation.status,
      })),
      pending: pending(),
    };
  }

  // Atomic admission for scheduled work. The idle check and the slot claim
  // happen in one synchronous step, so foreground input cannot slip in between
  // "the conversation looked idle" and "the work was queued". A refusal names
  // the work that holds the conversation and changes none of it, and it never
  // interrupts that work. Admission is claimed, not delivered: `completion`
  // reports the outcome the scheduled workflow actually observed.
  function admitScheduled(conversationId, work) {
    if (typeof conversationId !== 'string' || !conversationId.trim()) {
      throw new TypeError('conversationId must be a non-empty string');
    }
    if (!work || typeof work !== 'object' || typeof work.command !== 'string' || !work.command.trim()) {
      throw new TypeError('command must be a non-empty string');
    }
    if (work.perform !== undefined && typeof work.perform !== 'function') {
      throw new TypeError('perform must be a function when provided');
    }

    if (channelReadiness !== 'ready') return { admitted: false, reason: 'not-ready' };
    if (conversationId !== current.activeConversationId) {
      return { admitted: false, reason: 'conversation-mismatch' };
    }
    if (inflight) return heldBy(inflight.command, inflight.kind);
    if (current.pending) return heldBy(current.pending.command, 'pending');

    const operation = begin(work.command.trim(), conversationId, { kind: 'scheduled' });
    return {
      admitted: true,
      command: operation.command,
      conversationId,
      completion: runOperation(operation, () => {
        // A workflow that was not supplied is reported as unavailable; a
        // missing workflow never stands in for a completed one.
        if (typeof work.perform !== 'function') return { status: 'failed', error: 'scheduled-unavailable' };
        return work.perform();
      }),
    };
  }

  return { handleIncoming, observeChannelReadiness, state, pending, admitScheduled };
}
