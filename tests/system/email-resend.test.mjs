// Resend transport (free plan): same guarantees as ACS: one-click unsubscribe, idempotent submission, accepted sends
// followed to a final status and never resubmitted, permanent failures suppressed. No network: a stub fetcher only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from '../football-db.mjs';
import {IntelligenceService} from '../../lib/football/intelligence.mjs';
import {dailyReportStage, emailConfig} from '../../lib/football/report-delivery.mjs';

const ENV = {MNEMBA_INTERNAL_TOKEN: 'y'.repeat(40), MNEMBA_EMAIL_PROVIDER: 'resend', RESEND_API_KEY: 're_testkey_123456', MNEMBA_EMAIL_SENDER: 'reports@notify.example.com', MNEMBA_REPORT_RECIPIENTS: 'a@example.com,b@example.com', MNEMBA_EMAIL_POLL_MS: '1', MNEMBA_PUBLIC_URL: 'https://example.com'};
async function world(now, env = ENV) { const db = database(); let t = now; db.store.now = () => t; await db.store.init(); const service = new IntelligenceService(db.store, env); await service.initialize(); service.env = env; return {...db, service, set: x => { t = x; }}; }
function resend({event = 'delivered', throwOnStatus = false, sendStatus = 200, sendBody = null} = {}) {
  const calls = {send: [], keys: [], bodies: [], status: 0, auth: new Set()};
  const fetcher = async (url, init = {}) => {
    const u = String(url); calls.auth.add(init.headers?.authorization);
    if (u === 'https://api.resend.com/emails' && init.method === 'POST') {
      const b = JSON.parse(init.body); calls.send.push(b.to[0]); calls.keys.push(init.headers['idempotency-key']); calls.bodies.push(b);
      return sendBody ? new Response(sendBody, {status: sendStatus}) : Response.json({id: 'em-' + b.to[0]}, {status: sendStatus});
    }
    if (u.startsWith('https://api.resend.com/emails/')) { calls.status++; if (throwOnStatus) throw Error('network'); return Response.json({id: u.split('/').pop(), last_event: typeof event === 'function' ? event(u) : event}); }
    throw Error('unexpected ' + u);
  };
  return {calls, fetcher};
}

test('config: resend needs recipients, sender and a well-formed key; reports what is missing', () => {
  assert.equal(emailConfig(ENV).ready, true);
  assert.equal(emailConfig(ENV).provider, 'resend');
  assert.deepEqual(emailConfig({...ENV, RESEND_API_KEY: ''}).missing, ['RESEND_API_KEY']);
  assert.equal(emailConfig({...ENV, MNEMBA_EMAIL_PROVIDER: undefined}).provider, 'acs', 'ACS stays the default');
});

test('resend: unsubscribe headers, deterministic idempotency key per recipient, delivered = provider-sent', async () => {
  const w = await world(Date.parse('2026-12-01T13:05:00Z'));
  try {
    const p = resend(); const r = await dailyReportStage(w.service, {fetcher: p.fetcher});
    assert.deepEqual(r.email.map(e => e.state), ['provider-sent', 'provider-sent']);
    const b = p.calls.bodies[0];
    assert.equal(b.from, 'reports@notify.example.com');
    assert.match(b.headers['List-Unsubscribe'], /^<https:\/\/example\.com\/api\/report-unsubscribe\?r=[0-9a-f]{16}&sig=[0-9a-f]{64}>$/);
    assert.equal(b.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
    assert.match(b.text, /Stop these daily reports/);
    assert.equal(new Set(p.calls.keys).size, 2);
    assert.deepEqual([...p.calls.auth], ['Bearer re_testkey_123456']);
    // Later hourly runs the same day: nothing is sent again.
    w.set(Date.parse('2026-12-01T14:05:00Z')); const again = resend(); await dailyReportStage(w.service, {fetcher: again.fetcher});
    assert.equal(again.calls.send.length, 0);
  } finally { w.sqlite.close(); }
});

test('resend: accepted but status unknown is followed up, never resubmitted; still undelivered after 24 h = unconfirmed', async () => {
  const w = await world(Date.parse('2026-12-01T13:05:00Z'));
  try {
    const r1 = await dailyReportStage(w.service, {fetcher: resend({throwOnStatus: true}).fetcher});
    assert.deepEqual(r1.email.map(e => e.state), ['provider-accepted', 'provider-accepted']);
    w.set(Date.parse('2026-12-01T14:05:00Z')); const p2 = resend({event: 'sent'});
    const r2 = await dailyReportStage(w.service, {fetcher: p2.fetcher});
    assert.equal(p2.calls.send.length, 0, 'no duplicate submission');
    assert.deepEqual(r2.email.map(e => e.state), ['provider-accepted', 'provider-accepted']);
    w.set(Date.parse('2026-12-02T14:00:00Z')); const p3 = resend({event: 'sent'}); await dailyReportStage(w.service, {fetcher: p3.fetcher});
    const states = (await w.store.all("SELECT d.state FROM report_deliveries d JOIN daily_reports r ON r.id=d.report_id WHERE r.report_date='2026-11-30'")).map(x => x.state);
    assert.deepEqual(states, ['unconfirmed', 'unconfirmed']);
  } finally { w.sqlite.close(); }
});

test('resend: a bounce is suppressed and skipped on later reports; the other recipient continues', async () => {
  const w = await world(Date.parse('2026-12-01T13:05:00Z'));
  try {
    const p = resend({event: u => u.includes('em-a%40') ? 'bounced' : 'delivered'});
    const r1 = await dailyReportStage(w.service, {fetcher: p.fetcher});
    assert.deepEqual(r1.email.map(e => e.state), ['suppressed', 'provider-sent']);
    w.set(Date.parse('2026-12-02T13:05:00Z')); const r2 = await dailyReportStage(w.service, {fetcher: p.fetcher});
    assert.deepEqual(r2.email.map(e => e.state), ['suppressed', 'provider-sent']);
    assert.equal(p.calls.send.filter(c => c.startsWith('a@')).length, 1, 'never retried');
  } finally { w.sqlite.close(); }
});

test('resend: a key already used within 24 h (409) is recorded as unconfirmed and not resent; quota (429) is a retryable failure', async () => {
  const w = await world(Date.parse('2026-12-01T13:05:00Z'));
  try {
    const p = resend({sendStatus: 409, sendBody: JSON.stringify({name: 'invalid_idempotent_request', message: 'already used'})});
    const r = await dailyReportStage(w.service, {fetcher: p.fetcher});
    assert.deepEqual(r.email.map(e => e.state), ['unconfirmed', 'unconfirmed']);
    w.set(Date.parse('2026-12-01T15:05:00Z')); const again = resend(); await dailyReportStage(w.service, {fetcher: again.fetcher});
    assert.equal(again.calls.send.length, 0);
  } finally { w.sqlite.close(); }
  const w2 = await world(Date.parse('2026-12-01T13:05:00Z'));
  try {
    const q = resend({sendStatus: 429, sendBody: JSON.stringify({name: 'daily_quota_exceeded'})});
    const r = await dailyReportStage(w2.service, {fetcher: q.fetcher});
    assert.deepEqual(r.email.map(e => e.state), ['failed', 'failed']);
    assert.equal(r.outcome, 'partial');
  } finally { w2.sqlite.close(); }
});
