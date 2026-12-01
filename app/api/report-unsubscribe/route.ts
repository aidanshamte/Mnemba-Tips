import {env} from 'cloudflare:workers';
import {Store} from '@/lib/football/store.mjs';
import {verifyUnsubscribe, optOut} from '@/lib/football/report-delivery.mjs';
// Stop the daily report for one recipient. GET shows a confirmation button (link scanners and prefetchers must not
// unsubscribe anyone); POST, from that button or a mail client's one-click List-Unsubscribe, records the opt-out.
const page = (title: string, body: string, status = 200) => new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><meta name="robots" content="noindex"></head><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;line-height:1.5"><h1 style="font-size:1.25rem">${title}</h1>${body}</body></html>`, {status, headers: {'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store'}});
const bindings = () => env as unknown as Record<string, unknown>;
const params = (r: Request) => { const u = new URL(r.url); return {r: u.searchParams.get('r') ?? '', sig: u.searchParams.get('sig') ?? ''}; };
export async function GET(request: Request) {
  const {r, sig} = params(request);
  if (!verifyUnsubscribe(bindings(), r, sig)) return page('Link not valid', '<p>This unsubscribe link is not valid.</p>', 403);
  return page('Stop Mnemba Tips daily reports?', `<form method="post"><button type="submit" style="font:inherit;padding:.6rem 1rem">Stop daily reports</button></form>`);
}
export async function POST(request: Request) {
  const {r, sig} = params(request);
  if (!verifyUnsubscribe(bindings(), r, sig)) return page('Link not valid', '<p>This unsubscribe link is not valid.</p>', 403);
  await optOut(new Store(bindings().DB), r);
  return page('Unsubscribed', '<p>You will not receive further Mnemba Tips daily reports.</p>');
}
