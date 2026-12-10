import { execSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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

test('RELEASE-4: buildReleaseKit produces reproducible artifacts', async () => {
  const workdir = mkdtempSync(join(tmpdir(), 'ghub-release-repro-'));
  try {
    writeFileSync(join(workdir, 'package.json'), '{"version":"0.1.0"}');
    writeFileSync(join(workdir, 'README.md'), 'ok');
    initGitRepo(workdir);
    const first = buildReleaseKit({ workdir, version: '0.1.0' });
    const second = buildReleaseKit({ workdir, version: '0.1.0' });

    const firstTarHash = createHash('sha256').update(readFileSync(first.tarPath)).digest('hex');
    const secondTarHash = createHash('sha256').update(readFileSync(second.tarPath)).digest('hex');
    assert.equal(firstTarHash, secondTarHash, 'tar.gz must be byte-reproducible');

    const firstManifest = JSON.parse(readFileSync(first.manifestPath, 'utf8'));
    const secondManifest = JSON.parse(readFileSync(second.manifestPath, 'utf8'));
    assert.equal(firstManifest.files.length, secondManifest.files.length);
    for (let i = 0; i < firstManifest.files.length; i++) {
      assert.equal(firstManifest.files[i].sha256, secondManifest.files[i].sha256, `manifest sha256 mismatch for ${firstManifest.files[i].path}`);
    }
    assert.ok(!('generatedAt' in firstManifest), 'manifest must not contain per-build generatedAt');
  } finally {
    execSync(`rm -rf ${JSON.stringify(workdir)}`, { stdio: 'ignore' });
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
    const cliPath = join(cliDir, 'release-kit-cli.mjs');
    writeFileSync(cliPath, `import { buildReleaseKit } from './release-kit.mjs';\nconst workdir = process.cwd();\nconst version = JSON.parse(await import('node:fs').then(({readFileSync}) => readFileSync(workdir + '/package.json', 'utf8'))).version;\nconst result = buildReleaseKit({ workdir, version });\nconsole.log(JSON.stringify(result));\n`);
    initGitRepo(workdir);
    const out = execSync(`node tools/release-kit-cli.mjs`, { cwd: workdir, encoding: 'utf8' });
    const result = JSON.parse(out);
    assert.ok(result.tarPath.endsWith('.tar.gz'));
    assert.ok(existsSync(result.tarPath));
  } finally {
    execSync(`rm -rf ${JSON.stringify(workdir)}`, { stdio: 'ignore' });
  }
});
