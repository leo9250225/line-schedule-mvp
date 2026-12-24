# line-schedule-mvp：保全 LINE 排班＋社區管理

一套 Supabase 服務多家保全／物業公司（多租戶）。每家公司一個「公司帳號」給保全用，每個社區一個「社區帳號」給住戶、總幹事、委員用，各自是獨立的 LINE 官方帳號，密鑰存在 Supabase Vault。住戶不用下載 App，在 LINE 裡綁定戶號就能看公告、收包裹通知、出示領件 QR Code、預約訪客與公設、線上報修、查繳管理費、參加社區意見調查；保全在手機 LIFF 頁面登記包裹與訪客、掃描領件與訪客通行證。

目前完成：**排班基礎骨架**＋**社區管理第一階段**（身分、住戶與戶別、住戶綁定、圖文選單切換、公告、包裹）＋**第二階段**（訪客、公設預約＋點數＋抽籤、報修＋廠商）＋**第三階段**（管理費帳單、銀行對帳、報表、線上投票）。
第一階段已依新版規劃書補上：**客戶公司與兩層模組開關**、**多 LINE 官方帳號**、**系統商開通精靈**、**每日額度檢查**、**保全櫃台依當天班表顯示社區**。

## 檔案結構

```
supabase/
  migrations/
    20261221000001_schedule_base.sql     排班基礎：sites, guards, shifts, leave_requests, notification_log
    20261221000002_community_stage1.sql  第一階段：sites 加 code/modules；memberships, units, unit_residents,
                                         staff_invites, notices, notice_reads, parcels；Storage bucket community
    20261222000001_community_stage2.sql  第二階段：visitors, facilities, facility_bookings, point_ledger,
                                         vendors, repair_tickets, repair_events；sites 加每月點數、報修核准門檻
    20261223000001_multi_tenant.sql      多租戶：companies, platform_admins, line_channels；sites/guards 加 company_id
                                         （既有資料歸到「預設公司」）；員工編號改為公司內唯一
    20261224000001_community_stage3.sql  第三階段：fee_rules, fee_bills, fee_payments, fee_expenses, votes, vote_ballots；
                                         units 加車位數、虛擬帳號
  functions/
    api/            前端唯一入口：POST { action, idToken, ... }
    cron/           每 5 分鐘：包裹合併推播、預約公告推播、公設抽籤開獎、每月 1 日發點與開管理費帳單；
                    早上 9 點 3 天催領、報修 7 天自動結案、額度檢查；10 點管理費到期前 3 天／逾期 7 天提醒；
                    凌晨 3 點清除 1 年前訪客個資
    line-webhook/   關鍵字「包裹／管理費／報修／訪客／公設／公告／投票／交班」用 Reply 回覆、核准按鈕 postback
    _shared/
      deps.ts             依賴介面（DB、LINE、Storage、時鐘），正式與測試各自實作
      auth.ts             LINE ID Token 驗證、權限檢查（requirePlatform / requireAdmin / requireManager / requireCounter …）
      channels.ts         多帳號：從 Vault 讀密鑰、依社區／公司找帳號、LIFF 網址
      platform.ts         系統商動作：客戶公司、開通精靈、額度檢查
      logic.ts            排班純邏輯：可驗證加權抽籤、綁定碼錯誤鎖定
      service.ts          排班動作：保全綁定、班表、劃休、案場、邀請總幹事
      community-logic.ts  社區純邏輯：CSV 解析、個資遮蔽、包裹合併、multicast 分批、領件 QR 簽章
      community.ts        社區動作：住戶綁定／審核／遷出、公告、包裹
      community2.ts       第二階段動作：訪客、公設（含抽籤、點數）、報修與廠商
      fees-logic.ts       第三階段純邏輯：計費、銀行 CSV 解析（民國年、前言列）、備註找戶號、配對、匯出 CSV
      community3.ts       第三階段動作：管理費帳單、繳費、對帳、報表、支出；投票
      util.ts             共用小工具（參數檢查、上傳圖片、簽名網址）
      community-cron.ts   排程工作
      notify.ts           推播＋寫 notification_log（記錄收件身分 membership_id）
      richmenu.ts         依身分切換圖文選單
      webhook.ts          webhook 事件處理
      prod.ts             正式環境實作（postgres、LINE API、Supabase Storage）
web/
  index.html     保全頁（櫃台：登記／領件／待領／訪客／巡邏報修；班表；劃休）
  resident.html  住戶頁（綁定、公告、我的包裹＋領件 QR、訪客、公設、報修、管理費、投票）
  visitor.html   訪客通行證（公開頁，不用登入；住戶用 LINE 傳連結給訪客）
  admin.html     管理入口，依身分分成三個後台（每人只看到自己的；有多個身分才出現「⇄ 切換」）：
                   📋 社區管理 ?c=community  總幹事、委員。從社區官方帳號的「管理選單」進入；首頁是「今天要處理的事」
                                            （待審核住戶、逾期包裹、待派工報修…），社區跟著身分自動帶入，管多個社區才有切換
                   🏢 公司管理 ?c=company    保全公司主管。從保全頁右上角「公司管理」進入；案場、保全、班表、劃休，
                                            邀請總幹事／委員改成產生 QR Code，對方用 LINE 掃描即綁定
                   🛰️ 系統商後台 ?c=platform  開通人員。固定網址（建議用電腦開）；客戶公司、模組授權、開通精靈
                 舊連結 ?tab=repairs 等仍可用，會自動進社區管理
  admin-community.js / admin-company.js / admin-platform.js  三個後台各自的畫面
  common.js / style.css / config.js / vendor/qrcode.js
  richmenu/      三組圖文選單圖片＋richmenus.json（開通精靈從這裡讀）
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
| 系統商（開通人員） | `/admin.html?dev=U_pf` |
| 公司主管 | `/admin.html?dev=U_admin`（公司管理；也能進自己公司社區的社區管理） |
| 總幹事 | `/admin.html?dev=U_mgr` |
| 保全 | `/index.html?dev=U_guard` |
| 管委會委員 | `/admin.html?dev=U_cm` |
| 住戶 | `/resident.html?dev=U_r1`（未綁定：`?dev=U_new`，社區代碼與驗證碼印在終端機） |

示範資料已開啟第二、三階段模組（管理費有上月與本月帳單、一筆住戶上傳的轉帳證明待確認、一個進行中的投票），並有健身房（每格 1 點）、KTV 室（3 點、抽籤）兩個公設、兩家廠商和一張報修單。保全掃訪客 QR 在瀏覽器裡會跳出輸入框，貼上通行證網址即可。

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
| **第二階段** | |
| 訪客 QR 只能用一次、預約時間前後 4 小時內有效，到了通知住戶 | `visitors.test.ts` |
| 無預約訪客推播住戶同意／拒絕；沒人綁 LINE 時保全可代為核准 | `visitors.test.ts` |
| 當天未離開的訪客列入交班事項；訪客個資保留 1 年後清除 | `visitors.test.ts` |
| 公設預約扣點、取消退點；開始前 N 小時內不能取消 | `facilities.test.ts` |
| 兩人同時搶最後一格只能成功一個 | `facilities.test.ts` |
| 每戶每週上限、點數不足、非開放時段 | `facilities.test.ts` |
| 抽籤：截止前只登記不扣點，開獎後中籤扣點、未中通知；用公開種子可重算驗證 | `facilities.test.ts` |
| 每月 1 日發點，重跑不重複，不累積到下個月 | `facilities.test.ts` |
| 報修每次狀態變更推播報修人；待確認 7 天沒回應自動結案 | `repairs.test.ts` |
| 預估費用超過門檻要委員核准才能派工 | `repairs.test.ts` |
| 後台篩選；超過 7 天未結案標紅 | `repairs.test.ts` |
| **多租戶／多帳號** | |
| 公司主管只看得到、改得到自己公司的社區與保全 | `tenancy.test.ts` |
| 兩層模組（公司買的 × 社區開的），沒開回 403；停用的公司全部擋下 | `tenancy.test.ts` |
| 員工編號公司內唯一，從公司帳號的 LIFF 綁定就分得開 | `tenancy.test.ts` |
| 保全櫃台依當天班表顯示社區 | `tenancy.test.ts` |
| 系統商建客戶公司、設模組、建主管帳號；一般人不能用 | `tenancy.test.ts` |
| 開通精靈：密鑰只存 Vault、依序檢查、全部通過才能上線；更新憑證刪除舊密鑰 | `channels.test.ts` |
| 推播走對帳號：住戶通知用社區帳號、保全通知用公司帳號；同一人兩個身分各自收 | `channels.test.ts` |
| webhook：未知帳號、簽章錯、destination 不符都擋下 | `channels.test.ts` |
| 額度用到 80% 提醒升級，一個月只提醒一次 | `channels.test.ts` |
| **第三階段** | |
| 每月 1 日依規則（每坪單價×坪數或每戶固定＋車位費）開帳單，不推播；重跑不重複 | `fees.test.ts` |
| 到期前 3 天、逾期 7 天各推一次未繳戶 | `fees.test.ts` |
| 銀行 CSV 以虛擬帳號或「備註戶號＋金額」自動配對；配不到的手動指定；bank_ref 防重複 | `fees.test.ts` |
| 一張帳單只能被配到繳清為止，繳清後不能再配；部分付款保留餘額 | `fees.test.ts` |
| 住戶看帳單、繳費方式、上傳轉帳證明；總幹事確認入帳 | `fees.test.ts` |
| 每月收支表、欠費清單，可匯出 Excel（CSV）；委員唯讀 | `fees.test.ts` |
| 投票每戶一票（同戶第一位投的算數）、可依坪數計票、畫面註明「意見調查，不代替區權會決議」 | `votes.test.ts` |

## 部署

1. **Supabase**
   ```bash
   supabase link --project-ref <ref>
   supabase db push
   supabase functions deploy api
   ```
   只要部署 `api` 這一支：它同時提供 `/functions/v1/api`（前端）、`/functions/v1/api/line-webhook?ch=…`（LINE webhook）、`/functions/v1/api/cron`（排程）。
   `cron/`、`line-webhook/` 兩支獨立 function 仍保留，要分開部署時記得設 `WEBHOOK_URL`。
   `supabase/config.toml` 已關掉 JWT 驗證（改用 LINE ID Token／webhook 簽章／cron 密鑰）。
   **正式專案**：`line-schedule-mvp`（ref `galwkcpjdhygraehjebx`，東京），2026-12-21 已套用全部 migration 並設定好排程。

2. **環境變數**（`supabase secrets set ...`）

   | 名稱 | 說明 |
   |---|---|
   | `WEB_BASE_URL` | `web/` 放置的網址，開通精靈從 `<WEB_BASE_URL>/richmenu/` 讀圖文選單圖片 |
   | `LINE_LOGIN_CHANNEL_IDS` | 後台 LIFF 所在 LINE Login channel ID（逗號分隔）；各帳號自己的 Login channel 在開通精靈填 |
   | `ADMIN_URL` | 後台網址 |
   | `LINE_CHANNEL_ACCESS_TOKEN`、`LINE_CHANNEL_SECRET`、`RESIDENT_LIFF_URL`、`GUARD_LIFF_URL`、`RICH_MENU_*` | **選填**，只給單一帳號／本機模式用；多帳號模式的密鑰都在 Vault |
   | `VISITOR_PASS_URL` | 訪客通行證頁的**一般網址**（不是 LIFF），例：`https://<你的網域>/visitor.html`，訪客不用登入 LINE 也能開 |
   | `PICKUP_QR_SECRET` | 選填：領件 QR 簽章密鑰；沒設就用 service role key |
   | `CRON_SECRET` | 選填：cron 呼叫密鑰；沒設就讀 Vault 裡名為 `cron_secret` 的密鑰 |
   | `WEBHOOK_URL` | 選填：預設 `<SUPABASE_URL>/functions/v1/api/line-webhook` |
   | `ALLOWED_ORIGIN` | 前端網址（CORS），預設 `*` |
   | `SUPABASE_URL`、`SUPABASE_SERVICE_ROLE_KEY`、`SUPABASE_DB_URL` | Supabase 自動提供 |

3. **排程**：啟用 `pg_cron`、`pg_net`，cron 密鑰放 Vault（不出現在任何檔案）
   ```sql
   select vault.create_secret(encode(gen_random_bytes(32), 'hex'), 'cron_secret');
   select cron.schedule('community-every-5min', '*/5 * * * *', $$
     select net.http_post(
       url := 'https://<ref>.supabase.co/functions/v1/api/cron',
       headers := jsonb_build_object('x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'cron_secret')),
       timeout_milliseconds := 60000)
   $$);
   ```

4. **前端**：`web/` 放到任何靜態主機，修改 `web/config.js` 的 `apiUrl` 與後台 LIFF ID。各帳號的 LIFF Endpoint URL 一律寫成 `<頁面>?lid=<該 LIFF ID>`（例：`resident.html?lid=1650000001-abcd`），開通精靈會顯示正確網址；後端用 `lid` 找到帳號、用它的 Login channel 驗證 ID Token。LIFF 要開 `openid`、`profile` scope；保全頁要開「Scan QR」。

5. **LINE 帳號開通（系統商後台 🛰️ 系統商分頁）**：建客戶公司 → 登記帳號（channel ID、secret、access token、Login channel ID、LIFF ID；secret 與 token 直接存進 Vault，之後不再顯示）→ 依序跑精靈：
   1. Token 有效（呼叫 bot info）　2. 確認帳號名稱　3. 設定並測試 webhook（`.../api/line-webhook?ch=<帳號 id>`，自動設定）
   4. 建立圖文選單　5. 用開通專用 LINE 帳號掃 QR 開 `?setup=1`，確認 LIFF 登入與同一 Provider　6. 查方案與額度
   全部通過（verified）才能按「上線」（live）；推播只走 live 的帳號。重發 token 後在同一頁「更新憑證」，舊密鑰從 Vault 刪除、檢查重跑。
   Vault 需要 `supabase_vault` extension（Supabase 預設已開）。
   單一帳號／本機模式仍可用 `node scripts/setup-richmenus.ts`。圖片在 `web/richmenu/`。換圖示時把新的 AI 底圖（2 列 x 3 欄）放到 `scripts/richmenu-src/`，執行 `python3 scripts/make-richmenu-images.py`（需要 Pillow、numpy 與中文字型）重新產生。

6. **第一位系統商人員**（只有這一步要手動下 SQL）：用 LINE 打開後台，畫面會顯示你的 LINE userId，然後
   ```sql
   insert into platform_admins (line_user_id, name) values ('U...', '開通人員');
   ```
   之後在 🛰️ 系統商分頁建客戶公司、設定可用模組、建公司主管帳號（產生員工編號＋綁定碼），主管從公司帳號的保全頁綁定 LINE 即可進後台建社區、保全，並產生總幹事邀請碼。

## 流程摘要

- **住戶綁定**：後台匯入戶別 CSV → 列印綁定通知單（QR＋社區代碼＋6 位驗證碼）→ 住戶掃 QR 填驗證碼 → 同戶有主要住戶就推給他「同意／拒絕」，沒有就推給總幹事 → 核准後切換住戶圖文選單並推歡迎訊息。
- **包裹**：保全登記（拍照、類型、存放位置）→ cron 每 5 分鐘把同一戶的件合併成一則 Flex 推播（冷藏件登記當下就推）→ 住戶在 LIFF 出示 10 分鐘有效的領件 QR → 保全掃描、勾選、住戶在保全手機簽名。
- **訪客**：住戶預約 → 產生一次性通行證連結，用 LINE 傳給訪客 → 訪客到櫃台出示 QR → 保全掃描登記入內並通知住戶。沒預約的訪客由保全登記，住戶在 LINE 按同意／拒絕（該戶沒人綁 LINE 時保全用對講機確認後代為同意）。離開時保全按「離開」；當天沒離開的隔天列在「交班事項」。
- **公設**：每戶每月 1 日發點（預設 10 點，不累積）。一般公設先到先得；需審核的送總幹事核准（拒絕退點）；抽籤的時段在開始前 48 小時（可設定）以前只登記不扣點，到時由 cron 開獎，本月已中過的權重較低，種子由公設＋時段＋登記名單組成，事後可重算驗證。
- **報修**：住戶或保全開單（可附 4 張照片）→ 總幹事派工給廠商並填預估費用（超過門檻先送委員核准）→ 處理中 → 待住戶確認 → 住戶按「已修好」並評分即結案；7 天沒回應自動結案。每一步都推播給報修人。
- **一人多身分**：一個 LINE 帳號可以是保全、又是住戶、又是委員。身分分開存（`guards`、`memberships`），每個頁面只顯示該身分的資料；推播紀錄 `notification_log.membership_ids` 記下收件身分。推播依收件身分走對應帳號（住戶、總幹事走社區帳號；保全走公司帳號），`notification_log.channel_id` 記下用哪個帳號。

## 與規劃書不同、或要注意的地方

- 原本的 MVP 程式不存在，所以排班部分是重新建的**最小骨架**（保全綁定、班表、劃休、主管審核），不是完整排班系統。
- 新增 `staff_invites` 表（總幹事／委員邀請碼），以及 `unit_residents.status`（同一人綁第二戶時要逐戶審核）。
- 公告下架不需要排程：查詢時依 `expire_at` 過濾，時間到就自動隱藏。
- 3 天催領只在台北時間早上 9 點那一輪 cron 執行，避免半夜推播。
- 測試用的 PGlite 只有單一連線，「兩人同時領同一件」測的是交易內的狀態檢查；正式環境另有 `select … for update` 列鎖。
- 圖文選單已全部接上功能：住戶的訪客、公設、報修直接開住戶頁對應分頁；保全的訪客與交班事項都開櫃台的訪客畫面（交班事項就在訪客清單最上面）；管理的未結報修開後台報修分頁。圖片已重新產生（拿掉「即將推出」）。
- 第二、三階段與多租戶 migration 都還**沒有**套用到任何 Supabase 專案。
- 頁面上的時間一律以台灣時間顯示，不受手機時區設定影響。
- 抽籤公設「中籤前不扣點」：登記時只檢查點數夠不夠，開獎中籤才扣；中籤時點數已不足則視為未中。
- 多租戶 migration 只在資料表已有資料時才建「預設公司」並把既有社區、保全歸過去；空資料庫不會多一筆公司。
- 推播找不到 live 帳號時，退回 `LINE_CHANNEL_ACCESS_TOKEN` 那個預設帳號；兩者都沒有就略過不推（也不寫 notification_log）。
- 額度檢查在每天早上 9 點那輪 cron 跑；額度用到 80% 推播給該社區總幹事（公司帳號則給公司主管），後台上方也會出現提醒。每月估算用量以「戶數 × 8.5 則」計算。
- 圖文選單每個帳號各自建：社區帳號依身分掛管理版或住戶版，公司帳號掛保全版，所以「一次只能掛一組」的限制只在同一個帳號內。
- **管理費對帳**：規劃書只說「匯入銀行 CSV」，各銀行格式不同，所以做成「欄位對應」：第一次匯入時選哪一欄是日期、存入金額、交易序號、虛擬帳號、備註，之後自動記住。支援 Big5 檔、前面有說明列、民國年日期、金額有千分位。
- 自動配對規則：有虛擬帳號就配給那一戶（金額剛好的帳單優先，否則最舊一張、算部分付款）；沒有虛擬帳號時，備註裡找得到戶號而且金額剛好等於某張帳單的未繳金額才配，其他一律放「待處理」由總幹事決定，避免配錯。
- 「一張帳單只能被配對一次」做成：繳清（或免繳）的帳單不能再配任何款項、同一筆款項只能配一次、金額不能超過未繳餘額。一筆款項只配一張帳單；一次繳兩個月的，請在「待處理」分兩次配或請住戶分開轉帳（之後可再加拆帳）。
- 新增 `fee_expenses`（支出）表，給「每月收支表」用；不是會計總帳。戶別加 `parking_spaces`（車位數）、`virtual_account`（虛擬帳號），用住戶 CSV 匯入。
- 開帳單不推播（省則數），只在 LIFF 顯示；催繳每戶每期最多推 2 次。住戶也可在 LINE 輸入「管理費」用免費的 Reply 查詢。
- 線上投票只當意見調查，住戶頁與後台都有「不代替區分所有權人會議決議」的說明；截止前住戶看不到結果，委員與總幹事隨時看得到。發起時可選擇要不要推播通知住戶（會計則數）。
- 匯出檔名用英文（`arrears-2027-01.csv` 等），因為部分瀏覽器下載中文檔名會變成 `download`。
- 住戶圖文選單第 3 格由「查包裹」改成「💰 管理費」（新底圖），查包裹仍可輸入關鍵字「包裹」；投票從住戶頁分頁或輸入「投票」進入。已上線的帳號要在開通精靈重跑「建立圖文選單」才會換新圖。
