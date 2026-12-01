// Deliverability safeguards: one-click unsubscribe, opt-out honoured, accepted sends followed to a final status,
// and an uncertain send never resubmitted.
import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from '../football-db.mjs';
import {IntelligenceService} from '../../lib/football/intelligence.mjs';
import {dailyReportStage, recipientHash, signUnsubscribe, verifyUnsubscribe, optOut} from '../../lib/football/report-delivery.mjs';
import {renderDigest} from '../../lib/football/daily-digest.mjs';

const ENV = {MNEMBA_INTERNAL_TOKEN: 'y'.repeat(40), IDENTITY_ENDPOINT: 'http://identity.local/token', IDENTITY_HEADER: 'h', MNEMBA_EMAIL_ENDPOINT: 'https://acs-x.unitedstates.communication.azure.com', MNEMBA_EMAIL_SENDER: 'reports@notify.example.com', MNEMBA_REPORT_RECIPIENTS: 'a@example.com,b@example.com', MNEMBA_EMAIL_POLL_MS: '1', MNEMBA_PUBLIC_URL: 'https://example.com'};
async function world(now) { const db = database(); let t = now; db.store.now = () => t; await db.store.init(); const service = new IntelligenceService(db.store, ENV); await service.initialize(); service.env = ENV; return {...db, service, set: x => { t = x; }}; }
function provider({status = 'Succeeded', throwAfterAccept = false} = {}) {
  const calls = {send: [], check: 0, bodies: []};
  const fetcher = async (url, init = {}) => {
    if (String(url).startsWith('http://identity.local')) return Response.json({access_token: 't'});
    if (String(url).includes('/emails:send')) { const b = JSON.parse(init.body); calls.send.push(b.recipients.to[0].address); calls.bodies.push(b); return Response.json({id: 'op-' + calls.send.length}, {status: 202}); }
    if (String(url).includes('/emails/operations/')) { calls.check++; if (throwAfterAccept) throw Error('network'); return Response.json({status}); }
    throw Error('unexpected ' + url);
  };
  return {calls, fetcher};
}

test('every message carries one-click unsubscribe headers and a visible stop link; subject is plain and dated', async () => {
  const w = await world(Date.parse('2026-12-01T13:05:00Z'));
  try {
    const p = provider(); await dailyReportStage(w.service, {fetcher: p.fetcher});
    const b = p.calls.bodies[0];
    assert.match(b.headers['List-Unsubscribe'], /^<https:\/\/example\.com\/api\/report-unsubscribe\?r=[0-9a-f]{16}&sig=[0-9a-f]{64}>$/);
    assert.equal(b.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
    assert.match(b.content.plainText, /Stop these daily reports: https:\/\/example\.com\/api\/report-unsubscribe/);
    assert.match(b.content.html, /Stop these daily reports<\/a>/);
    assert.equal(b.content.subject, 'Mnemba Tips daily report – 30 Nov 2026');
    assert.equal(b.userEngagementTrackingDisabled, true, 'no tracking pixels or rewritten links');
  } finally { w.sqlite.close(); }
});

test('an opted-out recipient is skipped; the signed link only works for its own recipient', async () => {
  const w = await world(Date.parse('2026-12-01T13:05:00Z'));
  try {
    const h = recipientHash('a@example.com'), {sig} = signUnsubscribe(ENV, h);
    assert.equal(verifyUnsubscribe(ENV, h, sig), true); assert.equal(verifyUnsubscribe(ENV, recipientHash('b@example.com'), sig), false);
    await optOut(w.store, h);
    const p = provider(); const r = await dailyReportStage(w.service, {fetcher: p.fetcher});
    assert.deepEqual(p.calls.send, ['b@example.com']); assert.equal(r.email[0].state, 'unsubscribed');
  } finally { w.sqlite.close(); }
});

test('an error after the provider accepted a message never causes a resend; the operation is followed to its final status', async () => {
  const w = await world(Date.parse('2026-12-01T13:05:00Z'));
  try {
    const flaky = provider({throwAfterAccept: true});
    const r1 = await dailyReportStage(w.service, {fetcher: flaky.fetcher});
    assert.deepEqual(r1.email.map(e => e.state), ['provider-accepted', 'provider-accepted'], 'uncertain, not failed');
    w.set(Date.parse('2026-12-01T14:05:00Z')); const later = provider();
    const r2 = await dailyReportStage(w.service, {fetcher: later.fetcher});
    assert.equal(later.calls.send.length, 0, 'no duplicate submission'); assert.equal(later.calls.check, 2);
    assert.deepEqual(r2.email.map(e => e.state), ['provider-sent', 'provider-sent']);
    // Still running after 24 h: recorded as unconfirmed, never resent.
    const w2 = await world(Date.parse('2026-12-01T13:05:00Z'));
    try {
      await dailyReportStage(w2.service, {fetcher: provider({status: 'Running'}).fetcher});
      w2.set(Date.parse('2026-12-02T14:00:00Z')); const p3 = provider({status: 'Running'});
      await dailyReportStage(w2.service, {fetcher: p3.fetcher});
      const states = (await w2.store.all("SELECT d.state FROM report_deliveries d JOIN daily_reports r ON r.id=d.report_id WHERE r.report_date='2026-11-30'")).map(x => x.state);
      assert.deepEqual(states, ['unconfirmed', 'unconfirmed']);
    } finally { w2.sqlite.close(); }
  } finally { w.sqlite.close(); }
});

test('a permanent recipient failure is suppressed: not retried and skipped on later reports; others continue', async () => {
  const w = await world(Date.parse('2026-12-01T13:05:00Z'));
  try {
    const calls = [];
    const fetcher = async (url, init = {}) => {
      if (String(url).startsWith('http://identity.local')) return Response.json({access_token: 't'});
      if (String(url).includes('/emails:send')) { const to = JSON.parse(init.body).recipients.to[0].address; calls.push(to); return Response.json({id: 'op-' + to}, {status: 202}); }
      if (String(url).includes('/emails/operations/op-a%40')) return Response.json({status: 'Failed', error: {code: 'EmailDroppedAllRecipientsSuppressed', message: 'Message dropped because all recipients were suppressed'}});
      if (String(url).includes('/emails/operations/')) return Response.json({status: 'Succeeded'});
      throw Error('unexpected ' + url);
    };
    const r1 = await dailyReportStage(w.service, {fetcher});
    assert.deepEqual(r1.email.map(e => e.state), ['suppressed', 'provider-sent']);
    for (const h of [14, 15, 16]) { w.set(Date.parse(`2026-12-01T${h}:05:00Z`)); await dailyReportStage(w.service, {fetcher}); }
    assert.equal(calls.filter(c => c.startsWith('a@')).length, 1, 'never retried');
    w.set(Date.parse('2026-12-02T13:05:00Z')); const r2 = await dailyReportStage(w.service, {fetcher});
    assert.deepEqual(r2.email.map(e => e.state), ['suppressed', 'provider-sent'], 'skipped on the next report; the other recipient still receives it');
    assert.equal(calls.filter(c => c.startsWith('a@')).length, 1);
  } finally { w.sqlite.close(); }
});

test('render: plain text and HTML carry the same summary', () => {
  const d = {date: '2026-11-30', timezone: 'America/New_York', cutoff: 0, overview: {correct: 1, incorrect: 1, push: 0, void: 0, pending: 0, unresolved: 0, excluded: 0, decisive: 2, hitRate: 0.5, distinctMatches: 3, matchesWithForecast: 2, matchesWithPrimaryPick: 2, abstentions: 0, missingForecasts: 1}, rows: [], leagues: [], markets: [], late: [], basketball: {correct: 0, incorrect: 0, pending: 0}, improvement: {verdict: 'No improvement demonstrated.'}, notes: []};
  const m = renderDigest(d, {link: 'https://example.com/r', unsubscribeUrl: 'https://example.com/u'});
  for (const part of [m.text, m.html]) { assert.match(part, /1 correct, 1 incorrect/); assert.match(part, /https:\/\/example\.com\/r/); }
  assert.doesNotMatch(m.subject + m.text, /guarantee|win big|profit/i);
});
