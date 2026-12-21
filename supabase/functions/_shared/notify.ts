// 主動推播＋寫 notification_log（每次 API 呼叫一列，recipients＝計則數）
import type { Deps, LineMessage, Sql } from './deps.ts';
import { chunk } from './community-logic.ts';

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

/** 一人用 push，多人用 multicast（每 500 人一批）。回傳 API 呼叫次數 */
export async function sendMessages(
  deps: Deps,
  opts: { siteId: string | null; kind: string; refId?: string | null; recipients: Recipient[]; messages: LineMessage[] },
): Promise<number> {
  const uniq = new Map<string, Recipient>();
  for (const r of opts.recipients) if (!uniq.has(r.line_user_id)) uniq.set(r.line_user_id, r);
  const list = [...uniq.values()];
  if (list.length === 0) return 0;
  let calls = 0;
  for (const batch of chunk(list, 500)) {
    const api = batch.length === 1 ? 'push' : 'multicast';
    if (api === 'push') await deps.line.push(batch[0].line_user_id, opts.messages);
    else await deps.line.multicast(batch.map((r) => r.line_user_id), opts.messages);
    calls++;
    await deps.sql.query(
      `insert into notification_log (site_id, kind, api, recipients, ref_id, membership_ids) values ($1,$2,$3,$4,$5,$6)`,
      [opts.siteId, opts.kind, api, batch.length, opts.refId ?? null, batch.map((r) => r.membership_id).filter(Boolean)],
    );
  }
  return calls;
}
