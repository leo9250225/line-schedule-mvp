// 由 pg_cron + pg_net 每 5 分鐘呼叫（見 README）。需帶 x-cron-secret。
import { prodDeps } from '../_shared/prod.ts';
import { runCommunityCron } from '../_shared/community-cron.ts';

declare const Deno: any;
const deps = prodDeps();

Deno.serve(async (req: Request) => {
  if (req.headers.get('x-cron-secret') !== Deno.env.get('CRON_SECRET')) return new Response('Forbidden', { status: 403 });
  const result = await runCommunityCron(deps);
  return new Response(JSON.stringify({ ok: true, result }), { headers: { 'Content-Type': 'application/json' } });
});
