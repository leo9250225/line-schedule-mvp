// 依身分切換圖文選單（per-user rich menu）
import type { Deps } from './deps.ts';

/**
 * 一個 LINE 帳號可能同時是總幹事、保全、住戶。圖文選單一次只能掛一組，
 * 優先順序：總幹事／委員／公司主管 → 保全 → 住戶；都不是就解除。
 * （各頁面內仍可切換身分，資料依所選身分顯示。）
 */
export async function pickRichMenu(deps: Deps, lineUserId: string): Promise<'manager' | 'guard' | 'resident' | null> {
  const [r] = await deps.sql.query(
    `select
       exists(select 1 from memberships where line_user_id = $1 and role in ('manager','committee') and status = 'active') as staff,
       exists(select 1 from guards where line_user_id = $1 and active and role = 'admin') as admin,
       exists(select 1 from guards where line_user_id = $1 and active) as guard,
       exists(select 1 from memberships m join unit_residents ur on ur.membership_id = m.id
              where m.line_user_id = $1 and m.role = 'resident' and m.status = 'active' and ur.status = 'active') as resident`,
    [lineUserId],
  );
  if (r.staff || r.admin) return 'manager';
  if (r.guard) return 'guard';
  if (r.resident) return 'resident';
  return null;
}

export async function syncRichMenu(deps: Deps, lineUserId: string): Promise<void> {
  const which = await pickRichMenu(deps, lineUserId);
  const id = which ? deps.config.richMenus[which] : undefined;
  try {
    if (id) await deps.line.linkRichMenu(lineUserId, id);
    else await deps.line.unlinkRichMenu(lineUserId);
  } catch (e) {
    console.error('rich menu 切換失敗', e); // 不影響主要流程
  }
}
