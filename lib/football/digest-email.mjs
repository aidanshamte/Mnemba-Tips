// Daily digest email: branded, compact, email-client-safe HTML plus a matching plain-text alternative.
// Rendering only: every number comes from the stored report snapshot (no recalculation).
// Email constraints: table layout, inline styles, system fonts, no scripts/web fonts/tracking; numbers are real text;
// images have dimensions and alt text and degrade to initials; total HTML is kept under Gmail's ~102 KB clipping limit.
import {pipelineLines} from './improvement-pipeline.mjs';
import {formatChance, strengthLabels} from '../chance.mjs';

const NAVY = '#0c203a', GOLD = '#ffce6b', GREEN = '#1a8f5c', RED = '#c0392b', AMBER = '#b7791f', INK = '#1b2430', MUTED = '#5b6675', LINE = '#e3e7ee', BG = '#f4f6f9';
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const PREVIEW_MAX = 30, HTML_BUDGET = 95000;
const pct = x => x == null ? 'n/a' : formatChance(x);
const esc = v => String(v ?? '').replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'})[c]);
const STATE = {
  correct: {label: 'Correct', icon: '✓', fg: GREEN, bg: '#e7f5ee'}, incorrect: {label: 'Incorrect', icon: '✗', fg: RED, bg: '#fbeaea'},
  pending: {label: 'Pending', icon: '⏳', fg: AMBER, bg: '#fdf4e3'}, void: {label: 'Void', icon: '–', fg: MUTED, bg: '#eef1f5'},
  push: {label: 'Push', icon: '=', fg: MUTED, bg: '#eef1f5'}, excluded: {label: 'Excluded', icon: '–', fg: MUTED, bg: '#eef1f5'},
  unresolved: {label: 'Unresolved', icon: '?', fg: AMBER, bg: '#fdf4e3'},
};
const state = o => STATE[o] ?? STATE.pending;
const zoneLabel = tz => String(tz ?? '').replace(/#.*$/, '') === 'America/New_York' ? 'New York time (ET)' : String(tz ?? '').replace(/#.*$/, '');
export const humanDate = date => new Date(`${date}T12:00:00Z`).toLocaleDateString('en-GB', {weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC'});
const initials = name => String(name ?? '?').split(/\s+/).filter(w => /[A-Za-z0-9]/.test(w)).slice(0, 2).map(w => w[0].toUpperCase()).join('') || '?';

/** A verified logo, or a neat neutral initials badge (also what shows when images are blocked: the alt text). */
function badge(url, name, size) {
  if (url && /^https:\/\//.test(url)) return `<img src="${esc(url)}" width="${size}" height="${size}" alt="${esc(name)}" style="display:inline-block;vertical-align:middle;width:${size}px;height:${size}px;border:0;object-fit:contain">`;
  return `<span style="display:inline-block;vertical-align:middle;width:${size}px;height:${size}px;line-height:${size}px;border-radius:50%;background:#e6eaf0;color:${MUTED};font-size:${Math.max(8, Math.round(size * 0.42))}px;font-weight:700;text-align:center">${esc(initials(name))}</span>`;
}

/**
 * Representative preview when the list is long: outcome groups keep their share (each present outcome at least once),
 * so losses are never hidden. Summary totals always cover the whole cohort.
 */
export function previewRows(rows, max = PREVIEW_MAX) {
  if (rows.length <= max) return rows;
  const groups = new Map(); for (const r of rows) groups.set(r.outcome, [...(groups.get(r.outcome) ?? []), r]);
  const quota = new Map([...groups].map(([k, v]) => [k, Math.max(1, Math.floor(v.length / rows.length * max))]));
  let used = [...quota.values()].reduce((a, b) => a + b, 0);
  for (const [k, v] of [...groups].sort((a, b) => b[1].length - a[1].length)) { if (used >= max) break; if (quota.get(k) < v.length) { quota.set(k, quota.get(k) + 1); used++; } }
  const keep = new Set(); for (const [k, v] of groups) v.slice(0, quota.get(k)).forEach(r => keep.add(r));
  return rows.filter(r => keep.has(r));
}

// Headline: what Mnemba showed for each match and what happened (d.shown, shown-summary.mjs). Counts come from rows.
const NO_EST = {missing: 'not enough data', none: 'no pre-match forecast (listed too close to or after kick-off)', unconfirmed: 'kick-off time unconfirmed', awaiting: 'awaiting analysis'};
const sportName = k => k === 'basketball' ? 'NBA' : 'Football';
const unitOf = k => k === 'basketball' ? 'games' : 'matches';
const others = x => [['push', x.push], ['void', x.void], ['unresolved', x.unresolved], ['excluded', x.excluded]].map(([k, n]) => `${STATE[k].label} ${n}`).join(' · ');
const without = x => !x.matches ? 'No matches listed for this day.' : x.matches - x.shown ? `Without an estimate: ${x.matches - x.shown} (${Object.entries(x.withoutEstimate ?? {}).map(([c, n]) => `${NO_EST[c] ?? c} ${n}`).join(', ')})` : 'Every listed match had an estimate.';
export function shownText(k, x) {
  return [`${sportName(k).toUpperCase()}: ${x.matches} ${unitOf(k)} · ${x.withSavedForecast} with a forecast saved before kick-off · ${x.shown} estimates shown (${x.preference} model preferences, ${x.lean} most-likely leans${x.mostLikely ? `, ${x.mostLikely} most-likely selections (policy most-likely-1)` : ''})`,
    `  Correct ${x.correct} · Incorrect ${x.incorrect} · Pending ${x.pending} · ${others(x)}`,
    `  Hit rate ${pct(x.hitRate)} (${x.correct} of ${x.decisive} decisive; push, void, pending, unresolved and excluded are not in the denominator)`,
    `  ${without(x)}`, ...(x.possibleDuplicates ? [`  Possible duplicate listings (shown on the site, not counted): ${x.possibleDuplicates}`] : []),
    ...(x.displayEvidenceUnknown ? [`  Display evidence unknown for ${x.displayEvidenceUnknown} (kick-off before match cards went public on 3 Dec 2026)`] : [])];
}
function shownBlock(k, x) {
  return `<tr><td style="padding:14px 16px 2px;font-family:${FONT}"><div style="font-size:15px;font-weight:700;color:${NAVY}">${sportName(k)} · what Mnemba showed</div><div style="font-size:12px;color:${MUTED}">${x.matches} ${unitOf(k)} · ${x.withSavedForecast} with a forecast saved before kick-off · ${x.shown} estimates shown (${x.preference} model preferences, ${x.lean} leans${x.mostLikely ? `, ${x.mostLikely} most-likely selections` : ''})</div></td></tr>
<tr><td style="padding:4px 12px 4px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>${statCard('✓', x.correct, 'Correct', null, GREEN)}${statCard('✗', x.incorrect, 'Incorrect', null, RED)}${statCard('⏳', x.pending, 'Pending', null, AMBER)}${statCard('%', pct(x.hitRate), 'Hit rate', `${x.correct} of ${x.decisive} decisive`, NAVY)}</tr></table>
<div style="font-family:${FONT};font-size:12px;color:${MUTED};padding:6px 4px 0">${esc(others(x))} <span style="color:#8a94a3">(not in the hit rate)</span><br>${esc(without(x))}${x.possibleDuplicates ? `<br>Possible duplicate listings (not counted): ${x.possibleDuplicates}` : ''}${x.displayEvidenceUnknown ? `<br>Display evidence unknown for ${x.displayEvidenceUnknown}` : ''}</div></td></tr>`;
}

function statCard(icon, value, label, sub, color) {
  return `<td class="stat" width="25%" valign="top" style="padding:4px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border:1px solid ${LINE};border-top:3px solid ${color};border-radius:8px"><tr><td style="padding:10px 10px 9px;font-family:${FONT}">
<div style="font-size:12px;color:${MUTED}"><span aria-hidden="true" style="color:${color};font-weight:700">${icon}</span> ${esc(label)}</div>
<div style="font-size:22px;line-height:28px;font-weight:700;color:${INK}">${esc(value)}</div>${sub ? `<div style="font-size:11px;color:${MUTED}">${esc(sub)}</div>` : ''}</td></tr></table></td>`;
}

function bar(parts, label) {
  const total = parts.reduce((n, p) => n + p.value, 0);
  if (!total) return `<div style="font-size:12px;color:${MUTED};font-family:${FONT}">${esc(label)}: none yet</div>`;
  const cells = parts.filter(p => p.value > 0).map(p => `<td width="${Math.max(4, Math.round(p.value / total * 100))}%" style="background:${p.color};height:12px;font-size:0;line-height:0">&nbsp;</td>`).join('');
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-radius:6px;overflow:hidden;border-collapse:separate"><tr>${cells}</tr></table>
<div style="font-size:12px;color:${INK};margin-top:5px;font-family:${FONT}">${parts.map(p => `<span style="white-space:nowrap;margin-right:12px"><span aria-hidden="true" style="color:${p.color};font-weight:700">■</span> ${esc(p.text)}</span>`).join('')}</div>`;
}

function matchRow(r, logo = {}) {
  const st = state(r.outcome), score = r.final ? esc(r.final) : (r.outcome === 'pending' ? 'Awaiting result' : '–');
  return `<tr><td style="padding:9px 12px;border-top:1px solid ${LINE};font-family:${FONT}">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td style="font-size:14px;color:${INK};line-height:22px">${badge(logo.home, r.home, 20)}&nbsp;<span style="font-weight:600">${esc(r.home)}</span><br>${badge(logo.away, r.away, 20)}&nbsp;<span style="font-weight:600">${esc(r.away)}</span></td>
<td align="right" valign="middle" style="font-size:15px;font-weight:700;color:${INK};white-space:nowrap;padding-left:8px">${score}</td></tr>
<tr><td colspan="2" style="padding-top:6px;font-size:13px;color:${MUTED}">Pick: <span style="color:${INK};font-weight:600">${esc(r.selection)}</span> · est. ${pct(r.probability)}
&nbsp;<span style="display:inline-block;padding:1px 8px;border-radius:10px;background:${st.bg};color:${st.fg};font-weight:700;font-size:12px;white-space:nowrap"><span aria-hidden="true">${st.icon}</span> ${st.label}</span></td></tr></table></td></tr>`;
}

/** Plain-text and HTML bodies. options.logos: {[matchId]: {home, away, competition}} verified HTTPS logo URLs. */
export function renderDigest(d, {link = null, test = false, unsubscribeUrl = null, logos = {}, assetBase = 'https://aidanshamte.me', previewMax = PREVIEW_MAX} = {}) {
  const o = d.overview, tag = test ? '[TEST] ' : '', when = humanDate(d.date), zone = zoneLabel(d.timezone);
  const subject = `${tag}${d.correction ? "Corrected: " : ""}Mnemba Tips daily report – ${new Date(d.date + 'T12:00:00Z').toLocaleDateString('en-GB', {day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC'})}`;
  const others = [['push', o.push], ['void', o.void], ['excluded', o.excluded], ['unresolved', o.unresolved]].filter(([, n]) => n > 0), sh = d.shown ?? null;
  // Football estimates shown: a representative preview (every outcome kept); every row is in the full report and CSV.
  const shownRows = sh ? sh.football.rows.filter(r => r.selection && r.card !== 'duplicate') : [];
  const bb = d.basketball ?? {correct: 0, incorrect: 0, pending: 0, predictions: 0};
  let shown = previewRows(d.rows ?? [], previewMax);
  // Match-by-match sections for NBA games and experimental football picks (every row; no preview cap).
  const bbRows = sh ? sh.basketball.rows : (d.basketballRows ?? []), expRows = d.experimentalRows ?? [], lateRows = d.late ?? [];
  // Carry-over: earlier days' results that arrived or were corrected after their own report (not in this day’s totals).
  const lateText = r => `${r.date} · ${r.sport === 'basketball' ? 'NBA' : 'Football'} · ${r.home} v ${r.away}${r.final ? ' ' + r.final : ''} | ${r.selection ?? 'n/a'} | ${state(r.outcome).label}${r.kind === 'correction' ? ` (corrected; previously ${state(r.previously).label})` : ''}`;
  const bbAnalysis = r => 'strength' in r ? (r.selection ? `${strengthLabels(r.strength).kicker}: ${r.selection} (est. ${pct(r.probability)}) · ${state(r.outcome).label}${r.qualifiedNow ? ' · qualifying' : ''}${r.reason && r.outcome !== 'correct' && r.outcome !== 'incorrect' ? ` · ${r.reason}` : ''}` : r.reason ?? 'No forecast before tip-off') : r.qualifying ? `${r.selection} (est. ${pct(r.probability)}) · ${state(r.outcome).label}` : r.estimate ? `Estimate only: ${r.estimate.side} ${pct(r.estimate.probability)} · winner forecast ${state(r.winnerOutcome).label.toLowerCase()}` : 'No forecast before tip-off';
  const bbText = r => `- ${r.home} v ${r.away}${r.final ? ' ' + r.final : ''} | ${bbAnalysis(r)}${!r.qualifying && r.limitation ? ` | ${r.limitation}` : ''}`;
  const simpleRows = (list, cell) => list.map(r => `<tr><td style="padding:6px 8px;border-top:1px solid ${LINE};font-family:${FONT};font-size:13px;color:${INK}"><strong>${esc(r.home)} v ${esc(r.away)}</strong>${r.final ? ` <span style="color:${MUTED}">${esc(r.final)}</span>` : ''}<div style="font-size:12px;color:${MUTED}">${cell(r)}</div></td></tr>`).join('');
  const section = (title, note, body) => body ? `<tr><td style="padding:16px 16px 6px;font-family:${FONT}"><div style="font-size:15px;font-weight:700;color:${NAVY}">${title}</div><div style="font-size:12px;color:${MUTED}">${note}</div></td></tr><tr><td style="padding:0 8px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid ${LINE};border-radius:8px;overflow:hidden">${body}</table></td></tr>` : '';
  const extraSections = section(`NBA games · ${bbRows.length}`, 'Every game of the day. Winner and totals include overtime; whole-number lines push. Estimates are not validated selections. Games unfinished at report time are pending; their results appear in the next report’s carry-over.', simpleRows(bbRows, r => esc(bbAnalysis(r)) + (!r.qualifying && r.limitation ? ` · ${esc(r.limitation)}` : '')))
    + section(`Carry-over: settled or corrected since the previous report · ${lateRows.length}`, 'Matches from earlier days whose verified result arrived, or was corrected, after that day’s report. Not included in this day’s totals.', simpleRows(lateRows, r => `${esc(r.date)} · ${r.sport === 'basketball' ? 'NBA' : 'Football'} · ${esc(r.selection ?? 'n/a')} · ${esc(state(r.outcome).label)}${r.kind === 'correction' ? ` (corrected; previously ${esc(state(r.previously).label)})` : ''}`))
    + section(`Estimates that did not qualify · ${expRows.length}`, 'Shown with the check each did not pass; graded separately and not counted in the results above.', simpleRows(expRows, r => `${esc(r.selection ?? 'n/a')} (est. ${pct(r.probability)}) · ${esc(state(r.outcome).label)} · ${esc(r.reason ?? '')}`));
  // Learning from misses (miss-review.mjs): questions (hypotheses, not causes) for each wrong estimate, league goal trends,
  // and team patterns that survive a multiple-testing correction.
  const rv = d.review && !d.review.error ? d.review : null, missRows = rv ? rv.misses.slice(0, 12) : [];
  const leagueLine = l => `${l.goalsPerMatch} goals a match (model expected ${l.expectedPerMatch}) · over 2.5 in ${pct(l.over25)} · both scored in ${pct(l.btts)} · ${l.matches} matches${l.model !== 'in line with the model' ? ` · ${l.model}` : ''}`;
  const plainRows = list => list.map(x => `<tr><td style="padding:6px 8px;border-top:1px solid ${LINE};font-family:${FONT};font-size:13px;color:${INK}"><strong>${esc(x.title)}</strong><div style="font-size:12px;color:${MUTED}">${esc(x.body)}</div></td></tr>`).join('');
  const reviewSections = rv ? section(`What we got wrong: possible reasons to test · ${rv.misses.length}`, `Every estimate shown that turned out wrong, with the questions it raises.${rv.misses.length > missRows.length ? ` Showing the first ${missRows.length}.` : ''} These are hypotheses from the stored evidence, not proven causes. One miss proves nothing; repeated misses become patterns we test.`, simpleRows(missRows, r => `${esc(r.selection ?? 'n/a')} (est. ${pct(r.probability)})<br>${r.questions.map(q => `• ${esc(q)}`).join('<br>')}`))
    + section(`Goals by league · last ${rv.windowDays} days`, `Leagues with at least 15 graded matches; highest and lowest scoring. “Model expected” is the public model’s average expected goals for the same matches.`, plainRows([...rv.leagues.highest.map(l => ({title: `▲ ${l.league}`, body: leagueLine(l)})), ...rv.leagues.lowest.map(l => ({title: `▼ ${l.league}`, body: leagueLine(l)}))]))
    + section(`Questions we are testing · ${rv.teamsFlagged}`, rv.note, plainRows(rv.teams.map(t => ({title: `${t.team} (${t.league})`, body: t.question})))) : '';

  // Plain text (accurate alternative; same numbers and the same preview).
  const textFor = rows => [
    `${tag}MNEMBA TIPS · DAILY RESULTS`, `${when} · ${zone}`, ...(d.correction ? [`CORRECTED EDITION (version ${d.correction.version}): ${d.correction.reason}`] : []), '',
    ...(sh ? ['WHAT MNEMBA SHOWED, AND WHAT HAPPENED', ...shownText('football', sh.football), ...shownText('basketball', sh.basketball), '', `QUALIFYING PICKS (validated selection policy): ${o.matchesWithPrimaryPick} · correct ${o.correct}, incorrect ${o.incorrect}, pending ${o.pending}`] : [
    `Correct: ${o.correct}   Incorrect: ${o.incorrect}   Pending: ${o.pending}`,
    `Hit rate: ${pct(o.hitRate)} (${o.correct} of ${o.decisive} decisive picks)`]),
    ...(others.length ? [others.map(([k, n]) => `${state(k).label}: ${n}`).join('   ')] : []),
    `Forecast coverage: ${o.matchesWithForecast} of ${o.distinctMatches} matches had a saved forecast; ${o.matchesWithPrimaryPick} had a published primary pick (counted like the homepage in ${zone}).`,
    ...(bb.games == null && bb.predictions ? [`Basketball winner forecasts: ${bb.correct} correct, ${bb.incorrect} incorrect, ${bb.pending} pending`] : []),
    '', `Model check: ${d.improvement?.verdict ?? 'n/a'}`,
    ...(d.improvement?.statCandidate ? [`Statistical candidate (shadow): ${d.improvement.statCandidate.decision}`] : []),
    ...researchLines(d),
    ...(d.pipeline ? ['', 'Improvement pipeline (new data collected → validated → model changes tested → measured results → production decision):', ...pipelineLines(d.pipeline).map(l => `- ${l}`), d.pipeline.note] : []),
    ...(d.operations?.coverage ? [`Forecast coverage (${d.operations.coverage.eligibilityVersion}): ${d.operations.coverage.forecastBeforeKickoff} of ${d.operations.coverage.played} played matches forecast before kickoff; ${d.operations.coverage.eligibleForecast} of ${d.operations.coverage.eligible} eligible. Missed: ${Object.entries(d.operations.coverage.missed).map(([k, v]) => `${v} ${k}`).join('; ') || 'none'}.`] : []),
    ...(d.experimentalPicks ? [`Experimental picks (graded separately, not counted above): ${d.experimentalPicks}${d.experimentalResults ? ` · ${d.experimentalResults.correct} correct, ${d.experimentalResults.incorrect} incorrect, ${d.experimentalResults.pending} pending, ${d.experimentalResults.excluded} excluded` : ''}`] : []),
    ...(d.aiExperiment ? [`AI experiment: ${d.aiExperiment.packages} frozen matches; ${Object.entries(d.aiExperiment.assessments).map(([k, v]) => `${k} ${v.ok} valid`).join(', ') || 'no assessments yet'}. ${d.aiExperiment.decision}`] : []),
    ...((d.markets ?? []).filter(m => m.decisive > 0).length ? ['Stated vs observed (30 days): ' + d.markets.filter(m => m.decisive > 0).slice(0, 6).map(m => `${m.key} ${pct(m.meanStatedProbability)} stated / ${pct(m.hitRate)} observed (${m.correct}/${m.decisive})`).join('; ')] : []),
    '',
    rows.length < (d.rows ?? []).length ? `PICKS (showing ${rows.length} of ${d.rows.length}; every record is in the full report)` : `PICKS (${rows.length})`,
    ...rows.map(r => `- ${r.league}: ${r.home} v ${r.away}${r.final ? ' ' + r.final : ''} | ${r.selection} (est. ${pct(r.probability)}) | ${state(r.outcome).label}`),
    ...(bbRows.length ? ['', `NBA GAMES (${bbRows.length}; winner and totals include overtime)`, ...bbRows.map(bbText), ...(bbRows.some(r => (r.estimate && r.winnerOutcome === 'pending') || r.outcome === 'pending') ? ['(Pending games were unfinished or not yet verified at report time; their results appear in the next report’s carry-over.)'] : [])] : []),
    ...(expRows.length ? ['', `ESTIMATES THAT DID NOT QUALIFY (${expRows.length}; graded separately)`, ...expRows.map(r => `- ${r.home} v ${r.away}${r.final ? ' ' + r.final : ''} | ${r.selection ?? 'n/a'} (est. ${pct(r.probability)}) | ${state(r.outcome).label} | ${r.reason ?? ''}`)] : []),
    ...(lateRows.length ? ['', `CARRY-OVER: SETTLED OR CORRECTED SINCE THE PREVIOUS REPORT (${lateRows.length}; not included in this day’s totals)`, ...lateRows.map(r => `- ${lateText(r)}`)] : []),
    ...(rv ? ['', `WHAT WE GOT WRONG: POSSIBLE REASONS TO TEST (${rv.misses.length}; hypotheses, not proven causes)`, ...missRows.flatMap(r => [`- ${r.league}: ${r.home} v ${r.away}${r.final ? ' ' + r.final : ''} | ${r.selection ?? 'n/a'} (est. ${pct(r.probability)})`, ...r.questions.map(q => `    • ${q}`)]),
      '', `GOALS BY LEAGUE (last ${rv.windowDays} days)`, ...rv.leagues.highest.map(l => `▲ ${l.league}: ${leagueLine(l)}`), ...rv.leagues.lowest.map(l => `▼ ${l.league}: ${leagueLine(l)}`),
      '', `QUESTIONS WE ARE TESTING (${rv.teamsFlagged})`, ...rv.teams.map(t => `- ${t.question}`), rv.note] : []),
    '', ...(d.notes ?? []), ...(link ? ['', `View full report: ${link}`] : []),
    '', 'You receive this because you were added as a Mnemba Tips report recipient.', ...(unsubscribeUrl ? [`Stop these daily reports: ${unsubscribeUrl}`] : []),
  ].join('\n');

  const htmlFor = (rows, shownPreview = []) => {
    const leagueOf = list => { const m = new Map(); for (const r of list) m.set(r.league, [...(m.get(r.league) ?? []), r]); return [...m].map(([league, l]) => `<tr><td style="padding:10px 12px 6px;background:${BG};font-family:${FONT};font-size:12px;font-weight:700;color:${NAVY};text-transform:uppercase;letter-spacing:.4px">${badge(logos[l[0].matchId]?.competition, league, 16)}&nbsp; ${esc(league)}</td></tr>${l.map(r => matchRow(r, logos[r.matchId])).join('')}`).join(''); };
    const shownSection = sh ? `<div style="font-size:15px;font-weight:700;color:${NAVY}">Football estimates shown · ${shownRows.length}</div><div style="font-size:12px;color:${MUTED}">${shownPreview.length < shownRows.length ? `Showing ${shownPreview.length} of ${shownRows.length}, every outcome represented; all rows are in the full report and CSV.` : 'Every estimate shown for the day.'} Not validated selections.</div></td></tr><tr><td style="padding:0 8px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid ${LINE};border-radius:8px;overflow:hidden">${leagueOf(shownPreview) || `<tr><td style="padding:14px;font-family:${FONT};font-size:13px;color:${MUTED}">No estimates were shown for this day.</td></tr>`}</table></td></tr><tr><td style="padding:16px 16px 6px;font-family:${FONT}">` : '';
    const byLeague = new Map(); for (const r of rows) byLeague.set(r.league, [...(byLeague.get(r.league) ?? []), r]);
    const leagueBlocks = [...byLeague].map(([league, list]) => {
      const clogo = logos[list[0].matchId]?.competition;
      return `<tr><td style="padding:10px 12px 6px;background:${BG};font-family:${FONT};font-size:12px;font-weight:700;color:${NAVY};text-transform:uppercase;letter-spacing:.4px">${badge(clogo, league, 16)}&nbsp; ${esc(league)}</td></tr>${list.map(r => matchRow(r, logos[r.matchId])).join('')}`;
    }).join('');
    const markets = (d.markets ?? []).filter(m => m.decisive > 0).slice(0, 6);
    const marketTable = markets.length ? `<tr><td style="padding:16px 16px 4px;font-family:${FONT}"><div style="font-size:15px;font-weight:700;color:${NAVY}">Stated vs observed · last 30 days</div><div style="font-size:12px;color:${MUTED}">Average estimated chance of the picks against how often they were correct.</div></td></tr>
<tr><td style="padding:4px 16px 8px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-family:${FONT};font-size:13px;color:${INK}">${markets.map(m => `<tr><td style="padding:5px 0;border-top:1px solid ${LINE}">${esc(m.key)}</td><td align="right" style="padding:5px 0 5px 8px;border-top:1px solid ${LINE};white-space:nowrap">stated ${pct(m.meanStatedProbability)} · observed ${pct(m.hitRate)}</td><td align="right" style="padding:5px 0 5px 8px;border-top:1px solid ${LINE};white-space:nowrap;color:${MUTED};font-size:12px">${m.correct}/${m.decisive}</td></tr>`).join('')}</table></td></tr>` : '';
    const leagues = (d.leagues ?? []).filter(l => l.decisive > 0).slice(0, 6);
    const leagueTable = leagues.length ? `<tr><td style="padding:16px 16px 4px;font-family:${FONT}"><div style="font-size:15px;font-weight:700;color:${NAVY}">Leagues · last 30 days</div><div style="font-size:12px;color:${MUTED}">Sample sizes shown. Fewer than 20 decisive picks is not enough evidence to judge a league.</div></td></tr>
<tr><td style="padding:4px 16px 8px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-family:${FONT};font-size:13px;color:${INK}">${leagues.map(l => `<tr><td style="padding:5px 0;border-top:1px solid ${LINE}">${esc(l.key)}</td><td align="right" style="padding:5px 0 5px 8px;border-top:1px solid ${LINE};white-space:nowrap">${l.correct}/${l.decisive} · ${pct(l.hitRate)}</td><td align="right" style="padding:5px 0 5px 8px;border-top:1px solid ${LINE};color:${l.status.startsWith('investigate') ? RED : MUTED};font-size:12px">${esc(l.status)}</td></tr>`).join('')}</table></td></tr>` : '';
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light"><title>${esc(subject)}</title>
<style>@media (max-width:520px){.stat{display:inline-block!important;width:50%!important;box-sizing:border-box}.wrap{padding:0!important}}</style></head>
<body style="margin:0;padding:0;background:${BG};-webkit-text-size-adjust:100%">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(`${o.correct} correct, ${o.incorrect} incorrect, ${o.pending} pending · hit rate ${pct(o.hitRate)} of ${o.decisive} decisive`)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${BG}"><tr><td class="wrap" align="center" style="padding:16px 8px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid ${LINE}">
<tr><td style="background:${NAVY};padding:14px 16px;font-family:${FONT}"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td width="44" valign="middle"><img src="${esc(assetBase)}/brand/mnemba-tips-emblem-128.png" width="40" height="40" alt="Mnemba Tips" style="display:block;width:40px;height:40px;border:0;border-radius:8px"></td>
<td valign="middle" style="padding-left:10px"><div style="font-size:17px;font-weight:800;color:#ffffff;letter-spacing:.2px">Mnemba Tips</div><div style="font-size:12px;font-weight:700;color:${GOLD};letter-spacing:1.2px">DAILY RESULTS</div></td>
<td align="right" valign="middle" style="font-size:12px;color:#c9d3e0;line-height:17px">${esc(when)}<br>${esc(zone)}</td></tr></table></td></tr>
${test ? `<tr><td style="background:#fdf4e3;color:${AMBER};font-family:${FONT};font-size:12px;font-weight:700;padding:6px 16px">TEST MESSAGE — not a scheduled report</td></tr>` : ''}
${d.correction ? `<tr><td style="background:#fdf4e3;color:${AMBER};font-family:${FONT};font-size:12px;font-weight:700;padding:6px 16px">CORRECTED EDITION (version ${esc(d.correction.version)}) — ${esc(d.correction.reason)}</td></tr>` : ''}
${sh ? shownBlock('football', sh.football) + shownBlock('basketball', sh.basketball) + `<tr><td style="padding:14px 16px 2px;font-family:${FONT}"><div style="font-size:15px;font-weight:700;color:${NAVY}">Qualifying picks · ${o.matchesWithPrimaryPick}</div><div style="font-size:12px;color:${MUTED}">Published picks that passed the validated selection policy: ${o.correct} correct, ${o.incorrect} incorrect, ${o.pending} pending. Estimates above are not validated selections.</div></td></tr>` : ''}
${sh ? '' : `<tr><td style="padding:14px 12px 4px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
${statCard('✓', o.correct, 'Correct', null, GREEN)}${statCard('✗', o.incorrect, 'Incorrect', null, RED)}${statCard('⏳', o.pending, 'Pending', null, AMBER)}${statCard('%', pct(o.hitRate), 'Hit rate', `${o.correct} of ${o.decisive} decisive`, NAVY)}
</tr></table>${others.length ? `<div style="font-family:${FONT};font-size:12px;color:${MUTED};padding:6px 4px 0">${others.map(([k, n]) => `${state(k).label}: ${n}`).join(' · ')} <span style="color:#8a94a3">(not counted in the hit rate)</span></div>` : ''}</td></tr>
<tr><td style="padding:12px 16px 2px;font-family:${FONT}"><div style="font-size:13px;font-weight:700;color:${NAVY};margin-bottom:6px">Decisive picks</div>${bar([{value: o.correct, color: GREEN, text: `${o.correct} correct`}, {value: o.incorrect, color: RED, text: `${o.incorrect} incorrect`}], 'Decisive picks')}</td></tr>`}
<tr><td style="padding:12px 16px 4px;font-family:${FONT}"><div style="font-size:13px;font-weight:700;color:${NAVY};margin-bottom:6px">Forecast coverage <span style="font-weight:400;color:${MUTED}">(not accuracy)</span></div>${bar([{value: o.matchesWithForecast, color: NAVY, text: `${o.matchesWithForecast} with a forecast`}, {value: Math.max(0, o.distinctMatches - o.matchesWithForecast), color: '#c8d0dc', text: `${Math.max(0, o.distinctMatches - o.matchesWithForecast)} without`}], 'Coverage')}<div style="font-size:12px;color:${MUTED};margin-top:3px">${o.distinctMatches} matches in total · ${o.matchesWithPrimaryPick} with a published primary pick</div></td></tr>
<tr><td style="padding:16px 16px 6px;font-family:${FONT}">${shownSection}<div style="font-size:15px;font-weight:700;color:${NAVY}">${sh ? 'Qualifying picks' : 'Picks'}</div><div style="font-size:12px;color:${MUTED}">${rows.length < (d.rows ?? []).length ? `Showing ${rows.length} of ${d.rows.length}, with every outcome represented. All records are in the full report.` : `All ${rows.length} published primary picks.`}</div></td></tr>
<tr><td style="padding:0 8px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid ${LINE};border-radius:8px;overflow:hidden">${leagueBlocks || `<tr><td style="padding:14px;font-family:${FONT};font-size:13px;color:${MUTED}">No published primary picks for this day.</td></tr>`}</table></td></tr>
${extraSections}${reviewSections}${marketTable}${leagueTable}
<tr><td style="padding:12px 16px;font-family:${FONT}"><div style="background:${BG};border-left:3px solid ${GOLD};padding:10px 12px;font-size:13px;color:${INK}"><strong>Model check:</strong> ${esc(d.improvement?.verdict ?? 'n/a')}${researchLines(d).map(l => `<br><span style="color:${MUTED};font-size:12px">${esc(l)}</span>`).join('')}${d.pipeline ? `<br><span style="color:${INK};font-size:12px"><strong>Improvement pipeline</strong> (collected → validated → tested → measured → decision)</span>${pipelineLines(d.pipeline).map(l => `<br><span style="color:${MUTED};font-size:12px">${esc(l)}</span>`).join('')}<br><span style="color:${MUTED};font-size:12px">${esc(d.pipeline.note)}</span>` : ''}${d.improvement?.statCandidate ? `<br><span style="color:${MUTED};font-size:12px">Statistical candidate (shadow): ${esc(d.improvement.statCandidate.decision)}</span>` : ''}${bb.predictions ? `<br><span style="color:${MUTED};font-size:12px">Basketball winner forecasts: ${bb.correct} correct, ${bb.incorrect} incorrect, ${bb.pending} pending.</span>` : ''}${(d.late ?? []).length ? `<br><span style="color:${MUTED};font-size:12px">${d.late.length} earlier pick${d.late.length === 1 ? '' : 's'} settled since the last report (see full report).</span>` : ''}${d.experimentalPicks ? `<br><span style="color:${MUTED};font-size:12px">Experimental picks (not qualified, graded separately): ${d.experimentalPicks} · ${d.experimentalResults ? `${d.experimentalResults.correct} correct, ${d.experimentalResults.incorrect} incorrect, ${d.experimentalResults.pending} pending, ${d.experimentalResults.excluded} excluded` : ''}.</span>` : ''}${(d.identityReview ?? []).length ? `<br><span style="color:${MUTED};font-size:12px">${d.identityReview.length} possible duplicate match record${d.identityReview.length === 1 ? '' : 's'} flagged for identity review (not merged).</span>` : ''}${d.aiExperiment ? `<br><span style="color:${MUTED};font-size:12px">AI experiment: ${d.aiExperiment.packages} frozen matches; ${Object.entries(d.aiExperiment.assessments).map(([k, v]) => `${esc(k)} ${v.ok} valid`).join(', ') || 'no assessments yet'}. ${esc(d.aiExperiment.decision)}</span>` : ''}${d.operations?.coverage ? `<br><span style="color:${MUTED};font-size:12px">Forecast coverage (${esc(d.operations.coverage.eligibilityVersion)}): ${d.operations.coverage.forecastBeforeKickoff} of ${d.operations.coverage.played} played matches forecast before kickoff; ${d.operations.coverage.eligibleForecast} of ${d.operations.coverage.eligible} eligible. ${Object.entries(d.operations.coverage.missed).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, v]) => `${v} ${esc(k.toLowerCase())}`).join('; ')}${d.operations.coverage.pending ? `; ${d.operations.coverage.pending} still pending` : ''}.</span>` : ''}${d.operations && (d.operations.liveWithoutFinalInWindow || d.operations.liveWithoutFinalOlderUnresolved) ? `<br><span style="color:${MUTED};font-size:12px">Operations: live records without a confirmed final: ${d.operations.liveWithoutFinalInWindow} within the 30-day retry window, ${d.operations.liveWithoutFinalOlderUnresolved} older (unresolved; never graded as losses).</span>` : ''}</div></td></tr>
${link ? `<tr><td align="center" style="padding:6px 16px 16px"><table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="background:${NAVY};border-radius:8px"><a href="${esc(link)}" style="display:inline-block;padding:12px 22px;font-family:${FONT};font-size:15px;font-weight:700;color:#ffffff;text-decoration:none">View full report</a></td></tr></table></td></tr>` : ''}
<tr><td style="padding:12px 16px 16px;border-top:1px solid ${LINE};font-family:${FONT};font-size:11px;line-height:16px;color:${MUTED}">${(d.notes ?? []).map(esc).join('<br>')}<br><br>You receive this because you were added as a Mnemba Tips report recipient.${unsubscribeUrl ? ` <a href="${esc(unsubscribeUrl)}" style="color:${MUTED}">Stop these daily reports</a>.` : ''}</td></tr>
</table></td></tr></table></body></html>`;
  };
  let shownPreview = previewRows(shownRows, previewMax), html = htmlFor(shown, shownPreview);
  // Keep under Gmail's clipping limit: shrink the preview (still representative) until it fits.
  // previewRows keeps at least one row per outcome, so a preview cannot always shrink to 6 (seven outcomes exist): stop
  // when neither preview shrinks any further. An over-budget email is clipped by Gmail; an endless loop here blocked the
  // event loop and killed every hourly run of 2026-12-07 at its 300 s limit (deadline timers cannot fire).
  for (let i = 0; Buffer.byteLength(html) > HTML_BUDGET && i < 50; i++) {
    const nextPreview = shownPreview.length > 6 ? previewRows(shownRows, Math.floor(shownPreview.length * 0.8)) : shownPreview;
    const nextShown = shown.length > 6 ? previewRows(d.rows ?? [], Math.floor(shown.length * 0.8)) : shown;
    if (nextPreview.length >= shownPreview.length && nextShown.length >= shown.length) break;
    shownPreview = nextPreview; shown = nextShown; html = htmlFor(shown, shownPreview);
  }
  return {subject, text: textFor(shown), html, shown: shown.length};
}

/** Experiment and monitoring lines (prospective shadow evaluations; never mixed into the pick counts). */
export function researchLines(d) {
  const r = d.research ?? {}, out = [], p = v => v == null ? 'n/a' : formatChance(v), bb = d.basketball ?? {};
  if (bb.games != null) out.push(`NBA: ${bb.games} games, ${bb.predictions} forecast before tip-off (winner ${bb.correct} correct, ${bb.incorrect} incorrect, ${bb.pending} pending); ${bb.selections?.qualifying ?? 0} validated-market selections (${bb.selections?.correct ?? 0} correct, ${bb.selections?.incorrect ?? 0} incorrect, ${bb.selections?.push ?? 0} push, ${bb.selections?.pending ?? 0} pending). Winner and totals include overtime.`);
  const sp = r.shadowSelection; if (sp?.state === 'prospective') out.push(`Selection policy ${sp.version} (shadow, prospective): ${sp.picks} picks from ${sp.forecasts} forecasts; ${sp.settled} settled, ${sp.correct} correct (${p(sp.hitRate)} vs stated ${p(sp.meanStated)}).`);
  const fg = r.firstGoal; if (fg?.state === 'prospective') out.push(`First-goal timing ${fg.version} (experimental): ${fg.settled} settled, ${fg.unresolved} unresolved; log loss ${fg.logLoss ?? 'n/a'} vs baseline ${fg.baselineLogLoss ?? 'n/a'}.`);
  const me = r.marketEvidence30d; if (me?.state === 'scored') { const top = Object.entries(me.markets).filter(([, v]) => v.n >= 50 && v.brierSkill != null).sort((a, b) => b[1].brierSkill - a[1].brierSkill); if (top.length) out.push(`Market skill vs own base rate (30 days, ${me.matches} matches): best ${top.slice(0, 3).map(([k, v]) => `${k.replace(/\|+/g, ' ').trim()} ${v.brierSkill}`).join(', ')}; weakest ${top.slice(-2).map(([k, v]) => `${k.replace(/\|+/g, ' ').trim()} ${v.brierSkill}`).join(', ')}.`); }
  const P = r.profiles;
  if (P && !P.error) {
    const fl = P.football, bl = P.basketball, lat = l => l ? `median ${l.medianMin} min, 90% within ${l.p90Min} min of the final being recorded` : 'latency n/a';
    out.push(`What changed (team profiles, ${P.rules.football} / ${P.rules.basketball}): ${fl.updates} football and ${bl.updates} NBA results learned (${lat(fl.latency)}); ${fl.corrections} corrected result(s) replayed; corners/cards learned for ${fl.statsApplied} matches, missing for ${fl.statsMissing}.${P.caughtUp === false ? ` Historical backlog still processing (${P.backlog} matches).` : ''}`);
    const big = [...(fl.notable ?? []), ...(bl.notable ?? [])].slice(0, 3); if (big.length) out.push(`Largest profile changes: ${big.map(x => `${x.names.join(' v ')} ${x.score.join('-')} (profiles after ${x.n.join(' and ')} matches)`).join('; ')}. Small samples are provisional.`);
    const E = P.evaluation, v = x => x ? `${x.verdict}: log-loss change ${x.logLossDelta} (95% CI ${(x.ci95 ?? ['n/a', 'n/a']).join(' to ')}) on ${x.matches ?? x.games} matches` : 'not evaluated yet';
    out.push(`Did adaptation help? Football profile shadow vs unchanged production, same matches in time order: ${v(E?.football)}. NBA: ${v(E?.basketball)}. ${P.numericUse}`);
  } else out.push('Team profiles: not processed yet.');
  const L = r.learning;
  if (L) {
    out.push(`What Mnemba learned (football, pre-match): ${L.examples} verified matches evaluated (${L.newExamples} new). ${L.weaknesses.length ? 'Supported patterns: ' + L.weaknesses.map(w => `${w.hypothesis} [n=${w.n}, ${w.estimate} (${w.ci95.join(' to ')})]`).join('; ') : 'No recurring weakness supported by the data.'}`);
    out.push(`Candidate ${L.candidate} (home goals x${L.params.a}, away x${L.params.b}, low-score dependence ${L.params.rho}): held-out log-loss change ${L.heldOut.logLossDelta} (95% CI ${L.heldOut.ci95.join(' to ')}) on ${L.heldOut.matches} later matches -> ${L.heldOut.verdict}. Prospective: ${L.prospective?.prospectiveMatches ?? 0} of ${L.prospective?.required ?? 300} new matches; ${L.prospective?.state ?? 'collecting'}. Production unchanged unless a candidate qualifies and is released after review.`);
  } else out.push('What Mnemba learned: no learning cycle has run yet; production is unchanged.');
  const pairs = d.operations?.statPairs; if (pairs) out.push(`stat-features-1 vs production: ${pairs.byStatus['graded-both'] ?? 0} of ${pairs.required} graded paired matches (${Object.entries(pairs.byStatus).map(([k, v]) => `${v} ${k}`).join(', ')}). Not promoted.`);
  const lh = d.operations?.liveHealth; if (lh) out.push(`Live data: ${lh.stuckOver4h} matches still marked in play 4 h+ after kickoff without a confirmed final (kept unresolved).`);
  const w = d.operations?.watchdog; if (w) out.push(w.problems?.length ? `Watchdog: ${w.problems.length} problem(s): ${w.problems.slice(0, 3).join('; ')}` : 'Watchdog: no operational problems at last check.');
  return out;
}
