// 呼叫者身分與權限檢查
// 三層：系統商（platform_admins）→ 客戶公司（guards.role='admin' 是公司主管）→ 社區（memberships）。
// 公司主管只能碰自己公司的社區；資料一律不得跨客戶公司讀寫。
import { AppError, forbidden, type Deps } from './deps.ts';
import { addDays, localInfo, zonedToUtc } from './community-logic.ts';

export interface ChannelCtx { id: string; company_id: string; site_id: string | null; kind: 'company' | 'community'; setup_status: string }

export interface Caller {
  lineUserId: string;
  platform: boolean;
  guard: { id: string; company_id: string; site_id: string | null; role: 'guard' | 'admin'; name: string } | null;
  memberships: { id: string; site_id: string; role: 'resident' | 'manager' | 'committee'; status: string; display_name: string }[];
  /** 公司主管：自己公司的所有社區 */
  adminSiteIds: string[];
  /** 保全櫃台可用的社區：主要派駐社區＋今天（台灣時間）有班的社區 */
  counterSiteIds: string[];
  /** 這次登入走哪個官方帳號的 LIFF（沒帶 liff_id 就是 null） */
  channel: ChannelCtx | null;
}

export async function loadCaller(deps: Pick<Deps, 'sql' | 'now' | 'config'>, lineUserId: string, channel: ChannelCtx | null = null): Promise<Caller> {
  const { sql } = deps;
  const [guard] = await sql.query(`select id, company_id, site_id, role, name from guards where line_user_id = $1 and active`, [lineUserId]);
  const memberships = await sql.query(`select id, site_id, role, status, display_name from memberships where line_user_id = $1`, [lineUserId]);
  const [pa] = await sql.query(`select 1 from platform_admins where line_user_id = $1`, [lineUserId]);
  let adminSiteIds: string[] = [];
  let counterSiteIds: string[] = [];
  if (guard) {
    if (guard.role === 'admin') {
      adminSiteIds = (await sql.query(`select id from sites where company_id = $1`, [guard.company_id])).map((r) => r.id);
    }
    const today = localInfo(deps.now(), deps.config.timeZone).date;
    const from = zonedToUtc(today, '00:00', deps.config.timeZone);
    const to = zonedToUtc(addDays(today, 1), '00:00', deps.config.timeZone);
    const shiftSites = await sql.query(
      `select distinct s.site_id from shifts s join sites st on st.id = s.site_id
       where s.guard_id = $1 and st.company_id = $2 and s.starts_at < $4 and s.ends_at > $3`,
      [guard.id, guard.company_id, from, to],
    );
    counterSiteIds = [...new Set([...(guard.site_id ? [guard.site_id] : []), ...shiftSites.map((r) => r.site_id)])];
  }
  return { lineUserId, platform: !!pa, guard: (guard as any) ?? null, memberships: memberships as any, adminSiteIds, counterSiteIds, channel };
}

/** 公司主管（範圍限自己公司） */
export const isAdmin = (c: Caller) => c.guard?.role === 'admin';
export const isAdminOfSite = (c: Caller, siteId: string) => isAdmin(c) && c.adminSiteIds.includes(siteId);

/** 總幹事、該社區所屬公司的主管、系統商（協助開通） */
export function requireManager(c: Caller, siteId: string) {
  if (c.platform || isAdminOfSite(c, siteId)) return;
  if (c.memberships.some((m) => m.site_id === siteId && m.role === 'manager' && m.status === 'active')) return;
  throw forbidden();
}

/** 可看社區管理資料（總幹事、委員、公司主管、系統商） */
export function requireStaff(c: Caller, siteId: string) {
  if (c.platform || isAdminOfSite(c, siteId)) return;
  if (c.memberships.some((m) => m.site_id === siteId && (m.role === 'manager' || m.role === 'committee') && m.status === 'active')) return;
  throw forbidden();
}

/** 保全櫃台：派駐該社區或今天在該社區有班的保全，或公司主管 */
export const isCounterOf = (c: Caller, siteId: string) => isAdminOfSite(c, siteId) || (!!c.guard && c.counterSiteIds.includes(siteId));
export function requireCounter(c: Caller, siteId: string) {
  if (!isCounterOf(c, siteId)) throw forbidden();
}

/** 公司主管，回傳公司 id */
export function requireAdmin(c: Caller): string {
  if (!isAdmin(c)) throw forbidden();
  return c.guard!.company_id;
}

export function requirePlatform(c: Caller) {
  if (!c.platform) throw forbidden();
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

/** 正式：呼叫 LINE verify API 驗證 ID Token。有指定 login channel 就只用它驗 */
export function lineVerifier(defaultChannelIds: string[]): Deps['verifyIdToken'] {
  return async (idToken, loginChannelId) => {
    for (const clientId of loginChannelId ? [loginChannelId] : defaultChannelIds) {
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
