import { buildReleaseKit } from './release-kit.mjs';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

const workdir = process.cwd();
const packageJson = JSON.parse(readFileSync(join(workdir, 'package.json'), 'utf8'));
const version = packageJson.version;

const result = buildReleaseKit({ workdir, version });
console.log(JSON.stringify(result, null, 2));
