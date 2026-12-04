import test from 'node:test';
import assert from 'node:assert/strict';
import {footballSlides, basketballSlides, orderSlides} from '../../lib/showcase-slides.mjs';

const T = Date.UTC(2026, 11, 4, 12);
const fx = (n, card, extra = {}) => ({id: `p:${n}`, status: 'NS', startsAt: T + n * 60000, home: {id: `h${n}`, name: `Home ${n}`}, away: {id: `a${n}`, name: `Away ${n}`}, competition: {id: 'c', name: 'League'}, card, ...extra});
const analysed = (label, p, strength = 'preference', qualified = false) => ({status: 'analysed', pick: {label, probability: p, strength}, qualified});

test('every listed football match is a slide (no five-match cap); duplicate listings are not extra slides', () => {
  const fixtures = [...Array.from({length: 9}, (_, i) => fx(i, analysed(`Pick ${i}`, 0.6))), fx(20, {status: 'duplicate', duplicateOf: 'p:1'}), fx(21, {status: 'missing', reason: 'Only 1 earlier recorded match.'})];
  const s = orderSlides(footballSlides(fixtures));
  assert.equal(s.length, 10);
  assert.ok(!s.some(x => x.id === 'p:20'));
  const missing = s.find(x => x.id === 'p:21');
  assert.equal(missing.pick, null); assert.equal(missing.noPick.title, 'Not enough data'); assert.match(missing.noPick.reason, /Only 1/);
  assert.equal(s.at(-1).id, 'p:21', 'matches without analysis come after analysed ones');
  assert.equal(s[0].href, '/football/match/p%3A0');
});

test('zero qualifying picks still gives analysed slides, never relabelled as qualifying', () => {
  const s = orderSlides(footballSlides([fx(1, analysed('Home 1 to win', 0.45, 'lean')), fx(2, analysed('Over 2.5 goals', 0.7))]));
  assert.equal(s.length, 2);
  assert.ok(s.every(x => x.pick && x.pick.qualified === false));
  assert.deepEqual(s.map(x => x.pick.strength), ['preference', 'lean'], 'preferences before leans');
});

test('qualifying picks first; finished matches keep their pre-match pick and result', () => {
  const s = orderSlides(footballSlides([fx(1, analysed('A', 0.6)), fx(2, {...analysed('B', 0.7, 'preference', true)}), fx(3, {...analysed('C', 0.8), result: 'won'}, {status: 'FT', homeScore: 2, awayScore: 0})]));
  assert.deepEqual(s.map(x => x.pick.label), ['B', 'A', 'C']);
  assert.equal(s[2].pick.result, 'won'); assert.equal(s[2].phase, 'finished'); assert.equal(s[2].homeScore, 2);
});

test('basketball slides: recorded selection, leading estimate, missing forecast; combined list mixes sports', () => {
  const g = (id, extra) => ({id, startsAt: T, status: 'NS', phase: 'upcoming', home: {id: 'h', name: 'Heat', abbreviation: 'MIA'}, away: {id: 'a', name: 'Wizards', abbreviation: 'WAS'}, homeScore: null, awayScore: null, ...extra});
  const b = basketballSlides([
    g('q', {prediction: {home: 0.7, selection: {state: 'qualifying', pick: {label: 'Heat -4.5', probability: 0.62}}}}),
    g('e', {prediction: {home: 0.3, selection: null}}),
    g('n', {prediction: null, limitation: 'Not enough recorded games for both teams'}),
  ]);
  assert.equal(b[0].pick.qualified, true); assert.equal(b[0].pick.label, 'Heat -4.5');
  assert.deepEqual([b[1].pick.label, b[1].pick.strength, b[1].pick.qualified], ['Wizards to win', 'lean', false]);
  assert.equal(b[1].pick.probability, 0.7);
  assert.equal(b[2].pick, null); assert.match(b[2].noPick.reason, /Not enough recorded games/);
  assert.equal(b[0].href, '/basketball/game/q');
  const all = orderSlides([...footballSlides([fx(1, analysed('A', 0.6))]), ...b]);
  assert.deepEqual(all.map(x => x.key), ['b:q', 'f:p:1', 'b:e', 'b:n']);
});

test('finished basketball game without a recorded selection is graded on the winner only', () => {
  const [s] = basketballSlides([{id: 'f', startsAt: T, status: 'FT', phase: 'finished', home: {name: 'A'}, away: {name: 'B'}, homeScore: 100, awayScore: 90, prediction: {home: 0.6, selection: null}, result: {winnerCorrect: true, selection: null}}]);
  assert.equal(s.pick.result, 'won'); assert.equal(s.pick.label, 'A to win');
});
