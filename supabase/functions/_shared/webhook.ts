// LINE webhook：關鍵字用免費的 Reply 回覆、postback 處理核准按鈕
import type { Deps, LineMessage } from './deps.ts';
import { loadCaller } from './auth.ts';
import { decideMember } from './community.ts';
import { decideVisitor } from './community2.ts';
import { PARCEL_KIND_LABEL, unitLabel } from './community-logic.ts';
import { AppError } from './deps.ts';

/** 驗證 X-Line-Signature（HMAC-SHA256, base64） */
export async function verifySignature(channelSecret: string, rawBody: string, signature: string | null): Promise<boolean> {
  if (!signature) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(channelSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(rawBody)));
  let s = '';
  for (const b of sig) s += String.fromCharCode(b);
  const expected = btoa(s);
  if (expected.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}

async function parcelReply(deps: Deps, userId: string): Promise<LineMessage[]> {
  const rows = await deps.sql.query(
    `select s.name as site_name, s.id as site_id, u.building, u.unit_no, p.kind, p.location
     from memberships m join unit_residents ur on ur.membership_id = m.id join units u on u.id = ur.unit_id join sites s on s.id = m.site_id
     join parcels p on p.unit_id = u.id and p.status = 'waiting'
     where m.line_user_id = $1 and m.role = 'resident' and m.status = 'active' and ur.status = 'active' order by s.name, u.unit_no, p.logged_at`,
    [userId],
  );
  const [bound] = await deps.sql.query(
    `select 1 from memberships m join unit_residents ur on ur.membership_id = m.id where m.line_user_id = $1 and m.role = 'resident' and m.status = 'active' and ur.status = 'active' limit 1`,
    [userId],
  );
  if (!bound) return [{ type: 'text', text: `您還沒有綁定住戶，請先開啟住戶頁綁定：\n${deps.config.residentLiffUrl}?page=bind` }];
  if (!rows.length) return [{ type: 'text', text: '目前沒有待領的包裹。' }];
  const groups = new Map<string, string[]>();
  for (const r of rows) {
    const k = `${r.site_name} ${unitLabel(r.building, r.unit_no)}`;
    groups.set(k, [...(groups.get(k) ?? []), `・${PARCEL_KIND_LABEL[r.kind] ?? r.kind}${r.location ? `（${r.location}）` : ''}`]);
  }
  const text = [...groups].map(([k, items]) => `${k} 待領 ${items.length} 件\n${items.join('\n')}`).join('\n\n');
  return [{ type: 'text', text: `${text}\n\n領件 QR Code：${deps.config.residentLiffUrl}?page=parcels`.slice(0, 4900) }];
}

const HELP = '請使用下方選單操作：\n・公告、包裹、訪客、公設、報修都在「住戶頁」\n・輸入「包裹」可查詢待領件數';
/** 關鍵字 → 頁面連結（Reply 免費） */
const LINKS: Record<string, [string, string]> = {
  '報修': ['線上報修', 'repairs'], '訪客': ['訪客預約', 'visitors'], '公設': ['公設預約', 'facilities'], '公告': ['社區公告', 'notices'],
};

export async function handleWebhookEvents(deps: Deps, events: any[]): Promise<void> {
  for (const ev of events) {
    const userId: string | undefined = ev.source?.userId;
    if (!userId) continue;
    try {
      if (ev.type === 'message' && ev.message?.type === 'text') {
        const text = String(ev.message.text).trim();
        if (text === '包裹') await deps.line.reply(ev.replyToken, await parcelReply(deps, userId));
        else if (Object.hasOwn(LINKS, text)) {
          const [name, page] = LINKS[text];
          await deps.line.reply(ev.replyToken, [{ type: 'text', text: `${name}請點：\n${deps.config.residentLiffUrl}?page=${page}` }]);
        } else if (text === '交班') await deps.line.reply(ev.replyToken, [{ type: 'text', text: `交班事項請點：\n${deps.config.guardLiffUrl}?tab=counter&v=visitors` }]);
        else await deps.line.reply(ev.replyToken, [{ type: 'text', text: HELP }]);
      } else if (ev.type === 'postback') {
        const p = new URLSearchParams(ev.postback?.data ?? '');
        if (p.get('act') === 'visitor') {
          const caller = await loadCaller(deps.sql, userId);
          let msg = p.get('ok') === '1' ? '已同意，管理中心會讓訪客上樓。' : '已拒絕，管理中心會婉拒訪客。';
          try {
            await decideVisitor(deps, caller, p.get('id') ?? '', p.get('ok') === '1');
          } catch (e) {
            msg = e instanceof AppError ? e.message : '處理失敗，請直接聯絡管理中心';
          }
          await deps.line.reply(ev.replyToken, [{ type: 'text', text: msg }]);
        } else if (p.get('act') === 'member') {
          const caller = await loadCaller(deps.sql, userId);
          let msg = p.get('ok') === '1' ? '已同意。' : '已拒絕。';
          try {
            await decideMember(deps, caller, p.get('u') ?? '', p.get('m') ?? '', p.get('ok') === '1');
          } catch (e) {
            msg = e instanceof AppError ? e.message : '處理失敗，請改用後台操作';
          }
          await deps.line.reply(ev.replyToken, [{ type: 'text', text: msg }]);
        }
      } else if (ev.type === 'follow') {
        await deps.line.reply(ev.replyToken, [{ type: 'text', text: `歡迎！住戶請開啟綁定頁輸入社區代碼、戶號與驗證碼：\n${deps.config.residentLiffUrl}?page=bind` }]);
      }
    } catch (e) {
      console.error('webhook event 失敗', e);
    }
  }
}
