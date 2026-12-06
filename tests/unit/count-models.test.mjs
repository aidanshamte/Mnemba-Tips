import test from 'node:test';
import assert from 'node:assert/strict';
import {baseRate, candidate, familyMarkets, metrics, pairedDifference, priorFor, scoreModels, specialNb, tune} from '../../lib/football/count-models.mjs';
import {specialMarkets} from '../../lib/football/special-markets.mjs';

// A small deterministic league: 10 teams, double round robin per "season" block, counts from a seeded generator.
function league(rounds = 4, seed = 3) {
  let s = seed; const rnd = () => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0) / 4294967296);
  const pois = mu => { let k = 0, p = Math.exp(-mu), c = p; const u = rnd(); while (u > c && k < 40) { k++; p *= mu / k; c += p; } return k; };
  const teams = Array.from({length: 10}, (_, i) => `t${i}`), strength = teams.map((_, i) => 0.7 + i * 0.06), out = [];
  let at = Date.parse('2025-08-15T15:00:00Z');
  for (let r = 0; r < rounds * 9; r++) for (let i = 0; i < 5; i++) {
    const h = (i + r) % 10, a = (9 - i + r * 3) % 10; if (h === a) continue;
    const xh = 1.4 * strength[h] / strength[a], xa = 1.1 * strength[a] / strength[h];
    out.push({id: `m${out.length}`, at: at += 3600000, home: teams[h], away: teams[a], c: {goals: [pois(xh), pois(xa)], xg: [xh, xa], corners: [pois(5.5 * strength[h]), pois(4.5 * strength[a])], shots: [pois(13), pois(11)], sot: [pois(4.5), pois(3.8)], fouls: [pois(11), pois(11.5)]}});
  }
  return out;
}

test('predictions use only earlier matches: changing the match itself or any later match changes nothing', () => {
  const L = league(), m = L[150];
  const before = {cand: candidate(priorFor(L, m, 'corners'), m, 'corners'), special: specialNb(priorFor(L, m, 'corners'), m, 'corners'), base: baseRate(priorFor(L, m, 'corners'), m, 'corners'), goals: candidate(priorFor(L, m, 'goals'), m, 'goals', {signal: 'xg'})};
  const altered = L.map((g, i) => i >= 150 ? {...g, c: {...g.c, corners: [30, 30], goals: [9, 9], xg: [5, 5]}} : g);
  const m2 = altered[150];
  assert.deepEqual(candidate(priorFor(altered, m2, 'corners'), m2, 'corners'), before.cand);
  assert.deepEqual(specialNb(priorFor(altered, m2, 'corners'), m2, 'corners'), before.special);
  assert.deepEqual(baseRate(priorFor(altered, m2, 'corners'), m2, 'corners'), before.base);
  assert.deepEqual(candidate(priorFor(altered, m2, 'goals'), m2, 'goals', {signal: 'xg'}), before.goals, 'own xG is never an input');
  assert.ok(priorFor(L, m, 'corners').every(g => g.at < m.at));
});

test('the special-nb-1 baseline is the production method itself', () => {
  const L = league(6), m = L[200], prior = priorFor(L, m, 'corners');
  const prod = specialMarkets({home: {id: m.home, name: m.home}, away: {id: m.away, name: m.away}, startsAt: m.at}, prior.map(x => ({startsAt: x.at, status: 'FT', home: {id: x.home}, away: {id: x.away}, corners: {home: x.c.corners[0], away: x.c.corners[1]}})), m.at).corners;
  const ours = specialNb(prior, m, 'corners');
  for (const t of prod.totals) assert.ok(Math.abs(ours[`total>${t.line}`] - t.over) < 1e-12, `line ${t.line}`);
  for (const t of prod.home) assert.ok(Math.abs(ours[`home>${t.line}`] - t.over) < 1e-12);
});

test('every model is scored on the same matches; tuning never looks at the held-out block', () => {
  const L = league(6);
  const rows = scoreModels(L, 'corners', {base: baseRate, special: specialNb, cand: candidate}, {from: 100, to: 200});
  assert.ok(rows.length > 50 && rows.every(r => r.preds.base && r.preds.special && r.preds.cand));
  const a = metrics(rows, 'cand'), b = metrics(rows, 'base');
  assert.equal(a.n, b.n); assert.equal(Object.keys(a.byLine).length, familyMarkets('corners').length);
  const d = pairedDifference(a, b); assert.ok(d.lo <= d.mean && d.mean <= d.hi); assert.deepEqual(pairedDifference(a, b), d, 'seeded');
  const chosen = tune(L, 'corners', {from: 100, to: 200});
  const scrambled = L.map((g, i) => i >= 200 ? {...g, c: {...g.c, corners: [0, 25]}} : g);
  assert.deepEqual(tune(scrambled, 'corners', {from: 100, to: 200}).cfg, chosen.cfg);
});

test('goals markets include Over 0.5 lines; probabilities are monotone in the line', () => {
  const L = league(6), m = L[180], p = candidate(priorFor(L, m, 'goals'), m, 'goals');
  assert.ok('total>0.5' in p && 'home>0.5' in p && 'away>0.5' in p);
  const t = [0.5, 1.5, 2.5, 3.5, 4.5].map(x => p[`total>${x}`]);
  assert.ok(t.every((x, i) => i === 0 || x <= t[i - 1]));
});
