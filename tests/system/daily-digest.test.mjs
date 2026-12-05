// Daily results digest and email delivery: prospective primary-pick policy, explicit denominators, DST-aware
// schedule, durable delivery states, duplicate protection, bounded retries and private signed links.
import test from 'node:test';
import assert from 'node:assert/strict';
import {database, apiFixture} from '../football-db.mjs';
import {IntelligenceService} from '../../lib/football/intelligence.mjs';
import {normalizeFixture} from '../../lib/football/providers.mjs';
import {digestSchedule, buildDigest, renderDigest, digestCsv} from '../../lib/football/daily-digest.mjs';
import {dailyReportStage, signReportLink, verifyReportLink} from '../../lib/football/report-delivery.mjs';

test('schedule: an explicit local hour is honoured for the previous New York day, across daylight-saving changes', () => {
  // The report itself is due from 00:00 (tests/system/midnight-report.test.mjs); the watchdog checks at 02:00.
  const s1 = digestSchedule(Date.parse('2026-03-08T12:30:00Z'), 'America/New_York', 8);
  assert.deepEqual([s1.due, s1.reportDate], [true, '2026-03-07'], 'EDT starts: 08:30 local');
  assert.equal(digestSchedule(Date.parse('2026-11-01T12:30:00Z'), 'America/New_York', 8).due, false, 'EST: 07:30 local, not yet');
  assert.equal(digestSchedule(Date.parse('2026-11-01T13:00:00Z'), 'America/New_York', 8).due, true);
  assert.equal(digestSchedule(Date.parse('2026-12-01T04:30:00Z')).reportDate, '2026-11-29', '23:30 local on Nov 30: previous day is Nov 29');
});

const opt = (market, selection, line, win) => ({market, selection, ...(line ? {side: 'both', line} : {}), probabilities: {win}});
async function world(now) {
  const db = database(); let t = now; db.store.now = () => t; await db.store.init();
  const service = new IntelligenceService(db.store, {}); await service.initialize();
  return {...db, service, set: x => { t = x; }};
}
async function publish(store, at, picks) {
  const sel = picks.map(p => ({fixtureId: p.f.id, canonicalId: p.f.id, kickoff: p.f.startsAt, tracked: true, home: p.f.home.name, away: p.f.away.name, recommendation: {primary: p.o, ruleVersion: 'matchday-preference-2'}, modelVersion: 'poisson-temporal-1'}));
  const id = 'list-' + at;
  await store.run('INSERT INTO recommendation_lists(id,scope_key,published_at,rule_version,payload) VALUES(?,?,?,?,?)', id, 's', at, 'matchday-preference-2', JSON.stringify({selection: sel}));
  return id;
}
const grade = (store, listId, fixtureId, at, settlement, h, a) => store.run('INSERT INTO recommendation_grades(id,list_id,fixture_id,recorded_at,payload) VALUES(?,?,?,?,?)', `${listId}:${fixtureId}:${at}`, listId, fixtureId, at, JSON.stringify({settlement, reason: 'test', homeScore: h, awayScore: a}));

test('digest: one prospective primary pick per match, explicit denominators, pushes/voids/pending kept out of the hit rate', async () => {
  const w = await world(Date.parse('2026-11-30T13:00:00Z'));
  try {
    const ko = h => `2026-11-29T${String(h).padStart(2, '0')}:00:00Z`;
    const fx = [15, 16, 17, 18, 19, 20].map((h, i) => normalizeFixture('api-football', apiFixture(8100 + i, 'FT', ko(h), 10 + i, 30 + i)));
    await w.service.saveFixtures(fx);
    const first = await publish(w.store, Date.parse('2026-11-29T08:00:00Z'), fx.slice(0, 5).map(f => ({f, o: opt('total', 'over', 1.5, 0.75)})));
    // A later list re-publishes match 0 with another market and adds match 5 after its kickoff: neither changes the record.
    const second = await publish(w.store, Date.parse('2026-11-29T20:30:00Z'), [{f: fx[0], o: opt('btts', 'yes', 0, 0.62)}, {f: fx[5], o: opt('btts', 'yes', 0, 0.7)}]);
    await grade(w.store, first, fx[0].id, Date.parse('2026-11-29T17:00:00Z'), 'win', 2, 1);
    await grade(w.store, first, fx[1].id, Date.parse('2026-11-29T18:00:00Z'), 'loss', 0, 1);
    await grade(w.store, first, fx[2].id, Date.parse('2026-11-29T19:00:00Z'), 'void', null, null);
    await grade(w.store, first, fx[3].id, Date.parse('2026-11-29T20:00:00Z'), 'push', 1, 0);
    await grade(w.store, second, fx[0].id, Date.parse('2026-11-29T17:00:00Z'), 'loss', 2, 1);
    const d = await buildDigest(w.service, '2026-11-29');
    const o = d.overview;
    assert.equal(o.matchesWithPrimaryPick, 5, 'the pick published after kickoff is not a pre-match pick');
    assert.deepEqual([o.correct, o.incorrect, o.void, o.push, o.pending], [1, 1, 1, 1, 1]);
    assert.equal(o.decisive, 2); assert.equal(o.hitRate, 0.5, 'correct / (correct + incorrect)');
    assert.equal(d.rows.find(r => r.matchId === fx[0].id).selection, 'Over 1.5 goals', 'the first pre-kickoff publication counts, not a later one');
    const mail = renderDigest(d, {link: 'https://example.test/r'});
    // Qualifying (primary) picks have their own heading below what the site showed; their tallies are unchanged.
    assert.match(mail.text, /QUALIFYING PICKS \(validated selection policy\): 5 · correct 1, incorrect 1, pending 1/); assert.match(mail.html, /Qualifying picks · 5/);
    assert.equal(d.overview.hitRate, 0.5); assert.equal(d.overview.decisive, 2);
    assert.equal(digestCsv(d).trim().split('\n').length, 6);
    assert.match(d.improvement.verdict, /no improvement demonstrated/i);
  } finally { w.sqlite.close(); }
});

const ENV = {MNEMBA_INTERNAL_TOKEN: 'x'.repeat(40), IDENTITY_ENDPOINT: 'http://identity.local/token', IDENTITY_HEADER: 'h', MNEMBA_EMAIL_ENDPOINT: 'https://acs-x.unitedstates.communication.azure.com', MNEMBA_EMAIL_SENDER: 'DoNotReply@x.azurecomm.net', MNEMBA_REPORT_RECIPIENTS: 'a@example.com, b@example.com', MNEMBA_EMAIL_POLL_MS: '1'};
function acs({fail = false} = {}) {
  const calls = {send: [], token: 0};
  const fetcher = async (url, init = {}) => {
    if (String(url).startsWith('http://identity.local')) { calls.token++; return Response.json({access_token: 't'}); }
    if (String(url).includes('/emails:send')) { calls.send.push({op: init.headers['Operation-Id'], to: JSON.parse(init.body).recipients.to[0].address}); return fail ? new Response('boom', {status: 500}) : Response.json({id: 'op-' + calls.send.length, status: 'Running'}, {status: 202}); }
    if (String(url).includes('/emails/operations/')) return Response.json({status: 'Succeeded'});
    throw Error('unexpected ' + url);
  };
  return {calls, fetcher};
}

test('delivery: generated without email config; sent once per recipient; never duplicated; failures retried at most 3 times', async () => {
  const w = await world(Date.parse('2026-11-30T13:05:00Z'));
  try {
    w.service.env = {MNEMBA_INTERNAL_TOKEN: ENV.MNEMBA_INTERNAL_TOKEN};
    const a = await dailyReportStage(w.service, {fetcher: async () => { throw Error('no network'); }});
    assert.equal(a.state, 'generated'); assert.equal(a.email.state, 'not-configured'); assert.ok(a.email.missing.includes('MNEMBA_REPORT_RECIPIENTS'));
    w.service.env = ENV; const ok = acs();
    const b = await dailyReportStage(w.service, {fetcher: ok.fetcher});
    assert.equal(b.state, 'existing', 'the same stored report is sent, not regenerated');
    assert.deepEqual(b.email.map(e => e.state), ['provider-sent', 'provider-sent']); assert.equal(ok.calls.send.length, 2);
    assert.deepEqual(ok.calls.send.map(c => c.to), ['a@example.com', 'b@example.com'], 'one message per recipient');
    assert.doesNotMatch(JSON.stringify(await w.store.all('SELECT payload FROM report_deliveries')), /a@example\.com/, 'addresses are masked in stored records');
    w.set(Date.parse('2026-11-30T14:05:00Z')); await dailyReportStage(w.service, {fetcher: ok.fetcher}); assert.equal(ok.calls.send.length, 2, 'no duplicate');
    w.set(Date.parse('2026-12-01T13:05:00Z')); const bad = acs({fail: true});
    const c = await dailyReportStage(w.service, {fetcher: bad.fetcher}); assert.equal(c.outcome, 'partial'); assert.deepEqual(c.email.map(e => e.state), ['failed', 'failed']);
    w.set(Date.parse('2026-12-01T13:20:00Z')); await dailyReportStage(w.service, {fetcher: bad.fetcher}); assert.equal(bad.calls.send.length, 2, 'no retry within the hour');
    for (const h of [14, 15, 16, 17]) { w.set(Date.parse(`2026-12-01T${h}:05:00Z`)); await dailyReportStage(w.service, {fetcher: bad.fetcher}); }
    assert.equal(bad.calls.send.length, 6, '3 attempts per recipient, then stop');
    assert.equal(new Set(bad.calls.send.map(c => c.op)).size, 2, 'stable idempotency key per recipient');
    assert.deepEqual((await w.store.all('SELECT DISTINCT report_date FROM daily_reports ORDER BY 1')).map(r => r.report_date), ['2026-11-29', '2026-11-30'], 'only the previous day each time; no backlog emails');
  } finally { w.sqlite.close(); }
});

test('a labelled test report never stands in for the scheduled report; signed links expire and resist tampering', async () => {
  const w = await world(Date.parse('2026-11-30T10:00:00Z'));
  try {
    w.service.env = ENV; const t = acs();
    const r = await dailyReportStage(w.service, {test: true, fetcher: t.fetcher});
    assert.equal(r.test, true); assert.equal(t.calls.send.length, 2);
    assert.equal((await w.store.one('SELECT timezone FROM daily_reports')).timezone, 'America/New_York#test');
    w.set(Date.parse('2026-11-30T13:05:00Z')); const real = await dailyReportStage(w.service, {fetcher: t.fetcher});
    assert.equal(real.state, 'generated', 'the natural run generates its own report'); assert.equal(t.calls.send.length, 4);
    const link = signReportLink(ENV, real.reportId, Date.parse('2026-11-30T13:05:00Z')), u = new URL(link.url);
    assert.equal(verifyReportLink(ENV, real.reportId, u.searchParams.get('exp'), u.searchParams.get('sig'), Date.parse('2026-12-01T00:00:00Z')), true);
    assert.equal(verifyReportLink(ENV, real.reportId, u.searchParams.get('exp'), u.searchParams.get('sig'), Date.parse('2027-02-01T00:00:00Z')), false, 'expired');
    assert.equal(verifyReportLink(ENV, 'other', u.searchParams.get('exp'), u.searchParams.get('sig'), Date.parse('2026-12-01T00:00:00Z')), false, 'tampered');
    assert.doesNotMatch(link.url, /x{40}/, 'the internal token is never placed in a link');
  } finally { w.sqlite.close(); }
});
