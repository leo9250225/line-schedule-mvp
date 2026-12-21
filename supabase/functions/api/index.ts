// 單一 Edge Function，三個入口（部署這一支就夠）：
//   POST /functions/v1/api                               { action, idToken, ...參數 } → { ok, data | error, message }
//   POST /functions/v1/api/line-webhook?ch=<帳號 id>     LINE webhook（驗簽章）
//   POST /functions/v1/api/cron                          pg_cron 每 5 分鐘呼叫，需帶 x-cron-secret
// cron/、line-webhook/ 兩支獨立 function 仍保留，想分開部署也可以。
import { cors, prodDeps } from '../_shared/prod.ts';
import { handleApi } from '../_shared/router.ts';
import { handleWebhookRequest } from '../_shared/webhook.ts';
import { runCommunityCron } from '../_shared/community-cron.ts';

declare const Deno: any;
const deps = prodDeps();

/** cron 密鑰：環境變數 CRON_SECRET，沒設就讀 Vault 裡名為 cron_secret 的密鑰（pg_cron 也從 Vault 取同一把） */
let cronSecret: string | null = Deno.env.get('CRON_SECRET') || null;
async function getCronSecret(): Promise<string | null> {
  if (cronSecret) return cronSecret;
  const [r] = await deps.sql.query(`select decrypted_secret from vault.decrypted_secrets where name = 'cron_secret'`);
  cronSecret = r?.decrypted_secret ?? null;
  return cronSecret;
}

Deno.serve(async (req: Request) => {
  const url = new URL(req.url);
  if (url.pathname.endsWith('/line-webhook')) {
    const res = await handleWebhookRequest(deps, {
      ch: url.searchParams.get('ch'), signature: req.headers.get('x-line-signature'), raw: await req.text(),
      defaultSecret: Deno.env.get('LINE_CHANNEL_SECRET'),
    });
    return new Response(res.body, { status: res.status });
  }
  if (url.pathname.endsWith('/cron')) {
    const secret = await getCronSecret();
    if (!secret || req.headers.get('x-cron-secret') !== secret) return new Response('Forbidden', { status: 403 });
    const result = await runCommunityCron(deps);
    return new Response(JSON.stringify({ ok: true, result }), { headers: { 'Content-Type': 'application/json' } });
  }
  if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
  if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405, headers: cors });
  let body: any;
  try { body = await req.json(); } catch { body = {}; }
  const res = await handleApi(deps, body);
  return new Response(JSON.stringify(res.body), { status: res.status, headers: { ...cors, 'Content-Type': 'application/json' } });
});
