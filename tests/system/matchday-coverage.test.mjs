// Matchday coverage: every visible fixture is listed with an honest analysis state, independent of prediction
// eligibility and of whether its league is on the priority list. Private competitions stay out of public lists.
import test from 'node:test';
import assert from 'node:assert/strict';
import {database, apiFixture} from '../football-db.mjs';
import {IntelligenceService} from '../../lib/football/intelligence.mjs';
import {normalizeFixture} from '../../lib/football/providers.mjs';
import {matchdayView} from '../../lib/football/recommendations.mjs';
import {computeAnalysisStates, classifyAnalysis} from '../../lib/football/analysis-states.mjs';

const KICKOFF = '2026-11-05T12:00:00Z';
async function world() {
  const db = database(); let now = Date.parse('2026-11-04T12:00:00Z'); db.store.now = () => now;
  await db.store.init(); const service = new IntelligenceService(db.store); await service.initialize();
  const past = [];
  const game = (id, home, away, day) => normalizeFixture('api-football', apiFixture(id, 'FT', `2026-10-${String(day).padStart(2, '0')}T15:00:00Z`, home, away));
  for (let i = 1; i <= 9; i++) past.push(game(1000 + i, 10, 100 + i, i), game(1100 + i, 20, 200 + i, i));   // 9 results each
  for (let i = 1; i <= 4; i++) past.push(game(1200 + i, 40, 300 + i, i + 10), game(1300 + i, 50, 400 + i, i + 10)); // 4 each
  await service.saveFixtures(past);
  const full = normalizeFixture('api-football', apiFixture(2001, 'NS', KICKOFF, 10, 20));
  const early = normalizeFixture('api-football', apiFixture(2002, 'NS', KICKOFF, 40, 50));
  const waiting = normalizeFixture('api-football', apiFixture(2003, 'NS', KICKOFF, 60, 70));
  const base = normalizeFixture('api-football', apiFixture(2004, 'NS', KICKOFF, 80, 90));
  const hidden = {...base, id: 'fivedollar:2004', provider: 'fivedollar', competition: {...base.competition, id: 'fivedollar:l77', provider: 'fivedollar', externalId: '77', name: 'Ghana Premier League', seasons: [{...base.competition.seasons[0], id: 'fivedollar:l77:2026', competitionId: 'fivedollar:l77'}]}, seasonId: 'fivedollar:l77:2026'};
  await service.saveFixtures([full, early, waiting, hidden]);
  return {...db, service, full, early, waiting, hidden, at: t => { now = Date.parse(t); }};
}
const params = () => new URLSearchParams({day: 'date', from: '2026-11-05', timezone: 'UTC'});

test('analysis states: full needs evidence, early estimates are labelled, missing evidence waits', () => {
  const f = {competition: {name: 'Eerste Divisie'}};
  const probs = [0.5, 0.3, 0.2];
  assert.equal(classifyAnalysis(f, {probabilities: probs, factors: {home: {games: 9, restDays: 7}, away: {games: 10, restDays: 7}}}, {}).state, 'full');
  assert.equal(classifyAnalysis(f, {probabilities: probs, factors: {home: {games: 4, restDays: 7}, away: {games: 9, restDays: 7}}}, {}).state, 'provisional');
  assert.equal(classifyAnalysis(f, {probabilities: probs, factors: {home: {games: 9, restDays: 7}, away: {games: 9, restDays: 7}}}, {reason: 'No validated model for this age/gender category; club-league parameters are not transferred.'}).state, 'provisional');
  assert.equal(classifyAnalysis(f, {reason: 'Three recorded results per team are needed for a supported projection.'}, {}).state, 'waiting');
  assert.equal(classifyAnalysis(f, {probabilities: [0.9, 0.9, 0.2], factors: {home: {games: 9}, away: {games: 9}}}, {}).state, 'waiting', 'invalid probabilities are never shown');
  const w = classifyAnalysis(f, {}, {});
  assert.equal(w.reason, 'Analysis is waiting for enough verified data.'); assert.equal(w.main, null); assert.equal(w.recommendation, null);
});

test('every visible fixture is listed with its analysis state; private competitions are hidden; picks are a stricter subset', async () => {
  const w = await world();
  try {
    const before = await matchdayView(w.service, params());
    assert.equal(before.count, 3, 'visible before any analysis is computed');
    assert.ok(!before.fixtures.some(f => f.id === w.hidden.id), 'unmapped licensed-provider league stays private');
    await w.service.store.run("DELETE FROM football_cache WHERE id LIKE 'matchday:%'");
    const run = await w.service.sync('analysis-states');
    assert.equal(run.considered, 3); assert.equal(run.computed, 3);
    assert.deepEqual([run.full, run.provisional, run.waiting], [1, 1, 1]);
    const view = await matchdayView(w.service, params());
    assert.equal(view.count, 3, 'visibility does not depend on prediction eligibility');
    assert.deepEqual(view.analysis, {full: 1, provisional: 1, waiting: 1, pending: 0});
    const state = id => view.fixtures.find(f => f.id === id).analysisState.state;
    assert.deepEqual([state(w.full.id), state(w.early.id), state(w.waiting.id)], ['full', 'provisional', 'waiting']);
    assert.ok(view.picks.every(p => state(p.fixture.id) === 'full'), 'top picks come only from full analyses');
    assert.ok(view.picks.length <= 5);
  } finally { w.sqlite.close(); }
});

test('the analysis stage is time-boxed and resumes stalest-first without repeating fresh work', async () => {
  const w = await world();
  try {
    const stopped = await computeAnalysisStates(w.service, {stopAt: w.store.now()});
    assert.equal(stopped.computed, 0); assert.equal(stopped.stoppedEarly, true);
    const first = await computeAnalysisStates(w.service, {});
    assert.equal(first.computed, 4, 'without a visibility filter every not-started fixture is considered');
    const second = await computeAnalysisStates(w.service, {});
    assert.equal(second.computed, 0); assert.equal(second.fresh, 4, 'fresh states are not recomputed');
    const stage = await w.service.sync('analysis-states');
    assert.equal(stage.outcome, 'success');
  } finally { w.sqlite.close(); }
});

test('the matchday view reads only the rows it needs (no whole-table reads of identities, aliases or cache)', async () => {
  const w = await world();
  try {
    await w.service.sync('analysis-states');
    const seen = [], all = w.store.all.bind(w.store);
    w.store.all = (sql, ...args) => { seen.push(String(sql).replace(/\s+/g, ' ').trim()); return all(sql, ...args); };
    await matchdayView(w.service, params());
    for (const sql of seen) {
      assert.ok(!/^SELECT [^]*FROM football_cache$/i.test(sql), sql);
      assert.ok(!/^SELECT fixture_id,canonical_id FROM fixture_identities$/i.test(sql), sql);
      assert.ok(!/^SELECT provider_id,canonical_id FROM entity_aliases$/i.test(sql), sql);
      if (/FROM football_cache/i.test(sql)) assert.match(sql, /WHERE id(=| IN)/i);
    }
  } finally { w.sqlite.close(); }
});

test('a past kickoff still marked not-started is not counted as awaiting analysis', async () => {
  const w = await world();
  try {
    await w.service.sync('analysis-states');
    w.at('2026-11-05T12:30:00Z');                         // kickoff passed; providers have not updated the status yet
    await w.service.store.run("DELETE FROM football_cache WHERE id LIKE 'matchday:%'");
    const view = await matchdayView(w.service, params());
    assert.equal(view.count, 3, 'still listed');
    assert.equal(view.analysis.pending, 0, 'no unclearable analysis backlog');
  } finally { w.sqlite.close(); }
});

test('full analyses get an immutable tracked forecast without waiting for the daily batch; repeated runs add none', async () => {
  const w = await world();
  try {
    const before = Number((await w.store.one('SELECT COUNT(*) n FROM analysis_forecasts WHERE fixture_id=?', w.full.id)).n);
    const r = await computeAnalysisStates(w.service, {});
    const rows = await w.store.all('SELECT id,as_of,kickoff_at,model_version,payload FROM analysis_forecasts WHERE fixture_id=?', w.full.id);
    assert.ok(rows.length > before, `captured: ${JSON.stringify(r)}`);
    for (const f of rows) { assert.ok(Number(f.as_of) < Number(f.kickoff_at), 'saved before kickoff'); assert.ok(f.model_version); }
    assert.equal(Number((await w.store.one('SELECT COUNT(*) n FROM analysis_forecasts WHERE fixture_id IN (?,?)', w.early.id, w.waiting.id)).n), 0, 'no tracked forecast without full evidence');
    const again = await computeAnalysisStates(w.service, {});
    assert.equal(again.captured, 0, 'idempotent');
    assert.deepEqual(await w.store.all('SELECT id,as_of,kickoff_at,model_version,payload FROM analysis_forecasts WHERE fixture_id=?', w.full.id), rows, 'forecasts never rewritten');
  } finally { w.sqlite.close(); }
});

// 2026-12-03: rows showed nothing for 57 of 83 listed matches although 42 had saved forecasts (rows only read the hourly
// state cache). Cards now come from the stored forecasts; a newly saved forecast is listed once the 60 s cache turns over.
test('match cards: saved forecasts are listed with zero qualifying picks; declined and unprocessed matches say why', async () => {
  const w = await world();
  try {
    const {ModelLab} = await import('../../lib/football/model-lab.mjs');
    const first = await matchdayView(w.service, params()), card = (v, f) => v.fixtures.find(x => x.id === f.id).card;
    assert.equal(card(first, w.full).status, 'awaiting', 'listed before any processing, with its status');
    assert.equal(first.summary.cards.matches, 3);
    assert.equal((await new ModelLab(w.service).capture(w.full)).state, 'captured');
    w.at('2026-11-04T12:01:30Z'); // cache (60 s) expired: no hourly run needed
    const next = await matchdayView(w.service, params()), c = card(next, w.full);
    assert.equal(c.status, 'analysed'); assert.ok(c.pick?.label && c.pick.probability > 0 && c.pick.probability < 1, JSON.stringify(c));
    assert.ok(c.reasons.length >= 1 && c.reasons.length <= 2 && c.limitation && c.validation);
    assert.equal(c.qualified, false, 'never shown as validated without a qualifying record');
    assert.equal(next.picks.length, 0, 'zero qualifying picks ...'); assert.equal(next.count, 3, '... still every match listed');
    assert.equal(next.summary.cards.analysed, 1);
    await w.service.sync('analysis-states'); w.at('2026-11-04T12:03:00Z');
    const later = await matchdayView(w.service, params());
    assert.equal(card(later, w.waiting).status, 'missing'); assert.match(card(later, w.waiting).reason, /earlier|data/i);
    const counts = later.summary.cards; assert.equal(counts.matches, counts.analysed + counts.awaiting + counts.missing + counts.unconfirmed + counts.none, 'exclusive categories add up to the match count');
    // Finished: the pre-match card stays, with its result; it is never re-chosen after kickoff.
    w.at('2026-11-05T15:00:00Z'); await w.service.saveFixtures([{...w.full, status: 'FT', homeScore: 2, awayScore: 0}]);
    const done = card(await matchdayView(w.service, params()), w.full);
    assert.equal(done.status, 'analysed'); assert.deepEqual(done.pick, c.pick); assert.ok(['won', 'lost', 'push'].includes(done.result), JSON.stringify(done));
  } finally { w.sqlite.close(); }
});

test('an unlinked second listing of an analysed match is flagged (not merged) and not counted as another match', async () => {
  const w = await world();
  try {
    const {ModelLab} = await import('../../lib/football/model-lab.mjs'), {matchCards, cardCounts} = await import('../../lib/football/match-cards.mjs');
    assert.equal((await new ModelLab(w.service).capture(w.full)).state, 'captured');
    const dup = {...w.full, id: 'fivedollar:9001', provider: 'fivedollar', externalId: '9001'}, list = [w.full, dup, w.waiting];
    const cards = await matchCards(w.store, list, {sameMatch: (a, b) => a.id === dup.id && b.id === w.full.id});
    assert.equal(cards.get(w.full.id).status, 'analysed'); assert.equal(cards.get(dup.id).status, 'duplicate'); assert.equal(cards.get(dup.id).duplicateOf, w.full.id);
    const c = cardCounts(list, cards); assert.equal(c.matches, 2); assert.equal(c.duplicate, 1);
    assert.equal((await matchCards(w.store, list)).get(dup.id).status, 'awaiting', 'without a strict same-match signal nothing is flagged');
  } finally { w.sqlite.close(); }
});
