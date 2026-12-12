// Resend transport (free plan): same guarantees as ACS: one-click unsubscribe, idempotent submission, accepted sends
// never resubmitted, permanent failures suppressed. The job holds a sending-only key: it never reads status back.
// Final status arrives by signed webhook (Svix scheme), verified before anything is written. No network: stubs only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {database} from '../football-db.mjs';
import {IntelligenceService} from '../../lib/football/intelligence.mjs';
import {dailyReportStage, emailConfig, handleResendWebhook, verifyResendSignature, suppressedKey, DELIVERY_TAG, resendFrom} from '../../lib/football/report-delivery.mjs';

const SECRET = 'whsec_' + Buffer.from('test-only-webhook-secret-0123456789').toString('base64');
const ENV = {MNEMBA_INTERNAL_TOKEN: 'y'.repeat(40), MNEMBA_EMAIL_PROVIDER: 'resend', RESEND_API_KEY: 're_testkey_123456', MNEMBA_EMAIL_SENDER: 'reports@notify.example.com', MNEMBA_REPORT_RECIPIENTS: 'a@example.com,b@example.com', MNEMBA_PUBLIC_URL: 'https://example.com'};
const WEB = {RESEND_WEBHOOK_SECRET: SECRET};
async function world(now, env = ENV) { const db = database(); let t = now; db.store.now = () => t; await db.store.init(); const service = new IntelligenceService(db.store, env); await service.initialize(); service.env = env; return {...db, service, set: x => { t = x; }, now: () => t}; }
function resend({sendStatus = 200, sendBody = null} = {}) {
  const calls = {send: [], keys: [], bodies: [], other: 0, auth: new Set()};
  const fetcher = async (url, init = {}) => {
    const u = String(url); calls.auth.add(init.headers?.authorization);
    if (u === 'https://api.resend.com/emails' && init.method === 'POST') {
      const b = JSON.parse(init.body); calls.send.push(b.to[0]); calls.keys.push(init.headers['idempotency-key']); calls.bodies.push(b);
      return sendBody ? new Response(sendBody, {status: sendStatus}) : Response.json({id: 'em-' + b.to[0]}, {status: sendStatus});
    }
    calls.other++; return new Response('{"name":"restricted_api_key"}', {status: 401});
  };
  return {calls, fetcher};
}
const sign = (id, ts, body, secret = SECRET) => 'v1,' + createHmac('sha256', Buffer.from(secret.slice(6), 'base64')).update(`${id}.${ts}.${body}`).digest('base64');
let seq = 0;
function event(type, delivery, extra = {}, now = Date.now()) {
  const id = `msg_${++seq}`, ts = String(Math.floor(now / 1000)), body = JSON.stringify({type, created_at: new Date(now).toISOString(), data: {email_id: 'em-x', to: ['a@example.com'], tags: {[DELIVERY_TAG]: delivery}, ...extra}});
  return {id, timestamp: ts, signature: sign(id, ts, body), body, now};
}
const rows = s => s.all("SELECT d.id,d.state,d.recipient_hash,d.payload FROM report_deliveries d ORDER BY d.created_at,d.id");

test('config: resend needs recipients, sender and a well-formed key; reports what is missing', () => {
  assert.equal(emailConfig(ENV).ready, true);
  assert.equal(emailConfig(ENV).provider, 'resend');
  assert.deepEqual(emailConfig({...ENV, RESEND_API_KEY: ''}).missing, ['RESEND_API_KEY']);
  assert.equal(emailConfig({...ENV, MNEMBA_EMAIL_PROVIDER: undefined}).provider, 'acs', 'ACS stays the default');
});

test('send: unsubscribe headers, delivery tag, deterministic idempotency key; only POST /emails is ever called', async () => {
  const w = await world(Date.parse('2026-12-01T13:05:00Z'));
  try {
    const p = resend(); const r = await dailyReportStage(w.service, {fetcher: p.fetcher});
    assert.deepEqual(r.email.map(e => e.state), ['provider-accepted', 'provider-accepted']);
    const b = p.calls.bodies[0];
    assert.equal(b.from, 'Mnemba Tips <reports@notify.example.com>');
    assert.match(b.headers['List-Unsubscribe'], /^<https:\/\/example\.com\/api\/report-unsubscribe\?r=[0-9a-f]{16}&sig=[0-9a-f]{64}>$/);
    assert.equal(b.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
    assert.match(b.text, /Stop these daily reports/);
    const ids = (await rows(w.store)).map(x => x.id).sort();
    assert.deepEqual(p.calls.bodies.map(x => x.tags[0]).map(t => [t.name, ids.includes(t.value)]), [[DELIVERY_TAG, true], [DELIVERY_TAG, true]]);
    assert.equal(new Set(p.calls.keys).size, 2);
    assert.deepEqual([...p.calls.auth], ['Bearer re_testkey_123456']);
    assert.equal(p.calls.other, 0, 'no status reads: a sending-only key cannot make them');
    // Later hourly runs: nothing sent again; still accepted until a webhook or 24 h.
    w.set(Date.parse('2026-12-01T14:05:00Z')); const again = resend(); const r2 = await dailyReportStage(w.service, {fetcher: again.fetcher});
    assert.equal(again.calls.send.length, 0); assert.equal(again.calls.other, 0);
    assert.deepEqual(r2.email.map(e => e.state), ['provider-accepted', 'provider-accepted']);
    w.set(Date.parse('2026-12-02T14:00:00Z')); await dailyReportStage(w.service, {fetcher: resend().fetcher});
    const states = (await w.store.all("SELECT d.state FROM report_deliveries d JOIN daily_reports r ON r.id=d.report_id WHERE r.report_date='2026-11-30'")).map(x => x.state);
    assert.deepEqual(states, ['unconfirmed', 'unconfirmed'], 'no final event within 24 h');
  } finally { w.sqlite.close(); }
});

test('webhook: signature, timestamp and secret are enforced before anything is read or written', async () => {
  const w = await world(Date.now());
  try {
    const e = event('email.delivered', 'f'.repeat(64));
    assert.equal((await handleResendWebhook(w.store, {}, e)).status, 503, 'not configured');
    assert.equal((await handleResendWebhook(w.store, WEB, {...e, signature: sign(e.id, e.timestamp, e.body + ' ')})).status, 401, 'body tampered');
    assert.equal((await handleResendWebhook(w.store, WEB, {...e, id: 'msg_other'})).status, 401, 'id is signed');
    assert.equal((await handleResendWebhook(w.store, WEB, {...e, now: e.now + 6 * 60000})).status, 401, 'replay outside 5 min');
    assert.equal((await handleResendWebhook(w.store, WEB, {...e, signature: sign(e.id, e.timestamp, e.body, 'whsec_' + Buffer.from('another-secret-xxxxxxxxxxxx').toString('base64'))})).status, 401);
    assert.equal(verifyResendSignature(SECRET, {...e, signature: `v1,AAAA ${e.signature}`, now: e.now}), true, 'any listed v1 signature');
    assert.equal(verifyResendSignature(SECRET, {...e, signature: e.signature.replace('v1,', 'v2,'), now: e.now}), false);
    assert.equal((await w.store.all("SELECT id FROM football_cache WHERE id LIKE 'email-event:%'")).length, 0, 'nothing written');
    assert.equal((await handleResendWebhook(w.store, WEB, event('email.delivered', null))).result, 'ignored', 'valid but not one of our deliveries (no delivery tag)');
  } finally { w.sqlite.close(); }
});

test('webhook: delivered -> provider-sent; duplicates and late lower events never downgrade; early events are retried', async () => {
  const w = await world(Date.parse('2026-12-01T13:05:00Z'));
  try {
    await dailyReportStage(w.service, {fetcher: resend().fetcher});
    const [a, b] = await rows(w.store), now = w.now();
    const early = event('email.sent', 'e'.repeat(64), {}, now);
    assert.deepEqual(await handleResendWebhook(w.store, WEB, early), {status: 409, result: 'unknown-delivery'}, 'tagged but no row yet: Resend retries');
    const d = event('email.delivered', a.id, {}, now);
    assert.deepEqual(await handleResendWebhook(w.store, WEB, d), {status: 200, result: 'provider-sent'});
    assert.deepEqual(await handleResendWebhook(w.store, WEB, d), {status: 200, result: 'duplicate'}, 'same svix-id');
    assert.equal((await handleResendWebhook(w.store, WEB, event('email.delivery_delayed', a.id, {}, now))).result, 'recorded');
    const after = (await rows(w.store)).find(x => x.id === a.id);
    assert.equal(after.state, 'provider-sent');
    assert.deepEqual(JSON.parse(after.payload).events.map(x => x.type), ['email.delivered', 'email.delivery_delayed']);
    assert.doesNotMatch(after.payload, /a@example\.com/, 'no recipient address stored');
    assert.equal((await rows(w.store)).find(x => x.id === b.id).state, 'provider-accepted');
  } finally { w.sqlite.close(); }
});

test('webhook: permanent bounce and complaint suppress the recipient for later reports; a temporary bounce does not', async () => {
  const w = await world(Date.parse('2026-12-01T13:05:00Z'));
  try {
    await dailyReportStage(w.service, {fetcher: resend().fetcher});
    const [a, b] = await rows(w.store), now = w.now();
    assert.equal((await handleResendWebhook(w.store, WEB, event('email.bounced', a.id, {bounce: {type: 'Permanent', subType: 'Suppressed', message: 'x'}}, now))).result, 'suppressed');
    assert.ok(await w.store.cache(suppressedKey(a.recipient_hash)));
    assert.equal((await handleResendWebhook(w.store, WEB, event('email.delivered', a.id, {}, now))).result, 'recorded', 'never upgraded out of suppressed');
    assert.equal((await handleResendWebhook(w.store, WEB, event('email.bounced', b.id, {bounce: {type: 'Temporary', subType: 'MailboxFull'}}, now))).result, 'failed');
    assert.equal(await w.store.cache(suppressedKey(b.recipient_hash)), null);
    w.set(Date.parse('2026-12-02T13:05:00Z')); const p = resend(); const r2 = await dailyReportStage(w.service, {fetcher: p.fetcher});
    assert.deepEqual(r2.email.map(e => e.state).sort(), ['provider-accepted', 'suppressed']);
    assert.deepEqual(p.calls.send, ['b@example.com'], 'suppressed recipient skipped');
    const c = (await rows(w.store)).find(x => x.state === 'provider-accepted');
    assert.equal((await handleResendWebhook(w.store, WEB, event('email.complained', c.id, {}, w.now()))).result, 'suppressed');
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

test('from header: default display name, configurable, sanitised, or bare address when empty', () => {
  assert.equal(resendFrom({}, 'reports@notify.example.com'), 'Mnemba Tips <reports@notify.example.com>');
  assert.equal(resendFrom({MNEMBA_EMAIL_SENDER_NAME: 'Mnemba "Tips" <x>\r\nBcc: a@b.c'}, 'r@n.example'), 'Mnemba Tips xBcc: a@b.c <r@n.example>');
  assert.equal(resendFrom({MNEMBA_EMAIL_SENDER_NAME: ''}, 'r@n.example'), 'r@n.example');
});
