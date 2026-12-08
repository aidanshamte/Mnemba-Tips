// Visual digest email: numbers from the snapshot, representative previews, Gmail clipping budget, logo fallbacks,
// no tracking or scripts, accurate plain text.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {renderDigest, previewRows, humanDate} from '../../lib/football/digest-email.mjs';

const row = (i, outcome, extra = {}) => ({sport: 'football', league: i % 3 ? 'Premier League' : 'Serie A', home: `Home ${i}`, away: `Away ${i}`, kickoff: Date.parse('2026-11-30T15:00:00Z'), selection: 'Over 1.5 goals', market: 'goals over 1.5', probability: 0.72, publishedAt: Date.parse('2026-11-30T08:00:00Z'), ruleVersion: 'matchday-preference-2', final: outcome === 'pending' ? null : '2-1', outcome, matchId: `m${i}`, ...extra});
const digest = (rows, over = {}) => {
  const count = k => rows.filter(r => r.outcome === k).length, correct = count('correct'), incorrect = count('incorrect');
  return {date: '2026-11-30', timezone: 'America/New_York#test', cutoff: 0, rows, leagues: [{key: 'Premier League', decisive: 12, correct: 8, hitRate: 8 / 12, status: 'insufficient evidence'}], markets: [], late: [], basketball: {predictions: 0, correct: 0, incorrect: 0, pending: 0}, improvement: {verdict: 'Log loss deteriorated by 0.071 (more than 2 standard errors).'}, notes: ['Hit rate = correct / (correct + incorrect).'],
    overview: {distinctMatches: 94, matchesWithForecast: 33, matchesWithPrimaryPick: rows.length, abstentions: 0, missingForecasts: 61, correct, incorrect, push: count('push'), void: count('void'), pending: count('pending'), unresolved: 0, excluded: count('excluded'), decisive: correct + incorrect, hitRate: correct + incorrect ? correct / (correct + incorrect) : null}, ...over};
};

test('headline numbers, denominator, coverage and an unfavourable model check all appear as real text', () => {
  const d = digest([row(1, 'correct'), row(2, 'incorrect'), row(3, 'pending'), row(4, 'void'), row(5, 'excluded')]);
  const m = renderDigest(d, {test: true, link: 'https://example.com/r', unsubscribeUrl: 'https://example.com/u'});
  assert.match(m.html, />1<\/div>/); assert.match(m.html, /1 of 2 decisive/); assert.match(m.html, /33 with a forecast/); assert.match(m.html, /61 without/);
  assert.match(m.html, /Void: 1 · Excluded: 1/); assert.match(m.html, /not counted in the hit rate/);
  assert.match(m.html, /deteriorated/, 'an unfavourable result is not hidden');
  assert.match(m.html, /TEST MESSAGE/); assert.doesNotMatch(m.html + m.text, /#test/, 'internal label never shown');
  assert.match(m.html, /New York time \(ET\)/); assert.match(m.html, /Monday, 30 November 2026/);
  assert.match(m.html, /View full report/); assert.match(m.html, /Stop these daily reports/);
  assert.doesNotMatch(m.html, /<script|@import|fonts\.googleapis|utm_|bit\.ly|tinyurl/i, 'no scripts, web fonts, tracking or shorteners');
  assert.doesNotMatch(m.html + m.text, /guarantee|profit|win big/i);
  for (const s of ['Correct', 'Incorrect', 'Pending', 'Void', 'Excluded']) assert.match(m.html, new RegExp(`> ?${s}<|</span> ${s}<`), `${s} label in words, not colour alone`);
  assert.match(m.text, /Correct: 1 {3}Incorrect: 1 {3}Pending: 1/); assert.match(m.text, /Hit rate: 50% \(1 of 2 decisive picks\)/);
});

test('verified logos use HTTPS with dimensions and alt text; missing or non-HTTPS logos fall back to initials', () => {
  const d = digest([row(1, 'correct', {home: 'Borussia Mönchengladbach Football Club Extremely Long Name'}), row(2, 'incorrect')]);
  const m = renderDigest(d, {logos: {m1: {home: 'https://cdn.example.com/a.png', away: 'http://insecure.example.com/b.png', competition: null}}});
  assert.match(m.html, /<img src="https:\/\/cdn\.example\.com\/a\.png" width="20" height="20" alt="Borussia Mönchengladbach Football Club Extremely Long Name"/);
  assert.doesNotMatch(m.html, /insecure\.example\.com/, 'non-HTTPS logo never embedded');
  assert.match(m.html, />A2<\/span>|>A<\/span>/, 'initials fallback');
  assert.match(m.html, /\/brand\/mnemba-tips-emblem-128\.png" width="40" height="40" alt="Mnemba Tips"/);
});

test('empty report renders a clear empty state', () => {
  const m = renderDigest(digest([]));
  assert.match(m.html, /No published primary picks for this day/); assert.match(m.html, /none yet/); assert.match(m.text, /PICKS \(0\)/);
});

test('large report: representative preview (losses included), totals for the whole cohort, under the Gmail clipping limit', () => {
  const rows = Array.from({length: 400}, (_, i) => row(i, i % 5 === 0 ? 'incorrect' : i % 17 === 0 ? 'pending' : i % 29 === 0 ? 'void' : 'correct', {home: `Very Long Home Team Name Number ${i}`, away: `Very Long Away Team Name Number ${i}`}));
  const d = digest(rows), m = renderDigest(d);
  assert.ok(Buffer.byteLength(m.html) < 102 * 1024, `html ${Buffer.byteLength(m.html)} bytes`);
  assert.ok(m.shown < 400 && m.shown >= 6);
  const shown = previewRows(rows, m.shown), kinds = new Set(shown.map(r => r.outcome));
  for (const k of ['correct', 'incorrect', 'pending', 'void']) assert.ok(kinds.has(k), `${k} represented`);
  assert.match(m.html, new RegExp(`Showing ${m.shown} of 400`)); assert.match(m.html, new RegExp(`${d.overview.correct} of ${d.overview.decisive} decisive`));
  assert.match(m.text, new RegExp(`showing ${m.shown} of 400`));
});

test('a day with every outcome and oversized sections renders promptly (production 2026-12-07: endless shrink loop)', () => {
  // Seven outcome groups keep previews at 7+ rows; sections without a preview cap keep the HTML over budget.
  const outcomes = ['correct', 'incorrect', 'pending', 'void', 'push', 'excluded', 'unresolved'];
  const code = `
    import {renderDigest} from ${JSON.stringify(new URL('../../lib/football/digest-email.mjs', import.meta.url).href)};
    const outcomes = ${JSON.stringify(outcomes)};
    const row = i => ({sport: 'football', league: 'L' + (i % 9), home: 'Home team ' + i, away: 'Away team ' + i, kickoff: 0, selection: 'Over 1.5 goals', probability: 0.7, final: '1-0', outcome: outcomes[i % 7], matchId: 'm' + i});
    const rows = Array.from({length: 700}, (_, i) => row(i));
    const d = {date: '2026-12-06', timezone: 'America/New_York', rows, late: rows.slice(0, 300), experimentalRows: rows.slice(0, 300), markets: [], leagues: [], basketball: {}, improvement: {verdict: 'n/a'}, notes: [],
      shown: {football: {rows, matches: 700, shown: 700, withSavedForecast: 700, preference: 700, lean: 0, correct: 100, incorrect: 100, pending: 100, push: 100, void: 100, excluded: 100, unresolved: 100, decisive: 200, hitRate: 0.5, withoutEstimate: {}},
        basketball: {rows: [], matches: 0, shown: 0, withSavedForecast: 0, preference: 0, lean: 0, correct: 0, incorrect: 0, pending: 0, push: 0, void: 0, excluded: 0, unresolved: 0, decisive: 0, hitRate: null, withoutEstimate: {}}},
      overview: {distinctMatches: 700, matchesWithForecast: 700, matchesWithPrimaryPick: 700, correct: 100, incorrect: 100, push: 100, void: 100, pending: 100, unresolved: 100, excluded: 100, decisive: 200, hitRate: 0.5}};
    const m = renderDigest(d); console.log(JSON.stringify({shown: m.shown, bytes: Buffer.byteLength(m.html)}));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], {timeout: 20000, encoding: 'utf8'});
  assert.equal(r.signal, null, 'rendering did not finish within 20 s');
  assert.equal(r.status, 0, r.stderr);
  const res = JSON.parse(r.stdout.trim().split(String.fromCharCode(10)).at(-1).trim());
  assert.ok(res.shown >= 7 && res.shown < 700, `representative preview kept (${res.shown})`);
});

test('human-readable date', () => { assert.equal(humanDate('2026-03-08'), 'Sunday, 8 March 2026'); });

test('report shows stated vs observed by market, experimental picks separately, the AI experiment status and operations', () => {
  const d = digest([row(1, 'correct')], {experimentalPicks: 3, aiExperiment: {packages: 16, assessments: {'openai gpt-5.4-mini': {ok: 4, other: 0}}, decision: 'Shadow only. No AI-assisted model has met the pre-registered promotion requirements; production probabilities are unchanged.'}, operations: {liveWithoutFinalInWindow: 12, liveWithoutFinalOlderUnresolved: 300}, experimentalResults: {correct: 1, incorrect: 1, pending: 1, excluded: 0},
    markets: [{key: 'double chance', decisive: 139, correct: 90, hitRate: 0.647, meanStatedProbability: 0.728, status: 'investigate: below stated probability'}]});
  const m = renderDigest(d);
  assert.match(m.html, /Stated vs observed/); assert.match(m.html, /stated 73% · observed 65%/);
  assert.match(m.html, /Experimental picks \(not qualified, graded separately\): 3 · 1 correct, 1 incorrect, 1 pending/); assert.match(m.html, /AI experiment: 16 frozen matches; openai gpt-5.4-mini 4 valid/); assert.match(m.html, /12 within the 30-day retry window, 300 older \(unresolved; never graded as losses\)/); assert.doesNotMatch(m.html, /being reconciled|validated/);
  assert.match(m.text, /Experimental picks \(graded separately, not counted above\): 3 · 1 correct, 1 incorrect, 1 pending/); assert.match(m.text, /double chance 73% stated \/ 65% observed \(90\/139\)/);
});
