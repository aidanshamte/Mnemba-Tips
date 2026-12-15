import fs from 'node:fs';
const rows = fs.readFileSync('corners.ndjson', 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(r => ['FT','AET','PEN'].includes(r.status) && Number.isInteger(r.c?.home) && Number.isInteger(r.c?.away));
const val = (k, c) => { const [side, line] = k.split('>'); const v = side === 'total' ? c.home + c.away : c[side]; return +(v > Number(line)); };
let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const mean = a => a.reduce((x, y) => x + y, 0) / (a.length || 1);
const boot = (it, f, n = 2000) => { const v = []; for (let i = 0; i < n; i++) { const s = []; for (let j = 0; j < it.length; j++) s.push(it[Math.floor(rnd() * it.length)]); v.push(f(s)); } v.sort((a, b) => a - b); return [v[50], v[1949]]; };
const ece = pr => { const b = Array.from({length: 10}, () => [0, 0, 0]); for (const [p, y] of pr) { const x = b[Math.min(9, Math.floor(p * 10))]; x[0] += p; x[1] += y; x[2]++; } return b.reduce((e, x) => e + (x[2] ? x[2] / pr.length * Math.abs(x[0] / x[2] - x[1] / x[2]) : 0), 0); };
const f = x => x.toFixed(3), pc = x => (100 * x).toFixed(1) + '%';
console.log(`corners shadow: ${rows.length} settled matches, ${new Date(Math.min(...rows.map(r => +r.ko))).toISOString().slice(0,10)} → ${new Date(Math.max(...rows.map(r => +r.ko))).toISOString().slice(0,10)}`);
const keys = Object.keys(rows[0].p.cand).filter(k => k.includes('>'));
console.log('line            n   freq   Brier cand  base   special  cand−base [95% CI]     cand−special [95% CI]   ECE cand');
const all = [];
for (const k of keys) {
  const it = rows.filter(r => [r.p.cand?.[k], r.p.base?.[k], r.p.special?.[k]].every(Number.isFinite)).map(r => ({y: val(k, r.c), c: r.p.cand[k], b: r.p.base[k], s: r.p.special[k]}));
  const br = (s, m) => mean(s.map(i => (i[m] - i.y) ** 2)), d1 = s => br(s, 'c') - br(s, 'b'), d2 = s => br(s, 'c') - br(s, 's');
  const [a1, b1] = boot(it, d1), [a2, b2] = boot(it, d2); all.push(...it.map(i => [i.c, i.y]));
  console.log(`${k.padEnd(12)} ${String(it.length).padStart(4)}  ${pc(mean(it.map(i => i.y))).padStart(6)}   ${f(br(it, 'c'))}  ${f(br(it, 'b'))}  ${f(br(it, 's'))}   ${f(d1(it)).padStart(6)} [${f(a1)}, ${f(b1)}]   ${f(d2(it)).padStart(6)} [${f(a2)}, ${f(b2)}]   ${f(ece(it.map(i => [i.c, i.y])))}`);
}
console.log('pooled ECE cand', f(ece(all)));
// strategies on candidate probabilities: most likely corners total line (7.5–12.5, over or under), contested band 0.55–0.80
for (const [name, lo, hi] of [['most likely total line', 0, 1.01], ['contested band 0.55–0.80', 0.55, 0.80]]) {
  const it = []; for (const r of rows) { let best = null; for (const k of keys.filter(k => k.startsWith('total'))) for (const [side, p] of [['over', r.p.cand[k]], ['under', 1 - r.p.cand[k]]]) if (p >= lo && p < hi && (!best || p > best.p)) best = {k, side, p, b: side === 'over' ? r.p.base[k] : 1 - r.p.base[k]}; if (!best) continue; const o = val(best.k, r.c); it.push({y: best.side === 'over' ? o : 1 - o, p: best.p, b: best.b}); }
  const lift = s => mean(s.map(i => i.y - i.b)), [a, b] = boot(it, lift);
  console.log(`${name.padEnd(26)} cover ${pc(it.length / rows.length)} hit ${pc(mean(it.map(i => i.y)))} expected ${pc(mean(it.map(i => i.p)))} base ${pc(mean(it.map(i => i.b)))} lift ${f(lift(it))} [${f(a)}, ${f(b)}] ECE ${f(ece(it.map(i => [i.p, i.y])))}`);
}
