// 各模組共用的小工具：參數檢查、身分查詢、上傳
import { AppError, type Deps, type Sql } from './deps.ts';
import type { Caller } from './auth.ts';
import { decodeDataUrl } from './community-logic.ts';

export const str = (v: unknown, name: string, max = 200): string => {
  if (typeof v !== 'string' || v.trim() === '') throw new AppError('bad_request', `缺少${name}`);
  if (v.length > max) throw new AppError('bad_request', `${name}太長`);
  return v.trim();
};
export const optStr = (v: unknown, max = 500): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim().slice(0, max) : null);
export const uuid = (v: unknown, name = 'id'): string => {
  if (typeof v !== 'string' || !/^[0-9a-f-]{36}$/.test(v)) throw new AppError('bad_request', `缺少${name}`);
  return v;
};
export const uuids = (v: unknown, name: string): string[] => {
  if (!Array.isArray(v) || v.length === 0) throw new AppError('bad_request', `缺少${name}`);
  return v.map((x) => uuid(x, name));
};
export const optDate = (v: unknown): Date | null => {
  if (v === null || v === undefined || v === '') return null;
  const d = new Date(v as string);
  if (isNaN(d.getTime())) throw new AppError('bad_request', '時間格式錯誤');
  return d;
};

/** 社區細項模組對應的客戶公司授權：schedule → schedule，其餘（住戶、公告、包裹…）→ community */
export const licenseOf = (mod: string) => (mod === 'schedule' ? 'schedule' : 'community');

/**
 * 兩層開關：客戶公司買了（companies.modules）且社區開了（sites.modules），沒開就 403。
 */
export async function requireModule(sql: Sql, siteId: string, mod: string) {
  const [s] = await sql.query(
    `select s.modules, c.modules as company_modules, c.active from sites s join companies c on c.id = s.company_id where s.id = $1`, [siteId],
  );
  if (!s) throw new AppError('not_found', '找不到社區');
  if (!s.active || !s.company_modules.includes(licenseOf(mod))) throw new AppError('module_off', '貴公司尚未購買此功能', 403);
  if (!s.modules.includes(mod)) throw new AppError('module_off', '這個社區尚未開啟此功能', 403);
}

/** 只檢查客戶公司授權（排班等公司層級功能） */
export async function requireCompanyModule(sql: Sql, companyId: string, license: 'schedule' | 'community') {
  const [c] = await sql.query(`select modules, active from companies where id = $1`, [companyId]);
  if (!c || !c.active || !c.modules.includes(license)) throw new AppError('module_off', '貴公司尚未購買此功能', 403);
}

/** 社區實際可用的模組（兩層交集），給前端隱藏分頁與選單用 */
export const EFFECTIVE_MODULES_SQL = `array(select m from unnest(s.modules) m where c.active and (case when m = 'schedule' then 'schedule' else 'community' end) = any(c.modules))`;

/** 呼叫者在某社區「已核准」的戶（住戶身分） */
export async function myActiveUnits(sql: Sql, c: Caller, siteId?: string): Promise<{ unit_id: string; site_id: string; membership_id: string }[]> {
  return sql.query(
    `select ur.unit_id, m.site_id, m.id as membership_id from memberships m join unit_residents ur on ur.membership_id = m.id
     where m.line_user_id = $1 and m.role = 'resident' and m.status = 'active' and ur.status = 'active' and ($2::uuid is null or m.site_id = $2)`,
    [c.lineUserId, siteId ?? null],
  );
}

export async function unitSite(sql: Sql, unitId: string): Promise<any> {
  const [u] = await sql.query(`select u.*, s.name as site_name from units u join sites s on s.id = u.site_id where u.id = $1`, [unitId]);
  if (!u) throw new AppError('not_found', '找不到戶別');
  return u;
}

export async function signed(deps: Deps, path: string | null, sec = 600): Promise<string | null> {
  return path ? deps.storage.signedUrl(path, sec) : null;
}

export async function uploadImage(deps: Deps, dataUrl: string, path: (ext: string) => string): Promise<string> {
  let img;
  try { img = decodeDataUrl(dataUrl); } catch (e) { throw new AppError('bad_image', (e as Error).message); }
  const p = path(img.ext);
  await deps.storage.upload(p, img.bytes, img.contentType);
  return p;
}

