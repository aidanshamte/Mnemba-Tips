// Locked count-market evaluation (protocol: docs/models/count-candidates.md). Manual, on the mnemba-import job:
//   DATABASE_URL=(secretRef) MNEMBA_DATABASE_SCHEMA=production_snapshot node scripts/azure/count-evaluation.mjs
// MNEMBA_COUNT_EVAL_DRY=1 loads data and tunes only (no records, held-out block untouched).
// Reads stored data only (no provider requests). Writes two records to model_release_decisions: the preregistration
// (tuned configuration, written before the held-out block is scored; a different later choice is refused) and the
// single evaluation. Never changes a production probability or market. Output: count_eval_<key>#<i> chunks.
import {createHash} from 'node:crypto';
import {createPool, postgresDatabase} from '../../lib/azure/postgres.mjs';
import {Store} from '../../lib/football/store.mjs';
import {COUNT_CANDIDATE, FAMILY_LINES, baseRate, candidate, metrics, pairedDifference, scoreModels, specialNb, tune} from '../../lib/football/count-models.mjs';

const SEASON = 'sn_6125938', NEW_PERIOD = Date.parse('2026-06-01T00:00:00Z');
const BLOCKS = {tuning: {from: 100, to: 240}, heldOut: {from: 240, to: 380}};
const PL_FAMILIES = ['goals', 'corners', 'shots', 'sot', 'fouls'], B_FAMILIES = ['goals', 'corners'];
const pool = createPool(), s = new Store(postgresDatabase(pool)), out = {};
const pair = (st, k) => { const v = st[k]?.all; return v && Number.isFinite(v.home) && Number.isFinite(v.away) ? [v.home, v.away] : null; };
const ints = p => p && p.every(Number.isInteger) ? p : null;
const r4 = x => x == null ? null : Math.round(x * 10000) / 10000;
const summary = (rows, names) => Object.fromEntries(names.map(n => { const m = metrics(rows, n); return [n, {n: m.n, brier: r4(m.brier), logloss: r4(m.logloss), calMaxError: r4(m.calibration.maxError), calDeciles: m.calibration.deciles}]; }));
const diff = (rows, a, b) => { const d = pairedDifference(metrics(rows, a), metrics(rows, b)); return {n: d.n, mean: r4(d.mean), lo: r4(d.lo), hi: r4(d.hi)}; };
try {
  // Dataset A: TheStatsAPI Premier League 25/26 (validated rows only).
  const a = (await s.all("SELECT m.id, m.utc_date, m.home_team_id, m.away_team_id, m.home_score, m.away_score, st.stats FROM tsa_matches m JOIN tsa_match_stats st ON st.id=m.id WHERE m.season_id=? AND m.status='finished' AND m.state='ok' AND st.state='ok' ORDER BY m.utc_date, m.id", SEASON))
    .map(r => { const st = JSON.parse(r.stats); return {id: r.id, at: Number(r.utc_date), home: r.home_team_id, away: r.away_team_id, c: {goals: [Number(r.home_score), Number(r.away_score)], corners: ints(pair(st, 'corners')), shots: ints(pair(st, 'shots')), sot: ints(pair(st, 'shots_on_target')), fouls: ints(pair(st, 'fouls')), xg: pair(st, 'xg')}}; });
  // Dataset B: 5DollarFootballAPI finals with corner counts, all leagues (history from every stored month).
  const b = (await s.all("SELECT id, starts_at, home_team_id, away_team_id, home_score, away_score, payload FROM fixtures WHERE provider='fivedollar' AND home_score IS NOT NULL AND away_score IS NOT NULL AND status IN ('FT','AET','PEN','FINISHED') ORDER BY starts_at, id"))
    .map(r => { const p = JSON.parse(r.payload), c = p.corners; return {id: r.id, at: Number(r.starts_at), home: r.home_team_id, away: r.away_team_id, c: {goals: [Number(r.home_score), Number(r.away_score)], corners: c && Number.isInteger(c.home) && Number.isInteger(c.away) ? [c.home, c.away] : null}}; });
  out.data = {a: a.length, b: b.length, bNewPeriod: b.filter(m => m.at >= NEW_PERIOD).length, aFirst: new Date(a[0]?.at).toISOString(), aLast: new Date(a.at(-1)?.at).toISOString()};
  if (a.length !== 380) throw Error(`Dataset A has ${a.length} validated matches; the protocol needs 380`);

  // 1. Tune on the tuning block only, then preregister before any held-out scoring.
  const tuned = {};
  for (const fam of PL_FAMILIES) { const t = tune(a, fam, BLOCKS.tuning); tuned[fam] = {...t.cfg, halfLife: Number.isFinite(t.cfg.halfLife) ? t.cfg.halfLife : 'inf', tuningLogloss: r4(t.logloss), tuningN: t.n}; }
  const protocol = {version: COUNT_CANDIDATE, doc: 'docs/models/count-candidates.md', season: SEASON, blocks: BLOCKS, newPeriod: '2026-06-01', lines: FAMILY_LINES, tuned: Object.fromEntries(Object.entries(tuned).map(([k, v]) => [k, {halfLife: v.halfLife, prior: v.prior, signal: v.signal}]))};
  const hash = createHash('sha256').update(JSON.stringify(protocol)).digest('hex').slice(0, 16);
  if (process.env.MNEMBA_COUNT_EVAL_DRY === '1') { out.dryRun = {hash, tuned, note: 'no records written; held-out block not scored'}; throw Object.assign(Error('dry run'), {dry: true}); }
  await s.run("INSERT OR IGNORE INTO model_release_decisions(id,model_version,parameter_id,created_at,state,payload) VALUES(?,?,?,?,?,?)", `${COUNT_CANDIDATE}:preregistration`, COUNT_CANDIDATE, hash, s.now(), 'preregistered', JSON.stringify(protocol));
  const reg = await s.one('SELECT parameter_id, created_at FROM model_release_decisions WHERE id=?', `${COUNT_CANDIDATE}:preregistration`);
  if (reg.parameter_id !== hash) throw Error(`Preregistered protocol ${reg.parameter_id} differs from this run (${hash}); a changed candidate needs a new version`);
  out.preregistration = {hash, at: new Date(Number(reg.created_at)).toISOString(), tuned};
  const done = await s.one('SELECT payload FROM model_release_decisions WHERE id=?', `${COUNT_CANDIDATE}:evaluation`);
  if (done) { out.alreadyEvaluated = true; Object.assign(out, JSON.parse(done.payload)); throw Error('The held-out evaluation was already recorded; it is not rescored'); }

  // 2. Score tuning and held-out blocks on identical matches per family; then dataset B in two halves.
  const cfgOf = fam => ({halfLife: tuned[fam].halfLife === 'inf' ? Infinity : tuned[fam].halfLife, prior: tuned[fam].prior, signal: tuned[fam].signal});
  const models = fam => ({base: baseRate, special: specialNb, cand: (p, m, f) => candidate(p, m, f, cfgOf(fam))});
  const result = {label: 'historical reconstruction (not published pre-match forecasts)', families: {}};
  for (const fam of PL_FAMILIES) {
    const fr = {};
    for (const [block, range] of Object.entries(BLOCKS)) {
      const rows = scoreModels(a, fam, models(fam), range);
      fr[block] = {models: summary(rows, ['base', 'special', 'cand']), candMinusBase: diff(rows, 'cand', 'base'), candMinusSpecial: diff(rows, 'cand', 'special'), specialMinusBase: diff(rows, 'special', 'base')};
      if (block === 'heldOut') { const mc = metrics(rows, 'cand'), mb = metrics(rows, 'base'), ms = metrics(rows, 'special'); fr.heldOutByLine = Object.fromEntries(Object.keys(mc.byLine).map(k => [k, [r4(mb.byLine[k]), r4(ms.byLine[k]), r4(mc.byLine[k])]])); }
    }
    result.families[fam] = {dataset: 'A', ...fr};
  }
  for (const fam of B_FAMILIES) {
    const idx = b.map((m, i) => m.at >= NEW_PERIOD ? i : -1).filter(i => i >= 0);
    const first = scoreModels(b, fam, models(fam), {from: idx[0], to: b.length});
    const half = Math.floor(first.length / 2), cut = first[half]?.at ?? Infinity;
    const halves = {earlier: first.filter(r => r.at < cut), later: first.filter(r => r.at >= cut)};
    const fb = {n: first.length, note: fam === 'goals' && tuned.goals.signal !== 'counts' ? 'no xG in dataset B: the tuned xG signal falls back to goal counts' : undefined};
    for (const [h, rows] of Object.entries(halves)) fb[h] = {models: summary(rows, ['base', 'special', 'cand']), candMinusBase: diff(rows, 'cand', 'base'), candMinusSpecial: diff(rows, 'cand', 'special'), specialMinusBase: diff(rows, 'special', 'base')};
    result.families[fam].datasetB = fb;
  }
  // 3. Documented criteria (live-and-special-markets.md), applied to dataset B for families it covers.
  const verdict = {};
  for (const fam of PL_FAMILIES) {
    const B = result.families[fam].datasetB;
    if (!B) { verdict[fam] = {qualifies: false, reason: 'research only: no data source after the trial (dataset A only)'}; continue; }
    const checks = {sample: B.n >= 300, bothHalvesBeatBase: ['earlier', 'later'].every(h => B[h].models.cand.brier < B[h].models.base.brier), calibration: ['earlier', 'later'].every(h => B[h].models.cand.calMaxError != null && B[h].models.cand.calMaxError <= 0.05), heldOutABeatsBase: result.families[fam].heldOut.models.cand.brier < result.families[fam].heldOut.models.base.brier};
    verdict[fam] = {qualifies: Object.values(checks).every(Boolean), checks, beatsSpecialBothHalves: ['earlier', 'later'].every(h => B[h].candMinusSpecial.hi < 0)};
  }
  result.verdict = verdict;
  await s.run("INSERT OR IGNORE INTO model_release_decisions(id,model_version,parameter_id,created_at,state,payload) VALUES(?,?,?,?,?,?)", `${COUNT_CANDIDATE}:evaluation`, COUNT_CANDIDATE, hash, s.now(), 'evaluated', JSON.stringify(result));
  Object.assign(out, result);
} catch (error) { if (!error.dry) out.error = String(error.message).slice(0, 300); process.exitCode = out.alreadyEvaluated || error.dry ? 0 : 1; }
finally { await pool.end(); }
for (const [k, v] of Object.entries(out)) { const t = JSON.stringify(v).replace(/[^ -~]/g, '?'); for (let i = 0; i * 12000 < t.length; i++) console.log('count_eval_' + k + '#' + i + ' ' + t.slice(i * 12000, (i + 1) * 12000)); }
console.log('count_eval_z {}');
