import { pool } from "@workspace/db";
import { logger } from "../lib/logger";

let schemaPromise: Promise<void> | null = null;

/**
 * Ensures all Finance Hardening & MCP tables/columns exist idempotently.
 * Safe to invoke on startup alongside Drizzle push-force.
 */
export function ensureFinanceAndMcpSchema(): Promise<void> {
  if (schemaPromise) return schemaPromise;
  schemaPromise = pool
    .query(`
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS responsible_user_id UUID REFERENCES users(id) ON DELETE SET NULL;

      ALTER TABLE financial_accounts ADD COLUMN IF NOT EXISTS is_default BOOLEAN NOT NULL DEFAULT FALSE;
      UPDATE financial_accounts fa
      SET is_default = TRUE
      WHERE fa.id IN (
        SELECT DISTINCT ON (workspace_id) id
        FROM financial_accounts
        WHERE is_active = TRUE
          AND workspace_id NOT IN (
            SELECT workspace_id FROM financial_accounts WHERE is_default = TRUE AND is_active = TRUE
          )
        ORDER BY workspace_id, created_at ASC
      );

      ALTER TABLE financial_transactions ALTER COLUMN cost_type DROP NOT NULL;
      ALTER TABLE financial_transactions ALTER COLUMN cost_type DROP DEFAULT;
      UPDATE financial_transactions SET cost_type = NULL WHERE type = 'inflow' AND cost_type IS NOT NULL;

      ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS supplier_name TEXT;
      ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS payment_notes TEXT;
      ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS original_amount INTEGER;
      ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS parent_transaction_id UUID;
      ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP;
      ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS deleted_by UUID REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS deletion_reason TEXT;
      ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS external_id TEXT;

      CREATE INDEX IF NOT EXISTS idx_financial_transactions_deleted_at ON financial_transactions (workspace_id, deleted_at);
      CREATE INDEX IF NOT EXISTS idx_financial_transactions_parent ON financial_transactions (parent_transaction_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_financial_transactions_ws_external_id_uq
        ON financial_transactions (workspace_id, external_id)
        WHERE external_id IS NOT NULL AND deleted_at IS NULL;

      ALTER TABLE financial_audit_logs ADD COLUMN IF NOT EXISTS actor_type TEXT NOT NULL DEFAULT 'ui';
      ALTER TABLE financial_audit_logs ADD COLUMN IF NOT EXISTS actor_label TEXT;
      ALTER TABLE financial_audit_logs ADD COLUMN IF NOT EXISTS tool_name TEXT;
      ALTER TABLE financial_audit_logs ADD COLUMN IF NOT EXISTS entity_type TEXT NOT NULL DEFAULT 'transaction';
      ALTER TABLE financial_audit_logs ADD COLUMN IF NOT EXISTS entity_id UUID;
      ALTER TABLE financial_audit_logs ADD COLUMN IF NOT EXISTS params_json JSONB;
      ALTER TABLE financial_audit_logs ADD COLUMN IF NOT EXISTS before_json JSONB;
      ALTER TABLE financial_audit_logs ADD COLUMN IF NOT EXISTS after_json JSONB;
      ALTER TABLE financial_audit_logs ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

      CREATE INDEX IF NOT EXISTS idx_financial_audit_logs_ws_created ON financial_audit_logs (workspace_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_financial_audit_logs_entity ON financial_audit_logs (workspace_id, entity_type, entity_id);

      CREATE TABLE IF NOT EXISTS financial_strategic_plans (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id UUID NOT NULL UNIQUE REFERENCES workspaces(id) ON DELETE CASCADE,
        version INTEGER NOT NULL DEFAULT 2,
        pricing JSONB NOT NULL DEFAULT '{}'::jsonb,
        months JSONB NOT NULL DEFAULT '[]'::jsonb,
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS mcp_api_keys (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        actor_label TEXT NOT NULL DEFAULT 'muse',
        user_id UUID REFERENCES users(id) ON DELETE SET NULL,
        key_prefix TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        scopes JSONB NOT NULL DEFAULT '["financeiro:ler"]'::jsonb,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        last_used_at TIMESTAMP,
        expires_at TIMESTAMP,
        created_by UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        revoked_at TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_mcp_api_keys_ws ON mcp_api_keys (workspace_id, is_active);

      CREATE TABLE IF NOT EXISTS mcp_idempotency_keys (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        tool_name TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        response_json JSONB NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      CREATE UNIQUE INDEX IF NOT EXISTS mcp_idempotency_ws_tool_key_uq
        ON mcp_idempotency_keys (workspace_id, tool_name, idempotency_key);

      CREATE TABLE IF NOT EXISTS mcp_audit_logs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        key_id TEXT NOT NULL,
        actor_label TEXT NOT NULL DEFAULT 'muse',
        user_id UUID REFERENCES users(id) ON DELETE SET NULL,
        module TEXT NOT NULL DEFAULT 'sistema',
        tool_name TEXT NOT NULL,
        risk_tier TEXT NOT NULL DEFAULT 'read',
        confirmed BOOLEAN NOT NULL DEFAULT FALSE,
        dry_run BOOLEAN NOT NULL DEFAULT FALSE,
        status TEXT NOT NULL DEFAULT 'ok',
        error_code TEXT,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        idempotency_key TEXT,
        params_json JSONB,
        result_summary_json JSONB,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_mcp_audit_logs_ws_created
        ON mcp_audit_logs (workspace_id, created_at DESC);

      CREATE INDEX IF NOT EXISTS idx_mcp_audit_logs_ws_module_tool
        ON mcp_audit_logs (workspace_id, module, tool_name);
    `)
    .then(() => {
      logger.info("Finance hardening & MCP schema verified");
    })
    .catch((err) => {
      schemaPromise = null;
      logger.warn({ err: err?.message }, "Finance hardening & MCP schema check warning");
    });
  return schemaPromise;
}
