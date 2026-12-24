import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bindResident, createDeps, enableStage2, seedSite } from './helpers.ts';
import { handleWebhookEvents } from '../supabase/functions/_shared/webhook.ts';
import { runCommunityCron } from '../supabase/functions/_shared/community-cron.ts';

async function setup() {
  const t = await createDeps();
  const s = await seedSite(t);
  await enableStage2(t, s.site.id);
  await bindResident(t, s, 'U_r1', '1F', '王小明');
  t.line.clear();
  return { t, s };
}

test('預約訪客：QR 只能用一次、預約時間 ±4 小時內有效，到了通知住戶', async () => {
  const { t, s } = await setup();
  const expected = new Date(t.clock.t.getTime() + 5 * 3_600_000).toISOString();
  const v = await t.call('U_r1', 'visitor_create', { unit_id: s.unit['1F'].id, visitor_name: '陳阿姨', headcount: 2, plate_no: 'ABC-1234', expected_at: expected });
  assert.match(v.share_url, /^https:\/\/web\.test\/visitor\.html#t=/);
  // 太早來（5 小時前）不行
  await assert.rejects(t.call('U_guard', 'visitor_check_in_qr', { site_id: s.site.id, token: v.token }), /不在預約時間內/);
  t.clock.advance(90); // 預計時間前 3.5 小時
  // 掃到的是整個網址也可以
  const r = await t.call('U_guard', 'visitor_check_in_qr', { site_id: s.site.id, token: v.share_url });
  assert.equal(r.visitor_name, '陳阿姨');
  assert.equal(r.unit_text, 'A 1F');
  assert.match((t.line.to('U_r1')[0].messages[0] as any).text, /陳阿姨.*已到/);
  await assert.rejects(t.call('U_guard', 'visitor_check_in_qr', { site_id: s.site.id, token: v.token }), { code: 'bad_qr' });
  // 太晚來（超過 4 小時）不行
  const v2 = await t.call('U_r1', 'visitor_create', { unit_id: s.unit['1F'].id, visitor_name: '小李', expected_at: t.clock.t.toISOString() });
  t.clock.advance(4 * 60 + 1);
  await assert.rejects(t.call('U_guard', 'visitor_check_in_qr', { site_id: s.site.id, token: v2.token }), /不在預約時間內/);
});

test('住戶只能幫自己戶預約；尚未到訪可取消', async () => {
  const { t, s } = await setup();
  await assert.rejects(t.call('U_r1', 'visitor_create', { unit_id: s.unit['2F'].id, visitor_name: 'x', expected_at: t.clock.t.toISOString() }), { code: 'forbidden' });
  const v = await t.call('U_r1', 'visitor_create', { unit_id: s.unit['1F'].id, visitor_name: 'x', expected_at: t.clock.t.toISOString() });
  assert.equal((await t.call('U_r1', 'visitor_my')).length, 1);
  await t.call('U_r1', 'visitor_cancel', { id: v.id });
  assert.equal((await t.call('U_r1', 'visitor_my')).length, 0);
  await assert.rejects(t.call('U_guard', 'visitor_check_in_qr', { site_id: s.site.id, token: v.token }), { code: 'bad_qr' });
});

test('無預約訪客：推播住戶同意／拒絕按鈕，按下後櫃台清單更新', async () => {
  const { t, s } = await setup();
  const w = await t.call('U_guard', 'visitor_walk_in', { site_id: s.site.id, unit_id: s.unit['1F'].id, visitor_name: '快遞阿伯' });
  assert.equal(w.notified, true);
  const msg = t.line.to('U_r1')[0].messages[0] as any;
  assert.equal(msg.template.type, 'confirm');
  let list = await t.call('U_guard', 'visitor_counter_list', { site_id: s.site.id });
  assert.equal(list.waiting.length, 1);
  // 別人按無效
  await handleWebhookEvents(t.deps, [{ type: 'postback', replyToken: 'r0', source: { userId: 'U_x' }, postback: { data: msg.template.actions[0].data } }]);
  assert.equal((await t.call('U_guard', 'visitor_counter_list', { site_id: s.site.id })).waiting.length, 1);
  await handleWebhookEvents(t.deps, [{ type: 'postback', replyToken: 'r1', source: { userId: 'U_r1' }, postback: { data: msg.template.actions[0].data } }]);
  list = await t.call('U_guard', 'visitor_counter_list', { site_id: s.site.id });
  assert.equal(list.waiting.length, 0);
  assert.equal(list.inside.length, 1);
  // 再按一次：已處理
  await handleWebhookEvents(t.deps, [{ type: 'postback', replyToken: 'r2', source: { userId: 'U_r1' }, postback: { data: msg.template.actions[1].data } }]);
  assert.match((t.line.sent.at(-1)!.messages[0] as any).text, /已經處理過/);
  // 離開
  await t.call('U_guard', 'visitor_check_out', { id: list.inside[0].id });
  list = await t.call('U_guard', 'visitor_counter_list', { site_id: s.site.id });
  assert.equal(list.inside.length, 0);
  assert.equal(list.left.length, 1);
});

test('該戶沒人綁 LINE：保全可代為核准；拒絕的不會入內', async () => {
  const { t, s } = await setup();
  const w = await t.call('U_guard', 'visitor_walk_in', { site_id: s.site.id, unit_id: s.unit['3F'].id, visitor_name: '朋友' });
  assert.equal(w.notified, false);
  await assert.rejects(t.call('U_r1', 'visitor_decide', { id: w.id, approve: true }), { code: 'forbidden' });
  await t.call('U_guard', 'visitor_guard_decide', { id: w.id, approve: false });
  const list = await t.call('U_guard', 'visitor_counter_list', { site_id: s.site.id });
  assert.equal(list.inside.length, 0);
  assert.equal(list.waiting.length, 0);
});

test('當天 24:00 未離開列入交班事項', async () => {
  const { t, s } = await setup();
  t.clock.set('2026-12-21T14:00:00Z'); // 台北 22:00
  const w = await t.call('U_guard', 'visitor_walk_in', { site_id: s.site.id, unit_id: s.unit['3F'].id, visitor_name: '過夜親戚' });
  await t.call('U_guard', 'visitor_guard_decide', { id: w.id, approve: true });
  assert.equal((await t.call('U_guard', 'visitor_counter_list', { site_id: s.site.id })).handover.length, 0);
  t.clock.set('2026-12-21T16:30:00Z'); // 台北隔天 00:30
  const list = await t.call('U_guard', 'visitor_counter_list', { site_id: s.site.id });
  assert.equal(list.handover.length, 1);
  assert.equal(list.inside.length, 0);
});

test('訪客紀錄保留 1 年後自動刪除姓名與車號（凌晨 3 點那一輪）', async () => {
  const { t, s } = await setup();
  const v = await t.call('U_r1', 'visitor_create', { unit_id: s.unit['1F'].id, visitor_name: '陳阿姨', plate_no: 'ABC-1234', expected_at: t.clock.t.toISOString() });
  // created_at 由資料庫 now() 產生（真實時間），固定成測試時鐘，否則日期一過測試就失效
  await t.sql.query(`update visitors set created_at = $2 where id = $1`, [v.id, t.clock.t]);
  t.clock.set('2027-12-20T19:00:00Z'); // 未滿 1 年，台北 03:00
  await runCommunityCron(t.deps);
  let [row] = await t.sql.query(`select visitor_name, plate_no from visitors where id = $1`, [v.id]);
  assert.equal(row.visitor_name, '陳阿姨');
  t.clock.set('2027-12-22T19:00:00Z');
  await runCommunityCron(t.deps);
  [row] = await t.sql.query(`select visitor_name, plate_no, token from visitors where id = $1`, [v.id]);
  assert.deepEqual(row, { visitor_name: '（已清除）', plate_no: null, token: null });
});

test('模組未開啟時擋下', async () => {
  const t = await createDeps();
  const s = await seedSite(t);
  await bindResident(t, s, 'U_r1', '1F');
  await assert.rejects(t.call('U_r1', 'visitor_create', { unit_id: s.unit['1F'].id, visitor_name: 'x', expected_at: t.clock.t.toISOString() }), { code: 'module_off' });
});
