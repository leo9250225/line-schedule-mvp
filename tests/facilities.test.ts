import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bindResident, createDeps, enableStage2, seedSite } from './helpers.ts';
import { runCommunityCron } from '../supabase/functions/_shared/community-cron.ts';
import { weightedDraw } from '../supabase/functions/_shared/logic.ts';

// 時鐘起點：2026-12-21（週一）台北 10:00
const everyDay = (start = '08:00', end = '22:00') => [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, start, end }));
const slot = (date: string, hhmm: string) => new Date(`${date}T${hhmm}:00+08:00`).toISOString();

async function setup(fac: Record<string, unknown> = {}) {
  const t = await createDeps();
  const s = await seedSite(t);
  await enableStage2(t, s.site.id);
  await bindResident(t, s, 'U_r1', '1F', '王小明');
  await bindResident(t, s, 'U_r2', '2F', '李大華');
  await bindResident(t, s, 'U_r3', '3F', '陳美玲');
  const f = await t.call('U_mgr', 'facility_save', { site_id: s.site.id, name: 'KTV 室', open_rules: everyDay(), slot_minutes: 60, capacity: 1, cost_points: 3, ...fac });
  t.line.clear();
  const book = (user: string, unitNo: string, start: string) => t.call(user, 'facility_book', { facility_id: f.id, unit_id: s.unit[unitNo].id, slot_start: start });
  const points = async (user: string, unitNo: string) => (await t.call(user, 'facility_list', { site_id: s.site.id, unit_id: s.unit[unitNo].id })).points;
  return { t, s, f, book, points };
}

test('預約扣點、取消退點；開始前 2 小時內不能取消', async () => {
  const { t, book, points } = await setup();
  assert.equal(await points('U_r1', '1F'), 10, '每月 10 點');
  const b = await book('U_r1', '1F', slot('2026-12-22', '19:00'));
  assert.equal(b.status, 'booked');
  assert.equal(await points('U_r1', '1F'), 7);
  await t.call('U_r1', 'facility_cancel', { id: b.id });
  assert.equal(await points('U_r1', '1F'), 10);
  const b2 = await book('U_r1', '1F', slot('2026-12-21', '12:00'));
  t.clock.set('2026-12-21T02:30:00Z'); // 台北 10:30，離 12:00 剩 1.5 小時
  await assert.rejects(t.call('U_r1', 'facility_cancel', { id: b2.id }), { code: 'too_late' });
  // 別戶不能取消
  await assert.rejects(t.call('U_r2', 'facility_cancel', { id: b2.id }), { code: 'forbidden' });
});

test('時段檢查：非開放時段、已過時段、超過可預約天數', async () => {
  const { book } = await setup();
  await assert.rejects(book('U_r1', '1F', slot('2026-12-22', '19:30')), /不是開放時段/);
  await assert.rejects(book('U_r1', '1F', slot('2026-12-22', '23:00')), /不是開放時段/);
  await assert.rejects(book('U_r1', '1F', slot('2026-12-21', '09:00')), /已開始/);
  await assert.rejects(book('U_r1', '1F', slot('2027-01-10', '10:00')), /14 天內/);
});

test('兩人同時搶最後一格只能成功一個', async () => {
  const { book, t, f } = await setup({ capacity: 2 });
  const at = slot('2026-12-23', '20:00');
  await book('U_r1', '1F', at);
  const r = await Promise.allSettled([book('U_r2', '2F', at), book('U_r3', '3F', at)]);
  assert.equal(r.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal((r.find((x) => x.status === 'rejected') as any).reason.code, 'full');
  const [{ n }] = await t.sql.query(`select count(*)::int as n from facility_bookings where facility_id = $1 and status = 'booked'`, [f.id]);
  assert.equal(n, 2);
});

test('同一格不能重複訂；每戶每週上限；點數不足', async () => {
  const { book } = await setup({ capacity: 5, weekly_limit_per_unit: 2, cost_points: 4 });
  await book('U_r1', '1F', slot('2026-12-22', '10:00'));
  await assert.rejects(book('U_r1', '1F', slot('2026-12-22', '10:00')), { code: 'conflict' });
  await book('U_r1', '1F', slot('2026-12-23', '10:00'));
  await assert.rejects(book('U_r1', '1F', slot('2026-12-24', '10:00')), { code: 'limit' });
  // 下週不受本週限制，但點數只剩 2
  await assert.rejects(book('U_r1', '1F', slot('2026-12-29', '10:00')), { code: 'no_points' });
});

test('需審核：送出佔名額、核准後成立；拒絕退點並通知', async () => {
  const { t, book, points } = await setup({ needs_approval: true });
  const at = slot('2026-12-22', '15:00');
  const b = await book('U_r1', '1F', at);
  assert.equal(b.status, 'requested');
  await assert.rejects(book('U_r2', '2F', at), { code: 'full' });
  assert.equal(await points('U_r1', '1F'), 7);
  await t.call('U_mgr', 'facility_decide', { id: b.id, approve: false });
  assert.equal(await points('U_r1', '1F'), 10);
  assert.match((t.line.to('U_r1').at(-1)!.messages[0] as any).text, /未核准/);
  const b2 = await book('U_r2', '2F', at);
  await t.call('U_mgr', 'facility_decide', { id: b2.id, approve: true });
  const mine = await t.call('U_r2', 'facility_my');
  assert.equal(mine[0].status, 'booked');
});

test('抽籤：截止前只登記不扣點，開獎後中籤扣點、未中通知；可重算驗證', async () => {
  const { t, f, book, points } = await setup({ lottery: true, lottery_draw_hours: 48, capacity: 1 });
  const at = slot('2026-12-26', '19:00');
  const entries = [await book('U_r1', '1F', at), await book('U_r2', '2F', at), await book('U_r3', '3F', at)];
  assert.ok(entries.every((e) => e.status === 'requested' && e.lottery));
  assert.equal(await points('U_r1', '1F'), 10, '報名不扣點');
  await runCommunityCron(t.deps);
  assert.equal(t.line.sent.length, 0, '還沒開獎');
  t.clock.set('2026-12-24T11:00:00Z'); // 開始前 48 小時
  await runCommunityCron(t.deps);
  const rows = await t.sql.query(`select id, unit_id, status, points from facility_bookings where facility_id = $1 order by id`, [f.id]);
  const winners = rows.filter((r: any) => r.status === 'booked');
  assert.equal(winners.length, 1);
  assert.equal(rows.filter((r: any) => r.status === 'lost').length, 2);
  assert.equal(winners[0].points, 3);
  // 任何人都能用同樣的種子重算出同一位中籤
  const seed = `${f.id}|${new Date(at).toISOString()}|${rows.map((r: any) => r.id).join(',')}`;
  const [first] = await weightedDraw(seed, rows.map((r: any) => ({ id: r.id, weight: 1 })), 1);
  assert.equal(first, winners[0].id);
  assert.equal(t.line.sent.length, 3, '每位報名者都收到結果');
  assert.equal(t.line.sent.filter((x) => /恭喜中籤/.test((x.messages[0] as any).text)).length, 1);
  // 開獎後剩下的名額先搶先贏（此格已滿）
  await assert.rejects(book('U_r1', '1F', at), /已額滿|已經預約過/);
});

test('每月 1 日發點，重跑不重複，月底不累積', async () => {
  const { t, s, points } = await setup();
  await t.call('U_mgr', 'site_facility_settings', { site_id: s.site.id, facility_monthly_points: 6, repair_committee_threshold: 10000 });
  t.clock.set('2027-01-01T01:00:00Z');
  await runCommunityCron(t.deps);
  await runCommunityCron(t.deps);
  const [{ n }] = await t.sql.query(`select count(*)::int as n from point_ledger where month = '2027-01-01' and reason = 'monthly_grant'`);
  assert.equal(n, 3, '3 戶（1F、2F、3F）各發一次');
  assert.equal(await points('U_r1', '1F'), 6, '新月份從頭算，不累積上月剩餘');
});
