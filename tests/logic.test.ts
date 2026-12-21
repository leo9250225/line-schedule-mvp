import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chunk, decodeDataUrl, groupParcelsForNotify, isNoticeVisible, makePickupToken, maskName, parseUnitsCsv, shouldPushNotice, verifyPickupToken,
} from '../supabase/functions/_shared/community-logic.ts';
import { evaluateBindAttempt, localParts, weightedDraw } from '../supabase/functions/_shared/logic.ts';
import { PNG } from './helpers.ts';

test('CSV：中英文欄位、坪數檢查、重複戶號', () => {
  const ok = parseUnitsCsv('\uFEFF棟別,樓層,戶號,坪數\nA,12,12F-3,35.5\nB,1,"1F-1",\n');
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.rows, [
    { building: 'A', floor: '12', unit_no: '12F-3', area_ping: 35.5 },
    { building: 'B', floor: '1', unit_no: '1F-1', area_ping: null },
  ]);
  const bad = parseUnitsCsv('unit_no,area_ping\n1F,abc\n2F,10\n2F,10\n,3');
  assert.equal(bad.errors.length, 3);
  assert.match(bad.errors[0], /第 2 列/);
  assert.deepEqual(parseUnitsCsv('棟別,坪數\nA,1').errors, ['找不到「戶號」欄位（unit_no）']);
});

test('個資遮蔽只留姓氏', () => {
  assert.equal(maskName('王小明'), '王○○');
  assert.equal(maskName('歐陽'), '歐○');
  assert.equal(maskName('john smith'), 'J.');
  assert.equal(maskName(null), '');
});

test('綁定碼錯 5 次鎖 30 分鐘', () => {
  const now = new Date('2026-01-01T00:00:00Z');
  let s = { fail_count: 0, locked_until: null as Date | null };
  for (let i = 1; i <= 4; i++) {
    const r = evaluateBindAttempt(s, false, now);
    assert.equal(r.result, 'wrong');
    assert.equal(r.remaining, 5 - i);
    s = { fail_count: r.fail_count, locked_until: r.locked_until };
  }
  const r5 = evaluateBindAttempt(s, false, now);
  assert.equal(r5.result, 'locked');
  assert.equal(r5.locked_until!.getTime() - now.getTime(), 30 * 60_000);
  // 鎖定中輸入正確也不行
  assert.equal(evaluateBindAttempt({ fail_count: 0, locked_until: r5.locked_until }, true, new Date(now.getTime() + 29 * 60_000)).result, 'locked');
  assert.equal(evaluateBindAttempt({ fail_count: 0, locked_until: r5.locked_until }, true, new Date(now.getTime() + 30 * 60_000)).result, 'ok');
});

test('公告：只有緊急與停水停電推播；下架時間到自動隱藏', () => {
  assert.equal(shouldPushNotice('urgent'), true);
  assert.equal(shouldPushNotice('outage'), true);
  assert.equal(shouldPushNotice('general'), false);
  assert.equal(shouldPushNotice('event'), false);
  const now = new Date('2026-01-02T00:00:00Z');
  assert.equal(isNoticeVisible({ publish_at: '2026-01-01T00:00:00Z', expire_at: null }, now), true);
  assert.equal(isNoticeVisible({ publish_at: '2026-01-03T00:00:00Z', expire_at: null }, now), false);
  assert.equal(isNoticeVisible({ publish_at: '2026-01-01T00:00:00Z', expire_at: '2026-01-02T00:00:00Z' }, now), false);
});

test('multicast 每 500 人一批', () => {
  const a = Array.from({ length: 1201 }, (_, i) => i);
  assert.deepEqual(chunk(a).map((c) => c.length), [500, 500, 201]);
});

test('包裹合併：最早一件滿 5 分鐘才整戶推', () => {
  const now = new Date('2026-01-01T00:10:00Z');
  const due = groupParcelsForNotify([
    { id: 'a1', unit_id: 'A', kind: 'parcel', logged_at: '2026-01-01T00:04:00Z' },
    { id: 'a2', unit_id: 'A', kind: 'parcel', logged_at: '2026-01-01T00:08:00Z' },
    { id: 'b1', unit_id: 'B', kind: 'parcel', logged_at: '2026-01-01T00:07:00Z' },
  ], now);
  assert.deepEqual([...due.entries()], [['A', ['a1', 'a2']]]);
});

test('領件 QR：簽章、竄改、過期', async () => {
  const now = new Date('2026-01-01T00:00:00Z');
  const unit = '11111111-2222-3333-4444-555555555555';
  const { token } = await makePickupToken('s', unit, now);
  assert.equal(await verifyPickupToken('s', token, now), unit);
  assert.equal(await verifyPickupToken('other', token, now), null);
  assert.equal(await verifyPickupToken('s', token.replace('11111111', '99999999'), now), null);
  assert.equal(await verifyPickupToken('s', token, new Date(now.getTime() + 11 * 60_000)), null);
});

test('圖片解碼只收 data URL 圖片', () => {
  assert.equal(decodeDataUrl(PNG).ext, 'png');
  assert.throws(() => decodeDataUrl('data:text/html;base64,PGI+'));
});

test('加權抽籤可重現、權重有效', async () => {
  const entries = Array.from({ length: 20 }, (_, i) => ({ id: `u${i}`, weight: i === 0 ? 50 : 1 }));
  const a = await weightedDraw('seed-1', entries, 3);
  assert.deepEqual(a, await weightedDraw('seed-1', entries, 3));
  let wins = 0;
  for (let i = 0; i < 50; i++) if ((await weightedDraw(`s${i}`, entries, 1))[0] === 'u0') wins++;
  assert.ok(wins > 30, `高權重應常中籤，實際 ${wins}/50`);
});

test('台北時間換算', () => {
  assert.deepEqual(localParts(new Date('2026-12-21T01:00:00Z'), 'Asia/Taipei'), { date: '2026-12-21', hour: 9, day: 21 });
});
