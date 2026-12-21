-- ===== 社區管理第二階段：訪客、公設預約、報修 =====

alter table sites
  add column facility_monthly_points int not null default 10,       -- 每戶每月公設點數（月底不累積）
  add column repair_committee_threshold int not null default 10000; -- 報修預估費用超過此金額需委員核准

alter table notification_log drop constraint notification_log_kind_check;
alter table notification_log add constraint notification_log_kind_check
  check (kind in ('schedule','leave','member','parcel','notice','visitor','facility','repair','fee'));

create table visitors (
  id uuid primary key default gen_random_uuid(),
  site_id uuid not null references sites(id) on delete cascade,
  unit_id uuid not null references units(id),
  visitor_name text not null,
  headcount int not null default 1 check (headcount between 1 and 50),
  plate_no text,
  expected_at timestamptz,
  token text unique,                       -- 一次性 QR 內容（預約才有），用過就清空
  source text not null check (source in ('pre_registered','walk_in')),
  approval text not null default 'approved' check (approval in ('waiting','approved','rejected')),
  created_by uuid references memberships(id),
  checked_in_at timestamptz,
  checked_out_at timestamptz,
  handled_by uuid references guards(id),
  pii_purged_at timestamptz,               -- 1 年後清除姓名與車號
  created_at timestamptz not null default now()
);
create index on visitors(site_id, created_at);
create index on visitors(unit_id, created_at);

create table facilities (
  id uuid primary key default gen_random_uuid(),
  site_id uuid not null references sites(id) on delete cascade,
  name text not null,
  open_rules jsonb not null,               -- [{"weekday":1,"start":"08:00","end":"22:00"}]，weekday 0=週日
  slot_minutes int not null default 60 check (slot_minutes between 15 and 480),
  capacity int not null default 1 check (capacity >= 1),
  needs_approval boolean not null default false,
  cost_points int not null default 0 check (cost_points >= 0),
  book_ahead_days int not null default 14 check (book_ahead_days >= 1),
  weekly_limit_per_unit int,
  cancel_before_hours int not null default 2,
  lottery boolean not null default false,  -- 熱門時段抽籤
  lottery_draw_hours int not null default 48, -- 開始前幾小時開獎
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table facility_bookings (
  id uuid primary key default gen_random_uuid(),
  facility_id uuid not null references facilities(id) on delete cascade,
  unit_id uuid not null references units(id),
  membership_id uuid not null references memberships(id),
  slot_start timestamptz not null,
  slot_end timestamptz not null,
  status text not null default 'booked' check (status in ('requested','booked','rejected','cancelled','lost')),
  points int not null default 0,
  created_at timestamptz not null default now()
);
create index on facility_bookings(facility_id, slot_start);
create index on facility_bookings(unit_id, slot_start);

create table point_ledger (                -- 公設點數帳
  id bigint generated always as identity primary key,
  unit_id uuid not null references units(id) on delete cascade,
  month date not null,
  delta int not null,                      -- 正：發點；負：扣點
  reason text not null check (reason in ('monthly_grant','booking','refund')),
  booking_id uuid references facility_bookings(id),
  created_at timestamptz not null default now()
);
create unique index point_ledger_monthly_grant on point_ledger(unit_id, month) where reason = 'monthly_grant';
create index on point_ledger(unit_id, month);

create table vendors (
  id uuid primary key default gen_random_uuid(),
  site_id uuid not null references sites(id) on delete cascade,
  name text not null,
  category text,
  phone text,
  active boolean not null default true
);

create table repair_tickets (
  id uuid primary key default gen_random_uuid(),
  site_id uuid not null references sites(id) on delete cascade,
  unit_id uuid references units(id),       -- 公共區域為 null
  reporter_membership_id uuid references memberships(id),
  reporter_guard_id uuid references guards(id),
  location text not null,
  category text not null check (category in ('plumbing_electric','elevator','access','cleaning','other')),
  description text not null,
  photo_paths text[] not null default '{}' check (cardinality(photo_paths) <= 4),
  status text not null default 'received' check (status in ('received','assigned','in_progress','await_confirm','closed','rejected')),
  vendor_id uuid references vendors(id),
  estimated_cost int,
  needs_committee boolean not null default false,
  committee_approved_by uuid references memberships(id),
  rating int check (rating between 1 and 5),
  await_confirm_at timestamptz,            -- 進入待住戶確認的時間（7 天自動結案）
  created_at timestamptz not null default now(),
  closed_at timestamptz
);
create index on repair_tickets(site_id, status);

create table repair_events (               -- 狀態變更與留言
  id bigint generated always as identity primary key,
  ticket_id uuid not null references repair_tickets(id) on delete cascade,
  status text,
  message text,
  actor text not null,                     -- membership:<id> / guard:<id> / system
  created_at timestamptz not null default now()
);
create index on repair_events(ticket_id);

alter table visitors enable row level security;
alter table facilities enable row level security;
alter table facility_bookings enable row level security;
alter table point_ledger enable row level security;
alter table vendors enable row level security;
alter table repair_tickets enable row level security;
alter table repair_events enable row level security;
