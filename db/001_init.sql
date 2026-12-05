PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  location_label TEXT,
  currency_code TEXT NOT NULL DEFAULT 'KES',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS group_members (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES groups(id),
  full_name TEXT NOT NULL,
  phone_e164 TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('MEMBER', 'TREASURER', 'CHAIR_SECRETARY', 'AUDITOR')),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED', 'EXITED')),
  joined_on TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS group_rules (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES groups(id),
  contribution_amount_minor INTEGER NOT NULL,
  frequency TEXT NOT NULL CHECK (frequency IN ('WEEKLY', 'BIWEEKLY', 'MONTHLY')),
  grace_days INTEGER NOT NULL DEFAULT 0,
  late_penalty_minor INTEGER NOT NULL DEFAULT 0,
  max_loan_multiplier REAL NOT NULL DEFAULT 3.0,
  loan_fee_bps INTEGER NOT NULL DEFAULT 0,
  effective_from TEXT NOT NULL,
  created_by_member_id TEXT NOT NULL REFERENCES group_members(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS cycles (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES groups(id),
  cycle_index INTEGER NOT NULL,
  starts_on TEXT NOT NULL,
  due_on TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'RECONCILING', 'CLOSED')),
  UNIQUE (group_id, cycle_index)
);

CREATE TABLE IF NOT EXISTS loans (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES groups(id),
  borrower_member_id TEXT NOT NULL REFERENCES group_members(id),
  principal_minor INTEGER NOT NULL,
  total_repayable_minor INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'ACTIVE', 'CLEARED', 'DEFAULTED')),
  disbursed_at TEXT,
  approved_by_member_id TEXT REFERENCES group_members(id)
);

-- Append-only financial journal: never overwrite amounts; use reversals_of_entry_id
CREATE TABLE IF NOT EXISTS ledger_entries (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES groups(id),
  cycle_id TEXT REFERENCES cycles(id),
  member_id TEXT NOT NULL REFERENCES group_members(id),
  loan_id TEXT REFERENCES loans(id),
  entry_type TEXT NOT NULL CHECK (entry_type IN (
    'CONTRIBUTION',
    'PENALTY',
    'LOAN_DISBURSEMENT',
    'LOAN_REPAYMENT',
    'PAYOUT_DISBURSEMENT',
    'FEE_OR_EXPENSE',
    'REVERSAL'
  )),
  amount_minor INTEGER NOT NULL,
  payment_method TEXT CHECK (payment_method IN ('MPESA', 'CASH', 'BANK', 'ADJUSTMENT')),
  external_ref TEXT,
  state TEXT NOT NULL DEFAULT 'PENDING_VERIFICATION' CHECK (
    state IN ('PENDING_VERIFICATION', 'CONFIRMED', 'FLAGGED', 'VOIDED')
  ),
  reversals_of_entry_id TEXT REFERENCES ledger_entries(id),
  note TEXT,
  recorded_by_member_id TEXT NOT NULL REFERENCES group_members(id),
  confirmed_by_member_id TEXT REFERENCES group_members(id),
  recorded_at TEXT NOT NULL DEFAULT (datetime('now')),
  confirmed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_ledger_group_ref
  ON ledger_entries(group_id, external_ref)
  WHERE external_ref IS NOT NULL;

CREATE TABLE IF NOT EXISTS disputes (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES groups(id),
  ledger_entry_id TEXT REFERENCES ledger_entries(id),
  raised_by_member_id TEXT NOT NULL REFERENCES group_members(id),
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'UNDER_REVIEW', 'RESOLVED')),
  resolution_note TEXT,
  resolved_by_member_id TEXT REFERENCES group_members(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at TEXT
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES groups(id),
  actor_member_id TEXT NOT NULL REFERENCES group_members(id),
  action TEXT NOT NULL,
  target_table TEXT NOT NULL,
  target_id TEXT NOT NULL,
  metadata_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
