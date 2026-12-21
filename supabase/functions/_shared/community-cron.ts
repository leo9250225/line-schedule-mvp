// 社區模組排程工作（cron Edge Function 每 5 分鐘呼叫一次）
import type { Deps } from './deps.ts';
import { localParts } from './logic.ts';
import { groupParcelsForNotify, PARCEL_REMIND_DAYS } from './community-logic.ts';
import { pushNotice } from './community.ts';
import { sendMessages, unitRecipients } from './notify.ts';
import { parcelFlex, unitLabel } from './community-logic.ts';
import { autoCloseRepairs, drawLotteries, grantMonthlyPoints, purgeVisitorPii } from './community2.ts';
import { residentUrl } from './channels.ts';
import { checkQuotas } from './platform.ts';
import { generateMonthlyBills, remindFees } from './community3.ts';

/** 包裹合併推播：同一戶尚未通知的件，最早一件滿 5 分鐘就整戶推一則 */
export async function notifyParcels(deps: Deps): Promise<number> {
  const { sql, now } = deps;
  const pending = await sql.query(
    `select id, unit_id, kind, logged_at from parcels where status = 'waiting' and direction = 'in' and notified_at is null`,
  );
  const due = groupParcelsForNotify(pending as any, now());
  let pushes = 0;
  for (const [unitId, ids] of due) {
    // 先標記再推，避免兩個 cron 同時跑時重複推播
    const claimed = await sql.query(`update parcels set notified_at = $2 where id = any($1::uuid[]) and notified_at is null returning id`, [ids, now()]);
    if (!claimed.length) continue;
    await pushUnitParcels(deps, unitId, claimed.map((r) => r.id), false);
    pushes++;
  }
  return pushes;
}

/** 3 天未領再提醒一次（只在早上 9 點那一輪跑） */
export async function remindParcels(deps: Deps): Promise<number> {
  const { sql, now } = deps;
  const rows = await sql.query(
    `update parcels set reminded_at = $1
     where status = 'waiting' and direction = 'in' and reminded_at is null and notified_at is not null and logged_at <= $2
     returning id, unit_id`,
    [now(), new Date(now().getTime() - PARCEL_REMIND_DAYS * 86_400_000)],
  );
  const byUnit = new Map<string, string[]>();
  for (const r of rows) byUnit.set(r.unit_id, [...(byUnit.get(r.unit_id) ?? []), r.id]);
  for (const [unitId, ids] of byUnit) await pushUnitParcels(deps, unitId, ids, true);
  return byUnit.size;
}

async function pushUnitParcels(deps: Deps, unitId: string, ids: string[], reminder: boolean) {
  const { sql } = deps;
  const [u] = await sql.query(`select u.site_id, u.building, u.unit_no, s.name as site_name from units u join sites s on s.id = u.site_id where u.id = $1`, [unitId]);
  const ps = await sql.query(`select kind, photo_path from parcels where id = any($1::uuid[]) order by logged_at`, [ids]);
  const [{ n }] = await sql.query(`select count(*)::int as n from parcels where unit_id = $1 and status = 'waiting'`, [unitId]);
  const thumb = ps.find((p) => p.photo_path)?.photo_path;
  const msg = parcelFlex({
    siteName: u.site_name, unitText: unitLabel(u.building, u.unit_no), count: reminder ? ids.length : n, kinds: ps.map((p) => p.kind),
    thumbUrl: thumb ? await deps.storage.signedUrl(thumb, 7 * 86400) : undefined,
    liffUrl: `${await residentUrl(deps, u.site_id)}?page=parcels&site=${u.site_id}`, reminder,
  });
  await sendMessages(deps, { siteId: u.site_id, kind: 'parcel', refId: ids[0], recipients: await unitRecipients(sql, [unitId]), messages: [msg] });
}

/** 預約發布時間到了的緊急／停水停電公告 → 推播 */
export async function pushScheduledNotices(deps: Deps): Promise<number> {
  const { sql, now } = deps;
  const rows = await sql.query(
    `select id from notices where pushed_at is null and category in ('urgent','outage') and publish_at <= $1 and (expire_at is null or expire_at > $1)`,
    [now()],
  );
  let n = 0;
  for (const r of rows) if (await pushNotice(deps, r.id)) n++;
  return n;
}

export async function runCommunityCron(deps: Deps) {
  const { hour } = localParts(deps.now(), deps.config.timeZone);
  const result: Record<string, number> = {};
  result.parcel_pushes = await notifyParcels(deps);
  result.notice_pushes = await pushScheduledNotices(deps);
  // 公告下架不需要排程：查詢時就依 expire_at 過濾，時間到自動隱藏
  result.lottery_draws = await drawLotteries(deps);
  result.points_granted = await grantMonthlyPoints(deps); // 每月 1 日發點；重跑不會重複
  result.bills_created = await generateMonthlyBills(deps); // 每月 1 日開管理費帳單（不推播）；重跑不會重複
  if (hour === 9) {
    result.parcel_reminders = await remindParcels(deps);
    result.repairs_auto_closed = await autoCloseRepairs(deps);
    result.quota_checked = await checkQuotas(deps); // 每個官方帳號一天查一次當月則數，到 80% 提醒
  }
  if (hour === 10) result.fee_reminders = await remindFees(deps); // 到期前 3 天、逾期 7 天
  if (hour === 3) result.visitors_purged = await purgeVisitorPii(deps);
  return result;
}
