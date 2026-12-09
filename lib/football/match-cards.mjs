// Compact per-match analysis card for the matchday list (homepage, Fixtures).
//
// Production 2026-12-03: 42 of 83 listed matches had a forecast saved before kickoff, yet 57 rows showed nothing - rows
// only read the hourly 'analysis-states' cache, which covers not-started fixtures, ignores forecasts saved on a linked
// provider record, and only arrives after the next hourly run (late-listing forecasts stayed invisible). Cards are now
// built from the stored forecasts themselves, per canonical match, inside the matchday view (cached 60 s), so a forecast
// saved by the scheduler or the late-listing worker is listed within about a minute. Visitors only read stored rows.
//
// One card per match:
//   analysed      latest pre-kickoff forecast of the public model (fallback: frozen temporal-1) or a saved estimate:
//                 the selector's option when one passes, otherwise the most likely result, labelled as a lean
//   missing       the model declined: the recorded reason (e.g. fewer than 3 earlier results per team)
//   unconfirmed   date-only listing without an estimate (kickoff time not verified)
//   awaiting      upcoming, not yet processed
//   none          started or finished without any pre-match forecast
//   duplicate     unlinked second listing of an analysed match (flagged, not merged, not counted)
import {matchState} from './match-state.mjs';
import {settleFootballPick, OUTCOME as SETTLED} from './settlement.mjs';
import {pickLabel} from './pick-label.mjs';
import {GOAL_CAL} from './goal-calibration.mjs';
import {publicModels} from './composite.mjs';
import {loadSelectionPolicy, SELECTION_POLICY, SelectionPolicyUnavailable, unreadablePolicy} from './selection-policy.mjs';

const OUT = ['home', 'draw', 'away'], pc = x => Math.round(x * 100);
const chunks = (xs, n = 400) => Array.from({length: Math.ceil(xs.length / n)}, (_, i) => xs.slice(i * n, i * n + n));

/** Cards for deduplicated, visible fixtures. `decide` / `reasonFor` are decideRecommendation / experimentalReason. */
export async function matchCards(s, fixtures, {states = new Map(), qualification = null, decide, reasonFor, primary = GOAL_CAL.base, sameMatch = null, conflicts = null, policy = undefined} = {}) {
  // Selection policy by forecast time (selection-policy.mjs): loaded once per call; no decision row -> previous policy.
  // An unreadable decision record is not "no activation": affected cards show no selection (selectionError).
  if (policy === undefined) policy = await loadSelectionPolicy(s).catch(e => { if (e instanceof SelectionPolicyUnavailable) return unreadablePolicy(e); throw e; });
  const now = s.now(), canonOf = new Map(fixtures.map(f => [f.id, f.canonicalId ?? f.id])), linked = new Map(fixtures.map(f => [f.id, canonOf.get(f.id)]));
  const canons = [...new Set(canonOf.values())];
  for (const c of chunks(canons)) for (const r of await s.all(`SELECT fixture_id,canonical_id FROM fixture_identities WHERE canonical_id IN (${c.map(() => '?').join(',')})`, ...c)) linked.set(r.fixture_id, r.canonical_id);
  // Latest pre-kickoff forecast per canonical match (public model first), metadata only.
  // Public model first, then its documented fallbacks (composite -> poisson-temporal-2 -> poisson-temporal-1).
  const models = publicModels(primary), best = new Map(), rank = m => models.indexOf(m);
  for (const c of chunks([...linked.keys()])) for (const r of await s.all(`SELECT id,fixture_id,model_version,as_of,kickoff_at FROM analysis_forecasts WHERE fixture_id IN (${c.map(() => '?').join(',')}) AND model_version IN (${models.map(() => '?').join(',')}) AND as_of<kickoff_at`, ...c, ...models)) {
    const k = linked.get(r.fixture_id), cur = best.get(k);
    if (!cur || rank(r.model_version) < rank(cur.model_version) || (rank(r.model_version) === rank(cur.model_version) && Number(r.as_of) > Number(cur.as_of))) best.set(k, r);
  }
  const payload = new Map();
  for (const c of chunks([...best.values()].map(r => r.id), 200)) for (const r of await s.all(`SELECT id,json_extract(payload,'$.expectedGoals') xg,json_extract(payload,'$.probabilities') pr,json_extract(payload,'$.explanations') ex,json_extract(payload,'$.factors.home.games') hg,json_extract(payload,'$.factors.away.games') ag,json_extract(payload,'$.factors.home.restDays') hr,json_extract(payload,'$.factors.away.restDays') ar FROM analysis_forecasts WHERE id IN (${c.map(() => '?').join(',')})`, ...c)) payload.set(r.id, r);
  // Recorded reasons for matches the model declined (latest attempt per fixture).
  const declined = new Map();
  for (const c of chunks([...linked.keys()])) for (const r of await s.all(`SELECT fixture_id,state,payload,attempted_at FROM analysis_processing WHERE fixture_id IN (${c.map(() => '?').join(',')}) AND state IN ('abstained','skipped')`, ...c)) {
    const k = linked.get(r.fixture_id), cur = declined.get(k); if (!cur || Number(r.attempted_at) > Number(cur.attempted_at)) declined.set(k, r);
  }
  const J = x => { if (x == null) return null; if (typeof x !== 'string') return x; try { return JSON.parse(x); } catch { return null; } };
  const out = new Map();
  for (const f of fixtures) {
    const k = canonOf.get(f.id), row = best.get(k), st = states.get(f.id), started = !matchState(f, now).previewAllowed;
    let a = null, kind = 'tracked';
    if (row && payload.has(row.id)) { const p = payload.get(row.id), xg = J(p.xg), pr = J(p.pr); if (Array.isArray(xg) && Array.isArray(pr)) a = {expectedGoals: xg.map(Number), probabilities: pr.map(Number), explanations: J(p.ex) ?? [], factors: {home: {games: Number(p.hg), restDays: Number(p.hr)}, away: {games: Number(p.ag), restDays: Number(p.ar)}}, modelVersion: row.model_version, asOf: Number(row.as_of), kickoff: Number(row.kickoff_at)}; }
    if (!a && st?.main && !started) { kind = 'estimate'; a = {probabilities: st.probabilities ?? null, explanations: st.reason ? [st.reason] : [], factors: {home: {games: st.sample}, away: {games: st.sample}}, modelVersion: st.modelVersion ?? null, asOf: st.savedAt ?? null, stateOnly: st}; }
    if (a) {
      // The decision as it stood when the forecast was saved (immutable inputs; never re-chosen after kickoff).
      const at = a.asOf ?? now, preview = {...f, status: 'NS', startsAt: a.kickoff ?? f.startsAt};
      let rec = null;
      try { rec = a.expectedGoals && decide ? decide(preview, a, Math.min(at, (a.kickoff ?? f.startsAt) - 1), policy) : null; }
      catch (e) {
        if (!(e instanceof SelectionPolicyUnavailable)) throw e;
        out.set(f.id, {status: 'analysed', kind, pick: null, qualified: false, selectionError: String(e.message).slice(0, 200), validation: 'Selection unavailable', ranking: null, reasons: [], limitation: 'The selection-policy record could not be read, so no selection is shown rather than one under an assumed policy.', modelVersion: a.modelVersion, savedAt: a.asOf, result: null, settlement: null, early: false});
        continue;
      }
      const o = rec?.primary ?? null, mostLikely = rec?.ruleVersion === SELECTION_POLICY.football;
      const p = a.probabilities, top = Array.isArray(p) && p.length === 3 ? p.indexOf(Math.max(...p)) : -1;
      const sample = Math.min(a.factors?.home?.games || 0, a.factors?.away?.games || 0);
      // The full option is kept (side, score, range ...) so team totals and other markets settle on their own terms.
      const option = o ? Object.fromEntries(['market', 'selection', 'line', 'side', 'home', 'away', 'min', 'max', 'btts', 'over'].filter(k => o[k] !== undefined).map(k => [k, o[k]])) : null;
      const pick = o ? {label: pickLabel(o, f), probability: o.probabilities.win, push: o.probabilities.push || 0, strength: mostLikely ? 'most-likely' : 'preference', market: o.market, selection: o.selection ?? null, line: o.line ?? null, side: o.side ?? 'both', option, policy: rec.ruleVersion}
        : top >= 0 ? {label: pickLabel({market: 'result', selection: OUT[top]}, f), probability: p[top], strength: 'lean', market: 'result', selection: OUT[top], line: null, policy: rec?.ruleVersion ?? null} : null;
      const validation = o && reasonFor ? (reasonFor(f.kickoffPrecision === 'date' ? f : {...f, kickoffPrecision: 'instant'}, {...rec, modelVersion: a.modelVersion}, qualification) ?? 'Qualifying pick') : null;
      const limitation = mostLikely ? ((rec.limitations ?? []).join(' ') || 'Possible selection, not validated; all selections can lose.') : o ? (sample && sample < 8 ? `Early estimate from ${sample} earlier matches per team.` : 'Uncalibrated for this market until published picks settle; all selections can lose.')
        : (rec?.reason ?? (a.stateOnly ? a.stateOnly.reason : null) ?? 'No option is clearly above its neutral baseline.');
      // One settlement rule for cards, grader and report (settlement.mjs): regulation score, documented voids.
      let result = null, settlement = null;
      if (pick && kind === 'tracked') {
        const r = settleFootballPick(pick.option ?? {market: pick.market, selection: pick.selection, line: pick.line, side: 'both'}, f, {conflict: Boolean(conflicts?.has(k)), scheduledKickoff: a.kickoff, savedAt: a.asOf});
        settlement = {outcome: SETTLED[r.settlement] ?? 'pending', reason: r.reason};
        result = ['win', 'half-win'].includes(r.settlement) ? 'won' : ['loss', 'half-loss'].includes(r.settlement) ? 'lost' : ['push', 'void'].includes(r.settlement) ? r.settlement : null;
      }
      out.set(f.id, {status: 'analysed', kind, pick: pick && {...pick, probability: Math.round(pick.probability * 1000) / 1000}, qualified: validation === 'Qualifying pick', validation: o ? (mostLikely && validation !== 'Qualifying pick' ? `Possible selection (not validated). ${validation}` : validation) : 'No strong selection: shown as the most likely result', ranking: mostLikely ? {reason: rec.reason, alternatives: (rec.alternatives ?? []).slice(0, 3).map(x => ({label: pickLabel(x, f), probability: x.probabilities.win, push: x.probabilities.push || 0}))} : null, reasons: (a.explanations ?? []).filter(x => !/additional signals are unavailable/.test(x)).slice(0, 2), limitation, modelVersion: a.modelVersion, savedAt: a.asOf, result, settlement, early: sample > 0 && sample < 8});
      continue;
    }
    const d = declined.get(k), reason = d ? J(d.payload)?.reason : null;
    if (st?.state === 'waiting' || d?.state === 'abstained') out.set(f.id, {status: 'missing', reason: (st?.state === 'waiting' ? st.reason : null) ?? reason ?? 'Not enough verified earlier results for a responsible estimate.'});
    else if (f.kickoffPrecision === 'date') out.set(f.id, {status: 'unconfirmed', reason: 'Kickoff time not confirmed by a source; a tracked forecast needs a verified kickoff.'});
    else if (started) out.set(f.id, {status: 'none', reason: d?.state === 'skipped' && reason ? reason : 'No pre-match forecast was recorded (listed too close to kickoff or after it).'});
    else out.set(f.id, {status: 'awaiting', reason: 'Listed; analysis runs within the hour (sooner for matches listed shortly before kickoff).'});
  }
  // Unlinked second listing of an analysed match (strict possibleDuplicate: different providers, kickoff within 15 min,
  // agreeing home/away tokens and markers). Identity is never merged by name here; the listing stays visible, points to
  // the analysed listing and is not counted as another match.
  if (sameMatch) for (const f of fixtures) { const c = out.get(f.id); if (c?.status === 'analysed') continue; const g = fixtures.find(x => x.id !== f.id && out.get(x.id)?.status === 'analysed' && sameMatch(f, x));
    if (g) out.set(f.id, {status: 'duplicate', duplicateOf: g.id, reason: `Probably the same match as ${g.home.name} v ${g.away.name} (${g.competition?.name ?? 'another listing'}), listed by another source; its analysis is there. Awaiting identity verification.`}); }
  return out;
}

/** Counts from the same cards (one per canonical match): categories are exclusive; qualifying is a subset of analysed. */
export function cardCounts(fixtures, cards) {
  const c = {matches: 0, analysed: 0, awaiting: 0, missing: 0, unconfirmed: 0, none: 0, qualifying: 0, duplicate: 0};
  const seen = new Set();
  for (const f of fixtures) { const k = f.canonicalId ?? f.id; if (seen.has(k)) continue; seen.add(k); const card = cards.get(f.id); if (card?.status === 'duplicate') { c.duplicate++; continue; } c.matches++; if (card) { c[card.status]++; if (card.qualified && !matchStateStarted(f)) c.qualifying++; } }
  return c;
}
const matchStateStarted = f => !['NS', 'TBD', 'TIMED', 'SCHEDULED'].includes(String(f.status));
