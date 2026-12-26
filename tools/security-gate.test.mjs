import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { countSarif, countNpmAudit, verdict } from "./security-gate.mjs";

const gate = new URL("./security-gate.mjs", import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), "gate-"));
test.after(() => rmSync(dir, { recursive: true, force: true }));

const sarif = (n) => JSON.stringify({ runs: [{ results: Array.from({ length: n }, () => ({ ruleId: "x", message: { text: "SECRET-DETAIL" } })) }] });
const audit = (m, h, c) => JSON.stringify({ metadata: { vulnerabilities: { low: 5, moderate: m, high: h, critical: c } } });
const run = (...a) => spawnSync(process.execPath, [gate, ...a], { encoding: "utf8" });

test("clean sarif passes and bad sample fails (negative control)", () => {
  writeFileSync(join(dir, "clean.sarif"), sarif(0));
  writeFileSync(join(dir, "bad.sarif"), sarif(2));
  assert.equal(run("sarif", join(dir, "clean.sarif")).status, 0);
  assert.equal(run("sarif", join(dir, "bad.sarif")).status, 1);
  assert.equal(run("sarif", join(dir, "bad.sarif"), "--expect-findings").status, 0);
  assert.equal(run("sarif", join(dir, "clean.sarif"), "--expect-findings").status, 1);
});

test("gate output never contains finding details", () => {
  const out = run("sarif", join(dir, "bad.sarif"));
  assert.match(out.stdout, /2 finding\(s\)/);
  assert.doesNotMatch(out.stdout + out.stderr, /SECRET-DETAIL|ruleId/);
});

test("npm audit counts moderate and above, ignores low", () => {
  writeFileSync(join(dir, "a.json"), audit(0, 0, 0));
  assert.equal(countNpmAudit(join(dir, "a.json")), 0);
  writeFileSync(join(dir, "b.json"), audit(1, 2, 1));
  assert.equal(countNpmAudit(join(dir, "b.json")), 4);
  assert.equal(run("npm-audit", join(dir, "b.json")).status, 1);
});

test("unreadable input fails closed", () => {
  writeFileSync(join(dir, "junk.json"), "{}");
  assert.equal(run("npm-audit", join(dir, "junk.json")).status, 2);
  assert.equal(run("sarif", join(dir, "missing.sarif")).status, 2);
  assert.equal(verdict(0, false), true);
  assert.equal(countSarif(join(dir, "bad.sarif")), 2);
});
