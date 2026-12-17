import { randomUUID } from "node:crypto";
import {
  db,
  clientsTable,
  financialTransactionsTable,
  whatsappMessagesTable,
  whatsappSettingsTable,
  type Client,
  type FinancialTransaction,
  type WhatsappMessage,
  type WhatsappSettings,
} from "@workspace/db";
import { and, desc, eq, gte, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm";
import { logger } from "../lib/logger";
import {
  FinanceDomainError,
  formatTimestampSaoPaulo,
  isAbonadoTransaction,
  isNonBillableClientType,
  paginateList,
  todaySaoPauloISO,
} from "./finance-format";
import {
  composeBilling,
  dayDifference,
  dueDay,
  saoPauloNow,
  storedBody,
  type BillingKind,
} from "./whatsapp-compose";
import {
  canonicalBrazilianPhone,
  classifyWhatsAppProviderError,
  getWhatsAppSessionSnapshot,
  normalizeWhatsAppPhone,
  sendWhatsAppMessage,
  type OutboundMessage,
  type SendOutcome,
  type WhatsAppSessionSnapshot,
  type WhatsAppSessionState,
} from "./whatsapp-session";

// ─── Canonical Enums & Types ──────────────────────────────────────────────────

export const BILLING_ORIGINS = ["regua_automatica", "manual_ui", "mcp"] as const;
export type BillingOrigin = (typeof BILLING_ORIGINS)[number];

export const BILLING_STATUSES_MCP = [
  "na_fila",
  "enviando",
  "enviada",
  "entregue",
  "lida",
  "erro",
  "cancelada",
  "nao_enviada",
] as const;
export type BillingStatusMcp = (typeof BILLING_STATUSES_MCP)[number];

export const BILLING_BLOCK_REASONS = [
  "regua_pausada",
  "cliente_sem_autorizacao",
  "cliente_inativo",
  "cliente_beta_tester",
  "lancamento_liquidado",
  "lancamento_abonado",
  "duplicada_barrada",
  "whatsapp_desconectado",
] as const;
export type BillingBlockReason = (typeof BILLING_BLOCK_REASONS)[number];

export const BILLING_KINDS = [
  "billing_before",
  "billing_due",
  "billing_overdue",
  "manual_billing",
] as const;

export const ACTIVE_BILLING_DB_STATUSES = [
  "queued",
  "retry",
  "processing",
  "sent",
  "delivered",
  "read",
] as const;

export const SENT_DB_STATUSES = ["sent", "delivered", "read"] as const;
export const QUEUED_DB_STATUSES = ["queued", "retry", "processing"] as const;

export const DEFAULT_MAX_ATTEMPTS = 5;

// ─── Pure Mappers & Helpers ───────────────────────────────────────────────────

export function normalizeTemplateModelKey(raw: string | null | undefined, fallback = "manual_billing"): string {
  const cleaned = (raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_");
  return cleaned || fallback;
}

export function buildBillingDedupeKey(input: {
  clientId: string | null | undefined;
  transactionId: string | null | undefined;
  templateModel: string;
  dayISO: string;
}): string {
  const c = input.clientId || "sem_cliente";
  const t = input.transactionId || "sem_lancamento";
  const m = normalizeTemplateModelKey(input.templateModel);
  const d = input.dayISO.slice(0, 10);
  return `${c}:${t}:${m}:${d}`;
}

export function dbStatusToMcp(dbStatus: string | null | undefined): BillingStatusMcp {
  switch ((dbStatus ?? "").toLowerCase()) {
    case "queued":
    case "retry":
    case "na_fila":
      return "na_fila";
    case "processing":
    case "enviando":
      return "enviando";
    case "sent":
    case "enviada":
      return "enviada";
    case "delivered":
    case "entregue":
      return "entregue";
    case "read":
    case "lida":
      return "lida";
    case "failed":
    case "erro":
      return "erro";
    case "cancelled":
    case "cancelada":
      return "cancelada";
    case "not_sent":
    case "skipped":
    case "nao_enviada":
    default:
      return "nao_enviada";
  }
}

export function mcpStatusToDbValues(raw: string): string[] {
  const s = raw.trim().toLowerCase();
  switch (s) {
    case "na_fila":
    case "queued":
    case "retry":
      return ["queued", "retry"];
    case "enviando":
    case "processing":
      return ["processing"];
    case "enviada":
    case "sent":
      return ["sent"];
    case "entregue":
    case "delivered":
      return ["delivered"];
    case "lida":
    case "read":
      return ["read"];
    case "erro":
    case "failed":
      return ["failed"];
    case "cancelada":
    case "cancelled":
      return ["cancelled"];
    case "nao_enviada":
    case "not_sent":
    case "skipped":
      return ["not_sent", "skipped"];
    default:
      throw new FinanceDomainError("validacao", `Status de mensagem inválido: "${raw}".`, {
        permitidos: BILLING_STATUSES_MCP,
      });
  }
}

export function normalizeOriginFilter(raw: string): BillingOrigin {
  const s = raw.trim().toLowerCase();
  if ((BILLING_ORIGINS as readonly string[]).includes(s)) {
    return s as BillingOrigin;
  }
  throw new FinanceDomainError("validacao", `Origem inválida: "${raw}".`, {
    permitidos: BILLING_ORIGINS,
  });
}

export function normalizeBlockReasonFilter(raw: string): BillingBlockReason {
  const s = raw.trim().toLowerCase();
  if ((BILLING_BLOCK_REASONS as readonly string[]).includes(s)) {
    return s as BillingBlockReason;
  }
  throw new FinanceDomainError("validacao", `Motivo inválido: "${raw}".`, {
    permitidos: BILLING_BLOCK_REASONS,
  });
}

export function inferBillingOrigin(row: Pick<WhatsappMessage, "origin" | "kind">): BillingOrigin | null {
  if (row.origin && (BILLING_ORIGINS as readonly string[]).includes(row.origin)) {
    return row.origin as BillingOrigin;
  }
  if (row.kind === "billing_before" || row.kind === "billing_due" || row.kind === "billing_overdue") {
    return "regua_automatica";
  }
  if (row.kind === "manual_billing") {
    return "manual_ui";
  }
  return null;
}

export function inferTemplateModel(row: Pick<WhatsappMessage, "templateModel" | "kind">): string {
  return row.templateModel?.trim() || row.kind;
}

export function inferBlockReason(
  row: Pick<WhatsappMessage, "blockReason" | "status" | "lastError">,
): BillingBlockReason | null {
  if (row.blockReason && (BILLING_BLOCK_REASONS as readonly string[]).includes(row.blockReason)) {
    return row.blockReason as BillingBlockReason;
  }
  const st = dbStatusToMcp(row.status);
  if (st !== "nao_enviada" && st !== "cancelada" && st !== "na_fila") return null;
  const err = (row.lastError ?? "").toLowerCase();
  if (!err) return null;
  if (err.includes("duplicad")) return "duplicada_barrada";
  if (err.includes("pausad") || err.includes("automática desativada")) return "regua_pausada";
  if (err.includes("consentimento") || err.includes("autoriza") || err.includes("parar mensagens")) {
    return "cliente_sem_autorizacao";
  }
  if (err.includes("beta_tester") || err.includes("beta tester") || err.includes("não cobrável")) {
    return "cliente_beta_tester";
  }
  if (err.includes("inativ") || err.includes("contrato cancelado")) return "cliente_inativo";
  if (err.includes("abonad") || err.includes("cancelad")) return "lancamento_abonado";
  if (err.includes("paga") || err.includes("liquidad")) return "lancamento_liquidado";
  if (err.includes("desconectad") || err.includes("não conectado")) return "whatsapp_desconectado";
  return null;
}

export function isBillingMessageRow(row: Pick<WhatsappMessage, "direction" | "origin" | "kind">): boolean {
  if (row.direction !== "outbound") return false;
  if (row.origin && (BILLING_ORIGINS as readonly string[]).includes(row.origin)) return true;
  return (BILLING_KINDS as readonly string[]).includes(row.kind);
}

export function parseSaoPauloPeriodBound(raw: unknown, bound: "start" | "end", fieldName: string): Date {
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) return raw;
  if (typeof raw !== "string" || !raw.trim()) {
    throw new FinanceDomainError("validacao", `${fieldName} inválida. Use YYYY-MM-DD ou ISO-8601.`);
  }
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const suffix = bound === "start" ? "T00:00:00.000-03:00" : "T23:59:59.999-03:00";
    const parsed = new Date(`${trimmed}${suffix}`);
    if (Number.isNaN(parsed.getTime())) {
      throw new FinanceDomainError("validacao", `${fieldName} inexistente ("${raw}").`);
    }
    return parsed;
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    throw new FinanceDomainError("validacao", `${fieldName} inválida ("${raw}"). Use YYYY-MM-DD ou ISO-8601.`);
  }
  return parsed;
}

export function disconnectErrorCode(state: WhatsAppSessionState): string {
  switch (state) {
    case "sessao_expirada":
      return "WHATSAPP_SESSION_EXPIRED";
    case "aguardando_qr":
      return "WHATSAPP_AWAITING_QR";
    case "restrito":
      return "WHATSAPP_RESTRICTED";
    case "banido":
      return "WHATSAPP_BANNED";
    default:
      return "WHATSAPP_DISCONNECTED";
  }
}

export function canRetryOnDisconnect(session: Pick<WhatsAppSessionSnapshot, "paired" | "estadoSessao">): boolean {
  return session.paired && session.estadoSessao === "desconectado";
}

// ─── Eligibility Evaluation ───────────────────────────────────────────────────

export type BillingEligibilityResult =
  | { allowed: true }
  | { allowed: false; reason: BillingBlockReason; detail: string };

export function evaluateBillingEligibility(input: {
  transaction: Pick<
    FinancialTransaction,
    "type" | "status" | "abonado" | "amount" | "pauseBilling" | "deletedAt"
  >;
  client: (Pick<Client, "status" | "whatsappOptIn" | "workspaceId"> & { clientType?: string | null }) | null | undefined;
  workspaceId: string;
  settings?: Pick<WhatsappSettings, "autoBillingEnabled"> | null;
  origin: BillingOrigin;
  hasActiveDuplicate: boolean;
}): BillingEligibilityResult {
  const { transaction, client, workspaceId, settings, origin, hasActiveDuplicate } = input;

  if (
    isAbonadoTransaction(transaction) ||
    transaction.status === "cancelled" ||
    Boolean(transaction.deletedAt) ||
    transaction.amount <= 0
  ) {
    return {
      allowed: false,
      reason: "lancamento_abonado",
      detail: "Lançamento abonado ou cancelado não pode ser cobrado",
    };
  }

  if (transaction.status === "paid") {
    return {
      allowed: false,
      reason: "lancamento_liquidado",
      detail: "Lançamento já liquidado/pago não pode ser cobrado",
    };
  }

  if (!client || client.workspaceId !== workspaceId || client.status !== "active") {
    return {
      allowed: false,
      reason: "cliente_inativo",
      detail: "Cliente inativo ou não vinculado ao workspace",
    };
  }

  if (isNonBillableClientType(client.clientType)) {
    const typeLabel = client.clientType === "beta_tester" ? "beta_tester" : String(client.clientType);
    return {
      allowed: false,
      reason: "cliente_beta_tester",
      detail: `Cliente classificado como ${typeLabel} (não cobrável) — cobranças via WhatsApp bloqueadas`,
    };
  }

  if (!client.whatsappOptIn) {
    return {
      allowed: false,
      reason: "cliente_sem_autorizacao",
      detail: "Cliente sem autorização (opt-in) para cobranças via WhatsApp",
    };
  }

  if (transaction.pauseBilling || (origin === "regua_automatica" && settings && !settings.autoBillingEnabled)) {
    return {
      allowed: false,
      reason: "regua_pausada",
      detail: transaction.pauseBilling
        ? "Régua de cobrança pausada para este lançamento"
        : "Régua de cobrança automática desativada no workspace",
    };
  }

  if (hasActiveDuplicate) {
    return {
      allowed: false,
      reason: "duplicada_barrada",
      detail: "Mensagem duplicada barrada: já existe cobrança enviada ou na fila para o mesmo cliente, lançamento, modelo e dia",
    };
  }

  return { allowed: true };
}

// ─── Formatting & Aggregation (mensagens_listar) ──────────────────────────────

export interface BillingMessageWithMeta {
  message: WhatsappMessage;
  clientName?: string | null;
  transactionDescription?: string | null;
}

export interface FormattedBillingMessageMcp {
  id: string;
  cliente_id: string | null;
  cliente_nome: string | null;
  lancamento_id: string | null;
  lancamento_descricao: string | null;
  modelo: string;
  tipo: string;
  canal: string;
  numero_destino: string;
  origem: BillingOrigin | null;
  status: BillingStatusMcp;
  motivo: BillingBlockReason | null;
  chave_deduplicacao: string | null;
  provedor_mensagem_id: string | null;
  erro_codigo: string | null;
  erro_mensagem: string | null;
  tentativas: number;
  max_tentativas: number;
  criado_em: string | null;
  enviado_em: string | null;
  entregue_em: string | null;
  lido_em: string | null;
  erro_em: string | null;
  cancelado_em: string | null;
  proximo_envio_em: string | null;
  corpo: string;
}

export function formatBillingMessageMcp(row: BillingMessageWithMeta): FormattedBillingMessageMcp {
  const m = row.message;
  const statusMcp = dbStatusToMcp(m.status);
  const motivo = inferBlockReason(m);
  const erroMensagem = m.providerErrorMessage ?? (statusMcp === "erro" ? m.lastError : null) ?? null;

  return {
    id: m.id,
    cliente_id: m.clientId ?? null,
    cliente_nome: row.clientName ?? null,
    lancamento_id: m.transactionId ?? null,
    lancamento_descricao: row.transactionDescription ?? null,
    modelo: inferTemplateModel(m),
    tipo: m.kind,
    canal: m.channel || "whatsapp",
    numero_destino: m.recipient,
    origem: inferBillingOrigin(m),
    status: statusMcp,
    motivo,
    chave_deduplicacao: m.billingDedupeKey ?? null,
    provedor_mensagem_id: m.waMessageId ?? null,
    erro_codigo: m.providerErrorCode ?? null,
    erro_mensagem: erroMensagem,
    tentativas: m.attempts ?? 0,
    max_tentativas: m.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
    criado_em: formatTimestampSaoPaulo(m.createdAt),
    enviado_em: formatTimestampSaoPaulo(m.sentAt),
    entregue_em: formatTimestampSaoPaulo(m.deliveredAt),
    lido_em: formatTimestampSaoPaulo(m.readAt),
    erro_em: formatTimestampSaoPaulo(m.failedAt),
    cancelado_em: formatTimestampSaoPaulo(m.cancelledAt),
    proximo_envio_em: statusMcp === "na_fila" ? formatTimestampSaoPaulo(m.nextAttemptAt) : null,
    corpo: m.body,
  };
}

export interface BillingMessagesSummary {
  total: number;
  por_status: Record<BillingStatusMcp, number>;
  por_origem: Record<BillingOrigin, number>;
  total_erros: number;
  erros_por_motivo: Record<string, number>;
  duplicadas_barradas: number;
  nao_enviadas_por_motivo: Record<string, number>;
  canceladas_por_motivo: Record<string, number>;
}

export function summarizeBillingMessages(items: readonly FormattedBillingMessageMcp[]): BillingMessagesSummary {
  const porStatus: Record<BillingStatusMcp, number> = {
    na_fila: 0,
    enviando: 0,
    enviada: 0,
    entregue: 0,
    lida: 0,
    erro: 0,
    cancelada: 0,
    nao_enviada: 0,
  };
  const porOrigem: Record<BillingOrigin, number> = {
    regua_automatica: 0,
    manual_ui: 0,
    mcp: 0,
  };
  const errosPorMotivo: Record<string, number> = {};
  const naoEnviadasPorMotivo: Record<string, number> = {};
  const canceladasPorMotivo: Record<string, number> = {};
  let duplicadasBarradas = 0;

  for (const item of items) {
    porStatus[item.status] += 1;
    if (item.origem && item.origem in porOrigem) {
      porOrigem[item.origem] += 1;
    }
    if (item.motivo === "duplicada_barrada") {
      duplicadasBarradas += 1;
    }
    if (item.status === "erro") {
      const errKey = item.erro_codigo || item.erro_mensagem || "PROVIDER_ERROR";
      errosPorMotivo[errKey] = (errosPorMotivo[errKey] ?? 0) + 1;
    } else if (item.status === "nao_enviada") {
      const reasonKey = item.motivo || "outro";
      naoEnviadasPorMotivo[reasonKey] = (naoEnviadasPorMotivo[reasonKey] ?? 0) + 1;
    } else if (item.status === "cancelada") {
      const reasonKey = item.motivo || "outro";
      canceladasPorMotivo[reasonKey] = (canceladasPorMotivo[reasonKey] ?? 0) + 1;
    }
  }

  return {
    total: items.length,
    por_status: porStatus,
    por_origem: porOrigem,
    total_erros: porStatus.erro,
    erros_por_motivo: errosPorMotivo,
    duplicadas_barradas: duplicadasBarradas,
    nao_enviadas_por_motivo: naoEnviadasPorMotivo,
    canceladas_por_motivo: canceladasPorMotivo,
  };
}

export interface ListBillingMessagesFilters {
  de?: string;
  ate?: string;
  periodo_de?: string;
  periodo_ate?: string;
  status?: string;
  cliente_id?: string;
  lancamento_id?: string;
  origem?: string;
  modelo?: string;
  motivo?: string;
  incluir_nao_cobrancas?: boolean;
  pagina?: number | string;
  por_pagina?: number | string;
}

export function filterAndPaginateBillingMessages(
  rows: readonly BillingMessageWithMeta[],
  args: ListBillingMessagesFilters,
) {
  const rawFrom = args.periodo_de ?? args.de;
  const rawTo = args.periodo_ate ?? args.ate;
  const fromDate = rawFrom ? parseSaoPauloPeriodBound(rawFrom, "start", "periodo_de") : null;
  const toDate = rawTo ? parseSaoPauloPeriodBound(rawTo, "end", "periodo_ate") : null;
  if (fromDate && toDate && fromDate.getTime() > toDate.getTime()) {
    throw new FinanceDomainError("validacao", "periodo_de não pode ser maior que periodo_ate.");
  }

  const allowedDbStatuses = args.status ? new Set(mcpStatusToDbValues(String(args.status))) : null;
  const originFilter = args.origem ? normalizeOriginFilter(String(args.origem)) : null;
  const motivoFilter = args.motivo ? normalizeBlockReasonFilter(String(args.motivo)) : null;
  const modeloFilter = args.modelo ? normalizeTemplateModelKey(String(args.modelo), "") : null;
  const includeNonBilling = args.incluir_nao_cobrancas === true;

  const filteredRows = rows.filter((entry) => {
    const m = entry.message;
    if (!includeNonBilling && !isBillingMessageRow(m)) return false;
    if (includeNonBilling && m.direction !== "outbound") return false;

    const createdMs = new Date(m.createdAt).getTime();
    if (fromDate && createdMs < fromDate.getTime()) return false;
    if (toDate && createdMs > toDate.getTime()) return false;

    if (allowedDbStatuses && !allowedDbStatuses.has(m.status)) return false;
    if (args.cliente_id && m.clientId !== String(args.cliente_id)) return false;
    if (args.lancamento_id && m.transactionId !== String(args.lancamento_id)) return false;
    if (originFilter && inferBillingOrigin(m) !== originFilter) return false;
    if (modeloFilter) {
      const rowModel = normalizeTemplateModelKey(inferTemplateModel(m));
      if (rowModel !== modeloFilter) return false;
    }
    if (motivoFilter && inferBlockReason(m) !== motivoFilter) return false;
    return true;
  });

  const sorted = [...filteredRows].sort(
    (a, b) => new Date(b.message.createdAt).getTime() - new Date(a.message.createdAt).getTime(),
  );
  const formatted = sorted.map(formatBillingMessageMcp);
  const resumo = summarizeBillingMessages(formatted);
  const paginated = paginateList(formatted, args.pagina, args.por_pagina);

  return {
    itens: paginated.itens,
    paginacao: paginated.paginacao,
    resumo,
  };
}

// ─── Injectable Repository & Provider Dependencies ────────────────────────────

export type NewBillingMessageRecord = {
  id?: string;
  workspaceId: string;
  transactionId: string | null;
  clientId: string | null;
  dedupeKey: string;
  billingDedupeKey: string | null;
  kind: string;
  templateModel: string;
  channel: string;
  origin: BillingOrigin;
  recipient: string;
  senderName?: string | null;
  direction?: "outbound" | "inbound";
  body: string;
  status: string;
  blockReason?: BillingBlockReason | null;
  attempts?: number;
  maxAttempts?: number;
  nextAttemptAt?: Date;
  sentAt?: Date | null;
  deliveredAt?: Date | null;
  readAt?: Date | null;
  failedAt?: Date | null;
  cancelledAt?: Date | null;
  waMessageId?: string | null;
  providerErrorCode?: string | null;
  providerErrorMessage?: string | null;
  lastError?: string | null;
  createdAt?: Date;
  updatedAt?: Date;
};

export interface BillingMonitorDeps {
  now: () => Date;
  loadTransactionAndClient: (
    workspaceId: string,
    transactionId: string,
  ) => Promise<{ transaction: FinancialTransaction; client: Client | null } | null>;
  loadWorkspaceSettings: (workspaceId: string) => Promise<WhatsappSettings | null>;
  listAllAutoBillingSettings: () => Promise<WhatsappSettings[]>;
  listCandidateTransactionsForDailyRule: (
    workspaceId: string,
    earliestDue: Date,
    latestDue: Date,
  ) => Promise<Array<{ transaction: FinancialTransaction; client: Client }>>;
  hasActiveBillingDuplicate: (workspaceId: string, billingDedupeKey: string) => Promise<boolean>;
  hasAutomaticRuleHandledToday: (
    workspaceId: string,
    billingDedupeKey: string,
    expectedReason: BillingBlockReason | null,
  ) => Promise<boolean>;
  insertMessage: (record: NewBillingMessageRecord) => Promise<{ inserted: WhatsappMessage | null; conflict: boolean }>;
  updateMessage: (
    messageId: string,
    patch: Partial<WhatsappMessage>,
  ) => Promise<WhatsappMessage | null>;
  getMessageById: (workspaceId: string, messageId: string) => Promise<WhatsappMessage | null>;
  listMessagesWithMeta: (workspaceId: string) => Promise<BillingMessageWithMeta[]>;
  listAllWorkspaceMessages: (workspaceId: string) => Promise<WhatsappMessage[]>;
  countDailySentMessages: (workspaceId: string, since: Date) => Promise<number>;
  getSessionSnapshot: (workspaceId: string) => Promise<WhatsAppSessionSnapshot>;
  sendViaProvider: (
    workspaceId: string,
    recipient: string,
    message: OutboundMessage,
    messageId: string,
  ) => Promise<SendOutcome>;
}

function isPgUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; cause?: { code?: string } } | undefined;
  return e?.code === "23505" || e?.cause?.code === "23505";
}

export function createDbBillingMonitorDeps(): BillingMonitorDeps {
  return {
    now: () => new Date(),

    async loadTransactionAndClient(workspaceId, transactionId) {
      const [record] = await db
        .select({ transaction: financialTransactionsTable, client: clientsTable })
        .from(financialTransactionsTable)
        .leftJoin(clientsTable, eq(financialTransactionsTable.clientId, clientsTable.id))
        .where(
          and(
            eq(financialTransactionsTable.workspaceId, workspaceId),
            eq(financialTransactionsTable.id, transactionId),
          ),
        )
        .limit(1);
      return record ? { transaction: record.transaction, client: record.client ?? null } : null;
    },

    async loadWorkspaceSettings(workspaceId) {
      const [row] = await db
        .select()
        .from(whatsappSettingsTable)
        .where(eq(whatsappSettingsTable.workspaceId, workspaceId))
        .limit(1);
      return row ?? null;
    },

    async listAllAutoBillingSettings() {
      return db
        .select()
        .from(whatsappSettingsTable)
        .where(eq(whatsappSettingsTable.autoBillingEnabled, true));
    },

    async listCandidateTransactionsForDailyRule(workspaceId, earliestDue, latestDue) {
      return db
        .select({ transaction: financialTransactionsTable, client: clientsTable })
        .from(financialTransactionsTable)
        .innerJoin(clientsTable, eq(financialTransactionsTable.clientId, clientsTable.id))
        .where(
          and(
            eq(financialTransactionsTable.workspaceId, workspaceId),
            eq(financialTransactionsTable.type, "inflow"),
            isNull(financialTransactionsTable.deletedAt),
            gte(financialTransactionsTable.dueDate, earliestDue),
            lte(financialTransactionsTable.dueDate, latestDue),
            eq(clientsTable.workspaceId, workspaceId),
          ),
        );
    },

    async hasActiveBillingDuplicate(workspaceId, billingDedupeKey) {
      const [hit] = await db
        .select({ id: whatsappMessagesTable.id })
        .from(whatsappMessagesTable)
        .where(
          and(
            eq(whatsappMessagesTable.workspaceId, workspaceId),
            eq(whatsappMessagesTable.billingDedupeKey, billingDedupeKey),
            inArray(whatsappMessagesTable.status, [...ACTIVE_BILLING_DB_STATUSES]),
          ),
        )
        .limit(1);
      return Boolean(hit);
    },

    async hasAutomaticRuleHandledToday(workspaceId, billingDedupeKey, expectedReason) {
      const rows = await db
        .select({
          id: whatsappMessagesTable.id,
          origin: whatsappMessagesTable.origin,
          status: whatsappMessagesTable.status,
          blockReason: whatsappMessagesTable.blockReason,
        })
        .from(whatsappMessagesTable)
        .where(
          and(
            eq(whatsappMessagesTable.workspaceId, workspaceId),
            eq(whatsappMessagesTable.billingDedupeKey, billingDedupeKey),
          ),
        );

      for (const r of rows) {
        if (r.origin === "regua_automatica") {
          if (expectedReason === null) {
            // Already queued/sent/failed/handled by automatic rule today
            if (
              (ACTIVE_BILLING_DB_STATUSES as readonly string[]).includes(r.status) ||
              r.status === "failed"
            ) {
              return true;
            }
          } else if (r.blockReason === expectedReason) {
            // Already recorded this exact block reason today from automatic rule
            return true;
          }
        }
      }
      return false;
    },

    async insertMessage(record) {
      try {
        const now = record.createdAt ?? new Date();
        const [inserted] = await db
          .insert(whatsappMessagesTable)
          .values({
            id: record.id ?? randomUUID(),
            workspaceId: record.workspaceId,
            transactionId: record.transactionId,
            clientId: record.clientId,
            dedupeKey: record.dedupeKey,
            billingDedupeKey: record.billingDedupeKey,
            kind: record.kind,
            templateModel: record.templateModel,
            channel: record.channel,
            origin: record.origin,
            recipient: record.recipient,
            senderName: record.senderName ?? null,
            direction: record.direction ?? "outbound",
            body: record.body,
            status: record.status,
            blockReason: record.blockReason ?? null,
            attempts: record.attempts ?? 0,
            maxAttempts: record.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
            nextAttemptAt: record.nextAttemptAt ?? now,
            sentAt: record.sentAt ?? null,
            deliveredAt: record.deliveredAt ?? null,
            readAt: record.readAt ?? null,
            failedAt: record.failedAt ?? null,
            cancelledAt: record.cancelledAt ?? null,
            waMessageId: record.waMessageId ?? null,
            providerErrorCode: record.providerErrorCode ?? null,
            providerErrorMessage: record.providerErrorMessage ?? null,
            lastError: record.lastError ?? null,
            createdAt: now,
            updatedAt: record.updatedAt ?? now,
          })
          .returning();
        return { inserted: inserted ?? null, conflict: false };
      } catch (err) {
        if (isPgUniqueViolation(err)) {
          return { inserted: null, conflict: true };
        }
        throw err;
      }
    },

    async updateMessage(messageId, patch) {
      const [updated] = await db
        .update(whatsappMessagesTable)
        .set({ ...patch, updatedAt: patch.updatedAt ?? new Date() })
        .where(eq(whatsappMessagesTable.id, messageId))
        .returning();
      return updated ?? null;
    },

    async getMessageById(workspaceId, messageId) {
      const [row] = await db
        .select()
        .from(whatsappMessagesTable)
        .where(
          and(
            eq(whatsappMessagesTable.workspaceId, workspaceId),
            eq(whatsappMessagesTable.id, messageId),
          ),
        )
        .limit(1);
      return row ?? null;
    },

    async listMessagesWithMeta(workspaceId) {
      const rows = await db
        .select({
          message: whatsappMessagesTable,
          clientName: clientsTable.name,
          transactionDescription: financialTransactionsTable.description,
        })
        .from(whatsappMessagesTable)
        .leftJoin(clientsTable, eq(whatsappMessagesTable.clientId, clientsTable.id))
        .leftJoin(financialTransactionsTable, eq(whatsappMessagesTable.transactionId, financialTransactionsTable.id))
        .where(eq(whatsappMessagesTable.workspaceId, workspaceId))
        .orderBy(desc(whatsappMessagesTable.createdAt));
      return rows;
    },

    async listAllWorkspaceMessages(workspaceId) {
      return db
        .select()
        .from(whatsappMessagesTable)
        .where(eq(whatsappMessagesTable.workspaceId, workspaceId))
        .orderBy(desc(whatsappMessagesTable.createdAt));
    },

    async countDailySentMessages(workspaceId, since) {
      const [row] = await db
        .select({ total: sql<number>`count(*)::int` })
        .from(whatsappMessagesTable)
        .where(
          and(
            eq(whatsappMessagesTable.workspaceId, workspaceId),
            inArray(whatsappMessagesTable.status, [...SENT_DB_STATUSES]),
            isNotNull(whatsappMessagesTable.sentAt),
            gte(whatsappMessagesTable.sentAt, since),
          ),
        );
      return row?.total ?? 0;
    },

    async getSessionSnapshot(workspaceId) {
      return getWhatsAppSessionSnapshot(workspaceId, { autoConnect: false });
    },

    async sendViaProvider(workspaceId, recipient, message, messageId) {
      return sendWhatsAppMessage(workspaceId, recipient, message, messageId);
    },
  };
}

// ─── Core Unified Billing Dispatch & Delivery Engine ──────────────────────────

export interface DispatchBillingInput {
  workspaceId: string;
  transactionId: string;
  origin: BillingOrigin;
  kind?: BillingKind;
  templateModel?: string | null;
  customBody?: string | null;
  senderName?: string | null;
  maxAttempts?: number;
  processImmediately?: boolean;
  disconnectPolicy?: "auto" | "queue" | "not_sent";
}

export interface DispatchBillingResult {
  ok: boolean;
  notFound?: boolean;
  blocked?: boolean;
  conflict?: boolean;
  queued?: boolean;
  providerError?: boolean;
  reason?: string;
  reasonCode?: BillingBlockReason;
  errorCode?: string;
  message?: WhatsappMessage;
  created?: boolean;
}

export async function dispatchBillingMessage(
  input: DispatchBillingInput,
  deps: BillingMonitorDeps = createDbBillingMonitorDeps(),
): Promise<DispatchBillingResult> {
  const now = deps.now();
  const maxAttempts = Math.max(1, input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);

  const record = await deps.loadTransactionAndClient(input.workspaceId, input.transactionId);
  if (!record) {
    return { ok: false, notFound: true, reason: "Lançamento não encontrado" };
  }

  const { transaction, client } = record;
  if (transaction.type !== "inflow") {
    return { ok: false, reason: "Somente lançamentos de entrada (a receber) podem gerar cobrança" };
  }

  const settings = await deps.loadWorkspaceSettings(input.workspaceId);
  const kind: BillingKind = input.kind ?? "manual_billing";
  const composed = composeBilling(
    kind,
    transaction,
    client ?? { name: "Cliente" },
    settings ?? {},
    now,
  );

  const resolvedModel = normalizeTemplateModelKey(
    input.templateModel ?? composed.templateKind,
    composed.templateKind,
  );
  const dayISO = todaySaoPauloISO(now);
  const billingDedupeKey = buildBillingDedupeKey({
    clientId: client?.id ?? transaction.clientId,
    transactionId: transaction.id,
    templateModel: resolvedModel,
    dayISO,
  });

  const bodyText = input.customBody?.trim()
    ? input.customBody.trim()
    : storedBody(composed);

  const rawPhone = client?.phone?.trim() ?? "";
  const normalizedPhone = normalizeWhatsAppPhone(rawPhone);
  const canonicalPhone = normalizedPhone
    ? canonicalBrazilianPhone(normalizedPhone) || normalizedPhone
    : rawPhone;

  const hasActiveDuplicate = await deps.hasActiveBillingDuplicate(input.workspaceId, billingDedupeKey);
  const eligibility = evaluateBillingEligibility({
    transaction,
    client,
    workspaceId: input.workspaceId,
    settings,
    origin: input.origin,
    hasActiveDuplicate,
  });

  if (!eligibility.allowed) {
    const rowId = randomUUID();
    const { inserted } = await deps.insertMessage({
      id: rowId,
      workspaceId: input.workspaceId,
      transactionId: transaction.id,
      clientId: client?.id ?? transaction.clientId ?? null,
      dedupeKey: `${input.workspaceId}:billing_blocked:${billingDedupeKey}:${rowId}`,
      billingDedupeKey,
      kind,
      templateModel: resolvedModel,
      channel: "whatsapp",
      origin: input.origin,
      recipient: canonicalPhone || "(sem telefone)",
      senderName: input.senderName ?? settings?.assistantName ?? "Nexus",
      direction: "outbound",
      body: bodyText,
      status: "not_sent",
      blockReason: eligibility.reason,
      attempts: 0,
      maxAttempts,
      lastError: eligibility.detail,
      createdAt: now,
      updatedAt: now,
    });

    return {
      ok: false,
      blocked: true,
      conflict: eligibility.reason === "duplicada_barrada",
      reason: eligibility.detail,
      reasonCode: eligibility.reason,
      message: inserted ?? undefined,
      created: Boolean(inserted),
    };
  }

  // Invalid phone number -> NEVER silent: register as status 'erro' with provider error code & attempt recorded
  if (!normalizedPhone) {
    const rowId = randomUUID();
    const errMsg = "Telefone de destino inválido para WhatsApp";
    const { inserted } = await deps.insertMessage({
      id: rowId,
      workspaceId: input.workspaceId,
      transactionId: transaction.id,
      clientId: client!.id,
      dedupeKey: `${input.workspaceId}:billing_err:${billingDedupeKey}:${rowId}`,
      billingDedupeKey,
      kind,
      templateModel: resolvedModel,
      channel: "whatsapp",
      origin: input.origin,
      recipient: rawPhone || "(sem telefone)",
      senderName: input.senderName ?? settings?.assistantName ?? "Nexus",
      direction: "outbound",
      body: bodyText,
      status: "failed",
      blockReason: null,
      attempts: 1,
      maxAttempts,
      failedAt: now,
      providerErrorCode: "INVALID_PHONE_NUMBER",
      providerErrorMessage: errMsg,
      lastError: errMsg,
      createdAt: now,
      updatedAt: now,
    });

    return {
      ok: false,
      providerError: true,
      errorCode: "INVALID_PHONE_NUMBER",
      reason: errMsg,
      message: inserted ?? undefined,
      created: Boolean(inserted),
    };
  }

  // Check WhatsApp connection state before sending
  const sessionSnap = await deps.getSessionSnapshot(input.workspaceId);
  if (!sessionSnap.conectado) {
    const policy = input.disconnectPolicy ?? "auto";
    const shouldQueue =
      policy === "queue" ||
      (policy === "auto" && canRetryOnDisconnect(sessionSnap));
    const disconnectCode = disconnectErrorCode(sessionSnap.estadoSessao);
    const disconnectMsg = sessionSnap.motivoDesconexao || "WhatsApp desconectado";

    const rowId = randomUUID();
    const attemptStatus = shouldQueue ? "queued" : "not_sent";
    const insertRes = await deps.insertMessage({
      id: rowId,
      workspaceId: input.workspaceId,
      transactionId: transaction.id,
      clientId: client!.id,
      dedupeKey: `${input.workspaceId}:billing:${billingDedupeKey}:${rowId}`,
      billingDedupeKey,
      kind,
      templateModel: resolvedModel,
      channel: "whatsapp",
      origin: input.origin,
      recipient: canonicalPhone,
      senderName: input.senderName ?? settings?.assistantName ?? "Nexus",
      direction: "outbound",
      body: bodyText,
      status: attemptStatus,
      blockReason: "whatsapp_desconectado",
      attempts: 0,
      maxAttempts,
      nextAttemptAt: shouldQueue ? new Date(now.getTime() + 60_000) : now,
      failedAt: shouldQueue ? null : now,
      providerErrorCode: disconnectCode,
      providerErrorMessage: disconnectMsg,
      lastError: disconnectMsg,
      createdAt: now,
      updatedAt: now,
    });

    // Race condition against active partial unique index -> record as duplicada_barrada
    if (insertRes.conflict) {
      const dupId = randomUUID();
      const dupDetail =
        "Mensagem duplicada barrada: já existe cobrança enviada ou na fila para o mesmo cliente, lançamento, modelo e dia";
      const { inserted: dupRow } = await deps.insertMessage({
        id: dupId,
        workspaceId: input.workspaceId,
        transactionId: transaction.id,
        clientId: client!.id,
        dedupeKey: `${input.workspaceId}:billing_dup:${billingDedupeKey}:${dupId}`,
        billingDedupeKey,
        kind,
        templateModel: resolvedModel,
        channel: "whatsapp",
        origin: input.origin,
        recipient: canonicalPhone,
        senderName: input.senderName ?? settings?.assistantName ?? "Nexus",
        direction: "outbound",
        body: bodyText,
        status: "not_sent",
        blockReason: "duplicada_barrada",
        attempts: 0,
        maxAttempts,
        lastError: dupDetail,
        createdAt: now,
        updatedAt: now,
      });
      return {
        ok: false,
        blocked: true,
        conflict: true,
        reason: dupDetail,
        reasonCode: "duplicada_barrada",
        message: dupRow ?? undefined,
        created: Boolean(dupRow),
      };
    }

    return {
      ok: shouldQueue,
      blocked: !shouldQueue,
      queued: shouldQueue,
      reason: disconnectMsg,
      reasonCode: "whatsapp_desconectado",
      errorCode: disconnectCode,
      message: insertRes.inserted ?? undefined,
      created: Boolean(insertRes.inserted),
    };
  }

  // Connected -> insert queued message (protected atomically by partial unique index on billing_dedupe_key)
  const rowId = randomUUID();
  const insertRes = await deps.insertMessage({
    id: rowId,
    workspaceId: input.workspaceId,
    transactionId: transaction.id,
    clientId: client!.id,
    dedupeKey: `${input.workspaceId}:billing:${billingDedupeKey}:${rowId}`,
    billingDedupeKey,
    kind,
    templateModel: resolvedModel,
    channel: "whatsapp",
    origin: input.origin,
    recipient: canonicalPhone,
    senderName: input.senderName ?? settings?.assistantName ?? "Nexus",
    direction: "outbound",
    body: bodyText,
    status: "queued",
    blockReason: null,
    attempts: 0,
    maxAttempts,
    nextAttemptAt: now,
    createdAt: now,
    updatedAt: now,
  });

  if (insertRes.conflict || !insertRes.inserted) {
    const dupId = randomUUID();
    const dupDetail =
      "Mensagem duplicada barrada: já existe cobrança enviada ou na fila para o mesmo cliente, lançamento, modelo e dia";
    const { inserted: dupRow } = await deps.insertMessage({
      id: dupId,
      workspaceId: input.workspaceId,
      transactionId: transaction.id,
      clientId: client!.id,
      dedupeKey: `${input.workspaceId}:billing_dup:${billingDedupeKey}:${dupId}`,
      billingDedupeKey,
      kind,
      templateModel: resolvedModel,
      channel: "whatsapp",
      origin: input.origin,
      recipient: canonicalPhone,
      senderName: input.senderName ?? settings?.assistantName ?? "Nexus",
      direction: "outbound",
      body: bodyText,
      status: "not_sent",
      blockReason: "duplicada_barrada",
      attempts: 0,
      maxAttempts,
      lastError: dupDetail,
      createdAt: now,
      updatedAt: now,
    });
    return {
      ok: false,
      blocked: true,
      conflict: true,
      reason: dupDetail,
      reasonCode: "duplicada_barrada",
      message: dupRow ?? undefined,
      created: Boolean(dupRow),
    };
  }

  if (input.processImmediately !== false) {
    const delivered = await deliverBillingMessage(
      insertRes.inserted,
      {
        customBody: input.customBody?.trim() || null,
        skipClaimUpdate: false,
      },
      deps,
    );
    const finalStatus = delivered?.status ?? insertRes.inserted.status;
    return {
      ok: finalStatus === "sent" || finalStatus === "delivered" || finalStatus === "read" || finalStatus === "queued" || finalStatus === "retry",
      blocked: finalStatus === "not_sent" || finalStatus === "cancelled",
      queued: finalStatus === "queued" || finalStatus === "retry",
      providerError: finalStatus === "failed",
      reason: delivered?.providerErrorMessage ?? delivered?.lastError ?? undefined,
      reasonCode: (delivered?.blockReason as BillingBlockReason | null) ?? undefined,
      errorCode: delivered?.providerErrorCode ?? undefined,
      message: delivered ?? insertRes.inserted,
      created: true,
    };
  }

  return {
    ok: true,
    queued: true,
    message: insertRes.inserted,
    created: true,
  };
}

/**
 * Revalidates and delivers a single queued/retry billing message row, updating status,
 * provider message ID, provider error codes, retry attempts, and timestamps atomically.
 */
export async function deliverBillingMessage(
  message: WhatsappMessage,
  options: { customBody?: string | null; skipClaimUpdate?: boolean } = {},
  deps: BillingMonitorDeps = createDbBillingMonitorDeps(),
): Promise<WhatsappMessage | null> {
  const now = deps.now();
  const maxAttempts = Math.max(1, message.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);

  if (!options.skipClaimUpdate && message.status !== "processing") {
    await deps.updateMessage(message.id, { status: "processing", updatedAt: now });
  }

  // Revalidate business rules at delivery time
  if (!message.transactionId) {
    return deps.updateMessage(message.id, {
      status: "cancelled",
      blockReason: "lancamento_abonado",
      cancelledAt: now,
      lastError: "Lançamento removido antes do envio",
      updatedAt: now,
    });
  }

  const record = await deps.loadTransactionAndClient(message.workspaceId, message.transactionId);
  if (!record) {
    return deps.updateMessage(message.id, {
      status: "cancelled",
      blockReason: "lancamento_abonado",
      cancelledAt: now,
      lastError: "Lançamento removido antes do envio",
      updatedAt: now,
    });
  }

  const settings = await deps.loadWorkspaceSettings(message.workspaceId);
  const origin = inferBillingOrigin(message) ?? "manual_ui";
  const eligibility = evaluateBillingEligibility({
    transaction: record.transaction,
    client: record.client,
    workspaceId: message.workspaceId,
    settings,
    origin,
    hasActiveDuplicate: false,
  });

  if (!eligibility.allowed) {
    return deps.updateMessage(message.id, {
      status: "cancelled",
      blockReason: eligibility.reason,
      cancelledAt: now,
      lastError: eligibility.detail,
      updatedAt: now,
    });
  }

  const client = record.client!;
  const normalizedPhone = normalizeWhatsAppPhone(client.phone ?? message.recipient);
  if (!normalizedPhone) {
    const errMsg = "Telefone de destino inválido para WhatsApp";
    return deps.updateMessage(message.id, {
      status: "failed",
      attempts: (message.attempts ?? 0) + 1,
      failedAt: now,
      providerErrorCode: "INVALID_PHONE_NUMBER",
      providerErrorMessage: errMsg,
      lastError: errMsg,
      updatedAt: now,
    });
  }
  const canonicalPhone = canonicalBrazilianPhone(normalizedPhone) || normalizedPhone;

  // Enforce daily workspace message limit
  const dailyLimit = settings?.dailyMessageLimit ?? 100;
  const dailySent = await deps.countDailySentMessages(
    message.workspaceId,
    new Date(now.getTime() - 24 * 60 * 60_000),
  );
  if (dailySent >= dailyLimit) {
    return deps.updateMessage(message.id, {
      status: "retry",
      nextAttemptAt: new Date(now.getTime() + 60 * 60_000),
      lastError: "Limite diário de mensagens atingido",
      updatedAt: now,
    });
  }

  // Check WhatsApp session state before calling provider
  const sessionSnap = await deps.getSessionSnapshot(message.workspaceId);
  if (!sessionSnap.conectado) {
    const nextAttempts = (message.attempts ?? 0) + 1;
    const code = disconnectErrorCode(sessionSnap.estadoSessao);
    const reasonText = sessionSnap.motivoDesconexao || "WhatsApp desconectado";
    const retryable = canRetryOnDisconnect(sessionSnap) && nextAttempts < maxAttempts;
    const backoffMs = Math.min(60 * 60_000, 60_000 * 2 ** Math.min(message.attempts ?? 0, 5));

    return deps.updateMessage(message.id, {
      status: retryable ? "retry" : "not_sent",
      blockReason: "whatsapp_desconectado",
      attempts: nextAttempts,
      nextAttemptAt: retryable ? new Date(now.getTime() + backoffMs) : now,
      failedAt: now,
      providerErrorCode: code,
      providerErrorMessage: reasonText,
      lastError: reasonText,
      updatedAt: now,
    });
  }

  // Compose outbound payload (respecting customBody if message was customized)
  const isCustomBody = Boolean(options.customBody) || message.templateModel === "custom";
  let outbound: OutboundMessage;
  let storedText: string;

  if (isCustomBody) {
    storedText = options.customBody ?? message.body;
    outbound = { text: storedText };
  } else {
    const billingKind: BillingKind = (BILLING_KINDS as readonly string[]).includes(message.kind)
      ? (message.kind as BillingKind)
      : "manual_billing";
    const composed = composeBilling(billingKind, record.transaction, client, settings ?? {}, now);
    outbound = composed;
    storedText = storedBody(composed);
  }

  try {
    const outcome = await deps.sendViaProvider(message.workspaceId, canonicalPhone, outbound, message.id);
    const sentAt = deps.now();
    return deps.updateMessage(message.id, {
      recipient: canonicalPhone,
      body: storedText,
      status: "sent",
      blockReason: null,
      attempts: (message.attempts ?? 0) + 1,
      sentAt,
      waMessageId: outcome.waMessageId,
      providerErrorCode: null,
      providerErrorMessage: null,
      lastError: outcome.fallbackReason
        ? `Botão de Pix indisponível; enviado como texto (${outcome.fallbackReason})`.slice(0, 500)
        : null,
      failedAt: null,
      updatedAt: sentAt,
    });
  } catch (error) {
    const classified = classifyWhatsAppProviderError(error);
    const nextAttempts = (message.attempts ?? 0) + 1;
    const errNow = deps.now();
    const backoffMs = Math.min(60 * 60_000, 60_000 * 2 ** Math.min(message.attempts ?? 0, 5));

    if (classified.isDisconnected) {
      const retryable = classified.retryable && nextAttempts < maxAttempts;
      return deps.updateMessage(message.id, {
        status: retryable ? "retry" : "not_sent",
        blockReason: "whatsapp_desconectado",
        attempts: nextAttempts,
        nextAttemptAt: retryable ? new Date(errNow.getTime() + backoffMs) : errNow,
        failedAt: errNow,
        providerErrorCode: classified.code,
        providerErrorMessage: classified.message.slice(0, 500),
        lastError: classified.message.slice(0, 500),
        updatedAt: errNow,
      });
    }

    const willRetry = classified.retryable && nextAttempts < maxAttempts;
    logger.warn(
      {
        workspaceId: message.workspaceId,
        messageId: message.id,
        code: classified.code,
        attempts: nextAttempts,
        maxAttempts,
        willRetry,
      },
      "WhatsApp billing delivery error recorded",
    );

    return deps.updateMessage(message.id, {
      status: willRetry ? "retry" : "failed",
      attempts: nextAttempts,
      nextAttemptAt: willRetry ? new Date(errNow.getTime() + backoffMs) : errNow,
      failedAt: errNow,
      providerErrorCode: classified.code,
      providerErrorMessage: classified.message.slice(0, 500),
      lastError: classified.message.slice(0, 500),
      updatedAt: errNow,
    });
  }
}

// ─── Automatic Daily Billing Rule (regua_automatica) ──────────────────────────

export interface RunDailyBillingRuleOptions {
  workspaceId?: string;
  ignoreSendHour?: boolean;
  /**
   * When true (60-second background cron tick), avoids spamming identical rows every minute
   * for invoices already handled by `regua_automatica` today with the same outcome.
   * When false (explicit trigger / tests), processes every matching invoice and records duplicates too.
   */
  schedulerMode?: boolean;
  processImmediately?: boolean;
  disconnectPolicy?: "auto" | "queue" | "not_sent";
  maxAttempts?: number;
}

export async function runDailyBillingRule(
  options: RunDailyBillingRuleOptions = {},
  deps: BillingMonitorDeps = createDbBillingMonitorDeps(),
): Promise<DispatchBillingResult[]> {
  const now = deps.now();
  const { date: today, hour } = saoPauloNow(now);

  const settingsRows = options.workspaceId
    ? ((await deps.loadWorkspaceSettings(options.workspaceId))
        ? [(await deps.loadWorkspaceSettings(options.workspaceId))!]
        : [])
    : await deps.listAllAutoBillingSettings();

  const results: DispatchBillingResult[] = [];

  for (const settings of settingsRows) {
    if (!settings.autoBillingEnabled && !options.workspaceId) continue;
    if (!options.ignoreSendHour && hour < settings.dailySendHour) continue;

    const earliestDue = new Date(`${today}T00:00:00Z`);
    earliestDue.setUTCDate(earliestDue.getUTCDate() - settings.daysAfterDue);
    const latestDue = new Date(`${today}T00:00:00Z`);
    latestDue.setUTCDate(latestDue.getUTCDate() + settings.daysBeforeDue + 1);

    const candidates = await deps.listCandidateTransactionsForDailyRule(
      settings.workspaceId,
      earliestDue,
      latestDue,
    );

    for (const { transaction, client } of candidates) {
      const due = dueDay(transaction.dueDate);
      const daysUntilDue = dayDifference(due, today);
      let kind: Extract<BillingKind, "billing_before" | "billing_due" | "billing_overdue"> | null = null;
      if (settings.daysBeforeDue > 0 && daysUntilDue === settings.daysBeforeDue) kind = "billing_before";
      else if (settings.sendOnDueDate && daysUntilDue === 0) kind = "billing_due";
      else if (settings.daysAfterDue > 0 && daysUntilDue === -settings.daysAfterDue) kind = "billing_overdue";
      if (!kind) continue;

      const billingDedupeKey = buildBillingDedupeKey({
        clientId: client.id,
        transactionId: transaction.id,
        templateModel: kind,
        dayISO: today,
      });

      if (options.schedulerMode) {
        const hasDup = await deps.hasActiveBillingDuplicate(settings.workspaceId, billingDedupeKey);
        const preCheck = evaluateBillingEligibility({
          transaction,
          client,
          workspaceId: settings.workspaceId,
          settings,
          origin: "regua_automatica",
          hasActiveDuplicate: hasDup,
        });
        let expectedReason: BillingBlockReason | null = preCheck.allowed ? null : preCheck.reason;
        if (expectedReason === null) {
          const snap = await deps.getSessionSnapshot(settings.workspaceId);
          if (!snap.conectado) expectedReason = "whatsapp_desconectado";
        }
        const alreadyHandled = await deps.hasAutomaticRuleHandledToday(
          settings.workspaceId,
          billingDedupeKey,
          expectedReason,
        );
        if (alreadyHandled) continue;
      }

      const res = await dispatchBillingMessage(
        {
          workspaceId: settings.workspaceId,
          transactionId: transaction.id,
          origin: "regua_automatica",
          kind,
          templateModel: kind,
          senderName: settings.assistantName || "Nexus",
          maxAttempts: options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
          processImmediately: options.processImmediately ?? false,
          disconnectPolicy: options.disconnectPolicy ?? "auto",
        },
        deps,
      );
      results.push(res);
    }
  }

  return results;
}

// ─── Query Service (mensagens_listar) ─────────────────────────────────────────

export async function listBillingMessages(
  workspaceId: string,
  args: ListBillingMessagesFilters,
  deps: BillingMonitorDeps = createDbBillingMonitorDeps(),
) {
  const rows = await deps.listMessagesWithMeta(workspaceId);
  return filterAndPaginateBillingMessages(rows, args);
}

// ─── Detailed WhatsApp Status Service (whatsapp_status) ───────────────────────

export interface DetailedWhatsAppStatusMcp {
  conectado: boolean;
  numero_conectado: string | null;
  estado_sessao: WhatsAppSessionState;
  conectado_desde: string | null;
  ultima_atividade: string | null;
  ultima_mensagem_enviada: {
    id: string;
    destino: string;
    status: BillingStatusMcp;
    tipo: string;
    origem: BillingOrigin | null;
    em: string | null;
  } | null;
  ultima_mensagem_recebida: {
    id: string;
    remetente: string | null;
    nome: string | null;
    em: string | null;
  } | null;
  desconectado_desde: string | null;
  motivo_desconexao: string | null;
  fila_atual: number;
  fila_detalhe: {
    na_fila: number;
    aguardando_retry: number;
    enviando: number;
  };
}

export async function getDetailedWhatsAppStatus(
  workspaceId: string,
  deps: BillingMonitorDeps = createDbBillingMonitorDeps(),
): Promise<DetailedWhatsAppStatusMcp> {
  const [snap, messages] = await Promise.all([
    deps.getSessionSnapshot(workspaceId),
    deps.listAllWorkspaceMessages(workspaceId),
  ]);

  let lastSent: WhatsappMessage | null = null;
  let lastReceived: WhatsappMessage | null = null;
  let queuedCount = 0;
  let retryCount = 0;
  let processingCount = 0;

  for (const m of messages) {
    if (m.direction === "outbound") {
      if (m.status === "queued") queuedCount += 1;
      else if (m.status === "retry") retryCount += 1;
      else if (m.status === "processing") processingCount += 1;

      if ((SENT_DB_STATUSES as readonly string[]).includes(m.status)) {
        const ts = (m.sentAt ?? m.createdAt).getTime();
        const prevTs = lastSent ? (lastSent.sentAt ?? lastSent.createdAt).getTime() : -1;
        if (ts > prevTs) lastSent = m;
      }
    } else if (m.direction === "inbound") {
      const ts = (m.sentAt ?? m.createdAt).getTime();
      const prevTs = lastReceived ? (lastReceived.sentAt ?? lastReceived.createdAt).getTime() : -1;
      if (ts > prevTs) lastReceived = m;
    }
  }

  const activityDates = [
    snap.ultimaAtividade,
    snap.conectadoDesde,
    lastSent ? (lastSent.sentAt ?? lastSent.createdAt) : null,
    lastReceived ? (lastReceived.sentAt ?? lastReceived.createdAt) : null,
  ].filter((d): d is Date => Boolean(d));

  const ultimaAtividadeDate =
    activityDates.length > 0
      ? new Date(Math.max(...activityDates.map((d) => d.getTime())))
      : null;

  return {
    conectado: snap.conectado,
    numero_conectado: snap.numeroConectado,
    estado_sessao: snap.estadoSessao,
    conectado_desde: formatTimestampSaoPaulo(snap.conectadoDesde),
    ultima_atividade: formatTimestampSaoPaulo(ultimaAtividadeDate),
    ultima_mensagem_enviada: lastSent
      ? {
          id: lastSent.id,
          destino: lastSent.recipient,
          status: dbStatusToMcp(lastSent.status),
          tipo: lastSent.kind,
          origem: inferBillingOrigin(lastSent),
          em: formatTimestampSaoPaulo(lastSent.sentAt ?? lastSent.createdAt),
        }
      : null,
    ultima_mensagem_recebida: lastReceived
      ? {
          id: lastReceived.id,
          remetente: lastReceived.senderPhone ?? null,
          nome: lastReceived.senderName ?? null,
          em: formatTimestampSaoPaulo(lastReceived.sentAt ?? lastReceived.createdAt),
        }
      : null,
    desconectado_desde: snap.conectado ? null : formatTimestampSaoPaulo(snap.desconectadoDesde),
    motivo_desconexao: snap.conectado ? null : snap.motivoDesconexao,
    fila_atual: queuedCount + retryCount + processingCount,
    fila_detalhe: {
      na_fila: queuedCount,
      aguardando_retry: retryCount,
      enviando: processingCount,
    },
  };
}
