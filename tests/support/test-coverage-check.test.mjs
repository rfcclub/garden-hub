import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { uncoveredTests } from "../../scripts/check-test-coverage.mjs";

function fixture(testScript, files) {
  const root = mkdtempSync(join(tmpdir(), "cov-"));
  mkdirSync(join(root, "tools"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { test: testScript } }));
  for (const f of files) writeFileSync(join(root, "tools", f), "");
  return root;
}

test("reports a test file missing from the test script", () => {
  const root = fixture("node --test tools/a.test.mjs", ["a.test.mjs", "b.test.mjs"]);
  assert.deepEqual(uncoveredTests(root), ["tools/b.test.mjs"]);
});

test("a prefix of another name does not count as covered", () => {
  const root = fixture("node --test tools/a-long.test.mjs", ["a-long.test.mjs", "a.test.mjs"]);
  assert.deepEqual(uncoveredTests(root), ["tools/a.test.mjs"]);
});

test("reports nothing when every file is listed", () => {
  const root = fixture("node --test tools/a.test.mjs tools/b.test.mjs", ["a.test.mjs", "b.test.mjs"]);
  assert.deepEqual(uncoveredTests(root), []);
});

test("the repository covers every tools test file", () => {
  assert.deepEqual(uncoveredTests(process.cwd()), []);
});
