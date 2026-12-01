// Shadow statistical candidate 'stat-features-1' (no generative AI). Parameters are FROZEN in
// model_parameter_versions('stat-features-1:frozen'), fitted once on the oldest 45,430 canonical matches and evaluated
// once on an untouched final test (2026-10-04..2026-11-30, 1,586 matches: log loss -0.0179 vs production, 95% CI
// [-0.029, -0.0066]; Brier 0.6148 vs 0.6256). It is captured as an extra immutable forecast version beside production,
// graded like every forecast, and NOT shown to users. Promotion needs the pre-registered prospective result
// (model_release_decisions 'stat-features-1:prospective-preregistration'); no refitting while it is evaluated.
// Features are point-in-time, from finished matches before the forecast's cutoff only.
// Evidence caveats (audited 2026-12-01): the historical comparator was a REPLICA of production (originalAnalysis over a
// reconstructed, de-duplicated history), and the 1,586 test matches were those the replica could forecast (of 2,500
// sampled). A supplementary check against the STORED production forecasts on the same 1,044 distinct matches
// (2026-10-04..11-30; candidate reconstructed point-in-time, so retrospective, not prospective) agrees on direction:
// log loss 0.9954 vs 1.0114 (paired delta -0.0159, 95% CI [-0.030, -0.002]), Brier 0.5934 vs 0.6051, top outcome 53.2% vs
// 51.8%, but calibration error is WORSE (0.051 vs 0.027; the candidate is under-confident on its strongest picks).
// Only the prospective paired result decides promotion; any recalibration is a new version fitted on development data.
export const STAT_VERSION = 'stat-features-1';
const softmax = z => { const m = Math.max(...z), e = z.map(x => Math.exp(x - m)), s = e.reduce((a, b) => a + b, 0); return e.map(x => x / s); };

/** Team/competition state after replaying finished matches in kickoff order (Elo, recent results, competition home rate). */
export function buildState(history, {K = 30, H = 60, team = id => id} = {}) {
  const elo = new Map(), hist = new Map(), comp = new Map(), E = x => elo.get(x) ?? 1500;
  const games = history.filter(g => Number.isInteger(g.homeScore) && Number.isInteger(g.awayScore)).sort((a, b) => a.startsAt - b.startsAt);
  for (const g of games) {
    const h = team(g.home?.id), a = team(g.away?.id), o = g.homeScore > g.awayScore ? 0 : g.homeScore === g.awayScore ? 1 : 2;
    const e = 1 / (1 + 10 ** (-(E(h) + H - E(a)) / 400)), s = o === 0 ? 1 : o === 1 ? 0.5 : 0, d = Math.abs(g.homeScore - g.awayScore), m = d <= 1 ? 1 : d === 2 ? 1.5 : (11 + d) / 8;
    elo.set(h, E(h) + K * m * (s - e)); elo.set(a, E(a) - K * m * (s - e));
    const push = (id, row) => { const L = hist.get(id) ?? []; L.push(row); if (L.length > 40) L.shift(); hist.set(id, L); };
    push(h, {t: g.startsAt, pts: o === 0 ? 3 : o === 1 ? 1 : 0, gf: g.homeScore, ga: g.awayScore, home: true});
    push(a, {t: g.startsAt, pts: o === 2 ? 3 : o === 1 ? 1 : 0, gf: g.awayScore, ga: g.homeScore, home: false});
    const c = comp.get(g.competition?.id) ?? []; c.push(o); if (c.length > 200) c.shift(); comp.set(g.competition?.id, c);
  }
  return {elo, hist, comp, H, team, through: games.at(-1)?.startsAt ?? null};
}

/** The nine frozen features, in the frozen order. */
export function featuresFor(f, st) {
  const h = st.team(f.home?.id), a = st.team(f.away?.id), E = x => st.elo.get(x) ?? 1500, hh = st.hist.get(h) ?? [], ah = st.hist.get(a) ?? [];
  const ppg = (L, k) => { const s = L.slice(-k); return s.length ? s.reduce((n, g) => n + g.pts, 0) / s.length : 1.35; };
  const gd = (L, k) => { const s = L.slice(-k); return s.length ? s.reduce((n, g) => n + g.gf - g.ga, 0) / s.length : 0; };
  const venue = (L, home) => { const s = L.filter(g => g.home === home).slice(-10); return s.length ? s.reduce((n, g) => n + g.pts, 0) / s.length : 1.35; };
  const rest = L => L.length ? Math.min(14, (f.startsAt - L.at(-1).t) / 864e5) : 7, cong = L => L.filter(g => f.startsAt - g.t <= 14 * 864e5).length;
  const c = st.comp.get(f.competition?.id) ?? [], homeRate = c.length >= 20 ? c.filter(x => x === 0).length / c.length : 0.45;
  return [(E(h) + st.H - E(a)) / 400, ppg(hh, 5) - ppg(ah, 5), ppg(hh, 30) - ppg(ah, 30), gd(hh, 10) - gd(ah, 10), venue(hh, true) - venue(ah, false), (rest(hh) - rest(ah)) / 7, (cong(hh) - cong(ah)) / 3, homeRate - 0.45, (hh.length < 5 || ah.length < 5) ? 1 : 0];
}

/** Home/draw/away probabilities from frozen weights (temperature 1 was chosen on validation). */
export function predict(params, x) { const v = [1, ...x], p = softmax(params.weights.map(w => w.reduce((s, wj, j) => s + wj * v[j], 0))); return params.temperature && params.temperature !== 1 ? softmax(p.map(q => Math.log(Math.max(q, 1e-9)) / params.temperature)) : p; }
