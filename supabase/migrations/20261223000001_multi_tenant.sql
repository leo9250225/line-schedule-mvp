-- 多客戶、模組授權、多 LINE 官方帳號（規劃書「客戶、模組與兩個入口」「多帳號架構」）
-- 客戶公司 companies ─< 社區 sites ─< 住戶；員工 guards 屬於客戶公司。
-- 每個社區一個住戶端官方帳號、每家客戶公司一個員工端官方帳號，全部掛在系統商的同一個 LINE Provider。

create table companies (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  kind text not null check (kind in ('security','property','both')),
  modules text[] not null default '{schedule}',      -- 授權：schedule（排班）、community（社區管理）
  contract_until date,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

-- 系統商（我方）人員：建客戶公司、設模組、跑開通精靈、看用量
create table platform_admins (
  line_user_id text primary key,
  name text not null,
  created_at timestamptz not null default now()
);

alter table sites add column company_id uuid references companies(id);
alter table guards add column company_id uuid references companies(id);

-- 既有資料歸到一筆預設公司（全新資料庫沒有資料就不建）
do $$
declare cid uuid;
begin
  if exists (select 1 from sites) or exists (select 1 from guards) then
    insert into companies (name, kind, modules) values ('預設公司', 'security', '{schedule,community}') returning id into cid;
    update sites set company_id = cid where company_id is null;
    update guards set company_id = cid where company_id is null;
  end if;
end $$;

alter table sites alter column company_id set not null;
alter table guards alter column company_id set not null;
create index on sites(company_id);
create index on guards(company_id);

-- 員工編號改為公司內唯一
alter table guards drop constraint guards_employee_no_key;
alter table guards add constraint guards_company_employee_no_key unique (company_id, employee_no);

-- LINE 官方帳號（Messaging API channel＋LIFF）。密鑰只存 Supabase Vault 的 secret id，不存明碼。
create table line_channels (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references companies(id) on delete cascade,
  site_id uuid references sites(id) on delete cascade,  -- null = 客戶公司的員工帳號
  kind text not null check (kind in ('company','community')),
  bot_user_id text unique,                  -- webhook 的 destination；開通精靈查 /v2/bot/info 後填入
  basic_id text,                            -- @xxxx，產生加好友連結
  display_name text,
  login_channel_id text not null,           -- 驗證 LIFF ID Token 用
  liff_id text not null unique,
  secret_vault_id uuid not null,            -- vault.secrets：channel secret
  token_vault_id uuid not null,             -- vault.secrets：channel access token
  rich_menu_ids jsonb not null default '{}',-- {resident:'richmenu-…', manager:'…'} 或 {guard:'…'}
  plan text,                                -- free / light / standard，給報表估費用
  setup_status text not null default 'draft' check (setup_status in ('draft','verified','live')),
  setup_checks jsonb not null default '{}', -- 開通精靈各項檢查結果
  usage jsonb not null default '{}',        -- 每天查的當月則數 {limit, used, checked_at}
  quota_warned_month date,                  -- 本月已提醒過 80%
  active boolean not null default true,
  created_at timestamptz not null default now(),
  check ((kind = 'company') = (site_id is null))
);
create unique index line_channels_one_per_site on line_channels(site_id) where kind = 'community' and active;
create unique index line_channels_one_per_company on line_channels(company_id) where kind = 'company' and active;

alter table notification_log add column channel_id uuid references line_channels(id) on delete set null;
alter table notification_log drop constraint notification_log_kind_check;
alter table notification_log add constraint notification_log_kind_check
  check (kind in ('schedule','leave','member','parcel','notice','visitor','facility','repair','fee','system'));

alter table companies enable row level security;
alter table platform_admins enable row level security;
alter table line_channels enable row level security;
