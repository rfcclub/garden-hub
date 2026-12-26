import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  BUDGET_FILE, DATASETS, ENDPOINTS, checkBudgets, compareReports, flatten, formatComparison,
  generateAgentRecords, generateIssueRows, percentile, summarize,
} from './ghub-perf-bench.mjs';

const report = (scale) => ({
  datasets: {
    small: {
      endpoints: { status: { p50_ms: 2 * scale, p95_ms: 3 * scale, bytes: 100, runs: 40 } },
      redraw: { floor_redraw: { p50_ms: 50 * scale, p95_ms: 60 * scale, bytes: null, runs: 5 } },
    },
  },
});

test('PERF-1: percentile uses the nearest rank and summarize keeps p50, p95 and size', () => {
  const values = Array.from({ length: 100 }, (_, i) => 100 - i);
  assert.equal(percentile(values, 50), 50);
  assert.equal(percentile(values, 95), 95);
  assert.equal(percentile([7], 95), 7);
  assert.equal(percentile([], 50), null);
  assert.deepEqual(summarize([1, 2, 3, 4], 321), { p50_ms: 2, p95_ms: 4, bytes: 321, runs: 4 });
});

test('PERF-2: data sets are the reviewed sizes and the generated data is deterministic', () => {
  assert.deepEqual({ ...DATASETS.small }, { threads: 10, agents: 5 });
  assert.deepEqual({ ...DATASETS.large }, { threads: 1000, agents: 30 });
  assert.deepEqual(Object.keys(ENDPOINTS), ['mail_threads', 'status', 'approvals']);
  assert.equal(generateAgentRecords(30).length, 30);
  assert.deepEqual(generateAgentRecords(5), generateAgentRecords(5));
  assert.equal(generateIssueRows(1000).length, 1000);
});

test('PERF-3: flatten keeps numbers only and compare reports the change of each metric', () => {
  assert.deepEqual(flatten(report(1)), {
    'small.status.p50_ms': 2, 'small.status.p95_ms': 3, 'small.status.bytes': 100,
    'small.floor_redraw.p50_ms': 50, 'small.floor_redraw.p95_ms': 60,
  });
  const rows = compareReports(report(1), report(2));
  const status = rows.find((row) => row.metric === 'small.status.p50_ms');
  assert.deepEqual(status, { metric: 'small.status.p50_ms', base: 2, head: 4, change_pct: 100 });
  assert.equal(rows.find((row) => row.metric === 'small.status.bytes').change_pct, 0);
  assert.match(formatComparison(rows), /small\.status\.p50_ms\s+2\s+4\s+\+100%/);
});

test('PERF-4: a metric over its budget fails the check and a metric without a budget is named', () => {
  const budgets = { budgets: { 'small.status.p50_ms': 3, 'small.status.p95_ms': 3, 'small.status.bytes': 100 } };
  const ok = checkBudgets(report(1), budgets);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.unbudgeted.sort(), ['small.floor_redraw.p50_ms', 'small.floor_redraw.p95_ms']);
  const slow = checkBudgets(report(2), budgets);
  assert.equal(slow.ok, false);
  assert.deepEqual(slow.over.map((item) => item.metric), ['small.status.p50_ms', 'small.status.p95_ms']);
});

test('PERF-4b: a budgeted metric absent from the report fails the check and is named', () => {
  const budgets = { budgets: { 'small.status.p50_ms': 3, 'small.floor_redraw.p50_ms': 9, 'large.chat_redraw.p95_ms': 9 } };
  const result = checkBudgets(report(1), budgets);
  assert.equal(result.ok, false);
  assert.deepEqual(result.missing, ['large.chat_redraw.p95_ms']);
});

test('PERF-5: the committed budget file covers every metric of both data sets', () => {
  const budgets = JSON.parse(readFileSync(BUDGET_FILE, 'utf8'));
  const keys = Object.keys(budgets.budgets);
  for (const set of Object.keys(DATASETS)) {
    for (const name of [...Object.keys(ENDPOINTS), 'floor_redraw', 'chat_redraw']) {
      for (const field of ['p50_ms', 'p95_ms', ...(name in ENDPOINTS ? ['bytes'] : [])]) {
        assert.ok(keys.includes(`${set}.${name}.${field}`), `budget for ${set}.${name}.${field}`);
      }
    }
  }
  assert.ok(keys.every((key) => Number.isFinite(budgets.budgets[key]) && budgets.budgets[key] > 0));
});
