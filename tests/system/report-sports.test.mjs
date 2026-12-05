// The daily report lists every NBA game of the day (forecast, selection or estimate-only limitation, verified result
// with overtime) and every experimental football pick individually, in HTML, plain text and the CSV export.
import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from '../football-db.mjs';
import {IntelligenceService} from '../../lib/football/intelligence.mjs';
import {normalizeGame, saveGames} from '../../lib/basketball/balldontlie.mjs';
import {buildDigest, renderDigest, digestCsv} from '../../lib/football/daily-digest.mjs';

const team = (id, name) => ({id, full_name: name, name, abbreviation: name.slice(0, 3).toUpperCase(), city: name, conference: 'East', division: 'Atlantic'});
const bdl = (id, iso, h, a, hs, as, period = 4) => ({id, date: iso.slice(0, 10), datetime: iso, season: 2026, status: hs == null ? iso : 'Final', period: hs == null ? 0 : period, time: hs == null ? '' : 'Final', postseason: false,
  home_team_score: hs ?? 0, visitor_team_score: as ?? 0, home_team: team(h, `Home${h}`), visitor_team: team(a, `Away${a}`)});

test('daily report: NBA game by game, experimental picks listed, CSV covers both sports', async () => {
  const db = database(); let t = Date.parse('2026-12-02T12:00:00Z'); db.store.now = () => t; await db.store.init();
  const service = new IntelligenceService(db.store, {}); await service.initialize();
  try {
    await saveGames(db.store, [bdl(1, '2026-12-02T00:30:00Z', 1, 2, 120, 118, 5), bdl(2, '2026-12-02T02:00:00Z', 3, 4, 99, 101)].map(g => normalizeGame(g, t)));
    const g1 = (await db.store.one("SELECT id FROM basketball_games ORDER BY starts_at LIMIT 1")).id;
    await db.store.run('INSERT INTO basketball_predictions(id,game_id,model_version,created_at,starts_at,payload) VALUES(?,?,?,?,?,?)', 'p1', g1, 'bball-elo-2', Date.parse('2026-12-01T20:00:00Z'), Date.parse('2026-12-02T00:30:00Z'),
      JSON.stringify({winner: {home: 0.64, away: 0.36}, total: {expected: 224}, margin: {expected: 4}, selection: {state: 'not-qualifying', reason: 'Selection policy overconfident: estimates only'}}));
    await db.store.run('INSERT INTO basketball_grades(prediction_id,game_id,settled_at,payload) VALUES(?,?,?,?)', 'p1', g1, t, JSON.stringify({winnerCorrect: true, final: {home: 120, away: 118}, overtime: 1, selection: null}));
    const d = await buildDigest(service, '2026-12-01', {zone: 'America/New_York'});
    assert.equal(d.basketballRows.length, 2, 'every game of the day, forecast or not');
    const [a, b] = d.basketballRows;
    assert.equal(a.final, '120-118 (OT)'); assert.equal(a.estimate.side, 'Home1'); assert.equal(a.winnerOutcome, 'correct'); assert.equal(a.qualifying, false); assert.match(a.limitation, /overconfident/);
    assert.equal(b.estimate, null); assert.match(b.limitation, /No forecast recorded before tip-off/);
    const {text, html} = renderDigest(d);
    assert.match(text, /NBA GAMES \(2; winner and totals include overtime\)/); assert.match(text, /Home1 v Away2 120-118 \(OT\) \| Most likely: Home1 to win \(incl\. overtime\) \(est\. 64%\) · Correct/);
    assert.match(html, /NBA games · 2/); assert.doesNotMatch(text, /won|lost money|profit/i, 'predictions are not described as money');
    const csv = digestCsv(d); assert.match(csv, /basketball,NBA,Home1,Away2/); assert.match(csv, /qualifying,limitation/);
  } finally { db.sqlite.close(); }
});
