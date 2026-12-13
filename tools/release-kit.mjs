import { execSync, execFileSync } from 'node:child_process';
import { existsSync, readFileSync, lstatSync, writeFileSync, unlinkSync, mkdirSync, readdirSync, utimesSync, chmodSync } from 'node:fs';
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
  // unrelated path that merely contains the same substring. `-z` keeps paths
  // raw: without it git C-quotes non-ASCII names.
  const outdirRel = '.release-out';
  const statusRaw = execSync('git status --porcelain -z', { cwd: workdir, encoding: 'utf8' });
  const statusRecords = statusRaw.split('\0').filter((record) => record.length > 0);
  const dirtyPaths = [];
  for (let i = 0; i < statusRecords.length; i += 1) {
    const record = statusRecords[i];
    // Porcelain v1 with -z: two status columns, a space, then the path. For
    // renames/copies the original path follows as its own NUL-terminated record.
    const path = record.slice(3);
    if (record[0] === 'R' || record[0] === 'C') i += 1;
    if (path === outdirRel || path.startsWith(`${outdirRel}/`)) continue;
    dirtyPaths.push(`${record.slice(0, 2)} ${path}`);
  }
  if (dirtyPaths.length > 0) {
    throw new Error(`dirty tree: uncommitted changes detected\n${dirtyPaths.join('\n')}`);
  }

  // 4. Collect tracked files with their git index modes. Modes come from the
  // index (100644/100755 only), never from the worktree checkout, whose bits
  // depend on the builder's umask. `-z` keeps paths raw.
  const trackedRaw = execSync('git ls-files -s -z', { cwd: workdir, encoding: 'utf8' });
  const tracked = trackedRaw
    .split('\0')
    .filter((record) => record.length > 0)
    .map((record) => {
      const match = /^(\d{6}) [0-9a-f]+ \d\t([\s\S]+)$/.exec(record);
      if (!match) throw new Error(`unexpected git ls-files -s record: ${record}`);
      const [, gitMode, path] = match;
      return { gitMode, path, mode: gitMode === '100755' ? 0o755 : 0o644 };
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  for (const { gitMode, path } of tracked) {
    // lstat, not stat: a tracked symlink must be rejected rather than shipped
    // as a regular file with its (possibly outside-repo) target's bytes.
    const stats = lstatSync(join(workdir, path));
    if (!stats.isFile()) {
      throw new Error(`refusing to ship ${path}: not a regular file (symlinks and special files are not release content)`);
    }
    if (gitMode !== '100644' && gitMode !== '100755') {
      throw new Error(`unsupported tracked mode ${gitMode} for ${path}: only regular files (100644/100755) can go in the kit`);
    }
  }
  const sorted = tracked.map(({ path }) => path);

  // 5. Build manifest entries (omit per-build timestamp for reproducibility).
  const manifest = {
    version,
    files: tracked.map(({ path }) => {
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
  for (const { path, mode } of tracked) {
    const src = join(workdir, path);
    const dest = join(staging, path);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, readFileSync(src));
    // Apply the index mode, not the worktree mode: tracked executables
    // (100755) must ship executable, and no other bit may vary by umask.
    chmodSync(dest, mode);
  }
  // Include the manifest at the root of the tarball as well.
  const stagingManifest = join(staging, manifestRel);
  writeFileSync(stagingManifest, readFileSync(outManifestPath));
  chmodSync(stagingManifest, 0o644);

  // Ship a SHASUMS.txt inside the kit so an operator can verify the extracted
  // contents with the documented `shasum -a 256 -c SHASUMS.txt` command.
  const kitFiles = [...sorted, manifestRel].sort();
  const kitSums = kitFiles
    .map((path) => `${createHash('sha256').update(readFileSync(join(staging, path))).digest('hex')}  ${path}`)
    .join('\n');
  const stagingSums = join(staging, 'SHASUMS.txt');
  writeFileSync(stagingSums, `${kitSums}\n`);
  chmodSync(stagingSums, 0o644);

  // Set all staged files and directories to epoch 0 for deterministic tar
  // headers, and normalize directory modes so the umask cannot leak in.
  function setMtimes(dir) {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const stats = lstatSync(full);
      if (stats.isDirectory()) {
        setMtimes(full);
        chmodSync(full, 0o755);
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
    // `--` ends option parsing: a tracked file named like a tar option must be
    // archived, never interpreted (or, on GNU tar, executed).
    '--',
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
