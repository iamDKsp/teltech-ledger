-- Migration: Client Referrals & Monthly Fee Abono (Indicações de Clientes)
-- Date: 2026-12-17
-- Safe & Idempotent for production PostgreSQL 16

-- 1. Add 'abonado' status to transaction_status enum
ALTER TYPE transaction_status ADD VALUE IF NOT EXISTS 'abonado';

-- 2. clients.indicado_por_cliente_id (nullable FK to clients)
ALTER TABLE clients
  ADD COLUMN IF NOT EXISTS indicado_por_cliente_id UUID REFERENCES clients(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_clients_ws_indicado_por
  ON clients (workspace_id, indicado_por_cliente_id)
  WHERE indicado_por_cliente_id IS NOT NULL;

-- 3. indicacoes table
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

-- 4. financial_transactions: explicit abono marking + link to indicacoes
ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS abonado BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS indicacao_id UUID REFERENCES indicacoes(id) ON DELETE SET NULL;
ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS motivo_abono TEXT;
ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS abonado_em TIMESTAMP;

CREATE INDEX IF NOT EXISTS idx_financial_transactions_ws_indicacao
  ON financial_transactions (workspace_id, indicacao_id)
  WHERE indicacao_id IS NOT NULL;
