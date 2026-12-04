// Responsive variants of the basketball banner master (public/basketball-arena.png, 2172x724, generated artwork).
// Desktop: full frame at 1448/2172 px. Phones: a portrait-friendly crop of the hoop and ball at full resolution.
// Usage: node scripts/brand/build-basketball-art.mjs
import {existsSync} from 'node:fs';
import {delimiter, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const root = resolve(import.meta.dirname, '../..');
const entry = [resolve(root, 'node_modules/sharp/lib/index.js'), ...(process.env.PATH ?? '').split(delimiter).map(p => resolve(p, '../sharp/lib/index.js'))].find(existsSync);
const {default: sharp} = await import(pathToFileURL(entry).href);
const src = resolve(root, 'public/basketball-arena.png'), out = n => resolve(root, 'public', n);
const {width, height} = await sharp(src).metadata();
for (const w of [1448, 2172]) await sharp(src).resize({width: w}).webp({quality: 78}).toFile(out(`basketball-arena-${w}.webp`));
// Phone crop: from x=1380 to the right edge (ball, hoop and stanchion), full height.
await sharp(src).extract({left: 1380, top: 0, width: width - 1380, height}).webp({quality: 78}).toFile(out('basketball-arena-mobile.webp'));
console.log('wrote basketball-arena-1448.webp, -2172.webp, -mobile.webp');
