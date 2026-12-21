// 呼叫者身分與權限檢查
import { AppError, forbidden, type Deps, type Sql } from './deps.ts';

export interface Caller {
  lineUserId: string;
  guard: { id: string; site_id: string | null; role: 'guard' | 'admin'; name: string } | null;
  memberships: { id: string; site_id: string; role: 'resident' | 'manager' | 'committee'; status: string; display_name: string }[];
}

export async function loadCaller(sql: Sql, lineUserId: string): Promise<Caller> {
  const [guard] = await sql.query(`select id, site_id, role, name from guards where line_user_id = $1 and active`, [lineUserId]);
  const memberships = await sql.query(`select id, site_id, role, status, display_name from memberships where line_user_id = $1`, [lineUserId]);
  return { lineUserId, guard: (guard as any) ?? null, memberships: memberships as any };
}

export const isAdmin = (c: Caller) => c.guard?.role === 'admin';

/** 總幹事（或公司主管）可管理該社區 */
export function requireManager(c: Caller, siteId: string) {
  if (isAdmin(c)) return;
  if (c.memberships.some((m) => m.site_id === siteId && m.role === 'manager' && m.status === 'active')) return;
  throw forbidden();
}

/** 可看社區管理資料（總幹事、委員、公司主管） */
export function requireStaff(c: Caller, siteId: string) {
  if (isAdmin(c)) return;
  if (c.memberships.some((m) => m.site_id === siteId && (m.role === 'manager' || m.role === 'committee') && m.status === 'active')) return;
  throw forbidden();
}

/** 保全櫃台：派駐該社區的保全，或公司主管 */
export function requireCounter(c: Caller, siteId: string) {
  if (isAdmin(c)) return;
  if (c.guard && c.guard.site_id === siteId) return;
  throw forbidden();
}

export function requireAdmin(c: Caller) {
  if (!isAdmin(c)) throw forbidden();
}

export function requireSiteId(body: any): string {
  const id = body?.site_id;
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) throw new AppError('bad_request', '缺少 site_id');
  return id;
}

/** 開發與測試用的假 token：dev:<lineUserId>（只有 DEV_AUTH=1 時才接受） */
export function devVerifier(): Deps['verifyIdToken'] {
  return async (t) => {
    if (typeof t === 'string' && t.startsWith('dev:') && t.length > 4) return t.slice(4);
    throw new AppError('unauthorized', '請重新登入 LINE', 401);
  };
}

/** 正式：呼叫 LINE verify API 驗證 ID Token */
export function lineVerifier(channelIds: string[]): Deps['verifyIdToken'] {
  return async (idToken) => {
    for (const clientId of channelIds) {
      const res = await fetch('https://api.line.me/oauth2/v2.1/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ id_token: idToken, client_id: clientId }),
      });
      if (res.ok) {
        const j = await res.json();
        if (typeof j.sub === 'string') return j.sub;
      }
    }
    throw new AppError('unauthorized', '請重新登入 LINE', 401);
  };
}
