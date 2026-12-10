import { execSync, execFileSync } from 'node:child_process';
import { env } from 'node:process';
import { existsSync, readFileSync, statSync, writeFileSync, unlinkSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';

/**
 * Build a versioned release kit tarball and manifest.
 *
 * @param {{ workdir: string, version: string }} opts
 * @returns {{ tarPath: string, manifestPath: string }}
 */
export function buildReleaseKit({ workdir, version }) {
  // 1. Verify version matches package.json.
  const packageJson = JSON.parse(readFileSync(join(workdir, 'package.json'), 'utf8'));
  if (packageJson.version !== version) {
    throw new Error(`version mismatch: requested ${version}, package.json has ${packageJson.version}`);
  }

  // 2. Clean any previous own artifacts so reruns are not flagged dirty.
  const manifestPath = join(workdir, `garden-hub-${version}.manifest.json`);
  const tarPath = join(workdir, `garden-hub-${version}.tar.gz`);
  for (const p of [manifestPath, tarPath]) {
    if (existsSync(p)) unlinkSync(p);
  }

  // 3. Detect uncommitted changes in the workdir.
  const status = execSync('git status --porcelain', { cwd: workdir, encoding: 'utf8' }).trim();
  if (status.length > 0) {
    throw new Error(`dirty tree: uncommitted changes detected\n${status}`);
  }

  // 4. Collect tracked files from the current tree.
  const trackedRaw = execSync('git ls-files', { cwd: workdir, encoding: 'utf8' });
  const tracked = trackedRaw.split('\n').filter((path) => path.length > 0);

  // 5. Build manifest entries (omit per-build timestamp for reproducibility).
  const manifest = {
    version,
    files: tracked.map((path) => {
      const full = join(workdir, path);
      const data = readFileSync(full);
      return {
        path,
        size: data.length,
        sha256: createHash('sha256').update(data).digest('hex'),
      };
    }),
  };

  // 6. Write manifest outside the checked tree to avoid dirty reruns.
  const outdir = join(workdir, '.release-out');
  mkdirSync(outdir, { recursive: true });
  const outManifestPath = join(outdir, `garden-hub-${version}.manifest.json`);
  writeFileSync(outManifestPath, JSON.stringify(manifest, null, 2));

  // 7. Create deterministic tar.gz archive with fixed mtime and gzip timestamp.
  const outTarPath = join(outdir, `garden-hub-${version}.tar.gz`);
  const sorted = [...tracked].sort();
  const manifestRel = outManifestPath.slice(outdir.length + 1);
  execFileSync('tar', [
    '-czf',
    outTarPath,
    '-C',
    workdir,
    '--mtime=@0',
    '-I',
    env.GZIP ?? 'gzip -n',
    ...sorted,
    manifestRel,
  ], { cwd: outdir });

  return { tarPath: outTarPath, manifestPath: outManifestPath };
}
