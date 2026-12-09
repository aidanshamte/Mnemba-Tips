// Plain-language name of a recommended market selection (shared by fixture cards, the homepage and match pages).
export function pickLabel(o, f) {
  const home = f?.home?.name ?? 'Home', away = f?.away?.name ?? 'Away';
  if (!o) return null;
  if (o.market === 'result') return o.selection === 'draw' ? 'Draw' : `${o.selection === 'home' ? home : away} to win`;
  if (o.market === 'double-chance') return o.selection === '1X' ? `${home} or draw` : o.selection === 'X2' ? `${away} or draw` : 'Either team to win';
  if (o.market === 'btts') return o.selection === 'yes' ? 'Both teams to score' : 'Not both teams to score';
  const team = side => side === 'away' ? away : home;
  if (o.market === 'total') return `${o.side === 'home' || o.side === 'away' ? `${team(o.side)} ` : ''}${o.selection === 'over' ? 'Over' : 'Under'} ${o.line} goals`;
  // Draw no bet refunds on a draw: the label says so, and the shown chance is the unconditional chance of a win.
  if (o.market === 'draw-no-bet') return `${team(o.selection)} to win (draw no bet: a draw refunds)`;
  if (o.market === 'clean-sheet') return `${team(o.side)} clean sheet`;
  if (o.market === 'win-to-nil') return `${team(o.side)} to win to nil`;
  if (o.market === 'odd-even') return `Total goals ${o.selection}`;
  if (o.market === 'exact-goals') return `Exactly ${o.line} goals`;
  if (o.market === 'goal-range') return `${o.min}–${o.max} total goals`;
  if (o.market === 'winning-margin') return `${team(o.side)} to win by exactly ${o.line}`;
  if (o.market === 'correct-score') return `Correct score ${o.home}–${o.away}`;
  if (o.market === 'asian-handicap') return `${home} ${o.line > 0 ? '+' : ''}${o.line} (Asian handicap)`;
  if (o.market === 'european-handicap') return `${o.selection === 'draw' ? 'Draw' : team(o.selection)} on the ${home} -1 handicap`;
  if (o.market === 'result-btts') return `${o.selection === 'draw' ? 'Draw' : `${team(o.selection)} to win`} and both teams score`;
  if (o.market === 'result-total') return `${o.selection === 'draw' ? 'Draw' : `${team(o.selection)} to win`} and over ${o.line} goals`;
  return o.label ?? null;
}
