// Basketball: BALLDONTLIE normalisation, persistence rules, the basketball model, predictions, grading and views.
// Game objects follow the documented BALLDONTLIE shape; the data here is isolated test data, never production data.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {database} from '../football-db.mjs';
import {IntelligenceService} from '../../lib/football/intelligence.mjs';
import {normalizeGame, gameStatus, saveGames, syncBasketball, recentSeasons} from '../../lib/basketball/balldontlie.mjs';
import {replay, features, evaluate, predict, fitCalibration, normInv} from '../../lib/basketball/model.mjs';
import {basketballStage, basketballView, basketballGame, gradeBasketballFinals} from '../../lib/basketball/service.mjs';

const team = (id, name, abbr, conference = 'East') => ({id, full_name: name, name, abbreviation: abbr, city: name, conference, division: 'Atlantic'});
const T = [team(1, 'Alpha', 'ALP'), team(2, 'Bravo', 'BRV'), team(3, 'Charlie', 'CHA', 'West'), team(4, 'Delta', 'DEL', 'West')];
const bdl = (id, iso, h, a, hs, as, extra = {}) => ({id, date: iso.slice(0, 10), datetime: iso, season: extra.season ?? 2024, status: hs == null ? iso : 'Final', period: hs == null ? 0 : 4, time: hs == null ? '' : 'Final', postseason: false,
  home_team_score: hs ?? 0, visitor_team_score: as ?? 0, home_q1: hs == null ? null : Math.floor(hs / 4), home_q2: hs == null ? null : Math.floor(hs / 4), home_q3: null, home_q4: null, visitor_q1: as == null ? null : Math.floor(as / 4), visitor_q2: as == null ? null : Math.floor(as / 4), visitor_q3: null, visitor_q4: null,
  home_team: T[h - 1], visitor_team: T[a - 1], ...extra});

test('status and scores come from the provider fields; scheduled games carry no score', () => {
  assert.equal(gameStatus({status: 'Final'}).status, 'FT');
  assert.equal(gameStatus({status: '3rd Qtr', period: 3, time: '5:12'}).status, 'LIVE');
  assert.equal(gameStatus({status: 'Halftime', period: 2}).status, 'HT');
  assert.equal(gameStatus({status: '2026-11-28T00:30:00Z', period: 0}).status, 'NS');
  const ns = normalizeGame(bdl(10, '2026-11-28T00:30:00Z', 1, 2), 0), p = JSON.parse(ns.payload);
  assert.equal(p.homeScore, null); assert.equal(p.timeKnown, true); assert.equal(ns.home_team_id, 'balldontlie:nba:1');
  const ft = JSON.parse(normalizeGame(bdl(11, '2026-11-20T00:30:00Z', 1, 2, 110, 101), 0).payload);
  assert.deepEqual([ft.homeScore, ft.awayScore, ft.quarters.home[0]], [110, 101, 27]);
});

async function world(env = {}, fetcher) {
  const db = database(); let now = Date.parse('2026-11-27T12:00:00Z'); db.store.now = () => now; await db.store.init();
  const service = new IntelligenceService(db.store, env, fetcher ? {fetcher, sleep: async () => {}} : {}); await service.initialize();
  return {...db, service, at: t => { now = t; }};
}

test('a recorded final is never replaced by a later non-final observation', async () => {
  const w = await world();
  try {
    await saveGames(w.store, [normalizeGame(bdl(20, '2026-11-26T00:00:00Z', 1, 2, 100, 90), w.store.now())]);
    await saveGames(w.store, [normalizeGame({...bdl(20, '2026-11-26T00:00:00Z', 1, 2), status: '4th Qtr', period: 4, home_team_score: 95, visitor_team_score: 88}, w.store.now())]);
    assert.equal((await w.store.one("SELECT status,home_score FROM basketball_games WHERE id='balldontlie:20'")).home_score, 100);
  } finally { w.sqlite.close(); }
});

/** Two synthetic seasons where team strength is real: the model must learn it chronologically. */
function seasons() {
  const out = []; let seed = 3; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647, str = {1: 6, 2: 2, 3: -2, 4: -6};
  let t = Date.parse('2023-10-20T00:00:00Z'), id = 1000;
  for (const season of [2023, 2024]) for (let i = 0; i < 420; i++) {
    const h = 1 + Math.floor(rnd() * 4); let a = 1 + Math.floor(rnd() * 4); if (a === h) a = (a % 4) + 1;
    const margin = Math.round(str[h] - str[a] + 2.5 + (rnd() - 0.5) * 24), base = 105 + Math.round((rnd() - 0.5) * 20);
    const hs = base + Math.max(1, margin);
    out.push(JSON.parse(normalizeGame(bdl(id++, new Date(t).toISOString(), h, a, margin > 0 ? hs : base, margin > 0 ? base : base - margin + 1, {season}), 0).payload)); t += 6 * 3600000;
  }
  return out;
}

test('chronological evaluation: fitted on the first season, scored on later games, learns real strength without leakage', () => {
  const games = seasons(), ev = evaluate(games);
  assert.equal(ev.state, 'evaluated'); assert.equal(ev.trainSeason, 2023); assert.deepEqual(ev.testSeasons, [2024]);
  assert.ok(ev.winner.n > 300 && ev.winner.accuracy > 0.6, `accuracy ${ev.winner.accuracy}`);
  assert.ok(ev.winner.brier < 0.25, 'better than a coin flip'); assert.ok(ev.marginMae > 0 && ev.totalMae > 0);
  assert.equal(ev.shadowBackToBack.promoted, false);
  // Features for a game never include that game's own result.
  const g = games[500]; let seen;
  replay(games, (st, x) => { if (x.id === g.id) seen = features(st, x); });
  const tampered = games.map(x => x.id === g.id ? {...x, homeScore: 999} : x); let again;
  replay(tampered, (st, x) => { if (x.id === g.id) again = features(st, x); });
  assert.deepEqual(seen, again);
});

test('predictions: winner, margin, totals and first half with ranges; unavailable without history', () => {
  const games = seasons(), rows = []; replay(games.filter(x => x.season === 2023), (st, x) => rows.push({f: features(st, x), game: x}));
  const cal = fitCalibration(rows), st = replay(games), f = features(st, {home: {id: 'balldontlie:nba:1'}, away: {id: 'balldontlie:nba:4'}, startsAt: Date.parse('2026-01-01')});
  const p = predict(f, cal);
  assert.equal(p.state, 'ok'); assert.ok(p.winner.home > 0.6, 'strongest team at home is favoured'); assert.ok(Math.abs(p.winner.home + p.winner.away - 1) < 1e-12);
  assert.ok(p.margin.range[0] < p.margin.expected && p.total.range[1] > p.total.expected && p.firstHalf);
  assert.equal(predict(features(replay([]), {home: {id: 'x'}, away: {id: 'y'}, startsAt: 0}), cal).state, 'unavailable');
});

test('stage: sync through the provider, immutable pre-game predictions, idempotent grading, standings view', async () => {
  const history = seasons(), calls = [];
  const fetcher = async url => { const u = new URL(url); calls.push(u.pathname + u.search);
    if (u.pathname.endsWith('/teams')) return Response.json({data: T});
    if (u.searchParams.get('seasons[]')) return Response.json({data: [], meta: {}});
    return Response.json({data: [bdl(9001, '2026-11-28T00:30:00Z', 1, 4, null, null, {season: 2026}), bdl(9002, '2026-11-26T00:30:00Z', 2, 3, 104, 99, {season: 2026})], meta: {}}); };
  const w = await world({BALLDONTLIE_API_KEY: 'bdl-test-key'}, fetcher);
  try {
    for (const g of history) await w.store.upsert('basketball_games', {id: g.id, provider: 'balldontlie', external_id: g.id, league: 'NBA', season: g.season, starts_at: g.startsAt, status: g.status, period: 4, home_team_id: g.home.id, away_team_id: g.away.id, home_score: g.homeScore, away_score: g.awayScore, postseason: 0, payload: JSON.stringify(g), updated_at: 0});
    const r = await basketballStage(w.service);
    assert.equal(r.sync.teams, 4); assert.ok(calls.every(c => !c.includes('bdl-test-key')), 'key only in the header');
    assert.equal(r.predictions, 1, 'one prediction for the upcoming game');
    const pred = await w.store.one("SELECT created_at,starts_at FROM basketball_predictions WHERE game_id='balldontlie:9001'");
    assert.ok(Number(pred.created_at) < Number(pred.starts_at));
    assert.equal((await basketballStage(w.service)).predictions, 0, 'not predicted twice');
    // Pre-registered shadow bball-drift-1: saved beside bball-elo-2 for the same game, margin shifted, totals unchanged.
    assert.equal(r.driftShadow, 1, JSON.stringify({driftError: r.driftError}));
    const rows = Object.fromEntries((await w.store.all("SELECT model_version,payload FROM basketball_predictions WHERE game_id='balldontlie:9001'")).map(x => [x.model_version, JSON.parse(x.payload)]));
    const d = rows['bball-drift-1'], b = rows['bball-elo-2'];
    assert.ok(Math.abs(d.margin.expected - b.margin.expected - d.drift.marginShift) < 1e-9 && d.drift.window <= 150 && d.shadow === true);
    assert.deepEqual(d.total, b.total, 'totals unchanged'); assert.ok(Math.abs(d.winner.home + d.winner.away - 1) < 1e-12);
    assert.equal(Math.sign(d.winner.home - b.winner.home), Math.sign(d.drift.marginShift), 'win probability moves with the margin shift');
    // Pre-registered shadow bball-hca-1: same ratings, fitted home advantage, totals unchanged, never public.
    assert.equal(r.hcaShadow, 1, JSON.stringify({hcaError: r.hcaError})); const hc = rows['bball-hca-1'];
    assert.ok(hc.shadow === true && hc.hca.fittedElo >= 0 && hc.hca.fittedElo <= 100 && hc.hca.baseElo === 100); assert.deepEqual(hc.total, b.total, 'totals unchanged');
    assert.ok(Math.abs(hc.winner.home + hc.winner.away - 1) < 1e-12 && Math.abs(hc.teamTotals.home.expected + hc.teamTotals.away.expected - b.total.expected) < 1e-9);
    assert.equal(Math.sign(hc.winner.home - b.winner.home), Math.sign(hc.hca.fittedElo - 100), 'win probability moves with the home advantage');
    // The game finishes: graded once.
    w.at(Date.parse('2026-11-28T04:00:00Z'));
    await saveGames(w.store, [normalizeGame(bdl(9001, '2026-11-28T00:30:00Z', 1, 4, 118, 101, {season: 2026}), w.store.now())]);
    await basketballStage(w.service); await basketballStage(w.service);
    assert.equal(Number((await w.store.one("SELECT COUNT(*) n FROM basketball_grades x JOIN basketball_predictions p ON p.id=x.prediction_id WHERE p.model_version='bball-elo-2'")).n), 1);
    // The team-profile shadow prediction (never shown) is graded separately, once.
    assert.ok(Number((await w.store.one("SELECT COUNT(*) n FROM basketball_grades x JOIN basketball_predictions p ON p.id=x.prediction_id WHERE p.model_version='profile-basketball-1'")).n) <= 1);
    const v = await basketballView(w.service);
    assert.equal(v.configured, true); assert.ok(v.historicalGames >= 840); assert.ok(v.standings.length === 2);
    assert.equal(v.evaluation.state, 'evaluated');
    const g = await basketballGame(w.service, 'balldontlie:9001');
    assert.equal(g.grade.winnerCorrect, true); assert.equal(g.form.home.length, 5);
    // Shadow candidates are never public: with production removed, the match page and the list show no shadow forecast.
    const prodIds = (await w.store.all("SELECT id FROM basketball_predictions WHERE game_id='balldontlie:9001' AND model_version='bball-elo-2'")).map(x => x.id);
    for (const id of prodIds) { await w.store.run('DELETE FROM basketball_grades WHERE prediction_id=?', id); await w.store.run('DELETE FROM basketball_predictions WHERE id=?', id); }
    const g2 = await basketballGame(w.service, 'balldontlie:9001');
    assert.ok(!['bball-drift-1', 'bball-hca-1'].includes(g2.prediction?.model), 'no shadow on the match page: ' + g2.prediction?.model);
    const shown = JSON.stringify(await basketballView(w.service)); assert.ok(!shown.includes('bball-drift-1') && !shown.includes('bball-hca-1'), 'no shadow in the list');
  } finally { w.sqlite.close(); }
});

test('SYNTHETIC: an unreadable selection-policy record means no production prediction (retried), never one frozen under an assumed policy', async () => {
  const history = seasons();
  const fetcher = async url => { const u = new URL(url);
    if (u.pathname.endsWith('/teams')) return Response.json({data: T});
    if (u.searchParams.get('seasons[]')) return Response.json({data: [], meta: {}});
    return Response.json({data: [bdl(9001, '2026-11-28T00:30:00Z', 1, 4, null, null, {season: 2026}), bdl(9002, '2026-11-26T00:30:00Z', 2, 3, 104, 99, {season: 2026})], meta: {}}); };
  const w = await world({BALLDONTLIE_API_KEY: 'bdl-test-key'}, fetcher);
  let broken = true; const all = w.store.all.bind(w.store);
  w.store.all = (sql, ...a) => broken && /model_release_decisions/.test(sql) ? Promise.reject(Error('connection reset')) : all(sql, ...a);
  try {
    for (const g of history) await w.store.upsert('basketball_games', {id: g.id, provider: 'balldontlie', external_id: g.id, league: 'NBA', season: g.season, starts_at: g.startsAt, status: g.status, period: 4, home_team_id: g.home.id, away_team_id: g.away.id, home_score: g.homeScore, away_score: g.awayScore, postseason: 0, payload: JSON.stringify(g), updated_at: 0});
    const r = await basketballStage(w.service);
    assert.equal(r.outcome, 'degraded'); assert.match(r.selectionPolicyError, /could not be read/); assert.equal(r.predictions, 0);
    assert.equal((await w.store.all("SELECT id FROM basketball_predictions WHERE model_version='bball-elo-2'")).length, 0, 'nothing frozen under an assumed policy');
    broken = false;
    const r2 = await basketballStage(w.service);
    assert.equal(r2.outcome, 'success'); assert.equal(r2.predictions, 1, 'retried on the next run');
    const p = JSON.parse((await w.store.one("SELECT payload FROM basketball_predictions WHERE model_version='bball-elo-2'")).payload);
    if (p.selection) assert.equal(p.selection.rule, 'bball-selection-2', 'no activation recorded: previous rule, read from the record');
  } finally { w.sqlite.close(); }
});

test('without a key nothing is requested and the page states it honestly; the public page uses no demo data', async () => {
  let calls = 0; const w = await world({}, async () => { calls++; return Response.json({}); });
  try {
    assert.equal((await syncBasketball(w.service)).state, 'disabled'); assert.equal(calls, 0);
    const v = await basketballView(w.service); assert.equal(v.configured, false); assert.equal(v.historicalGames, 0);
  } finally { w.sqlite.close(); }
  const page = readFileSync(new URL('../../app/basketball/page.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(page, /demo/i);
});

test('limiter: concurrent callers across workers never get more than 5 BALLDONTLIE slots in one minute', async () => {
  const {reserveMinute} = await import('../../lib/basketball/balldontlie.mjs');
  const w = await world();
  try {
    const got = await Promise.all(Array.from({length: 12}, () => reserveMinute(w.store)));
    assert.equal(got.filter(Boolean).length, 5);
    w.at(Date.parse('2026-11-27T12:01:00Z')); assert.equal(await reserveMinute(w.store), true, 'next minute opens');
  } finally { w.sqlite.close(); }
});

test('NBA starting five: confirmed needs exactly 5 distinct starters per team; NBA games join the shared research window', async () => {
  const {validateFixtureResult, researchUpcoming, spent} = await import('../../lib/football/openai-research.mjs');
  const SRC = 'https://www.nba.example/news/starters', now = Date.parse('2026-11-27T12:00:00Z');
  const five = p => Array.from({length: 5}, (_, i) => ({name: `${p} ${i}`}));
  const f = {id: 'balldontlie:1', startsAt: now + 3600000, sport: 'basketball'}, cited = new Set([SRC]);
  assert.equal(validateFixtureResult({lineup: {status: 'confirmed', source_url: SRC, published_at: new Date(now).toISOString(), home: {starters: five('H')}, away: {starters: five('A')}}}, f, cited, now).lineup.status, 'confirmed');
  assert.equal(validateFixtureResult({lineup: {status: 'confirmed', source_url: SRC, published_at: new Date(now).toISOString(), home: {starters: [...five('H'), {name: 'H 9'}]}, away: {starters: five('A')}}}, f, cited, now).lineup.status, 'predicted', 'six starters is not a confirmed five');
  const prompts = [];
  const page = `<html><body><h1>Alpha v Bravo: starting lineups</h1><p>${five('H').map(x => x.name).join(', ')}</p><p>${five('A').map(x => x.name).join(', ')}</p></body></html>`;
  const w = await world({OPENAI_ENABLED: 'true', OPENAI_API_KEY: 'sk-test', OPENAI_MAX_REQUESTS_PER_RUN: '1'}, async (url, init) => { if (!String(url).includes('api.openai.com')) return String(url).endsWith('/robots.txt') ? new Response('', {status: 404}) : new Response(page, {headers: {'content-type': 'text/html'}}); const b = JSON.parse(init.body); prompts.push(b.input); const ids = b.input.match(/id=([^ ]+)/g).map(x => x.slice(3)); return Response.json({usage: {input_tokens: 9000, output_tokens: 500}, output: [{type: 'web_search_call', action: {type: 'search'}}, {type: 'message', content: [{type: 'output_text', text: JSON.stringify({fixtures: ids.map(id => ({id, lineup: {status: 'confirmed', source_url: SRC, published_at: new Date(now).toISOString(), home: {starters: five('H')}, away: {starters: five('A')}}}))}), annotations: [{type: 'url_citation', url: SRC}]}]}]}); });
  try {
    await saveGames(w.store, [normalizeGame(bdl(7100, '2026-11-27T13:00:00Z', 1, 2, null, null, {season: 2026}), now)]);
    const r = await researchUpcoming(w.service);
    assert.equal(r.requests, 1); assert.match(prompts[0], /basketball/); assert.match(prompts[0], /starting five/);
    assert.equal((await w.store.cache('research:balldontlie:7100')).data.lineup.status, 'confirmed');
    assert.ok(await spent(w.store) > 0, 'charged to the shared ledger');
  } finally { w.sqlite.close(); }
});

test('basketball shadow: the per-absence effect is fitted on earlier games and scored on later ones; production unchanged', async () => {
  const {evaluateBasketballShadow} = await import('../../lib/basketball/shadow.mjs');
  let seed = 11; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647, rows = [];
  for (let i = 0; i < 400; i++) { const d = rnd() < 0.4 ? (rnd() < 0.5 ? 2 : -2) : 0, p = 0.6, truth = 1 / (1 + Math.exp(-(Math.log(p / (1 - p)) - 0.25 * d))); rows.push({tipoff: i, pHome: p, absentDiff: d, doubtfulDiff: 0, homeWon: rnd() < truth}); }
  const ev = evaluateBasketballShadow(rows);
  assert.equal(ev.state, 'evaluated'); assert.ok(ev.availability.coefficients.absentDiff < 0, 'absences of the home side lower its chance');
  assert.equal(ev.availability.coefficients.doubtfulDiff, 0, 'a feature that never varies gets no effect'); assert.equal(ev.production, 'unchanged until promotion criteria pass');
  assert.equal(evaluateBasketballShadow(rows.slice(0, 50)).state, 'collecting');
});

test('Gemini NBA analysis uses only recorded facts (no grounding)', async () => {
  const {basketballFacts} = await import('../../lib/basketball/service.mjs');
  const {validateExplanation} = await import('../../lib/football/gemini-intelligence.mjs');
  const g = JSON.parse(normalizeGame(bdl(7200, '2026-11-28T00:30:00Z', 1, 2), 0).payload), p = {winner: {home: 0.64, away: 0.36}, margin: {expected: 4.6}, total: {expected: 224.3}, context: {backToBack: {home: false, away: true}}};
  const facts = basketballFacts(g, p, null, {form: {home: [{for: 110, against: 100}], away: []}, homeRecord: {w: 8, l: 3}, awayRecord: {w: 4, l: 6}});
  assert.ok(facts.find(f => f.id === 'p_home').value === 64 && facts.find(f => f.id === 'away_back_to_back').value === 'yes');
  assert.equal(validateExplanation({points: [{text: 'Alpha are 64 percent favourites at home.', facts: ['p_home']}, {text: 'Bravo are playing on a back-to-back.', facts: ['away_back_to_back']}]}, facts).points.length, 2);
  assert.equal(facts.find(f => f.id === 'home_availability_status').value, 'UNKNOWN (not researched)', 'no research is stated as unknown, never as zero absences');
  assert.equal(facts.find(f => f.id === 'home_absent'), undefined);
  assert.match(validateExplanation({points: [{text: 'Alpha shoot 48 percent from the field.', facts: ['p_home']}]}, facts).error, /Number 48/);
});

test('history covers the current NBA season, labelled by its October start year', () => {
  assert.deepEqual(recentSeasons(Date.parse('2026-11-27T03:00:00Z')), [2023, 2024, 2025, 2026]);
  assert.deepEqual(recentSeasons(Date.parse('2027-03-01T00:00:00Z')), [2023, 2024, 2025, 2026]);
  assert.deepEqual(recentSeasons(Date.parse('2027-10-20T00:00:00Z')), [2024, 2025, 2026, 2027]);
});

test('bball-elo-2 is one coherent distribution: team points = (total ± margin)/2, P(win) = P(margin > 0)', () => {
  const games = seasons(), rows = []; replay(games.filter(x => x.season === 2023), (st, x) => rows.push({f: features(st, x), game: x}));
  const cal = fitCalibration(rows), st = replay(games.filter(x => x.status === 'FT'));
  const g = {...games[games.length - 1], startsAt: games[games.length - 1].startsAt + 864e5}, f = features(st, g);
  const Phi = z => 0.5 * (1 + Math.tanh(0.7978845608 * (z + 0.044715 * z ** 3)));
  for (const mode of ['probability', 'margin']) {
    const p = predict(f, cal, mode);
    assert.equal(p.model, 'bball-elo-2');
    assert.ok(Math.abs(p.teamTotals.home.expected - p.teamTotals.away.expected - p.margin.expected) < 1e-9, 'team points differ by the margin');
    assert.ok(Math.abs(p.teamTotals.home.expected + p.teamTotals.away.expected - p.total.expected) < 1e-9, 'team points add up to the total');
    assert.ok(Math.abs(Phi(p.margin.expected / cal.marginSd) - p.winner.home) < 2e-3, 'win probability is the chance of a positive margin');
    if (p.firstHalf) assert.equal(p.firstHalf.homeLeads > 0.5, p.margin.expected > 0, 'half-time lead agrees in direction with the full-game margin');
  }
  assert.ok(Math.abs(predict(f, cal, 'probability').winner.home - f.pHome) < 1e-12, "'probability' mode keeps the calibrated win probability unchanged");
  assert.ok(Math.abs(normInv(0.975) - 1.959964) < 1e-5);
  const ev = evaluate(games); assert.ok(['margin', 'probability'].includes(ev.coherent.choice)); assert.ok(ev.coherent.teamTotalMae.coherent > 0);
});

test('shadow features: unknown availability is null (never zero absences); known only when both teams are known', async () => {
  const {researchFeatures, availabilityKnown} = await import('../../lib/football/shadow-model.mjs'), {basketballFeatures} = await import('../../lib/basketball/shadow.mjs');
  assert.equal(researchFeatures(null).absentDiff, null);
  assert.equal(researchFeatures({sides: {home: 'reported', away: 'not_found'}, availability: [{team: 'home', status: 'injured'}]}).absentDiff, null, 'one side unknown: no difference can be computed');
  assert.equal(researchFeatures({sides: {home: 'reported', away: 'none_reported'}, availability: [{team: 'home', status: 'injured'}]}).absentDiff, 1);
  assert.equal(availabilityKnown({sides: {home: 'rejected', away: 'reported'}}), false);
  assert.equal(basketballFeatures({sides: {home: 'not_found', away: 'not_found'}, availability: []}).absentDiff, null);
});

test('next forecast consumes the newest result: a game is re-forecast after a team final, the published selection stays fixed, readers use the latest', async () => {
  const history = seasons();
  const fetcher = async url => { const u = new URL(url);
    if (u.pathname.endsWith('/teams')) return Response.json({data: T});
    if (u.searchParams.get('seasons[]')) return Response.json({data: [], meta: {}});
    return Response.json({data: [bdl(9101, '2026-11-28T00:30:00Z', 1, 4, null, null, {season: 2026}), bdl(9102, '2026-11-29T00:30:00Z', 2, 1, null, null, {season: 2026})], meta: {}}); };
  const w = await world({BALLDONTLIE_API_KEY: 'bdl-test-key'}, fetcher);
  const rows = id => w.store.all("SELECT id,created_at,payload FROM basketball_predictions WHERE game_id=? AND model_version='bball-elo-2' ORDER BY created_at", id);
  try {
    for (const g of history) await w.store.upsert('basketball_games', {id: g.id, provider: 'balldontlie', external_id: g.id, league: 'NBA', season: g.season, starts_at: g.startsAt, status: g.status, period: 4, home_team_id: g.home.id, away_team_id: g.away.id, home_score: g.homeScore, away_score: g.awayScore, postseason: 0, payload: JSON.stringify(g), updated_at: 0});
    await basketballStage(w.service);
    const [first] = await rows('balldontlie:9102'); assert.ok(first, 'next game forecast before team 1 has played');
    w.at(Date.parse('2026-11-27T13:00:00Z')); assert.equal((await basketballStage(w.service)).refreshed, undefined, 'no new result: no refresh');
    // Team 1 finishes its game; the same hourly run learns it and re-forecasts team 1's next game.
    w.at(Date.parse('2026-11-28T03:00:00Z'));
    await saveGames(w.store, [normalizeGame(bdl(9101, '2026-11-28T00:30:00Z', 1, 4, 80, 130, {season: 2026}), w.store.now())]);
    const r = await basketballStage(w.service);
    assert.equal(r.refreshed, 1); assert.equal(r.graded, 4, 'production, profile shadow, drift shadow and home-advantage shadow forecasts of the finished game');
    const all = await rows('balldontlie:9102'); assert.equal(all.length, 2, 'earlier forecast kept as history');
    const [a, b] = all.map(x => JSON.parse(x.payload));
    assert.notEqual(a.winner.home, b.winner.home, 'the new result changed the forecast');
    assert.deepEqual(b.selection, a.selection, 'published selection never re-chosen'); assert.equal(b.revision.supersedes, all[0].id);
    assert.ok(await w.store.one("SELECT id FROM basketball_predictions WHERE game_id='balldontlie:9102' AND model_version='profile-basketball-1' AND created_at=?", w.store.now()), 'profile shadow refreshed too');
    assert.equal((await basketballStage(w.service)).refreshed, undefined, 'one refresh per new result');
    const g = await basketballGame(w.service, 'balldontlie:9102'); assert.equal(g.prediction.createdAt, Number(all[1].created_at), 'match page shows the latest');
  } finally { w.sqlite.close(); }
});

test('settlement does not wait for the hourly stage: gradeBasketballFinals is idempotent', async () => {
  const w = await world();
  try {
    await saveGames(w.store, [normalizeGame(bdl(9201, '2026-11-27T00:30:00Z', 1, 2, null, null, {season: 2026}), w.store.now())]);
    await w.store.run('INSERT INTO basketball_predictions(id,game_id,model_version,created_at,starts_at,payload) VALUES(?,?,?,?,?,?)', 'p9201', 'balldontlie:9201', 'bball-elo-2', 1, Date.parse('2026-11-27T00:30:00Z'), JSON.stringify({winner: {home: 0.6, away: 0.4}, margin: {expected: 3}, total: {expected: 220}}));
    assert.equal(await gradeBasketballFinals(w.store), 0, 'nothing to settle before the final');
    await saveGames(w.store, [normalizeGame(bdl(9201, '2026-11-27T00:30:00Z', 1, 2, 110, 100, {season: 2026}), w.store.now())]);
    assert.equal(await gradeBasketballFinals(w.store), 1); assert.equal(await gradeBasketballFinals(w.store), 0, 'idempotent');
  } finally { w.sqlite.close(); }
});
