#!/usr/bin/env node
// Pass/fail gate for security scans. It prints only a count, never a finding,
// so public CI logs carry no vulnerability details.
//
//   security-gate.mjs sarif <file-or-dir> [--expect-findings]
//   security-gate.mjs npm-audit <audit.json> [--expect-findings]
//
// Exit 0: no findings (or, with --expect-findings, at least one finding).
// Exit 1: the opposite. Exit 2: unreadable input.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export function countSarif(path) {
  const files = statSync(path).isDirectory()
    ? readdirSync(path).filter((f) => f.endsWith(".sarif")).map((f) => join(path, f))
    : [path];
  if (files.length === 0) throw new Error("no sarif files");
  let n = 0;
  for (const f of files) {
    const doc = JSON.parse(readFileSync(f, "utf8"));
    for (const run of doc.runs ?? []) n += (run.results ?? []).length;
  }
  return n;
}

export function countNpmAudit(path) {
  const doc = JSON.parse(readFileSync(path, "utf8"));
  if (doc.error) throw new Error("audit failed");
  const v = doc.metadata?.vulnerabilities;
  if (!v) throw new Error("no audit metadata");
  return (v.moderate ?? 0) + (v.high ?? 0) + (v.critical ?? 0);
}

export function verdict(count, expectFindings) {
  return expectFindings ? count > 0 : count === 0;
}

function main(argv) {
  const [kind, path, ...flags] = argv;
  const expect = flags.includes("--expect-findings");
  let count;
  try {
    count = kind === "sarif" ? countSarif(path) : kind === "npm-audit" ? countNpmAudit(path) : NaN;
    if (Number.isNaN(count)) throw new Error("unknown kind");
  } catch {
    console.log(`${kind ?? "scan"}: could not read results`);
    return 2;
  }
  const ok = verdict(count, expect);
  console.log(`${kind}: ${count} finding(s), ${ok ? "pass" : "fail"}${expect ? " (negative control)" : ""}`);
  return ok ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
