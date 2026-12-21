// 測試工具：PGlite（WASM 版 PostgreSQL）套用真的 migration、假的 LINE 與 Storage、可調時鐘
import { PGlite } from '@electric-sql/pglite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Deps, Line, LineMessage, Sql, Storage } from '../supabase/functions/_shared/deps.ts';
import { devVerifier } from '../supabase/functions/_shared/auth.ts';
import { handleApi } from '../supabase/functions/_shared/router.ts';

const MIG_DIR = join(import.meta.dirname, '..', 'supabase', 'migrations');

function wrap(db: { query: (t: string, p?: unknown[]) => Promise<{ rows: any[] }> }, txRunner: (fn: (tx: any) => Promise<any>) => Promise<any>): Sql {
  return {
    async query(text, params) { return (await db.query(text, params as unknown[])).rows; },
    tx(fn) { return txRunner((tx) => fn(wrap(tx, () => { throw new Error('巢狀交易'); }))); },
  };
}

export async function createDb(): Promise<{ sql: Sql; pg: PGlite }> {
  const pg = new PGlite();
  for (const f of readdirSync(MIG_DIR).filter((f) => f.endsWith('.sql')).sort()) {
    await pg.exec(readFileSync(join(MIG_DIR, f), 'utf8'));
  }
  return { pg, sql: wrap(pg, (fn) => pg.transaction(fn)) };
}

export class FakeLine implements Line {
  sent: { api: 'push' | 'multicast' | 'reply'; to: string[]; messages: LineMessage[] }[] = [];
  menus = new Map<string, string | null>();
  async push(to: string, messages: LineMessage[]) { this.sent.push({ api: 'push', to: [to], messages }); }
  async multicast(to: string[], messages: LineMessage[]) {
    if (to.length > 500) throw new Error('multicast 超過 500 人');
    this.sent.push({ api: 'multicast', to, messages });
  }
  async reply(token: string, messages: LineMessage[]) { this.sent.push({ api: 'reply', to: [token], messages }); }
  async linkRichMenu(u: string, id: string) { this.menus.set(u, id); }
  async unlinkRichMenu(u: string) { this.menus.set(u, null); }
  /** 某人收到的推播（push＋multicast） */
  to(userId: string) { return this.sent.filter((s) => s.api !== 'reply' && s.to.includes(userId)); }
  clear() { this.sent = []; }
}

export class MemStorage implements Storage {
  files = new Map<string, { bytes: Uint8Array; contentType: string }>();
  base = 'https://storage.test';
  async upload(path: string, bytes: Uint8Array, contentType: string) { this.files.set(path, { bytes, contentType }); }
  async signedUrl(path: string, sec = 600) { return `${this.base}/${path}?exp=${sec}`; }
}

export class Clock {
  t: Date;
  constructor(iso = '2026-12-21T02:00:00Z') { this.t = new Date(iso); } // 台北 10:00
  now = () => new Date(this.t);
  advance(min: number) { this.t = new Date(this.t.getTime() + min * 60_000); }
  set(iso: string) { this.t = new Date(iso); }
}

export async function createDeps() {
  const { sql, pg } = await createDb();
  const line = new FakeLine();
  const storage = new MemStorage();
  const clock = new Clock();
  const deps: Deps = {
    sql, line, storage, now: clock.now, verifyIdToken: devVerifier(),
    config: {
      residentLiffUrl: 'https://liff.line.me/resident', guardLiffUrl: 'https://liff.line.me/guard', adminUrl: 'https://admin.test', visitorPassUrl: 'https://web.test/visitor.html',
      richMenus: { resident: 'rm-resident', guard: 'rm-guard', manager: 'rm-manager' }, qrSecret: 'test-secret', timeZone: 'Asia/Taipei',
    },
  };
  /** 以某個 LINE userId 呼叫 API；失敗時丟出 { code, message } */
  async function call(user: string, action: string, body: Record<string, unknown> = {}): Promise<any> {
    const res = await handleApi(deps, { ...body, action, idToken: `dev:${user}` });
    const b = res.body as any;
    if (!b.ok) throw Object.assign(new Error(b.message), { code: b.error, status: res.status });
    return b.data;
  }
  return { deps, sql, pg, line, storage, clock, call };
}

export const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/** 建一個社區：公司主管、總幹事、保全、幾戶 */
export async function seedSite(t: Awaited<ReturnType<typeof createDeps>>, units = ['1F', '2F', '3F']) {
  const { sql, call } = t;
  await sql.query(`insert into guards (employee_no, name, role, line_user_id, bind_code) values ('A001','主管','admin','U_admin','000000')`);
  const site = await call('U_admin', 'site_create', { name: '幸福社區' });
  await sql.query(`insert into guards (employee_no, name, role, site_id, line_user_id, bind_code) values ('G001','保全阿明','guard',$1,'U_guard','111111')`, [site.id]);
  const { code } = await call('U_admin', 'staff_invite_create', { site_id: site.id, role: 'manager', display_name: '林總幹事' });
  await call('U_mgr', 'staff_invite_accept', { code });
  await call('U_mgr', 'unit_import_csv', { site_id: site.id, csv: `棟別,樓層,戶號,坪數\n${units.map((u) => `A,${u},${u},30`).join('\n')}` });
  const unitRows = await sql.query(`select id, unit_no, bind_code from units where site_id = $1 order by unit_no`, [site.id]);
  const unit = Object.fromEntries(unitRows.map((u: any) => [u.unit_no, u]));
  return { site, unit };
}

/** 住戶綁定並經總幹事核准 */
export async function bindResident(t: Awaited<ReturnType<typeof createDeps>>, s: Awaited<ReturnType<typeof seedSite>>, user: string, unitNo: string, name = '住戶') {
  const [u] = await t.sql.query(`select id, bind_code from units where id = $1`, [s.unit[unitNo].id]);
  await t.call(user, 'resident_bind', { site_code: s.site.code, building: 'A', unit_no: unitNo, bind_code: u.bind_code, display_name: name, relation: 'owner' });
  const [m] = await t.sql.query(`select id from memberships where line_user_id = $1 and site_id = $2 and role = 'resident'`, [user, s.site.id]);
  const pending = await t.sql.query(`select is_primary from unit_residents ur where ur.unit_id = $1 and ur.membership_id = $2`, [u.id, m.id]);
  const [primary] = await t.sql.query(
    `select m.line_user_id from unit_residents ur join memberships m on m.id = ur.membership_id where ur.unit_id = $1 and ur.is_primary and ur.status = 'active'`, [u.id]);
  await t.call(primary ? primary.line_user_id : 'U_mgr', 'member_decide', { unit_id: u.id, membership_id: m.id, approve: true });
  void pending;
  return m.id as string;
}

/** 開啟第二階段模組 */
export async function enableStage2(t: Awaited<ReturnType<typeof createDeps>>, siteId: string) {
  await t.call('U_admin', 'site_update_modules', { site_id: siteId, modules: ['schedule', 'residents', 'notices', 'parcels', 'visitors', 'facilities', 'repairs'] });
}
