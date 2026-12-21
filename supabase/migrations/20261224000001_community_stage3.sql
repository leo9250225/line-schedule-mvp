-- 社區管理第三階段：管理費（帳單、繳費、對帳、報表）、線上投票（意見調查）
-- 模組代碼：fees、votes（sites.modules），屬於客戶公司的 community 授權

-- 戶別補管理費欄位
alter table units
  add column parking_spaces int not null default 0 check (parking_spaces >= 0),  -- 車位數（車位費用）
  add column virtual_account text;                                                -- 銀行虛擬帳號（有的話對帳最準）
create unique index units_site_virtual_account_key on units (site_id, virtual_account) where virtual_account is not null;

-- 計費規則：一個社區一組
create table fee_rules (
  id uuid primary key default gen_random_uuid(),
  site_id uuid not null unique references sites(id) on delete cascade,
  method text not null check (method in ('per_ping','fixed')),
  unit_price int not null check (unit_price >= 0),     -- 元／坪 或 元／戶
  parking_fee int not null default 0 check (parking_fee >= 0), -- 每個車位每月
  due_day int not null default 15 check (due_day between 1 and 28),
  payment_info text,                                   -- 轉帳帳號、超商代碼等說明，顯示給住戶
  csv_mapping jsonb not null default '{}',             -- 銀行對帳 CSV 欄位對應：{date, amount, ref, account, memo}
  updated_at timestamptz not null default now()
);

create table fee_bills (
  id uuid primary key default gen_random_uuid(),
  site_id uuid not null references sites(id) on delete cascade,
  unit_id uuid not null references units(id) on delete cascade,
  period date not null check (extract(day from period) = 1),
  amount int not null check (amount >= 0),
  paid_amount int not null default 0 check (paid_amount >= 0),
  due_date date not null,
  virtual_account text,
  status text not null default 'unpaid' check (status in ('unpaid','partial','paid','waived')),
  note text,
  reminded_due_at timestamptz,       -- 到期前 3 天提醒
  reminded_overdue_at timestamptz,   -- 逾期 7 天提醒
  created_at timestamptz not null default now(),
  unique (unit_id, period),
  check (paid_amount <= amount)
);
create index fee_bills_site_period_idx on fee_bills (site_id, period);

create table fee_payments (
  id uuid primary key default gen_random_uuid(),
  bill_id uuid references fee_bills(id) on delete set null,  -- 配不到時為 null
  site_id uuid not null references sites(id) on delete cascade,
  unit_id uuid references units(id) on delete set null,      -- 住戶上傳證明時就知道是哪一戶
  amount int not null check (amount > 0),
  paid_on date not null,
  method text not null check (method in ('transfer','cash','cvs','other')),
  status text not null default 'matched' check (status in ('pending','matched','unmatched','rejected')),
  -- pending：住戶上傳轉帳證明、待總幹事確認；unmatched：匯入銀行明細但配不到帳單
  bank_ref text,                    -- 銀行流水號，防重複匯入
  bank_account text,                -- 匯入時的虛擬帳號／轉出帳號
  memo text,                        -- 銀行備註或住戶說明
  proof_path text,                  -- 住戶上傳轉帳截圖
  matched_by text,                  -- auto / manual:<membership id 或 guard id>
  matched_at timestamptz,
  created_by text,                  -- membership:<id> / guard:<id> / import
  created_at timestamptz not null default now()
);
create unique index fee_payments_site_bank_ref_key on fee_payments (site_id, bank_ref) where bank_ref is not null;
create index fee_payments_site_status_idx on fee_payments (site_id, status);

-- 支出（給每月收支表用；不是會計總帳）
create table fee_expenses (
  id uuid primary key default gen_random_uuid(),
  site_id uuid not null references sites(id) on delete cascade,
  spent_on date not null,
  category text not null,           -- 例：清潔、水電、保全、修繕
  amount int not null check (amount > 0),
  note text,
  repair_ticket_id uuid references repair_tickets(id) on delete set null,
  created_by text,
  created_at timestamptz not null default now()
);
create index fee_expenses_site_date_idx on fee_expenses (site_id, spent_on);

-- ===== 投票（意見調查，不代替區分所有權人會議決議） =====
create table votes (
  id uuid primary key default gen_random_uuid(),
  site_id uuid not null references sites(id) on delete cascade,
  title text not null,
  description text,
  options jsonb not null,           -- ['贊成','反對']
  weight_by text not null default 'unit' check (weight_by in ('unit','area')),
  closes_at timestamptz not null,
  created_by uuid references memberships(id) on delete set null,
  created_at timestamptz not null default now(),
  cancelled_at timestamptz
);
create index votes_site_idx on votes (site_id, closes_at desc);

create table vote_ballots (
  vote_id uuid not null references votes(id) on delete cascade,
  unit_id uuid not null references units(id) on delete cascade,
  option_index int not null check (option_index >= 0),
  membership_id uuid not null references memberships(id),
  created_at timestamptz not null default now(),
  primary key (vote_id, unit_id)    -- 每戶一票：同戶多人綁定時第一個投的算數
);

alter table notification_log drop constraint if exists notification_log_kind_check;
alter table notification_log add constraint notification_log_kind_check
  check (kind in ('schedule','leave','member','parcel','notice','visitor','facility','repair','fee','vote','system'));

alter table fee_rules enable row level security;
alter table fee_bills enable row level security;
alter table fee_payments enable row level security;
alter table fee_expenses enable row level security;
alter table votes enable row level security;
alter table vote_ballots enable row level security;
