// POST { action, idToken, ...參數 } → { ok, data | error, message }
import { cors, prodDeps } from '../_shared/prod.ts';
import { handleApi } from '../_shared/router.ts';

declare const Deno: any;
const deps = prodDeps();

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
  if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405, headers: cors });
  let body: any;
  try { body = await req.json(); } catch { body = {}; }
  const res = await handleApi(deps, body);
  return new Response(JSON.stringify(res.body), { status: res.status, headers: { ...cors, 'Content-Type': 'application/json' } });
});
