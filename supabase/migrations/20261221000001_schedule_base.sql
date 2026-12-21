-- 保全排班基礎資料表（MVP 骨架）
-- 慣例：uuid 主鍵、created_at、狀態用 text + check、每張表開 RLS 但不給 policy，
-- 前端一律透過 api Edge Function 存取，不直連資料庫。

create table sites (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  address text,
  created_at timestamptz not null default now()
);

create table guards (
  id uuid primary key default gen_random_uuid(),
  site_id uuid references sites(id) on delete set null,      -- 主要派駐案場
  employee_no text not null unique,
  name text not null,
  phone text,
  role text not null default 'guard' check (role in ('guard','admin')),
  line_user_id text unique,
  bind_code text not null,                                    -- 6 位綁定碼
  bind_fail_count int not null default 0,
  bind_locked_until timestamptz,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table shifts (
  id uuid primary key default gen_random_uuid(),
  site_id uuid not null references sites(id) on delete cascade,
  guard_id uuid references guards(id) on delete set null,
  starts_at timestamptz not null,
  ends_at timestamptz not null check (ends_at > starts_at),
  note text,
  created_at timestamptz not null default now()
);
create index on shifts(site_id, starts_at);
create index on shifts(guard_id, starts_at);

-- 劃休
create table leave_requests (
  id uuid primary key default gen_random_uuid(),
  guard_id uuid not null references guards(id) on delete cascade,
  day date not null,
  reason text,
  status text not null default 'requested' check (status in ('requested','approved','rejected','cancelled')),
  created_at timestamptz not null default now(),
  unique (guard_id, day)
);

-- 主動推播紀錄（統計 LINE 則數用）
create table notification_log (
  id bigint generated always as identity primary key,
  site_id uuid references sites(id) on delete set null,
  kind text not null check (kind in ('schedule','leave','member','parcel','notice','visitor','repair','fee')),
  api text not null check (api in ('push','multicast')),
  recipients int not null,                  -- LINE 計則數＝收件人數
  ref_id uuid,                              -- 相關資料（公告、包裹…）
  membership_ids uuid[] not null default '{}', -- 收件身分，避免同一 LINE 帳號的不同身分混淆
  created_at timestamptz not null default now()
);
create index on notification_log(site_id, created_at);

alter table sites enable row level security;
alter table guards enable row level security;
alter table shifts enable row level security;
alter table leave_requests enable row level security;
alter table notification_log enable row level security;
