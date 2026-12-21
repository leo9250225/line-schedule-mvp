// 排班純邏輯（不碰資料庫）

/** 字串 → SHA-256 十六進位 */
export async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export interface LotteryEntry { id: string; weight: number }

/**
 * 可驗證的加權抽籤：以公開種子（例如截止時間＋公設 id）對每個參加者算
 * key = u^(1/weight)，u 取自 sha256(seed:id)，取 key 最大的前 n 名。
 * 任何人拿同樣的種子與名單都能重算出同樣結果。
 */
export async function weightedDraw(seed: string, entries: LotteryEntry[], n: number): Promise<string[]> {
  const keyed: { id: string; key: number }[] = [];
  for (const e of entries) {
    if (!(e.weight > 0)) continue;
    const h = await sha256Hex(`${seed}:${e.id}`);
    const u = (parseInt(h.slice(0, 13), 16) + 1) / (2 ** 52 + 2); // (0,1)
    keyed.push({ id: e.id, key: Math.log(u) / e.weight });
  }
  keyed.sort((a, b) => b.key - a.key || (a.id < b.id ? -1 : 1));
  return keyed.slice(0, n).map((k) => k.id);
}

/** 6 位數字碼 */
export function randomDigits(len = 6): string {
  const a = new Uint32Array(len);
  crypto.getRandomValues(a);
  return [...a].map((x) => String(x % 10)).join('');
}

/** 綁定碼錯誤上限與鎖定時間 */
export const BIND_MAX_FAILS = 5;
export const BIND_LOCK_MINUTES = 30;

export interface BindState { fail_count: number; locked_until: Date | null }

/** 判斷綁定碼嘗試結果，回傳新的錯誤次數與鎖定時間 */
export function evaluateBindAttempt(state: BindState, ok: boolean, now: Date):
  { result: 'locked' | 'ok' | 'wrong'; fail_count: number; locked_until: Date | null; remaining: number } {
  if (state.locked_until && state.locked_until > now) {
    return { result: 'locked', fail_count: state.fail_count, locked_until: state.locked_until, remaining: 0 };
  }
  if (ok) return { result: 'ok', fail_count: 0, locked_until: null, remaining: BIND_MAX_FAILS };
  const fails = state.fail_count + 1;
  if (fails >= BIND_MAX_FAILS) {
    return { result: 'locked', fail_count: 0, locked_until: new Date(now.getTime() + BIND_LOCK_MINUTES * 60_000), remaining: 0 };
  }
  return { result: 'wrong', fail_count: fails, locked_until: null, remaining: BIND_MAX_FAILS - fails };
}

/** 某時區的本地日期 YYYY-MM-DD 與小時 */
export function localParts(d: Date, timeZone: string): { date: string; hour: number; day: number } {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), day: Number(p.day) };
}
