import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bindResident, createDeps, PNG, seedSite } from './helpers.ts';
import { runCommunityCron } from '../supabase/functions/_shared/community-cron.ts';

async function setup() {
  const t = await createDeps();
  const s = await seedSite(t);
  await bindResident(t, s, 'U_r1', '1F', '王小明');
  await bindResident(t, s, 'U_r1b', '1F', '王太太');
  await bindResident(t, s, 'U_r2', '2F', '李大華');
  t.line.clear();
  const log = (unitNo: string, extra: Record<string, unknown> = {}) =>
    t.call('U_guard', 'parcel_log', { site_id: s.site.id, unit_id: s.unit[unitNo].id, kind: 'parcel', recipient_name: '王小明', carrier: '黑貓', location: 'A 櫃', ...extra });
  return { t, s, log };
}

test('5 分鐘內同一戶多件合併成一則推播；不同戶分開', async () => {
  const { t, log } = await setup();
  await log('1F', { photo: PNG });
  t.clock.advance(2);
  await log('1F');
  await log('2F', { recipient_name: '李大華' });
  await runCommunityCron(t.deps); // 第一件才 2 分鐘，先不推
  assert.equal(t.line.sent.length, 0);
  t.clock.advance(3);
  await runCommunityCron(t.deps);
  const to1 = t.line.to('U_r1');
  assert.equal(to1.length, 1, '1F 合併成一則');
  assert.equal(to1[0].api, 'multicast', '同戶兩人用一次 multicast');
  assert.deepEqual(to1[0].to.sort(), ['U_r1', 'U_r1b']);
  const flex = to1[0].messages[0] as any;
  assert.match(flex.altText, /待領 2 件/);
  assert.ok(flex.contents.hero.url.includes('/parcels/'), '附照片縮圖');
  assert.equal(t.line.to('U_r2').length, 0, '2F 還沒滿 5 分鐘');
  t.clock.advance(5);
  await runCommunityCron(t.deps);
  assert.equal(t.line.to('U_r2').length, 1);
  await runCommunityCron(t.deps);
  assert.equal(t.line.sent.length, 2, '不重複推播');
});

test('冷藏件立即推播不合併', async () => {
  const { t, log } = await setup();
  await log('1F', { kind: 'cold' });
  assert.equal(t.line.to('U_r1').length, 1);
  assert.match((t.line.to('U_r1')[0].messages[0] as any).altText, /待領 1 件/);
  await runCommunityCron(t.deps);
  t.clock.advance(10);
  await runCommunityCron(t.deps);
  assert.equal(t.line.sent.length, 1);
});

test('保全頁只顯示戶號與收件人姓氏', async () => {
  const { t, s, log } = await setup();
  await log('1F');
  const list = await t.call('U_guard', 'parcel_counter_list', { site_id: s.site.id });
  assert.equal(list[0].recipient, '王○○');
  assert.equal(list[0].unit_text, 'A 1F');
  assert.ok(!JSON.stringify(list).includes('王小明'));
  // 別社區的保全不能用
  const other = await t.call('U_admin', 'site_create', { name: '別社區' });
  await t.sql.query(`insert into guards (company_id, employee_no, name, site_id, line_user_id, bind_code) values ($2,'G9','乙',$1,'U_guard2','1')`, [other.id, s.companyId]);
  await assert.rejects(t.call('U_guard2', 'parcel_counter_list', { site_id: s.site.id }), { code: 'forbidden' });
  await assert.rejects(t.call('U_guard2', 'parcel_log', { site_id: other.id, unit_id: s.unit['1F'].id, kind: 'parcel' }), /不屬於/);
  // 住戶不能登記
  await assert.rejects(t.call('U_r1', 'parcel_log', { site_id: s.site.id, unit_id: s.unit['1F'].id }), { code: 'forbidden' });
});

test('領件：住戶 QR → 保全掃描 → 簽名；紀錄完整且不能重複領取', async () => {
  const { t, s, log } = await setup();
  const a = await log('1F');
  const b = await log('1F', { kind: 'registered' });
  await log('2F');
  // 住戶只能拿自己戶的 QR
  await assert.rejects(t.call('U_r1', 'parcel_pickup_qr', { unit_id: s.unit['2F'].id }), { code: 'forbidden' });
  const { token } = await t.call('U_r1', 'parcel_pickup_qr', { unit_id: s.unit['1F'].id });
  const found = await t.call('U_guard', 'parcel_lookup_qr', { site_id: s.site.id, token });
  assert.equal(found.unit_text, 'A 1F');
  assert.deepEqual(found.parcels.map((p: any) => p.id).sort(), [a.id, b.id].sort());
  t.clock.advance(1);
  const r = await t.call('U_guard', 'parcel_pickup', { site_id: s.site.id, parcel_ids: [a.id, b.id], picked_by_name: '王太太', signature: PNG });
  assert.equal(r.picked, 2);
  const rows = await t.sql.query(`select * from parcels where id = any($1::uuid[])`, [[a.id, b.id]]);
  for (const p of rows) {
    assert.equal(p.status, 'picked');
    assert.ok(p.logged_by && p.logged_at && p.picked_at && p.picked_signature_path && p.picked_handled_by);
    assert.equal(p.picked_by_name, '王太太');
  }
  await assert.rejects(
    t.call('U_guard', 'parcel_pickup', { site_id: s.site.id, parcel_ids: [a.id], picked_by_name: '別人', signature: PNG }),
    { code: 'already_picked' },
  );
  // QR 10 分鐘後失效
  t.clock.advance(11);
  await assert.rejects(t.call('U_guard', 'parcel_lookup_qr', { site_id: s.site.id, token }), { code: 'bad_qr' });
  // 後台看得到簽名
  const adm = await t.call('U_mgr', 'parcel_admin_list', { site_id: s.site.id, status: 'picked' });
  assert.equal(adm.length, 2);
  assert.ok(adm[0].signature.includes('/signatures/'));
  // 住戶看得到自己戶的
  const mine = await t.call('U_r1b', 'parcel_my', { site_id: s.site.id });
  assert.equal(mine.length, 2);
  assert.ok(mine.every((p: any) => p.unit_no === '1F'));
});

test('兩位保全同時領同一件：只成功一次', async () => {
  const { t, s, log } = await setup();
  await t.sql.query(`insert into guards (company_id, employee_no, name, site_id, line_user_id, bind_code) values ($2,'G2','阿華',$1,'U_guard_b','1')`, [s.site.id, s.companyId]);
  const a = await log('1F');
  const args = { site_id: s.site.id, parcel_ids: [a.id], picked_by_name: '王', signature: PNG };
  const results = await Promise.allSettled([t.call('U_guard', 'parcel_pickup', args), t.call('U_guard_b', 'parcel_pickup', args)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
});

test('3 天未領早上 9 點提醒一次；7 天列入逾期清單', async () => {
  const { t, s, log } = await setup();
  await log('1F');
  t.clock.advance(5);
  await runCommunityCron(t.deps);
  t.line.clear();
  t.clock.set('2026-12-24T03:00:00Z'); // 台北 11:00，滿 3 天但不是 9 點
  await runCommunityCron(t.deps);
  assert.equal(t.line.sent.length, 0);
  t.clock.set('2026-12-25T01:00:00Z'); // 台北 9:00
  await runCommunityCron(t.deps);
  assert.equal(t.line.to('U_r1').length, 1);
  assert.match((t.line.to('U_r1')[0].messages[0] as any).altText, /尚未領取/);
  t.clock.set('2026-12-26T01:00:00Z');
  await runCommunityCron(t.deps);
  assert.equal(t.line.to('U_r1').length, 1, '只提醒一次');
  assert.equal((await t.call('U_mgr', 'parcel_admin_list', { site_id: s.site.id, overdue: true })).length, 0);
  t.clock.set('2026-12-28T03:00:00Z');
  assert.equal((await t.call('U_mgr', 'parcel_admin_list', { site_id: s.site.id, overdue: true })).length, 1);
});

test('寄放：不推「新包裹」，被領走時通知寄放戶', async () => {
  const { t, s, log } = await setup();
  const d = await log('2F', { direction: 'deposit', recipient_name: '陳先生' });
  t.clock.advance(10);
  await runCommunityCron(t.deps);
  assert.equal(t.line.sent.length, 0);
  await t.call('U_guard', 'parcel_pickup', { site_id: s.site.id, parcel_ids: [d.id], picked_by_name: '陳先生', signature: PNG });
  assert.equal(t.line.to('U_r2').length, 1);
  assert.match((t.line.to('U_r2')[0].messages[0] as any).text, /陳○○/);
});

test('推播紀錄帶收件身分（membership_id），不會推給同帳號的其他身分', async () => {
  const { t, s, log } = await setup();
  // 保全本人也住 3F
  await bindResident(t, s, 'U_guard', '3F', '阿明');
  t.line.clear();
  await log('1F', { kind: 'cold' });
  assert.equal(t.line.to('U_guard').length, 0);
  const [row] = await t.sql.query(`select membership_ids from notification_log where kind = 'parcel' order by id desc limit 1`);
  const ms = await t.sql.query(`select id from memberships where line_user_id = any($1::text[]) and role = 'resident'`, [['U_r1', 'U_r1b']]);
  assert.deepEqual([...row.membership_ids].sort(), ms.map((m: any) => m.id).sort());
});
