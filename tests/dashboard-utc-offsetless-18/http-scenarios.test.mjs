import { expect, test } from 'vitest';
import { runHttpCases } from './http-node-adapter.mjs';

const tests = {
  offsetless: 'DASH-021: offsetless works timestamps display the instant used for ordering',
  offsets: 'DASH-013: mixed timestamp offsets are ordered by instant, not by text',
  fractions: 'DASH-022: works timestamps reflect the SQLite instant at precision and year boundaries',
  fallback: 'DASH-023: SQLite-unparseable works timestamps retain their previous fallback',
  nonIso: 'DASH-024: SQLite-recognized time-only and Julian day strings show their sort instants',
  blob: 'DASH-025: SQLite-parseable BLOB keeps null output and SQLite sort order',
  undatedPage: 'DASH-014: a row without an updated_at timestamp is still reachable after page one',
};

test('sqlite-instant-in-works-output-offsetless-timestamp-on-non-utc-host', () => {
  expect(runHttpCases([tests.offsetless])).toBe(1);
});

test('sqlite-instant-in-works-output-explicit-offsets-and-fractions', () => {
  expect(runHttpCases([tests.offsets, tests.fractions])).toBe(2);
});

test('sqlite-instant-in-works-output-unparseable-sqlite-timestamps', () => {
  expect(runHttpCases([tests.fallback])).toBe(1);
});

test('sqlite-instant-in-works-output-sqlite-supported-non-iso-strings', () => {
  expect(runHttpCases([tests.nonIso])).toBe(1);
});

test('sqlite-instant-in-works-output-non-text-sqlite-parseable-timestamp', () => {
  expect(runHttpCases([tests.blob])).toBe(1);
});

test('sqlite-instant-in-works-output-one-row-pagination', () => {
  expect(runHttpCases([tests.offsetless, tests.undatedPage])).toBe(2);
});
