// 排班基礎動作（保全、劃休、班表、案場、帳號邀請）
import { AppError, type Deps } from './deps.ts';
import { type Caller, isAdmin, requireAdmin, requireSiteId } from './auth.ts';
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

export const scheduleActions: Record<string, Handler> = {
  /** 登入後第一個呼叫：回傳我有哪些身分 */
  async me({ sql }, c) {
    const sites = await sql.query(
      `select id, name, code, modules from sites where id = any($1::uuid[]) or $2 order by name`,
      [[...new Set([...(c.guard?.site_id ? [c.guard.site_id] : []), ...c.memberships.map((m) => m.site_id)])], isAdmin(c)],
    );
    return { line_user_id: c.lineUserId, guard: c.guard, memberships: c.memberships, sites };
  },

  /** 保全用員工編號＋綁定碼綁定 LINE */
  async guard_bind(deps, c, b) {
    const { sql, now } = deps;
    const employeeNo = str(b.employee_no, '員工編號', 50);
    const code = str(b.bind_code, '綁定碼', 20);
    const res = await sql.tx(async (tx) => {
      const [g] = await tx.query(`select * from guards where employee_no = $1 and active for update`, [employeeNo]);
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
    return sql.query(`select id, day, reason, status from leave_requests where guard_id = $1 order by day desc limit 60`, [c.guard.id]);
  },

  // ----- 公司主管 -----

  async site_list({ sql }, c) {
    requireAdmin(c);
    return sql.query(`select id, name, address, code, modules from sites order by name`);
  },

  async site_create({ sql }, c, b) {
    requireAdmin(c);
    for (let i = 0; i < 5; i++) {
      try {
        const [row] = await sql.query(
          `insert into sites (name, address, code, modules) values ($1, $2, $3, $4) returning id, name, code, modules`,
          [str(b.name, '案場名稱'), optStr(b.address), randomSiteCode(), ['schedule', 'residents', 'notices', 'parcels']],
        );
        return row;
      } catch (e) {
        if (!String(e).includes('sites_code_key')) throw e;
      }
    }
    throw new Error('產生社區代碼失敗');
  },

  async site_update_modules({ sql }, c, b) {
    requireAdmin(c);
    const allowed = ['schedule', 'residents', 'notices', 'parcels', 'visitors', 'facilities', 'repairs', 'fees', 'votes'];
    const mods = Array.isArray(b.modules) ? b.modules.filter((m: unknown) => allowed.includes(m as string)) : [];
    await sql.query(`update sites set modules = $2 where id = $1`, [requireSiteId(b), mods]);
    return { ok: true };
  },

  async guard_list({ sql }, c) {
    requireAdmin(c);
    return sql.query(
      `select g.id, g.employee_no, g.name, g.phone, g.role, g.site_id, g.active, g.bind_code, (g.line_user_id is not null) as bound, s.name as site_name
       from guards g left join sites s on s.id = g.site_id order by g.employee_no`,
    );
  },

  async guard_create(deps, c, b) {
    requireAdmin(c);
    const role = b.role === 'admin' ? 'admin' : 'guard';
    try {
      const [row] = await deps.sql.query(
        `insert into guards (employee_no, name, phone, role, site_id, bind_code) values ($1,$2,$3,$4,$5,$6) returning id, employee_no, bind_code`,
        [str(b.employee_no, '員工編號', 50), str(b.name, '姓名', 50), optStr(b.phone, 30), role, b.site_id || null, randomDigits(6)],
      );
      return row;
    } catch (e) {
      if (String(e).includes('guards_employee_no_key')) throw new AppError('conflict', '員工編號重複');
      throw e;
    }
  },

  async guard_update(deps, c, b) {
    requireAdmin(c);
    const [g] = await deps.sql.query(
      `update guards set site_id = $2, active = $3, phone = $4 where id = $1 returning line_user_id`,
      [b.id, b.site_id || null, b.active !== false, optStr(b.phone, 30)],
    );
    if (!g) throw new AppError('not_found', '找不到保全');
    if (g.line_user_id) await syncRichMenu(deps, g.line_user_id);
    return { ok: true };
  },

  async shift_create({ sql }, c, b) {
    requireAdmin(c);
    const [row] = await sql.query(
      `insert into shifts (site_id, guard_id, starts_at, ends_at, note) values ($1,$2,$3,$4,$5) returning id`,
      [requireSiteId(b), b.guard_id || null, b.starts_at, b.ends_at, optStr(b.note)],
    );
    return row;
  },

  async shift_list({ sql }, c, b) {
    requireAdmin(c);
    return sql.query(
      `select s.id, s.starts_at, s.ends_at, s.note, s.guard_id, g.name as guard_name from shifts s left join guards g on g.id = s.guard_id
       where s.site_id = $1 and s.starts_at >= $2::date and s.starts_at < ($3::date + 1) order by s.starts_at`,
      [requireSiteId(b), isDate(b.from) ? b.from : '1970-01-01', isDate(b.to) ? b.to : '2999-12-31'],
    );
  },

  async leave_list({ sql }, c) {
    requireAdmin(c);
    return sql.query(
      `select l.id, l.day, l.reason, l.status, g.name as guard_name, g.employee_no from leave_requests l join guards g on g.id = l.guard_id
       where l.status in ('requested','approved') order by l.day`,
    );
  },

  async leave_decide({ sql }, c, b) {
    requireAdmin(c);
    const rows = await sql.query(`update leave_requests set status = $2 where id = $1 and status = 'requested' returning id`, [b.id, b.approve ? 'approved' : 'rejected']);
    if (!rows.length) throw new AppError('not_found', '找不到待審劃休');
    return { ok: true };
  },

  /** 公司主管建立總幹事／委員邀請碼，有效 7 天 */
  async staff_invite_create({ sql, now }, c, b) {
    requireAdmin(c);
    const role = b.role === 'committee' ? 'committee' : 'manager';
    const code = randomSiteCode(8);
    await sql.query(
      `insert into staff_invites (code, site_id, role, display_name, expires_at) values ($1,$2,$3,$4,$5)`,
      [code, requireSiteId(b), role, str(b.display_name, '姓名', 50), new Date(now().getTime() + 7 * 86_400_000)],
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
