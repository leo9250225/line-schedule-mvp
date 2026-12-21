-- ===== 社區管理第一階段：身分、住戶、公告、包裹 =====

alter table sites
  add column code text unique,                               -- 社區代碼（住戶綁定用，例如 AB12）
  add column modules text[] not null default '{schedule}';  -- schedule, residents, notices, parcels, ...

-- 一個 LINE userId 可在多個社區有多個身分（保全與公司主管仍在 guards）
create table memberships (
  id uuid primary key default gen_random_uuid(),
  line_user_id text not null,
  site_id uuid not null references sites(id) on delete cascade,
  role text not null check (role in ('resident','manager','committee')),
  display_name text not null,
  phone text,
  status text not null default 'pending' check (status in ('pending','active','inactive')),
  created_at timestamptz not null default now(),
  unique (line_user_id, site_id, role)
);
create index on memberships(site_id, role, status);

create table units (
  id uuid primary key default gen_random_uuid(),
  site_id uuid not null references sites(id) on delete cascade,
  building text not null default '',
  floor text,
  unit_no text not null,                 -- 例：12F-3
  area_ping numeric(8,2),                -- 坪數（管理費用）
  bind_code text not null,               -- 6 位驗證碼，遷出時重發
  bind_fail_count int not null default 0,
  bind_locked_until timestamptz,
  status text not null default 'occupied' check (status in ('occupied','vacant')),
  unique (site_id, building, unit_no)
);

create table unit_residents (
  unit_id uuid not null references units(id) on delete cascade,
  membership_id uuid not null references memberships(id) on delete cascade,
  relation text not null check (relation in ('owner','tenant','family')),
  is_primary boolean not null default false,   -- 可核准同戶其他人
  status text not null default 'pending' check (status in ('pending','active')),
  created_at timestamptz not null default now(),
  primary key (unit_id, membership_id)
);
create index on unit_residents(membership_id);

-- 總幹事／委員帳號邀請碼：公司主管建立，對方用 LINE 綁定
create table staff_invites (
  code text primary key,
  site_id uuid not null references sites(id) on delete cascade,
  role text not null check (role in ('manager','committee')),
  display_name text not null,
  expires_at timestamptz not null,
  used_by uuid references memberships(id),
  used_at timestamptz,
  created_at timestamptz not null default now()
);

create table notices (
  id uuid primary key default gen_random_uuid(),
  site_id uuid not null references sites(id) on delete cascade,
  title text not null,
  body text not null,
  category text not null check (category in ('general','outage','event','urgent')),
  image_paths text[] not null default '{}' check (cardinality(image_paths) <= 4),
  pinned boolean not null default false,
  publish_at timestamptz not null default now(),
  expire_at timestamptz,
  pushed_at timestamptz,                 -- 推播過才有值
  created_by uuid references memberships(id),
  created_at timestamptz not null default now()
);
create index on notices(site_id, publish_at);

create table notice_reads (
  notice_id uuid not null references notices(id) on delete cascade,
  unit_id uuid not null references units(id) on delete cascade,
  read_at timestamptz not null default now(),
  primary key (notice_id, unit_id)
);

create table parcels (
  id uuid primary key default gen_random_uuid(),
  site_id uuid not null references sites(id) on delete cascade,
  unit_id uuid not null references units(id),
  direction text not null default 'in' check (direction in ('in','deposit')), -- 代收／住戶寄放
  kind text not null check (kind in ('parcel','registered','cold','large','other')),
  carrier text,
  recipient_name text,
  location text,                         -- 存放位置
  photo_path text,
  note text,
  status text not null default 'waiting' check (status in ('waiting','picked','returned')),
  logged_by uuid references guards(id),
  logged_at timestamptz not null default now(),
  notified_at timestamptz,
  reminded_at timestamptz,
  picked_by_name text,
  picked_signature_path text,
  picked_handled_by uuid references guards(id),
  picked_at timestamptz,
  -- 已領件必須有領取人、時間、簽名
  check (status <> 'picked' or (picked_by_name is not null and picked_at is not null and picked_signature_path is not null))
);
create index on parcels(site_id, status);
create index on parcels(unit_id, status);

alter table memberships enable row level security;
alter table units enable row level security;
alter table unit_residents enable row level security;
alter table staff_invites enable row level security;
alter table notices enable row level security;
alter table notice_reads enable row level security;
alter table parcels enable row level security;

-- 照片與簽名：私有 bucket community，路徑 <site_id>/<模組>/<id>.jpg
-- （本機測試的 PostgreSQL 沒有 storage schema，所以用條件判斷）
do $$
begin
  if exists (select 1 from pg_namespace where nspname = 'storage') then
    insert into storage.buckets (id, name, public) values ('community', 'community', false)
    on conflict (id) do nothing;
  end if;
end $$;
