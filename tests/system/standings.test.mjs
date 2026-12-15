import test from 'node:test';
import assert from 'node:assert/strict';
import {currentSeasonFixtures, deriveTable, uniqueMatches} from '../../lib/football/consumer.mjs';
import {standingsQueue} from '../../lib/football/fivedollar.mjs';

const DAY = 86400000, T0 = Date.UTC(2025, 7, 15);
const team = n => ({id: `t:${n}`, name: n});
const match = (day, h, a, hs = 1, as = 0, status = 'FT') => ({id: `${day}-${h}-${a}`, startsAt: T0 + day * DAY, home: team(h), away: team(a), homeScore: hs, awayScore: as, status});
const round = (day, clubs) => { const out = []; for (let i = 0; i < clubs.length; i += 2) out.push(match(day, clubs[i], clubs[i + 1])); return out; };
const OLD = ['A', 'B', 'C', 'D'], NEW = ['A', 'B', 'C', 'E']; // D relegated, E promoted

test('the current season starts after the summer gap when the clubs change; earlier seasons are excluded', () => {
  const last = [0, 7, 14, 21].flatMap(d => round(d, OLD)), now = [330, 337, 344].flatMap(d => round(d, NEW));
  const cur = currentSeasonFixtures([...last, ...now], T0 + 350 * DAY);
  assert.equal(cur.length, now.length);
  const table = deriveTable(cur, T0 + 350 * DAY);
  assert.deepEqual(table.map(r => r.team.name).sort(), NEW.slice().sort());
  assert.ok(table.every(r => r.played === 3));
});

test('a winter break with the same clubs stays inside the season', () => {
  const autumn = [0, 7, 14].flatMap(d => round(d, OLD)), spring = [90, 97].flatMap(d => round(d, OLD));
  assert.equal(currentSeasonFixtures([...autumn, ...spring], T0 + 100 * DAY).length, autumn.length + spring.length);
});

test('a published calendar for a season that has not started is not the current season', () => {
  const played = [0, 7].flatMap(d => round(d, OLD)), next = [300].flatMap(d => round(d, NEW).map(f => ({...f, status: 'NS', homeScore: null, awayScore: null})));
  assert.equal(currentSeasonFixtures([...played, ...next], T0 + 30 * DAY).length, played.length);
});

test('one row per club when providers use different ids for the same club', () => {
  const a = match(0, 'Barcelona', 'Sevilla', 2, 0), b = {...match(7, 'Getafe', 'Barcelona', 0, 3), away: {id: 'other:barca', name: 'Barcelona'}};
  const key = t => t.name, table = deriveTable([a, b], T0 + 30 * DAY, null, key), barca = table.find(r => r.team.name === 'Barcelona');
  assert.equal(table.length, 3); assert.equal(barca.played, 2); assert.equal(barca.points, 6);
});

test('standings refresh order: a result since the last table first, then never fetched, then stale; fresh tables wait', async () => {
  const now = Date.UTC(2026, 11, 15, 12), H = 3600000;
  const catalog = new Map([1, 2, 3, 4, 5].map(id => [id, {id, has_standings: id !== 5}]));
  const finished = [{competition_id: 'fivedollar:l1', last: now - 5 * H}, {competition_id: 'fivedollar:l2', last: now - 30 * H}, {competition_id: 'fivedollar:l3', last: now - 40 * H}, {competition_id: 'fivedollar:l4', last: now - 50 * H}, {competition_id: 'fivedollar:l5', last: now - H}];
  const tables = [
    {season_id: 'fivedollar:l1:26/27', payload: JSON.stringify({retrievedAt: now - 10 * H})}, // result after retrieval -> 0
    {season_id: 'fivedollar:l3:2026', payload: JSON.stringify({retrievedAt: now - 30 * H})}, // stale -> 2
    {season_id: 'fivedollar:l4:2026', payload: JSON.stringify({retrievedAt: now - 2 * H})}, // fresh, no new result -> skipped
  ];
  const s = {now: () => now, all: async sql => sql.includes('FROM fixtures') ? finished : tables, cache: async () => null};
  const q = await standingsQueue(s, catalog, now);
  assert.deepEqual(q.map(x => [x.league.id, x.priority]), [[1, 0], [2, 1], [3, 2]]);
});

test('a match held by two providers counts once in the table; the finished record is kept', () => {
  const a = match(0, 'Deportivo', 'Malaga', 2, 1), b = {...match(0, 'Deportivo', 'Malaga', null, null, 'NS'), id: 'other'}, c = match(7, 'Malaga', 'Deportivo', 0, 0);
  const u = uniqueMatches([b, a, c], t => t.name);
  assert.equal(u.length, 2); assert.equal(u[0].status, 'FT');
  assert.equal(deriveTable(u, T0 + 30 * DAY, null, t => t.name).find(r => r.team.name === 'Deportivo').played, 2);
});
