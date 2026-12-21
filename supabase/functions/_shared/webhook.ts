// LINE webhook：關鍵字用免費的 Reply 回覆、postback 處理核准按鈕
// 所有官方帳號共用同一個網址 /functions/v1/line-webhook?ch=<line_channels.id>：
// 先用 ch 找帳號、用它的 channel secret 驗簽章，再比對 destination，依帳號所屬社區處理事件。
import type { Deps, Line, LineMessage } from './deps.ts';
import { channelLine, guardUrl, loadChannel, readSecret, residentUrl, type ChannelRow } from './channels.ts';
import { loadCaller } from './auth.ts';
import { decideMember } from './community.ts';
import { decideVisitor } from './community2.ts';
import { PARCEL_KIND_LABEL, unitLabel } from './community-logic.ts';
import { AppError } from './deps.ts';
import { feeReply } from './community3.ts';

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

/** webhook 請求：回傳 HTTP 狀態。沒帶 ch 時用預設帳號（本機開發／單一帳號模式） */
export async function handleWebhookRequest(
  deps: Deps, req: { ch: string | null; signature: string | null; raw: string; defaultSecret?: string },
): Promise<{ status: number; body: string }> {
  let channel: ChannelRow | null = null;
  let secret: string;
  let line: Line | null;
  if (req.ch) {
    channel = await loadChannel(deps.sql, req.ch);
    if (!channel) return { status: 404, body: 'Unknown channel' };
    secret = await readSecret(deps, channel.secret_vault_id);
  } else {
    if (!req.defaultSecret || !deps.line) return { status: 404, body: 'Missing ch' };
    secret = req.defaultSecret;
  }
  if (!(await verifySignature(secret, req.raw, req.signature))) return { status: 401, body: 'Bad signature' };
  let body: any;
  try { body = JSON.parse(req.raw || '{}'); } catch { return { status: 400, body: 'Bad JSON' }; }
  // 防止網址被拿去冒用：destination 必須是這個帳號的 bot userId（開通精靈查 bot info 後才知道，之前跳過）
  if (channel?.bot_user_id && body.destination !== channel.bot_user_id) return { status: 401, body: 'Wrong destination' };
  if (channel && !channel.setup_checks?.webhook_signature) {
    await deps.sql.query(`update line_channels set setup_checks = setup_checks || '{"webhook_signature": true}' where id = $1`, [channel.id]);
  }
  line = channel ? await channelLine(deps, channel) : deps.line;
  await handleWebhookEvents(deps, body.events ?? [], { line: line!, channel });
  return { status: 200, body: 'OK' };
}

async function parcelReply(deps: Deps, userId: string, siteId: string | null): Promise<LineMessage[]> {
  const rows = await deps.sql.query(
    `select s.name as site_name, s.id as site_id, u.building, u.unit_no, p.kind, p.location
     from memberships m join unit_residents ur on ur.membership_id = m.id join units u on u.id = ur.unit_id join sites s on s.id = m.site_id
     join parcels p on p.unit_id = u.id and p.status = 'waiting'
     where m.line_user_id = $1 and m.role = 'resident' and m.status = 'active' and ur.status = 'active' and ($2::uuid is null or m.site_id = $2)
     order by s.name, u.unit_no, p.logged_at`,
    [userId, siteId],
  );
  const [bound] = await deps.sql.query(
    `select 1 from memberships m join unit_residents ur on ur.membership_id = m.id
     where m.line_user_id = $1 and m.role = 'resident' and m.status = 'active' and ur.status = 'active' and ($2::uuid is null or m.site_id = $2) limit 1`,
    [userId, siteId],
  );
  const url = await residentUrl(deps, siteId);
  if (!bound) return [{ type: 'text', text: `您還沒有綁定住戶，請先開啟住戶頁綁定：\n${url}?page=bind` }];
  if (!rows.length) return [{ type: 'text', text: '目前沒有待領的包裹。' }];
  const groups = new Map<string, string[]>();
  for (const r of rows) {
    const k = `${r.site_name} ${unitLabel(r.building, r.unit_no)}`;
    groups.set(k, [...(groups.get(k) ?? []), `・${PARCEL_KIND_LABEL[r.kind] ?? r.kind}${r.location ? `（${r.location}）` : ''}`]);
  }
  const text = [...groups].map(([k, items]) => `${k} 待領 ${items.length} 件\n${items.join('\n')}`).join('\n\n');
  return [{ type: 'text', text: `${text}\n\n領件 QR Code：${url}?page=parcels`.slice(0, 4900) }];
}

const HELP = '請使用下方選單操作：\n・公告、包裹、訪客、公設、報修、管理費、投票都在「住戶頁」\n・輸入「包裹」可查詢待領件數、「管理費」查本期金額';
const STAFF_HELP = '請使用下方選單操作：\n・櫃台（包裹、訪客）、班表、劃休都在「保全頁」\n・輸入「交班」可開啟交班事項';
/** 關鍵字 → 頁面連結（Reply 免費） */
const LINKS: Record<string, [string, string]> = {
  '報修': ['線上報修', 'repairs'], '訪客': ['訪客預約', 'visitors'], '公設': ['公設預約', 'facilities'], '公告': ['社區公告', 'notices'], '投票': ['社區意見調查', 'votes'],
};

export async function handleWebhookEvents(deps: Deps, events: any[], ctx?: { line: Line; channel: ChannelRow | null }): Promise<void> {
  const line = ctx?.line ?? deps.line;
  if (!line) return;
  const channel = ctx?.channel ?? null;
  const siteId = channel?.kind === 'community' ? channel.site_id : null;
  const isCompany = channel?.kind === 'company';
  const reply = (token: string, text: string) => line.reply(token, [{ type: 'text', text }]);
  for (const ev of events) {
    const userId: string | undefined = ev.source?.userId;
    if (!userId) continue;
    try {
      if (ev.type === 'message' && ev.message?.type === 'text') {
        const text = String(ev.message.text).trim();
        if (text === '交班' || isCompany) {
          const url = await guardUrl(deps, channel?.company_id ?? null);
          await reply(ev.replyToken, text === '交班' ? `交班事項請點：\n${url}?tab=counter&v=visitors` : `${STAFF_HELP}\n${url}`);
        } else if (text === '包裹') await line.reply(ev.replyToken, await parcelReply(deps, userId, siteId));
        else if (text === '管理費' || text === '繳費') await reply(ev.replyToken, await feeReply(deps, userId, siteId));
        else if (Object.hasOwn(LINKS, text)) {
          const [name, page] = LINKS[text];
          await reply(ev.replyToken, `${name}請點：\n${await residentUrl(deps, siteId)}?page=${page}`);
        } else await reply(ev.replyToken, HELP);
      } else if (ev.type === 'postback') {
        const p = new URLSearchParams(ev.postback?.data ?? '');
        if (p.get('act') === 'visitor') {
          const caller = await loadCaller(deps, userId);
          let msg = p.get('ok') === '1' ? '已同意，管理中心會讓訪客上樓。' : '已拒絕，管理中心會婉拒訪客。';
          try {
            await decideVisitor(deps, caller, p.get('id') ?? '', p.get('ok') === '1');
          } catch (e) {
            msg = e instanceof AppError ? e.message : '處理失敗，請直接聯絡管理中心';
          }
          await reply(ev.replyToken, msg);
        } else if (p.get('act') === 'member') {
          const caller = await loadCaller(deps, userId);
          let msg = p.get('ok') === '1' ? '已同意。' : '已拒絕。';
          try {
            await decideMember(deps, caller, p.get('u') ?? '', p.get('m') ?? '', p.get('ok') === '1');
          } catch (e) {
            msg = e instanceof AppError ? e.message : '處理失敗，請改用後台操作';
          }
          await reply(ev.replyToken, msg);
        }
      } else if (ev.type === 'follow') {
        if (isCompany) {
          await reply(ev.replyToken, `歡迎！保全請開啟保全頁，輸入員工編號與綁定碼：\n${await guardUrl(deps, channel!.company_id)}`);
        } else {
          const [s] = siteId ? await deps.sql.query(`select code from sites where id = $1`, [siteId]) : [null];
          await reply(ev.replyToken, `歡迎！住戶請開啟綁定頁輸入${s ? '' : '社區代碼、'}戶號與驗證碼：\n${await residentUrl(deps, siteId)}?page=bind${s ? `&code=${encodeURIComponent(s.code)}` : ''}`);
        }
      }
    } catch (e) {
      console.error('webhook event 失敗', e);
    }
  }
}
