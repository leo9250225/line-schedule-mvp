// 圖文選單：依身分切換（per-user rich menu），每個官方帳號各掛各的
// 社區帳號：總幹事／委員 → manager，住戶 → resident；客戶公司員工帳號：保全 → guard。
import type { Deps } from './deps.ts';
import { channelLine, type ChannelRow } from './channels.ts';

type MenuKey = 'manager' | 'guard' | 'resident';

/** 單一預設帳號時（本機開發、尚未開通）的優先順序：總幹事／委員／公司主管 → 保全 → 住戶 */
export async function pickRichMenu(deps: Deps, lineUserId: string): Promise<MenuKey | null> {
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

/** 某社區帳號上，這個人該掛哪一組 */
async function communityMenu(deps: Deps, lineUserId: string, siteId: string): Promise<MenuKey | null> {
  const [r] = await deps.sql.query(
    `select
       exists(select 1 from memberships where line_user_id = $1 and site_id = $2 and role in ('manager','committee') and status = 'active') as staff,
       exists(select 1 from memberships m join unit_residents ur on ur.membership_id = m.id
              where m.line_user_id = $1 and m.site_id = $2 and m.role = 'resident' and m.status = 'active' and ur.status = 'active') as resident`,
    [lineUserId, siteId],
  );
  return r.staff ? 'manager' : r.resident ? 'resident' : null;
}

async function apply(deps: Deps, ch: ChannelRow, lineUserId: string, key: MenuKey | null) {
  const line = await channelLine(deps, ch);
  const id = key ? ch.rich_menu_ids?.[key] : undefined;
  if (id) await line.linkRichMenu(lineUserId, id);
  else await line.unlinkRichMenu(lineUserId); // 沒有身分就回到帳號預設選單
}

export async function syncRichMenu(deps: Deps, lineUserId: string): Promise<void> {
  try {
    const siteRows = await deps.sql.query(`select distinct site_id from memberships where line_user_id = $1`, [lineUserId]);
    const [guard] = await deps.sql.query(`select company_id from guards where line_user_id = $1 and active`, [lineUserId]);
    let uncovered = false; // 有身分所在的社區／公司還沒開通自己的帳號
    for (const { site_id } of siteRows) {
      const [ch] = await deps.sql.query(`select * from line_channels where site_id = $1 and kind = 'community' and active and setup_status = 'live'`, [site_id]);
      if (ch) await apply(deps, ch, lineUserId, await communityMenu(deps, lineUserId, site_id));
      else uncovered = true;
    }
    if (guard) {
      const [ch] = await deps.sql.query(`select * from line_channels where company_id = $1 and kind = 'company' and active and setup_status = 'live'`, [guard.company_id]);
      if (ch) await apply(deps, ch, lineUserId, 'guard');
      else uncovered = true;
    }
    if (deps.line && (uncovered || (!siteRows.length && !guard))) {
      const which = await pickRichMenu(deps, lineUserId);
      const id = which ? deps.config.richMenus[which] : undefined;
      if (id) await deps.line.linkRichMenu(lineUserId, id);
      else await deps.line.unlinkRichMenu(lineUserId);
    }
  } catch (e) {
    console.error('rich menu 切換失敗', e); // 不影響主要流程
  }
}

// ---------- 建立圖文選單（開通精靈與 scripts/setup-richmenus.ts 共用） ----------

export interface MenuSpec { name: string; chatBarText: string; buttons: [string, 'uri' | 'message', string][] }

/** 2500x843、2 列 x 3 欄；網址裡的 {RESIDENT_LIFF_URL} 等用 urls 替換 */
export function buildRichMenu(m: MenuSpec, urls: Record<string, string | undefined>) {
  const W = 2500, H = 843, cw = Math.floor(W / 3), rh = Math.floor(H / 2);
  const fill = (s: string) => s.replace(/\{(\w+)\}/g, (_, k) => urls[k] ?? `{${k}}`);
  return {
    size: { width: W, height: H }, selected: true, name: m.name, chatBarText: m.chatBarText,
    areas: m.buttons.map(([label, type, val], i) => ({
      bounds: { x: (i % 3) * cw, y: Math.floor(i / 3) * rh, width: cw, height: rh },
      action: type === 'uri' ? { type: 'uri', label: label.slice(0, 20), uri: fill(val) } : { type: 'message', label: label.slice(0, 20), text: val },
    })),
  };
}
