// 第三階段純邏輯：管理費計算、銀行對帳 CSV 解析與配對、匯出 CSV。不碰資料庫，方便單元測試。
import { splitCsvLine, unitLabel } from './community-logic.ts';

export const FEE_DUE_REMIND_DAYS = 3;   // 到期前 3 天提醒
export const FEE_OVERDUE_REMIND_DAYS = 7; // 逾期 7 天再提醒一次
export const BILL_STATUS_LABEL: Record<string, string> = { unpaid: '未繳', partial: '部分繳', paid: '已繳', waived: '免繳' };
export const PAY_METHOD_LABEL: Record<string, string> = { transfer: '轉帳', cash: '現金', cvs: '超商', other: '其他' };

export interface FeeRule { method: 'per_ping' | 'fixed'; unit_price: number; parking_fee: number; due_day: number }
export interface FeeUnit { area_ping: number | string | null; parking_spaces: number }

/** 一戶一個月的管理費；按坪計但沒有坪數時回 null（不開單，後台提醒補坪數） */
export function billAmount(rule: FeeRule, u: FeeUnit): number | null {
  let base: number;
  if (rule.method === 'per_ping') {
    if (u.area_ping === null || u.area_ping === undefined || u.area_ping === '') return null;
    base = Math.round(Number(u.area_ping) * rule.unit_price);
  } else base = rule.unit_price;
  return base + rule.parking_fee * (u.parking_spaces || 0);
}

/** 'YYYY-MM-01' + 繳費日 → 'YYYY-MM-DD' */
export function dueDateFor(period: string, dueDay: number): string {
  return `${period.slice(0, 8)}${String(Math.min(Math.max(dueDay, 1), 28)).padStart(2, '0')}`;
}

/** 'YYYY-MM' 或 'YYYY-MM-DD' → 'YYYY-MM-01' */
export function toPeriod(v: string): string | null {
  const m = /^(\d{4})-(\d{2})/.exec(v ?? '');
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) return null;
  return `${m[1]}-${m[2]}-01`;
}

export function nextPeriod(period: string): string {
  const [y, m] = period.split('-').map(Number);
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
}

// ---------- 銀行對帳 CSV ----------

/** 欄位對應：值是 CSV 標題列的欄名 */
export interface BankCsvMapping { date: string; amount: string; ref?: string; account?: string; memo?: string }
export interface BankRow { line: number; paid_on: string; amount: number; ref: string; account: string | null; memo: string }

const GUESS: Record<keyof BankCsvMapping, string[]> = {
  date: ['交易日期', '入帳日期', '帳務日期', '日期', 'date'],
  amount: ['存入金額', '存入', '收入金額', '轉入金額', '金額', 'amount', 'credit'],
  ref: ['交易序號', '流水號', '序號', '交易編號', 'ref'],
  account: ['虛擬帳號', '轉出帳號', '對方帳號', '帳號', 'account'],
  memo: ['備註', '附言', '摘要', '說明', 'memo'],
};

/** 依常見銀行欄名猜對應（總幹事可在畫面上改） */
export function guessMapping(headers: string[]): Partial<BankCsvMapping> {
  const out: Partial<BankCsvMapping> = {};
  const used = new Set<string>();
  for (const k of Object.keys(GUESS) as (keyof BankCsvMapping)[]) {
    for (const name of GUESS[k]) {
      const h = headers.find((x) => !used.has(x) && x.trim().toLowerCase() === name.toLowerCase())
        ?? headers.find((x) => !used.has(x) && x.includes(name));
      if (h) { out[k] = h; used.add(h); break; }
    }
  }
  return out;
}

/** 金額：去掉逗號、NT$、空白；負數或空白回 null */
export function parseAmount(s: string | undefined): number | null {
  const t = String(s ?? '').replace(/[,\s]|NT\$|\$|元/g, '');
  if (!t) return null;
  const n = Number(t);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n);
}

/** 日期：2026/12/05、2026-12-05、20261205、民國 115/12/05、1151205 → '2026-12-05' */
export function parseBankDate(s: string | undefined): string | null {
  const t = String(s ?? '').trim().split(/\s/)[0];
  let y: number, m: number, d: number;
  let r = /^(\d{2,4})[\/.\-年](\d{1,2})[\/.\-月](\d{1,2})日?$/.exec(t);
  if (r) [y, m, d] = [Number(r[1]), Number(r[2]), Number(r[3])];
  else if ((r = /^(\d{4})(\d{2})(\d{2})$/.exec(t))) [y, m, d] = [Number(r[1]), Number(r[2]), Number(r[3])];
  else if ((r = /^(\d{3})(\d{2})(\d{2})$/.exec(t))) [y, m, d] = [Number(r[1]), Number(r[2]), Number(r[3])];
  else return null;
  if (y < 1911) y += 1911; // 民國年
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return dt.toISOString().slice(0, 10);
}

/** 取 CSV 的標題列（銀行檔常有前言，找第一個至少 3 個非空欄的列） */
export function csvHeaders(text: string): { headers: string[]; sample: string[][] } {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim() !== '');
  const i = lines.findIndex((l) => splitCsvLine(l).filter((c) => c.trim()).length >= 3);
  if (i < 0) return { headers: [], sample: [] };
  return { headers: splitCsvLine(lines[i]).map((h) => h.trim()), sample: lines.slice(i + 1, i + 6).map((l) => splitCsvLine(l).map((c) => c.trim())) };
}

/**
 * 解析銀行明細。只取存入（金額 > 0）的列。沒有流水號欄位時用「日期｜金額｜帳號｜備註｜同檔第幾筆」當作流水號，
 * 同一個檔案重複匯入也不會重複入帳。
 */
export function parseBankCsv(text: string, map: BankCsvMapping): { rows: BankRow[]; errors: string[]; skipped: number } {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const errors: string[] = [];
  const hi = lines.findIndex((l) => { const c = splitCsvLine(l).map((x) => x.trim()); return c.includes(map.date) && c.includes(map.amount); });
  if (hi < 0) return { rows: [], errors: [`找不到標題列（需要「${map.date}」與「${map.amount}」欄）`], skipped: 0 };
  const header = splitCsvLine(lines[hi]).map((h) => h.trim());
  const col = (name?: string) => (name ? header.indexOf(name) : -1);
  const ci = { date: col(map.date), amount: col(map.amount), ref: col(map.ref), account: col(map.account), memo: col(map.memo) };
  const rows: BankRow[] = [];
  const seen = new Map<string, number>();
  let skipped = 0;
  for (let i = hi + 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const c = splitCsvLine(lines[i]).map((x) => x.trim());
    const amount = parseAmount(c[ci.amount]);
    if (amount === null) { skipped++; continue; } // 提款、空白、合計列
    const paid_on = parseBankDate(c[ci.date]);
    if (!paid_on) { errors.push(`第 ${i + 1} 列：日期「${c[ci.date] ?? ''}」看不懂`); continue; }
    const account = ci.account >= 0 ? (c[ci.account] || '').replace(/[\s-]/g, '') || null : null;
    const memo = ci.memo >= 0 ? c[ci.memo] || '' : '';
    let ref = ci.ref >= 0 ? c[ci.ref] || '' : '';
    if (!ref) {
      const base = `auto:${paid_on}|${amount}|${account ?? ''}|${memo}`;
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      ref = `${base}|${n}`;
    }
    rows.push({ line: i + 1, paid_on, amount, ref: ref.slice(0, 200), account, memo: memo.slice(0, 200) });
  }
  return { rows, errors, skipped };
}

const norm = (s: string) => s.replace(/[\s　]/g, '').toUpperCase();

/**
 * 從銀行備註找戶號：前後不能接英數字或「-」（避免 3F-1 誤配到 13F-1）。
 * 備註有寫棟別時以棟別區分；沒寫棟別時，戶號在社區裡只有一戶才算。找到剛好一戶才配。
 */
export function findUnitInMemo<T extends { id: string; building: string; unit_no: string }>(memo: string, units: T[]): T | null {
  const m = norm(memo);
  if (!m) return null;
  const bounded = (needle: string) => {
    let from = 0, idx: number;
    while ((idx = m.indexOf(needle, from)) >= 0) {
      const before = m[idx - 1] ?? '', after = m[idx + needle.length] ?? '';
      if (!/[0-9A-Z\-]/.test(before) && !/[0-9A-Z\-]/.test(after)) return true;
      from = idx + 1;
    }
    return false;
  };
  const byNo = units.filter((u) => norm(u.unit_no) && (bounded(norm(u.unit_no)) || (u.building && bounded(norm(u.building) + norm(u.unit_no)))));
  // 有寫棟別的優先；沒寫棟別時，戶號在社區裡只有一戶才算
  const strong = byNo.filter((u) => !u.building || m.includes(norm(u.building)));
  if (strong.length === 1) return strong[0];
  return byNo.length === 1 ? byNo[0] : null;
}

export interface OpenBill { id: string; period: string; amount: number; paid_amount: number }

/**
 * 從某戶未繳清的帳單挑一張：先找未繳餘額剛好等於金額的（最舊的），
 * allowPartial 時再退而求其次挑最舊一張餘額大於金額的（部分付款，留餘額）。
 */
export function pickBill(bills: OpenBill[], amount: number, allowPartial: boolean): OpenBill | null {
  const sorted = [...bills].sort((a, b) => String(a.period).localeCompare(String(b.period)));
  const exact = sorted.find((b) => b.amount - b.paid_amount === amount);
  if (exact) return exact;
  if (!allowPartial) return null;
  return sorted.find((b) => b.amount - b.paid_amount > amount) ?? null;
}

// ---------- 匯出 ----------

/** 產生 Excel 打得開的 CSV（UTF-8 BOM） */
export function toCsv(rows: (string | number | null | undefined)[][]): string {
  const cell = (v: unknown) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return '\uFEFF' + rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

export { unitLabel };
