-- Migration: Client Type (beta_tester / cortesia / interno / teste) & Non-Billable Reference Contracts
-- Additive and idempotent.

ALTER TABLE clients
  ADD COLUMN IF NOT EXISTS client_type TEXT NOT NULL DEFAULT 'normal',
  ADD COLUMN IF NOT EXISTS converted_to_normal_at TIMESTAMP;

CREATE INDEX IF NOT EXISTS idx_clients_ws_client_type
  ON clients (workspace_id, client_type);

ALTER TABLE client_sales
  ADD COLUMN IF NOT EXISTS is_billable BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE sale_items
  ADD COLUMN IF NOT EXISTS is_billable BOOLEAN NOT NULL DEFAULT TRUE;
