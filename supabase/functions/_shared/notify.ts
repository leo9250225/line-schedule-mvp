// 主動推播＋寫 notification_log（每次 API 呼叫一列，recipients＝計則數）
import type { Deps, LineMessage, Sql } from './deps.ts';
import { chunk } from './community-logic.ts';
import { type Sender, senderForCompany, senderForSite, siteCompany } from './channels.ts';

export interface Recipient { membership_id: string | null; line_user_id: string }

/** 某戶目前有效的住戶（同一 LINE 帳號只算一次） */
export async function unitRecipients(sql: Sql, unitIds: string[]): Promise<Recipient[]> {
  const rows = await sql.query<Recipient>(
    `select distinct on (m.line_user_id) m.id as membership_id, m.line_user_id
     from unit_residents ur join memberships m on m.id = ur.membership_id
     where ur.unit_id = any($1::uuid[]) and ur.status = 'active' and m.status = 'active' and m.role = 'resident'`,
    [unitIds],
  );
  return rows;
}

export async function siteResidentRecipients(sql: Sql, siteId: string): Promise<Recipient[]> {
  return sql.query<Recipient>(
    `select distinct on (m.line_user_id) m.id as membership_id, m.line_user_id
     from memberships m join unit_residents ur on ur.membership_id = m.id
     where m.site_id = $1 and m.role = 'resident' and m.status = 'active' and ur.status = 'active'`,
    [siteId],
  );
}

export async function siteManagerRecipients(sql: Sql, siteId: string): Promise<Recipient[]> {
  return sql.query<Recipient>(
    `select id as membership_id, line_user_id from memberships where site_id = $1 and role = 'manager' and status = 'active'`,
    [siteId],
  );
}

/**
 * 一人用 push，多人用 multicast（每 500 人一批）。回傳 API 呼叫次數。
 * 有 membership 的收件人（住戶、總幹事、委員）用社區帳號送；沒有的（保全）用客戶公司員工帳號送。
 * 同一個人兩邊都有身分時，各自從對的帳號收訊息。
 */
export async function sendMessages(
  deps: Deps,
  opts: { siteId: string | null; companyId?: string | null; kind: string; refId?: string | null; recipients: Recipient[]; messages: LineMessage[] },
): Promise<number> {
  const uniq = new Map<string, Recipient>();
  for (const r of opts.recipients) {
    const k = `${r.membership_id ? 'm' : 'g'}:${r.line_user_id}`;
    if (!uniq.has(k)) uniq.set(k, r);
  }
  const community = [...uniq.values()].filter((r) => r.membership_id);
  const staff = [...uniq.values()].filter((r) => !r.membership_id);
  let calls = 0;
  if (community.length) calls += await sendVia(deps, await senderForSite(deps, opts.siteId), community, opts);
  if (staff.length) {
    const companyId = opts.companyId ?? (opts.siteId ? await siteCompany(deps.sql, opts.siteId) : null);
    calls += await sendVia(deps, await senderForCompany(deps, companyId), staff, opts);
  }
  return calls;
}

async function sendVia(
  deps: Deps, sender: Sender | null, list: Recipient[],
  opts: { siteId: string | null; kind: string; refId?: string | null; messages: LineMessage[] },
): Promise<number> {
  if (!sender) { console.warn(`沒有可用的 LINE 帳號，略過 ${opts.kind} 推播 ${list.length} 人`); return 0; }
  let calls = 0;
  for (const batch of chunk(list, 500)) {
    const api = batch.length === 1 ? 'push' : 'multicast';
    if (api === 'push') await sender.line.push(batch[0].line_user_id, opts.messages);
    else await sender.line.multicast(batch.map((r) => r.line_user_id), opts.messages);
    calls++;
    await deps.sql.query(
      `insert into notification_log (site_id, kind, api, recipients, ref_id, membership_ids, channel_id) values ($1,$2,$3,$4,$5,$6,$7)`,
      [opts.siteId, opts.kind, api, batch.length, opts.refId ?? null, batch.map((r) => r.membership_id).filter(Boolean), sender.channelId],
    );
  }
  return calls;
}
