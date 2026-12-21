import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bindResident, createDeps, PNG, seedSite } from './helpers.ts';
import { runCommunityCron } from '../supabase/functions/_shared/community-cron.ts';

test('一般公告不推播；緊急公告推播一次（multicast）', async () => {
  const t = await createDeps();
  const s = await seedSite(t);
  await bindResident(t, s, 'U_r1', '1F');
  await bindResident(t, s, 'U_r2', '2F');
  t.line.clear();
  await t.call('U_mgr', 'notice_create', { site_id: s.site.id, title: '中秋烤肉', body: '歡迎參加', category: 'event' });
  assert.equal(t.line.sent.length, 0);
  const r = await t.call('U_mgr', 'notice_create', { site_id: s.site.id, title: '明天停水', body: '9:00-17:00', category: 'outage', images: [PNG] });
  assert.equal(r.pushed, true);
  assert.equal(t.line.sent.length, 1);
  assert.equal(t.line.sent[0].api, 'multicast');
  assert.deepEqual(t.line.sent[0].to.sort(), ['U_r1', 'U_r2']);
  // 修改不重推、cron 也不重推
  await t.call('U_mgr', 'notice_update', { id: r.id, title: '明天停水（改時間）' });
  await runCommunityCron(t.deps);
  assert.equal(t.line.sent.length, 1);
  const [log] = await t.sql.query(`select kind, api, recipients, cardinality(membership_ids) as ids from notification_log where kind = 'notice'`);
  assert.deepEqual(log, { kind: 'notice', api: 'multicast', recipients: 2, ids: 2 });
  assert.equal(t.storage.files.size, 1);
});

test('1,200 位住戶的緊急公告：3 批 multicast（500/500/200）', async () => {
  const t = await createDeps();
  const s = await seedSite(t);
  await t.sql.query(`
    with m as (
      insert into memberships (line_user_id, site_id, role, display_name, status)
      select 'U_bulk' || g, $1, 'resident', '住戶' || g, 'active' from generate_series(1, 1200) g returning id
    )
    insert into unit_residents (unit_id, membership_id, relation, status) select $2, id, 'family', 'active' from m`, [s.site.id, s.unit['1F'].id]);
  t.line.clear();
  await t.call('U_mgr', 'notice_create', { site_id: s.site.id, title: '火警演習', body: '…', category: 'urgent' });
  assert.deepEqual(t.line.sent.map((x) => [x.api, x.to.length]), [['multicast', 500], ['multicast', 500], ['multicast', 200]]);
  const [{ n }] = await t.sql.query(`select sum(recipients)::int as n from notification_log where kind = 'notice'`);
  assert.equal(n, 1200);
});

test('預約發布的緊急公告：時間到由 cron 推播；下架時間到自動隱藏', async () => {
  const t = await createDeps();
  const s = await seedSite(t);
  await bindResident(t, s, 'U_r1', '1F');
  t.line.clear();
  const pub = new Date(t.clock.t.getTime() + 60 * 60_000).toISOString();
  const exp = new Date(t.clock.t.getTime() + 3 * 60 * 60_000).toISOString();
  const r = await t.call('U_mgr', 'notice_create', { site_id: s.site.id, title: '電梯保養', body: '…', category: 'outage', publish_at: pub, expire_at: exp });
  assert.equal(r.pushed, false);
  assert.equal((await t.call('U_r1', 'notice_list', { site_id: s.site.id })).length, 0, '未到發布時間看不到');
  await assert.rejects(t.call('U_r1', 'notice_get', { id: r.id }), { code: 'not_found' });
  t.clock.advance(61);
  await runCommunityCron(t.deps);
  assert.equal(t.line.to('U_r1').length, 1);
  assert.equal((await t.call('U_r1', 'notice_list', { site_id: s.site.id })).length, 1);
  t.clock.advance(120);
  assert.equal((await t.call('U_r1', 'notice_list', { site_id: s.site.id })).length, 0, '下架後隱藏');
  // 後台仍看得到
  assert.equal((await t.call('U_mgr', 'notice_admin_list', { site_id: s.site.id })).length, 1);
});

test('已讀統計：以戶計算，同戶兩人只算一戶', async () => {
  const t = await createDeps();
  const s = await seedSite(t);
  await bindResident(t, s, 'U_r1', '1F');
  await bindResident(t, s, 'U_r1b', '1F');
  await bindResident(t, s, 'U_r2', '2F');
  const { id } = await t.call('U_mgr', 'notice_create', { site_id: s.site.id, title: '公告', body: '內容', category: 'general', pinned: true });
  let list = await t.call('U_r1', 'notice_list', { site_id: s.site.id });
  assert.equal(list[0].read, false);
  const d = await t.call('U_r1', 'notice_get', { id });
  assert.equal(d.title, '公告');
  await t.call('U_r1b', 'notice_get', { id });
  list = await t.call('U_r1', 'notice_list', { site_id: s.site.id });
  assert.equal(list[0].read, true);
  const [row] = await t.call('U_mgr', 'notice_admin_list', { site_id: s.site.id });
  assert.equal(row.read_units, 1);
  assert.equal(row.total_units, 3);
});

test('公告權限與檢查：附圖最多 4 張、住戶不能發公告、模組關閉時擋下', async () => {
  const t = await createDeps();
  const s = await seedSite(t);
  await bindResident(t, s, 'U_r1', '1F');
  await assert.rejects(t.call('U_mgr', 'notice_create', { site_id: s.site.id, title: 'x', body: 'y', images: [PNG, PNG, PNG, PNG, PNG] }), /最多 4 張/);
  await assert.rejects(t.call('U_r1', 'notice_create', { site_id: s.site.id, title: 'x', body: 'y' }), { code: 'forbidden' });
  await t.call('U_admin', 'site_update_modules', { site_id: s.site.id, modules: ['schedule', 'residents'] });
  await assert.rejects(t.call('U_mgr', 'notice_create', { site_id: s.site.id, title: 'x', body: 'y' }), { code: 'module_off' });
});
