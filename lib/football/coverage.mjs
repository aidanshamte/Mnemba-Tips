// Forecast coverage funnel, independent of recommendation qualification. Counts DISTINCT canonical matches.
// Eligibility is versioned so the percentage cannot be improved by quietly redefining difficult matches:
//   coverage-eligibility-1: played (not cancelled/postponed), a verified kickoff time (not date-only), and first known to
//   Mnemba at least 60 minutes before kickoff (one full hourly capture run). Evidence sufficiency is reported separately
//   (abstentions keep their model reason) and is NOT part of eligibility.
export const COVERAGE_ELIGIBILITY = 'coverage-eligibility-1';
const NOT_PLAYED = new Set(['CANC', 'PST', 'ABD', 'AWD', 'WO', 'SUSP', 'CANCELLED', 'POSTPONED']);
const FINISHED = new Set(['FT', 'AET', 'PEN', 'FINISHED']);
const HOUR = 3600000;

/** Funnel for matches kicking off in [from, to): discovered → eligible → forecast before kickoff, with a reason per miss. */
// models: forecasts that count as 'forecast before kickoff' (the report passes the public model and its frozen
// predecessor, like the match cards); exclude: competition ids left out (the report passes private competitions, so
// this funnel and the headline share one population).
// forecastKeys: canonical matches the report counts as forecast (the match cards' rule, across linked records); with it
// this funnel and the headline agree by construction.
export async function coverageFunnel(s, from, to, {model = 'poisson-temporal-1', models = null, shadow = 'stat-features-1', exclude = null, forecastKeys = null} = {}) {
  const counted = models ?? [model];
  const fx = (await s.all("SELECT f.id,f.provider,f.starts_at,f.status,f.competition_id,f.payload,i.canonical_id c FROM fixtures f LEFT JOIN fixture_identities i ON i.fixture_id=f.id WHERE f.starts_at>=? AND f.starts_at<?", from, to)).filter(f => !exclude?.has(f.competition_id));
  const known = new Map((await s.all("SELECT c.entity_id id,MIN(c.known_at) k FROM field_claims c JOIN fixtures f ON f.id=c.entity_id WHERE c.field='fixture' AND f.starts_at>=? AND f.starts_at<? GROUP BY c.entity_id", from, to)).map(r => [r.id, Number(r.k)]));
  const fc = new Map(); for (const r of await s.all("SELECT p.fixture_id id,p.model_version mv,MIN(p.as_of) first FROM analysis_forecasts p JOIN fixtures f ON f.id=p.fixture_id WHERE f.starts_at>=? AND f.starts_at<? AND p.as_of<f.starts_at AND p.model_version IN (" + [...counted, shadow].map(() => '?').join(',') + ") GROUP BY p.fixture_id,p.model_version", from, to, ...counted, shadow)) (fc.get(r.id) ?? fc.set(r.id, {}).get(r.id))[r.mv] = Number(r.first);
  const att = new Map(); for (const r of await s.all("SELECT a.fixture_id id,a.state,a.payload,a.attempted_at t FROM analysis_processing a JOIN fixtures f ON f.id=a.fixture_id WHERE f.starts_at>=? AND f.starts_at<? AND a.attempted_at<f.starts_at ORDER BY a.attempted_at", from, to)) { let reason = ''; try { reason = JSON.parse(r.payload).reason ?? ''; } catch {} att.set(r.id, {state: r.state, reason: String(reason).slice(0, 100), t: Number(r.t)}); }
  const groups = new Map(); for (const f of fx) { const k = f.c ?? f.id; (groups.get(k) ?? groups.set(k, []).get(k)).push(f); }
  const out = {eligibilityVersion: COVERAGE_ELIGIBILITY, from, to, discovered: groups.size, notPlayed: 0, played: 0, eligible: 0, forecastBeforeKickoff: 0, eligibleForecast: 0, shadowForecast: 0, pending: 0, missed: {}};
  const bump = k => { out.missed[k] = (out.missed[k] ?? 0) + 1; }, now = s.now();
  for (const [key, g] of groups) {
    if (g.every(f => NOT_PLAYED.has(f.status))) { out.notPlayed++; continue; }
    out.played++;
    const ko = Math.min(...g.map(f => Number(f.starts_at))), first = Math.min(...g.map(f => known.get(f.id) ?? Infinity));
    const timed = g.some(f => { try { return JSON.parse(f.payload).kickoffPrecision !== 'date'; } catch { return false; } });
    const eligible = timed && first <= ko - HOUR, prod = forecastKeys ? forecastKeys.has(key) : g.some(f => counted.some(m => fc.get(f.id)?.[m])), sh = g.some(f => fc.get(f.id)?.[shadow]);
    if (eligible) out.eligible++;
    if (prod) { out.forecastBeforeKickoff++; if (eligible) out.eligibleForecast++; }
    if (sh) out.shadowForecast++;
    if (prod) continue;
    if (ko > now && !g.some(f => FINISHED.has(f.status))) { out.pending++; continue; }
    const a = g.map(f => att.get(f.id)).filter(Boolean).sort((x, y) => y.t - x.t)[0];
    bump(!timed ? 'No verified kickoff time (date only)' : first === Infinity ? 'No fixture record' : first >= ko ? 'First seen after kickoff (live-only source)' : !eligible ? 'First seen less than 1 hour before kickoff' : a ? `${a.state}: ${a.reason || 'no reason recorded'}` : 'Eligible but never attempted before kickoff');
  }
  return out;
}
