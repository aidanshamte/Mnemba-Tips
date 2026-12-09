// "What did Mnemba predict, and what actually happened?" One row per match the website listed, per sport, with the
// estimate it showed and the outcome under the shared settlement rules. Every count is derived from these rows.
//
// Rule 'shown-card-1' (documented, outcome-independent): for each canonical football match (public competitions, the
// homepage's identity and visibility rules) the shown estimate is the match card the site displays: the latest
// forecast saved before kick-off by the public model (fallback: frozen poisson-temporal-1), with the option the
// selector chose at that save time ('Model preference'), or otherwise the most likely result ('Most likely', a lean).
// It is fixed before kick-off, so it can never be chosen by its result. NBA: the latest bball-elo-2 forecast saved
// before tip-off; its recorded selection when it has one, otherwise the favourite to win (incl. overtime).
// Possible duplicate listings (strict rule) are listed but not counted as matches. Match cards became the public
// display on 2026-12-03 19:10 UTC; earlier kick-offs are marked 'display evidence unknown', never assumed.
import {matchCards} from './match-cards.mjs';
import {decideRecommendation, experimentalReason, qualificationData, possibleDuplicate, withLinkedRecords} from './recommendations.mjs';
import {inMatchday} from './matchday.mjs';
import {primaryModel} from './goal-calibration.mjs';
import {privateCompetitions} from './identity-migration.mjs';
import {footballScore} from './settlement.mjs';
import {SelectionPolicyUnavailable} from './selection-policy.mjs';

export const SHOWN_RULE = 'shown-card-1';
export const CARDS_PUBLIC_SINCE = Date.UTC(2026, 11, 3, 19, 10);
export const OUTCOMES = ['correct', 'incorrect', 'push', 'void', 'pending', 'unresolved', 'excluded'];

export function tallyOutcomes(list) {
  const t = Object.fromEntries(OUTCOMES.map(k => [k, 0])); for (const o of list) t[o] = (t[o] ?? 0) + 1;
  const decisive = t.correct + t.incorrect; return {...t, decisive, hitRate: decisive ? t.correct / decisive : null};
}
/** Counts from rows only (so they always reconcile): matches = shown + without an estimate. */
export function summariseShown(rows, rule = SHOWN_RULE) {
  const counted = rows.filter(r => r.card !== 'duplicate'), shown = counted.filter(r => r.selection);
  return {rule, matches: counted.length, possibleDuplicates: rows.length - counted.length, withSavedForecast: shown.filter(r => r.tracked).length, shown: shown.length,
    preference: shown.filter(r => r.strength === 'preference').length, lean: shown.filter(r => r.strength === 'lean').length, mostLikely: shown.filter(r => r.strength === 'most-likely').length,
    withoutEstimate: counted.filter(r => !r.selection).reduce((m, r) => (m[r.card] = (m[r.card] ?? 0) + 1, m), {}),
    displayEvidenceUnknown: counted.filter(r => r.displayEvidence === 'unknown').length, ...tallyOutcomes(shown.map(r => r.outcome)), rows};
}
const scoreText = f => { const sc = footballScore(f); if (!sc.final) return null; const reg = sc.regulation ? `${sc.regulation.home}-${sc.regulation.away}` : 'regulation score not recorded'; return sc.period === 'regulation' || !sc.shown ? reg : `${reg} (${sc.period}: ${sc.shown.home}-${sc.shown.away})`; };

export async function shownFootball(service, range) {
  const s = service.store;
  // Same placement as the homepage: linked records on other dates are loaded and the match counts on the day of its
  // best record (a confirmed move to another day removes it from this day).
  const raw = await withLinkedRecords(s, (await s.all('SELECT payload FROM fixtures WHERE starts_at>=? AND starts_at<?', range.start, range.end)).map(r => JSON.parse(r.payload)));
  const hidden = await privateCompetitions(s, [...new Set(raw.map(f => f.competition?.id).filter(Boolean))]).catch(() => new Set());
  const fixtures = (await service.deduplicateFixtures(raw.filter(f => !hidden.has(f.competition?.id)))).filter(f => inMatchday(f, range)).sort((a, b) => a.startsAt - b.startsAt);
  const conflicts = new Set(fixtures.filter(f => f.conflictFields?.length).map(f => f.canonicalId));
  const cards = await matchCards(s, fixtures, {qualification: await qualificationData(s), decide: decideRecommendation, reasonFor: experimentalReason, primary: await primaryModel(s), sameMatch: possibleDuplicate, conflicts});
  // A report records what was shown under the recorded policy; if that policy could not be read it is not built (retried).
  const unreadable = [...cards.values()].find(c => c.selectionError);
  if (unreadable) throw new SelectionPolicyUnavailable(`Report not built: ${unreadable.selectionError}`);
  const rows = fixtures.map(f => {
    const c = cards.get(f.id) ?? {status: 'none', reason: 'No card'}, shown = c.status === 'analysed' && c.pick;
    return {sport: 'football', matchId: f.id, canonicalId: f.canonicalId, league: f.competitionName ?? f.competition?.name ?? 'Unknown', home: f.home?.name, away: f.away?.name, kickoff: f.startsAt, kickoffPrecision: f.kickoffPrecision ?? 'instant',
      status: f.status, final: scoreText(f), card: c.status, duplicateOf: c.duplicateOf ?? null,
      selection: shown ? c.pick.label : null, strength: shown ? c.pick.strength : null, selectionPolicy: shown ? c.pick.policy ?? null : null, probability: shown ? c.pick.probability : null, qualifiedNow: shown ? Boolean(c.qualified) : null,
      tracked: shown ? c.kind === 'tracked' : null, savedAt: c.savedAt ?? null, modelVersion: c.modelVersion ?? null,
      outcome: shown ? (c.kind === 'tracked' ? c.settlement?.outcome ?? 'pending' : 'excluded') : null,
      reason: shown ? (c.kind === 'tracked' ? c.settlement?.reason ?? null : 'Exploratory estimate for a listing without a verified kick-off; not tracked') : c.reason ?? null,
      sources: (f.sourceClaims ?? []).map(x => x.provider), displayEvidence: Number(f.startsAt) >= CARDS_PUBLIC_SINCE ? 'shown' : 'unknown'};
  });
  return {...summariseShown(rows), excludedPrivateCompetitions: new Set(raw.filter(f => hidden.has(f.competition?.id)).map(f => f.id)).size};
}

export async function shownBasketball(s, range) {
  const rows = (await s.all(`SELECT g.id,g.starts_at,g.status,g.payload game,p.created_at,p.payload pred,x.payload grade FROM basketball_games g
    LEFT JOIN basketball_predictions p ON p.game_id=g.id AND p.model_version='bball-elo-2' AND p.created_at<g.starts_at AND NOT EXISTS (SELECT 1 FROM basketball_predictions q WHERE q.game_id=p.game_id AND q.model_version=p.model_version AND q.created_at>p.created_at AND q.created_at<q.starts_at)
    LEFT JOIN basketball_grades x ON x.prediction_id=p.id WHERE g.starts_at>=? AND g.starts_at<? ORDER BY g.starts_at`, range.start, range.end)).map(r => {
    const g = JSON.parse(r.game), p = r.pred ? JSON.parse(r.pred) : null, x = r.grade ? JSON.parse(r.grade) : null, pick = p?.selection?.pick ?? null, ph = p?.winner?.home, ot = Math.max(0, (g.period ?? 4) - 4);
    const final = r.status === 'FT' && Number.isInteger(g.homeScore) ? `${g.homeScore}-${g.awayScore}${ot ? ` (${ot > 1 ? ot + 'OT' : 'OT'})` : ''}` : null;
    const outcome = !p ? null : x ? (pick ? x.selection?.result ?? 'pending' : x.winnerCorrect ? 'correct' : 'incorrect') : 'pending';
    return {sport: 'basketball', matchId: r.id, league: 'NBA', home: g.home?.name, away: g.away?.name, kickoff: Number(r.starts_at), status: r.status, final, card: p ? 'analysed' : 'none',
      selection: p ? (pick ? pick.label : `${ph >= 0.5 ? g.home?.name : g.away?.name} to win (incl. overtime)`) : null, strength: p ? (pick ? (p.selection?.state === 'possible' ? 'most-likely' : 'preference') : 'lean') : null, selectionPolicy: p ? (pick ? p.selection?.rule ?? null : null) : null,
      probability: p ? (pick ? pick.probability : ph >= 0.5 ? ph : 1 - ph) : null, qualifiedNow: p ? p.selection?.state === 'qualifying' && Boolean(pick) : null, tracked: p ? true : null, savedAt: r.created_at ? Number(r.created_at) : null, modelVersion: p ? 'bball-elo-2' : null,
      outcome, reason: !p ? 'No forecast recorded before tip-off' : x ? (x.revisions?.length ? `Settled on the verified final (revised ${x.revisions.length}x)` : 'Settled on the verified final (overtime included)') : r.status === 'FT' ? 'Final recorded; grading pending' : r.status === 'NS' ? 'Not started' : 'In progress at report time',
      displayEvidence: 'shown'};
  });
  return summariseShown(rows, 'shown-nba-1');
}
