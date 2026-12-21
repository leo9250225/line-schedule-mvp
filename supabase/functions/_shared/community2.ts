// 社區管理第二階段：訪客、公設預約（點數、抽籤）、報修與廠商
import { AppError, forbidden, type Deps, type Sql } from './deps.ts';
import { type Caller, isAdminOfSite, isCounterOf, requireCounter, requireManager, requireSiteId, requireStaff } from './auth.ts';
import { weightedDraw } from './logic.ts';
import {
  findSlot, localInfo, monthKey, needsCommittee, canManagerMove, randomToken, REPAIR_AUTO_CLOSE_DAYS, REPAIR_CATEGORIES,
  REPAIR_CATEGORY_LABEL, REPAIR_OVERDUE_DAYS, REPAIR_STATUS_LABEL, slotsForDate, unitLabel, validateOpenRules, visitorWindowOk, weekRange, zonedToUtc, addDays,
} from './community-logic.ts';
import { sendMessages, siteManagerRecipients, unitRecipients, type Recipient } from './notify.ts';
import { myActiveUnits, optStr, requireModule, signed, str, unitSite, uploadImage, uuid } from './util.ts';

type Handler = (deps: Deps, caller: Caller, body: any) => Promise<unknown>;

const int = (v: unknown, name: string, min: number, max: number): number => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new AppError('bad_request', `${name}需為 ${min}～${max} 的整數`);
  return n;
};
const isManagerOf = (c: Caller, siteId: string) =>
  isAdminOfSite(c, siteId) || c.platform || c.memberships.some((m) => m.site_id === siteId && m.role === 'manager' && m.status === 'active');
const committeeOf = (c: Caller, siteId: string) =>
  c.memberships.find((m) => m.site_id === siteId && m.role === 'committee' && m.status === 'active');

/** 呼叫者必須是該戶已核准住戶 */
async function requireResidentUnit(sql: Sql, c: Caller, unitId: string) {
  const units = await myActiveUnits(sql, c);
  const u = units.find((x) => x.unit_id === unitId);
  if (!u) throw forbidden();
  return u;
}

// =====================================================================
// 訪客
// =====================================================================

async function notifyVisitorArrived(deps: Deps, v: any) {
  const u = await unitSite(deps.sql, v.unit_id);
  await sendMessages(deps, {
    siteId: v.site_id, kind: 'visitor', refId: v.id, recipients: await unitRecipients(deps.sql, [v.unit_id]),
    messages: [{ type: 'text', text: `🚪 您的訪客「${v.visitor_name}」（${v.headcount} 人）已到 ${u.site_name} 管理中心登記入內。` }],
  });
}

/** 住戶或保全核准無預約訪客（網頁與 LINE 按鈕共用） */
export async function decideVisitor(deps: Deps, c: Caller, id: string, approve: boolean, byGuard = false) {
  const { sql, now } = deps;
  const [v0] = await sql.query(`select * from visitors where id = $1`, [uuid(id)]);
  if (!v0) throw new AppError('not_found', '找不到訪客紀錄');
  if (byGuard) requireCounter(c, v0.site_id);
  else await requireResidentUnit(sql, c, v0.unit_id);
  const [v] = await sql.query(
    `update visitors set approval = $2, checked_in_at = case when $3 then $4::timestamptz else null end, handled_by = coalesce(handled_by, $5)
     where id = $1 and approval = 'waiting' returning *`,
    [id, approve ? 'approved' : 'rejected', approve, now(), byGuard ? c.guard?.id ?? null : null],
  );
  if (!v) throw new AppError('already_decided', '這位訪客已經處理過了');
  return { approval: v.approval };
}

const visitorActions: Record<string, Handler> = {
  /** 住戶預約訪客 → 一次性 QR 連結，用 LINE 分享給訪客 */
  async visitor_create(deps, c, b) {
    const { sql, now, config } = deps;
    const unitId = uuid(b.unit_id, '戶別');
    const me = await requireResidentUnit(sql, c, unitId);
    await requireModule(sql, me.site_id, 'visitors');
    const expected = new Date(b.expected_at);
    if (isNaN(expected.getTime())) throw new AppError('bad_request', '請填預計到訪時間');
    if (expected.getTime() < now().getTime() - 3_600_000 || expected.getTime() > now().getTime() + 30 * 86_400_000) {
      throw new AppError('bad_request', '到訪時間需在 30 天內');
    }
    const token = randomToken();
    const [v] = await sql.query(
      `insert into visitors (site_id, unit_id, visitor_name, headcount, plate_no, expected_at, token, source, approval, created_by)
       values ($1,$2,$3,$4,$5,$6,$7,'pre_registered','approved',$8) returning id`,
      [me.site_id, unitId, str(b.visitor_name, '訪客姓名', 50), int(b.headcount ?? 1, '人數', 1, 50), optStr(b.plate_no, 20), expected, token, me.membership_id],
    );
    const u = await unitSite(sql, unitId);
    return {
      id: v.id, token,
      share_url: `${config.visitorPassUrl}#${new URLSearchParams({ t: token, s: u.site_name, n: b.visitor_name, at: expected.toISOString() })}`,
    };
  },

  async visitor_my({ sql, now }, c, b) {
    const units = await myActiveUnits(sql, c, b.site_id ? requireSiteId(b) : undefined);
    if (!units.length) throw new AppError('not_bound', '請先綁定住戶', 403);
    return sql.query(
      `select id, unit_id, visitor_name, headcount, plate_no, expected_at, source, approval, checked_in_at, checked_out_at, (token is not null) as pass_active
       from visitors where unit_id = any($1::uuid[]) and (created_at > $2 or expected_at > $2) order by coalesce(expected_at, created_at) desc limit 100`,
      [units.map((u) => u.unit_id), new Date(now().getTime() - 30 * 86_400_000)],
    );
  },

  /** 住戶取消尚未到訪的預約 */
  async visitor_cancel({ sql }, c, b) {
    const [v] = await sql.query(`select unit_id from visitors where id = $1`, [uuid(b.id)]);
    if (!v) throw new AppError('not_found', '找不到訪客紀錄');
    await requireResidentUnit(sql, c, v.unit_id);
    const rows = await sql.query(`delete from visitors where id = $1 and checked_in_at is null and source = 'pre_registered' returning id`, [b.id]);
    if (!rows.length) throw new AppError('conflict', '訪客已到，無法取消');
    return { ok: true };
  },

  /** 保全掃訪客 QR：一次性、預計時間 ±4 小時內有效 */
  async visitor_check_in_qr(deps, c, b) {
    const { sql, now } = deps;
    const siteId = requireSiteId(b);
    requireCounter(c, siteId);
    const token = String(b.token ?? '').trim().replace(/^.*[#?&]t=([^&]+).*$/, '$1');
    const v = await sql.tx(async (tx) => {
      const [v] = await tx.query(`select * from visitors where token = $1 for update`, [token]);
      if (!v || v.site_id !== siteId) throw new AppError('bad_qr', 'QR Code 無效或已使用過');
      if (!visitorWindowOk(v.expected_at, now())) throw new AppError('bad_qr', `不在預約時間內（預計 ${new Date(v.expected_at).toLocaleString('zh-TW', { timeZone: deps.config.timeZone })} 前後 4 小時）`);
      const [r] = await tx.query(`update visitors set token = null, checked_in_at = $2, handled_by = $3 where id = $1 returning *`, [v.id, now(), c.guard?.id ?? null]);
      return r;
    });
    await notifyVisitorArrived(deps, v);
    const u = await unitSite(sql, v.unit_id);
    return { id: v.id, visitor_name: v.visitor_name, headcount: v.headcount, plate_no: v.plate_no, unit_text: unitLabel(u.building, u.unit_no) };
  },

  /** 保全登記無預約訪客 → 推播住戶「同意／拒絕」 */
  async visitor_walk_in(deps, c, b) {
    const { sql, now } = deps;
    const siteId = requireSiteId(b);
    requireCounter(c, siteId);
    await requireModule(sql, siteId, 'visitors');
    const u = await unitSite(sql, uuid(b.unit_id, '戶號'));
    if (u.site_id !== siteId) throw new AppError('bad_request', '戶號不屬於這個社區');
    const name = str(b.visitor_name, '訪客姓名', 50);
    const headcount = int(b.headcount ?? 1, '人數', 1, 50);
    const [v] = await sql.query(
      `insert into visitors (site_id, unit_id, visitor_name, headcount, plate_no, expected_at, source, approval, handled_by)
       values ($1,$2,$3,$4,$5,$6,'walk_in','waiting',$7) returning id`,
      [siteId, u.id, name, headcount, optStr(b.plate_no, 20), now(), c.guard?.id ?? null],
    );
    const recipients = await unitRecipients(sql, [u.id]);
    await sendMessages(deps, {
      siteId, kind: 'visitor', refId: v.id, recipients,
      messages: [{
        type: 'template', altText: `訪客「${name}」在管理中心，請確認是否讓他上樓`,
        template: {
          type: 'confirm', text: `${u.site_name} 管理中心：訪客「${name}」（${headcount} 人）要找 ${unitLabel(u.building, u.unit_no)}，同意讓他上樓嗎？`.slice(0, 240),
          actions: [
            { type: 'postback', label: '同意', data: `act=visitor&id=${v.id}&ok=1`, displayText: '同意訪客' },
            { type: 'postback', label: '拒絕', data: `act=visitor&id=${v.id}&ok=0`, displayText: '拒絕訪客' },
          ],
        },
      }],
    });
    return { id: v.id, notified: recipients.length > 0 };
  },

  async visitor_decide(deps, c, b) {
    return decideVisitor(deps, c, b.id, !!b.approve);
  },

  /** 保全代為核准（例如住戶用對講機同意、或該戶沒人綁 LINE） */
  async visitor_guard_decide(deps, c, b) {
    return decideVisitor(deps, c, b.id, !!b.approve, true);
  },

  async visitor_check_out({ sql, now }, c, b) {
    const [v] = await sql.query(`select site_id from visitors where id = $1`, [uuid(b.id)]);
    if (!v) throw new AppError('not_found', '找不到訪客紀錄');
    requireCounter(c, v.site_id);
    const rows = await sql.query(`update visitors set checked_out_at = $2 where id = $1 and checked_in_at is not null and checked_out_at is null returning id`, [b.id, now()]);
    if (!rows.length) throw new AppError('conflict', '這位訪客已離開或尚未入內');
    return { ok: true };
  },

  /** 櫃台訪客清單：待住戶確認、館內、今日預約、交班事項（昨天以前入內未離開） */
  async visitor_counter_list({ sql, now, config }, c, b) {
    const siteId = requireSiteId(b);
    requireCounter(c, siteId);
    const today = localInfo(now(), config.timeZone).date;
    const dayStart = zonedToUtc(today, '00:00', config.timeZone);
    const dayEnd = zonedToUtc(addDays(today, 1), '00:00', config.timeZone);
    const rows = await sql.query(
      `select v.id, v.visitor_name, v.headcount, v.plate_no, v.expected_at, v.source, v.approval, v.checked_in_at, v.checked_out_at, u.building, u.unit_no
       from visitors v join units u on u.id = v.unit_id
       where v.site_id = $1 and (
         (v.approval = 'waiting')
         or (v.checked_in_at is not null and v.checked_out_at is null)
         or (v.source = 'pre_registered' and v.checked_in_at is null and v.expected_at >= $2 and v.expected_at < $3)
         or (v.checked_out_at >= $2)
       ) order by coalesce(v.checked_in_at, v.expected_at)`,
      [siteId, dayStart, dayEnd],
    );
    const list = rows.map((r) => ({ ...r, unit_text: unitLabel(r.building, r.unit_no) }));
    return {
      waiting: list.filter((r) => r.approval === 'waiting'),
      inside: list.filter((r) => r.checked_in_at && !r.checked_out_at && new Date(r.checked_in_at) >= dayStart),
      handover: list.filter((r) => r.checked_in_at && !r.checked_out_at && new Date(r.checked_in_at) < dayStart),
      expected: list.filter((r) => r.source === 'pre_registered' && !r.checked_in_at),
      left: list.filter((r) => r.checked_out_at),
    };
  },

  async visitor_admin_list({ sql }, c, b) {
    const siteId = requireSiteId(b);
    requireManager(c, siteId);
    const rows = await sql.query(
      `select v.*, u.building, u.unit_no, g.name as guard_name from visitors v join units u on u.id = v.unit_id left join guards g on g.id = v.handled_by
       where v.site_id = $1 and coalesce(v.checked_in_at, v.expected_at, v.created_at) >= $2::date and coalesce(v.checked_in_at, v.expected_at, v.created_at) < ($3::date + 1)
       order by coalesce(v.checked_in_at, v.expected_at, v.created_at) desc limit 500`,
      [siteId, b.from || '1970-01-01', b.to || '2999-12-31'],
    );
    return rows.map(({ token: _t, ...r }) => ({ ...r, unit_text: unitLabel(r.building, r.unit_no) }));
  },
};

// =====================================================================
// 公設預約
// =====================================================================

/** 本月點數若還沒發就補發（每月 1 日 cron 也會發；不累積到下個月） */
async function ensureMonthlyGrant(sql: Sql, unitId: string, month: string) {
  await sql.query(
    `insert into point_ledger (unit_id, month, delta, reason)
     select u.id, $2::date, s.facility_monthly_points, 'monthly_grant' from units u join sites s on s.id = u.site_id
     where u.id = $1 and s.facility_monthly_points > 0
     on conflict do nothing`,
    [unitId, month],
  );
}

async function pointBalance(sql: Sql, unitId: string, month: string): Promise<number> {
  const [r] = await sql.query(`select coalesce(sum(delta), 0)::int as n from point_ledger where unit_id = $1 and month = $2::date`, [unitId, month]);
  return r.n;
}

async function loadFacility(sql: Sql, id: string, lock = false) {
  const [f] = await sql.query(`select * from facilities where id = $1 ${lock ? 'for update' : ''}`, [uuid(id, '公設')]);
  if (!f) throw new AppError('not_found', '找不到公設');
  return f;
}

/** 抽籤報名截止（開獎）時間 */
const drawAt = (f: any, slotStart: Date) => new Date(slotStart.getTime() - f.lottery_draw_hours * 3_600_000);

/**
 * 預約一格公設。交易內先鎖住該公設（select … for update），再數容量，數完才寫入，
 * 兩人同時搶最後一格只會成功一個。
 */
export async function bookFacility(deps: Deps, c: Caller, b: any) {
  const { sql, now, config } = deps;
  const unitId = uuid(b.unit_id, '戶別');
  const me = await requireResidentUnit(sql, c, unitId);
  const start = new Date(b.slot_start);
  if (isNaN(start.getTime())) throw new AppError('bad_request', '請選擇時段');
  const month = monthKey(now(), config.timeZone);
  await ensureMonthlyGrant(sql, unitId, month);

  return sql.tx(async (tx) => {
    const f = await loadFacility(tx, b.facility_id, true);
    if (f.site_id !== me.site_id || !f.active) throw new AppError('not_found', '找不到公設');
    const slot = findSlot(f, start, config.timeZone);
    if (!slot) throw new AppError('bad_request', '不是開放時段');
    if (slot.start <= now()) throw new AppError('bad_request', '時段已開始，無法預約');
    if (slot.start.getTime() > now().getTime() + f.book_ahead_days * 86_400_000) throw new AppError('bad_request', `只能預約 ${f.book_ahead_days} 天內的時段`);

    const [dup] = await tx.query(
      `select 1 from facility_bookings where facility_id = $1 and slot_start = $2 and unit_id = $3 and status in ('booked','requested')`, [f.id, slot.start, unitId],
    );
    if (dup) throw new AppError('conflict', '這個時段已經預約過了');
    if (f.weekly_limit_per_unit) {
      const [ws, we] = weekRange(slot.start, config.timeZone);
      const [{ n }] = await tx.query(
        `select count(*)::int as n from facility_bookings where facility_id = $1 and unit_id = $2 and status in ('booked','requested') and slot_start >= $3 and slot_start < $4`,
        [f.id, unitId, ws, we],
      );
      if (n >= f.weekly_limit_per_unit) throw new AppError('limit', `每戶每週最多預約 ${f.weekly_limit_per_unit} 次`);
    }
    const balance = await pointBalance(tx, unitId, month);
    if (balance < f.cost_points) throw new AppError('no_points', `點數不足（剩 ${balance} 點，需要 ${f.cost_points} 點）`);

    const lotteryOpen = f.lottery && now() < drawAt(f, slot.start);
    if (!lotteryOpen) {
      const [{ n }] = await tx.query(
        `select count(*)::int as n from facility_bookings where facility_id = $1 and slot_start = $2 and (status = 'booked' or (status = 'requested' and not $3))`,
        [f.id, slot.start, f.lottery],
      );
      if (n >= f.capacity) throw new AppError('full', '這個時段已額滿');
    }
    const status = lotteryOpen || f.needs_approval ? 'requested' : 'booked';
    const points = lotteryOpen ? 0 : f.cost_points; // 抽籤中籤才扣點
    const [bk] = await tx.query(
      `insert into facility_bookings (facility_id, unit_id, membership_id, slot_start, slot_end, status, points) values ($1,$2,$3,$4,$5,$6,$7) returning id`,
      [f.id, unitId, me.membership_id, slot.start, slot.end, status, points],
    );
    if (points > 0) {
      await tx.query(`insert into point_ledger (unit_id, month, delta, reason, booking_id) values ($1,$2,$3,'booking',$4)`, [unitId, month, -points, bk.id]);
    }
    return { id: bk.id, status, lottery: lotteryOpen, draw_at: lotteryOpen ? drawAt(f, slot.start).toISOString() : null, points_left: balance - points };
  });
}

async function refund(sql: Sql, booking: any, month: string) {
  if (booking.points > 0) {
    await sql.query(`insert into point_ledger (unit_id, month, delta, reason, booking_id) values ($1,$2,$3,'refund',$4)`, [booking.unit_id, month, booking.points, booking.id]);
  }
}

/** 抽籤開獎：報名截止的時段，依剩餘容量用可驗證加權抽籤選出中籤戶 */
export async function drawLotteries(deps: Deps): Promise<number> {
  const { sql, now, config } = deps;
  const due = await sql.query(
    `select distinct b.facility_id, b.slot_start from facility_bookings b join facilities f on f.id = b.facility_id
     where f.lottery and b.status = 'requested' and b.slot_start - make_interval(hours => f.lottery_draw_hours) <= $1`,
    [now()],
  );
  let draws = 0;
  for (const d of due) {
    const results = await sql.tx(async (tx) => {
      const f = await loadFacility(tx, d.facility_id, true);
      const entries = await tx.query(`select * from facility_bookings where facility_id = $1 and slot_start = $2 and status = 'requested' order by id`, [f.id, d.slot_start]);
      if (!entries.length) return [];
      const [{ n }] = await tx.query(`select count(*)::int as n from facility_bookings where facility_id = $1 and slot_start = $2 and status = 'booked'`, [f.id, d.slot_start]);
      const month = monthKey(now(), config.timeZone);
      // 本月已中籤次數越多，權重越低，讓大家輪流
      const wins = await tx.query(
        `select unit_id, count(*)::int as n from facility_bookings where facility_id = $1 and status = 'booked' and slot_start >= $2::date group by unit_id`, [f.id, month],
      );
      const winMap = new Map(wins.map((w) => [w.unit_id, w.n]));
      const seed = `${f.id}|${new Date(d.slot_start).toISOString()}|${entries.map((e) => e.id).join(',')}`;
      const order = await weightedDraw(seed, entries.map((e) => ({ id: e.id, weight: 1 / (1 + (winMap.get(e.unit_id) ?? 0)) })), entries.length);
      let left = Math.max(0, f.capacity - n);
      const out: { booking: any; won: boolean }[] = [];
      for (const id of order) {
        const e = entries.find((x) => x.id === id)!;
        let won = false;
        if (left > 0) {
          await ensureMonthlyGrant(tx, e.unit_id, month);
          if ((await pointBalance(tx, e.unit_id, month)) >= f.cost_points) {
            won = true;
            left--;
            await tx.query(`update facility_bookings set status = 'booked', points = $2 where id = $1`, [e.id, f.cost_points]);
            if (f.cost_points > 0) await tx.query(`insert into point_ledger (unit_id, month, delta, reason, booking_id) values ($1,$2,$3,'booking',$4)`, [e.unit_id, month, -f.cost_points, e.id]);
          }
        }
        if (!won) await tx.query(`update facility_bookings set status = 'lost' where id = $1`, [e.id]);
        out.push({ booking: e, won });
      }
      return out.map((o) => ({ ...o, facility: f }));
    });
    for (const r of results) {
      const [m] = await sql.query(`select line_user_id from memberships where id = $1 and status = 'active'`, [r.booking.membership_id]);
      if (!m) continue;
      const when = new Date(r.booking.slot_start).toLocaleString('zh-TW', { timeZone: config.timeZone, month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
      await sendMessages(deps, {
        siteId: r.facility.site_id, kind: 'facility', refId: r.booking.id, recipients: [{ membership_id: r.booking.membership_id, line_user_id: m.line_user_id }],
        messages: [{ type: 'text', text: r.won ? `🎉 恭喜中籤！${r.facility.name} ${when} 預約成功。` : `${r.facility.name} ${when} 抽籤未中，可改預約其他時段。` }],
      });
    }
    if (results.length) draws++;
  }
  return draws;
}

/** 每月 1 日發點（任何一天重跑都不會重複發） */
export async function grantMonthlyPoints(deps: Deps): Promise<number> {
  const month = monthKey(deps.now(), deps.config.timeZone);
  const rows = await deps.sql.query(
    `insert into point_ledger (unit_id, month, delta, reason)
     select u.id, $1::date, s.facility_monthly_points, 'monthly_grant' from units u join sites s on s.id = u.site_id
     where u.status = 'occupied' and s.facility_monthly_points > 0 and 'facilities' = any(s.modules)
     on conflict do nothing returning id`,
    [month],
  );
  return rows.length;
}

const FACILITY_FIELDS = 'id, site_id, name, open_rules, slot_minutes, capacity, needs_approval, cost_points, book_ahead_days, weekly_limit_per_unit, cancel_before_hours, lottery, lottery_draw_hours, active';

const facilityActions: Record<string, Handler> = {
  async facility_list(deps, c, b) {
    const { sql, now, config } = deps;
    const siteId = requireSiteId(b);
    const units = await myActiveUnits(sql, c, siteId);
    const staff = isManagerOf(c, siteId) || !!committeeOf(c, siteId) || isCounterOf(c, siteId);
    if (!units.length && !staff) throw forbidden();
    await requireModule(sql, siteId, 'facilities');
    const list = await sql.query(`select ${FACILITY_FIELDS} from facilities where site_id = $1 and (active or $2) order by name`, [siteId, isManagerOf(c, siteId)]);
    let points = null;
    if (b.unit_id && units.some((u) => u.unit_id === b.unit_id)) {
      const month = monthKey(now(), config.timeZone);
      await ensureMonthlyGrant(sql, b.unit_id, month);
      points = await pointBalance(sql, b.unit_id, month);
    }
    let settings = null;
    if (isManagerOf(c, siteId)) {
      [settings] = await sql.query(`select facility_monthly_points, repair_committee_threshold from sites where id = $1`, [siteId]);
    }
    return { facilities: list, points, settings };
  },

  async facility_save({ sql }, c, b) {
    const siteId = requireSiteId(b);
    requireManager(c, siteId);
    let rules;
    try { rules = validateOpenRules(b.open_rules); } catch (e) { throw new AppError('bad_request', (e as Error).message); }
    const vals = [
      str(b.name, '名稱', 50), JSON.stringify(rules), int(b.slot_minutes ?? 60, '每格分鐘', 15, 480), int(b.capacity ?? 1, '容量', 1, 500),
      !!b.needs_approval, int(b.cost_points ?? 0, '點數', 0, 100), int(b.book_ahead_days ?? 14, '提前天數', 1, 90),
      b.weekly_limit_per_unit ? int(b.weekly_limit_per_unit, '每週上限', 1, 50) : null, int(b.cancel_before_hours ?? 2, '取消期限', 0, 168),
      !!b.lottery, int(b.lottery_draw_hours ?? 48, '開獎時間', 1, 720), b.active !== false,
    ];
    if (b.id) {
      const f = await loadFacility(sql, b.id);
      if (f.site_id !== siteId) throw forbidden();
      await sql.query(
        `update facilities set name=$2, open_rules=$3, slot_minutes=$4, capacity=$5, needs_approval=$6, cost_points=$7, book_ahead_days=$8,
           weekly_limit_per_unit=$9, cancel_before_hours=$10, lottery=$11, lottery_draw_hours=$12, active=$13 where id = $1`,
        [b.id, ...vals],
      );
      return { id: b.id };
    }
    const [f] = await sql.query(
      `insert into facilities (site_id, name, open_rules, slot_minutes, capacity, needs_approval, cost_points, book_ahead_days, weekly_limit_per_unit,
         cancel_before_hours, lottery, lottery_draw_hours, active) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) returning id`,
      [siteId, ...vals],
    );
    return { id: f.id };
  },

  /** 某天的時段格子：已訂數、容量、我的狀態 */
  async facility_slots(deps, c, b) {
    const { sql, now, config } = deps;
    const f = await loadFacility(sql, b.facility_id);
    const units = await myActiveUnits(sql, c, f.site_id);
    if (!units.length && !isManagerOf(c, f.site_id) && !isCounterOf(c, f.site_id)) throw forbidden();
    const date = typeof b.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(b.date) ? b.date : localInfo(now(), config.timeZone).date;
    const slots = slotsForDate(f, date, config.timeZone);
    if (!slots.length) return { date, slots: [] };
    const rows = await sql.query(
      `select slot_start, status, unit_id from facility_bookings where facility_id = $1 and slot_start >= $2 and slot_start <= $3 and status in ('booked','requested')`,
      [f.id, slots[0].start, slots.at(-1)!.start],
    );
    const myUnit = b.unit_id;
    return {
      date,
      slots: slots.map((s) => {
        const at = rows.filter((r) => new Date(r.slot_start).getTime() === s.start.getTime());
        const booked = at.filter((r) => r.status === 'booked' || (r.status === 'requested' && !f.lottery)).length;
        const lotteryOpen = f.lottery && now() < drawAt(f, s.start);
        const mine = at.find((r) => r.unit_id === myUnit);
        return {
          start: s.start.toISOString(), label: s.label, booked, capacity: f.capacity,
          entries: lotteryOpen ? at.filter((r) => r.status === 'requested').length : undefined,
          lottery_open: lotteryOpen, draw_at: lotteryOpen ? drawAt(f, s.start).toISOString() : null,
          mine: mine?.status ?? null,
          bookable: s.start > now() && s.start.getTime() <= now().getTime() + f.book_ahead_days * 86_400_000 && (lotteryOpen || booked < f.capacity),
        };
      }),
    };
  },

  async facility_book(deps, c, b) {
    return bookFacility(deps, c, b);
  },

  /** 住戶取消：開始前 N 小時內不可取消；退點 */
  async facility_cancel({ sql, now, config }, c, b) {
    const [bk] = await sql.query(
      `select b.*, f.cancel_before_hours from facility_bookings b join facilities f on f.id = b.facility_id where b.id = $1`, [uuid(b.id)],
    );
    if (!bk) throw new AppError('not_found', '找不到預約');
    await requireResidentUnit(sql, c, bk.unit_id);
    if (!['booked', 'requested'].includes(bk.status)) throw new AppError('conflict', '這筆預約已取消或結束');
    if (bk.status === 'booked' && new Date(bk.slot_start).getTime() - now().getTime() < bk.cancel_before_hours * 3_600_000) {
      throw new AppError('too_late', `開始前 ${bk.cancel_before_hours} 小時內不能取消`);
    }
    await sql.tx(async (tx) => {
      const rows = await tx.query(`update facility_bookings set status = 'cancelled' where id = $1 and status in ('booked','requested') returning *`, [bk.id]);
      if (rows.length) await refund(tx, rows[0], monthKey(now(), config.timeZone));
    });
    return { ok: true, refunded: bk.points };
  },

  async facility_my({ sql, now }, c, b) {
    const units = await myActiveUnits(sql, c, b.site_id ? requireSiteId(b) : undefined);
    if (!units.length) throw new AppError('not_bound', '請先綁定住戶', 403);
    return sql.query(
      `select b.id, b.unit_id, b.slot_start, b.slot_end, b.status, b.points, f.name as facility_name, f.cancel_before_hours
       from facility_bookings b join facilities f on f.id = b.facility_id
       where b.unit_id = any($1::uuid[]) and b.slot_end > $2 and b.status in ('booked','requested','lost','rejected') order by b.slot_start`,
      [units.map((u) => u.unit_id), new Date(now().getTime() - 86_400_000)],
    );
  },

  async facility_admin_bookings({ sql }, c, b) {
    const siteId = requireSiteId(b);
    requireStaff(c, siteId);
    return sql.query(
      `select b.id, b.slot_start, b.slot_end, b.status, b.points, f.name as facility_name, f.lottery, u.building, u.unit_no, m.display_name
       from facility_bookings b join facilities f on f.id = b.facility_id join units u on u.id = b.unit_id join memberships m on m.id = b.membership_id
       where f.site_id = $1 and b.slot_start >= $2::date and b.slot_start < ($3::date + 1) order by b.slot_start, f.name`,
      [siteId, b.from || '1970-01-01', b.to || '2999-12-31'],
    );
  },

  /** 需審核的公設：總幹事核准或拒絕（拒絕退點） */
  async facility_decide(deps, c, b) {
    const { sql, now, config } = deps;
    const [bk] = await sql.query(
      `select b.*, f.site_id, f.name, f.lottery, f.capacity from facility_bookings b join facilities f on f.id = b.facility_id where b.id = $1`, [uuid(b.id)],
    );
    if (!bk) throw new AppError('not_found', '找不到預約');
    requireManager(c, bk.site_id);
    if (bk.status !== 'requested' || bk.lottery) throw new AppError('conflict', '這筆預約不需要審核');
    await sql.tx(async (tx) => {
      const rows = await tx.query(`update facility_bookings set status = $2 where id = $1 and status = 'requested' returning *`, [bk.id, b.approve ? 'booked' : 'rejected']);
      if (!rows.length) throw new AppError('conflict', '已經處理過了');
      if (!b.approve) await refund(tx, rows[0], monthKey(now(), config.timeZone));
    });
    const [m] = await sql.query(`select line_user_id from memberships where id = $1`, [bk.membership_id]);
    const when = new Date(bk.slot_start).toLocaleString('zh-TW', { timeZone: config.timeZone, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
    await sendMessages(deps, {
      siteId: bk.site_id, kind: 'facility', refId: bk.id, recipients: [{ membership_id: bk.membership_id, line_user_id: m.line_user_id }],
      messages: [{ type: 'text', text: b.approve ? `✅ ${bk.name} ${when} 預約已核准。` : `${bk.name} ${when} 預約未核准，點數已退回。` }],
    });
    return { ok: true };
  },

  async site_facility_settings({ sql }, c, b) {
    const siteId = requireSiteId(b);
    requireManager(c, siteId);
    await sql.query(
      `update sites set facility_monthly_points = $2, repair_committee_threshold = $3 where id = $1`,
      [siteId, int(b.facility_monthly_points ?? 10, '每月點數', 0, 1000), int(b.repair_committee_threshold ?? 10000, '核准門檻', 0, 100_000_000)],
    );
    return { ok: true };
  },
};

// =====================================================================
// 報修
// =====================================================================

async function ticketRecipients(sql: Sql, t: any): Promise<Recipient[]> {
  if (t.reporter_membership_id) {
    return sql.query(`select id as membership_id, line_user_id from memberships where id = $1 and status = 'active'`, [t.reporter_membership_id]);
  }
  if (t.reporter_guard_id) {
    return sql.query(`select null as membership_id, line_user_id from guards where id = $1 and active and line_user_id is not null`, [t.reporter_guard_id]);
  }
  return [];
}

async function committeeRecipients(sql: Sql, siteId: string): Promise<Recipient[]> {
  return sql.query(`select id as membership_id, line_user_id from memberships where site_id = $1 and role = 'committee' and status = 'active'`, [siteId]);
}

function actorOf(c: Caller, siteId: string): string {
  const m = c.memberships.find((x) => x.site_id === siteId && x.status === 'active' && x.role !== 'resident');
  if (m) return `membership:${m.id}`;
  if (c.guard) return `guard:${c.guard.id}`;
  const r = c.memberships.find((x) => x.site_id === siteId);
  return r ? `membership:${r.id}` : 'system';
}

async function loadTicket(sql: Sql, id: string, lock = false) {
  const [t] = await sql.query(`select * from repair_tickets where id = $1 ${lock ? 'for update' : ''}`, [uuid(id, '報修單')]);
  if (!t) throw new AppError('not_found', '找不到報修單');
  return t;
}

/** 改狀態＋寫 repair_events＋推播報修人 */
async function moveTicket(deps: Deps, t: any, to: string, actor: string, message: string | null, extra: Record<string, unknown> = {}) {
  const { sql, now } = deps;
  const sets = [
    'status = $2',
    `await_confirm_at = case when $2 = 'await_confirm' then $3::timestamptz else await_confirm_at end`,
    `closed_at = case when $2 in ('closed','rejected') then $3::timestamptz else closed_at end`,
    ...Object.keys(extra).map((k, i) => `${k} = $${i + 5}`),
  ];
  const [nt] = await sql.query(
    `update repair_tickets set ${sets.join(', ')} where id = $1 and status = $4 returning *`,
    [t.id, to, now(), t.status, ...Object.values(extra)],
  );
  if (!nt) throw new AppError('conflict', '報修單狀態已變更，請重新整理');
  await sql.query(`insert into repair_events (ticket_id, status, message, actor, created_at) values ($1,$2,$3,$4,$5)`, [t.id, to, message, actor, now()]);
  const text = `🔧 報修進度：${REPAIR_STATUS_LABEL[to]}\n${t.location}｜${REPAIR_CATEGORY_LABEL[t.category]}${message ? `\n${message}` : ''}${to === 'await_confirm' ? '\n請到報修頁確認是否修好並評分。' : ''}`;
  await sendMessages(deps, { siteId: t.site_id, kind: 'repair', refId: t.id, recipients: await ticketRecipients(sql, t), messages: [{ type: 'text', text }] });
  return nt;
}

/** 待住戶確認 7 天沒回應 → 自動結案 */
export async function autoCloseRepairs(deps: Deps): Promise<number> {
  const { sql, now } = deps;
  const rows = await sql.query(
    `update repair_tickets set status = 'closed', closed_at = $1 where status = 'await_confirm' and await_confirm_at <= $2 returning id`,
    [now(), new Date(now().getTime() - REPAIR_AUTO_CLOSE_DAYS * 86_400_000)],
  );
  for (const r of rows) {
    await sql.query(`insert into repair_events (ticket_id, status, message, actor, created_at) values ($1,'closed','住戶 7 天未回應，自動結案','system',$2)`, [r.id, now()]);
  }
  return rows.length;
}

/** 訪客紀錄保留 1 年，之後清除姓名與車號 */
export async function purgeVisitorPii(deps: Deps): Promise<number> {
  const { sql, now } = deps;
  const rows = await sql.query(
    `update visitors set visitor_name = '（已清除）', plate_no = null, token = null, pii_purged_at = $1
     where pii_purged_at is null and created_at < $2 returning id`,
    [now(), new Date(now().getTime() - 365 * 86_400_000)],
  );
  return rows.length;
}

const repairActions: Record<string, Handler> = {
  /** 住戶或保全開單 → 推播總幹事 */
  async repair_create(deps, c, b) {
    const { sql, now } = deps;
    const siteId = requireSiteId(b);
    await requireModule(sql, siteId, 'repairs');
    let unitId: string | null = null, membershipId: string | null = null, guardId: string | null = null;
    const units = await myActiveUnits(sql, c, siteId);
    if (b.unit_id) {
      const u = units.find((x) => x.unit_id === b.unit_id);
      if (!u) throw forbidden();
      unitId = u.unit_id;
      membershipId = u.membership_id;
    } else if (units.length && !b.as_guard) {
      membershipId = units[0].membership_id; // 公共區域，住戶身分
    } else {
      requireCounter(c, siteId); // 保全巡邏開單
      guardId = c.guard?.id ?? null;
    }
    const category = REPAIR_CATEGORIES.includes(b.category) ? b.category : 'other';
    const photos: string[] = Array.isArray(b.photos) ? b.photos : [];
    if (photos.length > 4) throw new AppError('bad_request', '照片最多 4 張');
    const id = crypto.randomUUID();
    const paths: string[] = [];
    for (let i = 0; i < photos.length; i++) paths.push(await uploadImage(deps, photos[i], (ext) => `${siteId}/repairs/${id}-${i + 1}.${ext}`));
    const location = str(b.location, '位置', 100);
    const [t] = await sql.query(
      `insert into repair_tickets (id, site_id, unit_id, reporter_membership_id, reporter_guard_id, location, category, description, photo_paths, created_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning *`,
      [id, siteId, unitId, membershipId, guardId, location, category, str(b.description, '描述', 2000), paths, now()],
    );
    await sql.query(`insert into repair_events (ticket_id, status, actor, created_at) values ($1,'received',$2,$3)`, [id, guardId ? `guard:${guardId}` : `membership:${membershipId}`, now()]);
    await sendMessages(deps, {
      siteId, kind: 'repair', refId: id, recipients: await siteManagerRecipients(sql, siteId),
      messages: [{ type: 'text', text: `🔧 新報修：${location}｜${REPAIR_CATEGORY_LABEL[category]}\n${t.description.slice(0, 100)}\n${deps.config.adminUrl}?tab=repairs` }],
    });
    return { id };
  },

  /** 住戶：我報的或我家的報修單 */
  async repair_my({ sql }, c, b) {
    const units = await myActiveUnits(sql, c, b.site_id ? requireSiteId(b) : undefined);
    if (!units.length) throw new AppError('not_bound', '請先綁定住戶', 403);
    return sql.query(
      `select id, site_id, unit_id, location, category, status, rating, created_at, closed_at, (reporter_membership_id = any($2::uuid[])) as mine
       from repair_tickets where unit_id = any($1::uuid[]) or reporter_membership_id = any($2::uuid[]) order by created_at desc limit 100`,
      [units.map((u) => u.unit_id), [...new Set(units.map((u) => u.membership_id))]],
    );
  },

  async repair_get(deps, c, b) {
    const { sql } = deps;
    const t = await loadTicket(sql, b.id);
    const units = await myActiveUnits(sql, c, t.site_id);
    const isReporter = units.some((u) => u.membership_id === t.reporter_membership_id || u.unit_id === t.unit_id) || (t.reporter_guard_id && c.guard?.id === t.reporter_guard_id);
    const staff = isManagerOf(c, t.site_id) || !!committeeOf(c, t.site_id);
    if (!isReporter && !staff) throw forbidden();
    const events = await sql.query(`select status, message, actor, created_at from repair_events where ticket_id = $1 order by id`, [t.id]);
    const [v] = t.vendor_id ? await sql.query(`select name, phone from vendors where id = $1`, [t.vendor_id]) : [null];
    const [u] = t.unit_id ? await sql.query(`select building, unit_no from units where id = $1`, [t.unit_id]) : [null];
    const [s] = await sql.query(`select repair_committee_threshold from sites where id = $1`, [t.site_id]);
    return {
      ...t, unit_text: u ? unitLabel(u.building, u.unit_no) : '公共區域', vendor: v, threshold: s.repair_committee_threshold,
      photos: await Promise.all(t.photo_paths.map((p: string) => signed(deps, p))),
      events: events.map((e) => ({ ...e, actor: staff ? e.actor : e.actor.split(':')[0] })),
      can_confirm: isReporter && t.status === 'await_confirm',
    };
  },

  /** 後台列表：依狀態、類別、天數篩選；超過 7 天未結案標紅 */
  async repair_list({ sql, now }, c, b) {
    const siteId = requireSiteId(b);
    requireStaff(c, siteId);
    const rows = await sql.query(
      `select t.id, t.location, t.category, t.status, t.estimated_cost, t.needs_committee, t.committee_approved_by, t.rating, t.created_at, t.closed_at,
              u.building, u.unit_no, v.name as vendor_name
       from repair_tickets t left join units u on u.id = t.unit_id left join vendors v on v.id = t.vendor_id
       where t.site_id = $1 and ($2::text is null or t.status = $2 or ($2 = 'open' and t.status not in ('closed','rejected')))
         and ($3::text is null or t.category = $3) and ($4::int is null or t.created_at <= $5::timestamptz - make_interval(days => $4))
       order by t.created_at desc limit 500`,
      [siteId, b.status || null, b.category || null, b.min_days ? Number(b.min_days) : null, now()],
    );
    return rows.map((r) => {
      const days = Math.floor((now().getTime() - new Date(r.created_at).getTime()) / 86_400_000);
      return {
        ...r, unit_text: r.building ? unitLabel(r.building, r.unit_no) : r.unit_no ? r.unit_no : '公共區域', days,
        overdue: !['closed', 'rejected'].includes(r.status) && days >= REPAIR_OVERDUE_DAYS,
        waiting_committee: r.needs_committee && !r.committee_approved_by && r.status === 'received',
      };
    });
  },

  async vendor_list({ sql }, c, b) {
    const siteId = requireSiteId(b);
    requireStaff(c, siteId);
    return sql.query(`select id, name, category, phone, active from vendors where site_id = $1 order by active desc, name`, [siteId]);
  },

  async vendor_save({ sql }, c, b) {
    const siteId = requireSiteId(b);
    requireManager(c, siteId);
    const vals = [str(b.name, '廠商名稱', 50), optStr(b.category, 30), optStr(b.phone, 30), b.active !== false];
    if (b.id) {
      const rows = await sql.query(`update vendors set name=$3, category=$4, phone=$5, active=$6 where id = $1 and site_id = $2 returning id`, [b.id, siteId, ...vals]);
      if (!rows.length) throw new AppError('not_found', '找不到廠商');
      return { id: b.id };
    }
    const [v] = await sql.query(`insert into vendors (site_id, name, category, phone, active) values ($1,$2,$3,$4,$5) returning id`, [siteId, ...vals]);
    return { id: v.id };
  },

  /** 派工：選廠商、填預估費用；超過門檻先送委員核准 */
  async repair_assign(deps, c, b) {
    const { sql, now } = deps;
    const t = await loadTicket(sql, b.id);
    requireManager(c, t.site_id);
    if (!['received', 'assigned'].includes(t.status)) throw new AppError('conflict', '目前狀態不能派工');
    const [v] = await sql.query(`select id, name from vendors where id = $1 and site_id = $2 and active`, [uuid(b.vendor_id, '廠商'), t.site_id]);
    if (!v) throw new AppError('not_found', '找不到廠商');
    const cost = b.estimated_cost === null || b.estimated_cost === undefined || b.estimated_cost === '' ? null : int(b.estimated_cost, '預估費用', 0, 100_000_000);
    const [s] = await sql.query(`select repair_committee_threshold from sites where id = $1`, [t.site_id]);
    const actor = actorOf(c, t.site_id);
    if (needsCommittee(cost, s.repair_committee_threshold)) {
      await sql.query(
        `update repair_tickets set vendor_id = $2, estimated_cost = $3, needs_committee = true, committee_approved_by = null, status = 'received' where id = $1`,
        [t.id, v.id, cost],
      );
      await sql.query(`insert into repair_events (ticket_id, message, actor, created_at) values ($1,$2,$3,$4)`,
        [t.id, `預估 ${cost} 元（${v.name}），超過 ${s.repair_committee_threshold} 元，送委員核准`, actor, now()]);
      await sendMessages(deps, {
        siteId: t.site_id, kind: 'repair', refId: t.id, recipients: await committeeRecipients(sql, t.site_id),
        messages: [{ type: 'text', text: `🔧 報修待核准：${t.location}｜${REPAIR_CATEGORY_LABEL[t.category]}\n廠商：${v.name}\n預估：${cost} 元\n${deps.config.adminUrl}?tab=repairs` }],
      });
      return { status: 'received', waiting_committee: true };
    }
    await sql.query(`update repair_tickets set vendor_id = $2, estimated_cost = $3, needs_committee = false where id = $1`, [t.id, v.id, cost]);
    if (t.status === 'assigned') {
      await sql.query(`insert into repair_events (ticket_id, message, actor, created_at) values ($1,$2,$3,$4)`, [t.id, `改派 ${v.name}`, actor, now()]);
      return { status: 'assigned' };
    }
    await moveTicket(deps, { ...t, vendor_id: v.id }, 'assigned', actor, `已派 ${v.name} 處理${optStr(b.message) ? `：${b.message}` : ''}`);
    return { status: 'assigned' };
  },

  /** 委員核准大額報修 */
  async repair_committee_decide(deps, c, b) {
    const { sql, now } = deps;
    const t = await loadTicket(sql, b.id);
    const cm = committeeOf(c, t.site_id);
    if (!cm) throw forbidden();
    if (!t.needs_committee || t.committee_approved_by || t.status !== 'received') throw new AppError('conflict', '這張單不需要核准');
    if (b.approve) {
      const [vendor] = await sql.query(`select name from vendors where id = $1`, [t.vendor_id]);
      await sql.query(`update repair_tickets set committee_approved_by = $2 where id = $1`, [t.id, cm.id]);
      await moveTicket(deps, t, 'assigned', `membership:${cm.id}`, `委員已核准，派 ${vendor?.name ?? '廠商'} 處理`);
    } else {
      await sql.query(`insert into repair_events (ticket_id, message, actor, created_at) values ($1,$2,$3,$4)`, [t.id, `委員未核准${optStr(b.message) ? `：${b.message}` : ''}`, `membership:${cm.id}`, now()]);
      await sendMessages(deps, {
        siteId: t.site_id, kind: 'repair', refId: t.id, recipients: await siteManagerRecipients(sql, t.site_id),
        messages: [{ type: 'text', text: `🔧 委員未核准報修：${t.location}，請重新評估。${optStr(b.message) ?? ''}` }],
      });
    }
    return { ok: true };
  },

  /** 總幹事推進狀態：處理中、待住戶確認、結案、不受理 */
  async repair_move(deps, c, b) {
    const t = await loadTicket(deps.sql, b.id);
    requireManager(c, t.site_id);
    if (!canManagerMove(t.status, b.to)) throw new AppError('conflict', `不能從「${REPAIR_STATUS_LABEL[t.status]}」改成「${REPAIR_STATUS_LABEL[b.to] ?? b.to}」`);
    if (b.to === 'in_progress' && t.needs_committee && !t.committee_approved_by) throw new AppError('conflict', '尚待委員核准');
    await moveTicket(deps, t, b.to, actorOf(c, t.site_id), optStr(b.message));
    return { ok: true };
  },

  /** 報修人確認：修好了 → 結案＋評分；沒修好 → 回到處理中 */
  async repair_confirm(deps, c, b) {
    const { sql } = deps;
    const t = await loadTicket(sql, b.id);
    const units = await myActiveUnits(sql, c, t.site_id);
    const reporter = units.find((u) => u.membership_id === t.reporter_membership_id || u.unit_id === t.unit_id);
    if (!reporter) throw forbidden();
    if (t.status !== 'await_confirm') throw new AppError('conflict', '目前不需要確認');
    if (b.fixed) {
      const rating = b.rating ? int(b.rating, '評分', 1, 5) : null;
      await moveTicket(deps, t, 'closed', `membership:${reporter.membership_id}`, optStr(b.message) ?? '住戶確認已修好', rating ? { rating } : {});
    } else {
      await moveTicket(deps, t, 'in_progress', `membership:${reporter.membership_id}`, `住戶回報尚未修好：${optStr(b.message) ?? ''}`);
      await sendMessages(deps, {
        siteId: t.site_id, kind: 'repair', refId: t.id, recipients: await siteManagerRecipients(sql, t.site_id),
        messages: [{ type: 'text', text: `🔧 住戶回報未修好：${t.location}\n${optStr(b.message) ?? ''}` }],
      });
    }
    return { ok: true };
  },

  async repair_comment({ sql, now }, c, b) {
    const t = await loadTicket(sql, b.id);
    const units = await myActiveUnits(sql, c, t.site_id);
    const isReporter = units.some((u) => u.membership_id === t.reporter_membership_id || u.unit_id === t.unit_id);
    if (!isReporter && !isManagerOf(c, t.site_id) && !committeeOf(c, t.site_id)) throw forbidden();
    await sql.query(`insert into repair_events (ticket_id, message, actor, created_at) values ($1,$2,$3,$4)`, [t.id, str(b.message, '留言', 500), actorOf(c, t.site_id), now()]);
    return { ok: true };
  },
};

export const community2Actions: Record<string, Handler> = { ...visitorActions, ...facilityActions, ...repairActions };
