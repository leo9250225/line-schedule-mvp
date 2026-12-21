// 社區管理第三階段：管理費（帳單、繳費、銀行對帳、報表、支出）、線上投票（意見調查）
import { AppError, forbidden, type Deps, type Sql } from './deps.ts';
import { type Caller, isAdminOfSite, requireManager, requireSiteId, requireStaff } from './auth.ts';
import { addDays, localInfo, monthKey } from './community-logic.ts';
import {
  BILL_STATUS_LABEL, billAmount, csvHeaders, dueDateFor, FEE_DUE_REMIND_DAYS, FEE_OVERDUE_REMIND_DAYS, findUnitInMemo, guessMapping,
  nextPeriod, PAY_METHOD_LABEL, parseBankCsv, pickBill, toCsv, toPeriod, unitLabel, type BankCsvMapping, type FeeRule,
} from './fees-logic.ts';
import { sendMessages, siteResidentRecipients, unitRecipients } from './notify.ts';
import { residentUrl } from './channels.ts';
import { EFFECTIVE_MODULES_SQL, myActiveUnits, optStr, requireModule, signed, str, uploadImage, uuid } from './util.ts';

type Handler = (deps: Deps, caller: Caller, body: any) => Promise<unknown>;

const int = (v: unknown, name: string, min: number, max: number): number => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new AppError('bad_request', `${name}需為 ${min}～${max} 的整數`);
  return n;
};
const dateStr = (v: unknown, name: string): string => {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || isNaN(Date.parse(v))) throw new AppError('bad_request', `${name}格式錯誤`);
  return v;
};
const periodOf = (v: unknown, fallback: string): string => {
  if (v === undefined || v === null || v === '') return fallback;
  const p = toPeriod(String(v));
  if (!p) throw new AppError('bad_request', '月份格式錯誤（YYYY-MM）');
  return p;
};

/** 操作人：總幹事／委員用 membership，公司主管用 guard */
function actorOf(c: Caller, siteId: string): string {
  const m = c.memberships.find((x) => x.site_id === siteId && x.status === 'active' && (x.role === 'manager' || x.role === 'committee'));
  if (m) return `manual:membership:${m.id}`;
  if (c.guard) return `manual:guard:${c.guard.id}`;
  return c.platform ? 'manual:platform' : 'manual';
}

async function requireResidentUnit(sql: Sql, c: Caller, unitId: string) {
  const u = (await myActiveUnits(sql, c)).find((x) => x.unit_id === unitId);
  if (!u) throw forbidden();
  return u;
}

const today = (deps: Deps) => localInfo(deps.now(), deps.config.timeZone).date;

// =====================================================================
// 帳單
// =====================================================================

/** 依規則開某月帳單；已開過的戶不重開（unique (unit_id, period)），按坪計但沒坪數的戶略過 */
export async function generateBills(sql: Sql, siteId: string, period: string): Promise<{ created: number; missing_area: string[] }> {
  const [rule] = await sql.query(`select * from fee_rules where site_id = $1`, [siteId]);
  if (!rule) throw new AppError('no_rule', '請先設定管理費計費規則');
  const units = await sql.query(`select id, building, unit_no, area_ping, parking_spaces, virtual_account from units where site_id = $1 order by building, unit_no`, [siteId]);
  const due = dueDateFor(period, rule.due_day);
  let created = 0;
  const missing: string[] = [];
  for (const u of units) {
    const amount = billAmount(rule as FeeRule, u as any);
    if (amount === null) { missing.push(unitLabel(u.building, u.unit_no)); continue; }
    const rows = await sql.query(
      `insert into fee_bills (site_id, unit_id, period, amount, due_date, virtual_account, status)
       values ($1,$2,$3,$4,$5,$6, case when $4 = 0 then 'paid' else 'unpaid' end) on conflict (unit_id, period) do nothing returning id`,
      [siteId, u.id, period, amount, due, u.virtual_account],
    );
    created += rows.length;
  }
  return { created, missing_area: missing };
}

/** 每月 1 日（台灣時間）cron 開當月帳單；只出現在 LIFF，不推播（省則數）。任何時候重跑都不會重複 */
export async function generateMonthlyBills(deps: Deps): Promise<number> {
  const { date } = localInfo(deps.now(), deps.config.timeZone);
  if (!date.endsWith('-01')) return 0;
  const period = monthKey(deps.now(), deps.config.timeZone);
  const sites = await deps.sql.query(
    `select s.id from sites s join companies c on c.id = s.company_id join fee_rules r on r.site_id = s.id
     where 'fees' = any(${EFFECTIVE_MODULES_SQL})`,
  );
  let n = 0;
  for (const s of sites) n += (await generateBills(deps.sql, s.id, period)).created;
  return n;
}

/** 每天 10 點：到期前 3 天、逾期 7 天各推一次給未繳戶（同一戶多張合併一則） */
export async function remindFees(deps: Deps): Promise<number> {
  const { sql, now } = deps;
  const d = today(deps);
  const soon = await sql.query(
    `update fee_bills b set reminded_due_at = $1 from sites s join companies c on c.id = s.company_id
     where s.id = b.site_id and 'fees' = any(${EFFECTIVE_MODULES_SQL})
       and b.status in ('unpaid','partial') and b.reminded_due_at is null and b.due_date >= $2::date and b.due_date <= $3::date
     returning b.id, b.unit_id, b.site_id`,
    [now(), d, addDays(d, FEE_DUE_REMIND_DAYS)],
  );
  const late = await sql.query(
    `update fee_bills b set reminded_overdue_at = $1 from sites s join companies c on c.id = s.company_id
     where s.id = b.site_id and 'fees' = any(${EFFECTIVE_MODULES_SQL})
       and b.status in ('unpaid','partial') and b.reminded_overdue_at is null and b.due_date <= $2::date
     returning b.id, b.unit_id, b.site_id`,
    [now(), addDays(d, -FEE_OVERDUE_REMIND_DAYS)],
  );
  let pushes = 0;
  for (const [rows, overdue] of [[soon, false], [late, true]] as const) {
    const byUnit = new Map<string, { site_id: string; ids: string[] }>();
    for (const r of rows) byUnit.set(r.unit_id, { site_id: r.site_id, ids: [...(byUnit.get(r.unit_id)?.ids ?? []), r.id] });
    for (const [unitId, { site_id, ids }] of byUnit) {
      const bills = await sql.query(
        `select to_char(b.period, 'YYYY-MM') as period, b.amount - b.paid_amount as remaining, b.due_date::text as due_date, u.building, u.unit_no
         from fee_bills b join units u on u.id = b.unit_id where b.id = any($1::uuid[]) order by b.period`, [ids],
      );
      const total = bills.reduce((s, b) => s + Number(b.remaining), 0);
      const lines = bills.map((b) => `・${b.period} ${b.remaining} 元（${b.due_date} 到期）`).join('\n');
      const text = `${overdue ? '⚠️ 管理費逾期提醒' : '💰 管理費即將到期'}｜${unitLabel(bills[0].building, bills[0].unit_no)}\n${lines}\n合計 ${total} 元\n繳費方式與上傳轉帳證明：${await residentUrl(deps, site_id)}?page=fees&site=${site_id}`;
      pushes += await sendMessages(deps, { siteId: site_id, kind: 'fee', refId: ids[0], recipients: await unitRecipients(sql, [unitId]), messages: [{ type: 'text', text }] });
    }
  }
  return pushes;
}

/** 把一筆款項配到帳單：只能配到未繳清的帳單、金額不能超過未繳餘額；部分付款留餘額 */
async function applyPayment(sql: Sql, paymentId: string, billId: string, matchedBy: string, at: Date) {
  const [b] = await sql.query(`select * from fee_bills where id = $1 for update`, [billId]);
  if (!b) throw new AppError('not_found', '找不到帳單');
  const [p] = await sql.query(`select * from fee_payments where id = $1 for update`, [paymentId]);
  if (!p) throw new AppError('not_found', '找不到款項');
  if (p.site_id !== b.site_id) throw new AppError('bad_request', '款項與帳單不是同一個社區');
  if (p.status === 'matched') throw new AppError('conflict', '這筆款項已經配對過了');
  if (b.status === 'paid' || b.status === 'waived') throw new AppError('conflict', `這張帳單${BILL_STATUS_LABEL[b.status]}，不能再配對`);
  const remaining = b.amount - b.paid_amount;
  if (p.amount > remaining) throw new AppError('conflict', `金額 ${p.amount} 元超過這張帳單未繳的 ${remaining} 元`);
  const paid = b.paid_amount + p.amount;
  await sql.query(`update fee_bills set paid_amount = $2, status = $3 where id = $1`, [b.id, paid, paid === b.amount ? 'paid' : 'partial']);
  await sql.query(
    `update fee_payments set bill_id = $2, unit_id = $3, status = 'matched', matched_by = $4, matched_at = $5 where id = $1`,
    [p.id, b.id, b.unit_id, matchedBy, at],
  );
}

async function openBills(sql: Sql, unitId: string) {
  return sql.query(
    `select id, period::text as period, amount, paid_amount from fee_bills where unit_id = $1 and status in ('unpaid','partial') order by period`, [unitId],
  );
}

async function loadBill(sql: Sql, id: unknown) {
  const [b] = await sql.query(`select *, to_char(period,'YYYY-MM') as period_text, due_date::text as due_text from fee_bills where id = $1`, [uuid(id, '帳單')]);
  if (!b) throw new AppError('not_found', '找不到帳單');
  return b;
}

const MAPPING_KEYS = ['date', 'amount', 'ref', 'account', 'memo'] as const;
function cleanMapping(v: any): BankCsvMapping {
  const m: any = {};
  for (const k of MAPPING_KEYS) if (typeof v?.[k] === 'string' && v[k].trim()) m[k] = v[k].trim().slice(0, 50);
  if (!m.date || !m.amount) throw new AppError('bad_request', '請指定「日期」與「存入金額」欄位');
  return m;
}

const feeActions: Record<string, Handler> = {
  /** 規則＋本社區概況（總幹事、委員、公司主管） */
  async fee_rule_get({ sql }, c, b) {
    const siteId = requireSiteId(b);
    requireStaff(c, siteId);
    await requireModule(sql, siteId, 'fees');
    const [rule] = await sql.query(`select method, unit_price, parking_fee, due_day, payment_info, csv_mapping from fee_rules where site_id = $1`, [siteId]);
    const [u] = await sql.query(
      `select count(*)::int as units, count(*) filter (where area_ping is null)::int as no_area, coalesce(sum(parking_spaces),0)::int as parking,
              count(*) filter (where virtual_account is not null)::int as with_va
       from units where site_id = $1`, [siteId],
    );
    return { rule: rule ?? null, units: u };
  },

  async fee_rule_save({ sql, now }, c, b) {
    const siteId = requireSiteId(b);
    requireManager(c, siteId);
    await requireModule(sql, siteId, 'fees');
    if (!['per_ping', 'fixed'].includes(b.method)) throw new AppError('bad_request', '請選計費方式');
    const vals = [
      siteId, b.method, int(b.unit_price, '單價', 0, 1_000_000), int(b.parking_fee ?? 0, '車位費', 0, 100_000), int(b.due_day ?? 15, '繳費日', 1, 28),
      optStr(b.payment_info, 1000), b.csv_mapping ? JSON.stringify(cleanMapping(b.csv_mapping)) : null, now(),
    ];
    await sql.query(
      `insert into fee_rules (site_id, method, unit_price, parking_fee, due_day, payment_info, csv_mapping, updated_at)
       values ($1,$2,$3,$4,$5,$6,coalesce($7::jsonb,'{}'),$8)
       on conflict (site_id) do update set method = excluded.method, unit_price = excluded.unit_price, parking_fee = excluded.parking_fee,
         due_day = excluded.due_day, payment_info = excluded.payment_info, csv_mapping = coalesce($7::jsonb, fee_rules.csv_mapping), updated_at = excluded.updated_at`,
      vals,
    );
    return { ok: true };
  },

  /** 手動開帳單（例：月中才開始用、或規則剛設好）；已開過的戶不會重開 */
  async fee_generate(deps, c, b) {
    const siteId = requireSiteId(b);
    requireManager(c, siteId);
    await requireModule(deps.sql, siteId, 'fees');
    return generateBills(deps.sql, siteId, periodOf(b.period, monthKey(deps.now(), deps.config.timeZone)));
  },

  /** 後台帳單列表：某月份，可篩狀態 */
  async fee_bill_list(deps, c, b) {
    const { sql } = deps;
    const siteId = requireSiteId(b);
    requireStaff(c, siteId);
    await requireModule(sql, siteId, 'fees');
    const period = periodOf(b.period, monthKey(deps.now(), deps.config.timeZone));
    const status = ['unpaid', 'partial', 'paid', 'waived', 'open'].includes(b.status) ? b.status : null;
    const rows = await sql.query(
      `select b.id, b.unit_id, u.building, u.unit_no, b.amount, b.paid_amount, b.amount - b.paid_amount as remaining, b.status, b.due_date::text as due_date,
              b.virtual_account, b.note, (b.status in ('unpaid','partial') and b.due_date < $3::date) as overdue
       from fee_bills b join units u on u.id = b.unit_id
       where b.site_id = $1 and b.period = $2 and ($4::text is null or b.status = $4 or ($4 = 'open' and b.status in ('unpaid','partial')))
       order by u.building, u.unit_no`,
      [siteId, period, today(deps), status],
    );
    const [sum] = await sql.query(
      `select count(*)::int as bills, coalesce(sum(amount),0)::int as billed, coalesce(sum(paid_amount),0)::int as collected,
              count(*) filter (where status in ('paid','waived'))::int as settled
       from fee_bills where site_id = $1 and period = $2`, [siteId, period],
    );
    const [pend] = await sql.query(`select count(*) filter (where status = 'pending')::int as pending, count(*) filter (where status = 'unmatched')::int as unmatched from fee_payments where site_id = $1`, [siteId]);
    return { period: period.slice(0, 7), bills: rows.map((r) => ({ ...r, unit_text: unitLabel(r.building, r.unit_no) })), summary: { ...sum, ...pend } };
  },

  /** 單張帳單明細（含繳費紀錄） */
  async fee_bill_get(deps, c, b) {
    const { sql } = deps;
    const bill = await loadBill(sql, b.id);
    requireStaff(c, bill.site_id);
    const payments = await sql.query(
      `select id, amount, paid_on::text as paid_on, method, status, bank_ref, memo, matched_by, proof_path from fee_payments where bill_id = $1 order by paid_on`, [bill.id],
    );
    for (const p of payments) p.proof = await signed(deps, p.proof_path);
    const [u] = await sql.query(`select building, unit_no from units where id = $1`, [bill.unit_id]);
    return {
      id: bill.id, unit_text: unitLabel(u.building, u.unit_no), period: bill.period_text, amount: bill.amount, paid_amount: bill.paid_amount,
      status: bill.status, due_date: bill.due_text, virtual_account: bill.virtual_account, note: bill.note, payments,
    };
  },

  async fee_bill_waive({ sql }, c, b) {
    const bill = await loadBill(sql, b.id);
    requireManager(c, bill.site_id);
    if (bill.paid_amount > 0) throw new AppError('conflict', '已有繳款紀錄，不能設為免繳');
    const rows = await sql.query(`update fee_bills set status = 'waived', note = $2 where id = $1 and status = 'unpaid' returning id`, [bill.id, str(b.note, '免繳原因', 200)]);
    if (!rows.length) throw new AppError('conflict', '這張帳單不是未繳狀態');
    return { ok: true };
  },

  /** 櫃台收現金、或住戶說已繳：總幹事直接登記一筆並配到帳單 */
  async fee_payment_record(deps, c, b) {
    const { sql, now } = deps;
    const bill = await loadBill(sql, b.bill_id);
    requireManager(c, bill.site_id);
    const method = ['transfer', 'cash', 'cvs', 'other'].includes(b.method) ? b.method : 'cash';
    const amount = int(b.amount, '金額', 1, 10_000_000);
    const actor = actorOf(c, bill.site_id);
    await sql.tx(async (tx) => {
      const [p] = await tx.query(
        `insert into fee_payments (site_id, unit_id, amount, paid_on, method, status, memo, created_by) values ($1,$2,$3,$4,$5,'unmatched',$6,$7) returning id`,
        [bill.site_id, bill.unit_id, amount, b.paid_on ? dateStr(b.paid_on, '繳費日') : today(deps), method, optStr(b.memo, 200), actor],
      );
      await applyPayment(tx, p.id, bill.id, actor, now());
    });
    return { ok: true };
  },

  /** 讀 CSV 標題列，給畫面選欄位對應（有存過的對應就沿用，否則依常見欄名猜） */
  async fee_import_headers({ sql }, c, b) {
    const siteId = requireSiteId(b);
    requireManager(c, siteId);
    const { headers, sample } = csvHeaders(String(b.csv ?? ''));
    if (!headers.length) throw new AppError('bad_request', '讀不到 CSV 標題列');
    const [r] = await sql.query(`select csv_mapping from fee_rules where site_id = $1`, [siteId]);
    const saved = r?.csv_mapping ?? {};
    const savedOk = saved.date && headers.includes(saved.date) && headers.includes(saved.amount);
    return { headers, sample, mapping: savedOk ? saved : guessMapping(headers) };
  },

  /**
   * 匯入銀行明細並自動配對：
   * 1. 虛擬帳號 → 那一戶未繳清的帳單（金額剛好的優先，否則最舊一張、部分付款）
   * 2. 備註裡找得到戶號＋金額剛好等於某張帳單的未繳餘額
   * 配不到的列為「待處理」，由總幹事手動指定。銀行流水號重複的略過（防重複匯入）。
   */
  async fee_import_bank({ sql, now }, c, b) {
    const siteId = requireSiteId(b);
    requireManager(c, siteId);
    await requireModule(sql, siteId, 'fees');
    const mapping = cleanMapping(b.mapping);
    const { rows, errors, skipped } = parseBankCsv(String(b.csv ?? ''), mapping);
    if (errors.length && !rows.length) return { imported: 0, matched: 0, unmatched: 0, duplicates: 0, skipped, errors };
    await sql.query(`update fee_rules set csv_mapping = $2 where site_id = $1`, [siteId, JSON.stringify(mapping)]); // 記住這家銀行的欄位
    const units = await sql.query(`select id, building, unit_no, virtual_account from units where site_id = $1`, [siteId]);
    const byVa = new Map(units.filter((u) => u.virtual_account).map((u) => [u.virtual_account, u]));
    let imported = 0, matched = 0, unmatched = 0, duplicates = 0;
    for (const r of rows) {
      const res = await sql.tx(async (tx) => {
        const [p] = await tx.query(
          `insert into fee_payments (site_id, amount, paid_on, method, status, bank_ref, bank_account, memo, created_by)
           values ($1,$2,$3,'transfer','unmatched',$4,$5,$6,'import') on conflict (site_id, bank_ref) where bank_ref is not null do nothing returning id`,
          [siteId, r.amount, r.paid_on, r.ref, r.account, r.memo || null],
        );
        if (!p) return 'dup';
        const vaUnit = r.account ? byVa.get(r.account) : undefined;
        const unit = vaUnit ?? findUnitInMemo(r.memo, units);
        if (!unit) return 'unmatched';
        await tx.query(`update fee_payments set unit_id = $2 where id = $1`, [p.id, unit.id]); // 至少記下是哪一戶，方便手動配
        const bill = pickBill(await openBills(tx, unit.id), r.amount, !!vaUnit);
        if (!bill) return 'unmatched';
        await applyPayment(tx, p.id, bill.id, 'auto', now());
        return 'matched';
      });
      if (res === 'dup') duplicates++;
      else { imported++; if (res === 'matched') matched++; else unmatched++; }
    }
    return { imported, matched, unmatched, duplicates, skipped, errors };
  },

  /** 待處理款項：住戶上傳的轉帳證明（pending）、匯入配不到的（unmatched）；也可查最近已配對 */
  async fee_payment_list(deps, c, b) {
    const { sql } = deps;
    const siteId = requireSiteId(b);
    requireStaff(c, siteId);
    const status = ['pending', 'unmatched', 'matched', 'rejected'].includes(b.status) ? [b.status] : ['pending', 'unmatched'];
    const rows = await sql.query(
      `select p.id, p.amount, p.paid_on::text as paid_on, p.method, p.status, p.bank_ref, p.bank_account, p.memo, p.proof_path, p.unit_id, p.bill_id, p.matched_by,
              u.building, u.unit_no, to_char(b.period,'YYYY-MM') as bill_period
       from fee_payments p left join units u on u.id = p.unit_id left join fee_bills b on b.id = p.bill_id
       where p.site_id = $1 and p.status = any($2::text[]) order by p.paid_on desc, p.created_at desc limit 300`,
      [siteId, status],
    );
    const openByUnit = new Map<string, any[]>();
    for (const r of rows) {
      r.unit_text = r.unit_id ? unitLabel(r.building, r.unit_no) : null;
      r.proof = await signed(deps, r.proof_path);
      if (r.unit_id && r.status !== 'matched') {
        if (!openByUnit.has(r.unit_id)) {
          openByUnit.set(r.unit_id, await sql.query(
            `select id, to_char(period,'YYYY-MM') as period, amount - paid_amount as remaining from fee_bills where unit_id = $1 and status in ('unpaid','partial') order by period`, [r.unit_id]));
        }
        r.open_bills = openByUnit.get(r.unit_id);
      }
    }
    return rows;
  },

  /** 某戶未繳清的帳單（手動配對時選） */
  async fee_open_bills({ sql }, c, b) {
    const u = await sql.query(`select site_id from units where id = $1`, [uuid(b.unit_id, '戶別')]);
    if (!u.length) throw new AppError('not_found', '找不到戶別');
    requireManager(c, u[0].site_id);
    return sql.query(
      `select id, to_char(period,'YYYY-MM') as period, amount - paid_amount as remaining from fee_bills where unit_id = $1 and status in ('unpaid','partial') order by period`, [b.unit_id]);
  },

  /** 手動配對：款項 → 帳單 */
  async fee_payment_assign({ sql, now }, c, b) {
    const [p] = await sql.query(`select site_id from fee_payments where id = $1`, [uuid(b.payment_id, '款項')]);
    if (!p) throw new AppError('not_found', '找不到款項');
    requireManager(c, p.site_id);
    await sql.tx((tx) => applyPayment(tx, b.payment_id, uuid(b.bill_id, '帳單'), actorOf(c, p.site_id), now()));
    return { ok: true };
  },

  /** 不是管理費的入帳、或住戶上傳的證明有誤：退回 */
  async fee_payment_reject({ sql }, c, b) {
    const [p] = await sql.query(`select site_id from fee_payments where id = $1`, [uuid(b.payment_id, '款項')]);
    if (!p) throw new AppError('not_found', '找不到款項');
    requireManager(c, p.site_id);
    const rows = await sql.query(
      `update fee_payments set status = 'rejected', memo = concat_ws('｜', memo, $2::text) where id = $1 and status in ('pending','unmatched') returning id`,
      [b.payment_id, optStr(b.note, 200)],
    );
    if (!rows.length) throw new AppError('conflict', '這筆款項已處理過');
    return { ok: true };
  },

  /** 月報：應收、實收、收繳率、支出、欠費戶 */
  async fee_report(deps, c, b) {
    const siteId = requireSiteId(b);
    requireStaff(c, siteId);
    await requireModule(deps.sql, siteId, 'fees');
    return feeReport(deps, siteId, periodOf(b.month, monthKey(deps.now(), deps.config.timeZone)));
  },

  /** 匯出 CSV（Excel 可直接開）：summary 收支表、arrears 欠費清單、bills 當月帳單 */
  async fee_export(deps, c, b) {
    const { sql } = deps;
    const siteId = requireSiteId(b);
    requireStaff(c, siteId);
    await requireModule(sql, siteId, 'fees');
    const period = periodOf(b.month, monthKey(deps.now(), deps.config.timeZone));
    const ym = period.slice(0, 7);
    const r = await feeReport(deps, siteId, period);
    if (b.kind === 'arrears') {
      return {
        filename: `arrears-${ym}.csv`,
        csv: toCsv([['戶號', '欠費月數', '欠費金額', '最早未繳月份'], ...r.arrears.map((a: any) => [a.unit_text, a.months, a.owed, a.oldest])]),
      };
    }
    if (b.kind === 'bills') {
      const bills = await sql.query(
        `select u.building, u.unit_no, b.amount, b.paid_amount, b.status, b.due_date::text as due_date, b.virtual_account, b.note
         from fee_bills b join units u on u.id = b.unit_id where b.site_id = $1 and b.period = $2 order by u.building, u.unit_no`, [siteId, period],
      );
      return {
        filename: `fee-bills-${ym}.csv`,
        csv: toCsv([['戶號', '應繳', '已繳', '未繳', '狀態', '繳費期限', '虛擬帳號', '備註'],
          ...bills.map((x) => [unitLabel(x.building, x.unit_no), x.amount, x.paid_amount, x.amount - x.paid_amount, BILL_STATUS_LABEL[x.status], x.due_date, x.virtual_account, x.note])]),
      };
    }
    return {
      filename: `income-expense-${ym}.csv`,
      csv: toCsv([
        [`${r.site_name} ${ym} 收支表`],
        [],
        ['項目', '金額'],
        ['本月管理費應收', r.billed], ['本月管理費已收', r.collected_for_period], ['收繳率', `${r.collection_rate}%`],
        [],
        ['收入（依入帳日）', '金額'],
        ...r.income.map((x: any) => [`管理費（${PAY_METHOD_LABEL[x.method] ?? x.method}）`, x.total]),
        ['收入合計', r.income_total],
        [],
        ['支出', '日期', '金額', '說明'],
        ...r.expenses.map((x: any) => [x.category, x.spent_on, x.amount, x.note]),
        ['支出合計', '', r.expense_total],
        [],
        ['本月結餘', r.income_total - r.expense_total],
      ]),
    };
  },

  async fee_expense_add({ sql }, c, b) {
    const siteId = requireSiteId(b);
    requireManager(c, siteId);
    await requireModule(sql, siteId, 'fees');
    const [e] = await sql.query(
      `insert into fee_expenses (site_id, spent_on, category, amount, note, created_by) values ($1,$2,$3,$4,$5,$6) returning id`,
      [siteId, dateStr(b.spent_on, '日期'), str(b.category, '支出項目', 30), int(b.amount, '金額', 1, 100_000_000), optStr(b.note, 200), actorOf(c, siteId)],
    );
    return { id: e.id };
  },

  async fee_expense_delete({ sql }, c, b) {
    const [e] = await sql.query(`select site_id from fee_expenses where id = $1`, [uuid(b.id)]);
    if (!e) throw new AppError('not_found', '找不到支出');
    requireManager(c, e.site_id);
    await sql.query(`delete from fee_expenses where id = $1`, [b.id]);
    return { ok: true };
  },

  // ---------- 住戶 ----------

  /** 我的帳單、繳費方式、繳費紀錄 */
  async fee_my(deps, c, b) {
    const { sql } = deps;
    const unitId = uuid(b.unit_id, '戶別');
    const me = await requireResidentUnit(sql, c, unitId);
    await requireModule(sql, me.site_id, 'fees');
    const [rule] = await sql.query(`select payment_info from fee_rules where site_id = $1`, [me.site_id]);
    const [u] = await sql.query(`select virtual_account from units where id = $1`, [unitId]);
    const bills = await sql.query(
      `select id, to_char(period,'YYYY-MM') as period, amount, paid_amount, amount - paid_amount as remaining, status, due_date::text as due_date,
              (status in ('unpaid','partial') and due_date < $2::date) as overdue
       from fee_bills where unit_id = $1 order by period desc limit 24`, [unitId, today(deps)],
    );
    const payments = await sql.query(
      `select p.id, p.amount, p.paid_on::text as paid_on, p.method, p.status, p.memo, to_char(b.period,'YYYY-MM') as bill_period
       from fee_payments p left join fee_bills b on b.id = p.bill_id where p.unit_id = $1 and p.status <> 'unmatched' order by p.paid_on desc, p.created_at desc limit 50`, [unitId],
    );
    return { payment_info: rule?.payment_info ?? null, virtual_account: u?.virtual_account ?? null, bills, payments };
  },

  /** 住戶上傳轉帳證明 → 待總幹事確認 */
  async fee_proof_upload(deps, c, b) {
    const { sql, now } = deps;
    const bill = await loadBill(sql, b.bill_id);
    const me = await requireResidentUnit(sql, c, bill.unit_id);
    if (!['unpaid', 'partial'].includes(bill.status)) throw new AppError('conflict', '這張帳單已繳清');
    const amount = int(b.amount ?? bill.amount - bill.paid_amount, '金額', 1, 10_000_000);
    const id = crypto.randomUUID();
    const path = b.image ? await uploadImage(deps, String(b.image), (ext) => `fees/${bill.site_id}/${id}.${ext}`) : null;
    if (!path && !optStr(b.memo)) throw new AppError('bad_request', '請附上轉帳截圖或填寫轉帳帳號末 5 碼');
    await sql.query(
      `insert into fee_payments (id, site_id, unit_id, bill_id, amount, paid_on, method, status, memo, proof_path, created_by)
       values ($1,$2,$3,null,$4,$5,$6,'pending',$7,$8,$9)`,
      [id, bill.site_id, bill.unit_id, amount, b.paid_on ? dateStr(b.paid_on, '轉帳日期') : today(deps),
        b.method === 'cvs' ? 'cvs' : 'transfer', `${bill.period_text} 管理費${optStr(b.memo, 150) ? `｜${optStr(b.memo, 150)}` : ''}`, path, `membership:${me.membership_id}`],
    );
    return { id };
  },
};

async function feeReport(deps: Deps, siteId: string, period: string) {
  const { sql } = deps;
  const next = nextPeriod(period);
  const [site] = await sql.query(`select name from sites where id = $1`, [siteId]);
  const [bills] = await sql.query(
    `select coalesce(sum(amount),0)::int as billed, coalesce(sum(paid_amount),0)::int as paid, coalesce(sum(amount) filter (where status <> 'waived'),0)::int as due
     from fee_bills where site_id = $1 and period = $2`, [siteId, period],
  );
  const income = await sql.query(
    `select method, sum(amount)::int as total, count(*)::int as n from fee_payments
     where site_id = $1 and status = 'matched' and paid_on >= $2::date and paid_on < $3::date group by method order by method`, [siteId, period, next],
  );
  const expenses = await sql.query(
    `select id, spent_on::text as spent_on, category, amount, note from fee_expenses where site_id = $1 and spent_on >= $2::date and spent_on < $3::date order by spent_on`,
    [siteId, period, next],
  );
  // 欠費：到這個月為止所有未繳清的帳單
  const arrears = await sql.query(
    `select u.building, u.unit_no, count(*)::int as months, sum(b.amount - b.paid_amount)::int as owed, to_char(min(b.period),'YYYY-MM') as oldest
     from fee_bills b join units u on u.id = b.unit_id
     where b.site_id = $1 and b.status in ('unpaid','partial') and b.period <= $2::date
     group by u.id, u.building, u.unit_no order by owed desc, u.building, u.unit_no`, [siteId, period],
  );
  const incomeTotal = income.reduce((s, x) => s + x.total, 0);
  const expenseTotal = expenses.reduce((s, x) => s + x.amount, 0);
  return {
    site_name: site?.name ?? '', month: period.slice(0, 7),
    billed: bills.billed, collected_for_period: bills.paid, collection_rate: bills.due ? Math.round((bills.paid / bills.due) * 1000) / 10 : 0,
    income, income_total: incomeTotal, expenses, expense_total: expenseTotal, net: incomeTotal - expenseTotal,
    arrears: arrears.map((a) => ({ ...a, unit_text: unitLabel(a.building, a.unit_no) })),
    arrears_total: arrears.reduce((s, a) => s + a.owed, 0),
  };
}

/** LINE 輸入「管理費」：回覆本期金額與繳費方式（Reply 不計則數） */
export async function feeReply(deps: Deps, userId: string, siteId: string | null): Promise<string> {
  const { sql } = deps;
  const units = await sql.query(
    `select ur.unit_id, m.site_id, u.building, u.unit_no, u.virtual_account, s.name as site_name, r.payment_info
     from memberships m join unit_residents ur on ur.membership_id = m.id join units u on u.id = ur.unit_id join sites s on s.id = m.site_id
     join companies c on c.id = s.company_id left join fee_rules r on r.site_id = s.id
     where m.line_user_id = $1 and m.role = 'resident' and m.status = 'active' and ur.status = 'active' and ($2::uuid is null or m.site_id = $2)
       and 'fees' = any(${EFFECTIVE_MODULES_SQL})`,
    [userId, siteId],
  );
  const url = await residentUrl(deps, siteId);
  if (!units.length) return `查不到您綁定的住戶，或社區尚未開啟管理費功能。\n${url}?page=fees`;
  const parts: string[] = [];
  for (const u of units) {
    const bills = await sql.query(
      `select to_char(period,'YYYY-MM') as period, amount - paid_amount as remaining, due_date::text as due_date from fee_bills
       where unit_id = $1 and status in ('unpaid','partial') order by period`, [u.unit_id],
    );
    const head = `${u.site_name} ${unitLabel(u.building, u.unit_no)}`;
    if (!bills.length) parts.push(`${head}：目前沒有未繳的管理費 👍`);
    else {
      const total = bills.reduce((s, b) => s + Number(b.remaining), 0);
      parts.push(`${head} 未繳 ${total} 元\n${bills.map((b) => `・${b.period} ${b.remaining} 元（${b.due_date} 到期）`).join('\n')}`);
    }
    if (u.virtual_account) parts.push(`您的繳費虛擬帳號：${u.virtual_account}`);
    if (u.payment_info) parts.push(`繳費方式：${u.payment_info}`);
  }
  return `${parts.join('\n\n')}\n\n帳單明細、上傳轉帳證明：${url}?page=fees`.slice(0, 4900);
}

// =====================================================================
// 投票（意見調查，不代替區分所有權人會議決議）
// =====================================================================

export const VOTE_DISCLAIMER = '本投票為意見調查，不代替區分所有權人會議決議。';

function canRunVote(c: Caller, siteId: string) {
  return c.platform || isAdminOfSite(c, siteId)
    || c.memberships.some((m) => m.site_id === siteId && m.status === 'active' && (m.role === 'committee' || m.role === 'manager'));
}

async function tally(sql: Sql, vote: any) {
  const options: string[] = vote.options;
  const rows = await sql.query(
    `select vb.option_index, count(*)::int as units, coalesce(sum(u.area_ping),0)::float as area
     from vote_ballots vb join units u on u.id = vb.unit_id where vb.vote_id = $1 group by vb.option_index`, [vote.id],
  );
  const [all] = await sql.query(`select count(*)::int as units, coalesce(sum(area_ping),0)::float as area from units where site_id = $1`, [vote.site_id]);
  const results = options.map((label, i) => {
    const r = rows.find((x) => x.option_index === i);
    return { label, units: r?.units ?? 0, area: Math.round((r?.area ?? 0) * 100) / 100 };
  });
  const votedUnits = results.reduce((s, r) => s + r.units, 0);
  const votedArea = results.reduce((s, r) => s + r.area, 0);
  return {
    results: results.map((r) => ({
      ...r, pct: vote.weight_by === 'area' ? (votedArea ? Math.round((r.area / votedArea) * 1000) / 10 : 0) : (votedUnits ? Math.round((r.units / votedUnits) * 1000) / 10 : 0),
    })),
    voted_units: votedUnits, total_units: all.units, voted_area: Math.round(votedArea * 100) / 100, total_area: Math.round(all.area * 100) / 100,
  };
}

const voteActions: Record<string, Handler> = {
  /** 委員（或總幹事）發起；可選擇推播通知住戶（計則數） */
  async vote_create(deps, c, b) {
    const { sql, now } = deps;
    const siteId = requireSiteId(b);
    if (!canRunVote(c, siteId)) throw forbidden();
    await requireModule(sql, siteId, 'votes');
    const options = Array.isArray(b.options) ? b.options.map((o: unknown) => String(o ?? '').trim()).filter(Boolean) : [];
    if (options.length < 2 || options.length > 10) throw new AppError('bad_request', '選項需要 2～10 個');
    if (new Set(options).size !== options.length) throw new AppError('bad_request', '選項不能重複');
    if (options.some((o: string) => o.length > 50)) throw new AppError('bad_request', '選項太長');
    const closes = new Date(b.closes_at);
    if (isNaN(closes.getTime()) || closes <= now()) throw new AppError('bad_request', '截止時間要在現在之後');
    if (closes.getTime() > now().getTime() + 90 * 86_400_000) throw new AppError('bad_request', '截止時間最多 90 天後');
    const weightBy = b.weight_by === 'area' ? 'area' : 'unit';
    if (weightBy === 'area') {
      const [x] = await sql.query(`select count(*) filter (where area_ping is null)::int as n from units where site_id = $1`, [siteId]);
      if (x.n) throw new AppError('bad_request', `還有 ${x.n} 戶沒有坪數，不能依坪數計票`);
    }
    const creator = c.memberships.find((m) => m.site_id === siteId && m.status === 'active' && (m.role === 'committee' || m.role === 'manager'));
    const title = str(b.title, '題目', 100);
    const [v] = await sql.query(
      `insert into votes (site_id, title, description, options, weight_by, closes_at, created_by, created_at) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
      [siteId, title, optStr(b.description, 2000), JSON.stringify(options), weightBy, closes, creator?.id ?? null, now()],
    );
    let pushed = 0;
    if (b.notify) {
      const url = await residentUrl(deps, siteId);
      pushed = await sendMessages(deps, {
        siteId, kind: 'vote', refId: v.id, recipients: await siteResidentRecipients(sql, siteId),
        messages: [{ type: 'text', text: `🗳️ 社區意見調查：${title}\n截止：${closes.toLocaleString('zh-TW', { timeZone: deps.config.timeZone, hour12: false })}\n每戶一票，請點：${url}?page=votes&site=${siteId}\n（${VOTE_DISCLAIMER}）` }],
      });
    }
    return { id: v.id, pushed };
  },

  /** 住戶：看得到投票、本戶投了什麼；截止後才看得到結果。管理端隨時看得到結果 */
  async vote_list(deps, c, b) {
    const { sql, now } = deps;
    const siteId = requireSiteId(b);
    const staff = canRunVote(c, siteId);
    const units = await myActiveUnits(sql, c, siteId);
    if (!staff && !units.length) throw forbidden();
    await requireModule(sql, siteId, 'votes');
    const unitId = b.unit_id && units.some((u) => u.unit_id === b.unit_id) ? b.unit_id : null;
    const votes = await sql.query(
      `select id, site_id, title, description, options, weight_by, closes_at, created_at, cancelled_at from votes
       where site_id = $1 and ($2 or cancelled_at is null) order by (closes_at > $3) desc, closes_at desc limit 50`, [siteId, staff, now()],
    );
    const out = [];
    for (const v of votes) {
      const closed = new Date(v.closes_at) <= now() || !!v.cancelled_at;
      let mine = null;
      if (unitId) {
        const [bal] = await sql.query(
          `select vb.option_index, vb.created_at, m.display_name from vote_ballots vb join memberships m on m.id = vb.membership_id where vb.vote_id = $1 and vb.unit_id = $2`,
          [v.id, unitId],
        );
        mine = bal ?? null;
      }
      out.push({ ...v, closed, mine, ...(staff || closed ? await tally(sql, v) : {}) });
    }
    return { disclaimer: VOTE_DISCLAIMER, staff, votes: out };
  },

  /** 每戶一票：同戶多人綁定時第一個投的算數，不能改票 */
  async vote_cast({ sql, now }, c, b) {
    const [v] = await sql.query(`select * from votes where id = $1`, [uuid(b.vote_id, '投票')]);
    if (!v || v.cancelled_at) throw new AppError('not_found', '找不到這個投票');
    const unitId = uuid(b.unit_id, '戶別');
    const me = await requireResidentUnit(sql, c, unitId);
    if (me.site_id !== v.site_id) throw forbidden();
    await requireModule(sql, v.site_id, 'votes');
    if (new Date(v.closes_at) <= now()) throw new AppError('closed', '投票已截止');
    const idx = int(b.option_index, '選項', 0, v.options.length - 1);
    const rows = await sql.query(
      `insert into vote_ballots (vote_id, unit_id, option_index, membership_id, created_at) values ($1,$2,$3,$4,$5) on conflict do nothing returning vote_id`,
      [v.id, unitId, idx, me.membership_id, now()],
    );
    if (!rows.length) {
      const [x] = await sql.query(`select m.display_name from vote_ballots vb join memberships m on m.id = vb.membership_id where vb.vote_id = $1 and vb.unit_id = $2`, [v.id, unitId]);
      throw new AppError('already_voted', `本戶已由「${x?.display_name ?? '同戶住戶'}」投過票（每戶一票，以第一位為準）`);
    }
    return { ok: true };
  },

  /** 截止前取消（例如題目寫錯）；已投的票保留在資料庫但不再顯示給住戶 */
  async vote_cancel({ sql, now }, c, b) {
    const [v] = await sql.query(`select * from votes where id = $1`, [uuid(b.id, '投票')]);
    if (!v) throw new AppError('not_found', '找不到這個投票');
    if (!canRunVote(c, v.site_id)) throw forbidden();
    const rows = await sql.query(`update votes set cancelled_at = $2 where id = $1 and cancelled_at is null and closes_at > $2 returning id`, [v.id, now()]);
    if (!rows.length) throw new AppError('conflict', '已截止或已取消');
    return { ok: true };
  },
};

export const community3Actions: Record<string, Handler> = { ...feeActions, ...voteActions };
