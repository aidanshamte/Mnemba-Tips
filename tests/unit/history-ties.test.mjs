// Deterministic history selection: the capture history must not depend on the order PostgreSQL returns claim rows.
// Tied finals of one match are chosen by explicit rules (exact kick-off, then corners/cards evidence, then first observed,
// then claim id), and the history order is kick-off then canonical id.
import test from 'node:test';
import assert from 'node:assert/strict';
import {IntelligenceService} from '../../lib/football/intelligence.mjs';
import {ModelLab, historyTieOrder, historyEvidence} from '../../lib/football/model-lab.mjs';

const T = Date.parse('2026-11-01T15:00:00Z'), AS_OF = Date.parse('2026-12-01T00:00:00Z');
const fixture = (id, provider, extra = {}) => ({id, provider, startsAt: T, status: 'FT', homeScore: 2, awayScore: 1, kickoffPrecision: 'instant',
  home: {id: `${provider}:h`, name: 'Home'}, away: {id: `${provider}:a`, name: 'Away'}, competition: {id: `${provider}:c`}, ...extra});
const claim = (id, knownAt, f) => ({id, entity_id: f.id, known_at: knownAt, training_allowed: 1, value_json: JSON.stringify(f)});
const STATS = {corners: {home: 6, away: 2}, cards: {home: {yellow: 1, red: 0}, away: {yellow: 3, red: 0}}};

function labFor(rows, identities) {
  const store = {
    now: () => AS_OF,
    async *iterate() { for (let i = 0; i < rows.length; i += 2) yield rows.slice(i, i + 2); },
    async all(sql) {
      if (/fixture_identities/.test(sql)) return identities.map(([fixture_id, canonical_id]) => ({fixture_id, canonical_id}));
      return [];
    },
  };
  const service = Object.create(IntelligenceService.prototype); service.store = store;
  return new ModelLab(service);
}
const permutations = a => a.length <= 1 ? [a] : a.flatMap((x, i) => permutations([...a.slice(0, i), ...a.slice(i + 1)]).map(p => [x, ...p]));

test('the record with corners and cards represents the match in every row order', async () => {
  const plain = fixture('livescore:1', 'livescore'), rich = fixture('fivedollar:1', 'fivedollar', STATS), late = fixture('openfootball:1', 'openfootball');
  const rows = [claim('c-plain', 100, plain), claim('c-rich', 300, rich), claim('c-late', 200, late)];
  const ids = [['livescore:1', 'm1'], ['fivedollar:1', 'm1'], ['openfootball:1', 'm1']];
  const seen = new Set();
  for (const order of permutations(rows)) {
    const memo = await labFor(order, ids).captureMemo(AS_OF);
    assert.equal(memo.history.length, 1);
    assert.equal(memo.history[0].id, 'fivedollar:1', 'complete corners/cards evidence wins the tie');
    assert.deepEqual(memo.history[0].corners, STATS.corners); assert.deepEqual(memo.history[0].cards, STATS.cards);
    seen.add(JSON.stringify(memo.history));
  }
  assert.equal(seen.size, 1, 'identical history for all 6 row orders');
});

test('equal evidence: the first-observed claim wins, then the claim id; an exact kick-off beats a date-only record', async () => {
  const a = fixture('livescore:2', 'livescore'), b = fixture('openligadb:2', 'openligadb'), dated = fixture('openfootball:2', 'openfootball', {...STATS, kickoffPrecision: 'date'});
  const ids = [['livescore:2', 'm2'], ['openligadb:2', 'm2'], ['openfootball:2', 'm2']];
  for (const order of permutations([claim('c-b', 50, b), claim('c-a', 80, a), claim('c-d', 10, dated)])) {
    const memo = await labFor(order, ids).captureMemo(AS_OF);
    assert.equal(memo.history[0].id, 'openligadb:2', 'earliest known_at among exact kick-offs; the date-only record never represents the match even with more evidence');
  }
  for (const order of permutations([claim('c-2', 50, a), claim('c-1', 50, b)])) {
    const memo = await labFor(order, ids).captureMemo(AS_OF);
    assert.equal(memo.history[0].id, 'openligadb:2', 'same known_at: lowest claim id');
  }
});

test('history order is kick-off then canonical id, whatever the storage order', async () => {
  const x = fixture('p:x', 'p', {startsAt: T + 3600000}), y = fixture('p:y', 'p'), z = fixture('p:z', 'p');
  const ids = [['p:x', 'm-a'], ['p:y', 'm-c'], ['p:z', 'm-b']];
  for (const order of permutations([claim('1', 1, x), claim('2', 2, y), claim('3', 3, z)])) {
    const memo = await labFor(order, ids).captureMemo(AS_OF);
    assert.deepEqual(memo.history.map(g => g.canonicalId), ['m-b', 'm-c', 'm-a']);
  }
});

test('tie comparator: evidence counts complete pairs only', () => {
  assert.equal(historyEvidence({corners: {home: 0, away: 0}, cards: {home: {yellow: 0}, away: {yellow: 0}}}), 2, 'zero is a value');
  assert.equal(historyEvidence({corners: {home: 3, away: null}}), 0, 'one side missing is not evidence');
  assert.ok(historyTieOrder({...STATS}, [9, 'z'], {}, [1, 'a']) < 0, 'evidence before earlier observation');
  assert.ok(historyTieOrder({}, [1, 'b'], {}, [1, 'a']) > 0, 'claim id last');
});
