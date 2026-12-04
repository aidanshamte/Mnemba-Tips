// Original basketball banner artwork for Mnemba Tips (hand-built vector, no third-party imagery).
// Writes public/basketball-arena.png (1536x1024) and WebP 768/1536 variants matching the football banner.
// Usage: node scripts/brand/build-basketball-art.mjs
import {existsSync, writeFileSync} from 'node:fs';
import {delimiter, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const root = resolve(import.meta.dirname, '../..');
const entry = [resolve(root, 'node_modules/sharp/lib/index.js'), ...(process.env.PATH ?? '').split(delimiter).map(p => resolve(p, '../sharp/lib/index.js'))].find(existsSync);
const {default: sharp} = await import(pathToFileURL(entry).href);

const W = 1536, H = 1024, HORIZON = 600;
let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
const f = n => n.toFixed(1);

// Stands: curved tiers with a seated crowd (abstract dots, no people or branding).
let stands = '';
for (let t = 0; t < 7; t++) {
  const y0 = 330 + t * 38, y1 = y0 + 38;
  stands += `<path d="M420 ${y0} Q980 ${y0 - 26} ${W} ${y0 - 8} L${W} ${y1 - 8} Q980 ${y1 - 26} 420 ${y1} Z" fill="${t % 2 ? '#0f2a47' : '#0c2440'}"/>`;
  for (let i = 0; i < 150; i++) {
    const x = 430 + rnd() * (W - 430), u = (x - 420) / (W - 420), yc = y0 + 10 + rnd() * 20 - 26 * 4 * u * (1 - u) * 0.9;
    const c = ['#5d7896', '#8aa1b8', '#c9a75a', '#3e5a78', '#e7d3a1', '#2fa877'][Math.floor(rnd() * 6)];
    stands += `<circle cx="${f(x)}" cy="${f(yc)}" r="${f(2 + rnd() * 2.2)}" fill="${c}" opacity="${f(0.25 + rnd() * 0.45)}"/>`;
  }
}
// Roof truss lights and soft beams.
let lights = '', beams = '';
for (let i = 0; i < 11; i++) {
  const x = 600 + i * 90, y = 118 - i * 5.5;
  lights += `<circle cx="${x}" cy="${f(y)}" r="46" fill="url(#glow)" opacity=".55"/><circle cx="${x}" cy="${f(y)}" r="7" fill="#fff8e6"/>`;
  if (i % 2 === 0) beams += `<path d="M${x - 6} ${f(y)} L${x - 130} ${HORIZON} L${x + 110} ${HORIZON} Z" fill="url(#beam)" opacity=".16"/>`;
}
// Hardwood planks converging to the vanishing point.
let planks = '';
const VP = {x: 1050, y: 420};
for (let x = -2600; x <= 4800; x += 64) {
  const t = (HORIZON - VP.y) / (H - VP.y), xs = VP.x + (x - VP.x) * t;
  planks += `<line x1="${f(xs)}" y1="${HORIZON}" x2="${x}" y2="${H}" stroke="#3b200c" stroke-width="1.4" opacity=".22"/>`;
}
// Net: strings from the rim to a narrower ring, with crossing diamonds.
const rim = {x: 1120, y: 402, rx: 50, ry: 12}, low = {y: 478, rx: 30};
let net = '';
const N = 12, top = [], bot = [];
for (let i = 0; i < N; i++) { const a = Math.PI * (i / (N - 1)); top.push([rim.x - Math.cos(a) * rim.rx, rim.y + Math.sin(a) * rim.ry]); bot.push([rim.x - Math.cos(a) * low.rx, low.y + Math.sin(a) * 6]); }
for (let i = 0; i < N - 1; i++) {
  net += `<line x1="${f(top[i][0])}" y1="${f(top[i][1])}" x2="${f(bot[i + 1][0])}" y2="${f(bot[i + 1][1])}"/><line x1="${f(top[i + 1][0])}" y1="${f(top[i + 1][1])}" x2="${f(bot[i][0])}" y2="${f(bot[i][1])}"/>`;
}

const B = {x: 1150, y: 762, r: 166};
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
<defs>
 <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#040c18"/><stop offset=".45" stop-color="#0a1d35"/><stop offset=".6" stop-color="#0c223d"/></linearGradient>
 <radialGradient id="aura" cx="1060" cy="560" r="760" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#f1c561" stop-opacity=".42"/><stop offset=".35" stop-color="#d79a34" stop-opacity=".16"/><stop offset="1" stop-color="#0c203a" stop-opacity="0"/></radialGradient>
 <radialGradient id="glow"><stop offset="0" stop-color="#fff4d6"/><stop offset=".3" stop-color="#ffe3a0" stop-opacity=".55"/><stop offset="1" stop-color="#ffd27a" stop-opacity="0"/></radialGradient>
 <linearGradient id="beam" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff1c9"/><stop offset="1" stop-color="#fff1c9" stop-opacity="0"/></linearGradient>
 <linearGradient id="wood" x1="0" y1="${HORIZON}" x2="0" y2="${H}" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#6e4421"/><stop offset=".35" stop-color="#a4652e"/><stop offset="1" stop-color="#c98a4b"/></linearGradient>
 <radialGradient id="sheen" cx="1080" cy="640" r="520" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#fff3d2" stop-opacity=".38"/><stop offset="1" stop-color="#fff3d2" stop-opacity="0"/></radialGradient>
 <linearGradient id="paint" x1="0" y1="${HORIZON}" x2="0" y2="760" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#0b5a3b"/><stop offset="1" stop-color="#138a58"/></linearGradient>
 <linearGradient id="board" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#d9ecff" stop-opacity=".28"/><stop offset="1" stop-color="#9fc3e6" stop-opacity=".08"/></linearGradient>
 <radialGradient id="leather" cx="${B.x - 60}" cy="${B.y - 70}" r="${B.r * 1.45}" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#ffb46a"/><stop offset=".3" stop-color="#ec7a26"/><stop offset=".72" stop-color="#b04c12"/><stop offset="1" stop-color="#4a1c05"/></radialGradient>
 <radialGradient id="rimlight" cx="${B.x - 20}" cy="${B.y - B.r}" r="${B.r * 1.1}" gradientUnits="userSpaceOnUse"><stop offset=".78" stop-color="#ffe2a6" stop-opacity="0"/><stop offset=".95" stop-color="#ffe2a6" stop-opacity=".55"/><stop offset="1" stop-color="#ffe2a6" stop-opacity="0"/></radialGradient>
 <radialGradient id="shadow"><stop offset="0" stop-color="#140800" stop-opacity=".75"/><stop offset="1" stop-color="#140800" stop-opacity="0"/></radialGradient>
 <linearGradient id="fadeL" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#06121f"/><stop offset=".36" stop-color="#06121f" stop-opacity=".92"/><stop offset=".55" stop-color="#06121f" stop-opacity=".25"/><stop offset=".7" stop-color="#06121f" stop-opacity="0"/></linearGradient>
 <linearGradient id="fadeB" x1="0" y1="0" x2="0" y2="1"><stop offset=".8" stop-color="#06121f" stop-opacity="0"/><stop offset="1" stop-color="#06121f" stop-opacity=".55"/></linearGradient>
 <filter id="grain" x="0" y="0" width="100%" height="100%"><feTurbulence type="fractalNoise" baseFrequency="1.6" numOctaves="2" seed="3"/><feColorMatrix values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 .55 0"/></filter>
 <filter id="soft"><feGaussianBlur stdDeviation="6"/></filter>
 <filter id="blur2"><feGaussianBlur stdDeviation="2.2"/></filter>
 <clipPath id="ballClip"><circle cx="${B.x}" cy="${B.y}" r="${B.r}"/></clipPath>
 <clipPath id="floorClip"><rect x="0" y="${HORIZON}" width="${W}" height="${H - HORIZON}"/></clipPath>
</defs>
<rect width="${W}" height="${H}" fill="url(#sky)"/>
<path d="M380 250 Q980 200 ${W} 218 L${W} 330 Q980 312 380 338 Z" fill="#081a2f"/>
<path d="M400 326 Q980 300 ${W} 316 L${W} 330 Q980 314 400 340 Z" fill="#1fbf7d" opacity=".55"/>
<path d="M400 333 Q980 307 ${W} 323 L${W} 328 Q980 312 400 338 Z" fill="#f3c766" opacity=".55"/>
${stands}
<rect width="${W}" height="${H}" fill="url(#aura)"/>
<path d="M540 140 L${W} 82" stroke="#1d3655" stroke-width="10"/>
${beams}${lights}
<g clip-path="url(#floorClip)">
 <rect x="0" y="${HORIZON}" width="${W}" height="${H - HORIZON}" fill="url(#wood)"/>
 ${planks}
 <rect x="0" y="${HORIZON}" width="${W}" height="${H - HORIZON}" fill="url(#sheen)"/>
 <path d="M995 612 L1245 612 L1335 760 L905 760 Z" fill="url(#paint)" opacity=".92"/>
 <g fill="none" stroke="#f5f1e6" stroke-width="5" opacity=".85">
  <line x1="420" y1="612" x2="${W}" y2="612"/>
  <path d="M995 612 L905 760 M1245 612 L1335 760 M905 760 L1335 760"/>
  <path d="M960 760 A160 34 0 0 0 1280 760" opacity=".7"/>
  <path d="M560 612 Q560 900 1120 905 Q1690 900 1690 612" stroke-width="6"/>
 </g>
 <rect x="0" y="${HORIZON}" width="${W}" height="${H - HORIZON}" filter="url(#grain)" opacity=".18"/>
</g>
<!-- Hoop: stanchion, arm, backboard, rim and net -->
<path d="M1300 612 L1300 250 L1150 250" fill="none" stroke="#0b1f36" stroke-width="22"/>
<path d="M1300 612 L1300 250" stroke="#21476b" stroke-width="6" opacity=".6"/>
<rect x="1250" y="520" width="112" height="96" rx="8" fill="#0d2846"/>
<rect x="1250" y="560" width="112" height="9" fill="#1fbf7d"/>
<rect x="1250" y="572" width="112" height="4" fill="#e9bd5a"/>
<rect x="1008" y="244" width="224" height="148" rx="4" fill="url(#board)" stroke="#eef5ff" stroke-width="5"/>
<rect x="1078" y="318" width="84" height="64" fill="none" stroke="#eef5ff" stroke-width="5"/>
<path d="M1110 392 L1110 404 M1130 392 L1130 404" stroke="#c9d6e2" stroke-width="5"/>
<g stroke="#f4f7fb" stroke-width="2.2" opacity=".9" fill="none">${net}<ellipse cx="${rim.x}" cy="${low.y + 3}" rx="${low.rx}" ry="6"/></g>
<ellipse cx="${rim.x}" cy="${rim.y}" rx="${rim.rx}" ry="${rim.ry}" fill="none" stroke="#f06a1c" stroke-width="7"/>
<!-- Ball in the foreground -->
<ellipse cx="${B.x + 18}" cy="${B.y + B.r - 6}" rx="${B.r * 1.05}" ry="30" fill="url(#shadow)"/>
<g clip-path="url(#ballClip)">
 <circle cx="${B.x}" cy="${B.y}" r="${B.r}" fill="url(#leather)"/>
 <rect x="${B.x - B.r}" y="${B.y - B.r}" width="${B.r * 2}" height="${B.r * 2}" filter="url(#grain)" opacity=".55"/>
 <g fill="none" stroke="#2a0f03" stroke-width="7" stroke-linecap="round">
  <path d="M${B.x - 18} ${B.y - B.r - 5} C${B.x + 70} ${B.y - 60} ${B.x + 70} ${B.y + 70} ${B.x - 10} ${B.y + B.r + 5}"/>
  <path d="M${B.x - B.r - 5} ${B.y + 10} C${B.x - 60} ${B.y - 20} ${B.x + 60} ${B.y - 25} ${B.x + B.r + 5} ${B.y + 18}"/>
  <path d="M${B.x - 120} ${B.y - 118} C${B.x - 40} ${B.y - 60} ${B.x - 40} ${B.y + 70} ${B.x - 125} ${B.y + 112}"/>
  <path d="M${B.x + 112} ${B.y - 125} C${B.x + 150} ${B.y - 60} ${B.x + 155} ${B.y + 50} ${B.x + 122} ${B.y + 112}"/>
 </g>
 <ellipse cx="${B.x - 62}" cy="${B.y - 84}" rx="58" ry="34" fill="#ffe7c2" opacity=".28" filter="url(#soft)" transform="rotate(-28 ${B.x - 62} ${B.y - 84})"/>
 <circle cx="${B.x}" cy="${B.y}" r="${B.r}" fill="url(#rimlight)"/>
</g>
<rect width="${W}" height="${H}" fill="url(#fadeL)"/>
<rect width="${W}" height="${H}" fill="url(#fadeB)"/>
</svg>`;

const out = resolve(root, 'public');
writeFileSync(resolve(root, 'scripts/brand/basketball-arena.svg'), svg);
const png = await sharp(Buffer.from(svg)).png().toBuffer();
writeFileSync(resolve(out, 'basketball-arena.png'), png);
for (const w of [768, 1536]) await sharp(png).resize({width: w}).webp({quality: 84}).toFile(resolve(out, `basketball-arena-${w}.webp`));
console.log('wrote basketball-arena.png, -768.webp, -1536.webp');
