#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dist = join(root, 'dist');
const checks = [];
const check = (name, ok) => checks.push({ name, ok });

check('dist companion-entry exists', existsSync(join(dist, 'companion-entry.mjs')));
check('dist companion bundle exists', existsSync(join(dist, 'companion.mjs')));
const entry = existsSync(join(dist, 'companion-entry.mjs'))
  ? readFileSync(join(dist, 'companion-entry.mjs'), 'utf8')
  : '';
check('entry invokes main()', entry.includes('await main()'));
check('entry does not require tsx', !entry.includes('--import'));

const buildScript = readFileSync(join(root, 'scripts/build-companion-dist.mjs'), 'utf8');
check("build bundles workspace packages", buildScript.includes("packages: 'bundle'"));
check('build provides createRequire banner', buildScript.includes('createRequire'));

const runtimeCommand = readFileSync(join(root, 'src/runtime-command.ts'), 'utf8');
check('runtime prefers companion-entry', runtimeCommand.includes('companion-entry.mjs'));

const launch = readFileSync(join(dist, 'launch-supervisor.mjs'), 'utf8');
check('launch sets dist mode', launch.includes('ZEDGE_COMPANION_DIST'));

const failed = checks.filter((c) => !c.ok);
for (const c of checks) console.log((c.ok ? 'PASS ' : 'FAIL ') + c.name);
console.log(JSON.stringify({ ok: failed.length === 0, checks }, null, 2));
if (failed.length > 0) process.exit(1);
