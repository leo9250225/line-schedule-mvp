// 多官方帳號：開通精靈、Vault、推播走對帳號、webhook 路由、額度提醒
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bindResident, createDeps, enableStage2, seedSite } from './helpers.ts';
import { handleWebhookRequest } from '../supabase/functions/_shared/webhook.ts';
import { checkQuotas } from '../supabase/functions/_shared/platform.ts';

async function sign(secret: string, body: string) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return Buffer.from(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body))).toString('base64');
}

/** 社區＋系統商；LINE 的「webhook 測試」接到真的 handleWebhookRequest */
async function setup() {
  const t = await createDeps();
  const s = await seedSite(t, ['1F', '2F', '3F']);
  await t.sql.query(`insert into platform_admins (line_user_id, name) values ('U_pf', '開通人員')`);
  const secrets = new Map<string, string>(); // channelId → channel secret
  t.line.onWebhookTest = async (_ch, url) => {
    const id = new URL(url).searchParams.get('ch')!;
    const [row] = await t.sql.query(`select bot_user_id from line_channels where id = $1`, [id]);
    const raw = JSON.stringify({ destination: row.bot_user_id, events: [] });
    return (await handleWebhookRequest(t.deps, { ch: id, signature: await sign(secrets.get(id)!, raw), raw })).status;
  };
  async function addChannel(opts: { kind: 'community' | 'company'; site_id?: string; secret: string; liff: string; login: string }) {
    const { id } = await t.call('U_pf', 'channel_save', {
      company_id: s.companyId, site_id: opts.site_id, kind: opts.kind, channel_secret: opts.secret, access_token: `tok-${opts.liff}`,
      login_channel_id: opts.login, liff_id: opts.liff,
    });
    secrets.set(id, opts.secret);
    t.line.bots.set(id, { userId: `Ubot-${opts.liff}`, basicId: `@${opts.liff}`, displayName: opts.kind === 'community' ? '幸福社區' : '安心保全' });
    t.line.quota.set(id, { limit: 3000, used: 10 });
    return id as string;
  }
  /** 跑完整個精靈並上線 */
  async function goLive(id: string, liff: string) {
    for (const step of ['bot', 'name_confirmed', 'webhook', 'richmenu']) await t.call('U_pf', 'channel_check', { id, step });
    await t.call('U_pf', 'channel_setup_liff_check', { entry_liff: liff });
    await t.call('U_pf', 'channel_check', { id, step: 'quota' });
    return t.call('U_pf', 'channel_go_live', { id });
  }
  return { t, s, secrets, addChannel, goLive };
}

test('開通精靈：密鑰只存 Vault、每步依序檢查、全部通過才能上線', async () => {
  const { t, s, addChannel } = await setup();
  await bindResident(t, s, 'U_r1', '1F', '王小明');
  const id = await addChannel({ kind: 'community', site_id: s.site.id, secret: 'sec-site', liff: 'liff-site', login: '1001' });

  // 資料表裡沒有明碼
  const [row] = await t.sql.query(`select row_to_json(c)::text as j from line_channels c where id = $1`, [id]);
  assert.ok(!row.j.includes('sec-site') && !row.j.includes('tok-liff-site'));
  assert.equal(t.secrets.values.size, 2);

  // 順序：沒查 bot 不能設 webhook；不能直接上線
  await assert.rejects(t.call('U_pf', 'channel_check', { id, step: 'webhook' }), /Token 有效/);
  await assert.rejects(t.call('U_pf', 'channel_go_live', { id }), { code: 'conflict' });

  let r = await t.call('U_pf', 'channel_check', { id, step: 'bot' });
  assert.equal(r.checks.bot.display_name, '幸福社區', '回傳帳號名稱讓開通人員確認');
  await assert.rejects(t.call('U_pf', 'channel_check', { id, step: 'webhook' }), /確認帳號名稱/);
  await t.call('U_pf', 'channel_check', { id, step: 'name_confirmed' });
  r = await t.call('U_pf', 'channel_check', { id, step: 'webhook' });
  assert.equal(r.checks.webhook.ok, true, 'LINE 測試打到 webhook，簽章驗證通過');
  assert.equal(t.line.webhook.get(id), `https://fn.test/line-webhook?ch=${id}`);

  r = await t.call('U_pf', 'channel_check', { id, step: 'richmenu' });
  const ids = r.checks.richmenu.ids;
  assert.deepEqual(Object.keys(ids).sort(), ['manager', 'resident']);
  const resMenu = t.line.richMenus.get(ids.resident)!;
  assert.equal(resMenu.channel, id);
  assert.ok(resMenu.image! > 1000, '圖片已上傳');
  assert.match(JSON.stringify(resMenu.body), /liff\.line\.me\/liff-site\?page=visitors/);
  assert.match(JSON.stringify(t.line.richMenus.get(ids.manager)!.body), /admin\.test\?tab=repairs/);
  assert.equal(t.line.defaults.get(id), ids.resident, '住戶版設為預設');

  // LIFF 掃碼：別人掃 → Provider 檢查不過；開通人員掃 → 通過，且用該帳號的 Login channel 驗 ID Token
  r = await t.call('U_r1', 'channel_setup_liff_check', { entry_liff: 'liff-site' });
  assert.equal(r.checks.provider.ok, false);
  r = await t.call('U_pf', 'channel_setup_liff_check', { entry_liff: 'liff-site' });
  assert.equal(r.checks.provider.ok, true);
  assert.equal(t.verifiedWith.at(-1), '1001');

  t.line.quota.set(id, { limit: 200, used: 0 });
  r = await t.call('U_pf', 'channel_check', { id, step: 'quota' });
  assert.equal(r.checks.quota.estimate, 26, '3 戶 × 8.5 則');
  assert.equal(r.checks.quota.warn, false);
  assert.equal(r.setup_status, 'verified');

  const live = await t.call('U_pf', 'channel_go_live', { id });
  assert.equal(live.synced, 2, '已綁定的住戶與總幹事換上新帳號的選單');
  assert.equal(t.line.menuOf('U_r1', id), ids.resident);
  assert.equal(t.line.menuOf('U_mgr', id), ids.manager);

  // 綁定通知單改用社區自己帳號的 LIFF
  const sheet = await t.call('U_mgr', 'bind_sheet', { site_id: s.site.id });
  assert.match(sheet.sheets[0].url, /^https:\/\/liff\.line\.me\/liff-site\?page=bind/);

  // 一般人不能操作精靈
  await assert.rejects(t.call('U_admin', 'channel_check', { id, step: 'bot' }), { code: 'forbidden' });
});

test('更新憑證：舊 token 從 Vault 刪除、檢查重跑', async () => {
  const { t, s, addChannel, goLive, secrets } = await setup();
  const id = await addChannel({ kind: 'community', site_id: s.site.id, secret: 'sec-1', liff: 'liff-site', login: '1001' });
  await goLive(id, 'liff-site');
  const [before] = await t.sql.query(`select secret_vault_id, token_vault_id from line_channels where id = $1`, [id]);
  await assert.rejects(t.call('U_pf', 'channel_save', { id, channel_secret: 'only-one', login_channel_id: '1001', liff_id: 'liff-site' }), /同時/);
  const r = await t.call('U_pf', 'channel_save', { id, channel_secret: 'sec-2', access_token: 'tok-2', login_channel_id: '1001', liff_id: 'liff-site' });
  assert.equal(r.reset, true);
  secrets.set(id, 'sec-2');
  assert.ok(!t.secrets.values.has(before.secret_vault_id) && !t.secrets.values.has(before.token_vault_id), '舊密鑰已刪除');
  const g = await t.call('U_pf', 'channel_get', { id });
  assert.equal(g.steps.every((x: any) => !x.ok), true, '檢查清空，要重跑');
  assert.equal(g.secret_vault_id, undefined, '不回傳 Vault id');
  // 舊 secret 簽的 webhook 不再接受
  const raw = JSON.stringify({ destination: 'Ubot-liff-site', events: [] });
  assert.equal((await handleWebhookRequest(t.deps, { ch: id, signature: await sign('sec-1', raw), raw })).status, 401);
  assert.equal((await handleWebhookRequest(t.deps, { ch: id, signature: await sign('sec-2', raw), raw })).status, 200);
});

test('推播走對帳號：住戶通知用社區帳號、保全通知用公司帳號；同一人兩個身分各自收', async () => {
  const { t, s, addChannel, goLive } = await setup();
  await enableStage2(t, s.site.id);
  await bindResident(t, s, 'U_r1', '1F', '王小明');
  await bindResident(t, s, 'U_guard', '2F', '保全阿明'); // 保全也住在這個社區
  const site = await addChannel({ kind: 'community', site_id: s.site.id, secret: 'sec-s', liff: 'liff-site', login: '1001' });
  const comp = await addChannel({ kind: 'company', secret: 'sec-c', liff: 'liff-co', login: '2001' });
  await goLive(site, 'liff-site');
  await goLive(comp, 'liff-co');
  assert.equal(t.line.menuOf('U_guard', site), t.line.defaults.get(site), '在社區帳號上是住戶選單');
  assert.ok(t.line.menuOf('U_guard', comp), '在公司帳號上是保全選單');
  t.line.clear();

  // 緊急公告 → 社區帳號 multicast 給兩戶
  await t.call('U_mgr', 'notice_create', { site_id: s.site.id, title: '停水', body: '明天停水', category: 'outage' });
  assert.equal(t.line.to('U_r1', site).length, 1);
  assert.equal(t.line.to('U_guard', site).length, 1);
  assert.equal(t.line.to('U_guard', comp).length, 0, '住戶身分的通知不會從公司帳號送');

  // 保全巡邏報修 → 進度推給保全：走公司帳號
  const { id } = await t.call('U_guard', 'repair_create', { site_id: s.site.id, as_guard: true, location: 'B1', category: 'other', description: '燈壞了' });
  assert.equal(t.line.to('U_mgr', site).length, 1, '總幹事從社區帳號收到新報修');
  await t.call('U_mgr', 'repair_move', { id, to: 'rejected', message: '已由清潔處理' });
  const g = t.line.to('U_guard', comp);
  assert.equal(g.length, 1);
  assert.match((g[0].messages[0] as any).text, /不受理|已由清潔處理/);
  assert.equal(t.line.to('U_guard', site).length, 1, '社區帳號上只有剛才的公告');

  const logs = await t.sql.query(`select kind, channel_id from notification_log where kind <> 'member' order by id`);
  assert.deepEqual(logs.map((l: any) => [l.kind, l.channel_id]), [['notice', site], ['repair', site], ['repair', comp]]);
});

test('webhook 路由：未知帳號、簽章錯、destination 不符都擋下；關鍵字回覆用該社區的 LIFF', async () => {
  const { t, s, addChannel, goLive } = await setup();
  await bindResident(t, s, 'U_r1', '1F', '王小明');
  const id = await addChannel({ kind: 'community', site_id: s.site.id, secret: 'sec-s', liff: 'liff-site', login: '1001' });
  await goLive(id, 'liff-site');
  const ev = (type: string, extra: object) => ({ type, replyToken: 'rt', source: { userId: 'U_r1' }, ...extra });
  const raw = JSON.stringify({ destination: 'Ubot-liff-site', events: [ev('message', { message: { type: 'text', text: '公告' } })] });

  assert.equal((await handleWebhookRequest(t.deps, { ch: '00000000-0000-0000-0000-000000000000', signature: 'x', raw })).status, 404);
  assert.equal((await handleWebhookRequest(t.deps, { ch: id, signature: await sign('wrong', raw), raw })).status, 401);
  const stolen = JSON.stringify({ destination: 'Ubot-other', events: [] });
  assert.equal((await handleWebhookRequest(t.deps, { ch: id, signature: await sign('sec-s', stolen), raw: stolen })).status, 401, 'destination 不符');
  assert.equal((await handleWebhookRequest(t.deps, { ch: null, signature: 'x', raw })).status, 404, '沒有 ch 又沒有預設 secret');

  t.line.clear();
  assert.equal((await handleWebhookRequest(t.deps, { ch: id, signature: await sign('sec-s', raw), raw })).status, 200);
  const r = t.line.sent.at(-1)!;
  assert.equal(r.api, 'reply');
  assert.equal(r.channel, id, '用同一個帳號 Reply');
  assert.match((r.messages[0] as any).text, /liff\.line\.me\/liff-site\?page=/);

  const follow = JSON.stringify({ destination: 'Ubot-liff-site', events: [ev('follow', {})] });
  await handleWebhookRequest(t.deps, { ch: id, signature: await sign('sec-s', follow), raw: follow });
  assert.match((t.line.sent.at(-1)!.messages[0] as any).text, new RegExp(`page=bind&code=${s.site.code}`), '加好友就帶入社區代碼');
});

test('額度 80% 每天檢查，提醒總幹事升級，一個月只提醒一次', async () => {
  const { t, s, addChannel, goLive } = await setup();
  const id = await addChannel({ kind: 'community', site_id: s.site.id, secret: 'sec-s', liff: 'liff-site', login: '1001' });
  await goLive(id, 'liff-site');
  t.line.clear();
  t.line.quota.set(id, { limit: 3000, used: 1000 });
  t.clock.advance(24 * 60);
  assert.equal(await checkQuotas(t.deps), 1);
  assert.equal(t.line.to('U_mgr').length, 0, '還沒到 80%');
  assert.equal(await checkQuotas(t.deps), 0, '一天只查一次');

  t.line.quota.set(id, { limit: 3000, used: 2500 });
  t.clock.advance(24 * 60);
  await checkQuotas(t.deps);
  const m = t.line.to('U_mgr', id);
  assert.equal(m.length, 1);
  assert.match((m[0].messages[0] as any).text, /2500 \/ 3000/);
  const me = await t.call('U_mgr', 'me');
  assert.equal(me.quota_alerts.length, 1, '後台也顯示提醒');

  t.clock.advance(24 * 60);
  await checkQuotas(t.deps);
  assert.equal(t.line.to('U_mgr', id).length, 1, '同月不重複提醒');
});
