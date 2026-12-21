// 排班基礎動作（保全、劃休、班表、案場、帳號邀請）
import { AppError, type Deps } from './deps.ts';
import { type Caller, requireAdmin, requireSiteId } from './auth.ts';
import { EFFECTIVE_MODULES_SQL, licenseOf, requireCompanyModule } from './util.ts';
import { siteChannel } from './channels.ts';
import { evaluateBindAttempt, randomDigits } from './logic.ts';
import { randomSiteCode } from './community-logic.ts';
import { syncRichMenu } from './richmenu.ts';

type Handler = (deps: Deps, caller: Caller, body: any) => Promise<unknown>;

const str = (v: unknown, name: string, max = 200): string => {
  if (typeof v !== 'string' || v.trim() === '') throw new AppError('bad_request', `缺少${name}`);
  if (v.length > max) throw new AppError('bad_request', `${name}太長`);
  return v.trim();
};
const optStr = (v: unknown, max = 500): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim().slice(0, max) : null);
const isDate = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);

/** 社區必須屬於這家客戶公司，回傳 siteId */
async function ownSite(deps: Pick<Deps, 'sql'>, companyId: string, siteId: string): Promise<string> {
  const [s] = await deps.sql.query(`select id from sites where id = $1 and company_id = $2`, [siteId, companyId]);
  if (!s) throw new AppError('forbidden', '沒有權限', 403);
  return s.id;
}

/** 建保全（公司主管或系統商建客戶公司第一位主管時共用） */
export async function createGuard(deps: Pick<Deps, 'sql'>, companyId: string, b: any) {
  const role = b.role === 'admin' ? 'admin' : 'guard';
  try {
    const [row] = await deps.sql.query(
      `insert into guards (company_id, employee_no, name, phone, role, site_id, bind_code) values ($1,$2,$3,$4,$5,$6,$7) returning id, employee_no, bind_code`,
      [companyId, str(b.employee_no, '員工編號', 50), str(b.name, '姓名', 50), optStr(b.phone, 30), role, b.site_id || null, randomDigits(6)],
    );
    return row;
  } catch (e) {
    if (String(e).includes('guards_company_employee_no_key')) throw new AppError('conflict', '員工編號重複');
    throw e;
  }
}

export const scheduleActions: Record<string, Handler> = {
  /** 登入後第一個呼叫：回傳我有哪些身分 */
  async me({ sql }, c) {
    const ids = [...new Set([...c.counterSiteIds, ...c.adminSiteIds, ...c.memberships.map((m) => m.site_id)])];
    // modules 是兩層開關的交集：客戶公司買了、社區也開了
    const sites = await sql.query(
      `select s.id, s.name, s.code, s.company_id, ${EFFECTIVE_MODULES_SQL} as modules from sites s join companies c on c.id = s.company_id
       where s.id = any($1::uuid[]) order by s.name`,
      [ids],
    );
    const [company] = c.guard ? await sql.query(`select id, name, modules, active from companies where id = $1`, [c.guard.company_id]) : [null];
    // 官方帳號額度到 80% 的提醒（給總幹事與公司主管看）
    const staffSites = sites.filter((s) => c.adminSiteIds.includes(s.id) || c.memberships.some((m) => m.site_id === s.id && m.role === 'manager' && m.status === 'active'));
    const quota_alerts = [];
    for (const st of staffSites) {
      const ch = await siteChannel(sql, st.id);
      const u = ch?.usage;
      if (u?.limit && u.used / u.limit >= 0.8) quota_alerts.push({ site_id: st.id, site_name: st.name, used: u.used, limit: u.limit });
    }
    return {
      line_user_id: c.lineUserId, platform: c.platform, guard: c.guard, company, memberships: c.memberships, sites,
      counter_site_ids: c.counterSiteIds, channel: c.channel, quota_alerts,
    };
  },

  /** 保全用員工編號＋綁定碼綁定 LINE */
  async guard_bind(deps, c, b) {
    const { sql, now } = deps;
    const employeeNo = str(b.employee_no, '員工編號', 50);
    const code = str(b.bind_code, '綁定碼', 20);
    const res = await sql.tx(async (tx) => {
      // 員工編號是公司內唯一：從公司帳號的 LIFF 進來就限定那家公司；否則必須全系統唯一才綁得到
      const company = c.channel?.kind === 'company' ? c.channel.company_id : null;
      const rows = await tx.query(`select * from guards where employee_no = $1 and active and ($2::uuid is null or company_id = $2) for update`, [employeeNo, company]);
      if (rows.length > 1) throw new AppError('ambiguous', '請從公司的 LINE 官方帳號開啟保全頁再綁定');
      const [g] = rows;
      if (!g) throw new AppError('not_found', '查無此員工編號');
      if (g.line_user_id && g.line_user_id !== c.lineUserId) throw new AppError('conflict', '此員工編號已綁定其他 LINE 帳號，請洽主管');
      const r = evaluateBindAttempt({ fail_count: g.bind_fail_count, locked_until: g.bind_locked_until && new Date(g.bind_locked_until) }, g.bind_code === code, now());
      if (r.result === 'ok') {
        await tx.query(`update guards set line_user_id = $2, bind_fail_count = 0, bind_locked_until = null where id = $1`, [g.id, c.lineUserId]);
      } else {
        await tx.query(`update guards set bind_fail_count = $2, bind_locked_until = $3 where id = $1`, [g.id, r.fail_count, r.locked_until]);
      }
      return r;
    });
    if (res.result === 'locked') throw new AppError('locked', '錯誤次數過多，請 30 分鐘後再試');
    if (res.result === 'wrong') throw new AppError('wrong_code', `綁定碼錯誤，還可以試 ${res.remaining} 次`);
    await syncRichMenu(deps, c.lineUserId);
    return { ok: true };
  },

  async my_shifts({ sql }, c, b) {
    if (!c.guard) throw new AppError('forbidden', '請先綁定員工編號', 403);
    await requireCompanyModule(sql, c.guard.company_id, 'schedule');
    const from = isDate(b.from) ? b.from : '1970-01-01';
    const to = isDate(b.to) ? b.to : '2999-12-31';
    return sql.query(
      `select s.id, s.starts_at, s.ends_at, s.note, st.name as site_name from shifts s join sites st on st.id = s.site_id
       where s.guard_id = $1 and s.starts_at >= $2::date and s.starts_at < ($3::date + 1) order by s.starts_at`,
      [c.guard.id, from, to],
    );
  },

  async leave_request({ sql }, c, b) {
    if (!c.guard) throw new AppError('forbidden', '請先綁定員工編號', 403);
    await requireCompanyModule(sql, c.guard.company_id, 'schedule');
    if (!isDate(b.day)) throw new AppError('bad_request', '日期格式錯誤');
    const [row] = await sql.query(
      `insert into leave_requests (guard_id, day, reason) values ($1, $2, $3)
       on conflict (guard_id, day) do update set status = 'requested', reason = excluded.reason
         where leave_requests.status in ('cancelled','rejected')
       returning id, day, status`,
      [c.guard.id, b.day, optStr(b.reason)],
    );
    if (!row) throw new AppError('conflict', '這天已經劃休了');
    return row;
  },

  async leave_cancel({ sql }, c, b) {
    if (!c.guard) throw new AppError('forbidden', '請先綁定員工編號', 403);
    const rows = await sql.query(`update leave_requests set status = 'cancelled' where id = $1 and guard_id = $2 and status = 'requested' returning id`, [b.id, c.guard.id]);
    if (!rows.length) throw new AppError('not_found', '找不到可取消的劃休');
    return { ok: true };
  },

  async my_leaves({ sql }, c) {
    if (!c.guard) throw new AppError('forbidden', '請先綁定員工編號', 403);
    await requireCompanyModule(sql, c.guard.company_id, 'schedule');
    return sql.query(`select id, day, reason, status from leave_requests where guard_id = $1 order by day desc limit 60`, [c.guard.id]);
  },

  // ----- 公司主管 -----

  async site_list({ sql }, c) {
    const companyId = requireAdmin(c);
    return sql.query(
      `select s.id, s.name, s.address, s.code, s.modules, ${EFFECTIVE_MODULES_SQL} as effective_modules, c.modules as company_modules
       from sites s join companies c on c.id = s.company_id where s.company_id = $1 order by s.name`,
      [companyId],
    );
  },

  async site_create({ sql }, c, b) {
    const companyId = requireAdmin(c);
    for (let i = 0; i < 5; i++) {
      try {
        const [row] = await sql.query(
          `insert into sites (company_id, name, address, code, modules) values ($1, $2, $3, $4, $5) returning id, name, code, modules`,
          [companyId, str(b.name, '案場名稱'), optStr(b.address), randomSiteCode(), ['schedule', 'residents', 'notices', 'parcels']],
        );
        return row;
      } catch (e) {
        if (!String(e).includes('sites_code_key')) throw e;
      }
    }
    throw new Error('產生社區代碼失敗');
  },

  /** 公司主管在已購買範圍內開關社區細項 */
  async site_update_modules({ sql }, c, b) {
    const companyId = requireAdmin(c);
    const siteId = requireSiteId(b);
    const [co] = await sql.query(`select c.modules from sites s join companies c on c.id = s.company_id where s.id = $1 and s.company_id = $2`, [siteId, companyId]);
    if (!co) throw new AppError('forbidden', '沒有權限', 403);
    const allowed = ['schedule', 'residents', 'notices', 'parcels', 'visitors', 'facilities', 'repairs', 'fees', 'votes'];
    const asked = Array.isArray(b.modules) ? b.modules.filter((m: unknown) => allowed.includes(m as string)) : [];
    const denied = asked.filter((m: string) => !co.modules.includes(licenseOf(m)));
    if (denied.length) throw new AppError('module_off', '貴公司尚未購買社區管理模組，請洽系統商', 403);
    await sql.query(`update sites set modules = $2 where id = $1`, [siteId, asked]);
    return { ok: true };
  },

  async guard_list({ sql }, c) {
    const companyId = requireAdmin(c);
    return sql.query(
      `select g.id, g.employee_no, g.name, g.phone, g.role, g.site_id, g.active, g.bind_code, (g.line_user_id is not null) as bound, s.name as site_name
       from guards g left join sites s on s.id = g.site_id where g.company_id = $1 order by g.employee_no`,
      [companyId],
    );
  },

  async guard_create(deps, c, b) {
    const companyId = requireAdmin(c);
    return createGuard(deps, companyId, { ...b, site_id: b.site_id ? await ownSite(deps, companyId, b.site_id) : null });
  },

  async guard_update(deps, c, b) {
    const companyId = requireAdmin(c);
    const siteId = b.site_id ? await ownSite(deps, companyId, b.site_id) : null;
    const [g] = await deps.sql.query(
      `update guards set site_id = $2, active = $3, phone = $4 where id = $1 and company_id = $5 returning line_user_id`,
      [b.id, siteId, b.active !== false, optStr(b.phone, 30), companyId],
    );
    if (!g) throw new AppError('not_found', '找不到保全');
    if (g.line_user_id) await syncRichMenu(deps, g.line_user_id);
    return { ok: true };
  },

  async shift_create(deps, c, b) {
    const companyId = requireAdmin(c);
    await requireCompanyModule(deps.sql, companyId, 'schedule');
    const siteId = await ownSite(deps, companyId, requireSiteId(b));
    if (b.guard_id) {
      const [g] = await deps.sql.query(`select 1 from guards where id = $1 and company_id = $2`, [b.guard_id, companyId]);
      if (!g) throw new AppError('forbidden', '沒有權限', 403);
    }
    const [row] = await deps.sql.query(
      `insert into shifts (site_id, guard_id, starts_at, ends_at, note) values ($1,$2,$3,$4,$5) returning id`,
      [siteId, b.guard_id || null, b.starts_at, b.ends_at, optStr(b.note)],
    );
    return row;
  },

  async shift_list(deps, c, b) {
    const companyId = requireAdmin(c);
    const { sql } = deps;
    await ownSite(deps, companyId, requireSiteId(b));
    return sql.query(
      `select s.id, s.starts_at, s.ends_at, s.note, s.guard_id, g.name as guard_name from shifts s left join guards g on g.id = s.guard_id
       where s.site_id = $1 and s.starts_at >= $2::date and s.starts_at < ($3::date + 1) order by s.starts_at`,
      [requireSiteId(b), isDate(b.from) ? b.from : '1970-01-01', isDate(b.to) ? b.to : '2999-12-31'],
    );
  },

  async leave_list({ sql }, c) {
    const companyId = requireAdmin(c);
    return sql.query(
      `select l.id, l.day, l.reason, l.status, g.name as guard_name, g.employee_no from leave_requests l join guards g on g.id = l.guard_id
       where l.status in ('requested','approved') and g.company_id = $1 order by l.day`,
      [companyId],
    );
  },

  async leave_decide({ sql }, c, b) {
    const companyId = requireAdmin(c);
    const rows = await sql.query(
      `update leave_requests l set status = $2 from guards g where l.id = $1 and l.status = 'requested' and g.id = l.guard_id and g.company_id = $3 returning l.id`,
      [b.id, b.approve ? 'approved' : 'rejected', companyId],
    );
    if (!rows.length) throw new AppError('not_found', '找不到待審劃休');
    return { ok: true };
  },

  /** 公司主管建立總幹事／委員邀請碼，有效 7 天 */
  async staff_invite_create(deps, c, b) {
    const { sql, now } = deps;
    const siteId = requireSiteId(b);
    if (!c.platform) await ownSite(deps, requireAdmin(c), siteId);
    const role = b.role === 'committee' ? 'committee' : 'manager';
    const code = randomSiteCode(8);
    await sql.query(
      `insert into staff_invites (code, site_id, role, display_name, expires_at) values ($1,$2,$3,$4,$5)`,
      [code, siteId, role, str(b.display_name, '姓名', 50), new Date(now().getTime() + 7 * 86_400_000)],
    );
    return { code };
  },

  /** 總幹事／委員在 LINE 裡輸入邀請碼完成綁定 */
  async staff_invite_accept(deps, c, b) {
    const { sql, now } = deps;
    const code = str(b.code, '邀請碼', 20).toUpperCase();
    await sql.tx(async (tx) => {
      const [inv] = await tx.query(`select * from staff_invites where code = $1 for update`, [code]);
      if (!inv || inv.used_at || new Date(inv.expires_at) < now()) throw new AppError('not_found', '邀請碼無效或已過期');
      const [m] = await tx.query(
        `insert into memberships (line_user_id, site_id, role, display_name, status) values ($1,$2,$3,$4,'active')
         on conflict (line_user_id, site_id, role) do update set status = 'active', display_name = excluded.display_name returning id`,
        [c.lineUserId, inv.site_id, inv.role, inv.display_name],
      );
      await tx.query(`update staff_invites set used_by = $2, used_at = $3 where code = $1`, [code, m.id, now()]);
    });
    await syncRichMenu(deps, c.lineUserId);
    return { ok: true };
  },
};
