BEGIN;

CREATE TABLE IF NOT EXISTS groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  location_label TEXT,
  currency_code TEXT NOT NULL DEFAULT 'KES',
  currency TEXT NOT NULL DEFAULT 'KES',
  monthly_contribution NUMERIC(12, 2) NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE groups
  ADD COLUMN IF NOT EXISTS location_label TEXT,
  ADD COLUMN IF NOT EXISTS currency_code TEXT NOT NULL DEFAULT 'KES',
  ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'KES',
  ADD COLUMN IF NOT EXISTS monthly_contribution NUMERIC(12, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

UPDATE groups
SET currency_code = COALESCE(currency_code, currency, 'KES'),
    currency = COALESCE(currency, currency_code, 'KES');

CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  name TEXT,
  full_name TEXT,
  role TEXT NOT NULL DEFAULT 'member',
  phone TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE members
  ADD COLUMN IF NOT EXISTS name TEXT,
  ADD COLUMN IF NOT EXISTS full_name TEXT,
  ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'member',
  ADD COLUMN IF NOT EXISTS phone TEXT,
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

UPDATE members
SET full_name = COALESCE(full_name, name),
    name = COALESCE(name, full_name);

CREATE TABLE IF NOT EXISTS ledger_entries (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  cycle_id TEXT,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE RESTRICT,
  recorded_by_member_id TEXT,
  confirmed_by_member_id TEXT,
  entry_type TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'PENDING_VERIFICATION',
  status TEXT NOT NULL DEFAULT 'pending',
  amount NUMERIC(12, 2),
  amount_minor BIGINT NOT NULL DEFAULT 0,
  payment_method TEXT NOT NULL DEFAULT 'MPESA',
  external_ref TEXT,
  reversals_of_entry_id TEXT,
  note TEXT,
  created_by TEXT,
  confirmed_by TEXT,
  confirmed_at TIMESTAMPTZ,
  reversed_at TIMESTAMPTZ,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE ledger_entries DROP CONSTRAINT IF EXISTS ledger_entries_entry_type_check;
ALTER TABLE ledger_entries DROP CONSTRAINT IF EXISTS ledger_entries_status_check;
ALTER TABLE ledger_entries DROP CONSTRAINT IF EXISTS ledger_entries_amount_check;
ALTER TABLE ledger_entries DROP CONSTRAINT IF EXISTS ledger_entries_amount_minor_check;
ALTER TABLE ledger_entries ALTER COLUMN amount DROP NOT NULL;

ALTER TABLE ledger_entries
  ADD COLUMN IF NOT EXISTS cycle_id TEXT,
  ADD COLUMN IF NOT EXISTS recorded_by_member_id TEXT,
  ADD COLUMN IF NOT EXISTS confirmed_by_member_id TEXT,
  ADD COLUMN IF NOT EXISTS state TEXT NOT NULL DEFAULT 'PENDING_VERIFICATION',
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS amount NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS amount_minor BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS payment_method TEXT NOT NULL DEFAULT 'MPESA',
  ADD COLUMN IF NOT EXISTS external_ref TEXT,
  ADD COLUMN IF NOT EXISTS reversals_of_entry_id TEXT,
  ADD COLUMN IF NOT EXISTS note TEXT,
  ADD COLUMN IF NOT EXISTS created_by TEXT,
  ADD COLUMN IF NOT EXISTS confirmed_by TEXT,
  ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reversed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE OR REPLACE FUNCTION sync_ledger_entry_columns()
RETURNS TRIGGER AS $$ BEGIN IF NEW.amount_minor IS NOT NULL THEN NEW.amount := (NEW.amount_minor::numeric / 100.0); ELSIF NEW.amount IS NOT NULL THEN NEW.amount_minor := ROUND(NEW.amount * 100)::bigint; ELSE NEW.amount_minor := 0; NEW.amount := 0.00; END IF;    NEW.recorded_by_member_id := COALESCE(NEW.recorded_by_member_id, NEW.created_by, NEW.member_id); NEW.created_by := COALESCE(NEW.created_by, NEW.recorded_by_member_id); NEW.confirmed_by_member_id := COALESCE(NEW.confirmed_by_member_id, NEW.confirmed_by); NEW.confirmed_by := COALESCE(NEW.confirmed_by, NEW.confirmed_by_member_id);    IF NEW.state IS NOT NULL THEN NEW.status := CASE UPPER(NEW.state) WHEN 'CONFIRMED' THEN 'confirmed' WHEN 'FLAGGED' THEN 'disputed' WHEN 'REVERSED' THEN 'reversed' ELSE 'pending' END; ELSIF NEW.status IS NOT NULL THEN NEW.state := CASE UPPER(NEW.status) WHEN 'CONFIRMED' THEN 'CONFIRMED' WHEN 'FLAGGED' THEN 'FLAGGED' WHEN 'DISPUTED' THEN 'FLAGGED' WHEN 'REVERSED' THEN 'REVERSED' ELSE 'PENDING_VERIFICATION' END; ELSE NEW.state := 'PENDING_VERIFICATION'; NEW.status := 'pending'; END IF;    NEW.recorded_at := COALESCE(NEW.recorded_at, NEW.created_at, NOW()); NEW.created_at := COALESCE(NEW.created_at, NEW.recorded_at, NOW());    RETURN NEW; END; $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_sync_ledger_entry_columns ON ledger_entries;
CREATE TRIGGER trg_sync_ledger_entry_columns
BEFORE INSERT OR UPDATE ON ledger_entries
FOR EACH ROW
EXECUTE FUNCTION sync_ledger_entry_columns();

CREATE TABLE IF NOT EXISTS disputes (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  entry_id TEXT,
  ledger_entry_id TEXT,
  raised_by TEXT,
  raised_by_member_id TEXT,
  resolved_by_member_id TEXT,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'OPEN',
  resolution_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ
);

ALTER TABLE disputes DROP CONSTRAINT IF EXISTS disputes_status_check;
ALTER TABLE disputes ALTER COLUMN entry_id DROP NOT NULL;
ALTER TABLE disputes ALTER COLUMN raised_by DROP NOT NULL;

ALTER TABLE disputes
  ADD COLUMN IF NOT EXISTS entry_id TEXT,
  ADD COLUMN IF NOT EXISTS ledger_entry_id TEXT,
  ADD COLUMN IF NOT EXISTS raised_by TEXT,
  ADD COLUMN IF NOT EXISTS raised_by_member_id TEXT,
  ADD COLUMN IF NOT EXISTS resolved_by_member_id TEXT,
  ADD COLUMN IF NOT EXISTS reason TEXT,
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'OPEN',
  ADD COLUMN IF NOT EXISTS resolution_note TEXT,
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ;

CREATE OR REPLACE FUNCTION sync_dispute_columns()
RETURNS TRIGGER AS $$ BEGIN NEW.ledger_entry_id := COALESCE(NEW.ledger_entry_id, NEW.entry_id); NEW.entry_id := COALESCE(NEW.entry_id, NEW.ledger_entry_id); NEW.raised_by_member_id := COALESCE(NEW.raised_by_member_id, NEW.raised_by); NEW.raised_by := COALESCE(NEW.raised_by, NEW.raised_by_member_id); NEW.status := UPPER(COALESCE(NEW.status, 'OPEN')); RETURN NEW; END; $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_sync_dispute_columns ON disputes;
CREATE TRIGGER trg_sync_dispute_columns
BEFORE INSERT OR UPDATE ON disputes
FOR EACH ROW
EXECUTE FUNCTION sync_dispute_columns();

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  actor_id TEXT,
  actor_member_id TEXT,
  action TEXT NOT NULL,
  entity_type TEXT,
  entity_id TEXT,
  target_table TEXT,
  target_id TEXT,
  details JSONB,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$ BEGIN IF EXISTS ( SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'audit_logs' AND column_name = 'id' AND data_type <> 'text' ) THEN ALTER TABLE audit_logs ALTER COLUMN id DROP DEFAULT; ALTER TABLE audit_logs ALTER COLUMN id TYPE TEXT USING id::text; END IF; END $$;

ALTER TABLE audit_logs ALTER COLUMN entity_type DROP NOT NULL;
ALTER TABLE audit_logs ALTER COLUMN entity_id DROP NOT NULL;

ALTER TABLE audit_logs
  ADD COLUMN IF NOT EXISTS actor_id TEXT,
  ADD COLUMN IF NOT EXISTS actor_member_id TEXT,
  ADD COLUMN IF NOT EXISTS action TEXT,
  ADD COLUMN IF NOT EXISTS entity_type TEXT,
  ADD COLUMN IF NOT EXISTS entity_id TEXT,
  ADD COLUMN IF NOT EXISTS target_table TEXT,
  ADD COLUMN IF NOT EXISTS target_id TEXT,
  ADD COLUMN IF NOT EXISTS details JSONB,
  ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE OR REPLACE FUNCTION sync_audit_log_columns()
RETURNS TRIGGER AS $$ BEGIN NEW.entity_type := COALESCE(NEW.entity_type, NEW.target_table, 'unknown'); NEW.entity_id := COALESCE(NEW.entity_id, NEW.target_id, 'unknown'); NEW.target_table := COALESCE(NEW.target_table, NEW.entity_type); NEW.target_id := COALESCE(NEW.target_id, NEW.entity_id); NEW.actor_id := COALESCE(NEW.actor_id, NEW.actor_member_id); NEW.actor_member_id := COALESCE(NEW.actor_member_id, NEW.actor_id); NEW.details := COALESCE(NEW.details, NEW.metadata, '{}'::jsonb); NEW.metadata := COALESCE(NEW.metadata, NEW.details, '{}'::jsonb); RETURN NEW; END; $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_sync_audit_log_columns ON audit_logs;
CREATE TRIGGER trg_sync_audit_log_columns
BEFORE INSERT OR UPDATE ON audit_logs
FOR EACH ROW
EXECUTE FUNCTION sync_audit_log_columns();

CREATE INDEX IF NOT EXISTS idx_members_group_id ON members(group_id);
CREATE INDEX IF NOT EXISTS idx_ledger_entries_group_id ON ledger_entries(group_id);
CREATE INDEX IF NOT EXISTS idx_ledger_entries_member_id ON ledger_entries(member_id);
CREATE INDEX IF NOT EXISTS idx_ledger_entries_recorded_at ON ledger_entries(recorded_at DESC);
CREATE INDEX IF NOT EXISTS idx_disputes_group_id ON disputes(group_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_group_id ON audit_logs(group_id);

-- Backfill existing rows before seeding
UPDATE ledger_entries
SET amount_minor = COALESCE(amount_minor, ROUND(COALESCE(amount, 0) * 100)::bigint),
    amount = COALESCE(amount, amount_minor::numeric / 100.0);

UPDATE disputes
SET entry_id = COALESCE(entry_id, ledger_entry_id),
    ledger_entry_id = COALESCE(ledger_entry_id, entry_id),
    raised_by = COALESCE(raised_by, raised_by_member_id),
    raised_by_member_id = COALESCE(raised_by_member_id, raised_by);

UPDATE audit_logs
SET entity_type = COALESCE(entity_type, target_table, 'unknown'),
    entity_id = COALESCE(entity_id, target_id, 'unknown'),
    target_table = COALESCE(target_table, entity_type),
    target_id = COALESCE(target_id, entity_id);

-- Idempotent seed data for grp_01
INSERT INTO groups (id, name, location_label, currency_code, currency, monthly_contribution)
VALUES ('grp_01', 'Makueni Chama Ledger', 'Makueni', 'KES', 'KES', 2000.00)
ON CONFLICT (id) DO UPDATE
SET location_label = COALESCE(groups.location_label, EXCLUDED.location_label),
    currency_code = COALESCE(groups.currency_code, EXCLUDED.currency_code);

INSERT INTO members (id, group_id, name, full_name, role, phone)
VALUES
  ('mem_01', 'grp_01', 'Roy Mualuko', 'Roy Mualuko', 'chair', '0791666681'),
  ('mem_02', 'grp_01', 'Grace Mutua', 'Grace Mutua', 'treasurer', '0712000002'),
  ('mem_03', 'grp_01', 'Brian Kamau', 'Brian Kamau', 'member', '0712000003')
ON CONFLICT (id) DO UPDATE
SET full_name = COALESCE(members.full_name, EXCLUDED.full_name),
    name = COALESCE(members.name, EXCLUDED.name);

INSERT INTO ledger_entries (
  id, group_id, cycle_id, member_id, recorded_by_member_id, confirmed_by_member_id,
  entry_type, state, amount_minor, payment_method, external_ref, note, recorded_at
)
VALUES
  ('ent_01', 'grp_01', 'cyc_01', 'mem_01', 'mem_01', 'mem_02', 'CONTRIBUTION', 'CONFIRMED', 200000, 'MPESA', 'MPESA001', 'Monthly contribution', NOW()),
  ('ent_02', 'grp_01', 'cyc_01', 'mem_02', 'mem_02', 'mem_02', 'CONTRIBUTION', 'CONFIRMED', 200000, 'MPESA', 'MPESA002', 'Monthly contribution', NOW()),
  ('ent_03', 'grp_01', 'cyc_01', 'mem_03', 'mem_03', NULL, 'CONTRIBUTION', 'FLAGGED', 200000, 'MPESA', 'MPESA003', 'Disputed timing', NOW())
ON CONFLICT (id) DO NOTHING;

INSERT INTO disputes (
  id, group_id, ledger_entry_id, raised_by_member_id, reason, status
)
VALUES
  ('dsp_01', 'grp_01', 'ent_03', 'mem_03', 'Check M-Pesa reference timing', 'OPEN')
ON CONFLICT (id) DO NOTHING;

INSERT INTO audit_logs (
  id, group_id, actor_member_id, action, target_table, target_id, metadata
)
VALUES
  ('aud_seed_01', 'grp_01', 'mem_01', 'SEED_INIT', 'groups', 'grp_01', '{"seeded":true}'::jsonb)
ON CONFLICT (id) DO NOTHING;

COMMIT;


