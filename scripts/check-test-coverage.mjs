// Fails when a tools/*.test.mjs file is not listed in the `npm test` script.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export function uncoveredTests(root) {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const listed = new Set((pkg.scripts?.test ?? "").split(/\s+/));
  return readdirSync(join(root, "tools"))
    .filter((name) => name.endsWith(".test.mjs"))
    .map((name) => `tools/${name}`)
    .filter((path) => !listed.has(path))
    .sort();
}

const here = dirname(fileURLToPath(import.meta.url));
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = process.argv[2] ? resolve(process.argv[2]) : resolve(here, "..");
  const missing = uncoveredTests(root);
  if (missing.length > 0) {
    console.error("Test files not run by `npm test`:\n  " + missing.join("\n  "));
    console.error("Add them to the `test` script in package.json.");
    process.exit(1);
  }
  console.log("All tools/*.test.mjs files are covered by `npm test`.");
}
