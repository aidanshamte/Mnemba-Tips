// Heroku roles reproduce each former Azure workload's environment (scripts/azure/heroku-role.sh).
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, writeFileSync, chmodSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const ALL = {OPENAI_API_KEY: 'x', OPENAI_ENABLED: 'true', AI_SHADOW_PER_RUN: '2', GEMINI_API_KEY: 'x', GEMINI_ENABLED: 'true', MNEMBA_REPORT_RECIPIENTS: 'a@b.c',
  MNEMBA_EMAIL_SENDER: 'r@b.c', MNEMBA_PUBLIC_URL: 'https://x', BALLDONTLIE_API_KEY: 'x', FIVE_DOLLAR_FOOTBALL_API_KEY: 'x', MNEMBA_INTERNAL_TOKEN: 'x',
  MNEMBA_BDL_CUTOFF: '2026-12-14T12:00:00Z', MNEMBA_BDL_COMPUTE_HOURS: '150', MNEMBA_ENABLE_UPDATES: '1', DATABASE_URL: 'postgres://h/db', NODE_OPTIONS: '--x', MNEMBA_JOB_CRON: 'stale', THESTATSAPI_API_KEY: 'x', RESEND_API_KEY: 're_test', MNEMBA_EMAIL_PROVIDER: 'resend'};

function run(role, date = null) {
  const dir = mkdtempSync(join(tmpdir(), 'role-'));
  // Stub `node` and (optionally) `date`: print the script it would run and the environment it would get.
  writeFileSync(join(dir, 'node'), '#!/bin/sh\necho "SCRIPT=$1"\nenv\n'); chmodSync(join(dir, 'node'), 0o755);
  if (date) { writeFileSync(join(dir, 'date'), `#!/bin/sh\necho ${date}\n`); chmodSync(join(dir, 'date'), 0o755); }
  const r = spawnSync('sh', ['scripts/azure/heroku-role.sh', role], {env: {...ALL, PATH: `${dir}:${process.env.PATH}`}, encoding: 'utf8'});
  assert.equal(r.status, 0, r.stderr);
  const env = Object.fromEntries(r.stdout.split('\n').filter(l => l.includes('=')).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  return {env, out: r.stdout};
}

test('web role: no AI keys, no email settings, no job schedule; binds all interfaces', () => {
  const {env} = run('web');
  assert.equal(env.SCRIPT, 'scripts/azure/start.mjs');
  for (const k of ['OPENAI_API_KEY', 'OPENAI_ENABLED', 'AI_SHADOW_PER_RUN', 'GEMINI_API_KEY', 'MNEMBA_REPORT_RECIPIENTS', 'MNEMBA_EMAIL_SENDER', 'MNEMBA_JOB_CRON', 'MNEMBA_BDL_CUTOFF']) assert.ok(!(k in env), k);
  for (const k of ['BALLDONTLIE_API_KEY', 'FIVE_DOLLAR_FOOTBALL_API_KEY', 'MNEMBA_INTERNAL_TOKEN', 'DATABASE_URL']) assert.ok(k in env, k);
  assert.equal(env.HOSTNAME, '0.0.0.0');
  // App-wide NODE_OPTIONS never leaks in; the web role sets its own measured heap cap.
  assert.equal(env.NODE_OPTIONS, '--max-old-space-size=200 --max-semi-space-size=8'); assert.equal(env.MALLOC_ARENA_MAX, '2');
});

test('only the hourly role holds the email transport key', () => {
  assert.equal(run('update-0').env.RESEND_API_KEY, 're_test');
  for (const role of ['web', 'update-1', 'update-2', 'import']) { const {env} = run(role); assert.ok(!('RESEND_API_KEY' in env) && !('MNEMBA_EMAIL_PROVIDER' in env), role); }
});

test('update roles keep exactly their Azure job environment', () => {
  const u0 = run('update-0').env;
  assert.equal(u0.MNEMBA_JOB_CRON, '0 * * * *'); assert.equal(u0.NODE_OPTIONS, '--max-old-space-size=320 --max-semi-space-size=8'); assert.equal(u0.MALLOC_ARENA_MAX, '2');
  for (const k of ['OPENAI_API_KEY', 'MNEMBA_REPORT_RECIPIENTS', 'BALLDONTLIE_API_KEY']) assert.ok(k in u0, k);
  assert.ok(!('GEMINI_API_KEY' in u0));
  const u1 = run('update-1', '21').env;
  assert.equal(u1.MNEMBA_JOB_CRON, '20 */3 * * *');
  assert.ok('GEMINI_API_KEY' in u1); for (const k of ['OPENAI_API_KEY', 'MNEMBA_REPORT_RECIPIENTS', 'BALLDONTLIE_API_KEY']) assert.ok(!(k in u1), k);
  assert.equal(u1.NODE_OPTIONS, '--max-old-space-size=320 --max-semi-space-size=8');
  const u2 = run('update-2').env;
  assert.equal(u2.MNEMBA_JOB_CRON, '40 3 * * *'); for (const k of ['OPENAI_API_KEY', 'GEMINI_API_KEY', 'BALLDONTLIE_API_KEY', 'MNEMBA_REPORT_RECIPIENTS']) assert.ok(!(k in u2), k);
  assert.equal(u2.NODE_OPTIONS, '--max-old-space-size=320 --max-semi-space-size=8');
  const im = run('import').env;
  assert.equal(im.SCRIPT, 'scripts/azure/bdl-scheduled.mjs'); assert.equal(im.MNEMBA_BDL_CUTOFF, '2026-12-14T12:00:00Z');
  for (const k of ['OPENAI_API_KEY', 'GEMINI_API_KEY', 'MNEMBA_INTERNAL_TOKEN', 'MNEMBA_ENABLE_UPDATES']) assert.ok(!(k in im), k);
});

test('no role holds the exhausted TheStatsAPI key', () => {
  for (const r of ['web', 'update-0', 'update-2', 'import']) assert.ok(!('THESTATSAPI_API_KEY' in run(r).env), r);
  assert.ok(!('THESTATSAPI_API_KEY' in run('update-1', '03').env));
});

test('update-1 is scheduled hourly but runs only on hours divisible by 3 (00, 03 … 21 UTC)', () => {
  for (const [h, due] of [['00', true], ['03', true], ['08', false], ['09', true], ['20', false], ['21', true]]) {
    const r = run('update-1', h);
    assert.equal(r.env.SCRIPT === 'scripts/azure/job.mjs', due, h);
    if (!due) assert.match(r.out, /not-due/);
  }
});

test('heroku.yml builds the same image as Azure and starts the web role', () => {
  const y = readFileSync('heroku.yml', 'utf8');
  assert.match(y, /web: Dockerfile\.azure/); assert.match(y, /web: sh scripts\/azure\/heroku-role\.sh web/);
});

test('PostgreSQL pool: optional provider CA keeps verification on; pool size bounded', async () => {
  const {createPool} = await import('../../lib/azure/postgres.mjs');
  const keep = {...process.env};
  try {
    process.env.MNEMBA_PG_CA_FILE = 'config/rds-global-bundle.pem'; process.env.MNEMBA_PG_POOL_MAX = '4';
    const p = createPool('postgres://u:p@example.rds.amazonaws.com:5432/db');
    assert.equal(p.options.max, 4); assert.equal(p.options.ssl.rejectUnauthorized, true); assert.match(p.options.ssl.ca, /BEGIN CERTIFICATE/);
    await p.end();
    delete process.env.MNEMBA_PG_CA_FILE; delete process.env.MNEMBA_PG_POOL_MAX;
    const a = createPool('postgres://u:p@example.postgres.database.azure.com:5432/db');
    assert.equal(a.options.max, 5); assert.deepEqual(a.options.ssl, {rejectUnauthorized: true}, 'Azure unchanged: default roots, verification on');
    await a.end();
    process.env.MNEMBA_PG_POOL_MAX = '0'; assert.throws(() => createPool('postgres://u:p@h/db'), /MNEMBA_PG_POOL_MAX/);
  } finally { for (const k of ['MNEMBA_PG_CA_FILE', 'MNEMBA_PG_POOL_MAX']) { if (k in keep) process.env[k] = keep[k]; else delete process.env[k]; } }
});
