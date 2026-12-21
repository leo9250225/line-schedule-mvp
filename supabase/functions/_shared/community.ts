// 社區管理第一階段動作：住戶綁定、戶別、公告、包裹
import { AppError, forbidden, type Deps, type Sql } from './deps.ts';
import { type Caller, isAdmin, requireCounter, requireManager, requireSiteId, requireStaff } from './auth.ts';
import { evaluateBindAttempt, randomDigits } from './logic.ts';
import {
  decodeDataUrl, isNoticeVisible, makePickupToken, maskName, MAX_NOTICE_IMAGES, NOTICE_CATEGORIES, noticeMessage,
  PARCEL_KINDS, PARCEL_OVERDUE_DAYS, parcelFlex, parseUnitsCsv, RELATION_LABEL, RELATIONS, shouldPushNotice, unitLabel, verifyPickupToken,
} from './community-logic.ts';
import { sendMessages, siteManagerRecipients, siteResidentRecipients, unitRecipients } from './notify.ts';
import { syncRichMenu } from './richmenu.ts';

type Handler = (deps: Deps, caller: Caller, body: any) => Promise<unknown>;

const str = (v: unknown, name: string, max = 200): string => {
  if (typeof v !== 'string' || v.trim() === '') throw new AppError('bad_request', `缺少${name}`);
  if (v.length > max) throw new AppError('bad_request', `${name}太長`);
  return v.trim();
};
const optStr = (v: unknown, max = 500): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim().slice(0, max) : null);
const uuid = (v: unknown, name = 'id'): string => {
  if (typeof v !== 'string' || !/^[0-9a-f-]{36}$/.test(v)) throw new AppError('bad_request', `缺少${name}`);
  return v;
};
const uuids = (v: unknown, name: string): string[] => {
  if (!Array.isArray(v) || v.length === 0) throw new AppError('bad_request', `缺少${name}`);
  return v.map((x) => uuid(x, name));
};
const optDate = (v: unknown): Date | null => {
  if (v === null || v === undefined || v === '') return null;
  const d = new Date(v as string);
  if (isNaN(d.getTime())) throw new AppError('bad_request', '時間格式錯誤');
  return d;
};

async function requireModule(sql: Sql, siteId: string, mod: string) {
  const [s] = await sql.query(`select modules from sites where id = $1`, [siteId]);
  if (!s) throw new AppError('not_found', '找不到社區');
  if (!s.modules.includes(mod)) throw new AppError('module_off', '這個社區尚未開啟此功能');
}

/** 呼叫者在某社區「已核准」的戶（住戶身分） */
async function myActiveUnits(sql: Sql, c: Caller, siteId?: string): Promise<{ unit_id: string; site_id: string; membership_id: string }[]> {
  return sql.query(
    `select ur.unit_id, m.site_id, m.id as membership_id from memberships m join unit_residents ur on ur.membership_id = m.id
     where m.line_user_id = $1 and m.role = 'resident' and m.status = 'active' and ur.status = 'active' and ($2::uuid is null or m.site_id = $2)`,
    [c.lineUserId, siteId ?? null],
  );
}

async function unitSite(sql: Sql, unitId: string): Promise<any> {
  const [u] = await sql.query(`select u.*, s.name as site_name from units u join sites s on s.id = u.site_id where u.id = $1`, [unitId]);
  if (!u) throw new AppError('not_found', '找不到戶別');
  return u;
}

async function signed(deps: Deps, path: string | null, sec = 600): Promise<string | null> {
  return path ? deps.storage.signedUrl(path, sec) : null;
}

async function uploadImage(deps: Deps, dataUrl: string, path: (ext: string) => string): Promise<string> {
  let img;
  try { img = decodeDataUrl(dataUrl); } catch (e) { throw new AppError('bad_image', (e as Error).message); }
  const p = path(img.ext);
  await deps.storage.upload(p, img.bytes, img.contentType);
  return p;
}

/** 推播新件／冷藏件通知給該戶 */
async function pushParcelNotice(deps: Deps, unitId: string, parcelIds: string[], reminder = false) {
  const { sql, config } = deps;
  const u = await unitSite(sql, unitId);
  const ps = await sql.query(`select id, kind, photo_path from parcels where id = any($1::uuid[]) order by logged_at`, [parcelIds]);
  const [{ n }] = await sql.query(`select count(*)::int as n from parcels where unit_id = $1 and status = 'waiting'`, [unitId]);
  const thumb = ps.find((p) => p.photo_path)?.photo_path ?? null;
  const msg = parcelFlex({
    siteName: u.site_name, unitText: unitLabel(u.building, u.unit_no), count: Math.max(n, ps.length),
    kinds: ps.map((p) => p.kind), thumbUrl: (await signed(deps, thumb, 7 * 86400)) ?? undefined,
    liffUrl: `${config.residentLiffUrl}?page=parcels&site=${u.site_id}`, reminder,
  });
  await sendMessages(deps, { siteId: u.site_id, kind: 'parcel', refId: parcelIds[0], recipients: await unitRecipients(sql, [unitId]), messages: [msg] });
}

/** 推播一則公告給全社區住戶（只推一次） */
export async function pushNotice(deps: Deps, noticeId: string): Promise<boolean> {
  const { sql, now, config } = deps;
  const [n] = await sql.query(
    `update notices set pushed_at = $2 where id = $1 and pushed_at is null returning id, site_id, title, category`, [noticeId, now()],
  );
  if (!n) return false; // 已推過
  const [s] = await sql.query(`select name from sites where id = $1`, [n.site_id]);
  await sendMessages(deps, {
    siteId: n.site_id, kind: 'notice', refId: n.id, recipients: await siteResidentRecipients(sql, n.site_id),
    messages: [noticeMessage({ siteName: s.name, title: n.title, category: n.category, liffUrl: `${config.residentLiffUrl}?page=notice&id=${n.id}` })],
  });
  return true;
}

/** 核准／拒絕住戶（總幹事或同戶主要住戶），網頁與 LINE 按鈕共用 */
export async function decideMember(deps: Deps, c: Caller, unitId: string, membershipId: string, approve: boolean) {
  const { sql } = deps;
  const u = await unitSite(sql, unitId);
  const isManager = isAdmin(c) || c.memberships.some((m) => m.site_id === u.site_id && m.role === 'manager' && m.status === 'active');
  if (!isManager) {
    const [p] = await sql.query(
      `select 1 from unit_residents ur join memberships m on m.id = ur.membership_id
       where ur.unit_id = $1 and ur.is_primary and ur.status = 'active' and m.status = 'active' and m.line_user_id = $2`,
      [unitId, c.lineUserId],
    );
    if (!p) throw forbidden();
  }
  const target = await sql.tx(async (tx) => {
    const [ur] = await tx.query(
      `select ur.*, m.line_user_id, m.display_name from unit_residents ur join memberships m on m.id = ur.membership_id
       where ur.unit_id = $1 and ur.membership_id = $2 for update of ur`,
      [unitId, membershipId],
    );
    if (!ur || ur.status !== 'pending') throw new AppError('not_found', '這筆申請已處理過');
    if (approve) {
      const [hasPrimary] = await tx.query(`select 1 from unit_residents where unit_id = $1 and is_primary and status = 'active'`, [unitId]);
      await tx.query(`update unit_residents set status = 'active', is_primary = $3 where unit_id = $1 and membership_id = $2`, [unitId, membershipId, !hasPrimary]);
      await tx.query(`update memberships set status = 'active' where id = $1`, [membershipId]);
      await tx.query(`update units set status = 'occupied' where id = $1`, [unitId]);
    } else {
      await tx.query(`delete from unit_residents where unit_id = $1 and membership_id = $2`, [unitId, membershipId]);
      await tx.query(
        `update memberships set status = 'inactive' where id = $1 and not exists (select 1 from unit_residents where membership_id = $1 and status = 'active')`,
        [membershipId],
      );
    }
    return ur;
  });
  const text = approve
    ? `歡迎加入 ${u.site_name}（${unitLabel(u.building, u.unit_no)}）！之後公告、包裹通知都會在這裡。`
    : `您申請綁定 ${u.site_name}（${unitLabel(u.building, u.unit_no)}）未通過，如有疑問請洽管理中心。`;
  await sendMessages(deps, { siteId: u.site_id, kind: 'member', refId: membershipId, recipients: [{ membership_id: membershipId, line_user_id: target.line_user_id }], messages: [{ type: 'text', text }] });
  await syncRichMenu(deps, target.line_user_id);
  return { ok: true };
}

export const communityActions: Record<string, Handler> = {
  // ================= 住戶 =================

  /** 住戶頁開啟時呼叫：回傳我在各社區的住戶綁定狀態 */
  async resident_me({ sql }, c) {
    const rows = await sql.query(
      `select m.id as membership_id, m.site_id, s.name as site_name, s.modules, m.display_name, m.status as membership_status,
              ur.unit_id, u.building, u.unit_no, ur.relation, ur.is_primary, ur.status
       from memberships m join sites s on s.id = m.site_id
       left join unit_residents ur on ur.membership_id = m.id
       left join units u on u.id = ur.unit_id
       where m.line_user_id = $1 and m.role = 'resident' order by s.name, u.unit_no`,
      [c.lineUserId],
    );
    const units = rows.filter((r) => r.unit_id).map((r) => ({ ...r, unit_text: unitLabel(r.building, r.unit_no) }));
    const active = units.filter((r) => r.status === 'active' && r.membership_status === 'active');
    // 曾經綁定、但已遷出或被移除 → 請重新綁定
    const state = active.length ? 'active' : units.some((r) => r.status === 'pending') ? 'pending' : rows.length ? 'rebind' : 'unbound';
    return { state, units };
  },

  /** 住戶輸入社區代碼＋戶號＋驗證碼綁定 */
  async resident_bind(deps, c, b) {
    const { sql, now } = deps;
    const code = str(b.site_code, '社區代碼', 20).toUpperCase();
    const unitNo = str(b.unit_no, '戶號', 30);
    const building = typeof b.building === 'string' ? b.building.trim() : '';
    const bindCode = str(b.bind_code, '驗證碼', 10);
    const name = str(b.display_name, '稱呼', 30);
    const relation = RELATIONS.includes(b.relation) ? b.relation : 'family';
    const [site] = await sql.query(`select id, name, modules from sites where code = $1`, [code]);
    if (!site || !site.modules.includes('residents')) throw new AppError('not_found', '查無此社區代碼');

    const out = await sql.tx(async (tx) => {
      const [u] = await tx.query(`select * from units where site_id = $1 and building = $2 and unit_no = $3 for update`, [site.id, building, unitNo]);
      if (!u) throw new AppError('not_found', '查無此戶號');
      const r = evaluateBindAttempt({ fail_count: u.bind_fail_count, locked_until: u.bind_locked_until && new Date(u.bind_locked_until) }, u.bind_code === bindCode, now());
      if (r.result !== 'ok') {
        await tx.query(`update units set bind_fail_count = $2, bind_locked_until = $3 where id = $1`, [u.id, r.fail_count, r.locked_until]);
        return { r };
      }
      await tx.query(`update units set bind_fail_count = 0, bind_locked_until = null where id = $1`, [u.id]);
      const [m] = await tx.query(
        `insert into memberships (line_user_id, site_id, role, display_name, phone) values ($1,$2,'resident',$3,$4)
         on conflict (line_user_id, site_id, role) do update set display_name = excluded.display_name, phone = coalesce(excluded.phone, memberships.phone),
           status = case when memberships.status = 'inactive' then 'pending' else memberships.status end
         returning id`,
        [c.lineUserId, site.id, name, optStr(b.phone, 30)],
      );
      const [existing] = await tx.query(`select status from unit_residents where unit_id = $1 and membership_id = $2`, [u.id, m.id]);
      if (existing?.status === 'active') return { r, already: true, unit: u, membershipId: m.id };
      await tx.query(
        `insert into unit_residents (unit_id, membership_id, relation, status) values ($1,$2,$3,'pending')
         on conflict (unit_id, membership_id) do update set relation = excluded.relation`,
        [u.id, m.id, relation],
      );
      const [primary] = await tx.query(
        `select m.id as membership_id, m.line_user_id from unit_residents ur join memberships m on m.id = ur.membership_id
         where ur.unit_id = $1 and ur.is_primary and ur.status = 'active' and m.status = 'active' limit 1`,
        [u.id],
      );
      return { r, unit: u, membershipId: m.id, primary };
    });

    if (out.r.result === 'locked') throw new AppError('locked', '驗證碼錯誤次數過多，請 30 分鐘後再試');
    if (out.r.result === 'wrong') throw new AppError('wrong_code', `驗證碼錯誤，還可以試 ${out.r.remaining} 次`);
    if ((out as any).already) return { status: 'active' };

    // 有主要住戶 → 問主要住戶；沒有 → 問總幹事
    const u = out.unit;
    const label = `${site.name} ${unitLabel(u.building, u.unit_no)}`;
    const ask = {
      type: 'template', altText: `${name} 申請綁定 ${label}`,
      template: {
        type: 'confirm', text: `${name}（${RELATION_LABEL[relation]}）申請綁定 ${label}，同意嗎？`.slice(0, 240),
        actions: [
          { type: 'postback', label: '同意', data: `act=member&u=${u.id}&m=${out.membershipId}&ok=1`, displayText: '同意' },
          { type: 'postback', label: '拒絕', data: `act=member&u=${u.id}&m=${out.membershipId}&ok=0`, displayText: '拒絕' },
        ],
      },
    };
    const recipients = out.primary ? [out.primary] : await siteManagerRecipients(sql, site.id);
    await sendMessages(deps, { siteId: site.id, kind: 'member', refId: out.membershipId, recipients, messages: [ask] });
    return { status: 'pending', approver: out.primary ? 'primary' : 'manager' };
  },

  /** 待審核住戶（總幹事看全社區；主要住戶看自己那戶） */
  async member_pending_list({ sql }, c, b) {
    const siteId = requireSiteId(b);
    const isManager = isAdmin(c) || c.memberships.some((m) => m.site_id === siteId && m.role === 'manager' && m.status === 'active');
    return sql.query(
      `select ur.unit_id, ur.membership_id, ur.relation, ur.created_at, m.display_name, m.phone, u.building, u.unit_no
       from unit_residents ur join memberships m on m.id = ur.membership_id join units u on u.id = ur.unit_id
       where u.site_id = $1 and ur.status = 'pending'
         and ($2 or ur.unit_id in (select ur2.unit_id from unit_residents ur2 join memberships m2 on m2.id = ur2.membership_id
                                   where m2.line_user_id = $3 and ur2.is_primary and ur2.status = 'active' and m2.status = 'active'))
       order by ur.created_at`,
      [siteId, isManager, c.lineUserId],
    );
  },

  async member_decide(deps, c, b) {
    return decideMember(deps, c, uuid(b.unit_id, '戶別'), uuid(b.membership_id, '住戶'), !!b.approve);
  },

  /** 總幹事移除某戶的單一住戶 */
  async member_remove(deps, c, b) {
    const unitId = uuid(b.unit_id, '戶別');
    const u = await unitSite(deps.sql, unitId);
    requireManager(c, u.site_id);
    const [m] = await deps.sql.query(`select line_user_id from memberships where id = $1`, [uuid(b.membership_id, '住戶')]);
    await deps.sql.tx(async (tx) => {
      await tx.query(`delete from unit_residents where unit_id = $1 and membership_id = $2`, [unitId, b.membership_id]);
      await tx.query(`update memberships set status = 'inactive' where id = $1 and not exists (select 1 from unit_residents where membership_id = $1)`, [b.membership_id]);
    });
    if (m) await syncRichMenu(deps, m.line_user_id);
    return { ok: true };
  },

  // ================= 戶別 =================

  async unit_list({ sql, now }, c, b) {
    const siteId = requireSiteId(b);
    requireManager(c, siteId);
    const units = await sql.query(
      `select id, building, floor, unit_no, area_ping, bind_code, status, coalesce(bind_locked_until > $2, false) as locked from units where site_id = $1
       order by building, unit_no`, [siteId, now()],
    );
    const residents = await sql.query(
      `select ur.unit_id, ur.membership_id, ur.relation, ur.is_primary, ur.status, m.display_name, m.phone
       from unit_residents ur join memberships m on m.id = ur.membership_id join units u on u.id = ur.unit_id where u.site_id = $1`, [siteId],
    );
    return units.map((u) => ({ ...u, residents: residents.filter((r) => r.unit_id === u.id) }));
  },

  /** 保全櫃台選戶號用：只有戶號，不含住戶個資 */
  async unit_options({ sql }, c, b) {
    const siteId = requireSiteId(b);
    requireCounter(c, siteId);
    return sql.query(`select id, building, unit_no from units where site_id = $1 order by building, unit_no`, [siteId]);
  },

  async unit_import_csv({ sql }, c, b) {
    const siteId = requireSiteId(b);
    requireManager(c, siteId);
    const { rows, errors } = parseUnitsCsv(String(b.csv ?? ''));
    if (errors.length) return { created: 0, updated: 0, errors };
    let created = 0, updated = 0;
    await sql.tx(async (tx) => {
      for (const r of rows) {
        const [x] = await tx.query(
          `insert into units (site_id, building, floor, unit_no, area_ping, bind_code) values ($1,$2,$3,$4,$5,$6)
           on conflict (site_id, building, unit_no) do update set floor = excluded.floor, area_ping = excluded.area_ping
           returning (xmax = 0) as inserted`,
          [siteId, r.building, r.floor, r.unit_no, r.area_ping, randomDigits(6)],
        );
        if (x.inserted) created++; else updated++;
      }
    });
    return { created, updated, errors: [] };
  },

  /** 遷出：該戶所有住戶綁定失效、驗證碼重發 */
  async unit_move_out(deps, c, b) {
    const { sql } = deps;
    const unitId = uuid(b.unit_id, '戶別');
    const u = await unitSite(sql, unitId);
    requireManager(c, u.site_id);
    const affected = await sql.tx(async (tx) => {
      const ms = await tx.query(
        `delete from unit_residents ur using memberships m where ur.membership_id = m.id and ur.unit_id = $1 returning m.id, m.line_user_id`, [unitId],
      );
      for (const m of ms) {
        await tx.query(`update memberships set status = 'inactive' where id = $1 and not exists (select 1 from unit_residents where membership_id = $1)`, [m.id]);
      }
      await tx.query(`update units set bind_code = $2, bind_fail_count = 0, bind_locked_until = null, status = 'vacant' where id = $1`, [unitId, randomDigits(6)]);
      return ms;
    });
    for (const m of affected) await syncRichMenu(deps, m.line_user_id);
    const [nu] = await sql.query(`select bind_code from units where id = $1`, [unitId]);
    return { removed: affected.length, bind_code: nu.bind_code };
  },

  async unit_regen_code({ sql }, c, b) {
    const unitId = uuid(b.unit_id, '戶別');
    const u = await unitSite(sql, unitId);
    requireManager(c, u.site_id);
    const code = randomDigits(6);
    await sql.query(`update units set bind_code = $2, bind_fail_count = 0, bind_locked_until = null where id = $1`, [unitId, code]);
    return { bind_code: code };
  },

  /** 列印「LINE 綁定通知單」用的資料 */
  async bind_sheet({ sql, config }, c, b) {
    const siteId = requireSiteId(b);
    requireManager(c, siteId);
    const [s] = await sql.query(`select name, code from sites where id = $1`, [siteId]);
    const ids: string[] | null = Array.isArray(b.unit_ids) && b.unit_ids.length ? b.unit_ids : null;
    const units = await sql.query(
      `select id, building, unit_no, bind_code from units where site_id = $1 and ($2::uuid[] is null or id = any($2)) order by building, unit_no`,
      [siteId, ids],
    );
    return {
      site_name: s.name, site_code: s.code,
      sheets: units.map((u) => ({
        unit_text: unitLabel(u.building, u.unit_no), bind_code: u.bind_code,
        url: `${config.residentLiffUrl}?page=bind&code=${encodeURIComponent(s.code)}&b=${encodeURIComponent(u.building)}&u=${encodeURIComponent(u.unit_no)}`,
      })),
    };
  },

  // ================= 公告 =================

  /** 住戶與保全看的公告欄：只顯示上架中的 */
  async notice_list(deps, c, b) {
    const { sql, now } = deps;
    const siteId = requireSiteId(b);
    const units = await myActiveUnits(sql, c, siteId);
    const staff = isAdmin(c) || c.memberships.some((m) => m.site_id === siteId && m.status === 'active' && m.role !== 'resident') || c.guard?.site_id === siteId;
    if (!units.length && !staff) throw forbidden();
    await requireModule(sql, siteId, 'notices');
    const rows = await sql.query(
      `select n.id, n.title, n.category, n.pinned, n.publish_at, n.expire_at, left(n.body, 80) as excerpt,
              exists(select 1 from notice_reads r where r.notice_id = n.id and r.unit_id = any($3::uuid[])) as read
       from notices n where n.site_id = $1 and n.publish_at <= $2 and (n.expire_at is null or n.expire_at > $2)
       order by n.pinned desc, n.publish_at desc limit 100`,
      [siteId, now(), units.map((u) => u.unit_id)],
    );
    return rows;
  },

  /** 公告詳情：住戶打開就記錄已讀（以戶為單位） */
  async notice_get(deps, c, b) {
    const { sql, now } = deps;
    const [n] = await sql.query(`select * from notices where id = $1`, [uuid(b.id)]);
    if (!n) throw new AppError('not_found', '找不到公告');
    const units = await myActiveUnits(sql, c, n.site_id);
    const staff = isAdmin(c) || c.memberships.some((m) => m.site_id === n.site_id && m.status === 'active' && m.role !== 'resident') || c.guard?.site_id === n.site_id;
    if (!units.length && !staff) throw forbidden();
    if (!staff && !isNoticeVisible(n, now())) throw new AppError('not_found', '公告已下架');
    for (const u of units) {
      await sql.query(`insert into notice_reads (notice_id, unit_id, read_at) values ($1,$2,$3) on conflict do nothing`, [n.id, u.unit_id, now()]);
    }
    const images = await Promise.all(n.image_paths.map((p: string) => deps.storage.signedUrl(p, 600)));
    return { id: n.id, site_id: n.site_id, title: n.title, body: n.body, category: n.category, pinned: n.pinned, publish_at: n.publish_at, expire_at: n.expire_at, images };
  },

  /** 後台公告列表（含未上架、已下架）＋已讀戶數／總戶數 */
  async notice_admin_list({ sql }, c, b) {
    const siteId = requireSiteId(b);
    requireStaff(c, siteId);
    return sql.query(
      `select n.id, n.title, n.category, n.pinned, n.publish_at, n.expire_at, n.pushed_at, n.body, cardinality(n.image_paths) as image_count,
              (select count(*)::int from notice_reads r where r.notice_id = n.id) as read_units,
              (select count(*)::int from units u where u.site_id = n.site_id and u.status = 'occupied') as total_units
       from notices n where n.site_id = $1 order by n.publish_at desc limit 200`,
      [siteId],
    );
  },

  async notice_create(deps, c, b) {
    const { sql, now } = deps;
    const siteId = requireSiteId(b);
    requireManager(c, siteId);
    await requireModule(sql, siteId, 'notices');
    const category = NOTICE_CATEGORIES.includes(b.category) ? b.category : 'general';
    const images: string[] = Array.isArray(b.images) ? b.images : [];
    if (images.length > MAX_NOTICE_IMAGES) throw new AppError('bad_request', `附圖最多 ${MAX_NOTICE_IMAGES} 張`);
    const publishAt = optDate(b.publish_at) ?? now();
    const expireAt = optDate(b.expire_at);
    if (expireAt && expireAt <= publishAt) throw new AppError('bad_request', '下架時間要晚於發布時間');
    const author = c.memberships.find((m) => m.site_id === siteId && m.role === 'manager' && m.status === 'active')?.id ?? null;
    const [n] = await sql.query(
      `insert into notices (site_id, title, body, category, pinned, publish_at, expire_at, created_by) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
      [siteId, str(b.title, '標題', 100), str(b.body, '內文', 5000), category, !!b.pinned, publishAt, expireAt, author],
    );
    if (images.length) {
      const paths: string[] = [];
      for (let i = 0; i < images.length; i++) paths.push(await uploadImage(deps, images[i], (ext) => `${siteId}/notices/${n.id}-${i + 1}.${ext}`));
      await sql.query(`update notices set image_paths = $2 where id = $1`, [n.id, paths]);
    }
    let pushed = false;
    if (shouldPushNotice(category) && publishAt <= now()) pushed = await pushNotice(deps, n.id);
    return { id: n.id, pushed };
  },

  async notice_update(deps, c, b) {
    const { sql } = deps;
    const [n] = await sql.query(`select * from notices where id = $1`, [uuid(b.id)]);
    if (!n) throw new AppError('not_found', '找不到公告');
    requireManager(c, n.site_id);
    const publishAt = optDate(b.publish_at) ?? new Date(n.publish_at);
    const expireAt = b.expire_at === undefined ? n.expire_at && new Date(n.expire_at) : optDate(b.expire_at);
    if (expireAt && expireAt <= publishAt) throw new AppError('bad_request', '下架時間要晚於發布時間');
    await sql.query(
      `update notices set title = $2, body = $3, category = $4, pinned = $5, publish_at = $6, expire_at = $7 where id = $1`,
      [n.id, b.title !== undefined ? str(b.title, '標題', 100) : n.title, b.body !== undefined ? str(b.body, '內文', 5000) : n.body,
        NOTICE_CATEGORIES.includes(b.category) ? b.category : n.category, b.pinned !== undefined ? !!b.pinned : n.pinned, publishAt, expireAt],
    );
    return { ok: true }; // 修改不重新推播（避免重複計則數）
  },

  async notice_delete({ sql }, c, b) {
    const [n] = await sql.query(`select site_id from notices where id = $1`, [uuid(b.id)]);
    if (!n) throw new AppError('not_found', '找不到公告');
    requireManager(c, n.site_id);
    await sql.query(`delete from notices where id = $1`, [b.id]);
    return { ok: true };
  },

  // ================= 包裹 =================

  /** 保全櫃台登記包裹 */
  async parcel_log(deps, c, b) {
    const { sql, now } = deps;
    const siteId = requireSiteId(b);
    requireCounter(c, siteId);
    await requireModule(sql, siteId, 'parcels');
    const unitId = uuid(b.unit_id, '戶號');
    const u = await unitSite(sql, unitId);
    if (u.site_id !== siteId) throw new AppError('bad_request', '戶號不屬於這個社區');
    const kind = PARCEL_KINDS.includes(b.kind) ? b.kind : 'parcel';
    const direction = b.direction === 'deposit' ? 'deposit' : 'in';
    const id = crypto.randomUUID();
    const photo = b.photo ? await uploadImage(deps, b.photo, (ext) => `${siteId}/parcels/${id}.${ext}`) : null;
    await sql.query(
      `insert into parcels (id, site_id, unit_id, direction, kind, carrier, recipient_name, location, photo_path, note, logged_by, logged_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [id, siteId, unitId, direction, kind, optStr(b.carrier, 50), optStr(b.recipient_name, 50), optStr(b.location, 50), photo, optStr(b.note), c.guard?.id ?? null, now()],
    );
    // 冷藏件立即推播，不合併
    if (direction === 'in' && kind === 'cold') {
      const claimed = await sql.query(`update parcels set notified_at = $2 where id = $1 and notified_at is null returning id`, [id, now()]);
      if (claimed.length) await pushParcelNotice(deps, unitId, [id]);
    }
    return { id };
  },

  /** 保全頁待領清單：只顯示戶號與收件人姓氏 */
  async parcel_counter_list(deps, c, b) {
    const { sql, now } = deps;
    const siteId = requireSiteId(b);
    requireCounter(c, siteId);
    const rows = await sql.query(
      `select p.id, p.unit_id, u.building, u.unit_no, p.kind, p.direction, p.carrier, p.recipient_name, p.location, p.logged_at, p.notified_at
       from parcels p join units u on u.id = p.unit_id where p.site_id = $1 and p.status = 'waiting' order by u.building, u.unit_no, p.logged_at`,
      [siteId],
    );
    return rows.map(({ recipient_name, ...r }) => ({
      ...r, unit_text: unitLabel(r.building, r.unit_no), recipient: maskName(recipient_name),
      days: Math.floor((now().getTime() - new Date(r.logged_at).getTime()) / 86_400_000),
    }));
  },

  /** 掃住戶的領件 QR → 該戶待領清單 */
  async parcel_lookup_qr(deps, c, b) {
    const siteId = requireSiteId(b);
    requireCounter(c, siteId);
    const unitId = await verifyPickupToken(deps.config.qrSecret, String(b.token ?? ''), deps.now());
    if (!unitId) throw new AppError('bad_qr', 'QR Code 無效或已過期，請住戶重新開啟');
    return communityActions.parcel_unit_waiting(deps, c, { site_id: siteId, unit_id: unitId });
  },

  async parcel_unit_waiting({ sql }, c, b) {
    const siteId = requireSiteId(b);
    requireCounter(c, siteId);
    const u = await unitSite(sql, uuid(b.unit_id, '戶號'));
    if (u.site_id !== siteId) throw new AppError('bad_request', '戶號不屬於這個社區');
    const rows = await sql.query(
      `select id, kind, direction, carrier, recipient_name, location, logged_at from parcels where unit_id = $1 and status = 'waiting' order by logged_at`, [u.id],
    );
    return {
      unit_id: u.id, unit_text: unitLabel(u.building, u.unit_no),
      parcels: rows.map(({ recipient_name, ...r }) => ({ ...r, recipient: maskName(recipient_name) })),
    };
  },

  /** 領件：勾選的件數＋住戶手寫簽名。已領件不能重複領取 */
  async parcel_pickup(deps, c, b) {
    const { sql, now } = deps;
    const siteId = requireSiteId(b);
    requireCounter(c, siteId);
    const ids = uuids(b.parcel_ids, '包裹');
    const name = str(b.picked_by_name, '領取人', 50);
    if (typeof b.signature !== 'string') throw new AppError('bad_request', '請簽名');
    const sigPath = await uploadImage(deps, b.signature, (ext) => `${siteId}/signatures/${crypto.randomUUID()}.${ext}`);
    const picked = await sql.tx(async (tx) => {
      const rows = await tx.query(`select id, status, site_id, unit_id, direction from parcels where id = any($1::uuid[]) for update`, [ids]);
      if (rows.length !== ids.length || rows.some((r) => r.site_id !== siteId)) throw new AppError('not_found', '找不到包裹');
      if (rows.some((r) => r.status !== 'waiting')) throw new AppError('already_picked', '有包裹已經領取過了');
      await tx.query(
        `update parcels set status = 'picked', picked_by_name = $2, picked_signature_path = $3, picked_handled_by = $4, picked_at = $5 where id = any($1::uuid[])`,
        [ids, name, sigPath, c.guard?.id ?? null, now()],
      );
      return rows;
    });
    // 寄放件被領走 → 通知寄放人
    const deposits = picked.filter((p) => p.direction === 'deposit');
    for (const unitId of new Set(deposits.map((p) => p.unit_id))) {
      await sendMessages(deps, {
        siteId, kind: 'parcel', refId: deposits[0].id, recipients: await unitRecipients(sql, [unitId]),
        messages: [{ type: 'text', text: `您寄放在管理中心的物品已由「${maskName(name)}」領取。` }],
      });
    }
    return { picked: picked.length };
  },

  /** 住戶：我的包裹（待領＋近 30 天已領） */
  async parcel_my(deps, c, b) {
    const { sql, now } = deps;
    const units = await myActiveUnits(sql, c, b.site_id ? requireSiteId(b) : undefined);
    if (!units.length) throw new AppError('not_bound', '請先綁定住戶', 403);
    const rows = await sql.query(
      `select p.id, p.unit_id, u.building, u.unit_no, p.kind, p.direction, p.carrier, p.recipient_name, p.location, p.photo_path, p.status, p.logged_at, p.picked_at, p.picked_by_name
       from parcels p join units u on u.id = p.unit_id
       where p.unit_id = any($1::uuid[]) and (p.status = 'waiting' or p.picked_at > $2) order by p.status desc, p.logged_at desc`,
      [units.map((u) => u.unit_id), new Date(now().getTime() - 30 * 86_400_000)],
    );
    return Promise.all(rows.map(async ({ photo_path, ...r }) => ({ ...r, unit_text: unitLabel(r.building, r.unit_no), photo: await signed(deps, photo_path) })));
  },

  /** 住戶：領件 QR Code（10 分鐘有效） */
  async parcel_pickup_qr(deps, c, b) {
    const unitId = uuid(b.unit_id, '戶別');
    const units = await myActiveUnits(deps.sql, c);
    if (!units.some((u) => u.unit_id === unitId)) throw forbidden();
    return makePickupToken(deps.config.qrSecret, unitId, deps.now());
  },

  /** 後台：包裹紀錄（含完整姓名、簽名） */
  async parcel_admin_list(deps, c, b) {
    const { sql, now } = deps;
    const siteId = requireSiteId(b);
    requireManager(c, siteId);
    const overdue = !!b.overdue;
    const rows = await sql.query(
      `select p.*, u.building, u.unit_no, g.name as logged_by_name, h.name as handled_by_name
       from parcels p join units u on u.id = p.unit_id left join guards g on g.id = p.logged_by left join guards h on h.id = p.picked_handled_by
       where p.site_id = $1 and ($2::text is null or p.status = $2) and (not $3 or (p.status = 'waiting' and p.logged_at <= $4))
       order by p.logged_at desc limit 500`,
      [siteId, b.status || null, overdue, new Date(now().getTime() - PARCEL_OVERDUE_DAYS * 86_400_000)],
    );
    return Promise.all(rows.map(async ({ photo_path, picked_signature_path, ...r }) => ({
      ...r, unit_text: unitLabel(r.building, r.unit_no),
      photo: await signed(deps, photo_path), signature: await signed(deps, picked_signature_path),
    })));
  },
};
