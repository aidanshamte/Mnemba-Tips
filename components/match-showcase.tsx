'use client';
// Matchday banner carousel: real stored matches with their recorded analysis, on the artwork of each slide's sport.
// Restores the former FeaturedMatches carousel (8 s autoplay, swipe, focus/hover pause, reduced motion) without its
// pick-only pool: every listed match is reachable, qualifying picks first (lib/showcase-slides.mjs).
// Reads only props the page already loaded and refreshes; changing slides never fetches anything.
// The active slide is kept by match id, so a background refresh never resets it; pause persists for the session.
import {useEffect, useRef, useState} from 'react';
import LocalTime from './local-time';
import {TeamIdentity, CompetitionIdentity} from './football-identity';
import {StatusTag, matchStatusKind} from './mt-ui';
import {BannerArt, artCredit, type Sport} from './sport-banner';
import {formatChance, strengthLabels} from '@/lib/chance.mjs';

type Side = {id?: string; name: string; abbreviation?: string};
export type Slide = {key: string; sport: Sport; id: string; href: string; phase: 'upcoming' | 'live' | 'finished'; status?: string; elapsed?: number | null; period?: number | null; clock?: string | null; overtime?: number;
  competition: {id?: string; name: string}; home: Side; away: Side; startsAt: number; kickoffPrecision?: string; homeScore: number | null; awayScore: number | null; observedAt?: number | null;
  pick: {label: string; probability: number; strength: 'preference' | 'lean' | 'most-likely'; qualified: boolean; early: boolean; result: string | null} | null; noPick: {title: string; reason: string | null} | null};

const PAUSE_KEY = 'mnemba-showcase-paused', DELAYED_MS = 5 * 60000;
const readPaused = () => { try { return sessionStorage.getItem(PAUSE_KEY) === '1'; } catch { return false; } };
const writePaused = (v: boolean) => { try { sessionStorage.setItem(PAUSE_KEY, v ? '1' : '0'); } catch { /* storage unavailable */ } };

function clockLabel(s: Slide) {
  if (s.phase !== 'live') return s.phase === 'finished' && s.sport === 'basketball' && s.overtime ? 'Final (OT)' : undefined;
  if (s.sport === 'football') return s.status === 'HT' ? 'Half-time' : s.elapsed != null ? `${s.elapsed}′` : undefined;
  if (s.status === 'HT') return 'Half-time';
  const p = s.period ?? 0; return p ? `${p > 4 ? `OT${p - 4 > 1 ? p - 4 : ''}` : `Q${p}`}${s.clock ? ` ${s.clock}` : ''}` : undefined;
}
function Team({s, side}: {s: Slide; side: 'home' | 'away'}) {
  const t = s[side];
  return s.sport === 'football' ? <TeamIdentity id={t.id} name={t.name}/> : <span className="football-identity"><span className="mt-bb-badge" aria-hidden="true">{(t.abbreviation ?? t.name).slice(0, 3)}</span><span>{t.name}</span></span>;
}

export default function MatchShowcase({slides, label = 'Featured matches'}: {slides: Slide[]; label?: string}) {
  const [currentKey, setCurrentKey] = useState<string | null>(null), [paused, setPaused] = useState(false), [reduced, setReduced] = useState(false), [focused, setFocused] = useState(false), [now, setNow] = useState(() => Date.now());
  const touch = useRef<number | null>(null);
  const found = currentKey ? slides.findIndex(s => s.key === currentKey) : -1, index = found >= 0 ? found : 0, s = slides[index];
  const sports = [...new Set(slides.map(x => x.sport))] as Sport[];
  // Restored after hydration (server render has no session storage), deferred like useMatchday's URL read.
  useEffect(() => { const m = matchMedia('(prefers-reduced-motion: reduce)'), u = () => setReduced(m.matches); void Promise.resolve().then(() => { setPaused(readPaused()); u(); }); m.addEventListener('change', u); return () => m.removeEventListener('change', u); }, []);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30000); return () => clearInterval(t); }, []);
  useEffect(() => {
    if (paused || reduced || focused || slides.length < 2) return;
    const t = setInterval(() => { if (!document.hidden) setCurrentKey(slides[(index + 1) % slides.length]?.key ?? null); }, 8000);
    return () => clearInterval(t);
  }, [paused, reduced, focused, slides, index]);
  if (!s) return null;
  const go = (d: number) => setCurrentKey(slides[(index + slides.length + d) % slides.length]?.key ?? null);
  const togglePause = () => setPaused(p => { writePaused(!p); return !p; });
  const kind = matchStatusKind(s.phase === 'live' && s.sport === 'basketball' ? 'LIVE' : s.status, s.kickoffPrecision, s.startsAt);
  const scored = s.phase !== 'upcoming' && s.homeScore != null && s.awayScore != null;
  // Per-match provider observation time (never the page's or the cache's refresh time); unknown is said so.
  const seen = s.observedAt ?? null, delayed = s.phase === 'live' && seen != null && now - seen > DELAYED_MS;
  const p = s.pick, pref = p?.strength === 'preference';
  return <section className={`broadcast-hero match-showcase showcase-${s.sport}`} aria-roledescription="carousel" aria-label={label} tabIndex={-1}
    onKeyDown={e => { if (e.key === 'ArrowRight') { e.preventDefault(); go(1); } else if (e.key === 'ArrowLeft') { e.preventDefault(); go(-1); } }}
    onFocusCapture={() => setFocused(true)} onBlurCapture={e => { if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false); }}
    onTouchStart={e => { touch.current = e.touches[0].clientX; }} onTouchEnd={e => { if (touch.current !== null && Math.abs(e.changedTouches[0].clientX - touch.current) > 45) go(e.changedTouches[0].clientX < touch.current ? 1 : -1); touch.current = null; }}>
    {sports.map(sp => <BannerArt key={sp} sport={sp} hidden={sp !== s.sport}/>)}
    <div className="broadcast-copy" role="group" aria-roledescription="slide" aria-label={`${index + 1} of ${slides.length}`}>
      <span className="intel-eyebrow">{s.sport === 'football' ? 'FOOTBALL' : 'BASKETBALL'} · {s.sport === 'football' ? <CompetitionIdentity id={s.competition.id} name={s.competition.name}/> : s.competition.name}</span>
      <div aria-live={paused || focused ? 'polite' : 'off'}>
        <h2 className="showcase-teams"><Team s={s} side="home"/><em>vs <Team s={s} side="away"/></em></h2>
        <p className="showcase-meta">{kind !== 'scheduled' && <StatusTag kind={kind} label={clockLabel(s)}/>}
          {scored ? <strong className="showcase-score" aria-label={`Score ${s.homeScore} to ${s.awayScore}`}>{s.homeScore} : {s.awayScore}</strong> : null}
          <span><LocalTime fixture={{startsAt: s.startsAt, kickoffPrecision: s.kickoffPrecision}}/></span>
          {s.phase === 'live' && (seen != null ? <span className={delayed ? 'showcase-delayed' : undefined}>{delayed ? 'Live data delayed · last source update ' : 'Source update '}<LocalTime fixture={{startsAt: seen}}/></span> : <span className="showcase-delayed">Last source update unknown</span>)}</p>
        <p className="broadcast-insight">{p ? <>
          <span className="showcase-kicker">{s.phase === 'upcoming' ? '' : s.sport === 'basketball' ? 'Pre-tip · ' : 'Pre-match · '}{strengthLabels(p.strength, p.qualified).kicker}</span>
          <b>{p.label}</b> · Estimated chance {formatChance(p.probability)}
          {p.result && <span className={`mt-card-result mt-card-${p.result}`}>{p.result === 'won' ? 'Correct' : p.result === 'lost' ? 'Missed' : 'Void'}</span>}
          <span className={`mt-card-badge${p.qualified ? ' is-qualified' : ''}`}>{strengthLabels(p.strength, p.qualified).badge}{p.early ? ' · early' : ''}</span></>
          : <><span className="showcase-kicker">{s.noPick?.title}</span>{s.noPick?.reason ? ` ${s.noPick.reason}` : ''}</>}</p>
      </div>
      <a className="broadcast-action" href={s.href}>Analyze match ↗</a>
      {slides.length > 1 && <div className="broadcast-controls">
        <button type="button" onClick={() => go(-1)} aria-label="Previous match">←</button>
        <span aria-live="polite">{index + 1} / {slides.length}</span>
        <button type="button" onClick={() => go(1)} aria-label="Next match">→</button>
        <button type="button" onClick={togglePause} disabled={reduced} aria-pressed={paused}>{reduced ? 'Motion reduced' : paused ? 'Resume' : 'Pause'}</button></div>}
    </div>
    <span className="art-credit">{artCredit(s.sport)}</span>
  </section>;
}
