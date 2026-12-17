-- Migração: Monitoramento completo de mensagens de cobrança WhatsApp + Telemetria de Sessão WhatsApp
-- Data: 2026-12-17

-- 1. Novos campos de monitoramento, origem, deduplicação e ciclo de vida em whatsapp_messages
ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS billing_dedupe_key TEXT;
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

-- Backfill seguro de origem/modelo para registros legados de cobrança
UPDATE whatsapp_messages
SET origin = CASE
      WHEN kind IN ('billing_before', 'billing_due', 'billing_overdue') THEN 'regua_automatica'
      WHEN kind = 'manual_billing' THEN 'manual_ui'
      ELSE origin
    END,
    template_model = COALESCE(template_model, kind)
WHERE origin IS NULL
  AND direction = 'outbound'
  AND kind IN ('billing_before', 'billing_due', 'billing_overdue', 'manual_billing');

-- Índices para filtros e agregações de mensagens_listar
CREATE INDEX IF NOT EXISTS idx_whatsapp_messages_ws_created ON whatsapp_messages (workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_whatsapp_messages_ws_status ON whatsapp_messages (workspace_id, status);
CREATE INDEX IF NOT EXISTS idx_whatsapp_messages_ws_origin ON whatsapp_messages (workspace_id, origin);
CREATE INDEX IF NOT EXISTS idx_whatsapp_messages_ws_tx ON whatsapp_messages (workspace_id, transaction_id);
CREATE INDEX IF NOT EXISTS idx_whatsapp_messages_ws_model ON whatsapp_messages (workspace_id, template_model);
CREATE INDEX IF NOT EXISTS idx_whatsapp_messages_ws_wa_id ON whatsapp_messages (workspace_id, wa_message_id) WHERE wa_message_id IS NOT NULL;

-- Índice único parcial: garante que apenas UMA mensagem ativa/enviada exista por (workspace, cliente + lançamento + modelo + dia),
-- permitindo registrar novas tentativas duplicadas como status = 'not_sent' e block_reason = 'duplicada_barrada'.
CREATE UNIQUE INDEX IF NOT EXISTS idx_whatsapp_messages_active_billing_dedupe_uq
  ON whatsapp_messages (workspace_id, billing_dedupe_key)
  WHERE billing_dedupe_key IS NOT NULL
    AND status IN ('queued', 'retry', 'processing', 'sent', 'delivered', 'read');

-- 2. Telemetria persistente da conexão/sessão WhatsApp em whatsapp_connections
ALTER TABLE whatsapp_connections ADD COLUMN IF NOT EXISTS session_state TEXT NOT NULL DEFAULT 'desconectado';
ALTER TABLE whatsapp_connections ADD COLUMN IF NOT EXISTS connected_phone TEXT;
ALTER TABLE whatsapp_connections ADD COLUMN IF NOT EXISTS connected_at TIMESTAMP;
ALTER TABLE whatsapp_connections ADD COLUMN IF NOT EXISTS disconnected_at TIMESTAMP;
ALTER TABLE whatsapp_connections ADD COLUMN IF NOT EXISTS disconnect_reason TEXT;
ALTER TABLE whatsapp_connections ADD COLUMN IF NOT EXISTS disconnect_code TEXT;
ALTER TABLE whatsapp_connections ADD COLUMN IF NOT EXISTS last_activity_at TIMESTAMP;
