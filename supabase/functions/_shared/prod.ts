// 正式環境（Supabase Edge Function / Deno）的依賴實作
// deno-lint-ignore-file no-explicit-any
import postgres from 'npm:postgres@3.4.5';
import type { Assets, Config, Deps, Line, LineMessage, Secrets, Sql, Storage } from './deps.ts';
import { devVerifier, lineVerifier } from './auth.ts';

declare const Deno: { env: { get(k: string): string | undefined } };
const env = (k: string, d?: string) => {
  const v = Deno.env.get(k) ?? d;
  if (v === undefined) throw new Error(`缺少環境變數 ${k}`);
  return v;
};

// 前端（GitHub Pages）網址；可用環境變數 WEB_BASE_URL 覆蓋
const WEB_BASE = env('WEB_BASE_URL', 'https://leo9250225.github.io/line-schedule-mvp').replace(/\/$/, '');

let pg: ReturnType<typeof postgres> | null = null;
function wrap(q: any): Sql {
  return {
    async query(text, params) { return await q.unsafe(text, (params ?? []) as any[]) as any; },
    tx(fn) { return q.begin((tx: any) => fn(wrap(tx))); },
  };
}
export function prodSql(): Sql {
  // 程式碼寫 json／jsonb 欄位時一律先 JSON.stringify 成字串（PGlite 也是這樣吃）。
  // postgres.js 預設會對 json/jsonb 參數再 JSON.stringify 一次，存成「字串」而不是物件，所以已是字串的就原樣送出。
  const json = { to: 114, from: [114, 3802], serialize: (x: unknown) => (typeof x === 'string' ? x : JSON.stringify(x)), parse: (x: string) => JSON.parse(x) };
  pg ??= postgres(env('SUPABASE_DB_URL'), { max: 3, prepare: false, types: { json } as any });
  return wrap(pg);
}

export function lineClient(token: string): Line {
  const call = async (path: string, body: unknown, method = 'POST', host = 'api.line.me') => {
    const res = await fetch(`https://${host}/v2/bot/${path}`, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`LINE ${path} ${res.status}: ${await res.text()}`);
    const text = await res.text();
    return text ? JSON.parse(text) : {};
  };
  return {
    push: async (to: string, messages: LineMessage[]) => { await call('message/push', { to, messages }); },
    multicast: async (to: string[], messages: LineMessage[]) => { await call('message/multicast', { to, messages }); },
    reply: async (replyToken: string, messages: LineMessage[]) => { await call('message/reply', { replyToken, messages }); },
    linkRichMenu: async (u: string, id: string) => { await call(`user/${u}/richmenu/${id}`, undefined); },
    unlinkRichMenu: async (u: string) => { await call(`user/${u}/richmenu`, undefined, 'DELETE'); },
    getBotInfo: async () => {
      const j = await call('info', undefined, 'GET');
      return { userId: j.userId, basicId: j.basicId, displayName: j.displayName };
    },
    setWebhookEndpoint: async (endpoint: string) => { await call('channel/webhook/endpoint', { endpoint }, 'PUT'); },
    testWebhook: async (endpoint: string) => call('channel/webhook/test', { endpoint }),
    createRichMenu: async (body: unknown) => (await call('richmenu', body)).richMenuId,
    uploadRichMenuImage: async (id: string, bytes: Uint8Array, contentType: string) => {
      const res = await fetch(`https://api-data.line.me/v2/bot/richmenu/${id}/content`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': contentType }, body: bytes as BodyInit,
      });
      if (!res.ok) throw new Error(`LINE 圖文選單圖片 ${res.status}: ${await res.text()}`);
    },
    setDefaultRichMenu: async (id: string) => { await call(`user/all/richmenu/${id}`, undefined); },
    deleteRichMenu: async (id: string) => { await call(`richmenu/${id}`, undefined, 'DELETE'); },
    getQuota: async () => {
      const j = await call('message/quota', undefined, 'GET');
      return { type: j.type, value: j.value };
    },
    getConsumption: async () => (await call('message/quota/consumption', undefined, 'GET')).totalUsage ?? 0,
  };
}

/** Supabase Vault：用 service role（SUPABASE_DB_URL 的 postgres 角色）存取 */
export function vaultSecrets(sql: Sql): Secrets {
  return {
    async create(value, name) {
      const [r] = await sql.query(`select vault.create_secret($1, $2) as id`, [value, name]);
      return r.id;
    },
    async read(id) {
      const [r] = await sql.query(`select decrypted_secret from vault.decrypted_secrets where id = $1`, [id]);
      if (!r) throw new Error(`Vault 找不到密鑰 ${id}`);
      return r.decrypted_secret;
    },
    async remove(id) { await sql.query(`delete from vault.secrets where id = $1`, [id]); },
  };
}

/** 靜態檔從前端主機抓（web/richmenu/…） */
export function webAssets(base: string): Assets {
  return {
    async get(path) {
      if (!base) throw new Error('缺少環境變數 WEB_BASE_URL（前端網址），開通精靈要從這裡讀圖文選單圖片');
      const res = await fetch(`${base.replace(/\/$/, '')}/${path}`);
      if (!res.ok) throw new Error(`讀取 ${path} 失敗 ${res.status}`);
      return { bytes: new Uint8Array(await res.arrayBuffer()), contentType: res.headers.get('content-type') ?? 'application/octet-stream' };
    },
  };
}

/** Supabase Storage 私有 bucket「community」 */
export function supabaseStorage(url: string, serviceKey: string, bucket = 'community'): Storage {
  const h = { Authorization: `Bearer ${serviceKey}`, apikey: serviceKey };
  return {
    async upload(path, bytes, contentType) {
      const res = await fetch(`${url}/storage/v1/object/${bucket}/${path}`, { method: 'POST', headers: { ...h, 'Content-Type': contentType, 'x-upsert': 'true' }, body: bytes as BodyInit });
      if (!res.ok) throw new Error(`上傳失敗 ${res.status}: ${await res.text()}`);
    },
    async signedUrl(path, expiresIn = 600) {
      const res = await fetch(`${url}/storage/v1/object/sign/${bucket}/${path}`, { method: 'POST', headers: { ...h, 'Content-Type': 'application/json' }, body: JSON.stringify({ expiresIn }) });
      if (!res.ok) throw new Error(`簽名網址失敗 ${res.status}`);
      const j = await res.json();
      return `${url}/storage/v1${j.signedURL}`;
    },
  };
}

export function prodConfig(): Config {
  return {
    residentLiffUrl: env('RESIDENT_LIFF_URL', ''),
    guardLiffUrl: env('GUARD_LIFF_URL', ''),
    adminUrl: env('ADMIN_URL', `${WEB_BASE}/admin.html`),
    visitorPassUrl: env('VISITOR_PASS_URL', `${WEB_BASE}/visitor.html`),
    // 預設用 api 這一支的 /line-webhook 入口（只部署 api 一支就夠）；分開部署 line-webhook 時設 WEBHOOK_URL
    webhookUrl: env('WEBHOOK_URL', `${env('SUPABASE_URL')}/functions/v1/api/line-webhook`),
    richMenus: { resident: Deno.env.get('RICH_MENU_RESIDENT'), guard: Deno.env.get('RICH_MENU_GUARD'), manager: Deno.env.get('RICH_MENU_MANAGER') },
    // 領件 QR 簽章密鑰：沒另外設定就用 service role key（只在伺服器端，不外流）
    qrSecret: Deno.env.get('PICKUP_QR_SECRET') || env('SUPABASE_SERVICE_ROLE_KEY'),
    timeZone: env('TZ_NAME', 'Asia/Taipei'),
  };
}

export function prodDeps(): Deps {
  const channels = env('LINE_LOGIN_CHANNEL_IDS', '2013403934').split(',').map((s) => s.trim()).filter(Boolean);
  const sql = prodSql();
  const defaultToken = Deno.env.get('LINE_CHANNEL_ACCESS_TOKEN'); // 只留作本機開發／單一帳號模式
  return {
    sql,
    line: defaultToken ? lineClient(defaultToken) : null,
    lineFactory: (token) => lineClient(token),
    secrets: vaultSecrets(sql),
    assets: webAssets(WEB_BASE),
    storage: supabaseStorage(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY')),
    now: () => new Date(),
    verifyIdToken: Deno.env.get('DEV_AUTH') === '1' ? devVerifier() : lineVerifier(channels),
    config: prodConfig(),
  };
}

export const cors = {
  'Access-Control-Allow-Origin': Deno.env.get('ALLOWED_ORIGIN') ?? new URL(WEB_BASE).origin,
  'Access-Control-Allow-Headers': 'content-type, authorization, apikey, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
