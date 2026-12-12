// Cost watch: projection from measured run time, alert once per month and level, before the approved budget is exceeded.
import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from '../football-db.mjs';
import {projectCost, costWatchStage, HEROKU_PLAN} from '../../lib/football/cost-watch.mjs';

const DEC = Date.UTC(2026, 11, 1), JAN = Date.UTC(2027, 0, 1), H = 3600000;
test('projection: fixed plans plus measured one-off time extrapolated to the month', () => {
  // Half the month, 200 h of job time so far, no collector: 400 h projected at the Basic rate.
  const p = projectCost({now: DEC + (JAN - DEC) / 2, monthStart: DEC, monthEnd: JAN, jobMs: 200 * H, collectorMs: 0, collectorStarts: 0, budgetCents: 1935, plan: {...HEROKU_PLAN, bootSeconds: 0}});
  assert.equal(p.fixedCents, 1600);
  assert.equal(p.projectedCents, Math.round(1600 + 400 * 700 / 720));
  assert.equal(p.level, 'over');
  const low = projectCost({now: DEC + 10 * 24 * H, monthStart: DEC, monthEnd: JAN, jobMs: 3 * H, collectorMs: 0, collectorStarts: 0, budgetCents: 1935});
  assert.equal(low.level, 'ok');
  const near = projectCost({now: DEC + (JAN - DEC) / 2, monthStart: DEC, monthEnd: JAN, jobMs: 130 * H, collectorMs: 0, collectorStarts: 0, budgetCents: 1935, plan: {...HEROKU_PLAN, bootSeconds: 0}});
  assert.equal(near.level, 'near', `${near.projectedCents}`);
});

test('stage: one alert per month and level, to the cost recipient only; once a day; nothing sent when under budget', async () => {
  const {store, sqlite} = database(); let now = DEC + 15 * 24 * H; store.now = () => now;
  try {
    await store.init();
    // 15 days of scheduled runs totalling 200 h: projected well over the budget.
    for (let i = 0; i < 200; i++) await store.run('INSERT INTO cron_runs(id,cron,scheduled_at,started_at,finished_at,state,payload) VALUES(?,?,?,?,?,?,?)', `r${i}`, '0 * * * *', DEC + i * H, DEC + i * H, DEC + i * H + H, 'success', '[]');
    const sent = [];
    const fetcher = async (url, init) => { const b = JSON.parse(init.body); sent.push({to: b.to[0], subject: b.subject}); return Response.json({id: 'em-' + sent.length}); };
    const env = {MNEMBA_EMAIL_PROVIDER: 'resend', RESEND_API_KEY: 're_testkey_123456', MNEMBA_EMAIL_SENDER: 'r@notify.example.com', MNEMBA_REPORT_RECIPIENTS: 'reader@example.com', MNEMBA_COST_ALERT_RECIPIENT: 'owner@example.com', MNEMBA_INTERNAL_TOKEN: 'y'.repeat(40)};
    const service = {store, env};
    const r1 = await costWatchStage(service, {fetcher});
    assert.equal(r1.state, 'over'); assert.equal(r1.alert, 'provider-accepted');
    assert.deepEqual(sent.map(x => x.to), ['owner@example.com']); assert.match(sent[0].subject, /over the approved \$19\.35/);
    assert.equal((await costWatchStage(service, {fetcher})).state, 'not-due', 'once a day');
    now += 24 * H; assert.equal((await costWatchStage(service, {fetcher})).alert, 'already-sent');
    assert.equal(sent.length, 1);
    assert.equal((await store.cache('cost-watch:status')).data.state, 'over');
  } finally { sqlite.close(); }
  const w = database(); let t = DEC + 10 * 24 * H; w.store.now = () => t;
  try {
    await w.store.init(); const sent = [];
    const r = await costWatchStage({store: w.store, env: {}}, {fetcher: async () => { sent.push(1); return Response.json({}); }});
    assert.equal(r.state, 'ok'); assert.equal(sent.length, 0);
  } finally { w.sqlite.close(); }
});
