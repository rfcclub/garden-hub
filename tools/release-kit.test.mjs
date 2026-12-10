import { execSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
