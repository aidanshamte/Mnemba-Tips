// Banner artwork (approved football-night stadium; generated basketball arena) and the static fallback banner shown
// only while matches load or when the selected day has none. With fixtures, MatchShowcase uses the same frame.
// Presentation only: never reads picks or decides which games are listed. All text is real interface text.
export type Sport = 'football' | 'basketball';
const ALT: Record<Sport, string> = {
  football: 'Original illustration of a football beside a floodlit green pitch',
  basketball: 'Generated illustration of a basketball on a hardwood court beneath a hoop in a lit arena',
};
const CREDIT: Record<Sport, string> = {football: 'Original football artwork · illustrated stadium', basketball: 'Generated basketball artwork · illustrated arena'};

/** Background art for one sport. `hidden` keeps it mounted (no reload) while another sport's slide is shown. */
export function BannerArt({sport, hidden = false}: {sport: Sport; hidden?: boolean}) {
  const common = {className: `broadcast-image art-${sport}${hidden ? ' is-hidden' : ''}`, alt: hidden ? '' : ALT[sport], 'aria-hidden': hidden || undefined, width: 1536, height: 1024, decoding: 'async' as const};
  /* eslint-disable @next/next/no-img-element */
  if (sport === 'football') return <img {...common} src="/football-night-1536.webp" srcSet="/football-night-768.webp 768w, /football-night-1536.webp 1536w" sizes="(max-width:760px) 100vw, 1040px" onError={e => { e.currentTarget.srcset = ''; e.currentTarget.src = '/football-night.png'; }}/>;
  return <picture><source media="(max-width:760px)" srcSet="/basketball-arena-mobile.webp"/>
    <img {...common} width={2172} height={724} src="/basketball-arena-1448.webp" srcSet="/basketball-arena-1448.webp 1448w, /basketball-arena-2172.webp 2172w" sizes="1040px" onError={e => { e.currentTarget.srcset = ''; e.currentTarget.src = '/basketball-arena.png'; }}/></picture>;
  /* eslint-enable @next/next/no-img-element */
}
export const artCredit = (sport: Sport) => CREDIT[sport];

const COPY: Record<Sport, {eyebrow: string; title: string; accent: string; action: {href: string; label: string}}> = {
  football: {eyebrow: 'Mnemba matchday · Football', title: 'The game.', accent: 'A little clearer.', action: {href: '/football/search', label: 'Explore football ↗'}},
  basketball: {eyebrow: 'Mnemba matchday · Basketball', title: 'Every possession.', accent: 'A little clearer.', action: {href: '/basketball', label: 'NBA centre ↗'}},
};

/** Fallback banner (no fixtures to show yet). */
export default function SportBanner({sport, title, accent, text, action, level = 1}: {sport: Sport; title?: string; accent?: string; text: string; action?: {href: string; label: string} | null; level?: 1 | 2}) {
  const c = COPY[sport], act = action === undefined ? c.action : action, H = level === 1 ? 'h1' : 'h2';
  return <section className={`broadcast-hero sport-banner sport-banner-${sport}`} aria-label={sport === 'basketball' ? 'Basketball' : 'Football'}>
    <BannerArt sport={sport}/>
    <div className="broadcast-copy"><span className="intel-eyebrow">{c.eyebrow.toUpperCase()}</span>
      <H className="sport-banner-title">{title ?? c.title}<em>{accent ?? c.accent}</em></H>
      <p>{text}</p>
      {act && <a className="broadcast-action" href={act.href}>{act.label}</a>}</div>
    <span className="art-credit">{CREDIT[sport]}</span>
  </section>;
}
