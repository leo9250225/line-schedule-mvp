// 正式環境（Supabase Edge Function / Deno）的依賴實作
// deno-lint-ignore-file no-explicit-any
import postgres from 'npm:postgres@3.4.5';
import type { Config, Deps, Line, LineMessage, Sql, Storage } from './deps.ts';
import { devVerifier, lineVerifier } from './auth.ts';

declare const Deno: { env: { get(k: string): string | undefined } };
const env = (k: string, d?: string) => {
  const v = Deno.env.get(k) ?? d;
  if (v === undefined) throw new Error(`缺少環境變數 ${k}`);
  return v;
};

let pg: ReturnType<typeof postgres> | null = null;
function wrap(q: any): Sql {
  return {
    async query(text, params) { return await q.unsafe(text, (params ?? []) as any[]) as any; },
    tx(fn) { return q.begin((tx: any) => fn(wrap(tx))); },
  };
}
export function prodSql(): Sql {
  pg ??= postgres(env('SUPABASE_DB_URL'), { max: 3, prepare: false });
  return wrap(pg);
}

export function lineClient(token: string): Line {
  const call = async (path: string, body: unknown, method = 'POST') => {
    const res = await fetch(`https://api.line.me/v2/bot/${path}`, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`LINE ${path} ${res.status}: ${await res.text()}`);
  };
  return {
    push: (to: string, messages: LineMessage[]) => call('message/push', { to, messages }),
    multicast: (to: string[], messages: LineMessage[]) => call('message/multicast', { to, messages }),
    reply: (replyToken: string, messages: LineMessage[]) => call('message/reply', { replyToken, messages }),
    linkRichMenu: (u: string, id: string) => call(`user/${u}/richmenu/${id}`, undefined),
    unlinkRichMenu: (u: string) => call(`user/${u}/richmenu`, undefined, 'DELETE'),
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
    adminUrl: env('ADMIN_URL', ''),
    visitorPassUrl: env('VISITOR_PASS_URL', ''),
    richMenus: { resident: Deno.env.get('RICH_MENU_RESIDENT'), guard: Deno.env.get('RICH_MENU_GUARD'), manager: Deno.env.get('RICH_MENU_MANAGER') },
    qrSecret: env('PICKUP_QR_SECRET'),
    timeZone: env('TZ_NAME', 'Asia/Taipei'),
  };
}

export function prodDeps(): Deps {
  const channels = env('LINE_LOGIN_CHANNEL_IDS', '').split(',').map((s) => s.trim()).filter(Boolean);
  return {
    sql: prodSql(),
    line: lineClient(env('LINE_CHANNEL_ACCESS_TOKEN')),
    storage: supabaseStorage(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY')),
    now: () => new Date(),
    verifyIdToken: Deno.env.get('DEV_AUTH') === '1' ? devVerifier() : lineVerifier(channels),
    config: prodConfig(),
  };
}

export const cors = {
  'Access-Control-Allow-Origin': Deno.env.get('ALLOWED_ORIGIN') ?? '*',
  'Access-Control-Allow-Headers': 'content-type, authorization, apikey, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
