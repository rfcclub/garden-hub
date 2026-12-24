import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../dashboard/styles.css', import.meta.url), 'utf8');
const script = readFileSync(new URL('../dashboard/app.js', import.meta.url), 'utf8');

test('unknown repository activity has its own dashed globe style', () => {
  assert.match(script, /card\.dataset\.active = running\.length \? 'true' : known \? 'false' : 'unknown'/);
  assert.match(css, /\.colony-repo\[data-active="unknown"\] \.colony-globe::before\s*\{[^}]*border:\s*2px dashed/);
  assert.match(css, /\.colony-repo\[data-active="unknown"\] \.colony-spin i\s*\{/);
});
