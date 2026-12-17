import { db, mcpAuditLogsTable, usersTable } from "@workspace/db";
import { and, desc, eq, gte, lte } from "drizzle-orm";
import { formatTimestampSaoPaulo, paginateList } from "../services/finance-format";
import { logger } from "../lib/logger";
import { normalizeSlug } from "./helpers";
import type { McpAuditEntry, McpAuditStore } from "./types";

const SENSITIVE_KEY_RE =
  /password|senha|secret|token|authorization|apikey|api_key|keyhash|key_hash|privatekey|private_key|base64|data_url|dataurl|ciphertext|p256dh/i;

const MAX_STRING_LEN = 800;
const MAX_ARRAY_LEN = 40;
const MAX_DEPTH = 5;

export function sanitizeAuditValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") {
    if (value.startsWith("data:") && value.includes(";base64,")) {
      return `<redacted_data_url len=${value.length}>`;
    }
    if (value.length > MAX_STRING_LEN) {
      return `${value.slice(0, MAX_STRING_LEN)}...<truncated len=${value.length}>`;
    }
    return value;
  }
  if (depth >= MAX_DEPTH) return "<max_depth>";
  if (Array.isArray(value)) {
    const sliced = value.slice(0, MAX_ARRAY_LEN).map((item) => sanitizeAuditValue(item, depth + 1));
    if (value.length > MAX_ARRAY_LEN) {
      sliced.push(`<+${value.length - MAX_ARRAY_LEN} items>`);
    }
    return sliced;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        const len = typeof v === "string" ? v.length : 0;
        out[k] = `<redacted${len ? ` len=${len}` : ""}>`;
      } else {
        out[k] = sanitizeAuditValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export function summarizeAuditResult(payload: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!payload || typeof payload !== "object") return null;
  const summary: Record<string, unknown> = {};
  for (const key of [
    "ok",
    "dry_run",
    "confirmado",
    "idempotent_replay",
    "ferramenta",
    "resumo_humano",
    "acao",
    "total",
    "id",
    "erro",
  ]) {
    if (key in payload) {
      summary[key] = sanitizeAuditValue(payload[key], 1);
    }
  }
  if (Object.keys(summary).length === 0) {
    summary.keys = Object.keys(payload).slice(0, 15);
  }
  return summary;
}

export const dbMcpAuditStore: McpAuditStore = {
  async record(entry: McpAuditEntry): Promise<void> {
    try {
      await db.insert(mcpAuditLogsTable).values({
        workspaceId: entry.workspaceId,
        keyId: entry.keyId,
        actorLabel: entry.actorLabel,
        userId: entry.userId,
        module: entry.module,
        toolName: entry.toolName,
        riskTier: entry.riskTier,
        confirmed: entry.confirmed,
        dryRun: entry.dryRun,
        status: entry.status,
        errorCode: entry.errorCode,
        durationMs: Math.max(0, Math.round(entry.durationMs)),
        idempotencyKey: entry.idempotencyKey,
        paramsJson: entry.paramsJson ? (sanitizeAuditValue(entry.paramsJson) as Record<string, unknown>) : null,
        resultSummaryJson: entry.resultSummaryJson,
      });
    } catch (err: any) {
      logger.warn({ err: err?.message, tool: entry.toolName }, "Failed to persist mcp_audit_logs row");
    }
  },
};

export function createMemoryMcpAuditStore() {
  const entries: McpAuditEntry[] = [];
  const store: McpAuditStore = {
    async record(entry) {
      entries.push({
        ...entry,
        paramsJson: entry.paramsJson ? (sanitizeAuditValue(entry.paramsJson) as Record<string, unknown>) : null,
      });
    },
  };
  return { store, entries };
}

export async function listMcpAuditLogs(
  workspaceId: string,
  filters: {
    module?: string | null;
    toolName?: string | null;
    actorLabel?: string | null;
    status?: string | null;
    from?: Date | null;
    to?: Date | null;
    pagina?: unknown;
    por_pagina?: unknown;
  } = {},
) {
  const conds = [eq(mcpAuditLogsTable.workspaceId, workspaceId)];
  if (filters.module) conds.push(eq(mcpAuditLogsTable.module, filters.module));
  if (filters.toolName) conds.push(eq(mcpAuditLogsTable.toolName, filters.toolName));
  if (filters.status) conds.push(eq(mcpAuditLogsTable.status, filters.status));
  if (filters.from) conds.push(gte(mcpAuditLogsTable.createdAt, filters.from));
  if (filters.to) conds.push(lte(mcpAuditLogsTable.createdAt, filters.to));

  const rows = await db
    .select({
      log: mcpAuditLogsTable,
      userName: usersTable.name,
      userEmail: usersTable.email,
    })
    .from(mcpAuditLogsTable)
    .leftJoin(usersTable, eq(mcpAuditLogsTable.userId, usersTable.id))
    .where(and(...conds))
    .orderBy(desc(mcpAuditLogsTable.createdAt))
    .limit(500);

  let filtered = rows;
  if (filters.actorLabel && filters.actorLabel.trim()) {
    const targetSlug = normalizeSlug(filters.actorLabel.trim());
    const targetLower = filters.actorLabel.trim().toLowerCase();
    filtered = filtered.filter((r) => {
      const candidates = [r.userName ?? "", r.userEmail ?? "", r.log.actorLabel ?? ""];
      return candidates.some(
        (c) => c.toLowerCase().includes(targetLower) || (targetSlug && normalizeSlug(c).includes(targetSlug)),
      );
    });
  }

  const mapped = filtered.map(({ log: r, userName, userEmail }) => {
    const atorNome = userName ?? r.actorLabel ?? "muse";
    return {
      id: r.id,
      modulo: r.module,
      ferramenta: r.toolName,
      ator: atorNome,
      origem: "via Muse",
      ator_exibicao: `${atorNome} (via Muse)`,
      usuario_email: userEmail ?? null,
      chave_id: r.keyId,
      usuario_id: r.userId,
      nivel_risco: r.riskTier,
      confirmado: r.confirmed,
      dry_run: r.dryRun,
      status: r.status,
      codigo_erro: r.errorCode,
      duracao_ms: r.durationMs,
      idempotency_key: r.idempotencyKey,
      parametros: r.paramsJson,
      resumo_resultado: r.resultSummaryJson,
      criado_em: formatTimestampSaoPaulo(r.createdAt),
    };
  });

  const paged = paginateList(mapped, filters.pagina as number | undefined, filters.por_pagina as number | undefined);
  return {
    paginacao: paged.paginacao,
    registros: paged.itens,
  };
}
