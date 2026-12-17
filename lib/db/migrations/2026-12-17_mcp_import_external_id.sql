-- Support external_id on financial_transactions for idempotent historical imports
ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS external_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_financial_transactions_ws_external_id_uq
  ON financial_transactions (workspace_id, external_id)
  WHERE external_id IS NOT NULL AND deleted_at IS NULL;
