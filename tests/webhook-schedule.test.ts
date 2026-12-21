import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { bindResident, createDeps, seedSite } from './helpers.ts';
import { handleWebhookEvents, verifySignature } from '../supabase/functions/_shared/webhook.ts';
import { handleApi } from '../supabase/functions/_shared/router.ts';

test('webhook 簽章驗證', async () => {
  const body = '{"events":[]}';
  const sig = createHmac('sha256', 'secret').update(body).digest('base64');
  assert.equal(await verifySignature('secret', body, sig), true);
  assert.equal(await verifySignature('secret', body + ' ', sig), false);
  assert.equal(await verifySignature('secret', body, null), false);
});

test('關鍵字「包裹」用 Reply 回覆待領清單（不算推播則數）', async () => {
  const t = await createDeps();
  const s = await seedSite(t);
  await bindResident(t, s, 'U_r1', '1F');
  await t.call('U_guard', 'parcel_log', { site_id: s.site.id, unit_id: s.unit['1F'].id, kind: 'cold', location: '冰箱' });
  await t.call('U_guard', 'parcel_log', { site_id: s.site.id, unit_id: s.unit['2F'].id, kind: 'parcel' });
  t.line.clear();
  await handleWebhookEvents(t.deps, [{ type: 'message', replyToken: 'rt', source: { userId: 'U_r1' }, message: { type: 'text', text: '包裹' } }]);
  assert.equal(t.line.sent.length, 1);
  assert.equal(t.line.sent[0].api, 'reply');
  const text = (t.line.sent[0].messages[0] as any).text as string;
  assert.match(text, /A 1F 待領 1 件/);
  assert.match(text, /冷藏（冰箱）/);
  assert.ok(!text.includes('2F'), '不會看到別戶');
  await handleWebhookEvents(t.deps, [{ type: 'message', replyToken: 'rt2', source: { userId: 'U_nobody' }, message: { type: 'text', text: '包裹' } }]);
  assert.match((t.line.sent.at(-1)!.messages[0] as any).text, /還沒有綁定/);
  await handleWebhookEvents(t.deps, [{ type: 'message', replyToken: 'rt3', source: { userId: 'U_r1' }, message: { type: 'text', text: '你好' } }]);
  assert.match((t.line.sent.at(-1)!.messages[0] as any).text, /選單/);
  await handleWebhookEvents(t.deps, [{ type: 'message', replyToken: 'rt4', source: { userId: 'U_r1' }, message: { type: 'text', text: '報修' } }]);
  assert.match((t.line.sent.at(-1)!.messages[0] as any).text, /線上報修請點：\n.*page=repairs/);
  const [{ n }] = await t.sql.query(`select count(*)::int as n from notification_log`);
  assert.equal(n, 3, '只有綁定審核、歡迎訊息、冷藏件推播計則數，Reply 不計');
});

test('保全綁定員工編號、劃休；主管審核', async () => {
  const t = await createDeps();
  const s = await seedSite(t);
  const g = await t.call('U_admin', 'guard_create', { employee_no: 'G100', name: '新人', site_id: s.site.id });
  await assert.rejects(t.call('U_new', 'guard_bind', { employee_no: 'G100', bind_code: 'x' }), { code: 'wrong_code' });
  await t.call('U_new', 'guard_bind', { employee_no: 'G100', bind_code: g.bind_code });
  assert.equal(t.line.menus.get('U_new'), 'rm-guard');
  await assert.rejects(t.call('U_other', 'guard_bind', { employee_no: 'G100', bind_code: g.bind_code }), { code: 'conflict' });
  const l = await t.call('U_new', 'leave_request', { day: '2027-01-05' });
  await assert.rejects(t.call('U_new', 'leave_request', { day: '2027-01-05' }), { code: 'conflict' });
  await t.call('U_admin', 'leave_decide', { id: l.id, approve: true });
  assert.equal((await t.call('U_new', 'my_leaves'))[0].status, 'approved');
  await t.call('U_admin', 'shift_create', { site_id: s.site.id, guard_id: g.id, starts_at: '2027-01-06T00:00:00Z', ends_at: '2027-01-06T12:00:00Z' });
  assert.equal((await t.call('U_new', 'my_shifts', {})).length, 1);
  await assert.rejects(t.call('U_new', 'guard_list'), { code: 'forbidden' });
});

test('API：未知 action、未登入、系統錯誤不外洩細節', async () => {
  const t = await createDeps();
  assert.equal((await handleApi(t.deps, { action: 'drop_table', idToken: 'dev:U' })).status, 400);
  assert.equal((await handleApi(t.deps, { action: 'me', idToken: 'bad' })).status, 401);
  assert.equal((await handleApi(t.deps, { action: 'toString', idToken: 'dev:U' })).status, 400);
});
