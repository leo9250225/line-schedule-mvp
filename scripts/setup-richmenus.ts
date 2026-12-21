// 本機開發或「單一官方帳號」模式用：在一個帳號上建三組圖文選單並上傳圖片，印出 RICH_MENU_* 環境變數。
// 正式的多帳號環境不用這支：社區與客戶公司的選單由後台「開通精靈」自動建立。
// 用法：LINE_CHANNEL_ACCESS_TOKEN=... RESIDENT_LIFF_URL=... GUARD_LIFF_URL=... ADMIN_LIFF_URL=... node scripts/setup-richmenus.ts
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { buildRichMenu } from '../supabase/functions/_shared/richmenu.ts';

const token = process.env.LINE_CHANNEL_ACCESS_TOKEN;
if (!token) throw new Error('請設定 LINE_CHANNEL_ACCESS_TOKEN');
const dir = join(import.meta.dirname, '..', 'web', 'richmenu');
const spec = JSON.parse(readFileSync(join(dir, 'richmenus.json'), 'utf8'));

for (const key of ['resident', 'guard', 'manager']) {
  const res = await fetch('https://api.line.me/v2/bot/richmenu', {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(buildRichMenu(spec[key], process.env)),
  });
  if (!res.ok) throw new Error(`${key}: ${res.status} ${await res.text()}`);
  const { richMenuId } = await res.json();
  const img = join(dir, `${key}.png`);
  if (existsSync(img)) {
    const up = await fetch(`https://api-data.line.me/v2/bot/richmenu/${richMenuId}/content`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'image/png' }, body: readFileSync(img),
    });
    if (!up.ok) throw new Error(`${key} 圖片上傳失敗: ${up.status} ${await up.text()}`);
  } else {
    console.warn(`⚠️ ${key} 沒有圖片，選單建立了但在 LINE 上不會顯示，補圖後再上傳`);
  }
  console.log(`RICH_MENU_${key.toUpperCase()}=${richMenuId}`);
}
