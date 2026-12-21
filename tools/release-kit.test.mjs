import { execSync, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { buildReleaseKit } from './release-kit.mjs';

function initGitRepo(dir) {
  execSync('git init', { cwd: dir, stdio: 'ignore' });
  execSync('git config user.email "test@test"', { cwd: dir, stdio: 'ignore' });
  execSync('git config user.name "Test"', { cwd: dir, stdio: 'ignore' });
  execSync('git add -A', { cwd: dir, stdio: 'ignore' });
  execSync('git commit -m "init"', { cwd: dir, stdio: 'ignore' });
}

test('RELEASE-1: buildReleaseKit returns versioned paths, files, and manifest', async () => {
  const workdir = mkdtempSync(join(tmpdir(), 'ghub-release-'));
  try {
    writeFileSync(join(workdir, 'package.json'), '{"version":"0.1.0"}');
    writeFileSync(join(workdir, 'README.md'), 'ok');
    initGitRepo(workdir);
    const result = buildReleaseKit({ workdir, version: '0.1.0' });
    assert.ok(result.tarPath.endsWith('.tar.gz'));
    assert.ok(result.tarPath.includes('garden-hub-0.1.0'));
    assert.ok(result.manifestPath.endsWith('.json'));
    assert.ok(result.manifestPath.includes('garden-hub-0.1.0'));
    assert.ok(existsSync(result.tarPath), 'tar.gz must exist');
    assert.ok(existsSync(result.manifestPath), 'manifest must exist');

    const manifest = JSON.parse(readFileSync(result.manifestPath, 'utf8'));
    assert.equal(manifest.version, '0.1.0');
    assert.ok(Array.isArray(manifest.files), 'manifest.files must be an array');
    assert.ok(manifest.files.length > 0, 'manifest must list files');
    assert.ok(manifest.files.some((f) => f.path === 'README.md'));

    for (const file of manifest.files) {
      assert.ok(file.sha256, `missing sha256 for ${file.path}`);
      const computed = createHash('sha256').update(readFileSync(join(workdir, file.path))).digest('hex');
      assert.equal(file.sha256, computed, `sha256 mismatch for ${file.path}`);
    }

    const listing = execSync(`tar -tzf ${JSON.stringify(result.tarPath)}`, { encoding: 'utf8' });
    for (const file of manifest.files) {
      assert.ok(listing.includes(file.path), `${file.path} missing from tarball`);
    }
  } finally {
    execSync(`rm -rf ${JSON.stringify(workdir)}`, { stdio: 'ignore' });
  }
});

test('RELEASE-2: buildReleaseKit errors on a dirty tree', async () => {
  const workdir = mkdtempSync(join(tmpdir(), 'ghub-release-dirty-'));
  try {
    writeFileSync(join(workdir, 'package.json'), '{"version":"0.1.0"}');
    writeFileSync(join(workdir, 'README.md'), 'ok');
    initGitRepo(workdir);
    writeFileSync(join(workdir, 'extra.txt'), 'dirty');
    assert.throws(() => buildReleaseKit({ workdir, version: '0.1.0' }), /dirty tree/);
  } finally {
    execSync(`rm -rf ${JSON.stringify(workdir)}`, { stdio: 'ignore' });
  }
});

test('RELEASE-2b: dirty filter matches only the output directory itself', async () => {
  const workdir = mkdtempSync(join(tmpdir(), 'ghub-release-dirty-name-'));
  try {
    writeFileSync(join(workdir, 'package.json'), '{"version":"0.1.0"}');
    writeFileSync(join(workdir, 'README.md'), 'ok');
    initGitRepo(workdir);
    // A tracked-adjacent untracked file whose name merely contains the output dir
    // name must still count as dirty: only the output dir subtree is ignored.
    writeFileSync(join(workdir, 'foo.release-out-notes.txt'), 'dirty');
    assert.throws(() => buildReleaseKit({ workdir, version: '0.1.0' }), /dirty tree/);
  } finally {
    execSync(`rm -rf ${JSON.stringify(workdir)}`, { stdio: 'ignore' });
  }
});

test('RELEASE-3: buildReleaseKit errors on version mismatch', async () => {
  const workdir = mkdtempSync(join(tmpdir(), 'ghub-release-mismatch-'));
  try {
    writeFileSync(join(workdir, 'package.json'), '{"version":"0.2.0"}');
    writeFileSync(join(workdir, 'README.md'), 'ok');
    initGitRepo(workdir);
    assert.throws(() => buildReleaseKit({ workdir, version: '0.1.0' }), /version mismatch/);
  } finally {
    execSync(`rm -rf ${JSON.stringify(workdir)}`, { stdio: 'ignore' });
  }
});

test('RELEASE-4: buildReleaseKit produces reproducible artifacts across a second boundary', async () => {
  const workdir = mkdtempSync(join(tmpdir(), 'ghub-release-repro-'));
  const saved = mkdtempSync(join(tmpdir(), 'ghub-release-repro-saved-'));
  try {
    writeFileSync(join(workdir, 'package.json'), '{"version":"0.1.0"}');
    writeFileSync(join(workdir, 'README.md'), 'ok');
    // A tracked executable fixture: its mode must survive into the tarball.
    writeFileSync(join(workdir, 'run.sh'), '#!/bin/sh\necho ok\n');
    chmodSync(join(workdir, 'run.sh'), 0o755);
    initGitRepo(workdir);

    const first = buildReleaseKit({ workdir, version: '0.1.0' });
    const firstTar = readFileSync(first.tarPath);
    const firstManifest = JSON.parse(readFileSync(first.manifestPath, 'utf8'));
    // Copy the first artifacts aside; the second build overwrites the same paths.
    writeFileSync(join(saved, 'first.tar.gz'), firstTar);

    // Cross the gzip timestamp second boundary so a build-time stamp is visible.
    await new Promise((resolve) => setTimeout(resolve, 2100));

    const second = buildReleaseKit({ workdir, version: '0.1.0' });
    const secondTar = readFileSync(second.tarPath);
    const secondManifest = JSON.parse(readFileSync(second.manifestPath, 'utf8'));

    // The gzip header MTIME (bytes 4-7) must be zero, not the build time.
    assert.equal(secondTar.subarray(4, 8).readUInt32LE(0), 0, 'gzip header MTIME must be zero');

    // Tar headers must carry a normalized owner/group, never the builder's
    // identity: uid/gid are zero and the uname/gname fields are empty.
    const rawTar = execFileSync('gzip', ['-dc'], { input: secondTar, maxBuffer: 1024 * 1024 * 1024 });
    const field = (start, end) => rawTar.subarray(start, end).toString('utf8').replace(/\0.*$/s, '');
    assert.equal(parseInt(field(108, 116).trim(), 8), 0, 'tar uid must be 0');
    assert.equal(parseInt(field(116, 124).trim(), 8), 0, 'tar gid must be 0');
    assert.equal(field(265, 297), '', 'tar uname must be empty');
    assert.equal(field(297, 329), '', 'tar gname must be empty');

    const firstTarHash = createHash('sha256').update(firstTar).digest('hex');
    const secondTarHash = createHash('sha256').update(secondTar).digest('hex');
    assert.equal(firstTarHash, secondTarHash, 'tar.gz must be byte-reproducible');

    assert.equal(firstManifest.files.length, secondManifest.files.length);
    for (let i = 0; i < firstManifest.files.length; i++) {
      assert.equal(firstManifest.files[i].sha256, secondManifest.files[i].sha256, `manifest sha256 mismatch for ${firstManifest.files[i].path}`);
    }
    assert.ok(!('generatedAt' in firstManifest), 'manifest must not contain per-build generatedAt');

    // The executable bit must survive extraction from the tarball.
    const extractDir = join(saved, 'extract');
    mkdirSync(extractDir, { recursive: true });
    execFileSync('tar', ['-xpzf', second.tarPath, '-C', extractDir, 'run.sh']);
    assert.equal(statSync(join(extractDir, 'run.sh')).mode & 0o777, 0o755, 'run.sh must extract as 0755');
  } finally {
    execSync(`rm -rf ${JSON.stringify(workdir)} ${JSON.stringify(saved)}`, { stdio: 'ignore' });
  }
});

test('RELEASE-6: buildReleaseKit writes a verifiable SHASUMS.txt into the kit', async () => {
  const workdir = mkdtempSync(join(tmpdir(), 'ghub-release-sums-'));
  const extractDir = mkdtempSync(join(tmpdir(), 'ghub-release-sums-extract-'));
  try {
    writeFileSync(join(workdir, 'package.json'), '{"version":"0.1.0"}');
    writeFileSync(join(workdir, 'README.md'), 'ok');
    initGitRepo(workdir);
    const result = buildReleaseKit({ workdir, version: '0.1.0' });

    // SHASUMS.txt ships inside the kit, so a user can check it after extraction.
    execFileSync('tar', ['-xzf', result.tarPath, '-C', extractDir]);
    const sumsPath = join(extractDir, 'SHASUMS.txt');
    assert.ok(existsSync(sumsPath), 'SHASUMS.txt must be inside the kit');
    const sums = readFileSync(sumsPath, 'utf8');
    assert.match(sums, /^[0-9a-f]{64}  README\.md$/m);

    // `shasum -a 256 -c` is the documented verification command; it must pass.
    const checked = execSync('shasum -a 256 -c SHASUMS.txt', { cwd: extractDir, encoding: 'utf8' });
    assert.match(checked, /README\.md: OK/);

    // The archive digest is published next to the archive for the sender to relay.
    const archiveDigest = createHash('sha256').update(readFileSync(result.tarPath)).digest('hex');
    assert.equal(result.tarSha256, archiveDigest, 'buildReleaseKit must report the archive digest');
    assert.ok(existsSync(result.checksumsPath), 'a checksum file must accompany the archive');
    assert.equal(
      readFileSync(result.checksumsPath, 'utf8'),
      `${archiveDigest}  garden-hub-0.1.0.tar.gz\n`,
    );
  } finally {
    execSync(`rm -rf ${JSON.stringify(workdir)} ${JSON.stringify(extractDir)}`, { stdio: 'ignore' });
  }
});

test('RELEASE-5: CLI entrypoint builds release kit', async () => {
  const workdir = mkdtempSync(join(tmpdir(), 'ghub-release-cli-'));
  try {
    writeFileSync(join(workdir, 'package.json'), '{"version":"0.1.0","name":"ghub"}');
    writeFileSync(join(workdir, 'README.md'), 'ok');
    // Provide the real release-kit implementation and CLI in the temp repo.
    const cliDir = join(workdir, 'tools');
    mkdirSync(cliDir, { recursive: true });
    const releaseKitSrc = join(process.cwd(), 'tools', 'release-kit.mjs');
    const releaseKitDest = join(cliDir, 'release-kit.mjs');
    writeFileSync(releaseKitDest, readFileSync(releaseKitSrc));
    // Copy the shipped entrypoint bytes so the test exercises the real CLI.
    const cliPath = join(cliDir, 'release-kit-cli.mjs');
    writeFileSync(cliPath, readFileSync(join(process.cwd(), 'tools', 'release-kit-cli.mjs')));
    initGitRepo(workdir);
    const out = execSync(`node tools/release-kit-cli.mjs`, { cwd: workdir, encoding: 'utf8' });
    const result = JSON.parse(out);
    assert.ok(result.tarPath.endsWith('.tar.gz'));
    assert.ok(existsSync(result.tarPath));
  } finally {
    execSync(`rm -rf ${JSON.stringify(workdir)}`, { stdio: 'ignore' });
  }
});

test('RELEASE-7: release notes record the version, checks, and limits without claiming a publish', async () => {
  const packageJson = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'));
  const notes = readFileSync(join(process.cwd(), 'RELEASES.md'), 'utf8');

  // The notes must describe the version this repository builds.
  assert.match(notes, new RegExp(`^# Garden Hub ${packageJson.version}`, 'm'));
  // The versioned artifact names are what the kit actually produces.
  assert.ok(notes.includes(`garden-hub-${packageJson.version}.tar.gz`), 'notes must name the archive');
  assert.ok(notes.includes(`garden-hub-${packageJson.version}.manifest.json`), 'notes must name the manifest');
  assert.ok(notes.includes('SHASUMS.txt'), 'notes must document checksum verification');
  assert.ok(notes.includes('shasum -a 256 -c SHASUMS.txt'), 'notes must show the verification command');

  // The tag to create, and that publishing it is a separate authorized action.
  assert.ok(notes.includes(`v${packageJson.version}`), 'notes must name the release tag');
  assert.match(notes, /separately authorized/i, 'notes must state that publishing is separately authorized');
  assert.doesNotMatch(notes, /\b(is|has been|was) published (to|on) npm\b/i, 'notes must not claim a publish happened');

  // Required sections for operators.
  for (const heading of ['Upgrade', 'Rollback', 'Known limitations', 'Tested']) {
    assert.match(notes, new RegExp(`^#+ .*${heading}`, 'mi'), `notes must document ${heading}`);
  }

  // INSTALL.md must point at the release record instead of duplicating it.
  const install = readFileSync(join(process.cwd(), 'INSTALL.md'), 'utf8');
  assert.ok(install.includes('RELEASES.md'), 'INSTALL.md must link the release notes');
});

test('RELEASE-8: staged modes come from the git index, not the worktree or umask', async () => {
  const workdir = mkdtempSync(join(tmpdir(), 'ghub-release-umask-'));
  try {
    writeFileSync(join(workdir, 'package.json'), '{"version":"0.1.0"}');
    writeFileSync(join(workdir, 'README.md'), 'ok');
    writeFileSync(join(workdir, 'plain.txt'), 'plain');
    writeFileSync(join(workdir, 'run.sh'), '#!/bin/sh\necho ok\n');
    chmodSync(join(workdir, 'run.sh'), 0o755);
    chmodSync(join(workdir, 'plain.txt'), 0o600);
    initGitRepo(workdir);

    // A worktree-only mode change that does not touch the exec bit is not dirty,
    // so the builder must ignore it and use the indexed 100755.
    chmodSync(join(workdir, 'run.sh'), 0o700);

    const savedUmask = process.umask(0o022);
    let first;
    try {
      first = buildReleaseKit({ workdir, version: '0.1.0' });
    } finally {
      process.umask(savedUmask);
    }
    const firstTar = readFileSync(first.tarPath);
    const firstManifest = JSON.parse(readFileSync(first.manifestPath, 'utf8'));

    const secondUmask = process.umask(0o077);
    let second;
    try {
      second = buildReleaseKit({ workdir, version: '0.1.0' });
    } finally {
      process.umask(secondUmask);
    }
    const secondTar = readFileSync(second.tarPath);

    assert.equal(
      createHash('sha256').update(firstTar).digest('hex'),
      createHash('sha256').update(secondTar).digest('hex'),
      'the builder umask must not change the archive bytes',
    );
    assert.equal(JSON.parse(readFileSync(second.manifestPath, 'utf8')).files.length, firstManifest.files.length);

    const extractDir = join(workdir, '.extract');
    mkdirSync(extractDir, { recursive: true });
    execFileSync('tar', ['-xpzf', second.tarPath, '-C', extractDir, 'run.sh', 'plain.txt']);
    assert.equal(statSync(join(extractDir, 'run.sh')).mode & 0o777, 0o755, 'indexed 100755 must extract as 0755');
    assert.equal(statSync(join(extractDir, 'plain.txt')).mode & 0o777, 0o644, 'indexed 100644 must extract as 0644');
  } finally {
    execSync(`rm -rf ${JSON.stringify(workdir)}`, { stdio: 'ignore' });
  }
});

test('RELEASE-9: dash-leading and non-ASCII tracked names are archived, not interpreted', async () => {
  const workdir = mkdtempSync(join(tmpdir(), 'ghub-release-weird-names-'));
  const extractDir = mkdtempSync(join(tmpdir(), 'ghub-release-weird-extract-'));
  try {
    writeFileSync(join(workdir, 'package.json'), '{"version":"0.1.0"}');
    writeFileSync(join(workdir, 'README.md'), 'ok');
    // A tracked file whose name looks like a tar option must be a member, never
    // an option (GNU tar would even run --checkpoint-action at build time).
    writeFileSync(join(workdir, '--exclude=README.md'), 'dash');
    writeFileSync(join(workdir, 'uni\u00e9.txt'), 'unicode');
    initGitRepo(workdir);

    const result = buildReleaseKit({ workdir, version: '0.1.0' });
    const manifest = JSON.parse(readFileSync(result.manifestPath, 'utf8'));
    const paths = manifest.files.map((f) => f.path);
    assert.ok(paths.includes('--exclude=README.md'), 'dash-leading file must be in the manifest');
    assert.ok(paths.includes('uni\u00e9.txt'), 'non-ASCII file must be in the manifest by its real name');

    // Inspect the raw tar bytes: `tar -tzf` escapes non-ASCII names for the
    // terminal, so a listing-based check would hide a mangled member name.
    const rawTar = execFileSync('gzip', ['-dc'], { input: readFileSync(result.tarPath), maxBuffer: 1024 * 1024 * 1024 });
    assert.ok(rawTar.includes(Buffer.from('--exclude=README.md')), 'dash-leading file must be in the archive');
    assert.ok(rawTar.includes(Buffer.from('uni\u00e9.txt', 'utf8')), 'non-ASCII file must be in the archive by its real name');

    execFileSync('tar', ['-xzf', result.tarPath, '-C', extractDir, '--', 'README.md', '--exclude=README.md', 'uni\u00e9.txt']);
    assert.equal(readFileSync(join(extractDir, 'README.md'), 'utf8'), 'ok', 'README.md must not be excluded');
    assert.equal(readFileSync(join(extractDir, 'uni\u00e9.txt'), 'utf8'), 'unicode');
  } finally {
    execSync(`rm -rf ${JSON.stringify(workdir)} ${JSON.stringify(extractDir)}`, { stdio: 'ignore' });
  }
});

test('RELEASE-10: buildReleaseKit refuses tracked symlinks instead of shipping their target', async () => {
  const workdir = mkdtempSync(join(tmpdir(), 'ghub-release-symlink-'));
  const outside = mkdtempSync(join(tmpdir(), 'ghub-release-symlink-outside-'));
  try {
    writeFileSync(join(workdir, 'package.json'), '{"version":"0.1.0"}');
    writeFileSync(join(workdir, 'README.md'), 'ok');
    writeFileSync(join(outside, 'secret.txt'), 'outside content');
    execSync(`ln -s ${JSON.stringify(join(outside, 'secret.txt'))} link-secret.txt`, { cwd: workdir });
    initGitRepo(workdir);

    assert.throws(
      () => buildReleaseKit({ workdir, version: '0.1.0' }),
      /not a regular file/,
      'a tracked symlink must not be shipped',
    );
  } finally {
    execSync(`rm -rf ${JSON.stringify(workdir)} ${JSON.stringify(outside)}`, { stdio: 'ignore' });
  }
});
