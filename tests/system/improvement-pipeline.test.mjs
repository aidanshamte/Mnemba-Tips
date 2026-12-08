// Daily-report pipeline section: collected → validated → tested → measured → decision, from stored records only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from '../football-db.mjs';
import {improvementPipeline, pipelineLines, evidenceKind} from '../../lib/football/improvement-pipeline.mjs';
import {renderDigest} from '../../lib/football/digest-email.mjs';

test('per-sport lines come from ledgers and recorded decisions; no improvement is claimed without a promotion', async () => {
  const {store: s} = database(); const T = Date.parse('2026-12-08T12:00:00Z'); s.now = () => T; await s.init();
  const req = (path, at, status = 200) => s.run('INSERT INTO bdl_requests(id,ordinal,worker,path,params,reserved_at,status) VALUES(?,?,?,?,?,?,?)', `${path}${at}`, 1, 'w', path, '', at, status);
  await req('/bundesliga/v1/team_match_stats', T - 3600e3); await req('/bundesliga/v1/match_events', T - 7200e3); await req('/v1/stats', T - 3600e3); await req('/nba/v2/stats/advanced', T - 3600e3, 503);
  await req('/v1/stats', T - 5 * 86400e3); // outside the window
  await s.run("INSERT INTO model_release_decisions(id,model_version,parameter_id,created_at,state,payload) VALUES('count-cand-1:evaluation','count-cand-1',NULL,?,'evaluated','{}'),('count-cand-1:decision','count-cand-1',NULL,?,'not-promoted','{}')", T - 3600e3, T - 3500e3);
  const pl = await improvementPipeline(s, {start: T - 86400e3, end: T});
  assert.equal(pl.football.collected.requests, 2); assert.deepEqual(pl.football.collected.byCompetition, {bundesliga: 2});
  assert.equal(pl.basketball.collected.requests, 2); assert.equal(pl.basketball.collected.ok, 1); assert.deepEqual(pl.basketball.collected.byCompetition, {nba: 2});
  assert.deepEqual(pl.football.tested.map(t => t.kind), ['historical backtest', 'decision']);
  assert.match(pl.football.decision, /^No promotion/); assert.match(pl.basketball.decision, /No promotion\. Production: bball-elo-2/);
  const lines = pipelineLines(pl);
  assert.match(lines[0], /^Football: collected 2 provider responses \(bundesliga 2\) → validated: .*not yet normalised.* → tested: count-cand-1 evaluated \(historical backtest\).* → decision: No promotion/);
  assert.doesNotMatch(lines.join(' '), /improv/i, 'no improvement wording without a recorded promotion');
  assert.equal(evidenceKind('something-new'), 'unclassified');
  // The email shows the section in both bodies.
  const m = renderDigest({date: '2026-12-08', timezone: 'America/New_York', rows: [], leagues: [], markets: [], late: [], basketball: {}, improvement: {verdict: 'n/a'}, notes: [], pipeline: pl, overview: {distinctMatches: 0, matchesWithForecast: 0, matchesWithPrimaryPick: 0, correct: 0, incorrect: 0, pending: 0, decisive: 0, hitRate: null}});
  assert.match(m.html, /Improvement pipeline/); assert.match(m.text, /Improvement pipeline \(new data collected → validated → model changes tested → measured results → production decision\)/);
});

test('same-match comparisons pair production and shadow on identical games; no interval below 30; no improvement wording', async () => {
  const {store: s} = database(); const T = Date.parse('2026-12-08T12:00:00Z'); s.now = () => T; await s.init();
  const add = async (id, game, model, created, g) => { await s.run('INSERT INTO basketball_predictions(id,game_id,model_version,created_at,starts_at,payload) VALUES(?,?,?,?,?,?)', id, game, model, created, T - 3600e3, '{}'); if (g) await s.run('INSERT INTO basketball_grades(prediction_id,game_id,settled_at,payload) VALUES(?,?,?,?)', id, game, T, JSON.stringify(g)); };
  // Game 1: production revised once (only the latest pre-tip-off row counts); drift graded. Game 2: production only.
  await add('p1a', 'g1', 'bball-elo-2', T - 9e6, {brier: 0.4, logLoss: 0.9, marginError: 10});
  await add('p1b', 'g1', 'bball-elo-2', T - 8e6, {brier: 0.3, logLoss: 0.7, marginError: 8});
  await add('d1', 'g1', 'bball-drift-1', T - 8e6, {brier: 0.2, logLoss: 0.6, marginError: 5});
  await add('p2', 'g2', 'bball-elo-2', T - 8e6, {brier: 0.1, logLoss: 0.3, marginError: -2});
  const pl = await improvementPipeline(s, {start: T - 86400e3, end: T}), sm = pl.sameMatch;
  assert.equal(sm.basketball.production.games, 2, 'distinct games, latest pre-tip-off forecast each');
  assert.equal(sm.basketball.production.brier, 0.2);
  assert.deepEqual(sm.basketball.candidates['bball-drift-1'], {games: 1, logLossDelta: -0.1, logLossCi95: null, brierDelta: -0.1, marginAbsErrDelta: -3});
  assert.equal(sm.basketball.candidates['bball-hca-1'].games, 0); assert.equal(sm.football, null, 'no football comparison before the composite is the runtime model');
  const text = pipelineLines(pl).join(' | ');
  assert.match(text, /Shadow bball-drift-1 against bball-elo-2: 1 paired games; log loss difference -0\.1 \(no interval below 30 games\)/);
  assert.doesNotMatch(text, /improv/i);
});
