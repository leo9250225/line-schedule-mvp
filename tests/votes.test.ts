import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bindResident, createDeps, enableStage3, seedSite } from './helpers.ts';

async function setup() {
  const t = await createDeps();
  const s = await seedSite(t);
  await enableStage3(t, s.site.id);
  await t.call('U_mgr', 'unit_import_csv', { site_id: s.site.id, csv: '棟別,樓層,戶號,坪數\nA,1F,1F,40\nA,2F,2F,30\nA,3F,3F,30' });
  await bindResident(t, s, 'U_r1', '1F', '王小明');
  await bindResident(t, s, 'U_r1b', '1F', '王太太'); // 同戶第二人
  await bindResident(t, s, 'U_r2', '2F', '李大華');
  const inv = await t.call('U_admin', 'staff_invite_create', { site_id: s.site.id, role: 'committee', display_name: '陳委員' });
  await t.call('U_cm', 'staff_invite_accept', { code: inv.code });
  t.line.clear();
  return { t, s };
}

test('委員發起投票：每戶一票，同戶第一位投的算數、不能改票；截止後住戶才看得到結果；畫面註明意見調查', async () => {
  const { t, s } = await setup();
  const closes = new Date(t.clock.now().getTime() + 3 * 86_400_000).toISOString();
  const { id, pushed } = await t.call('U_cm', 'vote_create', { site_id: s.site.id, title: '中庭加裝遮雨棚', options: ['贊成', '反對'], closes_at: closes, notify: true });
  assert.equal(pushed, 1, '一次 multicast');
  assert.match((t.line.to('U_r2')[0].messages[0] as any).text, /意見調查[\s\S]*不代替區分所有權人會議決議/);
  await assert.rejects(t.call('U_r1', 'vote_create', { site_id: s.site.id, title: 'x', options: ['a', 'b'], closes_at: closes }), /權限/);

  await t.call('U_r1b', 'vote_cast', { vote_id: id, unit_id: s.unit['1F'].id, option_index: 1 });
  await assert.rejects(t.call('U_r1', 'vote_cast', { vote_id: id, unit_id: s.unit['1F'].id, option_index: 0 }), /本戶已由「王太太」投過票/);
  await assert.rejects(t.call('U_r1', 'vote_cast', { vote_id: id, unit_id: s.unit['2F'].id, option_index: 0 }), /權限/, '不能替別戶投');
  await t.call('U_r2', 'vote_cast', { vote_id: id, unit_id: s.unit['2F'].id, option_index: 0 });

  const r1 = await t.call('U_r1', 'vote_list', { site_id: s.site.id, unit_id: s.unit['1F'].id });
  assert.match(r1.disclaimer, /不代替區分所有權人會議決議/);
  assert.equal(r1.votes[0].mine.option_index, 1);
  assert.equal(r1.votes[0].mine.display_name, '王太太');
  assert.equal(r1.votes[0].results, undefined, '截止前住戶看不到結果');
  const staff = await t.call('U_cm', 'vote_list', { site_id: s.site.id });
  assert.deepEqual(staff.votes[0].results.map((r: any) => r.units), [1, 1]);
  assert.equal(staff.votes[0].voted_units, 2);
  assert.equal(staff.votes[0].total_units, 3);

  t.clock.advance(3 * 24 * 60 + 1);
  await assert.rejects(t.call('U_r1', 'vote_cast', { vote_id: id, unit_id: s.unit['1F'].id, option_index: 0 }), /已截止/);
  const after = await t.call('U_r2', 'vote_list', { site_id: s.site.id, unit_id: s.unit['2F'].id });
  assert.equal(after.votes[0].closed, true);
  assert.deepEqual(after.votes[0].results.map((r: any) => [r.label, r.units, r.pct]), [['贊成', 1, 50], ['反對', 1, 50]]);
});

test('依坪數計票；沒坪數的社區不能選；取消的投票住戶看不到', async () => {
  const { t, s } = await setup();
  const closes = new Date(t.clock.now().getTime() + 86_400_000).toISOString();
  const { id } = await t.call('U_mgr', 'vote_create', { site_id: s.site.id, title: '外牆拉皮', options: ['贊成', '反對', '沒意見'], weight_by: 'area', closes_at: closes });
  await t.call('U_r1', 'vote_cast', { vote_id: id, unit_id: s.unit['1F'].id, option_index: 0 }); // 40 坪
  await t.call('U_r2', 'vote_cast', { vote_id: id, unit_id: s.unit['2F'].id, option_index: 1 }); // 30 坪
  const v = (await t.call('U_cm', 'vote_list', { site_id: s.site.id })).votes[0];
  assert.deepEqual(v.results.map((r: any) => [r.area, r.pct]), [[40, 57.1], [30, 42.9], [0, 0]]);
  assert.equal(v.total_area, 100);
  assert.equal(t.line.sent.length, 0, '沒勾通知就不推播');

  await t.call('U_mgr', 'unit_import_csv', { site_id: s.site.id, csv: '棟別,樓層,戶號\nA,4F,4F' });
  await assert.rejects(t.call('U_cm', 'vote_create', { site_id: s.site.id, title: 'y', options: ['a', 'b'], weight_by: 'area', closes_at: closes }), /沒有坪數/);
  await assert.rejects(t.call('U_cm', 'vote_create', { site_id: s.site.id, title: 'y', options: ['a'], closes_at: closes }), /2～10/);

  const { id: id2 } = await t.call('U_cm', 'vote_create', { site_id: s.site.id, title: '寫錯了', options: ['a', 'b'], closes_at: closes });
  await t.call('U_cm', 'vote_cancel', { id: id2 });
  const mine = await t.call('U_r1', 'vote_list', { site_id: s.site.id, unit_id: s.unit['1F'].id });
  assert.deepEqual(mine.votes.map((x: any) => x.title), ['外牆拉皮']);

  await t.call('U_admin', 'site_update_modules', { site_id: s.site.id, modules: ['residents', 'notices', 'parcels', 'fees'] });
  await assert.rejects(t.call('U_r1', 'vote_list', { site_id: s.site.id }), (e: any) => e.status === 403);
});
