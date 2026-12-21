// 建立三組圖文選單並上傳圖片，印出 RICH_MENU_* 環境變數。
// 用法：LINE_CHANNEL_ACCESS_TOKEN=... RESIDENT_LIFF_URL=... GUARD_LIFF_URL=... ADMIN_LIFF_URL=... \
//       node scripts/setup-richmenus.ts [圖片資料夾，預設 assets/richmenu，內含 resident.png guard.png manager.png]
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const token = process.env.LINE_CHANNEL_ACCESS_TOKEN;
if (!token) throw new Error('請設定 LINE_CHANNEL_ACCESS_TOKEN');
const imgDir = process.argv[2] ?? join(import.meta.dirname, '..', 'assets', 'richmenu');
const spec = JSON.parse(readFileSync(join(import.meta.dirname, 'richmenus.json'), 'utf8'));
const fill = (s: string) => s.replace(/\{(\w+)\}/g, (_, k) => process.env[k] ?? `{${k}}`);

for (const key of ['resident', 'guard', 'manager']) {
  const m = spec[key];
  const W = 2500, H = 843, cw = Math.floor(W / 3), ch = Math.floor(H / 2);
  const areas = m.buttons.map(([label, type, val]: string[], i: number) => ({
    bounds: { x: (i % 3) * cw, y: Math.floor(i / 3) * ch, width: cw, height: ch },
    action: type === 'uri' ? { type: 'uri', label: label.slice(0, 20), uri: fill(val) } : { type: 'message', label: label.slice(0, 20), text: val },
  }));
  const res = await fetch('https://api.line.me/v2/bot/richmenu', {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ size: { width: W, height: H }, selected: true, name: m.name, chatBarText: m.chatBarText, areas }),
  });
  if (!res.ok) throw new Error(`${key}: ${res.status} ${await res.text()}`);
  const { richMenuId } = await res.json();
  const img = imgDir && join(imgDir, `${key}.png`);
  if (img && existsSync(img)) {
    const up = await fetch(`https://api-data.line.me/v2/bot/richmenu/${richMenuId}/content`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'image/png' }, body: readFileSync(img),
    });
    if (!up.ok) throw new Error(`${key} 圖片上傳失敗: ${up.status} ${await up.text()}`);
  } else {
    console.warn(`⚠️ ${key} 沒有圖片，選單建立了但在 LINE 上不會顯示，補圖後再上傳`);
  }
  console.log(`RICH_MENU_${key.toUpperCase()}=${richMenuId}`);
}
