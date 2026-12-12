import {env} from 'cloudflare:workers';
import {Store} from '@/lib/football/store.mjs';
import {handleResendWebhook} from '@/lib/football/report-delivery.mjs';
// Resend delivery events (delivered, bounced, complained, suppressed, failed) for the daily report. Signed with the
// webhook secret (Svix scheme) and verified on the raw body before anything is read or written; no provider calls.
const bindings = () => env as unknown as Record<string, unknown>;
export async function POST(request: Request) {
  const h = request.headers, body = await request.text();
  const out = await handleResendWebhook(new Store(bindings().DB), bindings(), {id: h.get('svix-id') ?? h.get('webhook-id') ?? '', timestamp: h.get('svix-timestamp') ?? h.get('webhook-timestamp') ?? '', signature: h.get('svix-signature') ?? h.get('webhook-signature') ?? '', body});
  return new Response(JSON.stringify({result: out.result}), {status: out.status, headers: {'content-type': 'application/json', 'cache-control': 'no-store'}});
}
