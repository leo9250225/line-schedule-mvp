// api Edge Function 的 action 分派
import { AppError, type Deps } from './deps.ts';
import { loadCaller } from './auth.ts';
import { scheduleActions } from './service.ts';
import { communityActions } from './community.ts';
import { community2Actions } from './community2.ts';
import { platformActions } from './platform.ts';
import { community3Actions } from './community3.ts';
import { channelByLiff } from './channels.ts';

const actions = { ...scheduleActions, ...communityActions, ...community2Actions, ...community3Actions, ...platformActions };

export async function handleApi(deps: Deps, req: { action?: string; idToken?: string; [k: string]: unknown }): Promise<{ status: number; body: unknown }> {
  try {
    const fn = req.action && Object.hasOwn(actions, req.action) ? actions[req.action] : null;
    if (!fn) throw new AppError('unknown_action', '不支援的操作');
    // LIFF 屬於哪個官方帳號：用它的 LINE Login channel 驗 ID Token，也由此得知是哪個社區／公司
    const ch = typeof req.entry_liff === 'string' && req.entry_liff ? await channelByLiff(deps.sql, req.entry_liff) : null;
    if (req.entry_liff && !ch) throw new AppError('unknown_liff', '這個 LINE 入口尚未設定，請洽管理中心', 400);
    const lineUserId = await deps.verifyIdToken(String(req.idToken ?? ''), ch?.login_channel_id);
    const caller = await loadCaller(deps, lineUserId, ch && { id: ch.id, company_id: ch.company_id, site_id: ch.site_id, kind: ch.kind, setup_status: ch.setup_status });
    const data = await fn(deps, caller, req);
    return { status: 200, body: { ok: true, data } };
  } catch (e) {
    if (e instanceof AppError) return { status: e.status, body: { ok: false, error: e.code, message: e.message } };
    console.error(e);
    return { status: 500, body: { ok: false, error: 'internal', message: '系統錯誤，請稍後再試' } };
  }
}

export const actionNames = Object.keys(actions);
