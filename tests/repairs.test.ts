import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bindResident, createDeps, enableStage2, PNG, seedSite } from './helpers.ts';
import { runCommunityCron } from '../supabase/functions/_shared/community-cron.ts';

async function setup() {
  const t = await createDeps();
  const s = await seedSite(t);
  await enableStage2(t, s.site.id);
  await bindResident(t, s, 'U_r1', '1F', '王小明');
  const inv = await t.call('U_admin', 'staff_invite_create', { site_id: s.site.id, role: 'committee', display_name: '陳委員' });
  await t.call('U_cm', 'staff_invite_accept', { code: inv.code });
  const v = await t.call('U_mgr', 'vendor_save', { site_id: s.site.id, name: '大明水電', category: '水電', phone: '0912' });
  t.line.clear();
  return { t, s, vendor: v.id };
}

test('完整流程：報修 → 派工 → 處理中 → 待確認 → 住戶確認結案並評分；每步推播報修人', async () => {
  const { t, s, vendor } = await setup();
  const { id } = await t.call('U_r1', 'repair_create', {
    site_id: s.site.id, unit_id: s.unit['1F'].id, location: '1F 浴室', category: 'plumbing_electric', description: '水龍頭漏水', photos: [PNG],
  });
  assert.equal(t.line.to('U_mgr').length, 1, '推播總幹事');
  await t.call('U_mgr', 'repair_assign', { id, vendor_id: vendor, estimated_cost: 1500 });
  await t.call('U_mgr', 'repair_move', { id, to: 'in_progress' });
  await t.call('U_mgr', 'repair_move', { id, to: 'await_confirm', message: '已更換墊片' });
  const msgs = t.line.to('U_r1').map((m) => (m.messages[0] as any).text);
  assert.equal(msgs.length, 3);
  assert.match(msgs[0], /已派工/);
  assert.match(msgs[2], /待住戶確認[\s\S]*已更換墊片/);
  const d = await t.call('U_r1', 'repair_get', { id });
  assert.equal(d.can_confirm, true);
  assert.equal(d.photos.length, 1);
  assert.equal(d.vendor.name, '大明水電');
  await t.call('U_r1', 'repair_confirm', { id, fixed: true, rating: 5 });
  const done = await t.call('U_mgr', 'repair_get', { id });
  assert.equal(done.status, 'closed');
  assert.equal(done.rating, 5);
  assert.deepEqual(done.events.map((e: any) => e.status), ['received', 'assigned', 'in_progress', 'await_confirm', 'closed']);
});

test('住戶回報沒修好：回到處理中並通知總幹事', async () => {
  const { t, s, vendor } = await setup();
  const { id } = await t.call('U_r1', 'repair_create', { site_id: s.site.id, unit_id: s.unit['1F'].id, location: '1F', category: 'other', description: '門卡不靈' });
  await t.call('U_mgr', 'repair_assign', { id, vendor_id: vendor });
  await t.call('U_mgr', 'repair_move', { id, to: 'in_progress' });
  await t.call('U_mgr', 'repair_move', { id, to: 'await_confirm' });
  t.line.clear();
  await t.call('U_r1', 'repair_confirm', { id, fixed: false, message: '還是打不開' });
  assert.equal((await t.call('U_mgr', 'repair_get', { id })).status, 'in_progress');
  assert.match((t.line.to('U_mgr')[0].messages[0] as any).text, /還是打不開/);
});

test('預估費用超過門檻：要委員核准才能派工', async () => {
  const { t, s, vendor } = await setup();
  const { id } = await t.call('U_r1', 'repair_create', { site_id: s.site.id, location: '電梯', category: 'elevator', description: '異音' });
  const r = await t.call('U_mgr', 'repair_assign', { id, vendor_id: vendor, estimated_cost: 35000 });
  assert.equal(r.waiting_committee, true);
  assert.match((t.line.to('U_cm')[0].messages[0] as any).text, /待核准[\s\S]*35000/);
  await assert.rejects(t.call('U_mgr', 'repair_move', { id, to: 'in_progress' }), { code: 'conflict' });
  // 總幹事、住戶不能代替委員核准
  await assert.rejects(t.call('U_mgr', 'repair_committee_decide', { id, approve: true }), { code: 'forbidden' });
  const list = await t.call('U_cm', 'repair_list', { site_id: s.site.id });
  assert.equal(list[0].waiting_committee, true);
  await t.call('U_cm', 'repair_committee_decide', { id, approve: true });
  const d = await t.call('U_mgr', 'repair_get', { id });
  assert.equal(d.status, 'assigned');
  assert.ok(d.committee_approved_by);
  // 門檻以下直接派工
  const r2 = await t.call('U_mgr', 'repair_assign', {
    id: (await t.call('U_r1', 'repair_create', { site_id: s.site.id, location: 'B1', category: 'cleaning', description: '積水' })).id, vendor_id: vendor, estimated_cost: 10000,
  });
  assert.equal(r2.status, 'assigned');
});

test('待住戶確認 7 天沒回應自動結案', async () => {
  const { t, s, vendor } = await setup();
  const { id } = await t.call('U_r1', 'repair_create', { site_id: s.site.id, unit_id: s.unit['1F'].id, location: '1F', category: 'other', description: 'x' });
  await t.call('U_mgr', 'repair_assign', { id, vendor_id: vendor });
  await t.call('U_mgr', 'repair_move', { id, to: 'in_progress' });
  await t.call('U_mgr', 'repair_move', { id, to: 'await_confirm' });
  t.clock.set('2026-12-27T01:00:00Z'); // 6 天，台北 9:00
  await runCommunityCron(t.deps);
  assert.equal((await t.call('U_mgr', 'repair_get', { id })).status, 'await_confirm');
  t.clock.set('2026-12-29T01:00:00Z');
  await runCommunityCron(t.deps);
  const d = await t.call('U_mgr', 'repair_get', { id });
  assert.equal(d.status, 'closed');
  assert.match(d.events.at(-1).message, /自動結案/);
});

test('保全巡邏開公共區域報修；進度推播給該保全', async () => {
  const { t, s, vendor } = await setup();
  const { id } = await t.call('U_guard', 'repair_create', { site_id: s.site.id, location: '地下室 B2', category: 'plumbing_electric', description: '燈管閃爍', as_guard: true });
  await t.call('U_mgr', 'repair_assign', { id, vendor_id: vendor });
  assert.equal(t.line.to('U_guard').length, 1);
  // 一般住戶看不到別人開的公共區域單
  await assert.rejects(t.call('U_r1', 'repair_get', { id }), { code: 'forbidden' });
});

test('後台篩選：狀態、類別、天數；超過 7 天未結案標紅；不合法狀態變更', async () => {
  const { t, s } = await setup();
  const a = await t.call('U_r1', 'repair_create', { site_id: s.site.id, location: 'a', category: 'elevator', description: 'x' });
  t.clock.advance(8 * 24 * 60);
  await t.call('U_r1', 'repair_create', { site_id: s.site.id, location: 'b', category: 'cleaning', description: 'y' });
  const all = await t.call('U_mgr', 'repair_list', { site_id: s.site.id, status: 'open' });
  assert.equal(all.length, 2);
  assert.deepEqual(all.map((r: any) => r.overdue), [false, true]);
  assert.equal((await t.call('U_mgr', 'repair_list', { site_id: s.site.id, category: 'elevator' })).length, 1);
  assert.equal((await t.call('U_mgr', 'repair_list', { site_id: s.site.id, min_days: 7 }))[0].id, a.id);
  await assert.rejects(t.call('U_mgr', 'repair_move', { id: a.id, to: 'closed' }), { code: 'conflict' });
  await assert.rejects(t.call('U_r1', 'repair_list', { site_id: s.site.id }), { code: 'forbidden' });
  await t.call('U_mgr', 'repair_move', { id: a.id, to: 'rejected', message: '非公設範圍' });
  assert.equal((await t.call('U_mgr', 'repair_list', { site_id: s.site.id, status: 'open' })).length, 1);
});
