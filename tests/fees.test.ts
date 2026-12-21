import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bindResident, createDeps, enableStage3, PNG, seedSite } from './helpers.ts';
import { runCommunityCron } from '../supabase/functions/_shared/community-cron.ts';
import { handleWebhookEvents } from '../supabase/functions/_shared/webhook.ts';
import { billAmount, findUnitInMemo, parseBankCsv, parseBankDate, pickBill } from '../supabase/functions/_shared/fees-logic.ts';

/** 3 戶 A 棟 1F/2F/3F 各 30 坪；1F 有 1 個車位與虛擬帳號；每坪 100 元、車位 500 元、15 日到期 */
async function setup() {
  const t = await createDeps();
  const s = await seedSite(t);
  await enableStage3(t, s.site.id);
  await t.call('U_mgr', 'unit_import_csv', {
    site_id: s.site.id, csv: '棟別,樓層,戶號,坪數,車位,虛擬帳號\nA,1F,1F,30,1,9876500001\nA,2F,2F,30,0,9876500002\nA,3F,3F,30,0,',
  });
  await t.call('U_mgr', 'fee_rule_save', {
    site_id: s.site.id, method: 'per_ping', unit_price: 100, parking_fee: 500, due_day: 15, payment_info: '台灣銀行 004 帳號 123-456-789',
  });
  await bindResident(t, s, 'U_r1', '1F', '王小明');
  await bindResident(t, s, 'U_r2', '2F', '李大華');
  t.line.clear();
  return { t, s };
}

const bills = async (t: any, siteId: string, period = '2027-01') => (await t.call('U_mgr', 'fee_bill_list', { site_id: siteId, period })).bills;
const byUnit = (list: any[]) => Object.fromEntries(list.map((b: any) => [b.unit_text.split(' ').pop(), b]));

test('純邏輯：坪數×單價＋車位、民國日期、備註找戶號不會把 3F-1 配到 13F-1、部分付款挑帳單', () => {
  assert.equal(billAmount({ method: 'per_ping', unit_price: 60, parking_fee: 800, due_day: 15 }, { area_ping: '32.5', parking_spaces: 2 }), 1950 + 1600);
  assert.equal(billAmount({ method: 'per_ping', unit_price: 60, parking_fee: 0, due_day: 15 }, { area_ping: null, parking_spaces: 0 }), null);
  assert.equal(billAmount({ method: 'fixed', unit_price: 2000, parking_fee: 500, due_day: 15 }, { area_ping: null, parking_spaces: 1 }), 2500);
  assert.equal(parseBankDate('116/01/05'), '2027-01-05');
  assert.equal(parseBankDate('1160105'), '2027-01-05');
  assert.equal(parseBankDate('2027/1/5 10:22'), '2027-01-05');
  assert.equal(parseBankDate('2027/02/30'), null);
  const units = [{ id: 'a', building: '', unit_no: '3F-1' }, { id: 'b', building: '', unit_no: '13F-1' }];
  assert.equal(findUnitInMemo('13F-1 王 管理費', units)?.id, 'b');
  assert.equal(findUnitInMemo('3f-1管理費', units)?.id, 'a');
  assert.equal(findUnitInMemo('管理費', units), null);
  const open = [{ id: 'x', period: '2027-01-01', amount: 3000, paid_amount: 0 }, { id: 'y', period: '2027-02-01', amount: 3000, paid_amount: 1000 }];
  assert.equal(pickBill(open, 2000, false)?.id, 'y', '金額剛好等於餘額的優先');
  assert.equal(pickBill(open, 500, false), null, '沒有虛擬帳號時不猜部分付款');
  assert.equal(pickBill(open, 500, true)?.id, 'x', '虛擬帳號可部分付款，配最舊的');
  const { rows, skipped } = parseBankCsv('XX銀行 存款明細\n查詢期間 116/01/01~116/01/31\n交易日期,摘要,支出,存入金額,備註\n116/01/05,轉帳,,"3,500",\n116/01/05,轉帳,,"3,500",\n116/01/06,手續費,15,,\n', {
    date: '交易日期', amount: '存入金額', memo: '備註',
  });
  assert.equal(rows.length, 2);
  assert.equal(skipped, 1, '支出列略過');
  assert.notEqual(rows[0].ref, rows[1].ref, '沒有流水號時，同一檔兩筆一樣的明細也分得開');
});

test('每月 1 日 cron 依規則開帳單、不推播；重跑不重複；沒坪數的戶不開單並提醒', async () => {
  const { t, s } = await setup();
  await t.call('U_mgr', 'unit_import_csv', { site_id: s.site.id, csv: '棟別,樓層,戶號\nA,4F,4F' });
  t.clock.set('2026-12-31T16:05:00Z'); // 台北 2027-01-01 00:05
  const r1 = await runCommunityCron(t.deps);
  const r2 = await runCommunityCron(t.deps);
  assert.equal(r1.bills_created, 3);
  assert.equal(r2.bills_created, 0, '重跑不重複');
  const list = byUnit(await bills(t, s.site.id));
  assert.equal(list['1F'].amount, 3500, '30 坪 × 100 + 1 車位 × 500');
  assert.equal(list['2F'].amount, 3000);
  assert.equal(list['1F'].due_date, '2027-01-15');
  assert.equal(list['1F'].virtual_account, '9876500001');
  assert.equal(list['4F'], undefined, '沒坪數不開單');
  assert.equal(t.line.sent.length, 0, '開帳單不推播');
  const g = await t.call('U_mgr', 'fee_generate', { site_id: s.site.id, period: '2027-01' });
  assert.deepEqual(g, { created: 0, missing_area: ['A 4F'] });
  // 改成每戶固定金額，下個月生效，已開的不變
  await t.call('U_mgr', 'fee_rule_save', { site_id: s.site.id, method: 'fixed', unit_price: 2000, parking_fee: 500, due_day: 10 });
  t.clock.set('2027-01-31T16:05:00Z');
  await runCommunityCron(t.deps);
  assert.equal(byUnit(await bills(t, s.site.id, '2027-02'))['4F'].amount, 2000);
  assert.equal(byUnit(await bills(t, s.site.id, '2027-01'))['1F'].amount, 3500);
  // 非 1 日不開
  t.clock.set('2027-02-05T02:00:00Z');
  assert.equal((await runCommunityCron(t.deps)).bills_created, 0);
});

test('銀行 CSV 對帳：虛擬帳號、備註戶號＋金額自動配對；流水號重複略過；部分付款留餘額；繳清的帳單不能再配', async () => {
  const { t, s } = await setup();
  await t.call('U_mgr', 'fee_generate', { site_id: s.site.id, period: '2027-01' });
  const csv = [
    '交易日期,交易序號,虛擬帳號,存入金額,備註',
    '116/01/05,T001,9876500001,"3,500",',      // 1F 虛擬帳號，金額剛好
    '116/01/06,T002,,3000,A 2F 管理費',        // 2F 備註＋金額
    '116/01/06,T003,,1000,3F 先繳一部分',       // 3F 備註但金額不等於帳單 → 待處理
    '116/01/07,T004,,888,不知道誰',             // 配不到
  ].join('\n');
  const mapping = { date: '交易日期', amount: '存入金額', ref: '交易序號', account: '虛擬帳號', memo: '備註' };
  const r = await t.call('U_mgr', 'fee_import_bank', { site_id: s.site.id, csv, mapping });
  assert.deepEqual({ ...r, errors: undefined, skipped: undefined }, { imported: 4, matched: 2, unmatched: 2, duplicates: 0, errors: undefined, skipped: undefined });
  const again = await t.call('U_mgr', 'fee_import_bank', { site_id: s.site.id, csv, mapping });
  assert.equal(again.duplicates, 4, '同一份明細再匯一次全部略過');
  assert.equal(again.imported, 0);
  let list = byUnit(await bills(t, s.site.id));
  assert.equal(list['1F'].status, 'paid');
  assert.equal(list['2F'].status, 'paid');
  assert.equal(list['3F'].status, 'unpaid');

  // 待處理：3F 那筆已經知道是哪一戶，總幹事手動配 → 部分付款
  const pending = await t.call('U_mgr', 'fee_payment_list', { site_id: s.site.id });
  const p3 = pending.find((p: any) => p.amount === 1000);
  assert.equal(p3.unit_text, 'A 3F');
  assert.equal(p3.open_bills.length, 1);
  await t.call('U_mgr', 'fee_payment_assign', { payment_id: p3.id, bill_id: list['3F'].id });
  list = byUnit(await bills(t, s.site.id));
  assert.equal(list['3F'].status, 'partial');
  assert.equal(list['3F'].remaining, 2000, '部分付款保留餘額');
  // 不明款項配到已繳清的帳單 → 擋下；超過餘額 → 擋下
  const unknown = pending.find((p: any) => p.amount === 888);
  await assert.rejects(t.call('U_mgr', 'fee_payment_assign', { payment_id: unknown.id, bill_id: list['1F'].id }), /已繳/);
  await assert.rejects(t.call('U_mgr', 'fee_payment_assign', { payment_id: p3.id, bill_id: list['3F'].id }), /已經配對過/);
  await t.call('U_mgr', 'fee_payment_reject', { payment_id: unknown.id, note: '不是管理費' });
  assert.equal((await t.call('U_mgr', 'fee_payment_list', { site_id: s.site.id })).length, 0);
  // 虛擬帳號的部分付款自動配；第二次付清
  await t.call('U_mgr', 'fee_generate', { site_id: s.site.id, period: '2027-02' });
  const feb = '交易日期,交易序號,虛擬帳號,存入金額,備註\n116/02/03,T101,9876500002,1000,\n116/02/04,T102,9876500002,2000,\n116/02/05,T103,9876500002,500,';
  const r2 = await t.call('U_mgr', 'fee_import_bank', { site_id: s.site.id, csv: feb, mapping });
  assert.equal(r2.matched, 2);
  assert.equal(r2.unmatched, 1, '帳單已繳清，多出來的 500 元留待處理');
  assert.equal(byUnit(await bills(t, s.site.id, '2027-02'))['2F'].status, 'paid');
  // 欄位對應記住了
  const h = await t.call('U_mgr', 'fee_import_headers', { site_id: s.site.id, csv: feb });
  assert.equal(h.mapping.account, '虛擬帳號');
});

test('住戶：看帳單與繳費方式、上傳轉帳證明待總幹事確認；只看得到自己這一戶；櫃台收現金', async () => {
  const { t, s } = await setup();
  await t.call('U_mgr', 'fee_generate', { site_id: s.site.id, period: '2027-01' });
  const my = await t.call('U_r1', 'fee_my', { unit_id: s.unit['1F'].id });
  assert.equal(my.bills.length, 1);
  assert.equal(my.bills[0].remaining, 3500);
  assert.match(my.payment_info, /台灣銀行/);
  assert.equal(my.virtual_account, '9876500001');
  await assert.rejects(t.call('U_r1', 'fee_my', { unit_id: s.unit['2F'].id }), /權限/);
  const { id } = await t.call('U_r1', 'fee_proof_upload', { bill_id: my.bills[0].id, amount: 3500, paid_on: '2027-01-08', image: PNG, memo: '末五碼 12345' });
  await assert.rejects(t.call('U_r2', 'fee_proof_upload', { bill_id: my.bills[0].id, image: PNG }), /權限/);
  assert.equal((await t.call('U_r1', 'fee_my', { unit_id: s.unit['1F'].id })).payments[0].status, 'pending');
  const pend = await t.call('U_mgr', 'fee_payment_list', { site_id: s.site.id, status: 'pending' });
  assert.equal(pend[0].id, id);
  assert.ok(pend[0].proof, '後台看得到截圖');
  await t.call('U_mgr', 'fee_payment_assign', { payment_id: id, bill_id: my.bills[0].id });
  const after = await t.call('U_r1', 'fee_my', { unit_id: s.unit['1F'].id });
  assert.equal(after.bills[0].status, 'paid');
  assert.equal(after.payments[0].status, 'matched');
  // 2F 到櫃台繳現金
  const b2 = byUnit(await bills(t, s.site.id))['2F'];
  await t.call('U_mgr', 'fee_payment_record', { bill_id: b2.id, amount: 3000, method: 'cash' });
  assert.equal(byUnit(await bills(t, s.site.id))['2F'].status, 'paid');
  await assert.rejects(t.call('U_mgr', 'fee_bill_waive', { id: b2.id, note: 'x' }), /繳款紀錄/);
  const b3 = byUnit(await bills(t, s.site.id))['3F'];
  await t.call('U_mgr', 'fee_bill_waive', { id: b3.id, note: '公設戶' });
  assert.equal(byUnit(await bills(t, s.site.id))['3F'].status, 'waived');
});

test('催繳：到期前 3 天、逾期 7 天各推一次；已繳的不推；同一戶多張合併一則', async () => {
  const { t, s } = await setup();
  await t.call('U_mgr', 'fee_generate', { site_id: s.site.id, period: '2027-01' });
  await t.call('U_mgr', 'fee_payment_record', { bill_id: byUnit(await bills(t, s.site.id))['2F'].id, amount: 3000, method: 'cash' });
  t.clock.set('2027-01-11T02:00:00Z'); // 台北 1/11 10:00，離 1/15 還有 4 天
  await runCommunityCron(t.deps);
  assert.equal(t.line.to('U_r1').length, 0);
  t.clock.set('2027-01-12T02:00:00Z'); // 1/12，剩 3 天
  await runCommunityCron(t.deps);
  await runCommunityCron(t.deps);
  t.clock.set('2027-01-13T02:00:00Z');
  await runCommunityCron(t.deps);
  const m = t.line.to('U_r1');
  assert.equal(m.length, 1, '只推一次');
  assert.match((m[0].messages[0] as any).text, /即將到期[\s\S]*3500 元[\s\S]*page=fees/);
  assert.equal(t.line.to('U_r2').length, 0, '已繳的不推');
  t.clock.set('2027-01-22T02:00:00Z'); // 逾期 7 天
  await runCommunityCron(t.deps);
  t.clock.set('2027-01-23T02:00:00Z');
  await runCommunityCron(t.deps);
  const m2 = t.line.to('U_r1');
  assert.equal(m2.length, 2);
  assert.match((m2[1].messages[0] as any).text, /逾期/);
  const [log] = await t.sql.query(`select count(*)::int as n from notification_log where kind = 'fee'`);
  assert.equal(log.n, 2);
});

test('報表：月收支、收繳率、欠費清單、匯出 CSV；委員只能看不能改；模組沒開回 403；LINE 輸入「管理費」回覆本期金額', async () => {
  const { t, s } = await setup();
  await t.call('U_mgr', 'fee_generate', { site_id: s.site.id, period: '2027-01' });
  await t.call('U_mgr', 'fee_generate', { site_id: s.site.id, period: '2027-02' });
  const jan = byUnit(await bills(t, s.site.id));
  await t.call('U_mgr', 'fee_payment_record', { bill_id: jan['1F'].id, amount: 3500, method: 'transfer', paid_on: '2027-01-10' });
  await t.call('U_mgr', 'fee_payment_record', { bill_id: jan['2F'].id, amount: 1000, method: 'cash', paid_on: '2027-01-11' });
  await t.call('U_mgr', 'fee_expense_add', { site_id: s.site.id, spent_on: '2027-01-20', category: '清潔', amount: 1200, note: '外牆清洗' });
  const inv = await t.call('U_admin', 'staff_invite_create', { site_id: s.site.id, role: 'committee', display_name: '陳委員' });
  await t.call('U_cm', 'staff_invite_accept', { code: inv.code });
  const r = await t.call('U_cm', 'fee_report', { site_id: s.site.id, month: '2027-01' });
  assert.equal(r.billed, 9500);
  assert.equal(r.collected_for_period, 4500);
  assert.equal(r.collection_rate, 47.4);
  assert.equal(r.income_total, 4500);
  assert.equal(r.expense_total, 1200);
  assert.equal(r.net, 3300);
  assert.deepEqual(r.arrears.map((a: any) => [a.unit_text, a.owed]), [['A 3F', 3000], ['A 2F', 2000]]);
  const feb = await t.call('U_cm', 'fee_report', { site_id: s.site.id, month: '2027-02' });
  assert.deepEqual(feb.arrears.map((a: any) => [a.unit_text, a.months, a.owed]), [['A 3F', 2, 6000], ['A 2F', 2, 5000], ['A 1F', 1, 3500]]);
  const x = await t.call('U_cm', 'fee_export', { site_id: s.site.id, month: '2027-01', kind: 'arrears' });
  assert.ok(x.csv.startsWith('\uFEFF戶號,欠費月數'), 'Excel 可開的 UTF-8 BOM');
  assert.match(x.filename, /arrears-2027-01\.csv/);
  const sum = await t.call('U_mgr', 'fee_export', { site_id: s.site.id, month: '2027-01', kind: 'summary' });
  assert.match(sum.csv, /本月結餘,3300/);
  await assert.rejects(t.call('U_cm', 'fee_expense_add', { site_id: s.site.id, spent_on: '2027-01-20', category: 'x', amount: 1 }), /權限/);
  await assert.rejects(t.call('U_cm', 'fee_rule_save', { site_id: s.site.id, method: 'fixed', unit_price: 1 }), /權限/);
  await assert.rejects(t.call('U_r1', 'fee_report', { site_id: s.site.id }), /權限/);

  await handleWebhookEvents(t.deps, [{ type: 'message', replyToken: 'rt', source: { userId: 'U_r2' }, message: { type: 'text', text: '管理費' } }]);
  const reply = (t.line.sent.at(-1)!.messages[0] as any).text;
  assert.equal(t.line.sent.at(-1)!.api, 'reply');
  assert.match(reply, /A 2F 未繳 5000 元[\s\S]*2027-01 2000 元[\s\S]*9876500002[\s\S]*台灣銀行/);

  await t.call('U_admin', 'site_update_modules', { site_id: s.site.id, modules: ['residents', 'notices', 'parcels'] });
  await assert.rejects(t.call('U_mgr', 'fee_report', { site_id: s.site.id }), (e: any) => e.status === 403);
  await assert.rejects(t.call('U_r1', 'fee_my', { unit_id: s.unit['1F'].id }), (e: any) => e.status === 403);
});
