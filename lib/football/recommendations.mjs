import {loadSelectionPolicy, SelectionPolicyUnavailable} from './selection-policy.mjs';
import {scoreDistribution} from './temporal.mjs';
import {marketOptions,priceMarket,MARKET_SCOPE,settleMarket} from './market-registry.mjs';
import {matchState,analysisCutoff} from './match-state.mjs';
import {savedEstimate} from './estimates.mjs';
import {priorityFor} from './priority-coverage.mjs';
import {matchdayRange,inMatchday} from './matchday.mjs';
import {digest} from './digest.mjs';
import {analysisStates} from './analysis-states.mjs';
import {privateCompetitions} from './identity-migration.mjs';
import {teamTokens} from './source-verify.mjs';
import {GOAL_CAL,GOAL_CAL_CACHE,primaryModel} from './goal-calibration.mjs';
import {COMPOSITE,RESULT_FAMILY,priceResultFamily} from './composite.mjs';
import {SELECTION_POLICY,mostLikelyFootball} from './selection-policy.mjs';
import {matchCards,cardCounts} from './match-cards.mjs';
import {settleFootballPick} from './settlement.mjs';
import {matchObservedAt} from './inplay.mjs';

// Identity: matches are merged ONLY through the canonical identity system (fixture_identities). A name/time heuristic
// may FLAG a possible duplicate for review but never merges it (PR #79 merged on overlapping tokens: unsafe).
const MARKERS = /\b(women|womens|ladies|fem(enino|enina|inin)?|w|u-?\d{2}|under ?\d{2}|youth|reserves?|ii|b)\b/gi;
const markers = n => [...String(n ?? '').toLowerCase().matchAll(MARKERS)].map(m => m[0].replace(/[^a-z0-9]/g, '')).sort().join(',');
/** Strict review flag: different providers, kickoffs within 15 min, same country, same women/youth/reserve markers, and
 * distinctive tokens agreeing for home-with-home and away-with-away. Ambiguous cases are left separate. */
/** Add every other provider record of the same canonical matches (any date), so a match is judged by its best record. */
export async function withLinkedRecords(s, raw) {
  const seen = new Set(raw.map(f => f.id)), ids = [...seen], canon = new Set(), extra = [];
  for (let i = 0; i < ids.length; i += 400) { const c = ids.slice(i, i + 400); for (const r of await s.all(`SELECT canonical_id FROM fixture_identities WHERE fixture_id IN (${c.map(() => '?').join(',')})`, ...c)) canon.add(r.canonical_id); }
  const cs = [...canon];
  for (let i = 0; i < cs.length; i += 400) { const c = cs.slice(i, i + 400); for (const r of await s.all(`SELECT f.id,f.payload,f.updated_at FROM fixtures f JOIN fixture_identities i ON i.fixture_id=f.id WHERE i.canonical_id IN (${c.map(() => '?').join(',')})`, ...c)) if (!seen.has(r.id)) { seen.add(r.id); extra.push({...JSON.parse(r.payload), _updatedAt: Number(r.updated_at)}); } }
  return [...raw, ...extra];
}
export function possibleDuplicate(a, b) {
  if (!a || !b || a.id === b.id || a.provider === b.provider) return false;
  if (Math.abs(Number(a.startsAt) - Number(b.startsAt)) > 15 * 60000) return false;
  const ca = a.competition?.country?.name, cb = b.competition?.country?.name; if (ca && cb && ca !== cb) return false;
  for (const side of ['home', 'away']) { if (markers(a[side]?.name) !== markers(b[side]?.name)) return false; const A = new Set(teamTokens(a[side]?.name)), B = teamTokens(b[side]?.name); if (!A.size || !B.some(t => A.has(t))) return false; }
  return markers(a.competition?.name) === markers(b.competition?.name);
}
export const marketKey = o => o?.market === 'total' ? `total ${o.line}` : o?.market;
/** Qualification groups never mix rule versions, markets, selections or lines. */
// Picks from the calibrated public model (poisson-temporal-2) are a different model: their record is kept separately
// (key suffix @model) and never pooled with poisson-temporal-1 picks. Keys of earlier picks are unchanged.
// Composite sf1-pt2-1: result-family picks (priced from stat-features-1) start their own record (@sf1-pt2-1); its goal-market
// picks are priced exactly like poisson-temporal-2's, so they share that record.
export const qualifierModel = rec => { const o = rec?.primary ?? rec; return rec?.modelVersion === COMPOSITE.model ? (RESULT_FAMILY.has(o?.market) ? COMPOSITE.model : GOAL_CAL.model) : rec?.modelVersion === GOAL_CAL.model ? GOAL_CAL.model : null; };
export const qualificationKey = (rec) => { const o = rec?.primary ?? rec, rule = rec?.ruleVersion ?? 'unknown-rule', m = qualifierModel(rec); return [m ? `${rule}@${m}` : rule, o?.market, o?.selection ?? '', o?.line ?? ''].join('|'); };
/**
 * Prospective qualification rule 'market-qualification-2' (fixed before use; replaces market-validation-1, whose
 * "validated" label overstated what 50 results without a significant shortfall can show):
 *   meets-provisional-criteria: >= 100 decisive first-published picks in 90 days for this rule version + market +
 *     selection + line, the 95% Wilson lower bound of the hit rate >= mean stated probability - 0.05, AND the stated
 *     probabilities score a lower Brier than a constant equal to the observed hit rate (they discriminate).
 *   insufficient-sample: fewer than 100 decisive. shortfall-or-uncertain: otherwise.
 * Only 'meets-provisional-criteria' picks are Top picks; this is provisional evidence, not proof of reliability.
 */
// market-qualification-3 (2026-12-01) replaces -2, whose calibration test was statistically biased: it required the
// Wilson 95% LOWER bound to reach stated-5 pts, so a perfectly calibrated 70% selection failed until ~320 settled picks
// (at 100 it fails most of the time). Now, per rule|market|selection|line: >=100 settled picks; observed hit rate within
// 5 pts of the mean stated chance; stated chances not significantly overconfident (Wilson 95% UPPER bound >= mean stated);
// and Brier score lower than a constant equal to the observed rate (the stated chances discriminate). Applied identically
// on every surface. On 2026-12-01 production data it qualifies nothing (both large cohorts are 10+ pts overconfident).
export const MARKET_RULE = {version: 'market-qualification-3', minDecisive: 100, tolerance: 0.05, windowDays: 90};
// Qualification conclusions are cached UNDER THE RULE VERSION, and entries computed under another rule are ignored
// (fail closed: experimental), so no surface can claim the current rule while serving an older rule's conclusions.
export const QUALIFICATION_CACHE = `market-qualification:${MARKET_RULE.version}`;
export async function qualificationData(s) { const d = (await s.cache(QUALIFICATION_CACHE))?.data; if (!d) return null; const v = Object.values(d); if (!v.every(x => x?.rule === MARKET_RULE.version)) return null;
  // Walk-forward record of the calibrated model (goal-calibration.mjs): shown as uncertainty context, never as qualification.
  Object.defineProperty(d, 'retrospective', {value: (await s.cache(GOAL_CAL_CACHE))?.data?.retrospective ?? null, enumerable: false}); return d; }
const wilson = (k, n, sign, z = 1.96) => { if (!n) return sign < 0 ? 0 : 1; const p = k / n, d = 1 + z * z / n; return (p + z * z / (2 * n) + sign * z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / d; }, wilsonLow = (k, n) => wilson(k, n, -1), wilsonHigh = (k, n) => wilson(k, n, 1);
export async function marketQualification(s) {
  const lists = await s.all('SELECT id,published_at,rule_version,payload FROM recommendation_lists WHERE published_at>=? ORDER BY published_at', s.now() - MARKET_RULE.windowDays * 86400000), first = new Map();
  for (const l of lists) for (const p of JSON.parse(l.payload).selection ?? []) { const k = p.canonicalId ?? p.fixtureId; if (Number(l.published_at) < p.kickoff && p.recommendation?.primary && !first.has(k)) first.set(k, {...p, listId: l.id, ruleVersion: p.recommendation.ruleVersion ?? l.rule_version}); }
  const agg = {};
  for (const p of first.values()) { const g = await s.one('SELECT payload FROM recommendation_grades WHERE list_id=? AND fixture_id=? ORDER BY recorded_at DESC LIMIT 1', p.listId, p.fixtureId), st = g ? JSON.parse(g.payload).settlement : null; if (!['win', 'loss'].includes(st)) continue;
    // The model version is stored beside the recommendation in a published list (p.modelVersion), not inside it.
    const k = qualificationKey({...p.recommendation, ruleVersion: p.ruleVersion, modelVersion: p.recommendation.modelVersion ?? p.modelVersion}), a = agg[k] ??= {decisive: 0, correct: 0, stated: 0, list: []}, pr = p.recommendation.primary.probabilities.win; a.decisive++; a.correct += st === 'win'; a.stated += pr; a.list.push([pr, st === 'win' ? 1 : 0]); }
  return Object.fromEntries(Object.entries(agg).map(([k, a]) => {
    const hit = a.correct / a.decisive, stated = a.stated / a.decisive, low = wilsonLow(a.correct, a.decisive), high = wilsonHigh(a.correct, a.decisive);
    const brier = a.list.reduce((n, [p, y]) => n + (p - y) ** 2, 0) / a.decisive, constant = a.list.reduce((n, [, y]) => n + (hit - y) ** 2, 0) / a.decisive;
    const status = a.decisive < MARKET_RULE.minDecisive ? 'insufficient-sample' : hit >= stated - MARKET_RULE.tolerance && high >= stated && brier < constant ? 'meets-provisional-criteria' : 'shortfall-or-uncertain';
    const reason = status === 'insufficient-sample' ? `only ${a.decisive} settled picks (${MARKET_RULE.minDecisive} needed)` : `observed ${Math.round(hit * 100)}% (95% lower bound ${Math.round(low * 100)}%) vs stated ${Math.round(stated * 100)}% over ${a.decisive}${status === 'meets-provisional-criteria' ? '' : brier >= constant ? '; stated chances do not beat a constant' : ''}`;
    return [k, {rule: MARKET_RULE.version, decisive: a.decisive, correct: a.correct, hitRate: hit, meanStated: stated, wilsonLow: low, wilsonHigh: high, brier, constantBrier: constant, status, reason}]; }));
}
/** Not a qualifying pick when the kickoff time is unverified (untrackable) or the market's record fails its rule (fail closed). */
export function experimentalReason(fixture,rec,qualification){
 if(fixture.kickoffPrecision==='date')return 'Kickoff time unverified; cannot be tracked';
 const v=qualification?.[qualificationKey(rec)],pc=x=>Math.round(x*100);
 const o=rec?.primary??rec,r=qualifierModel(rec)===GOAL_CAL.model?qualification?.retrospective?.[[o?.market,o?.selection??'',o?.line??''].join('|')]:null;
 const retro=r?.n>=30?`; retrospective check (earlier forecasts, not published picks): ${pc(r.hitRate)}% correct vs ${pc(r.stated)}% stated over ${r.n}`:'';
 if(!qualification)return 'Qualification data unavailable';if(!v)return `Not qualified yet: no settled published picks for this model and market${retro}`;if(v.status==='meets-provisional-criteria')return null;
 // The recorded check that failed, in plain words (previously one generic 'not validated' label for every case).
 if(v.status==='insufficient-sample')return `Not qualified: too little evaluation history (${v.decisive} of ${MARKET_RULE.minDecisive} settled)${retro}`;
 if(v.hitRate<v.meanStated-MARKET_RULE.tolerance||v.wilsonHigh<v.meanStated)return `Not qualified: overconfident so far (${pc(v.hitRate)}% correct vs ${pc(v.meanStated)}% stated, ${v.decisive} settled)`;
 if(v.brier>=v.constantBrier)return `Not qualified: stated chances no better than a constant rate (${v.decisive} settled)`;
 return `Not qualified: ${v.reason}`;
}
const LIVE_STATUSES=new Set(['1H','2H','HT','ET','BT','P','LIVE','IN_PLAY','PAUSED']);
export const RULE_VERSION='matchday-preference-2';
// Selection rule v2 (2026-11-27): every supported, priced market is considered (1X2, double chance, BTTS, match totals
// 1.5/2.5/3.5); eligibility first (evidence freshness, sample, category, 60-85% provisional band), then the option
// whose estimate is most above a neutral prior for the same market (support), not the largest raw probability, so an
// almost-certain safety line does not win by default. Draw no bet is excluded (a draw refunds; one 'chance' misleads).
// Alternatives come from different market families (non-redundant), at most two.
const NEUTRAL=scoreDistribution(1.4,1.1),family=o=>o.market==='result'||o.market==='double-chance'?'result':o.market==='btts'?'btts':'total';
export const CANDIDATE=o=>o.market==='result'||o.market==='double-chance'||o.market==='btts'||(o.market==='total'&&o.side==='both'&&[1.5,2.5,3.5].includes(o.line));
/** `policy` (optional): resolver from loadSelectionPolicy. A forecast saved while most-likely-1 is active is decided by it;
 * every other forecast keeps matchday-preference-2, so earlier cards, published lists and reports never change. */
export function decideRecommendation(f,a,now=Date.now(),policy=null){
 const active=policy?.at?.(Number(a?.asOf??now))?.football===SELECTION_POLICY.football;
 const base={decision:'No strong selection',ruleVersion:RULE_VERSION,scope:MARKET_SCOPE,primary:null,alternatives:[],note:'Provisional model preference, not measured accuracy or betting value. All selections can lose. Lineup context is not a numeric input.'};
 if(a?.needsRefresh||a?.historical)return{...base,reason:'Review the saved prediction above. A current selection needs refreshed evidence.'};
 if(!matchState(f,now).previewAllowed)return{...base,reason:'Already started or not scheduled. Review the saved pre-match record; no in-play model is offered.'};
 if(f.hasConflict||!a?.probabilities||!a.expectedGoals)return{...base,reason:a?.reason??'Conflicting or insufficient earlier results.'};
 const category=priorityFor(f.competition)?.gender==='women'||/u.?\d{2}|women/i.test(f.competition.name)?'No validated model for this age/gender category; club-league parameters are not transferred.':null;
 const sample=Math.min(a.factors?.home?.games??0,a.factors?.away?.games??0),rest=Math.max(a.factors?.home?.restDays??Infinity,a.factors?.away?.restDays??Infinity);
 // most-likely-1: sample size, inactivity and category are stated limitations, never a reason to hide the estimate.
 if(active)return mostLikelyFootball(f,a,base,{sample,rest:Number.isFinite(rest)?rest:null,category});
 if(category)return{...base,reason:category};
 if(sample<8||rest>90)return{...base,reason:'Require at least eight earlier matches per team and participation within 90 days.',sample};
 const cells=scoreDistribution(...a.expectedGoals),fromResult=o=>a.modelVersion===COMPOSITE.model&&RESULT_FAMILY.has(o.market)&&Array.isArray(a.probabilities),options=marketOptions().filter(CANDIDATE).map(o=>{const probabilities=fromResult(o)?priceResultFamily(a.probabilities,o):priceMarket(cells,o);return{...o,probabilities,support:Number((probabilities.win-priceMarket(NEUTRAL,o).win).toFixed(4))};}).sort((a,b)=>b.support-a.support||b.probabilities.win-a.probabilities.win||JSON.stringify(a).localeCompare(JSON.stringify(b))),qualifying=options.filter(o=>o.probabilities.win>=.6&&o.probabilities.win<=.85&&o.support>=.03),eligible=qualifying.filter((o,i)=>qualifying.findIndex(x=>family(x)===family(o))===i);
 if(!eligible.length)return{...base,reason:'No supported market is both within the 60–85% provisional range and clearly above its neutral baseline.',sample};
 return{...base,decision:'Provisional model preference',primary:eligible[0],alternatives:eligible.slice(1,3),sample,rank:Math.round((eligible[0].probabilities.win-.5)*10000)+sample*10-Math.round(rest),reason:'Strongest support above a neutral baseline among qualifying 1X2, double-chance, both-teams-to-score and match-goals options (60–85% provisional range).',forecastId:a.archive?.selected?.id??null,reasons:a.explanations?.slice(0,2)??[],uncertainty:f.kickoffPrecision==='date'?'Kickoff time unverified; this preview is excluded from tracked accuracy.':'Uncalibrated results/form baseline; confirmed availability may change.',createdAt:a.asOf??now,modelVersion:a.modelVersion};
}
/** Decision under the recorded policy. An unreadable policy record gives an explicit 'Selection unavailable' (no
 * selection and no lean fallback), never a selection under an assumed (previous) policy. */
export const policyUnavailable=e=>({decision:'Selection unavailable',ruleVersion:null,scope:MARKET_SCOPE,primary:null,alternatives:[],policyError:true,reason:'The selection-policy record could not be read, so no selection is shown rather than one under an assumed policy. Try again shortly.',detail:String(e?.message??e).slice(0,200),note:'Not betting advice; all selections can lose.'});
export async function decideWithPolicy(s,f,a,now=s.now(),policy){
 try{return decideRecommendation(f,a,now,policy??await loadSelectionPolicy(s));}
 catch(e){if(!(e instanceof SelectionPolicyUnavailable))throw e;return policyUnavailable(e);}
}
/** Every qualifying entry, strongest first, one per canonical match. No overall or per-league cap (a former
 * .slice(0,5) hid every qualifying match after the fifth); `limit` is only for callers that page explicitly. */
export function rankRecommendations(entries,limit=Infinity){return entries.filter(e=>e.recommendation?.primary).sort((a,b)=>(b.recommendation.rank??0)-(a.recommendation.rank??0)||a.fixture.id.localeCompare(b.fixture.id)).filter((e,i,all)=>all.findIndex(x=>(x.fixture.canonicalId??x.fixture.id)===(e.fixture.canonicalId??e.fixture.id)||false)===i).slice(0,limit);}
const PHASE=f=>LIVE_STATUSES.has(String(f.status))?'in-play':['FT','AET','PEN','FINISHED','AWD','WO'].includes(String(f.status))?'finished':'upcoming';
export async function matchdayView(service,params){
 const s=service.store,range=matchdayRange(params,s.now()),competition=params.get('competition')??'',q=(params.get('q')??'').toLowerCase(),status=params.get('status')??'';
 const scopeKey=JSON.stringify([range.from,range.to,range.zone,competition,q,status]),cacheKey='matchday:'+await digest(scopeKey),cached=await s.cache(cacheKey);if(cached&&!cached.stale)return cached.data;
 const owner=s.readOnly?null:await s.lock(cacheKey,120000);if(!s.readOnly&&!owner)return cached?{...cached.data,refreshing:true}:{range,fixtures:[],count:0,picks:[],loading:true,note:'Preparing this matchday. Please retry shortly.'};
 try{
 // Linked records of the same match outside the window are loaded too, so a match is placed by its best record (a
 // confirmed kick-off on another day moves it there; an outdated calendar date never keeps it here as a duplicate).
 const raw=await withLinkedRecords(s,(await s.all("SELECT payload,updated_at FROM fixtures WHERE starts_at>=? AND starts_at<?",Math.min(range.start,Date.parse(range.from)),Math.max(range.end,Date.parse(range.to)+86400000))).map(r=>({...JSON.parse(r.payload),_updatedAt:Number(r.updated_at)})));
 // Records of private competitions (open identity review, unmapped licensed-provider leagues) stay out of the public
 // list, exactly as on the Leagues page. They remain stored for identity processing.
 const hidden=await privateCompetitions(s,raw.map(f=>f.competition?.id));
 const fixtures=(await service.deduplicateFixtures(raw.filter(f=>!hidden.has(f.competition?.id)))).filter(f=>inMatchday(f,range)&&(!competition||competition.split(',').includes(f.competition.id)||competition===priorityFor(f.competition)?.id)&&(!q||`${f.home.name} ${f.away.name}`.toLowerCase().includes(q))&&(!status||(status==='live'?LIVE_STATUSES.has(f.status):f.status===status)));
 // Per-match source freshness: the provider observation time of the represented record (the live worker's per-match
 // poll for in-play matches, otherwise the last save of a provider response). Never the time this view was rebuilt.
 {const tick=(await s.cache('live:fdfa:tick'))?.data;for(const f of fixtures){const st=String(f.status??'').toUpperCase();f.observedAt=LIVE_STATUSES.has(st)?await matchObservedAt(s,f,f._updatedAt,tick):!['NS','TBD','TIMED','SCHEDULED'].includes(st)&&Number.isFinite(f._updatedAt)?f._updatedAt:null;delete f._updatedAt;}}
 // Precomputed analysis states (scheduled 'analysis-states' stage). Visibility never depends on prediction eligibility.
 const states=await analysisStates(s,fixtures.map(f=>f.id)),analysis={full:0,provisional:0,waiting:0,pending:0};
 // Only future kickoffs can be analysed; a past kickoff still marked not-started awaits a status update, not analysis.
 // Canonical competition for grouping and featured ordering (presentation only; targeted lookups).
 const compIds=[...new Set(fixtures.map(f=>f.competition?.id).filter(Boolean))],compCanon=new Map(),canonName=new Map();
 for(let i=0;i<compIds.length;i+=400){const c=compIds.slice(i,i+400);for(const r of await s.all(`SELECT provider_id,canonical_id FROM entity_aliases WHERE verified=1 AND canonical_id LIKE 'competition:%' AND provider_id IN (${c.map(()=>'?').join(',')})`,...c))compCanon.set(r.provider_id,r.canonical_id);}
 const canonIds=[...new Set(compCanon.values())];for(let i=0;i<canonIds.length;i+=400){const c=canonIds.slice(i,i+400);for(const r of await s.all(`SELECT id,name FROM canonical_entities WHERE id IN (${c.map(()=>'?').join(',')})`,...c))canonName.set(r.id,r.name);}
 for(const f of fixtures){const c=compCanon.get(f.competition?.id);if(c){f.competitionCanonical=c;f.competitionName=canonName.get(c)??f.competition.name;}}
 for(const f of fixtures){const st=states.get(f.id);if(st)f.analysisState={state:st.state,label:st.label,reason:st.reason,main:st.main,sample:st.sample};if(matchState(f,s.now()).previewAllowed&&f.startsAt>s.now())analysis[st?.state??'pending']++;}
 let entries=[];
 const candidates=fixtures.filter(f=>matchState(f,s.now()).previewAllowed&&states.get(f.id)?.recommendation);
 if(states.size){
  // Every qualifying match, from the recommendation the scheduled analysis-states stage stored (no model work in the
  // visitor's request path). Started matches keep the pick that was published before kickoff (below).
  for(const f of candidates){const st=states.get(f.id);entries.push({fixture:f,recommendation:{decision:'Provisional model preference',ruleVersion:st.recommendation.ruleVersion??RULE_VERSION,...st.recommendation},phase:'upcoming',savedAt:st.savedAt??null,modelVersion:st.modelVersion??null,sample:st.sample});}
 }else for(const f of fixtures.filter(f=>priorityFor(f.competition)&&matchState(f,s.now()).previewAllowed)){const history=await service.history(f.home.id,f.away.id,analysisCutoff(f,s.now()),f.id),analysis=await savedEstimate(service,f,history,{capture:false});entries.push({fixture:f,recommendation:await decideWithPolicy(s,f,analysis,s.now()),phase:'upcoming',savedAt:analysis.asOf??null,modelVersion:analysis.modelVersion??null});}
 // Picks published before kickoff stay reachable after it, marked in play / finished (never re-created afterwards).
 const startedIds=new Set(fixtures.filter(f=>!matchState(f,s.now()).previewAllowed).map(f=>f.id)),published=new Map();
 if(startedIds.size){for(const row of await s.all('SELECT published_at,payload FROM recommendation_lists WHERE published_at>=? AND published_at<=? ORDER BY published_at',range.start-2*86400000,Math.min(s.now(),range.end))){const sel=JSON.parse(row.payload).selection??[];for(const e of sel)if(startedIds.has(e.fixtureId)&&!published.has(e.fixtureId)&&!e.experimental&&Number(row.published_at)<e.kickoff&&e.recommendation?.primary)published.set(e.fixtureId,{...e,publishedAt:Number(row.published_at)});}}
 for(const f of fixtures)if(published.has(f.id)){const e=published.get(f.id);entries.push({fixture:f,recommendation:e.recommendation,phase:PHASE(f),savedAt:e.publishedAt,modelVersion:e.modelVersion??null,publishedBeforeKickoff:true});}
 const validation=await qualificationData(s);
 // Fail closed: a pick that cannot be tracked from before kickoff (production 2026-11-30: 21 primary picks on date-only
 // calendar records, all excluded at settlement) is experimental, never a primary pick.
 for(const e of entries)if(e.phase==='upcoming'){const why=experimentalReason(e.fixture,{...e.recommendation,modelVersion:e.recommendation.modelVersion??e.modelVersion},validation)??(!matchState(e.fixture,s.now()).forecastEligible?'Kickoff time unverified; cannot be tracked':null);if(why)e.experimental=why;}
 const ranked=rankRecommendations(entries.filter(e=>e.phase==='upcoming')),upcoming=ranked.filter(e=>!e.experimental),experimental=ranked.filter(e=>e.experimental),started=rankRecommendations(entries.filter(e=>e.phase!=='upcoming')).sort((a,b)=>a.fixture.startsAt-b.fixture.startsAt);
 const picks=[...upcoming,...started.filter(e=>!upcoming.some(u=>(u.fixture.canonicalId??u.fixture.id)===(e.fixture.canonicalId??e.fixture.id)))],original=await s.one('SELECT id,payload,published_at FROM recommendation_lists WHERE scope_key=? ORDER BY published_at LIMIT 1',scopeKey),previous=await s.one('SELECT payload FROM recommendation_lists WHERE scope_key=? ORDER BY published_at DESC LIMIT 1',scopeKey);
 const selection=ranked.map(e=>({experimental:e.experimental??null,fixtureId:e.fixture.id,canonicalId:e.fixture.canonicalId??e.fixture.id,kickoff:e.fixture.startsAt,tracked:matchState(e.fixture,s.now()).forecastEligible,forecastId:e.recommendation.forecastId??null,home:e.fixture.home.name,away:e.fixture.away.name,recommendation:e.recommendation,evidence:{sample:e.sample??null},modelVersion:e.modelVersion}));
 // A new list only when the picked matches or markets change (probability drift alone re-published hourly lists).
 const signature=JSON.stringify(selection.map(e=>[e.fixtureId,e.recommendation.primary?.market,e.recommendation.primary?.selection,e.recommendation.primary?.line??null,Boolean(e.experimental)]));let publicationId=null;
 if(!s.readOnly&&selection.length&&(!previous||JSON.parse(previous.payload).signature!==signature)){publicationId=await digest([scopeKey,s.now(),signature]);await s.run('INSERT OR IGNORE INTO recommendation_lists(id,scope_key,published_at,rule_version,payload) VALUES(?,?,?,?,?)',publicationId,scopeKey,s.now(),RULE_VERSION,JSON.stringify({range,signature,selection,scope:scopeKey}));}
 const analysed=analysis.full+analysis.provisional,summary={fixtures:fixtures.length,awaitingKickoff:analysis.full+analysis.provisional+analysis.waiting+analysis.pending,analysed,qualifying:upcoming.length,awaitingAnalysis:analysis.waiting+analysis.pending,notQualifying:Math.max(0,analysed-upcoming.length),startedWithPick:picks.length-upcoming.length,picks:picks.length};
 summary.experimental=experimental.length;
 // Coverage is reported separately from qualification: a match without a qualifying pick can still carry an estimate,
 // and "N matches, M qualifying" never means only M matches were analysed. Counted per canonical match.
 summary.estimates=analysed;summary.insufficientEvidence=analysis.waiting;summary.awaitingProcessing=analysis.pending;summary.conflicting=fixtures.filter(f=>f.hasConflict).length;
 {const canon=[...new Set(fixtures.map(f=>f.canonicalId??f.id))];let saved=0;for(let i=0;i<canon.length;i+=400){const c=canon.slice(i,i+400);saved+=Number((await s.one(`SELECT COUNT(DISTINCT i.canonical_id) n FROM analysis_forecasts p JOIN fixture_identities i ON i.fixture_id=p.fixture_id WHERE p.model_version='poisson-temporal-1' AND p.as_of<p.kickoff_at AND i.canonical_id IN (${c.map(()=>'?').join(',')})`,...c))?.n??0);}summary.forecastSavedBeforeKickoff=saved;}
 // Per-match analysis cards from the stored forecasts (match-cards.mjs), and counts from the same canonical cohort.
 const cards=await matchCards(s,fixtures,{states,qualification:validation,decide:decideRecommendation,reasonFor:experimentalReason,primary:await primaryModel(s),sameMatch:possibleDuplicate});
 for(const f of fixtures)f.card=cards.get(f.id)??null;summary.cards=cardCounts(fixtures,cards);
 const result={range,fixtures,count:fixtures.length,analysis,summary,eligible:upcoming.length,picks,picksTotal:picks.length,experimental:experimental.map(e=>({fixture:e.fixture,recommendation:e.recommendation,phase:e.phase,savedAt:e.savedAt??null,reason:e.experimental})),marketRule:MARKET_RULE.version,publicationId,original:original?{id:original.id,publishedAt:original.published_at,...JSON.parse(original.payload)}:null,note:picks.length?'Every qualifying selection for this day. Model probabilities are not a proven hit rate; all selections can lose.':'No qualifying picks yet. Every match is still listed with its analysis state.',updatedAt:s.now()};await s.putCache(cacheKey,result,60000);return result;
 }finally{if(owner)await s.unlock(cacheKey,owner);}
}
/**
 * Settle published picks. With `fixtures` (the records just saved) only those matches are settled, from lists published
 * around their kickoffs; without, lists from the last 30 days. Formerly every pick of every list ever published was
 * re-read on each save, a cost that grows with every publication.
 */
export async function gradeRecommendations(service,fixtures=null){const s=service.store;let count=0;
 const ids=fixtures?new Set(fixtures.map(f=>f.id)):null;if(ids&&!ids.size)return 0;
 const starts=fixtures?fixtures.map(f=>Number(f.startsAt)).filter(Number.isFinite):[];
 const lists=ids?(starts.length?await s.all('SELECT * FROM recommendation_lists WHERE published_at>=? AND published_at<=?',Math.min(...starts)-3*86400000,Math.max(...starts)):[]):await s.all('SELECT * FROM recommendation_lists WHERE published_at>=?',s.now()-30*86400000);
 for(const list of lists)for(const pick of JSON.parse(list.payload).selection){if(ids&&!ids.has(pick.fixtureId))continue;const row=await s.one('SELECT payload FROM fixtures WHERE id=?',pick.fixtureId);if(!row)continue;const f=JSON.parse(row.payload);
 const conflict=await s.one("SELECT c.id FROM evidence_conflicts c JOIN fixture_identities i ON i.canonical_id=c.entity_id WHERE i.fixture_id=? AND c.status='open'",f.id);
 // Shared rule (settlement.mjs): regulation score, documented voids, 12 h reschedule tolerance. The stored shape and the
 // reason wording of unchanged outcomes are kept, so reprocessing adds a revision only when an outcome really changes.
 const settled=settleFootballPick(pick.recommendation.primary,f,{tracked:pick.tracked,conflict:Boolean(conflict),scheduledKickoff:pick.kickoff,savedAt:Number(list.published_at)});
 let settlement=settled.settlement,reason=settled.reason;if(conflict)settlement='pending';
 const payload=JSON.stringify({settlement,reason,homeScore:f.homeScore,awayScore:f.awayScore}),old=await s.one('SELECT id,payload FROM recommendation_grades WHERE list_id=? AND fixture_id=? ORDER BY recorded_at DESC,rowid DESC LIMIT 1',list.id,f.id);if(old?.payload===payload)continue;
 await s.run('INSERT INTO recommendation_grades(id,list_id,fixture_id,recorded_at,payload) VALUES(?,?,?,?,?)',await digest([list.id,f.id,payload,old?.id]),list.id,f.id,s.now(),payload);count++;
 }return count;
}
export async function shortlistHistory(service,params){const offset=Math.max(0,Number(params.get('offset'))||0),rows=await service.store.all('SELECT * FROM recommendation_lists ORDER BY published_at DESC LIMIT 21 OFFSET ?',offset),lists=[];for(const row of rows.slice(0,20)){const payload=JSON.parse(row.payload);for(const p of payload.selection){const identity=await service.store.one('SELECT home_team_id,away_team_id FROM fixtures WHERE id=?',p.fixtureId);p.homeId=identity?.home_team_id??null;p.awayId=identity?.away_team_id??null;const grade=await service.store.one('SELECT payload FROM recommendation_grades WHERE list_id=? AND fixture_id=? ORDER BY recorded_at DESC,rowid DESC LIMIT 1',row.id,p.fixtureId);p.grade=grade?JSON.parse(grade.payload):{settlement:'pending'};}lists.push({id:row.id,publishedAt:row.published_at,ruleVersion:row.rule_version,...payload,signature:undefined});}return{lists,nextOffset:rows.length>20?offset+20:null,note:'All published versions remain, including losses. Date-only previews are excluded from measured accuracy. No selection-process hit rate is established.'};}
