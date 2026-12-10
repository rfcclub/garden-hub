import { execSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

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

  // 2. Detect uncommitted changes in the workdir.
  const status = execSync('git status --porcelain', { cwd: workdir, encoding: 'utf8' }).trim();
  if (status.length > 0) {
    throw new Error(`dirty tree: uncommitted changes detected\n${status}`);
  }

  // 3. Collect tracked files from the current tree.
  const trackedRaw = execSync('git ls-files', { cwd: workdir, encoding: 'utf8' });
  const tracked = trackedRaw.split('\n').filter((path) => path.length > 0);

  // 4. Build manifest entries.
  const manifest = {
    version,
    generatedAt: new Date().toISOString(),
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

  // 5. Write manifest.
  const manifestPath = join(workdir, `garden-hub-${version}.manifest.json`);
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

  // 6. Create tar.gz archive with deterministic ordering.
  const tarPath = join(workdir, `garden-hub-${version}.tar.gz`);
  const sorted = [...tracked].sort();
  const manifestRel = manifestPath.slice(workdir.length + 1);
  const tarCommand = `tar -czf ${JSON.stringify(tarPath)} -C ${JSON.stringify(workdir)} ${[...sorted, manifestRel].map(JSON.stringify).join(' ')}`;
  execSync(tarCommand, { cwd: workdir, encoding: 'utf8' });

  return { tarPath, manifestPath };
}
