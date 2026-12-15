// selection-options-1 evaluator (see PROTOCOL.md). Usage: node evaluate.mjs goals.ndjson dev|hold
import fs from 'node:fs';
const [file, phase] = process.argv.slice(2);
const DEC1 = Date.UTC(2026, 11, 1), DEC3 = Date.UTC(2026, 11, 3), DEC15 = Date.UTC(2026, 11, 15);
const all = fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(r => r.g?.status === 'FT' && Number.isFinite(r.g.homeScore) && r.markets?.result);
const DEVROWS = all.filter(r => r.model === 'poisson-temporal-1' && r.ko < DEC1);
const holdRows = model => all.filter(r => r.model === model && r.ko >= DEC3 && r.ko < DEC15);

// ---- selections: key, probability, settle(h,a) -> 1 win | 0 loss | null push
function selections(m) {
  const out = [], add = (key, p, settle, group) => { if (Number.isFinite(p)) out.push({key, p, settle, group}); };
  const r = m.result;
  add('1x2:home', r.home, (h, a) => +(h > a), '1x2'); add('1x2:draw', r.draw, (h, a) => +(h === a), '1x2'); add('1x2:away', r.away, (h, a) => +(h < a), '1x2');
  const dc = m.doubleChance ?? {};
  add('dc:homeOrDraw', dc.homeOrDraw, (h, a) => +(h >= a), 'dc'); add('dc:homeOrAway', dc.homeOrAway, (h, a) => +(h !== a), 'dc'); add('dc:awayOrDraw', dc.awayOrDraw, (h, a) => +(a >= h), 'dc');
  if (m.btts) { add('btts:yes', m.btts.yes, (h, a) => +(h > 0 && a > 0), 'btts'); add('btts:no', m.btts.no, (h, a) => +!(h > 0 && a > 0), 'btts'); }
  const ou = (pref, line, t) => [(h, a) => { const v = t(h, a); return v === line ? null : +(v > line); }, (h, a) => { const v = t(h, a); return v === line ? null : +(v < line); }];
  for (const x of m.totals ?? []) { const [o, u] = ou('t', x.line, (h, a) => h + a); add(`total:${x.line}:over`, x.over, o, 'total'); add(`total:${x.line}:under`, x.under, u, 'total'); }
  for (const side of ['home', 'away']) for (const x of m.teamTotals?.[side] ?? []) { const [o, u] = ou('tt', x.line, side === 'home' ? (h) => h : (h, a) => a); add(`tt:${side}:${x.line}:over`, x.over, o, 'tt'); add(`tt:${side}:${x.line}:under`, x.under, u, 'tt'); }
  return out;
}

// ---- base rates from DEV (frequency each selection wins among decided matches)
const base = {};
for (const r of DEVROWS) for (const s of selections(r.markets)) { const v = s.settle(r.g.homeScore, r.g.awayScore); if (v === null) continue; const b = (base[s.key] ??= {w: 0, n: 0}); b.w += v; b.n++; }
const baseP = k => base[k] && base[k].n >= 30 ? base[k].w / base[k].n : null;
const scoreFreq = {}; for (const r of DEVROWS) { const k = `${r.g.homeScore}-${r.g.awayScore}`; scoreFreq[k] = (scoreFreq[k] ?? 0) + 1; }
const topDevScore = Object.entries(scoreFreq).sort((a, b) => b[1] - a[1])[0][0];

// ---- stats helpers
let seed = 12345; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
function boot(items, stat, n = 2000) { const v = []; for (let i = 0; i < n; i++) { const s = []; for (let j = 0; j < items.length; j++) s.push(items[Math.floor(rnd() * items.length)]); v.push(stat(s)); } v.sort((a, b) => a - b); return [v[Math.floor(n * .025)], v[Math.floor(n * .975)]]; }
const mean = a => a.reduce((x, y) => x + y, 0) / (a.length || 1);
const f3 = x => x == null || !Number.isFinite(x) ? '–' : x.toFixed(3);
const pct = x => x == null || !Number.isFinite(x) ? '–' : (100 * x).toFixed(1) + '%';
function ece(pairs) { const bins = Array.from({length: 10}, () => ({p: 0, y: 0, n: 0})); for (const [p, y] of pairs) { const b = bins[Math.min(9, Math.floor(p * 10))]; b.p += p; b.y += y; b.n++; } return bins.reduce((e, b) => e + (b.n ? b.n / pairs.length * Math.abs(b.p / b.n - b.y / b.n) : 0), 0); }

// ---- Part 1: skill per binary market (positive side) + 1X2 multiclass + correct score
function part1(rows) {
  const lines = [];
  const binary = ['dc:homeOrDraw', 'dc:homeOrAway', 'dc:awayOrDraw', 'btts:yes', 'total:0.5:over', 'total:1.5:over', 'total:2.5:over', 'total:3.5:over', 'tt:home:0.5:over', 'tt:home:1.5:over', 'tt:away:0.5:over', 'tt:away:1.5:over'];
  for (const key of binary) {
    const items = []; for (const r of rows) { const s = selections(r.markets).find(x => x.key === key), bp = baseP(key); if (!s || bp == null) continue; const y = s.settle(r.g.homeScore, r.g.awayScore); if (y === null) continue; items.push({p: s.p, y, b: bp}); }
    if (items.length < 50) continue;
    const bss = s => 1 - mean(s.map(i => (i.p - i.y) ** 2)) / mean(s.map(i => (i.b - i.y) ** 2));
    const [lo, hi] = boot(items, bss, 1000);
    lines.push({market: key, n: items.length, freq: mean(items.map(i => i.y)), meanP: mean(items.map(i => i.p)), bss: bss(items), lo, hi, ece: ece(items.map(i => [i.p, i.y]))});
  }
  { // 1X2 multiclass Brier
    const items = rows.map(r => { const o = r.g.homeScore > r.g.awayScore ? 0 : r.g.homeScore === r.g.awayScore ? 1 : 2, p = [r.markets.result.home, r.markets.result.draw, r.markets.result.away], b = ['1x2:home', '1x2:draw', '1x2:away'].map(baseP); return {p, b, o}; }).filter(i => i.b.every(x => x != null));
    const br = (v, o) => v.reduce((s, x, k) => s + (x - +(k === o)) ** 2, 0), bss = s => 1 - mean(s.map(i => br(i.p, i.o))) / mean(s.map(i => br(i.b, i.o)));
    const [lo, hi] = boot(items, bss, 1000); lines.unshift({market: '1x2 (3-way)', n: items.length, freq: null, meanP: null, bss: bss(items), lo, hi, ece: null});
  }
  { // correct score: top-score hit vs always-most-common DEV score
    const items = rows.filter(r => r.markets.correctScores?.length).map(r => { const t = [...r.markets.correctScores].sort((a, b) => b.probability - a.probability)[0], act = `${r.g.homeScore}-${r.g.awayScore}`; return {hit: +(t.home === r.g.homeScore && t.away === r.g.awayScore), p: t.probability, baseHit: +(act === topDevScore)}; });
    const lift = s => mean(s.map(i => i.hit - i.baseHit)), [lo, hi] = boot(items, lift, 1000);
    lines.push({market: `correct score (top vs always ${topDevScore})`, n: items.length, freq: mean(items.map(i => i.baseHit)), meanP: mean(items.map(i => i.p)), bss: null, lo, hi, hit: mean(items.map(i => i.hit)), lift: lift(items)});
  }
  return lines;
}

// ---- Part 2: strategies
const BAND = ['1x2', 'dc', 'btts', 'total', 'tt'];
const STRATS = {
  S0_most_likely_all: sel => sel,
  S1_totals_1_5_or_2_5: sel => sel.filter(s => /^total:(1|2)\.5:/.test(s.key)),
  S3_1x2: sel => sel.filter(s => s.group === '1x2'),
  S4_btts: sel => sel.filter(s => s.group === 'btts'),
  S5_contested_band: sel => sel.filter(s => BAND.includes(s.group) && (s.group !== 'total' || /^total:(1|2|3)\.5:/.test(s.key)) && (s.group !== 'tt' || /:(0|1)\.5:/.test(s.key)) && s.p >= 0.55 && s.p < 0.80),
};
function part2(rows) {
  const out = [];
  for (const [name, filt] of Object.entries(STRATS)) {
    const items = [];
    for (const r of rows) { const c = filt(selections(r.markets)); if (!c.length) continue; const s = c.reduce((a, b) => b.p > a.p ? b : a); const y = s.settle(r.g.homeScore, r.g.awayScore); if (y === null) continue; items.push({y, p: s.p, b: baseP(s.key) ?? NaN, key: s.key}); }
    const ok = items.filter(i => Number.isFinite(i.b)), lift = s => mean(s.map(i => i.y - i.b)), [lo, hi] = boot(ok, lift);
    const mix = {}; for (const i of items) { mix[i.key] = (mix[i.key] ?? 0) + 1; }
    const top = Object.entries(mix).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, v]) => `${k} ${Math.round(100 * v / items.length)}%`).join(', ');
    out.push({strategy: name, coverage: items.length / rows.length, n: items.length, hit: mean(items.map(i => i.y)), expected: mean(items.map(i => i.p)), baseHit: mean(ok.map(i => i.b)), lift: lift(ok), lo, hi, ece: ece(items.map(i => [i.p, i.y])), top});
  }
  { // S2 correct score
    const items = rows.filter(r => r.markets.correctScores?.length).map(r => { const t = [...r.markets.correctScores].sort((a, b) => b.probability - a.probability)[0]; const k = `${t.home}-${t.away}`; return {y: +(t.home === r.g.homeScore && t.away === r.g.awayScore), p: t.probability, b: (scoreFreq[k] ?? 0) / DEVROWS.length}; });
    const lift = s => mean(s.map(i => i.y - i.b)), [lo, hi] = boot(items, lift);
    out.splice(2, 0, {strategy: 'S2_correct_score', coverage: items.length / rows.length, n: items.length, hit: mean(items.map(i => i.y)), expected: mean(items.map(i => i.p)), baseHit: mean(items.map(i => i.b)), lift: lift(items), lo, hi, ece: ece(items.map(i => [i.p, i.y])), top: 'top score'});
  }
  return out;
}
function value(rows, T) {
  const bets = [];
  for (const r of rows) { const op = r.odds?.opening, cl = r.odds?.closing; if (!op?.home || !op?.draw || !op?.away) continue; const o = r.g.homeScore > r.g.awayScore ? 'home' : r.g.homeScore === r.g.awayScore ? 'draw' : 'away';
    const c = ['home', 'draw', 'away'].map(k => ({k, edge: r.markets.result[k] * op[k] - 1})).sort((a, b) => b.edge - a.edge)[0]; if (c.edge < T) continue;
    bets.push({open: c.k === o ? op[c.k] - 1 : -1, close: cl?.[c.k] ? (c.k === o ? cl[c.k] - 1 : -1) : null, win: +(c.k === o), k: c.k}); }
  const roi = s => mean(s.map(b => b.open)), cb = bets.filter(b => b.close != null);
  return {T, bets: bets.length, withOdds: rows.filter(r => r.odds?.opening?.home).length, hit: mean(bets.map(b => b.win)), roiOpen: roi(bets), ciOpen: bets.length ? boot(bets, roi) : [NaN, NaN], roiClose: mean(cb.map(b => b.close)), ciClose: cb.length ? boot(cb, s => mean(s.map(b => b.close))) : [NaN, NaN], mix: ['home', 'draw', 'away'].map(k => `${k} ${bets.filter(b => b.k === k).length}`).join(' ')};
}

function print(title, rows) {
  console.log(`\n=== ${title}: ${rows.length} matches, ${new Date(Math.min(...rows.map(r => r.ko))).toISOString().slice(0, 10)} → ${new Date(Math.max(...rows.map(r => r.ko))).toISOString().slice(0, 10)}`);
  console.log('-- Part 1: skill vs DEV base rate (BSS > 0 = model adds information)');
  for (const l of part1(rows)) console.log(`  ${l.market.padEnd(42)} n=${String(l.n).padStart(4)}  ${l.bss != null ? `BSS ${f3(l.bss)} [${f3(l.lo)}, ${f3(l.hi)}]  ECE ${f3(l.ece)}  freq ${pct(l.freq)} meanP ${pct(l.meanP)}` : `hit ${pct(l.hit)} vs base ${pct(l.freq)}  lift ${f3(l.lift)} [${f3(l.lo)}, ${f3(l.hi)}]`}`);
  console.log('-- Part 2: strategies');
  for (const s of part2(rows)) console.log(`  ${s.strategy.padEnd(22)} cover ${pct(s.coverage).padStart(6)} n=${String(s.n).padStart(4)}  hit ${pct(s.hit)}  expected ${pct(s.expected)}  base ${pct(s.baseHit)}  lift ${f3(s.lift)} [${f3(s.lo)}, ${f3(s.hi)}]  ECE ${f3(s.ece)}  | ${s.top}`);
}

if (phase === 'dev') {
  print('DEV poisson-temporal-1', DEVROWS);
  console.log('-- S6 value threshold search (DEV, opening odds)');
  let best = null; for (const T of [0, 0.05, 0.10, 0.15, 0.20]) { const v = value(DEVROWS, T); console.log(`  T=${T.toFixed(2)} bets ${v.bets}/${v.withOdds}  hit ${pct(v.hit)}  ROI open ${pct(v.roiOpen)} [${pct(v.ciOpen[0])}, ${pct(v.ciOpen[1])}]  ROI close ${pct(v.roiClose)}  ${v.mix}`); if (v.bets >= 100 && (!best || v.roiOpen > best.roiOpen)) best = v; }
  fs.writeFileSync('dev-choice.json', JSON.stringify({T: best?.T ?? null, devBets: best?.bets ?? 0, at: new Date().toISOString()}));
  console.log(`  chosen T = ${best ? best.T : 'none (no T with ≥100 DEV bets)'}`);
} else if (phase === 'hold') {
  if (fs.existsSync('hold-results.txt')) throw Error('HOLD already scored once; protocol forbids rescoring');
  const choice = JSON.parse(fs.readFileSync('dev-choice.json', 'utf8')), lines = []; const log = console.log; console.log = (...a) => { lines.push(a.join(' ')); log(...a); };
  print('HOLD poisson-temporal-2', holdRows('poisson-temporal-2'));
  for (const model of ['poisson-temporal-2', 'sf1-pt2-1']) { const rows = holdRows(model); if (choice.T == null) { console.log(`-- S6 ${model}: not evaluable (no DEV threshold)`); continue; } const v = value(rows, choice.T); console.log(`-- S6 value ${model} T=${choice.T}: bets ${v.bets}/${v.withOdds}  hit ${pct(v.hit)}  ROI open ${pct(v.roiOpen)} [${pct(v.ciOpen[0])}, ${pct(v.ciOpen[1])}]  ROI close ${pct(v.roiClose)} [${pct(v.ciClose[0])}, ${pct(v.ciClose[1])}]  ${v.mix}`); }
  fs.writeFileSync('hold-results.txt', lines.join('\n') + '\n');
}
