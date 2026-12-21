// 社區模組純邏輯：不碰資料庫與網路，方便單元測試。
import type { LineMessage } from './deps.ts';

// ---------- 住戶 ----------

export const RELATIONS = ['owner', 'tenant', 'family'] as const;
export const RELATION_LABEL: Record<string, string> = { owner: '屋主', tenant: '租客', family: '家屬' };

export interface UnitCsvRow {
  building: string; floor: string | null; unit_no: string; area_ping: number | null;
  /** 沒有這個欄位時為 undefined（匯入時不改原值） */
  parking_spaces?: number; virtual_account?: string | null;
}

/**
 * 解析戶別 CSV。第一列為標題，欄位名稱可用中英文：
 * building/棟別、floor/樓層、unit_no/戶號、area_ping/坪數、parking_spaces/車位、virtual_account/虛擬帳號。戶號必填。
 */
export function parseUnitsCsv(text: string): { rows: UnitCsvRow[]; errors: string[] } {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim() !== '');
  const errors: string[] = [];
  if (lines.length === 0) return { rows: [], errors: ['檔案是空的'] };
  const alias: Record<string, keyof UnitCsvRow> = {
    building: 'building', '棟別': 'building', '棟': 'building',
    floor: 'floor', '樓層': 'floor', '樓': 'floor',
    unit_no: 'unit_no', '戶號': 'unit_no', unit: 'unit_no',
    area_ping: 'area_ping', '坪數': 'area_ping', area: 'area_ping',
    parking_spaces: 'parking_spaces', '車位': 'parking_spaces', '車位數': 'parking_spaces', parking: 'parking_spaces',
    virtual_account: 'virtual_account', '虛擬帳號': 'virtual_account',
  };
  const header = splitCsvLine(lines[0]).map((h) => alias[h.trim().toLowerCase()] ?? alias[h.trim()]);
  if (!header.includes('unit_no')) return { rows: [], errors: ['找不到「戶號」欄位（unit_no）'] };
  const rows: UnitCsvRow[] = [];
  const seen = new Set<string>();
  const seenVa = new Set<string>();
  lines.slice(1).forEach((line, i) => {
    const cells = splitCsvLine(line);
    const r: Record<string, string> = {};
    header.forEach((h, j) => { if (h) r[h] = (cells[j] ?? '').trim(); });
    const lineNo = i + 2;
    if (!r.unit_no) { errors.push(`第 ${lineNo} 列：戶號空白`); return; }
    let area: number | null = null;
    if (r.area_ping) {
      area = Number(r.area_ping);
      if (!Number.isFinite(area) || area < 0) { errors.push(`第 ${lineNo} 列：坪數「${r.area_ping}」不是數字`); return; }
    }
    const key = `${r.building ?? ''}|${r.unit_no}`;
    if (seen.has(key)) { errors.push(`第 ${lineNo} 列：${unitLabel(r.building ?? '', r.unit_no)} 重複`); return; }
    seen.add(key);
    const row: UnitCsvRow = { building: r.building ?? '', floor: r.floor || null, unit_no: r.unit_no, area_ping: area };
    if (header.includes('parking_spaces')) {
      const n = r.parking_spaces ? Number(r.parking_spaces) : 0;
      if (!Number.isInteger(n) || n < 0) { errors.push(`第 ${lineNo} 列：車位「${r.parking_spaces}」不是整數`); return; }
      row.parking_spaces = n;
    }
    if (header.includes('virtual_account')) {
      const va = (r.virtual_account ?? '').replace(/[\s-]/g, '');
      if (va && !/^\d{6,20}$/.test(va)) { errors.push(`第 ${lineNo} 列：虛擬帳號「${r.virtual_account}」格式錯誤`); return; }
      if (va && seenVa.has(va)) { errors.push(`第 ${lineNo} 列：虛擬帳號 ${va} 重複`); return; }
      if (va) seenVa.add(va);
      row.virtual_account = va || null;
    }
    rows.push(row);
  });
  return { rows, errors };
}

export function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

export function unitLabel(building: string, unitNo: string): string {
  return building ? `${building} ${unitNo}` : unitNo;
}

/** 社區代碼：4 碼大寫英數，排除易混淆字元 */
export function randomSiteCode(len = 4): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const a = new Uint32Array(len);
  crypto.getRandomValues(a);
  return [...a].map((x) => chars[x % chars.length]).join('');
}

/** 個資遮蔽：只留姓氏。王小明 → 王○○；John Smith → J. */
export function maskName(name: string | null | undefined): string {
  if (!name) return '';
  const n = name.trim();
  if (/^[\u3400-\u9fff]/.test(n)) return n[0] + '○'.repeat(Math.max(1, [...n].length - 1));
  return n[0].toUpperCase() + '.';
}

// ---------- 公告 ----------

export const NOTICE_CATEGORIES = ['general', 'outage', 'event', 'urgent'] as const;
export const NOTICE_CATEGORY_LABEL: Record<string, string> = { general: '一般', outage: '停水停電', event: '活動', urgent: '緊急' };
export const MAX_NOTICE_IMAGES = 4;

/** 只有緊急和停水停電主動推播 */
export function shouldPushNotice(category: string): boolean {
  return category === 'urgent' || category === 'outage';
}

export function isNoticeVisible(n: { publish_at: Date | string; expire_at: Date | string | null }, now: Date): boolean {
  if (new Date(n.publish_at) > now) return false;
  if (n.expire_at && new Date(n.expire_at) <= now) return false;
  return true;
}

/** LINE multicast 一次最多 500 人 */
export function chunk<T>(arr: T[], size = 500): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

// ---------- 包裹 ----------

export const PARCEL_KINDS = ['parcel', 'registered', 'cold', 'large', 'other'] as const;
export const PARCEL_KIND_LABEL: Record<string, string> = { parcel: '包裹', registered: '掛號', cold: '冷藏', large: '大型', other: '其他' };

/** 合併視窗：同一戶第一件登記後 5 分鐘內的件數合併成一則 */
export const PARCEL_MERGE_MINUTES = 5;
export const PARCEL_REMIND_DAYS = 3;
export const PARCEL_OVERDUE_DAYS = 7;

export interface PendingParcel { id: string; unit_id: string; kind: string; logged_at: Date | string }

/**
 * 找出這次 cron 要推播的戶：同一戶尚未通知的件數中，最早一件已登記滿 5 分鐘
 * 就整戶一起推（因此 5 分鐘內陸續登記的會合併）。冷藏件在登記當下就推，不走這裡。
 */
export function groupParcelsForNotify(pending: PendingParcel[], now: Date, mergeMinutes = PARCEL_MERGE_MINUTES): Map<string, string[]> {
  const byUnit = new Map<string, PendingParcel[]>();
  for (const p of pending) {
    if (!byUnit.has(p.unit_id)) byUnit.set(p.unit_id, []);
    byUnit.get(p.unit_id)!.push(p);
  }
  const due = new Map<string, string[]>();
  const cutoff = now.getTime() - mergeMinutes * 60_000;
  for (const [unit, ps] of byUnit) {
    const earliest = Math.min(...ps.map((p) => new Date(p.logged_at).getTime()));
    if (earliest <= cutoff) due.set(unit, ps.map((p) => p.id));
  }
  return due;
}

export function daysBetween(a: Date | string, b: Date): number {
  return (b.getTime() - new Date(a).getTime()) / 86_400_000;
}

/** 包裹通知 Flex Message：件數＋照片縮圖＋查看按鈕 */
export function parcelFlex(opts: { siteName: string; unitText: string; count: number; kinds: string[]; thumbUrl?: string; liffUrl: string; reminder?: boolean }): LineMessage {
  const title = opts.reminder ? '包裹尚未領取提醒' : '您有新的包裹';
  const kindsText = [...new Set(opts.kinds)].map((k) => PARCEL_KIND_LABEL[k] ?? k).join('、');
  const bubble: Record<string, unknown> = {
    type: 'bubble',
    body: {
      type: 'box', layout: 'vertical', spacing: 'sm',
      contents: [
        { type: 'text', text: title, weight: 'bold', size: 'lg' },
        { type: 'text', text: `${opts.siteName}｜${opts.unitText}`, size: 'sm', color: '#888888', wrap: true },
        { type: 'text', text: `待領 ${opts.count} 件（${kindsText}）`, size: 'md', wrap: true },
        ...(opts.kinds.includes('cold') ? [{ type: 'text', text: '含冷藏件，請儘快領取', size: 'sm', color: '#D0021B' }] : []),
      ],
    },
    footer: {
      type: 'box', layout: 'vertical',
      contents: [{ type: 'button', style: 'primary', action: { type: 'uri', label: '查看', uri: opts.liffUrl } }],
    },
  };
  if (opts.thumbUrl) bubble.hero = { type: 'image', url: opts.thumbUrl, size: 'full', aspectRatio: '20:13', aspectMode: 'cover' };
  return { type: 'flex', altText: `${title}：${opts.unitText} 待領 ${opts.count} 件`, contents: bubble };
}

export function noticeMessage(opts: { siteName: string; title: string; category: string; liffUrl: string }): LineMessage {
  const label = NOTICE_CATEGORY_LABEL[opts.category] ?? '';
  return {
    type: 'flex', altText: `【${label}】${opts.title}`,
    contents: {
      type: 'bubble',
      body: { type: 'box', layout: 'vertical', spacing: 'sm', contents: [
        { type: 'text', text: `【${label}公告】`, color: opts.category === 'urgent' ? '#D0021B' : '#E67E22', weight: 'bold' },
        { type: 'text', text: opts.title, weight: 'bold', size: 'lg', wrap: true },
        { type: 'text', text: opts.siteName, size: 'sm', color: '#888888' },
      ] },
      footer: { type: 'box', layout: 'vertical', contents: [
        { type: 'button', style: 'primary', action: { type: 'uri', label: '看公告', uri: opts.liffUrl } },
      ] },
    },
  };
}

// ---------- 領件 QR Code ----------

function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
  return b64url(new Uint8Array(sig)).slice(0, 22);
}

export const PICKUP_QR_MINUTES = 10;

/** 領件 QR：P.<unit_id>.<到期 unix 秒>.<簽章>，10 分鐘內有效 */
export async function makePickupToken(secret: string, unitId: string, now: Date): Promise<{ token: string; expires_at: string }> {
  const exp = Math.floor(now.getTime() / 1000) + PICKUP_QR_MINUTES * 60;
  const body = `P.${unitId}.${exp}`;
  return { token: `${body}.${await hmac(secret, body)}`, expires_at: new Date(exp * 1000).toISOString() };
}

export async function verifyPickupToken(secret: string, token: string, now: Date): Promise<string | null> {
  const m = /^P\.([0-9a-f-]{36})\.(\d+)\.([A-Za-z0-9_-]+)$/.exec(token.trim());
  if (!m) return null;
  const body = `P.${m[1]}.${m[2]}`;
  if ((await hmac(secret, body)) !== m[3]) return null;
  if (Number(m[2]) * 1000 < now.getTime()) return null;
  return m[1];
}

// ---------- 上傳 ----------

/** data:image/jpeg;base64,... → bytes。限制大小，避免塞爆 Storage */
export function decodeDataUrl(dataUrl: string, maxBytes = 3_000_000): { bytes: Uint8Array; contentType: string; ext: string } {
  const m = /^data:(image\/(jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m) throw new Error('圖片格式不正確（只接受 JPEG/PNG/WebP）');
  const bin = atob(m[3]);
  if (bin.length > maxBytes) throw new Error('圖片太大');
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { bytes, contentType: m[1], ext: m[2] === 'jpeg' ? 'jpg' : m[2] };
}

// ================= 第二階段 =================

// ---------- 時區 ----------

/** 某時區的本地日期、時間 → UTC Date（例：'2026-12-25','19:00','Asia/Taipei'） */
export function zonedToUtc(date: string, time: string, timeZone: string): Date {
  const [y, mo, d] = date.split('-').map(Number);
  const [h, mi] = time.split(':').map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const off = tzOffsetMinutes(new Date(guess), timeZone);
  const t = guess - off * 60_000;
  const off2 = tzOffsetMinutes(new Date(t), timeZone); // 夏令時間交界再修正一次
  return new Date(guess - off2 * 60_000);
}

export function tzOffsetMinutes(d: Date, timeZone: string): number {
  const f = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
  return Math.round((asUtc - Math.floor(d.getTime() / 60_000) * 60_000) / 60_000);
}

/** 本地日期字串、星期（0=日）、分鐘數 */
export function localInfo(d: Date, timeZone: string): { date: string; weekday: number; minutes: number } {
  const f = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' });
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday);
  return { date: `${p.year}-${p.month}-${p.day}`, weekday: wd, minutes: +p.hour * 60 + +p.minute };
}

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** 該時間所在的本地月份第一天 'YYYY-MM-01' */
export function monthKey(d: Date, timeZone: string): string {
  return localInfo(d, timeZone).date.slice(0, 8) + '01';
}

/** 該時間所在本地週（週一開始）的 [起, 迄) UTC */
export function weekRange(d: Date, timeZone: string): [Date, Date] {
  const { date, weekday } = localInfo(d, timeZone);
  const monday = addDays(date, -((weekday + 6) % 7));
  return [zonedToUtc(monday, '00:00', timeZone), zonedToUtc(addDays(monday, 7), '00:00', timeZone)];
}

// ---------- 公設 ----------

export interface OpenRule { weekday: number; start: string; end: string }
export interface FacilityRules { open_rules: OpenRule[]; slot_minutes: number }

const toMin = (t: string) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
const fromMin = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

export function validateOpenRules(rules: unknown): OpenRule[] {
  if (!Array.isArray(rules) || rules.length === 0) throw new Error('請設定開放時段');
  return rules.map((r: any) => {
    const ok = Number.isInteger(r?.weekday) && r.weekday >= 0 && r.weekday <= 6 && /^\d{2}:\d{2}$/.test(r?.start) && /^\d{2}:\d{2}$/.test(r?.end) && toMin(r.start) < toMin(r.end);
    if (!ok) throw new Error('開放時段格式錯誤');
    return { weekday: r.weekday, start: r.start, end: r.end };
  });
}

/** 某本地日期的所有時段 */
export function slotsForDate(f: FacilityRules, date: string, timeZone: string): { start: Date; end: Date; label: string }[] {
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  const out: { start: Date; end: Date; label: string }[] = [];
  for (const r of f.open_rules.filter((x) => x.weekday === weekday)) {
    for (let m = toMin(r.start); m + f.slot_minutes <= toMin(r.end); m += f.slot_minutes) {
      out.push({ start: zonedToUtc(date, fromMin(m), timeZone), end: zonedToUtc(date, fromMin(m + f.slot_minutes), timeZone), label: `${fromMin(m)}-${fromMin(m + f.slot_minutes)}` });
    }
  }
  return out.sort((a, b) => a.start.getTime() - b.start.getTime());
}

/** 開始時間是否是一個合法時段 */
export function findSlot(f: FacilityRules, start: Date, timeZone: string): { start: Date; end: Date } | null {
  const { date } = localInfo(start, timeZone);
  return slotsForDate(f, date, timeZone).find((s) => s.start.getTime() === start.getTime()) ?? null;
}

// ---------- 訪客 ----------

export const VISITOR_WINDOW_HOURS = 4;

export function randomToken(bytes = 18): string {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  let s = '';
  for (const b of a) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** 預約訪客 QR：預計到訪時間 ±4 小時內有效 */
export function visitorWindowOk(expectedAt: Date | string | null, now: Date): boolean {
  if (!expectedAt) return false;
  return Math.abs(now.getTime() - new Date(expectedAt).getTime()) <= VISITOR_WINDOW_HOURS * 3_600_000;
}

// ---------- 報修 ----------

export const REPAIR_CATEGORIES = ['plumbing_electric', 'elevator', 'access', 'cleaning', 'other'] as const;
export const REPAIR_CATEGORY_LABEL: Record<string, string> = { plumbing_electric: '水電', elevator: '電梯', access: '門禁', cleaning: '清潔', other: '其他' };
export const REPAIR_STATUS_LABEL: Record<string, string> = {
  received: '已受理', assigned: '已派工', in_progress: '處理中', await_confirm: '待住戶確認', closed: '結案', rejected: '不受理',
};
export const REPAIR_AUTO_CLOSE_DAYS = 7;
export const REPAIR_OVERDUE_DAYS = 7;

/** 總幹事可做的狀態變更（派工另有動作，需處理委員核准） */
const MANAGER_TRANSITIONS: Record<string, string[]> = {
  received: ['rejected'],
  assigned: ['in_progress', 'rejected'],
  in_progress: ['await_confirm', 'assigned'],
  await_confirm: ['in_progress', 'closed'],
};

export function canManagerMove(from: string, to: string): boolean {
  return (MANAGER_TRANSITIONS[from] ?? []).includes(to);
}

export function needsCommittee(estimatedCost: number | null, threshold: number): boolean {
  return estimatedCost !== null && estimatedCost > threshold;
}
