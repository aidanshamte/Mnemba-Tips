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
