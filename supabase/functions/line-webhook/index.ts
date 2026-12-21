import { prodDeps } from '../_shared/prod.ts';
import { handleWebhookEvents, verifySignature } from '../_shared/webhook.ts';

declare const Deno: any;
const deps = prodDeps();

Deno.serve(async (req: Request) => {
  const raw = await req.text();
  if (!(await verifySignature(Deno.env.get('LINE_CHANNEL_SECRET') ?? '', raw, req.headers.get('x-line-signature')))) {
    return new Response('Bad signature', { status: 401 });
  }
  const body = JSON.parse(raw || '{}');
  await handleWebhookEvents(deps, body.events ?? []);
  return new Response('OK');
});
