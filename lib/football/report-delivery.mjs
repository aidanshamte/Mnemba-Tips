// Daily digest persistence and email delivery (Azure Communication Services Email, Entra ID via the job's managed
// identity: no email key exists anywhere). Runs as the FIRST stage of the existing hourly job, so the run that starts at
// 00:00 America/New_York (05:00 UTC in winter, 04:00 UTC in summer: the hourly UTC schedule always contains local
// midnight) sends the previous day's report before any long-running stage; later hourly runs are the catch-up.
//
// States per recipient: generated -> queued -> provider-accepted -> provider-sent | failed. 'provider-sent' means ACS
// reported the send operation Succeeded; it is NOT proof of inbox delivery. Duplicate protection: one delivery row per
// (report, recipient) plus an ACS idempotency key; at most 3 attempts, an hour apart. Only the previous day is ever
// sent: no historical backfill emails. Corrections are new report versions, never edits of a sent one.
import {createHmac, createHash, timingSafeEqual} from 'node:crypto';
import {buildDigest, renderDigest, digestSchedule, DIGEST_ZONE, DIGEST_HOUR, DIGEST_POLICY} from './daily-digest.mjs';
import {digest} from './digest.mjs';
import {cachedVisualCatalog, resolveVisual} from './visuals.mjs';

/** Verified logo URLs for the report's matches (presentation only; unverified or unlicensed logos resolve to null). */
export async function digestLogos(store, rows) {
  const out = {}; let catalog; try { catalog = await cachedVisualCatalog(store); } catch { return out; }
  for (const r of rows ?? []) { const f = await store.one('SELECT payload FROM fixtures WHERE id=?', r.matchId).catch(() => null); if (!f) continue; const x = JSON.parse(f.payload);
    out[r.matchId] = {home: resolveVisual(x.home ?? {}, 'team', catalog).logoUrl, away: resolveVisual(x.away ?? {}, 'team', catalog).logoUrl, competition: resolveVisual(x.competition ?? {}, 'competition', catalog).logoUrl}; }
  return out;
}

export const deliveryMigration = [
  `CREATE TABLE IF NOT EXISTS daily_reports (id TEXT PRIMARY KEY, report_date TEXT NOT NULL, timezone TEXT NOT NULL, version INTEGER NOT NULL, generated_at INTEGER NOT NULL, policy TEXT NOT NULL, payload TEXT NOT NULL, UNIQUE(report_date, timezone, version))`,
  `CREATE TRIGGER IF NOT EXISTS immutable_daily_reports BEFORE UPDATE ON daily_reports BEGIN SELECT RAISE(ABORT,'Reports are immutable; add a new version'); END`,
  `CREATE TABLE IF NOT EXISTS report_deliveries (id TEXT PRIMARY KEY, report_id TEXT NOT NULL REFERENCES daily_reports(id), recipient_hash TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL, message_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, payload TEXT NOT NULL, UNIQUE(report_id, recipient_hash))`,
];
const MAX_ATTEMPTS = 3, RETRY_MS = 50 * 60000, LINK_DAYS = 45;
export const recipientHash = email => createHash('sha256').update(String(email).trim().toLowerCase()).digest('hex').slice(0, 16);
const mask = email => String(email).replace(/^(.).*(@.*)$/, '$1***$2');

// Transport: 'acs' (Azure Communication Services, managed identity; the default) or 'resend' (Resend HTTP API, free
// plan: 100 emails/day, 3,000/month; API key in RESEND_API_KEY, set by the operator in the host configuration only).
export const RESEND_API = 'https://api.resend.com';
export function emailConfig(env = {}) {
  const recipients = String(env.MNEMBA_REPORT_RECIPIENTS ?? '').split(/[,;\s]+/).map(x => x.trim()).filter(x => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x));
  const provider = env.MNEMBA_EMAIL_PROVIDER === 'resend' ? 'resend' : 'acs', senderOk = /^[^@\s]+@[^@\s]+$/.test(env.MNEMBA_EMAIL_SENDER ?? '');
  const transportOk = provider === 'resend' ? /^re_[A-Za-z0-9_-]{8,}$/.test(env.RESEND_API_KEY ?? '') : /^https:\/\/[a-z0-9-]+\.[a-z0-9.]+\.communication\.azure\.com\/?$/.test(env.MNEMBA_EMAIL_ENDPOINT ?? '');
  const ready = recipients.length > 0 && transportOk && senderOk;
  return {ready, provider, recipients, endpoint: provider === 'resend' ? RESEND_API : String(env.MNEMBA_EMAIL_ENDPOINT ?? '').replace(/\/$/, ''), sender: env.MNEMBA_EMAIL_SENDER, clientId: env.MNEMBA_EMAIL_CLIENT_ID, baseUrl: env.MNEMBA_PUBLIC_URL ?? 'https://aidanshamte.me',
    missing: [!recipients.length && 'MNEMBA_REPORT_RECIPIENTS', !transportOk && (provider === 'resend' ? 'RESEND_API_KEY' : 'MNEMBA_EMAIL_ENDPOINT'), !senderOk && 'MNEMBA_EMAIL_SENDER'].filter(Boolean)};
}

// Resend status arrives only through signed webhooks (handleResendWebhook, below). The job holds a sending-only API key
// (least privilege: it can send and nothing else, so it cannot read email status back); the web process holds only the
// webhook signing secret (it can verify events and nothing else). Each message carries its delivery-row id as a tag, so
// an event that arrives before the send is recorded still finds its row.
const resendHeaders = env => ({authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json', 'user-agent': 'mnemba-report/1'});
export const DELIVERY_TAG = 'mnemba_delivery';
// Display name for the Resend From header (default "Mnemba Tips"); quotes, angle brackets and line breaks are removed so
// the header cannot be malformed or injected. An empty name sends from the bare address.
export function resendFrom(env, sender) {
  const name = String(env.MNEMBA_EMAIL_SENDER_NAME ?? 'Mnemba Tips').replace(/["<>\r\n\\]/g, '').trim().slice(0, 64);
  return name ? `${name} <${sender}>` : sender;
}
async function resendSend(env, fetcher, {to, subject, text, html, operationId, headers, deliveryId}) {
  const cfg = emailConfig(env);
  // Idempotency-Key: Resend returns the original response, without sending again, for a repeat within 24 h.
  const r = await fetcher(`${RESEND_API}/emails`, {method: 'POST', signal: AbortSignal.timeout(20000), headers: {...resendHeaders(env), 'idempotency-key': operationId},
    body: JSON.stringify({from: resendFrom(env, cfg.sender), to: [to], subject, text, html, ...(headers ? {headers} : {}), ...(deliveryId ? {tags: [{name: DELIVERY_TAG, value: deliveryId}]} : {})})});
  const body = await r.text().catch(() => '');
  // 409 invalid_idempotent_request: this key was already used within 24 h (an earlier attempt was accepted). Never resend.
  if (r.status === 409 && /invalid_idempotent_request/.test(body)) return {state: 'unconfirmed', providerStatus: 'already submitted under this key; message id unknown'};
  if (!r.ok) { const error = `Resend HTTP ${r.status} ${body.slice(0, 160)}`; return {state: r.status < 500 && r.status !== 429 && PERMANENT.test(body) ? 'suppressed' : 'failed', error}; }
  let id = null; try { id = JSON.parse(body).id ?? null; } catch { /* accepted, id unreadable */ }
  // Accepted: the final status (delivered, bounced, complained, suppressed, failed) arrives by webhook.
  return id ? {state: 'provider-accepted', messageId: id, providerStatus: 'accepted'} : {state: 'unconfirmed', providerStatus: 'accepted without a readable id'};
}

// Webhook event -> delivery state, and a rank so a late or out-of-order event never downgrades a final state.
const RANK = {queued: 0, sending: 0, 'provider-accepted': 1, unconfirmed: 1, 'provider-sent': 2, failed: 3, suppressed: 4};
export function resendEventState(type, data = {}) {
  switch (type) {
    case 'email.sent': case 'email.scheduled': case 'email.delivery_delayed': return 'provider-accepted';
    case 'email.delivered': case 'email.opened': case 'email.clicked': return 'provider-sent';
    case 'email.complained': case 'email.suppressed': return 'suppressed';
    case 'email.bounced': return /^temporary$/i.test(String(data.bounce?.type ?? '')) ? 'failed' : 'suppressed';
    case 'email.failed': return 'failed';
    default: return null;
  }
}
/** Svix-scheme verification (Resend webhooks): HMAC-SHA256 over "id.timestamp.body", key = base64 after "whsec_". */
export function verifyResendSignature(secret, {id, timestamp, signature, body, now = Date.now(), toleranceS = 300}) {
  if (typeof secret !== 'string' || !/^whsec_[A-Za-z0-9+/=]{16,}$/.test(secret) || !id || !/^\d{1,12}$/.test(timestamp ?? '') || typeof signature !== 'string') return false;
  if (Math.abs(now / 1000 - Number(timestamp)) > toleranceS) return false;
  const want = createHmac('sha256', Buffer.from(secret.slice(6), 'base64')).update(`${id}.${timestamp}.${body}`).digest();
  return signature.split(' ').some(part => { const [v, sig] = part.split(','); if (v !== 'v1' || !sig) return false; const got = Buffer.from(sig, 'base64'); return got.length === want.length && timingSafeEqual(got, want); });
}
/**
 * Resend delivery events (POST /api/email-events). Verified before anything is read or written; idempotent per svix-id
 * (Resend retries keep the id); only events tagged with one of our delivery rows change anything. Stores event types
 * and bounce classification only: never recipient addresses or message content.
 */
export async function handleResendWebhook(store, env, {id, timestamp, signature, body, now = Date.now()}) {
  if (!env.RESEND_WEBHOOK_SECRET) return {status: 503, result: 'not-configured'};
  if (typeof body !== 'string' || body.length > 262144) return {status: 413, result: 'too-large'};
  if (!verifyResendSignature(env.RESEND_WEBHOOK_SECRET, {id, timestamp, signature, body, now})) return {status: 401, result: 'invalid-signature'};
  let event; try { event = JSON.parse(body); } catch { return {status: 400, result: 'invalid-json'}; }
  const seenKey = `email-event:${String(id).slice(0, 100)}`;
  if (await store.cache(seenKey)) return {status: 200, result: 'duplicate'};
  const type = String(event?.type ?? ''), data = event?.data ?? {}, state = resendEventState(type, data);
  const tag = data.tags && typeof data.tags === 'object' ? (Array.isArray(data.tags) ? data.tags.find(t => t?.name === DELIVERY_TAG)?.value : data.tags[DELIVERY_TAG]) : null;
  if (!state || typeof tag !== 'string' || !/^[0-9a-f]{64}$/.test(tag)) { await store.putCache(seenKey, {at: now, ignored: true}, 30 * 86400000); return {status: 200, result: 'ignored'}; }
  const row = await store.one('SELECT * FROM report_deliveries WHERE id=?', tag);
  // Our tag but no row yet: ask Resend to retry (seconds to minutes later) rather than lose the event.
  if (!row) return {status: 409, result: 'unknown-delivery'};
  const payload = JSON.parse(row.payload || '{}'), at = Date.parse(event.created_at) || now;
  payload.events = [...(payload.events ?? []), {type, at, ...(data.bounce ? {bounce: {type: data.bounce.type ?? null, subType: data.bounce.subType ?? null}} : {})}].slice(-20);
  const upgrade = (RANK[state] ?? 0) > (RANK[row.state] ?? 0);
  if (upgrade) { payload.providerStatus = type.replace(/^email\./, ''); if (state === 'failed' || state === 'suppressed') payload.error = `Resend ${payload.providerStatus}${data.bounce?.subType ? ' ' + data.bounce.subType : ''}`.slice(0, 160); }
  await store.run('UPDATE report_deliveries SET state=?,message_id=COALESCE(message_id,?),updated_at=?,payload=? WHERE id=?', upgrade ? state : row.state, typeof data.email_id === 'string' ? data.email_id.slice(0, 100) : null, now, JSON.stringify(payload), row.id);
  if (upgrade && state === 'suppressed') await store.putCache(suppressedKey(row.recipient_hash), {at: now, reason: payload.error}, 3650 * 86400000);
  await store.putCache(seenKey, {at: now, delivery: row.id}, 30 * 86400000);
  return {status: 200, result: upgrade ? state : 'recorded'};
}

/** Expiring signed link to a stored report (HMAC with the server-side internal token; the token is never sent). */
export function signReportLink(env, reportId, now) {
  const exp = now + LINK_DAYS * 86400000, sig = createHmac('sha256', env.MNEMBA_INTERNAL_TOKEN ?? '').update(`${reportId}|${exp}`).digest('hex');
  return {exp, sig, url: `${emailConfig(env).baseUrl}/football/reports/digest?id=${encodeURIComponent(reportId)}&exp=${exp}&sig=${sig}`};
}
export function verifyReportLink(env, id, exp, sig, now = Date.now()) {
  const token = env.MNEMBA_INTERNAL_TOKEN; if (typeof token !== 'string' || token.length < 32 || !id || !/^[0-9a-f]{64}$/.test(sig ?? '') || !(Number(exp) > now)) return false;
  const want = createHmac('sha256', token).update(`${id}|${Number(exp)}`).digest();
  return timingSafeEqual(want, Buffer.from(sig, 'hex'));
}

async function token(env, fetcher) {
  const endpoint = env.IDENTITY_ENDPOINT, header = env.IDENTITY_HEADER;
  if (!endpoint || !header) throw Error('Managed identity endpoint unavailable');
  const url = `${endpoint}?resource=${encodeURIComponent('https://communication.azure.com')}&api-version=2019-08-01${env.MNEMBA_EMAIL_CLIENT_ID ? '&client_id=' + encodeURIComponent(env.MNEMBA_EMAIL_CLIENT_ID) : ''}`;
  const r = await fetcher(url, {headers: {'X-IDENTITY-HEADER': header}, signal: AbortSignal.timeout(10000)});
  if (!r.ok) throw Error(`Managed identity token HTTP ${r.status}`);
  return (await r.json()).access_token;
}

/** Operation lookup by our own deterministic Operation-Id: null when ACS has no such operation (never accepted). */
export async function probeOperation(env, fetcher, operationId) {
  // Resend cannot be looked up by our key; deliverReport re-submits under the same Idempotency-Key instead (no duplicate).
  if (emailConfig(env).provider === 'resend') return null;
  const cfg = emailConfig(env), bearer = await token(env, fetcher);
  const r = await fetcher(`${cfg.endpoint}/emails/operations/${encodeURIComponent(operationId)}?api-version=2023-03-31`, {headers: {authorization: `Bearer ${bearer}`}, signal: AbortSignal.timeout(10000)});
  if (r.status === 404) return null;
  if (!r.ok) throw Error(`ACS operation lookup HTTP ${r.status}`);
  return checkOperation(env, fetcher, operationId, bearer);
}

/** Send one message; returns {state, messageId, providerStatus, error}. */
/** Final status of an accepted ACS send operation: provider-sent | failed | provider-accepted (still running/unknown). */
export async function checkOperation(env, fetcher, id, bearer = null) {
  const cfg = emailConfig(env);
  // Resend: no status lookup (sending-only key); webhooks move the row, so here it simply stays accepted.
  if (cfg.provider === 'resend') return {state: 'provider-accepted', messageId: id, providerStatus: 'awaiting webhook'}; bearer ??= await token(env, fetcher);
  const s = await fetcher(`${cfg.endpoint}/emails/operations/${encodeURIComponent(id)}?api-version=2023-03-31`, {headers: {authorization: `Bearer ${bearer}`}, signal: AbortSignal.timeout(10000)});
  const st = await s.json().catch(() => ({}));
  if (st.status === 'Succeeded') return {state: 'provider-sent', messageId: id, providerStatus: st.status};
  if (st.status === 'Failed' || st.status === 'Canceled') { const error = `${st.error?.code ?? ''} ${st.error?.message ?? st.status}`.trim().slice(0, 160); return {state: PERMANENT.test(error) ? 'suppressed' : 'failed', messageId: id, providerStatus: st.status, error}; }
  return {state: 'provider-accepted', messageId: id, providerStatus: st.status ?? 'unknown'};
}

export async function sendEmail(env, fetcher, {to, subject, text, html, operationId, unsubscribeUrl = null, deliveryId = null}) {
  // List-Unsubscribe (with one-click POST) gives mail clients a native unsubscribe control.
  const headers = unsubscribeUrl ? {'List-Unsubscribe': `<${unsubscribeUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click'} : undefined;
  if (emailConfig(env).provider === 'resend') return resendSend(env, fetcher, {to, subject, text, html, operationId, headers, deliveryId});
  const cfg = emailConfig(env), bearer = await token(env, fetcher);
  const r = await fetcher(`${cfg.endpoint}/emails:send?api-version=2023-03-31`, {method: 'POST', signal: AbortSignal.timeout(20000),
    headers: {authorization: `Bearer ${bearer}`, 'content-type': 'application/json', 'Operation-Id': operationId},
    body: JSON.stringify({senderAddress: cfg.sender, recipients: {to: [{address: to}]}, content: {subject, plainText: text, html}, ...(headers ? {headers} : {}), userEngagementTrackingDisabled: true})});
  if (r.status !== 202) { const body = await r.text().catch(() => ''), error = `ACS HTTP ${r.status} ${body.slice(0, 160)}`; return {state: r.status < 500 && PERMANENT.test(body) ? 'suppressed' : 'failed', error}; }
  const accepted = await r.json().catch(() => ({})), id = accepted.id ?? operationId;
  // From here the provider has the message: a later error leaves it 'provider-accepted' (followed up on later runs),
  // never 'failed', so an uncertain send is never resubmitted as a duplicate.
  try {
    for (let i = 0; i < 6; i++) {
      await new Promise(res => setTimeout(res, env.MNEMBA_EMAIL_POLL_MS ? Number(env.MNEMBA_EMAIL_POLL_MS) : 2000));
      const st = await checkOperation(env, fetcher, id, bearer);
      if (st.state !== 'provider-accepted') return st;
    }
  } catch { /* status unknown: checked again on the next run */ }
  return {state: 'provider-accepted', messageId: id, providerStatus: 'Running'};
}

/** Unsubscribe: signed per-recipient link (no expiry) and a durable opt-out. */
export const optOutKey = hash => `report-optout:${hash}`;
/** Permanent recipient failures (suppressed, invalid or bounced address): never retried; the address is skipped until cleared. */
export const PERMANENT = /suppress|bounce|invalid recipient|recipient.{0,20}(invalid|not found|does not exist|rejected)|mailbox (unavailable|not found|does not exist)|no such user/i;
export const suppressedKey = hash => `report-suppressed:${hash}`;
export function signUnsubscribe(env, hash) { const sig = createHmac('sha256', env.MNEMBA_INTERNAL_TOKEN ?? '').update(`unsubscribe|${hash}`).digest('hex'); return {sig, url: `${emailConfig(env).baseUrl}/api/report-unsubscribe?r=${hash}&sig=${sig}`}; }
export function verifyUnsubscribe(env, hash, sig) { const t = env.MNEMBA_INTERNAL_TOKEN; if (typeof t !== 'string' || t.length < 32 || !/^[0-9a-f]{16}$/.test(hash ?? '') || !/^[0-9a-f]{64}$/.test(sig ?? '')) return false; return timingSafeEqual(createHmac('sha256', t).update(`unsubscribe|${hash}`).digest(), Buffer.from(sig, 'hex')); }
export async function optOut(store, hash) { await store.putCache(optOutKey(hash), {at: store.now()}, 3650 * 86400000); }

/** Store a report version (immutable). Returns the stored row id. */
export async function storeReport(s, d) {
  const prev = await s.one('SELECT MAX(version) v FROM daily_reports WHERE report_date=? AND timezone=?', d.date, d.timezone), version = Number(prev?.v ?? 0) + 1;
  const id = await digest(['daily-report', d.date, d.timezone, version]);
  await s.run('INSERT INTO daily_reports(id,report_date,timezone,version,generated_at,policy,payload) VALUES(?,?,?,?,?,?,?)', id, d.date, d.timezone, version, d.cutoff, DIGEST_POLICY, JSON.stringify(d));
  return {id, version};
}

/**
 * Scheduled stage. Due from 00:00 in DIGEST_ZONE (named zone: daylight-saving aware); reports the previous local day.
 * Generates the report even when email is not configured (and says which settings are missing).
 * One run at a time across replicas and overlapping executions (database lease 'daily-report').
 */
export async function dailyReportStage(service, options = {}) {
  const s = service.store, lease = await s.lock('daily-report', 10 * 60000);
  if (!lease) return {outcome: 'success', state: 'locked', reason: 'Another daily-report run holds the lease'};
  try { return await reportRun(service, options); } finally { await s.unlock('daily-report', lease); }
}
async function reportRun(service, {test = false, fetcher = globalThis.fetch} = {}) {
  const s = service.store, env = service.env, now = s.now(), sched = digestSchedule(now, DIGEST_ZONE, DIGEST_HOUR), cfg = emailConfig(env);
  if (!test && !sched.due) return {outcome: 'success', state: 'not-due', reportDate: sched.reportDate, localHour: sched.localHour};
  let report = test ? null : await s.one('SELECT id,version,payload FROM daily_reports WHERE report_date=? AND timezone=? ORDER BY version LIMIT 1', sched.reportDate, DIGEST_ZONE);
  let generated = false;
  if (!report) {
    const last = await s.one('SELECT generated_at FROM daily_reports WHERE timezone=? AND report_date<? ORDER BY report_date DESC, version DESC LIMIT 1', DIGEST_ZONE, sched.reportDate);
    const d = await buildDigest(service, sched.reportDate, {zone: DIGEST_ZONE, since: last ? Number(last.generated_at) : null});
    // A labelled test report is stored under its own key so it can never stand in for the real scheduled report.
    if (test) { d.test = true; d.timezone = `${DIGEST_ZONE}#test`; }
    const stored = await storeReport(s, d); report = {id: stored.id, version: stored.version, payload: JSON.stringify(d)}; generated = true;
  }
  const out = {outcome: 'success', state: generated ? 'generated' : 'existing', reportId: report.id, reportDate: sched.reportDate, test, email: cfg.ready ? [] : {state: 'not-configured', missing: cfg.missing}};
  if (!cfg.ready) return out;
  // Follow up accepted sends from earlier reports too (bounded); they are never resubmitted.
  for (const row of await s.all("SELECT * FROM report_deliveries WHERE state='provider-accepted' AND report_id<>? AND message_id IS NOT NULL ORDER BY created_at LIMIT 20", report.id)) {
    const r = now - Number(row.created_at) > 86400000 ? {state: 'unconfirmed', providerStatus: 'no final status within 24 h'} : await checkOperation(env, fetcher, row.message_id).catch(() => ({state: 'provider-accepted'}));
    if (r.state !== 'provider-accepted') await s.run('UPDATE report_deliveries SET state=?,updated_at=?,payload=? WHERE id=?', r.state, s.now(), JSON.stringify({...JSON.parse(row.payload), providerStatus: r.providerStatus ?? null, error: r.error ?? null}), row.id);
  }
  await deliverReport(s, env, cfg, fetcher, report, now, out, {test});
  // Approved corrected editions (prepareCorrection + approveCorrection): the original report and its receipts stay.
  for (const c of await s.all("SELECT id,payload FROM football_cache WHERE id LIKE 'report-correction:%'")) {
    const st = JSON.parse(c.payload); if (!st.approved || st.done) continue;
    const rep = await s.one('SELECT id,version,payload FROM daily_reports WHERE id=?', st.reportId); if (!rep) continue;
    const res = {email: []}; await deliverReport(s, env, cfg, fetcher, rep, now, res, {kind: 'correction-delivery'});
    (out.corrections ??= []).push({reportId: rep.id, version: Number(rep.version), date: st.date, email: res.email});
    if (res.email.length && res.email.every(e => ['provider-sent', 'unsubscribed', 'suppressed', 'unconfirmed'].includes(e.state) || (e.state === 'failed' && Number(e.attempts) >= MAX_ATTEMPTS))) await s.putCache(c.id, {...st, done: true, doneAt: s.now()}, 365 * 86400000);
    if (res.email.some(e => e.state === 'failed')) out.outcome = 'partial';
  }
  if (out.email.some(e => e.state === 'failed')) out.outcome = 'partial';
  return out;
}

/**
 * Send one stored report to every approved recipient: one delivery row per (identifier kind, report, recipient), the
 * ACS Operation-Id derived from it, opt-out and suppression honoured, interrupted sends probed before any resend.
 * kind 'delivery' = the scheduled report; 'correction-delivery' = an approved corrected edition (a distinct identifier,
 * so a correction never resets or reuses the original's duplicate protection).
 */
async function deliverReport(s, env, cfg, fetcher, report, now, out, {test = false, kind = 'delivery'} = {}) {
  const d = JSON.parse(report.payload), link = signReportLink(env, report.id, now).url, logos = await digestLogos(s, d.rows);
  for (const to of cfg.recipients) {
    const h = recipientHash(to), id = await digest([kind, report.id, h]);
    if (await s.cache(optOutKey(h))) { out.email.push({recipient: mask(to), state: 'unsubscribed'}); continue; }
    if (await s.cache(suppressedKey(h))) { out.email.push({recipient: mask(to), state: 'suppressed'}); continue; }
    const unsubscribeUrl = signUnsubscribe(env, h).url, body = renderDigest(d, {link, test, unsubscribeUrl, logos, assetBase: cfg.baseUrl});
    let row = await s.one('SELECT * FROM report_deliveries WHERE id=?', id);
    const operationId = id.slice(0, 8) + '-' + id.slice(8, 12) + '-4' + id.slice(13, 16) + '-8' + id.slice(17, 20) + '-' + id.slice(20, 32);
    // 'sending' left by an interrupted run: resend only if ACS has no operation under our Operation-Id.
    if (row?.state === 'sending' && cfg.provider === 'resend' && now - Number(row.updated_at) > 23 * 3600000) {
      await s.run("UPDATE report_deliveries SET state='unconfirmed',updated_at=? WHERE id=?", s.now(), id);
      out.email.push({recipient: mask(to), state: 'unconfirmed', note: 'interrupted send outside the idempotency window; not resent'}); continue;
    }
    if (row?.state === 'sending') {
      const known = await probeOperation(env, fetcher, operationId).catch(() => undefined);
      if (known === undefined) { out.email.push({recipient: mask(to), state: 'sending', note: 'status unknown; checked again next run'}); continue; }
      if (known) { await s.run('UPDATE report_deliveries SET state=?,message_id=?,updated_at=?,payload=? WHERE id=?', known.state, operationId, s.now(), JSON.stringify({...JSON.parse(row.payload), providerStatus: known.providerStatus ?? null, recovered: true}), id); out.email.push({recipient: mask(to), state: known.state, messageId: operationId, recovered: true}); continue; }
      await s.run("UPDATE report_deliveries SET state='queued',updated_at=? WHERE id=?", s.now(), id); row = await s.one('SELECT * FROM report_deliveries WHERE id=?', id);
    }
    // An accepted send is followed to its final status on later runs (never resubmitted); after 24 h it is 'unconfirmed'.
    if (row?.state === 'provider-accepted' && row.message_id) {
      const r = now - Number(row.created_at) > 86400000 ? {state: 'unconfirmed', providerStatus: 'no final status within 24 h'} : await checkOperation(env, fetcher, row.message_id).catch(() => ({state: 'provider-accepted'}));
      if (r.state !== 'provider-accepted') await s.run('UPDATE report_deliveries SET state=?,updated_at=?,payload=? WHERE id=?', r.state, s.now(), JSON.stringify({...JSON.parse(row.payload), providerStatus: r.providerStatus ?? null, error: r.error ?? null}), id);
      if (r.state === 'suppressed') await s.putCache(suppressedKey(h), {at: s.now(), reason: r.error}, 3650 * 86400000);
      out.email.push({recipient: mask(to), state: r.state, messageId: row.message_id}); continue;
    }
    if (!row) { await s.run('INSERT OR IGNORE INTO report_deliveries(id,report_id,recipient_hash,state,attempts,message_id,created_at,updated_at,payload) VALUES(?,?,?,?,?,?,?,?,?)', id, report.id, h, 'queued', 0, null, now, now, JSON.stringify({recipient: mask(to)})); row = await s.one('SELECT * FROM report_deliveries WHERE id=?', id); }
    if (['provider-sent', 'provider-accepted', 'unconfirmed', 'suppressed'].includes(row.state) || (row.state === 'failed' && row.message_id) || Number(row.attempts) >= MAX_ATTEMPTS || (row.state === 'failed' && now - Number(row.updated_at) < RETRY_MS)) { out.email.push({recipient: mask(to), state: row.state, attempts: Number(row.attempts)}); continue; }
    // Claim before submitting: an interruption from here on leaves 'sending', which is probed (above), never blindly resent.
    await s.run("UPDATE report_deliveries SET state='sending',updated_at=? WHERE id=?", s.now(), id);
    let r; try { r = await sendEmail(env, fetcher, {to, ...body, unsubscribeUrl, operationId, deliveryId: id}); } catch (e) { r = {state: 'failed', error: String(e.message).slice(0, 160)}; }
    // A webhook can record a later state while the send call is still returning: keep whichever state ranks higher.
    const cur = await s.one('SELECT state,payload FROM report_deliveries WHERE id=?', id), keep = (RANK[cur?.state] ?? 0) > (RANK[r.state] ?? 0), prior = JSON.parse(cur?.payload || '{}');
    await s.run('UPDATE report_deliveries SET state=?,attempts=attempts+1,message_id=COALESCE(?,message_id),updated_at=?,payload=? WHERE id=?', keep ? cur.state : r.state, r.messageId ?? null, s.now(), JSON.stringify({recipient: mask(to), providerStatus: keep ? prior.providerStatus : r.providerStatus ?? null, error: keep ? prior.error ?? null : r.error ?? null, subject: body.subject, ...(prior.events ? {events: prior.events} : {})}), id);
    if (keep) r = {...r, state: cur.state};
    if (r.state === 'suppressed') await s.putCache(suppressedKey(h), {at: s.now(), reason: r.error}, 3650 * 86400000);
    out.email.push({recipient: mask(to), state: r.state, messageId: r.messageId ?? null, error: r.error ?? null});
  }
}

/**
 * Corrected edition for a report date: rebuilt from current records under the current rules and stored as a new,
 * immutable version naming the version it supersedes and why. Nothing is sent until approveCorrection().
 */
export async function prepareCorrection(service, date, reason) {
  const s = service.store, orig = await s.one('SELECT id,version FROM daily_reports WHERE report_date=? AND timezone=? ORDER BY version LIMIT 1', date, DIGEST_ZONE);
  if (!orig) throw Error(`No report for ${date}`);
  const prev = await s.one('SELECT generated_at FROM daily_reports WHERE timezone=? AND report_date<? ORDER BY report_date DESC, version DESC LIMIT 1', DIGEST_ZONE, date);
  const d = await buildDigest(service, date, {zone: DIGEST_ZONE, since: prev ? Number(prev.generated_at) : null});
  const latest = await s.one('SELECT MAX(version) v FROM daily_reports WHERE report_date=? AND timezone=?', date, DIGEST_ZONE);
  d.correction = {version: Number(latest.v) + 1, supersedes: orig.id, reason};
  const stored = await storeReport(s, d);
  await s.putCache(`report-correction:${stored.id}`, {reportId: stored.id, date, version: stored.version, reason, approved: false, preparedAt: s.now()}, 90 * 86400000);
  return {...stored, digest: d};
}
/** Release a verified corrected edition for sending by the next report stage run. */
export async function approveCorrection(service, reportId) {
  const k = `report-correction:${reportId}`, c = await service.store.cache(k); if (!c) throw Error('No prepared correction');
  await service.store.putCache(k, {...c.data, approved: true, approvedAt: service.store.now()}, 90 * 86400000);
  return {...c.data, approved: true};
}


/** Stored report for a signed link or internal access (private: never cached publicly). */
export async function storedReport(service, id) {
  const r = await service.store.one('SELECT id,report_date,timezone,version,generated_at,policy,payload FROM daily_reports WHERE id=?', id);
  if (!r) return {unavailable: true};
  const later = await service.store.one('SELECT MAX(version) v FROM daily_reports WHERE report_date=? AND timezone=?', r.report_date, r.timezone);
  return {...JSON.parse(r.payload), reportId: r.id, version: Number(r.version), latestVersion: Number(later?.v ?? r.version), generatedAt: Number(r.generated_at)};
}
