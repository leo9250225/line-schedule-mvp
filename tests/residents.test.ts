import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bindResident, createDeps, seedSite } from './helpers.ts';
import { handleWebhookEvents } from '../supabase/functions/_shared/webhook.ts';

const bindArgs = (s: any, unitNo: string, code: string, name = '王小明') =>
  ({ site_code: s.site.code, building: 'A', unit_no: unitNo, bind_code: code, display_name: name, relation: 'owner' });

test('第一位綁定者 → 總幹事審核；核准後切住戶選單並推歡迎訊息', async () => {
  const t = await createDeps();
  const s = await seedSite(t);
  t.line.clear();
  const r = await t.call('U_r1', 'resident_bind', bindArgs(s, '1F', s.unit['1F'].bind_code));
  assert.deepEqual(r, { status: 'pending', approver: 'manager' });
  assert.equal(t.line.to('U_mgr').length, 1, '總幹事收到審核通知');
  assert.equal((await t.call('U_r1', 'resident_me')).state, 'pending');
  // 待審核時看不到包裹
  await assert.rejects(t.call('U_r1', 'parcel_my'), { code: 'not_bound' });

  const pending = await t.call('U_mgr', 'member_pending_list', { site_id: s.site.id });
  assert.equal(pending.length, 1);
  await t.call('U_mgr', 'member_decide', { unit_id: pending[0].unit_id, membership_id: pending[0].membership_id, approve: true });
  assert.equal((await t.call('U_r1', 'resident_me')).state, 'active');
  assert.equal(t.line.menus.get('U_r1'), 'rm-resident');
  assert.equal(t.line.to('U_r1').length, 1);
  const [ur] = await t.sql.query(`select is_primary from unit_residents where membership_id = $1`, [pending[0].membership_id]);
  assert.equal(ur.is_primary, true, '第一位成為主要住戶');
});

test('同戶已有主要住戶 → 由主要住戶用 LINE 按鈕核准', async () => {
  const t = await createDeps();
  const s = await seedSite(t);
  await bindResident(t, s, 'U_r1', '1F', '王小明');
  t.line.clear();
  const r = await t.call('U_r2', 'resident_bind', { ...bindArgs(s, '1F', s.unit['1F'].bind_code, '王太太'), relation: 'family' });
  assert.equal(r.approver, 'primary');
  const ask = t.line.to('U_r1');
  assert.equal(ask.length, 1);
  assert.equal(t.line.to('U_mgr').length, 0, '不打擾總幹事');
  const okData = (ask[0].messages[0] as any).template.actions[0].data;
  // 別戶的人不能按
  await handleWebhookEvents(t.deps, [{ type: 'postback', replyToken: 'rt0', source: { userId: 'U_stranger' }, postback: { data: okData } }]);
  assert.equal((await t.call('U_r2', 'resident_me')).state, 'pending');
  await handleWebhookEvents(t.deps, [{ type: 'postback', replyToken: 'rt1', source: { userId: 'U_r1' }, postback: { data: okData } }]);
  assert.equal((await t.call('U_r2', 'resident_me')).state, 'active');
  // 重複按：回覆已處理
  await handleWebhookEvents(t.deps, [{ type: 'postback', replyToken: 'rt2', source: { userId: 'U_r1' }, postback: { data: okData } }]);
  const last = t.line.sent.at(-1)!;
  assert.equal(last.api, 'reply');
  assert.match((last.messages[0] as any).text, /已處理/);
});

test('驗證碼錯 5 次鎖 30 分鐘', async () => {
  const t = await createDeps();
  const s = await seedSite(t);
  for (let i = 0; i < 4; i++) await assert.rejects(t.call('U_x', 'resident_bind', bindArgs(s, '2F', '000000')), { code: 'wrong_code' });
  await assert.rejects(t.call('U_x', 'resident_bind', bindArgs(s, '2F', '000000')), { code: 'locked' });
  // 鎖定中正確碼也不行
  await assert.rejects(t.call('U_x', 'resident_bind', bindArgs(s, '2F', s.unit['2F'].bind_code)), { code: 'locked' });
  t.clock.advance(30);
  const r = await t.call('U_x', 'resident_bind', bindArgs(s, '2F', s.unit['2F'].bind_code));
  assert.equal(r.status, 'pending');
});

test('遷出：綁定失效、驗證碼重發、舊住戶看到「請重新綁定」', async () => {
  const t = await createDeps();
  const s = await seedSite(t);
  await bindResident(t, s, 'U_r1', '1F');
  const oldCode = s.unit['1F'].bind_code;
  const res = await t.call('U_mgr', 'unit_move_out', { unit_id: s.unit['1F'].id });
  assert.equal(res.removed, 1);
  assert.notEqual(res.bind_code, oldCode);
  assert.equal((await t.call('U_r1', 'resident_me')).state, 'rebind');
  assert.equal(t.line.menus.get('U_r1'), null, '圖文選單解除');
  await assert.rejects(t.call('U_r1', 'parcel_my'), { code: 'not_bound' });
  await assert.rejects(t.call('U_r1', 'notice_list', { site_id: s.site.id }), { code: 'forbidden' });
  await assert.rejects(t.call('U_r1', 'resident_bind', bindArgs(s, '1F', oldCode)), { code: 'wrong_code' });
  // 新住戶用新碼可以綁
  assert.equal((await t.call('U_new', 'resident_bind', bindArgs(s, '1F', res.bind_code))).status, 'pending');
});

test('權限：住戶、保全不能看住戶名冊；別社區總幹事不能管', async () => {
  const t = await createDeps();
  const s = await seedSite(t);
  await bindResident(t, s, 'U_r1', '1F', '王小明');
  await assert.rejects(t.call('U_r1', 'unit_list', { site_id: s.site.id }), { code: 'forbidden' });
  await assert.rejects(t.call('U_guard', 'unit_list', { site_id: s.site.id }), { code: 'forbidden' });
  // 保全櫃台的戶號清單不含個資
  const opts = await t.call('U_guard', 'unit_options', { site_id: s.site.id });
  assert.deepEqual(Object.keys(opts[0]).sort(), ['building', 'id', 'unit_no']);
  const other = await t.call('U_admin', 'site_create', { name: '別的社區' });
  const { code } = await t.call('U_admin', 'staff_invite_create', { site_id: other.id, role: 'manager', display_name: '張總幹事' });
  await t.call('U_mgr2', 'staff_invite_accept', { code });
  await assert.rejects(t.call('U_mgr2', 'unit_list', { site_id: s.site.id }), { code: 'forbidden' });
  await assert.rejects(t.call('U_mgr2', 'unit_move_out', { unit_id: s.unit['1F'].id }), { code: 'forbidden' });
  // 委員看得到公告統計但不能看名冊
  const inv = await t.call('U_admin', 'staff_invite_create', { site_id: s.site.id, role: 'committee', display_name: '陳委員' });
  await t.call('U_cm', 'staff_invite_accept', { code: inv.code });
  await t.call('U_cm', 'notice_admin_list', { site_id: s.site.id });
  await assert.rejects(t.call('U_cm', 'unit_list', { site_id: s.site.id }), { code: 'forbidden' });
  // 邀請碼只能用一次
  await assert.rejects(t.call('U_other', 'staff_invite_accept', { code: inv.code }), { code: 'not_found' });
});

test('CSV 匯入：新增與更新、錯誤時不寫入', async () => {
  const t = await createDeps();
  const s = await seedSite(t);
  const r = await t.call('U_mgr', 'unit_import_csv', { site_id: s.site.id, csv: '棟別,樓層,戶號,坪數\nA,1,1F,40\nB,1,1F,20' });
  assert.deepEqual(r, { created: 1, updated: 1, errors: [] });
  const [u] = await t.sql.query(`select area_ping, bind_code from units where id = $1`, [s.unit['1F'].id]);
  assert.equal(Number(u.area_ping), 40);
  assert.equal(u.bind_code, s.unit['1F'].bind_code, '更新不改驗證碼');
  const bad = await t.call('U_mgr', 'unit_import_csv', { site_id: s.site.id, csv: '戶號,坪數\nC1,xx' });
  assert.equal(bad.created, 0);
  assert.equal(bad.errors.length, 1);
});

test('綁定通知單含社區代碼、驗證碼與 LIFF 連結', async () => {
  const t = await createDeps();
  const s = await seedSite(t);
  const sheet = await t.call('U_mgr', 'bind_sheet', { site_id: s.site.id });
  assert.equal(sheet.site_code, s.site.code);
  assert.equal(sheet.sheets.length, 3);
  assert.equal(sheet.sheets[0].bind_code, s.unit['1F'].bind_code);
  assert.match(sheet.sheets[0].url, /^https:\/\/liff\.line\.me\/resident\?page=bind&code=/);
});

test('同一個 LINE 帳號是保全也是住戶：選單以保全優先，身分資料不混', async () => {
  const t = await createDeps();
  const s = await seedSite(t);
  await bindResident(t, s, 'U_guard', '3F', '阿明');
  assert.equal(t.line.menus.get('U_guard'), 'rm-guard');
  const me = await t.call('U_guard', 'me');
  assert.ok(me.guard);
  assert.equal(me.memberships.length, 1);
  const r = await t.call('U_guard', 'resident_me');
  assert.equal(r.units.length, 1);
  assert.equal(r.units[0].unit_no, '3F');
});
