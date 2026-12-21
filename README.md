# line-schedule-mvp：保全 LINE 排班＋社區管理

保全公司和社區共用同一個 LINE 官方帳號和同一套 Supabase。住戶不用下載 App，在 LINE 裡綁定戶號就能看公告、收包裹通知、出示領件 QR Code；保全在手機 LIFF 頁面登記包裹、掃描領件。

目前完成：**排班基礎骨架**＋**社區管理第一階段**（身分、住戶與戶別、住戶綁定、圖文選單切換、公告、包裹）。
第二階段（訪客、公設、報修）與第三階段（管理費、投票）還沒做。

## 檔案結構

```
supabase/
  migrations/
    20261221000001_schedule_base.sql     排班基礎：sites, guards, shifts, leave_requests, notification_log
    20261221000002_community_stage1.sql  第一階段：sites 加 code/modules；memberships, units, unit_residents,
                                         staff_invites, notices, notice_reads, parcels；Storage bucket community
  functions/
    api/            前端唯一入口：POST { action, idToken, ... }
    cron/           每 5 分鐘：包裹合併推播、預約公告推播、早上 9 點 3 天催領
    line-webhook/   關鍵字「包裹」用 Reply 回覆、核准按鈕 postback
    _shared/
      deps.ts             依賴介面（DB、LINE、Storage、時鐘），正式與測試各自實作
      auth.ts             LINE ID Token 驗證、權限檢查（requireManager / requireCounter …）
      logic.ts            排班純邏輯：可驗證加權抽籤、綁定碼錯誤鎖定
      service.ts          排班動作：保全綁定、班表、劃休、案場、邀請總幹事
      community-logic.ts  社區純邏輯：CSV 解析、個資遮蔽、包裹合併、multicast 分批、領件 QR 簽章
      community.ts        社區動作：住戶綁定／審核／遷出、公告、包裹
      community-cron.ts   排程工作
      notify.ts           推播＋寫 notification_log（記錄收件身分 membership_id）
      richmenu.ts         依身分切換圖文選單
      webhook.ts          webhook 事件處理
      prod.ts             正式環境實作（postgres、LINE API、Supabase Storage）
web/
  index.html     保全頁（櫃台：登記／領件／待領；班表；劃休）
  resident.html  住戶頁（綁定、公告、我的包裹＋領件 QR）
  admin.html     後台（總幹事：住戶名冊、公告、包裹；公司主管另有案場、保全、劃休、班表）
  common.js / style.css / config.js / vendor/qrcode.js
tests/           node:test＋PGlite（WASM PostgreSQL，直接套用真的 migration）
scripts/         圖文選單建立
```

原則（沿用 MVP 慣例）：前端不直連資料庫，每張表開 RLS 但不給 policy，所有存取走 `api` Edge Function；每個 action 先檢查呼叫者對該 `site_id` 的權限。純 HTML＋JS，不用框架。

## 本機開發與測試

需要 Node.js 22 以上（直接執行 .ts，不需編譯）。

```bash
npm install
npm test            # 全部測試
npm run dev         # http://localhost:8787，含示範資料
```

`npm run dev` 不需要 Supabase 或 LINE：資料庫是記憶體中的 PostgreSQL，LINE 推播印在終端機（也可看 `/dev/line`）。網址加 `?dev=<LINE userId>` 切換身分：

| 身分 | 網址 |
|---|---|
| 公司主管 | `/admin.html?dev=U_admin` |
| 總幹事 | `/admin.html?dev=U_mgr` |
| 保全 | `/index.html?dev=U_guard` |
| 住戶 | `/resident.html?dev=U_r1`（未綁定：`?dev=U_new`，社區代碼與驗證碼印在終端機） |

手動跑排程：`curl -X POST localhost:8787/dev/cron`；模擬在 LINE 輸入文字：`curl -X POST localhost:8787/dev/say -d '{"user":"U_r1","text":"包裹"}'`。

## 驗收條件與測試對照

| 規劃書驗收條件 | 測試 |
|---|---|
| 驗證碼錯 5 次鎖 30 分鐘 | `residents.test.ts`、`logic.test.ts` |
| 遷出後舊住戶打開 LIFF 只看到「請重新綁定」、驗證碼重發 | `residents.test.ts` |
| 同戶第一位綁定者可核准同戶其他人 | `residents.test.ts` |
| 只有緊急、停水停電推播；推播只算一次 multicast（每 500 人一批） | `notices.test.ts`（1,200 人 → 500/500/200） |
| 下架時間到自動隱藏；已讀戶數／總戶數 | `notices.test.ts` |
| 5 分鐘內同一戶多件合併成一則；冷藏件立即推播 | `parcels.test.ts` |
| 每件有登記人、登記時間、領取人、領取時間、簽名；已領件不能重複領取 | `parcels.test.ts` |
| 未領 3 天提醒一次、7 天列入逾期清單 | `parcels.test.ts` |
| 保全頁只顯示戶號與收件人姓氏 | `parcels.test.ts` |
| 關鍵字「包裹」用 Reply 回覆（不計則數） | `webhook-schedule.test.ts` |

## 部署

1. **Supabase**
   ```bash
   supabase link --project-ref <ref>
   supabase db push
   supabase functions deploy api
   supabase functions deploy cron
   supabase functions deploy line-webhook
   ```
   `supabase/config.toml` 已關掉這三個 function 的 JWT 驗證（改用 LINE ID Token／webhook 簽章／cron 密鑰）。

2. **環境變數**（`supabase secrets set ...`）

   | 名稱 | 說明 |
   |---|---|
   | `LINE_CHANNEL_ACCESS_TOKEN`、`LINE_CHANNEL_SECRET` | Messaging API channel |
   | `LINE_LOGIN_CHANNEL_IDS` | LIFF 所在 LINE Login channel ID（逗號分隔），用來驗證 ID Token |
   | `RESIDENT_LIFF_URL`、`GUARD_LIFF_URL`、`ADMIN_URL` | 例：`https://liff.line.me/<LIFF ID>` |
   | `RICH_MENU_RESIDENT`、`RICH_MENU_GUARD`、`RICH_MENU_MANAGER` | `scripts/setup-richmenus.ts` 印出的 ID |
   | `PICKUP_QR_SECRET` | 領件 QR 簽章密鑰，隨機 32 字元以上 |
   | `CRON_SECRET` | cron function 呼叫密鑰 |
   | `ALLOWED_ORIGIN` | 前端網址（CORS），預設 `*` |
   | `SUPABASE_URL`、`SUPABASE_SERVICE_ROLE_KEY`、`SUPABASE_DB_URL` | Supabase 自動提供 |

3. **排程**：在 SQL Editor 啟用 `pg_cron`、`pg_net` 後執行
   ```sql
   select cron.schedule('community-every-5min', '*/5 * * * *', $$
     select net.http_post(
       url := 'https://<ref>.supabase.co/functions/v1/cron',
       headers := jsonb_build_object('x-cron-secret', '<CRON_SECRET>'))
   $$);
   ```

4. **前端**：`web/` 放到任何靜態主機，修改 `web/config.js` 的 `apiUrl` 與三個 LIFF ID。LIFF 要開 `openid` scope；保全頁要開「Scan QR」。

5. **LINE**：Messaging API 的 webhook URL 設為 `https://<ref>.supabase.co/functions/v1/line-webhook`；圖文選單：
   ```bash
   node scripts/setup-richmenus.ts
   ```
   圖片在 `assets/richmenu/`。換圖示時把新的 AI 底圖（2 列 x 3 欄）放到 `scripts/richmenu-src/`，執行 `python3 scripts/make-richmenu-images.py`（需要 Pillow、numpy 與中文字型）重新產生。

6. **第一位公司主管**（只有這一步要手動下 SQL）：
   ```sql
   insert into guards (employee_no, name, role, bind_code) values ('A001', '主管姓名', 'admin', '123456');
   ```
   之後用保全頁輸入員工編號 A001＋綁定碼 123456 綁定 LINE，就能進後台建案場、保全，並產生總幹事邀請碼。

## 流程摘要

- **住戶綁定**：後台匯入戶別 CSV → 列印綁定通知單（QR＋社區代碼＋6 位驗證碼）→ 住戶掃 QR 填驗證碼 → 同戶有主要住戶就推給他「同意／拒絕」，沒有就推給總幹事 → 核准後切換住戶圖文選單並推歡迎訊息。
- **包裹**：保全登記（拍照、類型、存放位置）→ cron 每 5 分鐘把同一戶的件合併成一則 Flex 推播（冷藏件登記當下就推）→ 住戶在 LIFF 出示 10 分鐘有效的領件 QR → 保全掃描、勾選、住戶在保全手機簽名。
- **一人多身分**：一個 LINE 帳號可以是保全、又是住戶、又是委員。身分分開存（`guards`、`memberships`），每個頁面只顯示該身分的資料；推播紀錄 `notification_log.membership_ids` 記下收件身分。圖文選單一次只能掛一組，優先順序：管理 → 保全 → 住戶。

## 與規劃書不同、或要注意的地方

- 原本的 MVP 程式不存在，所以排班部分是重新建的**最小骨架**（保全綁定、班表、劃休、主管審核），不是完整排班系統。
- 新增 `staff_invites` 表（總幹事／委員邀請碼），以及 `unit_residents.status`（同一人綁第二戶時要逐戶審核）。
- 公告下架不需要排程：查詢時依 `expire_at` 過濾，時間到就自動隱藏。
- 3 天催領只在台北時間早上 9 點那一輪 cron 執行，避免半夜推播。
- 測試用的 PGlite 只有單一連線，「兩人同時領同一件」測的是交易內的狀態檢查；正式環境另有 `select … for update` 列鎖。
- 圖文選單上的訪客、公設、報修、交班按鈕目前回覆「即將推出」，第二階段再接上功能。
