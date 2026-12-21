// 本機開發伺服器：PGlite＋假 LINE＋記憶體 Storage，不需要 Supabase 與 LINE 帳號。
//   npm run dev            → http://localhost:8787（加 --seed 建示範資料）
// 頁面網址加 ?dev=<LINE userId> 就以該身分登入，例如：
//   /admin.html?dev=U_admin  /index.html?dev=U_guard  /resident.html?dev=U_r1
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join, extname, normalize } from 'node:path';
import { createDeps, bindResident, seedSite, enableStage2, enableStage3 } from './helpers.ts';
import { handleApi } from '../supabase/functions/_shared/router.ts';
import { runCommunityCron } from '../supabase/functions/_shared/community-cron.ts';
import { handleWebhookEvents, handleWebhookRequest } from '../supabase/functions/_shared/webhook.ts';

const PORT = Number(process.env.PORT ?? 8787);
const WEB = join(import.meta.dirname, '..', 'web');
const t = await createDeps();
const base = `http://localhost:${PORT}`;
t.storage.base = `${base}/storage`;
t.deps.config.residentLiffUrl = `${base}/resident.html`;
t.deps.config.guardLiffUrl = `${base}/index.html`;
t.deps.config.adminUrl = `${base}/admin.html`;
t.deps.config.visitorPassUrl = `${base}/visitor.html`;
t.deps.config.webhookUrl = `${base}/line-webhook`;

// 開通精靈在本機：假帳號資料自動產生；「webhook 測試」真的打到本機的 /line-webhook 並驗簽章
t.line.autoBots = true;
t.line.onWebhookTest = async (_ch, url) => {
  const id = new URL(url).searchParams.get('ch')!;
  const [row] = await t.sql.query(`select bot_user_id, secret_vault_id from line_channels where id = $1`, [id]);
  const raw = JSON.stringify({ destination: row.bot_user_id, events: [] });
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(await t.secrets.read(row.secret_vault_id)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = Buffer.from(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(raw))).toString('base64');
  return (await handleWebhookRequest(t.deps, { ch: id, signature: sig, raw })).status;
};
t.deps.now = () => new Date();

// 假 LINE：推播印在終端機，也可在 /dev/line 查看
const origPush = t.line.push.bind(t.line);
t.line.push = async (to, m) => { console.log('[LINE push]', to, JSON.stringify(m).slice(0, 200)); return origPush(to, m); };
const origMulti = t.line.multicast.bind(t.line);
t.line.multicast = async (to, m) => { console.log('[LINE multicast]', to.length, '人', JSON.stringify(m).slice(0, 200)); return origMulti(to, m); };

if (process.argv.includes('--seed')) {
  const s = await seedSite(t, ['1F-1', '1F-2', '2F-1', '2F-2', '3F-1']);
  await t.sql.query(`insert into platform_admins (line_user_id, name) values ('U_pf', '開通人員')`);
  await bindResident(t, s, 'U_r1', '1F-1', '王小明');
  await bindResident(t, s, 'U_r2', '2F-1', '李大華');
  await t.call('U_mgr', 'notice_create', { site_id: s.site.id, title: '歡迎使用 LINE 社區服務', body: '公告、包裹通知都會在這裡。\n有問題請洽管理中心。', category: 'general', pinned: true });
  await t.call('U_guard', 'parcel_log', { site_id: s.site.id, unit_id: s.unit['1F-1'].id, kind: 'parcel', carrier: '黑貓', recipient_name: '王小明', location: 'A 櫃' });
  // 第二階段示範資料：模組、公設、廠商、委員
  await enableStage2(t, s.site.id);
  const allDays = [0, 1, 2, 3, 4, 5, 6];
  await t.call('U_mgr', 'facility_save', { site_id: s.site.id, name: '健身房', open_rules: allDays.map((weekday) => ({ weekday, start: '06:00', end: '22:00' })), slot_minutes: 60, capacity: 3, cost_points: 1 });
  await t.call('U_mgr', 'facility_save', { site_id: s.site.id, name: 'KTV 室', open_rules: allDays.map((weekday) => ({ weekday, start: '10:00', end: '22:00' })), slot_minutes: 120, capacity: 1, cost_points: 3, lottery: true, lottery_draw_hours: 48 });
  await t.call('U_mgr', 'vendor_save', { site_id: s.site.id, name: '大明水電', category: '水電', phone: '02-1234-5678' });
  await t.call('U_mgr', 'vendor_save', { site_id: s.site.id, name: '永安電梯', category: '電梯', phone: '02-8765-4321' });
  const inv = await t.call('U_admin', 'staff_invite_create', { site_id: s.site.id, role: 'committee', display_name: '陳主委' });
  await t.call('U_cm', 'staff_invite_accept', { code: inv.code });
  await t.call('U_r1', 'repair_create', { site_id: s.site.id, unit_id: s.unit['1F-1'].id, location: '1F-1 浴室', category: 'plumbing_electric', description: '洗手台漏水' });
  // 第三階段示範資料：管理費（規則、本月與上月帳單、幾筆收款與支出、一筆住戶上傳）、投票
  await enableStage3(t, s.site.id);
  await t.call('U_mgr', 'unit_import_csv', { site_id: s.site.id, csv: '棟別,樓層,戶號,坪數,車位,虛擬帳號\nA,1F-1,1F-1,32.5,1,95012000011\nA,1F-2,1F-2,28,0,95012000012\nA,2F-1,2F-1,32.5,1,95012000021\nA,2F-2,2F-2,28,0,95012000022\nA,3F-1,3F-1,40,2,95012000031' });
  await t.call('U_mgr', 'fee_rule_save', { site_id: s.site.id, method: 'per_ping', unit_price: 60, parking_fee: 500, due_day: 15, payment_info: '台灣銀行（004）帳號 123-456-789012\n戶名：幸福社區管理委員會\n或到管理中心繳現金' });
  const thisMonth = new Date().toLocaleDateString('sv', { timeZone: 'Asia/Taipei' }).slice(0, 7);
  const prev = new Date(`${thisMonth}-01T00:00:00Z`); prev.setUTCMonth(prev.getUTCMonth() - 1);
  const lastMonth = prev.toISOString().slice(0, 7);
  await t.call('U_mgr', 'fee_generate', { site_id: s.site.id, period: lastMonth });
  await t.call('U_mgr', 'fee_generate', { site_id: s.site.id, period: thisMonth });
  const lastBills = (await t.call('U_mgr', 'fee_bill_list', { site_id: s.site.id, period: lastMonth })).bills;
  for (const b of lastBills.filter((x: any) => !/3F-1|2F-2/.test(x.unit_text))) {
    await t.call('U_mgr', 'fee_payment_record', { bill_id: b.id, amount: b.amount, method: 'transfer', paid_on: `${lastMonth}-10` });
  }
  await t.call('U_mgr', 'fee_expense_add', { site_id: s.site.id, spent_on: `${lastMonth}-20`, category: '清潔', amount: 8000, note: '每月清潔' });
  const myBill = (await t.call('U_r2', 'fee_my', { unit_id: s.unit['2F-1'].id })).bills[0];
  await t.call('U_r2', 'fee_proof_upload', { bill_id: myBill.id, amount: myBill.remaining, memo: '末五碼 54321' });
  await t.call('U_cm', 'vote_create', { site_id: s.site.id, title: '中庭加裝遮雨棚', description: '估價 12 萬元，由公共基金支出。', options: ['贊成', '反對', '沒意見'], closes_at: new Date(Date.now() + 7 * 86400e3).toISOString() });
  console.log(`示範社區代碼 ${s.site.code}；3F-1 驗證碼 ${s.unit['3F-1'].bind_code}`);
  console.log(`系統商   ${base}/admin.html?dev=U_pf`);
  console.log(`管委會   ${base}/admin.html?dev=U_cm`);
  console.log(`公司主管 ${base}/admin.html?dev=U_admin`);
  console.log(`總幹事   ${base}/admin.html?dev=U_mgr`);
  console.log(`保全     ${base}/index.html?dev=U_guard`);
  console.log(`住戶     ${base}/resident.html?dev=U_r1  （未綁定：?dev=U_new）`);
}

setInterval(() => runCommunityCron(t.deps).catch(console.error), 60_000);

const types: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json; charset=utf-8' };

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', base);
  const body = async () => { let s = ''; for await (const c of req) s += c; return s; };
  if (req.method === 'POST' && url.pathname === '/api') {
    let j: any = {};
    try { j = JSON.parse(await body()); } catch {}
    const r = await handleApi(t.deps, j);
    res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(r.body));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/dev/cron') {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(await runCommunityCron(t.deps)));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/dev/say') { // 模擬住戶在 LINE 輸入文字
    const { user, text } = JSON.parse(await body());
    await handleWebhookEvents(t.deps, [{ type: 'message', replyToken: 'dev', source: { userId: user }, message: { type: 'text', text } }]);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(t.line.sent.at(-1)));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/line-webhook') {
    const r = await handleWebhookRequest(t.deps, { ch: url.searchParams.get('ch'), signature: req.headers['x-line-signature'] as string ?? null, raw: await body() });
    res.writeHead(r.status).end(r.body);
    return;
  }
  if (url.pathname === '/dev/line') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(t.line.sent, null, 2));
    return;
  }
  if (url.pathname.startsWith('/storage/')) {
    const f = t.storage.files.get(decodeURIComponent(url.pathname.slice(9)));
    if (!f) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': f.contentType }).end(Buffer.from(f.bytes));
    return;
  }
  if (url.pathname === '/config.js') { // 本機設定：API 指向自己、不載入 LIFF
    res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(`window.APP_CONFIG = { apiUrl: '/api', liffId: {}, dev: true };`);
    return;
  }
  const p = normalize(url.pathname === '/' ? '/index.html' : url.pathname).replace(/^(\.\.[/\\])+/, '');
  const file = join(WEB, p);
  if (!file.startsWith(WEB) || !existsSync(file)) { res.writeHead(404).end('Not found'); return; }
  res.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
}).listen(PORT, () => console.log(`開發伺服器 ${base}`));
