// 多官方帳號：依社區／客戶公司找對應的 LINE 帳號、讀 Vault 密鑰、組出 LIFF 網址
// 規則：通知住戶、總幹事、委員用「社區帳號」；通知保全用「客戶公司的員工帳號」。
// 社區還沒開通（沒有 live 的帳號）時退回預設帳號 deps.line（本機開發）；沒有預設就不推播。
import type { Deps, Line, Sql } from './deps.ts';

export interface ChannelRow {
  id: string; company_id: string; site_id: string | null; kind: 'company' | 'community';
  bot_user_id: string | null; basic_id: string | null; display_name: string | null;
  login_channel_id: string; liff_id: string; secret_vault_id: string; token_vault_id: string;
  rich_menu_ids: Record<string, string>; plan: string | null; setup_status: 'draft' | 'verified' | 'live';
  setup_checks: Record<string, any>; usage: Record<string, any>; quota_warned_month: string | null; active: boolean;
}

// Vault 解密結果在記憶體快取 5 分鐘（更新憑證會換新的 secret id，不會讀到舊值）
const cache = new Map<string, { value: string; at: number }>();
const TTL = 5 * 60_000;
export async function readSecret(deps: Pick<Deps, 'secrets'>, id: string): Promise<string> {
  const hit = cache.get(id);
  if (hit && Date.now() - hit.at < TTL) return hit.value;
  const value = await deps.secrets.read(id);
  cache.set(id, { value, at: Date.now() });
  return value;
}
export function forgetSecret(id: string) { cache.delete(id); }

export async function loadChannel(sql: Sql, id: string): Promise<ChannelRow | null> {
  if (!/^[0-9a-f-]{36}$/.test(id)) return null;
  const [ch] = await sql.query(`select * from line_channels where id = $1 and active`, [id]);
  return ch ?? null;
}

export async function channelByLiff(sql: Sql, liffId: string): Promise<ChannelRow | null> {
  const [ch] = await sql.query(`select * from line_channels where liff_id = $1 and active`, [liffId]);
  return ch ?? null;
}

/** 已開通（live）的社區帳號 */
export async function siteChannel(sql: Sql, siteId: string): Promise<ChannelRow | null> {
  const [ch] = await sql.query(`select * from line_channels where site_id = $1 and kind = 'community' and active and setup_status = 'live'`, [siteId]);
  return ch ?? null;
}

/** 已開通（live）的客戶公司員工帳號 */
export async function companyChannel(sql: Sql, companyId: string): Promise<ChannelRow | null> {
  const [ch] = await sql.query(`select * from line_channels where company_id = $1 and kind = 'company' and active and setup_status = 'live'`, [companyId]);
  return ch ?? null;
}

export async function channelLine(deps: Deps, ch: ChannelRow): Promise<Line> {
  return deps.lineFactory(await readSecret(deps, ch.token_vault_id), ch.id);
}

export interface Sender { line: Line; channelId: string | null }

/** 社區帳號；沒開通就退回預設帳號 */
export async function senderForSite(deps: Deps, siteId: string | null): Promise<Sender | null> {
  const ch = siteId ? await siteChannel(deps.sql, siteId) : null;
  if (ch) return { line: await channelLine(deps, ch), channelId: ch.id };
  return deps.line ? { line: deps.line, channelId: null } : null;
}

/** 客戶公司員工帳號；沒開通就退回預設帳號 */
export async function senderForCompany(deps: Deps, companyId: string | null): Promise<Sender | null> {
  const ch = companyId ? await companyChannel(deps.sql, companyId) : null;
  if (ch) return { line: await channelLine(deps, ch), channelId: ch.id };
  return deps.line ? { line: deps.line, channelId: null } : null;
}

export const liffUrl = (liffId: string) => `https://liff.line.me/${liffId}`;

/** 住戶頁網址：社區帳號的 LIFF，沒開通就用預設 */
export async function residentUrl(deps: Pick<Deps, 'sql' | 'config'>, siteId: string | null): Promise<string> {
  const ch = siteId ? await siteChannel(deps.sql, siteId) : null;
  return ch ? liffUrl(ch.liff_id) : deps.config.residentLiffUrl;
}

/** 保全頁網址：客戶公司員工帳號的 LIFF，沒開通就用預設 */
export async function guardUrl(deps: Pick<Deps, 'sql' | 'config'>, companyId: string | null): Promise<string> {
  const ch = companyId ? await companyChannel(deps.sql, companyId) : null;
  return ch ? liffUrl(ch.liff_id) : deps.config.guardLiffUrl;
}

export async function siteCompany(sql: Sql, siteId: string): Promise<string | null> {
  const [s] = await sql.query(`select company_id from sites where id = $1`, [siteId]);
  return s?.company_id ?? null;
}
