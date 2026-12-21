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
  richMenus: { resident?: string; guard?: string; manager?: string };
  /** 領件 QR Code 的 HMAC 密鑰 */
  qrSecret: string;
  timeZone: string; // Asia/Taipei
}

export interface Deps {
  sql: Sql;
  line: Line;
  storage: Storage;
  now: () => Date;
  /** 驗證 LINE ID Token，回傳 LINE userId；失敗丟錯 */
  verifyIdToken: (idToken: string) => Promise<string>;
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
