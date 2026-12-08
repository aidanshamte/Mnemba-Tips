// "New data collected → validated data → model changes tested → measured results → production decision", per sport,
// for the daily report. Read-only, from stored records only: provider request ledgers, validation states,
// model_release_decisions and the runtime model. It never claims an improvement that no recorded decision states.
import {MODEL as BASKETBALL_MODEL} from '../basketball/model.mjs';

const BASKETBALL_MODELS = /^(bball-|profile-basketball)/;
// How each kind of recorded evidence was produced. Historical backtests are reconstructions; prospective records were
// saved before kickoff. Anything not listed is shown as unclassified rather than guessed.
export function evidenceKind(id) {
  if (/^(count-cand-1:evaluation|learning:)/.test(id)) return 'historical backtest';
  if (/:preregistration$/.test(id)) return 'pre-registration (before scoring)';
  if (/^(goal-cal-|stat-features-1|profile-)/.test(id)) return 'prospective (recorded before kickoff)';
  if (/:decision$/.test(id)) return 'decision';
  return 'unclassified';
}

const safe = async (f, fallback = null) => { try { return await f(); } catch { return fallback; } };

export async function improvementPipeline(s, {start, end}) {
  const decisions = await safe(() => s.all('SELECT id, model_version, state, created_at FROM model_release_decisions WHERE created_at>=? AND created_at<? ORDER BY created_at', start, end), []);
  const runtime = await safe(() => s.one('SELECT model_version, parameter_id FROM model_runtime ORDER BY updated_at DESC LIMIT 1'));
  const bdl = await safe(() => s.all('SELECT path, COUNT(*) n, SUM(CASE WHEN status>=200 AND status<300 THEN 1 ELSE 0 END) ok FROM bdl_requests WHERE reserved_at>=? AND reserved_at<? GROUP BY path', start, end), []);
  const bdlTotal = await safe(() => s.one('SELECT COUNT(*) n FROM bdl_requests'));
  const bdlState = await safe(() => s.one("SELECT state, reason, cutoff_at FROM bdl_collect_state WHERE id='trial'"));
  const tsa = await safe(() => s.one("SELECT SUM(CASE WHEN state='ok' THEN 1 ELSE 0 END) ok, SUM(CASE WHEN state='quarantined' THEN 1 ELSE 0 END) quarantined, COUNT(*) n FROM tsa_match_stats"));
  const norm = await safe(async () => { const r = await s.one('SELECT payload FROM bdl_normalize_runs ORDER BY at DESC LIMIT 1'); return r ? JSON.parse(r.payload) : null; });
  // Validated BALLDONTLIE records per competition (bdl-normalize.mjs): verified finals + team-statistics rows passing every check.
  const bdlValidated = sport => { if (!norm) return null; const by = {};
    for (const [lg, o] of Object.entries(norm.byLeague ?? {})) { if ((lg === 'nba') !== (sport === 'basketball')) continue; const q = Object.entries(o).filter(([k]) => /:(quarantined|incomplete)$/.test(k)).reduce((n, [, v]) => n + v, 0);
      by[lg] = {validated: o.validatedRecords ?? 0, quarantinedOrIncomplete: q, requests: o.requests ?? 0, perRequest: o.validatedPerRequest ?? null}; }
    return {version: norm.version, at: new Date(Number(norm.at)).toISOString(), byCompetition: by}; };
  const lane = p => /^\/(v1|v2|nba|wnba|euroleague|ncaab|ncaaw)\//.test(p) ? 'basketball' : 'football';
  const league = p => p.split('/')[1];
  const collected = sport => {
    const rows = bdl.filter(r => lane(r.path) === sport), by = {};
    for (const r of rows) { const k = sport === 'basketball' && /^(v1|v2|nba)$/.test(league(r.path)) ? 'nba' : league(r.path); by[k] = (by[k] ?? 0) + Number(r.n); }
    return {requests: rows.reduce((a, r) => a + Number(r.n), 0), ok: rows.reduce((a, r) => a + Number(r.ok), 0), byCompetition: by};
  };
  const tested = sport => decisions.filter(d => (sport === 'basketball') === BASKETBALL_MODELS.test(d.model_version)).map(d => ({id: d.id, model: d.model_version, state: d.state, kind: evidenceKind(d.id)}));
  const promoted = sport => tested(sport).filter(d => d.state === 'promoted');
  const trial = bdlState ? {state: bdlState.state, reason: bdlState.reason ?? null, cutoff: new Date(Number(bdlState.cutoff_at)).toISOString(), requestsToDate: Number(bdlTotal?.n ?? 0)} : null;
  const out = {};
  for (const sport of ['football', 'basketball']) {
    const t = tested(sport), p = promoted(sport);
    out[sport] = {
      collected: collected(sport),
      validated: {...(sport === 'football' && tsa?.n ? {statsRecords: Number(tsa.n), ok: Number(tsa.ok), quarantined: Number(tsa.quarantined)} : {}), bdl: bdlValidated(sport),
        note: `${sport === 'football' && tsa?.n ? 'TheStatsAPI team statistics. ' : ''}${norm ? 'BALLDONTLIE: validated records by competition (verified finals and checked team statistics).' : 'BALLDONTLIE responses are stored raw and not yet normalised or validated.'}`},
      tested: t,
      decision: p.length ? `Promoted: ${p.map(x => x.model).join(', ')}` : `No promotion. Production: ${sport === 'football' ? runtime?.model_version ?? 'unchanged' : BASKETBALL_MODEL}.`,
    };
  }
  return {range: {start, end}, trial, ...out, note: 'More data or a successful job is not an accuracy improvement; only a recorded evaluation on the same matches can show one.'};
}

/** Compact lines for the email and plain-text report. */
export function pipelineLines(pl) {
  if (!pl) return [];
  const lines = [];
  for (const sport of ['football', 'basketball']) {
    const x = pl[sport]; if (!x) continue;
    const by = Object.entries(x.collected.byCompetition).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ');
    const tested = x.tested.length ? x.tested.map(t => `${t.model} ${t.state} (${t.kind})`).join('; ') : 'none recorded';
    lines.push(`${sport === 'football' ? 'Football' : 'Basketball'}: collected ${x.collected.requests} provider responses${by ? ` (${by})` : ''} → validated: ${x.validated.statsRecords ? `${x.validated.ok} of ${x.validated.statsRecords} statistics records pass checks, ${x.validated.quarantined} quarantined; ` : ''}${x.validated.note}${x.validated.bdl ? ` ${Object.entries(x.validated.bdl.byCompetition).sort((a, b) => b[1].validated - a[1].validated).map(([k, v]) => `${k} ${v.validated} valid/${v.quarantinedOrIncomplete} held back (${v.perRequest ?? '—'} per request)`).join(', ')}.` : ''} → tested: ${tested} → decision: ${x.decision}`);
  }
  if (pl.trial) lines.push(`BALLDONTLIE trial collection: ${pl.trial.state}${pl.trial.reason ? ` (${pl.trial.reason})` : ''}, ${pl.trial.requestsToDate} requests to date, stops by ${pl.trial.cutoff.slice(0, 16).replace('T', ' ')} UTC.`);
  return lines;
}
