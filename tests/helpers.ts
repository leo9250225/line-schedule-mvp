// 測試工具：PGlite（WASM 版 PostgreSQL）套用真的 migration、假的 LINE 與 Storage、可調時鐘
import { PGlite } from '@electric-sql/pglite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Assets, Deps, Line, LineMessage, Secrets, Sql, Storage } from '../supabase/functions/_shared/deps.ts';
import { devVerifier } from '../supabase/functions/_shared/auth.ts';
import { handleApi } from '../supabase/functions/_shared/router.ts';

const MIG_DIR = join(import.meta.dirname, '..', 'supabase', 'migrations');
const WEB_DIR = join(import.meta.dirname, '..', 'web');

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

/**
 * 假 LINE：所有官方帳號共用一份紀錄，每筆記下是哪個帳號送的（channel：null＝預設帳號）。
 * 開通精靈用的 API 回傳可調的假資料。
 */
export class FakeLine implements Line {
  sent: { api: 'push' | 'multicast' | 'reply'; to: string[]; messages: LineMessage[]; channel: string | null }[] = [];
  /** 每個帳號各自的 per-user 選單：`${channel}|${userId}` → richMenuId */
  menus = new Map<string, string | null>();
  bots = new Map<string, { userId: string; basicId: string; displayName: string }>();
  webhook = new Map<string, string>();
  richMenus = new Map<string, { channel: string | null; body: any; image?: number }>();
  defaults = new Map<string | null, string>();
  quota = new Map<string | null, { limit: number | null; used: number }>();
  /** testWebhook 的行為：預設呼叫 onWebhookTest（測試裡接到真的 handleWebhookRequest） */
  onWebhookTest: ((channel: string | null, url: string) => Promise<number>) | null = null;
  private seq = 0;
  channel: string | null;
  private root: FakeLine | undefined;
  constructor(channel: string | null = null, root?: FakeLine) { this.channel = channel; this.root = root; }
  private get r(): FakeLine { return this.root ?? this; }
  /** 某個帳號的 client（token 決定帳號，同 token 回同一個帳號） */
  forChannel(channelId: string): FakeLine { return new FakeLine(channelId, this.r); }
  async push(to: string, messages: LineMessage[]) { this.r.sent.push({ api: 'push', to: [to], messages, channel: this.channel }); }
  async multicast(to: string[], messages: LineMessage[]) {
    if (to.length > 500) throw new Error('multicast 超過 500 人');
    this.r.sent.push({ api: 'multicast', to, messages, channel: this.channel });
  }
  async reply(token: string, messages: LineMessage[]) { this.r.sent.push({ api: 'reply', to: [token], messages, channel: this.channel }); }
  async linkRichMenu(u: string, id: string) { this.r.menus.set(this.channel ? `${this.channel}|${u}` : u, id); }
  async unlinkRichMenu(u: string) { this.r.menus.set(this.channel ? `${this.channel}|${u}` : u, null); }
  /** 本機開發：沒設定的帳號自動回一組假的 bot info */
  autoBots = false;
  async getBotInfo() {
    const b = this.r.bots.get(this.channel ?? '') ?? (this.r.autoBots ? { userId: `Ubot-${this.channel}`, basicId: '@demo', displayName: '示範社區官方帳號' } : null);
    if (!b) throw new Error('401 Authentication failed');
    return b;
  }
  async setWebhookEndpoint(url: string) { this.r.webhook.set(this.channel ?? '', url); }
  async testWebhook(url: string) {
    const code = this.r.onWebhookTest ? await this.r.onWebhookTest(this.channel, url) : 200;
    return code === 200 ? { success: true, statusCode: 200 } : { success: false, statusCode: code, reason: 'ERROR_STATUS_CODE', detail: `${code}` };
  }
  async createRichMenu(body: any) { const id = `richmenu-${++this.r.seq}`; this.r.richMenus.set(id, { channel: this.channel, body }); return id; }
  async uploadRichMenuImage(id: string, bytes: Uint8Array) { const m = this.r.richMenus.get(id); if (!m) throw new Error('404'); m.image = bytes.length; }
  async setDefaultRichMenu(id: string) { this.r.defaults.set(this.channel, id); }
  async deleteRichMenu(id: string) { this.r.richMenus.delete(id); }
  async getQuota() { const q = this.r.quota.get(this.channel); return q?.limit ? { type: 'limited' as const, value: q.limit } : { type: 'none' as const }; }
  async getConsumption() { return this.r.quota.get(this.channel)?.used ?? 0; }
  /** 某人收到的推播（push＋multicast）；給 channel 參數就只看那個帳號送的 */
  to(userId: string, channel?: string | null) {
    return this.r.sent.filter((s) => s.api !== 'reply' && s.to.includes(userId) && (channel === undefined || s.channel === channel));
  }
  /** 預設帳號上的選單（單一帳號模式） */
  menuOf(userId: string, channel?: string) { return this.r.menus.get(channel ? `${channel}|${userId}` : userId); }
  clear() { this.r.sent = []; }
}

/** 假 Vault：值存在記憶體，資料表只拿到 id */
export class MemSecrets implements Secrets {
  values = new Map<string, string>();
  async create(value: string) { const id = crypto.randomUUID(); this.values.set(id, value); return id; }
  async read(id: string) { const v = this.values.get(id); if (v === undefined) throw new Error('vault: not found'); return v; }
  async remove(id: string) { this.values.delete(id); }
}

/** 靜態檔直接讀 web/ 資料夾 */
export const fsAssets: Assets = {
  async get(path) {
    const bytes = new Uint8Array(readFileSync(join(WEB_DIR, path)));
    return { bytes, contentType: path.endsWith('.png') ? 'image/png' : 'application/json' };
  },
};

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
  const secrets = new MemSecrets();
  const clock = new Clock();
  /** 每次驗 ID Token 用到的 login channel（測試 LIFF 是否用對帳號驗證） */
  const verifiedWith: (string | undefined)[] = [];
  const dev = devVerifier();
  // token → 帳號：測試用 token 字串就是 `tok-<channelId>`，由 secrets 取出後辨識
  const tokenChannel = new Map<string, string>();
  const deps: Deps = {
    sql, line, storage, secrets, assets: fsAssets, now: clock.now,
    lineFactory: (token, channelId) => { tokenChannel.set(token, channelId); return line.forChannel(channelId); },
    verifyIdToken: async (t, loginChannelId) => { verifiedWith.push(loginChannelId); return dev(t); },
    config: {
      residentLiffUrl: 'https://liff.line.me/resident', guardLiffUrl: 'https://liff.line.me/guard', adminUrl: 'https://admin.test', visitorPassUrl: 'https://web.test/visitor.html',
      webhookUrl: 'https://fn.test/line-webhook',
      richMenus: { resident: 'rm-resident', guard: 'rm-guard', manager: 'rm-manager' }, qrSecret: 'test-secret', timeZone: 'Asia/Taipei',
    },
  };
  /** 以某個 LINE userId 呼叫 API；失敗時丟出 { code, message } */
  async function call(user: string, action: string, body: Record<string, unknown> = {}): Promise<any> {
    // liff_id 由 body 帶入（模擬從某個官方帳號的 LIFF 開啟）
    const res = await handleApi(deps, { ...body, action, idToken: `dev:${user}` });
    const b = res.body as any;
    if (!b.ok) throw Object.assign(new Error(b.message), { code: b.error, status: res.status });
    return b.data;
  }
  return { deps, sql, pg, line, storage, secrets, clock, call, verifiedWith, tokenChannel };
}

export const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

export async function seedCompany(t: Awaited<ReturnType<typeof createDeps>>, name = '安心保全', modules = ['schedule', 'community']) {
  const [c] = await t.sql.query(`insert into companies (name, kind, modules) values ($1, 'security', $2) returning id`, [name, modules]);
  return c.id as string;
}

/** 建一個社區：客戶公司、公司主管、總幹事、保全、幾戶 */
export async function seedSite(t: Awaited<ReturnType<typeof createDeps>>, units = ['1F', '2F', '3F']) {
  const { sql, call } = t;
  const companyId = await seedCompany(t);
  await sql.query(`insert into guards (company_id, employee_no, name, role, line_user_id, bind_code) values ($1,'A001','主管','admin','U_admin','000000')`, [companyId]);
  const site = await call('U_admin', 'site_create', { name: '幸福社區' });
  await sql.query(`insert into guards (company_id, employee_no, name, role, site_id, line_user_id, bind_code) values ($1,'G001','保全阿明','guard',$2,'U_guard','111111')`, [companyId, site.id]);
  const { code } = await call('U_admin', 'staff_invite_create', { site_id: site.id, role: 'manager', display_name: '林總幹事' });
  await call('U_mgr', 'staff_invite_accept', { code });
  await call('U_mgr', 'unit_import_csv', { site_id: site.id, csv: `棟別,樓層,戶號,坪數\n${units.map((u) => `A,${u},${u},30`).join('\n')}` });
  const unitRows = await sql.query(`select id, unit_no, bind_code from units where site_id = $1 order by unit_no`, [site.id]);
  const unit = Object.fromEntries(unitRows.map((u: any) => [u.unit_no, u]));
  return { site, unit, companyId };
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

/** 開啟第三階段模組（管理費、投票） */
export async function enableStage3(t: Awaited<ReturnType<typeof createDeps>>, siteId: string) {
  await t.call('U_admin', 'site_update_modules', { site_id: siteId, modules: ['schedule', 'residents', 'notices', 'parcels', 'visitors', 'facilities', 'repairs', 'fees', 'votes'] });
}
