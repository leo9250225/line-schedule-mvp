// 所有官方帳號共用：/functions/v1/line-webhook?ch=<line_channels.id>
// 沒帶 ch 時用環境變數 LINE_CHANNEL_SECRET（本機開發／單一帳號模式）
import { prodDeps } from '../_shared/prod.ts';
import { handleWebhookRequest } from '../_shared/webhook.ts';

declare const Deno: any;
const deps = prodDeps();

Deno.serve(async (req: Request) => {
  const url = new URL(req.url);
  const res = await handleWebhookRequest(deps, {
    ch: url.searchParams.get('ch'), signature: req.headers.get('x-line-signature'), raw: await req.text(),
    defaultSecret: Deno.env.get('LINE_CHANNEL_SECRET'),
  });
  return new Response(res.body, { status: res.status });
});
