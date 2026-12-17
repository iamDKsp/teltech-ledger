-- Migration: Emergency Reserve Configuration, Reserve Movements & Account Balance Reconciliation Adjustments
-- Additive and idempotent.

ALTER TABLE financial_settings
  ADD COLUMN IF NOT EXISTS emergency_reserve_current INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS emergency_reserve_account_id UUID REFERENCES financial_accounts(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS emergency_reserve_configured BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS emergency_reserve_movements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id UUID REFERENCES financial_accounts(id) ON DELETE SET NULL,
  source_account_id UUID REFERENCES financial_accounts(id) ON DELETE SET NULL,
  direction TEXT NOT NULL,
  amount INTEGER NOT NULL,
  balance_before INTEGER NOT NULL,
  balance_after INTEGER NOT NULL,
  movement_date TIMESTAMP NOT NULL DEFAULT NOW(),
  notes TEXT,
  actor_label TEXT,
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  transaction_id UUID,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_emergency_reserve_movements_ws_date
  ON emergency_reserve_movements (workspace_id, movement_date DESC, created_at DESC);

ALTER TABLE financial_transactions
  ADD COLUMN IF NOT EXISTS entry_kind TEXT NOT NULL DEFAULT 'operational',
  ADD COLUMN IF NOT EXISTS exclude_from_dre BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS actor_label TEXT;

CREATE INDEX IF NOT EXISTS idx_financial_transactions_ws_entry_kind
  ON financial_transactions (workspace_id, entry_kind);
