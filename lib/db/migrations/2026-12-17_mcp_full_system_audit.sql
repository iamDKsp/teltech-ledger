-- Teltech Ledger Full-System MCP Unified Audit Log
-- Idempotent migration safe for repeated runs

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
