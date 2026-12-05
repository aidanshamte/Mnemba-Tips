// One football score/status resolver and pre-match settlement rule, shared by the recommendation grader, the match
// cards (homepage, carousel, Fixtures, Live) and the daily report, so a match never has two different results.
//
// Rule 'football-settlement-2' (2026-12-05):
//   * markets settle on the REGULATION score (90 minutes plus stoppage time): FT/FINISHED use the recorded score,
//     AET/PEN use the separately recorded regulation score; a final without one is UNRESOLVED, never inferred;
//   * postponed, cancelled, abandoned, awarded and walkover matches are VOID with that reason; suspended or
//     interrupted matches stay PENDING until a final or an abandonment is recorded;
//   * a pick is void as rescheduled only when the match started more than 12 hours from the kickoff published with
//     it. Providers overwrite the scheduled time with the actual kick-off (production 2026-12-04: Vitesse v VVV 19:00
//     -> 19:45:31, Kun Khalifat v Nasarawa 15:00 -> 15:29:54 were voided by an exact-equality check);
//   * a pick saved at or after the actual kick-off is EXCLUDED (not pre-match);
//   * an open source conflict on the result is UNRESOLVED; date-only (untracked) records are EXCLUDED.
import {settleMarket} from './market-registry.mjs';

export const SETTLEMENT_RULE = 'football-settlement-2';
export const RESCHEDULE_TOLERANCE_MS = 12 * 3600000;
const FINAL = new Set(['FT', 'FINISHED', 'AET', 'PEN']);
const VOID = {PST: 'Postponed', POSTPONED: 'Postponed', CANC: 'Cancelled', CANCELLED: 'Cancelled', CANCELED: 'Cancelled', ABD: 'Abandoned', ABANDONED: 'Abandoned', AWD: 'Awarded result (not decided on the pitch)', WO: 'Walkover (not played)'};
const SUSPENDED = new Set(['SUSP', 'SUSPENDED', 'INT', 'INTERRUPTED']);
const score = (h, a) => Number.isInteger(h) && Number.isInteger(a) && h >= 0 && a >= 0 ? {home: h, away: a} : null;

/** Score of record: the period it covers and the regulation score used for settlement (null when not recorded). */
export function footballScore(f) {
  const status = String(f?.status ?? '').toUpperCase(), shown = score(f?.homeScore, f?.awayScore), reg = score(f?.regulationScore?.home, f?.regulationScore?.away);
  const final = FINAL.has(status), period = status === 'AET' ? 'after extra time' : status === 'PEN' ? 'after extra time; decided on penalties' : final ? 'regulation' : null;
  return {status, final, period, shown, regulation: reg ?? (final && !['AET', 'PEN'].includes(status) ? shown : null), penalties: score(f?.penaltyScore?.home ?? f?.penalties?.home, f?.penaltyScore?.away ?? f?.penalties?.away)};
}

/**
 * Settle one saved pre-match pick ({market, selection, line, side}) against the match record.
 * Returns {settlement: win|loss|push|half-win|half-loss|void|pending|unresolved|excluded, reason, score}.
 */
export function settleFootballPick(option, f, {tracked = true, conflict = false, scheduledKickoff = null, savedAt = null} = {}) {
  if (!tracked) return {settlement: 'excluded', reason: 'Date-only or unverified pre-kickoff timing; exploratory record'};
  if (conflict) return {settlement: 'unresolved', reason: 'Conflicting result; pending verification'};
  const sc = footballScore(f);
  if (VOID[sc.status]) return {settlement: 'void', reason: VOID[sc.status]};
  const ko = Number(f?.startsAt), timed = f?.kickoffPrecision !== 'date', given = v => v != null && Number.isFinite(Number(v));   // Number(null) is 0, never a time
  if (timed && Number.isFinite(ko) && given(scheduledKickoff) && Math.abs(ko - Number(scheduledKickoff)) > RESCHEDULE_TOLERANCE_MS) return {settlement: 'void', reason: 'Rescheduled: started more than 12 hours from the published kickoff'};
  if (timed && Number.isFinite(ko) && given(savedAt) && Number(savedAt) >= ko) return {settlement: 'excluded', reason: 'Saved at or after the actual kick-off (not pre-match)'};
  if (sc.final) {
    if (!sc.regulation) return {settlement: 'unresolved', reason: `Final recorded ${sc.period} without a separate regulation-time score`};
    return {settlement: settleMarket(option, sc.regulation.home, sc.regulation.away), reason: 'Regulation-time settlement; extra-time/shootout totals excluded', score: sc.regulation};
  }
  if (SUSPENDED.has(sc.status)) return {settlement: 'pending', reason: 'Suspended or interrupted: awaiting a final or an abandonment'};
  return {settlement: 'pending', reason: 'Awaiting regulation result'};
}

/** Prediction outcome vocabulary used by reports (half-win/half-loss count as correct/incorrect). */
export const OUTCOME = {win: 'correct', loss: 'incorrect', 'half-win': 'correct', 'half-loss': 'incorrect', push: 'push', void: 'void', pending: 'pending', unresolved: 'unresolved', excluded: 'excluded'};
