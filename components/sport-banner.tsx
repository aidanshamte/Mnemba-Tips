// Matchday banner: the approved football artwork (football-night) or the original basketball arena artwork.
// Presentation only: it never reads picks or decides which games are listed. All text is real interface text.
type Sport = 'football' | 'basketball';
const ART: Record<Sport, {base: string; alt: string; credit: string}> = {
  football: {base: '/football-night', alt: 'Original illustration of a football beside a floodlit green pitch', credit: 'Original football artwork · illustrated stadium'},
  basketball: {base: '/basketball-arena', alt: 'Original illustration of a basketball on a hardwood court below a hoop in a lit arena', credit: 'Original basketball artwork · illustrated arena'},
};
const COPY: Record<Sport, {eyebrow: string; title: string; accent: string; text: string; action: {href: string; label: string}}> = {
  football: {eyebrow: 'Mnemba matchday · Football', title: 'The game.', accent: 'A little clearer.', text: 'Every match for this day is listed below with its available analysis.', action: {href: '/football/search', label: 'Explore football ↗'}},
  basketball: {eyebrow: 'Mnemba matchday · Basketball', title: 'Every possession.', accent: 'A little clearer.', text: 'NBA games for this day are listed below with their available analysis.', action: {href: '/basketball', label: 'NBA centre ↗'}},
};

export default function SportBanner({sport, title, accent, text, action}: {sport: Sport; title?: string; accent?: string; text?: string; action?: {href: string; label: string} | null}) {
  const art = ART[sport], c = COPY[sport], act = action === undefined ? c.action : action;
  return <section className={`broadcast-hero sport-banner sport-banner-${sport}`} aria-label={sport === 'basketball' ? 'Basketball' : 'Football'}>
    {/* Local original art: no remote image tracking. Not prioritised over the match data request. */}
    {/* eslint-disable-next-line @next/next/no-img-element */}
    <img className="broadcast-image" src={`${art.base}-1536.webp`} srcSet={`${art.base}-768.webp 768w, ${art.base}-1536.webp 1536w`} sizes="(max-width:760px) 100vw, 1040px" alt={art.alt} width="1536" height="1024" decoding="async" onError={e => { e.currentTarget.srcset = ''; e.currentTarget.src = `${art.base}.png`; }}/>
    <div className="broadcast-copy"><span className="intel-eyebrow">{c.eyebrow.toUpperCase()}</span>
      <h1>{title ?? c.title}<em>{accent ?? c.accent}</em></h1>
      <p>{text ?? c.text}</p>
      {act && <a className="broadcast-action" href={act.href}>{act.label}</a>}</div>
    <span className="art-credit">{art.credit}</span>
  </section>;
}
