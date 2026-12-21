// 依賴注入：正式環境（Deno Edge Function）與測試（Node + PGlite）各自實作。
// 這個資料夾裡的程式只用 Web 標準 API，Deno 和 Node 都能跑。

export type Row = Record<string, any>;

export interface Sql {
  query<T = any>(text: string, params?: unknown[]): Promise<T[]>;
  /** 交易：fn 裡用傳入的 tx 下查詢；丟出錯誤就 rollback */
  tx<T>(fn: (tx: Sql) => Promise<T>): Promise<T>;
}

export type LineMessage = Record<string, unknown>;

export interface Line {
  push(to: string, messages: LineMessage[]): Promise<void>;
  /** 一次最多 500 人 */
  multicast(to: string[], messages: LineMessage[]): Promise<void>;
  reply(replyToken: string, messages: LineMessage[]): Promise<void>;
  linkRichMenu(userId: string, richMenuId: string): Promise<void>;
  unlinkRichMenu(userId: string): Promise<void>;
  // ----- 開通精靈用 -----
  getBotInfo(): Promise<{ userId: string; basicId: string; displayName: string }>;
  setWebhookEndpoint(url: string): Promise<void>;
  /** POST /v2/bot/channel/webhook/test，LINE 實際打一次 webhook，簽章驗證通過才算成功 */
  testWebhook(url: string): Promise<{ success: boolean; statusCode?: number; reason?: string; detail?: string }>;
  createRichMenu(body: unknown): Promise<string>;
  uploadRichMenuImage(richMenuId: string, bytes: Uint8Array, contentType: string): Promise<void>;
  setDefaultRichMenu(richMenuId: string): Promise<void>;
  deleteRichMenu(richMenuId: string): Promise<void>;
  /** 每月上限（type none＝無上限）與當月已用則數 */
  getQuota(): Promise<{ type: 'none' | 'limited'; value?: number }>;
  getConsumption(): Promise<number>;
}

/** Supabase Vault：只回傳 secret id，讀取時才解密 */
export interface Secrets {
  create(value: string, name: string): Promise<string>;
  read(id: string): Promise<string>;
  remove(id: string): Promise<void>;
}

/** 靜態檔（圖文選單圖片與設定），正式環境從前端網址抓 */
export interface Assets {
  get(path: string): Promise<{ bytes: Uint8Array; contentType: string }>;
}

export interface Storage {
  upload(path: string, bytes: Uint8Array, contentType: string): Promise<void>;
  /** 短效簽名網址 */
  signedUrl(path: string, expiresInSec?: number): Promise<string>;
}

export interface Config {
  /** 住戶 LIFF 網址，例：https://liff.line.me/xxxx */
  residentLiffUrl: string;
  guardLiffUrl: string;
  adminUrl: string;
  /** 訪客通行證頁（visitor.html），不需登入，QR 內容放在網址 # 後面 */
  visitorPassUrl: string;
  /** line-webhook 函式網址，開通精靈自動設定為 <此網址>?ch=<line_channels.id> */
  webhookUrl: string;
  richMenus: { resident?: string; guard?: string; manager?: string };
  /** 領件 QR Code 的 HMAC 密鑰 */
  qrSecret: string;
  timeZone: string; // Asia/Taipei
}

export interface Deps {
  sql: Sql;
  /** 預設帳號（只用於本機開發，或社區尚未開通自己的官方帳號時）；沒有就是 null */
  line: Line | null;
  /** 依 access token 建立某個官方帳號的 client（channelId 供測試辨識） */
  lineFactory: (token: string, channelId: string) => Line;
  secrets: Secrets;
  assets: Assets;
  storage: Storage;
  now: () => Date;
  /** 驗證 LINE ID Token，回傳 LINE userId；失敗丟錯。loginChannelId 來自 LIFF 所屬帳號，沒有就用預設清單 */
  verifyIdToken: (idToken: string, loginChannelId?: string) => Promise<string>;
  config: Config;
}

/** 給使用者看的錯誤（HTTP 400），其他錯誤一律 500 */
export class AppError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export const forbidden = () => new AppError('forbidden', '沒有權限', 403);
