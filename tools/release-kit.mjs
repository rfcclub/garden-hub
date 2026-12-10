import { execSync, execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync, unlinkSync, mkdirSync, readdirSync, utimesSync, chmodSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';

/**
 * Build a versioned release kit tarball and manifest.
 *
 * @param {{ workdir: string, version: string }} opts
 * @returns {{ tarPath: string, manifestPath: string, checksumsPath: string, tarSha256: string }}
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

  // 3. Detect uncommitted changes in the workdir. Only the output directory
  // subtree itself is ignored (prefix match on the porcelain path), never an
  // unrelated path that merely contains the same substring.
  const outdirRel = '.release-out';
  const statusRaw = execSync('git status --porcelain', { cwd: workdir, encoding: 'utf8' }).trim();
  const status = statusRaw
    .split('\n')
    .filter((line) => line.length > 0)
    .filter((line) => {
      // Porcelain v1: two status columns, a space, then the path.
      const path = line.slice(3).replace(/^"(.*)"$/, '$1');
      return path !== outdirRel && !path.startsWith(`${outdirRel}/`);
    })
    .join('\n')
    .trim();
  if (status.length > 0) {
    throw new Error(`dirty tree: uncommitted changes detected\n${status}`);
  }

  // 4. Collect tracked files from the current tree.
  const trackedRaw = execSync('git ls-files', { cwd: workdir, encoding: 'utf8' });
  const tracked = trackedRaw.split('\n').filter((path) => path.length > 0);
  const sorted = [...tracked].sort();

  // 5. Build manifest entries (omit per-build timestamp for reproducibility).
  const manifest = {
    version,
    files: sorted.map((path) => {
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
  const manifestRel = outManifestPath.slice(outdir.length + 1);

  // 7. Stage files in a deterministic tree with fixed mtimes, then create tar.gz.
  const staging = join(outdir, 'staging');
  mkdirSync(staging, { recursive: true });
  for (const path of sorted) {
    const src = join(workdir, path);
    const dest = join(staging, path);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, readFileSync(src));
    // Preserve the source mode: tracked executables (100755) must ship executable.
    chmodSync(dest, statSync(src).mode & 0o777);
  }
  // Include the manifest at the root of the tarball as well.
  const stagingManifest = join(staging, manifestRel);
  writeFileSync(stagingManifest, readFileSync(outManifestPath));

  // Ship a SHASUMS.txt inside the kit so an operator can verify the extracted
  // contents with the documented `shasum -a 256 -c SHASUMS.txt` command.
  const kitFiles = [...sorted, manifestRel].sort();
  const kitSums = kitFiles
    .map((path) => `${createHash('sha256').update(readFileSync(join(staging, path))).digest('hex')}  ${path}`)
    .join('\n');
  writeFileSync(join(staging, 'SHASUMS.txt'), `${kitSums}\n`);

  // Set all staged files and directories to epoch 0 for deterministic tar headers.
  function setMtimes(dir) {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        setMtimes(full);
      }
      utimesSync(full, new Date(0), new Date(0));
    }
  }
  setMtimes(staging);

  const outTarPath = join(outdir, `garden-hub-${version}.tar.gz`);
  // Build the gzip member ourselves with `gzip -n` (no name/timestamp) and feed
  // it a tar stream with normalized owner/group, so no header byte depends on
  // the build time or the builder's identity.
  const tarBuffer = execFileSync('tar', [
    '-cf',
    '-',
    '--format=ustar',
    '--owner=0',
    '--group=0',
    '--numeric-owner',
    '-C',
    staging,
    ...kitFiles,
    'SHASUMS.txt',
  ], { maxBuffer: 1024 * 1024 * 1024 });
  const gzBuffer = execFileSync('gzip', ['-n'], { input: tarBuffer, maxBuffer: 1024 * 1024 * 1024 });
  writeFileSync(outTarPath, gzBuffer);
  // Normalize the resulting archive mtime for reproducibility.
  utimesSync(outTarPath, new Date(0), new Date(0));

  // Publish the archive digest next to the archive for the sender to relay, and
  // return it so a release transcript can record the exact tested bytes.
  const tarSha256 = createHash('sha256').update(readFileSync(outTarPath)).digest('hex');
  const checksumsPath = join(outdir, 'SHASUMS.txt');
  writeFileSync(checksumsPath, `${tarSha256}  garden-hub-${version}.tar.gz\n`);
  utimesSync(checksumsPath, new Date(0), new Date(0));

  return { tarPath: outTarPath, manifestPath: outManifestPath, checksumsPath, tarSha256 };
}
