// api Edge Function 的 action 分派
import { AppError, type Deps } from './deps.ts';
import { loadCaller } from './auth.ts';
import { scheduleActions } from './service.ts';
import { communityActions } from './community.ts';
import { community2Actions } from './community2.ts';

const actions = { ...scheduleActions, ...communityActions, ...community2Actions };

export async function handleApi(deps: Deps, req: { action?: string; idToken?: string; [k: string]: unknown }): Promise<{ status: number; body: unknown }> {
  try {
    const fn = req.action && Object.hasOwn(actions, req.action) ? actions[req.action] : null;
    if (!fn) throw new AppError('unknown_action', '不支援的操作');
    const lineUserId = await deps.verifyIdToken(String(req.idToken ?? ''));
    const caller = await loadCaller(deps.sql, lineUserId);
    const data = await fn(deps, caller, req);
    return { status: 200, body: { ok: true, data } };
  } catch (e) {
    if (e instanceof AppError) return { status: e.status, body: { ok: false, error: e.code, message: e.message } };
    console.error(e);
    return { status: 500, body: { ok: false, error: 'internal', message: '系統錯誤，請稍後再試' } };
  }
}

export const actionNames = Object.keys(actions);
