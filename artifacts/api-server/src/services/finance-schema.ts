import { pool } from "@workspace/db";
import { logger } from "../lib/logger";

let schemaPromise: Promise<void> | null = null;

/**
 * Ensures all Finance Hardening & MCP tables/columns exist idempotently.
 * Safe to invoke on startup alongside Drizzle push-force.
 */
export function ensureFinanceAndMcpSchema(): Promise<void> {
  if (schemaPromise) return schemaPromise;
  schemaPromise = (async () => {
    // Must execute outside a multi-statement transaction block so PostgreSQL commits the new enum value safely
    try {
      await pool.query(`ALTER TYPE transaction_status ADD VALUE IF NOT EXISTS 'abonado';`);
    } catch (enumErr: any) {
      logger.warn({ err: enumErr?.message }, "Enum transaction_status check warning");
    }

    await pool.query(`
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS responsible_user_id UUID REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS indicado_por_cliente_id UUID REFERENCES clients(id) ON DELETE SET NULL;
      CREATE INDEX IF NOT EXISTS idx_clients_ws_indicado_por ON clients (workspace_id, indicado_por_cliente_id) WHERE indicado_por_cliente_id IS NOT NULL;

      ALTER TABLE financial_accounts ADD COLUMN IF NOT EXISTS is_default BOOLEAN NOT NULL DEFAULT FALSE;

      -- Deduplicate active bank accounts with identical case-insensitive trimmed name (e.g. duplicate Mercado Pago)
      WITH ranked_accounts AS (
        SELECT
          fa.id,
          fa.workspace_id,
          lower(trim(fa.name)) AS norm_name,
          ROW_NUMBER() OVER (
            PARTITION BY fa.workspace_id, lower(trim(fa.name))
            ORDER BY
              (SELECT COUNT(*) FROM financial_transactions ft WHERE ft.account_id = fa.id AND ft.deleted_at IS NULL) DESC,
              fa.is_default DESC,
              fa.created_at ASC
          ) AS rn,
          FIRST_VALUE(fa.id) OVER (
            PARTITION BY fa.workspace_id, lower(trim(fa.name))
            ORDER BY
              (SELECT COUNT(*) FROM financial_transactions ft WHERE ft.account_id = fa.id AND ft.deleted_at IS NULL) DESC,
              fa.is_default DESC,
              fa.created_at ASC
          ) AS keep_id
        FROM financial_accounts fa
        WHERE fa.is_active = TRUE
      )
      UPDATE financial_transactions ft
      SET account_id = ra.keep_id, updated_at = NOW()
      FROM ranked_accounts ra
      WHERE ra.rn > 1 AND ft.account_id = ra.id;

      WITH ranked_accounts AS (
        SELECT
          fa.id,
          ROW_NUMBER() OVER (
            PARTITION BY fa.workspace_id, lower(trim(fa.name))
            ORDER BY
              (SELECT COUNT(*) FROM financial_transactions ft WHERE ft.account_id = fa.id AND ft.deleted_at IS NULL) DESC,
              fa.is_default DESC,
              fa.created_at ASC
          ) AS rn
        FROM financial_accounts fa
        WHERE fa.is_active = TRUE
      )
      UPDATE financial_accounts fa
      SET is_active = FALSE, is_default = FALSE, updated_at = NOW()
      FROM ranked_accounts ra
      WHERE ra.rn > 1 AND fa.id = ra.id;

      -- Guarantee at most ONE primary (is_default = TRUE) active account per workspace
      WITH ranked_defaults AS (
        SELECT id, ROW_NUMBER() OVER (PARTITION BY workspace_id ORDER BY created_at ASC) AS rn
        FROM financial_accounts
        WHERE is_active = TRUE AND is_default = TRUE
      )
      UPDATE financial_accounts fa
      SET is_default = FALSE, updated_at = NOW()
      FROM ranked_defaults rd
      WHERE rd.rn > 1 AND fa.id = rd.id;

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

      CREATE UNIQUE INDEX IF NOT EXISTS idx_financial_accounts_ws_name_active_uq
        ON financial_accounts (workspace_id, lower(trim(name)))
        WHERE is_active = TRUE;

      CREATE UNIQUE INDEX IF NOT EXISTS idx_financial_accounts_ws_single_default_uq
        ON financial_accounts (workspace_id)
        WHERE is_default = TRUE AND is_active = TRUE;

      ALTER TABLE financial_settings ALTER COLUMN emergency_reserve_target SET DEFAULT 0;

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

      -- Backfill owner user name on existing MCP keys so audit always attributes to Tarcísio/Lucas
      UPDATE mcp_api_keys k
      SET actor_label = u.name
      FROM users u
      WHERE k.user_id = u.id
        AND (k.actor_label IS NULL OR lower(trim(k.actor_label)) = 'muse');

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

      CREATE TABLE IF NOT EXISTS indicacoes (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        cliente_indicador_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        cliente_indicado_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        venda_indicado_id UUID REFERENCES client_sales(id) ON DELETE SET NULL,
        status TEXT NOT NULL DEFAULT 'aguardando_primeiro_pagamento',
        valor_abono_centavos INTEGER,
        lancamento_primeiro_pagamento_id UUID REFERENCES financial_transactions(id) ON DELETE SET NULL,
        lancamento_abonado_id UUID REFERENCES financial_transactions(id) ON DELETE SET NULL,
        primeiro_pagamento_em TIMESTAMP,
        abono_aplicado_em TIMESTAMP,
        motivo_cancelamento TEXT,
        observacoes TEXT,
        created_by UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
        CONSTRAINT chk_indicacoes_nao_auto_indicacao CHECK (cliente_indicador_id <> cliente_indicado_id),
        CONSTRAINT chk_indicacoes_status CHECK (status IN ('aguardando_primeiro_pagamento', 'abono_gerado', 'abono_aplicado', 'cancelada'))
      );

      CREATE INDEX IF NOT EXISTS idx_indicacoes_ws_status ON indicacoes (workspace_id, status);
      CREATE INDEX IF NOT EXISTS idx_indicacoes_ws_indicador ON indicacoes (workspace_id, cliente_indicador_id);
      CREATE INDEX IF NOT EXISTS idx_indicacoes_ws_indicado ON indicacoes (workspace_id, cliente_indicado_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_indicacoes_ws_indicado_ativa_uq
        ON indicacoes (workspace_id, cliente_indicado_id)
        WHERE status <> 'cancelada';

      ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS abonado BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS indicacao_id UUID REFERENCES indicacoes(id) ON DELETE SET NULL;
      ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS motivo_abono TEXT;
      ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS abonado_em TIMESTAMP;

      CREATE INDEX IF NOT EXISTS idx_financial_transactions_ws_indicacao
        ON financial_transactions (workspace_id, indicacao_id)
        WHERE indicacao_id IS NOT NULL;

      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS billing_dedupe_key TEXT;
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS related_transaction_ids JSONB;
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS template_model TEXT;
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS channel TEXT NOT NULL DEFAULT 'whatsapp';
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS origin TEXT;
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS block_reason TEXT;
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS max_attempts INTEGER NOT NULL DEFAULT 5;
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMP;
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS read_at TIMESTAMP;
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS failed_at TIMESTAMP;
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMP;
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS provider_error_code TEXT;
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS provider_error_message TEXT;

      CREATE INDEX IF NOT EXISTS idx_whatsapp_messages_ws_created ON whatsapp_messages (workspace_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_messages_ws_status ON whatsapp_messages (workspace_id, status);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_messages_ws_origin ON whatsapp_messages (workspace_id, origin);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_messages_ws_tx ON whatsapp_messages (workspace_id, transaction_id);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_messages_ws_model ON whatsapp_messages (workspace_id, template_model);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_messages_ws_wa_id ON whatsapp_messages (workspace_id, wa_message_id) WHERE wa_message_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_whatsapp_messages_active_billing_dedupe_uq
        ON whatsapp_messages (workspace_id, billing_dedupe_key)
        WHERE billing_dedupe_key IS NOT NULL
          AND status IN ('queued', 'retry', 'processing', 'sent', 'delivered', 'read');

      ALTER TABLE whatsapp_connections ADD COLUMN IF NOT EXISTS session_state TEXT NOT NULL DEFAULT 'desconectado';
      ALTER TABLE whatsapp_connections ADD COLUMN IF NOT EXISTS connected_phone TEXT;
      ALTER TABLE whatsapp_connections ADD COLUMN IF NOT EXISTS connected_at TIMESTAMP;
      ALTER TABLE whatsapp_connections ADD COLUMN IF NOT EXISTS disconnected_at TIMESTAMP;
      ALTER TABLE whatsapp_connections ADD COLUMN IF NOT EXISTS disconnect_reason TEXT;
      ALTER TABLE whatsapp_connections ADD COLUMN IF NOT EXISTS disconnect_code TEXT;
      ALTER TABLE whatsapp_connections ADD COLUMN IF NOT EXISTS last_activity_at TIMESTAMP;

      -- Client classification (normal, beta_tester, cortesia, interno, teste) & non-billable reference contracts
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS client_type TEXT NOT NULL DEFAULT 'normal';
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS converted_to_normal_at TIMESTAMP;
      CREATE INDEX IF NOT EXISTS idx_clients_ws_client_type ON clients (workspace_id, client_type);

      ALTER TABLE client_sales ADD COLUMN IF NOT EXISTS is_billable BOOLEAN NOT NULL DEFAULT TRUE;
      ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS is_billable BOOLEAN NOT NULL DEFAULT TRUE;

      -- Emergency reserve tracking & non-DRE balance reconciliation adjustments
      ALTER TABLE financial_settings ADD COLUMN IF NOT EXISTS emergency_reserve_current INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE financial_settings ADD COLUMN IF NOT EXISTS emergency_reserve_account_id UUID REFERENCES financial_accounts(id) ON DELETE SET NULL;
      ALTER TABLE financial_settings ADD COLUMN IF NOT EXISTS emergency_reserve_configured BOOLEAN NOT NULL DEFAULT FALSE;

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

      ALTER TABLE whatsapp_settings ADD COLUMN IF NOT EXISTS send_on_weekends BOOLEAN NOT NULL DEFAULT TRUE;
      ALTER TABLE whatsapp_settings ADD COLUMN IF NOT EXISTS consolidate_same_day_billing BOOLEAN NOT NULL DEFAULT TRUE;

      ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS entry_kind TEXT NOT NULL DEFAULT 'operational';
      ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS exclude_from_dre BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS actor_label TEXT;
      CREATE INDEX IF NOT EXISTS idx_financial_transactions_ws_entry_kind
        ON financial_transactions (workspace_id, entry_kind);
    `);
    logger.info("Finance hardening, referrals & MCP schema verified");
  })().catch((err) => {
    schemaPromise = null;
    logger.warn({ err: err?.message }, "Finance hardening & MCP schema check warning");
  });
  return schemaPromise;
}
