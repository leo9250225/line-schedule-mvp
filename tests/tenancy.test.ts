// 多客戶公司：資料不跨公司、兩層模組開關、員工編號公司內唯一、櫃台依當天班表
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bindResident, createDeps, seedCompany, seedSite } from './helpers.ts';

async function twoCompanies() {
  const t = await createDeps();
  const s = await seedSite(t, ['1F', '2F']); // 安心保全：U_admin、U_guard、U_mgr
  const otherCo = await seedCompany(t, '大樓物業', ['schedule', 'community']);
  await t.sql.query(`insert into guards (company_id, employee_no, name, role, line_user_id, bind_code) values ($1,'A001','乙主管','admin','U_admin2','000000')`, [otherCo]);
  const other = await t.call('U_admin2', 'site_create', { name: '乙社區' });
  return { t, s, otherCo, other };
}

test('公司主管只看得到、改得到自己公司的社區與保全', async () => {
  const { t, s, other } = await twoCompanies();
  const mine = await t.call('U_admin', 'site_list');
  assert.deepEqual(mine.map((x: any) => x.name), ['幸福社區']);
  assert.deepEqual((await t.call('U_admin2', 'site_list')).map((x: any) => x.name), ['乙社區']);
  assert.deepEqual((await t.call('U_admin2', 'guard_list')).map((g: any) => g.employee_no), ['A001']);
  // 跨公司：社區資料、模組、班表、邀請、派駐一律擋下
  await assert.rejects(t.call('U_admin2', 'unit_list', { site_id: s.site.id }), { code: 'forbidden' });
  await assert.rejects(t.call('U_admin2', 'parcel_counter_list', { site_id: s.site.id }), { code: 'forbidden' });
  await assert.rejects(t.call('U_admin2', 'site_update_modules', { site_id: s.site.id, modules: [] }), { code: 'forbidden' });
  await assert.rejects(t.call('U_admin2', 'shift_create', { site_id: s.site.id, starts_at: '2026-12-22T00:00:00Z', ends_at: '2026-12-22T08:00:00Z' }), { code: 'forbidden' });
  await assert.rejects(t.call('U_admin2', 'staff_invite_create', { site_id: s.site.id, role: 'manager', display_name: 'x' }), { code: 'forbidden' });
  const [g] = await t.sql.query(`select id from guards where line_user_id = 'U_guard'`);
  await assert.rejects(t.call('U_admin', 'guard_update', { id: g.id, site_id: other.id }), { code: 'forbidden' }, '不能把保全派到別家公司的社區');
  await assert.rejects(t.call('U_admin2', 'guard_update', { id: g.id, site_id: other.id }), { code: 'not_found' }, '不能改別家公司的保全');
  // 劃休也只看自己公司
  await t.call('U_guard', 'leave_request', { day: '2026-12-30' });
  assert.equal((await t.call('U_admin', 'leave_list')).length, 1);
  assert.equal((await t.call('U_admin2', 'leave_list')).length, 0);
  const [l] = await t.sql.query(`select id from leave_requests`);
  await assert.rejects(t.call('U_admin2', 'leave_decide', { id: l.id, approve: true }), { code: 'not_found' });
});

test('兩層模組開關：公司沒買社區管理 → 社區開了也 403；前端拿到的模組是交集', async () => {
  const { t, s } = await twoCompanies();
  await bindResident(t, s, 'U_r1', '1F', '王小明');
  await t.sql.query(`update companies set modules = '{schedule}' where id = $1`, [s.companyId]);
  const r = await t.call('U_guard', 'me');
  assert.deepEqual(r.sites[0].modules, ['schedule'], '社區開了 residents/notices/parcels，但公司沒買');
  await assert.rejects(t.call('U_guard', 'parcel_log', { site_id: s.site.id, unit_id: s.unit['1F'].id, kind: 'parcel' }), (e: any) => e.code === 'module_off' && e.status === 403);
  await assert.rejects(t.call('U_mgr', 'notice_create', { site_id: s.site.id, title: 'x', body: 'y' }), { code: 'module_off' });
  // 公司主管不能開沒買的模組
  await assert.rejects(t.call('U_admin', 'site_update_modules', { site_id: s.site.id, modules: ['schedule', 'parcels'] }), { code: 'module_off' });
  await t.call('U_admin', 'site_update_modules', { site_id: s.site.id, modules: ['schedule'] });
  // 只買社區管理：沒有排班與劃休
  await t.sql.query(`update companies set modules = '{community}' where id = $1`, [s.companyId]);
  await assert.rejects(t.call('U_guard', 'my_shifts'), { code: 'module_off' });
  await assert.rejects(t.call('U_guard', 'leave_request', { day: '2026-12-30' }), { code: 'module_off' });
  // 公司停用 → 全部關閉
  await t.sql.query(`update companies set modules = '{schedule,community}' where id = $1`, [s.companyId]);
  await t.call('U_admin', 'site_update_modules', { site_id: s.site.id, modules: ['residents', 'parcels'] });
  await t.call('U_guard', 'parcel_log', { site_id: s.site.id, unit_id: s.unit['1F'].id, kind: 'parcel' });
  await t.sql.query(`update companies set active = false where id = $1`, [s.companyId]);
  await assert.rejects(t.call('U_guard', 'parcel_log', { site_id: s.site.id, unit_id: s.unit['1F'].id, kind: 'parcel' }), { code: 'module_off' });
});

test('員工編號公司內唯一：兩家公司可以有同一個編號，從公司帳號的 LIFF 綁定就分得開', async () => {
  const { t, otherCo, s } = await twoCompanies();
  await t.sql.query(`insert into guards (company_id, employee_no, name, bind_code) values ($1,'G100','甲保全','111111'), ($2,'G100','乙保全','222222')`, [s.companyId, otherCo]);
  await assert.rejects(
    t.sql.query(`insert into guards (company_id, employee_no, name, bind_code) values ($1,'G100','重複','1')`, [s.companyId]), /guards_company_employee_no_key/);
  await assert.rejects(t.call('U_new', 'guard_bind', { employee_no: 'G100', bind_code: '222222' }), { code: 'ambiguous' });
  // 乙公司的員工帳號 LIFF
  await t.sql.query(
    `insert into line_channels (company_id, kind, login_channel_id, liff_id, secret_vault_id, token_vault_id, setup_status)
     values ($1,'company','200','liff-b',gen_random_uuid(),gen_random_uuid(),'live')`, [otherCo]);
  await t.call('U_new', 'guard_bind', { employee_no: 'G100', bind_code: '222222', entry_liff: 'liff-b' });
  const [g] = await t.sql.query(`select name from guards where line_user_id = 'U_new'`);
  assert.equal(g.name, '乙保全');
  assert.equal(t.verifiedWith.at(-1), '200', 'ID Token 用該帳號的 LINE Login channel 驗證');
  await assert.rejects(t.call('U_x', 'me', { entry_liff: 'liff-unknown' }), { code: 'unknown_liff' });
});

test('保全櫃台依當天班表顯示社區：今天有班的社區可以操作，明天的不行', async () => {
  const { t, s } = await twoCompanies();
  const b = await t.call('U_admin', 'site_create', { name: '第二社區' });
  await t.call('U_admin', 'site_update_modules', { site_id: b.id, modules: ['residents', 'parcels'] });
  await t.call('U_admin', 'unit_import_csv', { site_id: b.id, csv: '棟別,樓層,戶號,坪數\nB,1,1F,30' });
  const [unit] = await t.sql.query(`select id from units where site_id = $1`, [b.id]);
  const [g] = await t.sql.query(`select id from guards where line_user_id = 'U_guard'`);
  // 時鐘：台北 12/21 10:00。今天 18:00–翌日 02:00 在第二社區有班
  await t.call('U_admin', 'shift_create', { site_id: b.id, guard_id: g.id, starts_at: '2026-12-21T10:00:00Z', ends_at: '2026-12-21T18:00:00Z' });
  const me = await t.call('U_guard', 'me');
  assert.deepEqual(new Set(me.counter_site_ids), new Set([s.site.id, b.id]));
  await t.call('U_guard', 'parcel_log', { site_id: b.id, unit_id: unit.id, kind: 'parcel' });
  // 隔天沒班 → 不能再用第二社區的櫃台
  t.clock.set('2026-12-22T17:00:00Z'); // 台北 12/23 01:00
  await assert.rejects(t.call('U_guard', 'parcel_counter_list', { site_id: b.id }), { code: 'forbidden' });
  // 主要派駐社區照常
  await t.call('U_guard', 'parcel_counter_list', { site_id: s.site.id });
  // 別家公司的主管不能排我們的保全
  await assert.rejects(t.call('U_admin2', 'shift_create', { site_id: (await t.call('U_admin2', 'site_list'))[0].id, guard_id: g.id, starts_at: '2026-12-24T00:00:00Z', ends_at: '2026-12-24T08:00:00Z' }), { code: 'forbidden' });
});

test('系統商：建客戶公司、設模組、建主管帳號；一般人不能用', async () => {
  const t = await createDeps();
  await t.sql.query(`insert into platform_admins (line_user_id, name) values ('U_pf', '開通人員')`);
  const { id } = await t.call('U_pf', 'company_save', { name: '新客戶物業', kind: 'property', modules: ['community'] });
  const admin = await t.call('U_pf', 'company_admin_create', { company_id: id, employee_no: 'M01', name: '陳經理' });
  await t.call('U_boss', 'guard_bind', { employee_no: 'M01', bind_code: admin.bind_code });
  const me = await t.call('U_boss', 'me');
  assert.equal(me.guard.role, 'admin');
  assert.deepEqual(me.company.modules, ['community']);
  const site = await t.call('U_boss', 'site_create', { name: '新社區' });
  // 只買社區管理：排班模組開不了
  await assert.rejects(t.call('U_boss', 'site_update_modules', { site_id: site.id, modules: ['schedule'] }), { code: 'module_off' });
  const ov = await t.call('U_pf', 'platform_overview');
  assert.equal(ov[0].sites, 1);
  await assert.rejects(t.call('U_boss', 'company_save', { name: 'x', modules: ['schedule'] }), { code: 'forbidden' });
  await assert.rejects(t.call('U_boss', 'platform_overview'), { code: 'forbidden' });
});
