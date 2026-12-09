// Slides for the matchday banner carousel, built only from data the page already holds (the matchday view for
// football, the basketball-day view for NBA). No requests, no model computation: picks are the stored card /
// selection exactly as the match rows show them, never relabelled.
//
// Every listed match is reachable (no cap). Order: qualifying picks before kickoff, then live analysed matches,
// upcoming analysed (model preferences before leans; favourite and featured leagues first), finished analysed,
// then matches without analysis (their recorded status is shown instead of a prediction).
import {competitionRank} from './football/featured-competitions.mjs';

const FINAL = new Set(['FT', 'FINISHED', 'AET', 'PEN', 'AWD', 'WO', 'CANC', 'PST', 'ABD']);
const NOT_STARTED = new Set(['NS', 'TBD', 'TIMED', 'SCHEDULED']);
const STATUS_TITLE = {missing: 'Not enough data', unconfirmed: 'Time unconfirmed', awaiting: 'Awaiting analysis', none: 'No pre-match forecast'};

function phaseOf(status) { const s = String(status ?? '').toUpperCase(); return FINAL.has(s) ? 'finished' : NOT_STARTED.has(s) || !s ? 'upcoming' : 'live'; }
function group({phase, pick}) {
  if (pick?.qualified && phase !== 'finished') return 0;
  if (pick && phase === 'live') return 1;
  if (pick && phase === 'upcoming') return pick.strength === 'preference' || pick.strength === 'most-likely' ? 2 : 3;
  if (pick) return 4;
  return phase === 'finished' ? 6 : 5;
}

/** Football slides from matchday fixtures (canonical, filtered by the server). Duplicate listings are skipped. */
export function footballSlides(fixtures = [], favourites = []) {
  return fixtures.filter(f => f?.id && f.card?.status !== 'duplicate').map(f => {
    const c = f.card, phase = phaseOf(f.status), a = c?.status === 'analysed' && c.pick ? c : null;
    const pick = a ? {label: a.pick.label, probability: a.pick.probability, strength: a.pick.strength, qualified: Boolean(a.qualified), early: Boolean(a.early), result: a.result ?? null} : null;
    return {key: `f:${f.id}`, sport: 'football', id: f.id, href: `/football/match/${encodeURIComponent(f.id)}`, phase, status: f.status, elapsed: f.elapsed ?? null,
      competition: {id: f.competition?.id, name: f.competitionName ?? f.competition?.name ?? 'Football'}, home: f.home, away: f.away,
      startsAt: f.startsAt, kickoffPrecision: f.kickoffPrecision, homeScore: f.homeScore ?? null, awayScore: f.awayScore ?? null, observedAt: f.observedAt ?? null, pick,
      noPick: pick ? null : {title: STATUS_TITLE[c?.status] ?? 'No analysis yet', reason: c?.reason ?? null},
      rank: competitionRank(f.competitionCanonical ?? '', favourites)};
  });
}

/** Basketball slides from the basketball-day view: the selection recorded before tip-off, or the leading estimate. */
export function basketballSlides(games = []) {
  return games.filter(g => g?.id).map(g => {
    const phase = g.phase ?? phaseOf(g.status), p = g.prediction, sel = p?.selection, chosen = sel?.pick ?? null, res = g.result?.selection;
    let pick = null;
    if (p) {
      const fav = p.home >= 0.5;
      const result = res ? (res.result === 'correct' ? 'won' : res.result === 'incorrect' ? 'lost' : res.result === 'push' ? 'push' : null) : phase !== 'upcoming' && g.result && !chosen ? (g.result.winnerCorrect ? 'won' : 'lost') : null;
      pick = {label: chosen ? chosen.label : `${fav ? g.home.name : g.away.name} to win`, probability: chosen ? chosen.probability : fav ? p.home : 1 - p.home, strength: chosen ? (sel?.state === 'possible' ? 'most-likely' : 'preference') : 'lean', qualified: sel?.state === 'qualifying' && Boolean(chosen), early: false, result};
    }
    return {key: `b:${g.id}`, sport: 'basketball', id: g.id, href: `/basketball/game/${encodeURIComponent(g.id)}`, phase, status: g.status, period: g.period ?? null, clock: g.clock ?? null, overtime: g.overtime ?? 0,
      competition: {name: 'NBA'}, home: g.home, away: g.away, startsAt: g.startsAt, kickoffPrecision: 'instant', homeScore: g.homeScore ?? null, awayScore: g.awayScore ?? null, observedAt: g.observedAt ?? null, pick,
      noPick: pick ? null : {title: phase === 'upcoming' ? 'Awaiting forecast' : 'No pre-tip forecast', reason: g.limitation ?? (phase === 'upcoming' ? 'The forecast is prepared before tip-off.' : 'No forecast was recorded before tip-off.')},
      rank: [1, 0]};
  });
}

/** One ordered list (both sports when both are shown). Ordering only: nothing is dropped. */
export function orderSlides(slides) {
  return slides.map((s, i) => ({s, i, g: group(s)}))
    .sort((a, b) => a.g - b.g || (a.g <= 3 ? a.s.rank[0] - b.s.rank[0] || a.s.rank[1] - b.s.rank[1] : 0) || (a.g === 6 || a.g === 4 ? b.s.startsAt - a.s.startsAt : a.s.startsAt - b.s.startsAt) || a.i - b.i)
    .map(x => x.s);
}
