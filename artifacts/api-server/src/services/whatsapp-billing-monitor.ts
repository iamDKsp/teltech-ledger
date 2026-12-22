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
  formatBRL,
  formatDateISO,
  formatTimestampSaoPaulo,
  isAbonadoTransaction,
  isNonBillableClientType,
  isNonOperationalTransaction,
  moneyFields,
  paginateList,
  todaySaoPauloISO,
} from "./finance-format";
import {
  buildPixAttachmentFromSettings,
  composeBilling,
  composeConsolidatedBilling,
  dayDifference,
  describeInstallment,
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

export function buildConsolidatedBillingDedupeKey(input: {
  clientId: string | null | undefined;
  transactionIds: readonly string[];
  templateModel: string;
  dayISO: string;
}): string {
  const c = input.clientId || "sem_cliente";
  const sorted = [...new Set(input.transactionIds)].sort();
  if (sorted.length === 1) {
    return buildBillingDedupeKey({
      clientId: input.clientId,
      transactionId: sorted[0],
      templateModel: input.templateModel,
      dayISO: input.dayISO,
    });
  }
  const m = normalizeTemplateModelKey(input.templateModel);
  const d = input.dayISO.slice(0, 10);
  return `${c}:consolidado:${sorted.join("+")}:${m}:${d}`;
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
  > & { entryKind?: string | null; excludeFromDre?: boolean | null };
  client: (Pick<Client, "status" | "whatsappOptIn" | "workspaceId"> & { clientType?: string | null }) | null | undefined;
  workspaceId: string;
  settings?: Pick<WhatsappSettings, "autoBillingEnabled"> | null;
  origin: BillingOrigin;
  hasActiveDuplicate: boolean;
}): BillingEligibilityResult {
  const { transaction, client, workspaceId, settings, origin, hasActiveDuplicate } = input;

  if (
    isAbonadoTransaction(transaction) ||
    isNonOperationalTransaction(transaction) ||
    transaction.status === "cancelled" ||
    Boolean(transaction.deletedAt) ||
    transaction.amount <= 0
  ) {
    return {
      allowed: false,
      reason: "lancamento_abonado",
      detail: isNonOperationalTransaction(transaction)
        ? "Lançamento interno não operacional (conciliação/reserva) não gera cobrança"
        : "Lançamento abonado ou cancelado não pode ser cobrado",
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
  lancamentos_consolidados_ids: string[] | null;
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
    lancamentos_consolidados_ids:
      Array.isArray(m.relatedTransactionIds) && m.relatedTransactionIds.length > 1
        ? m.relatedTransactionIds
        : null,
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
    if (args.lancamento_id) {
      const targetTxId = String(args.lancamento_id);
      const matchesPrimary = m.transactionId === targetTxId;
      const matchesConsolidated = Array.isArray(m.relatedTransactionIds) && m.relatedTransactionIds.includes(targetTxId);
      if (!matchesPrimary && !matchesConsolidated) return false;
    }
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
  relatedTransactionIds?: string[] | null;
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
            relatedTransactionIds: record.relatedTransactionIds ?? null,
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

async function hasActiveCoverageForTransaction(
  deps: BillingMonitorDeps,
  workspaceId: string,
  clientId: string | null | undefined,
  transactionId: string,
  templateModel: string,
  dayISO: string,
): Promise<boolean> {
  const singleKey = buildBillingDedupeKey({ clientId, transactionId, templateModel, dayISO });
  if (await deps.hasActiveBillingDuplicate(workspaceId, singleKey)) {
    return true;
  }
  if (typeof deps.listAllWorkspaceMessages !== "function") {
    return false;
  }
  const all = await deps.listAllWorkspaceMessages(workspaceId);
  const targetModel = normalizeTemplateModelKey(templateModel);
  const targetDay = dayISO.slice(0, 10);
  return all.some((m) => {
    if (m.direction !== "outbound") return false;
    if (!(ACTIVE_BILLING_DB_STATUSES as readonly string[]).includes(m.status)) return false;
    const coversTx =
      m.transactionId === transactionId ||
      (Array.isArray(m.relatedTransactionIds) && m.relatedTransactionIds.includes(transactionId));
    if (!coversTx) return false;
    const keyDay = m.billingDedupeKey?.slice(-10) ?? todaySaoPauloISO(new Date(m.createdAt));
    if (keyDay !== targetDay) return false;
    return normalizeTemplateModelKey(inferTemplateModel(m)) === targetModel;
  });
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

  const hasActiveDuplicate = await hasActiveCoverageForTransaction(
    deps,
    input.workspaceId,
    client?.id ?? transaction.clientId,
    transaction.id,
    resolvedModel,
    dayISO,
  );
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

export interface DispatchConsolidatedBillingInput {
  workspaceId: string;
  transactionIds: string[];
  origin: BillingOrigin;
  kind?: BillingKind;
  templateModel?: string | null;
  senderName?: string | null;
  maxAttempts?: number;
  processImmediately?: boolean;
  disconnectPolicy?: "auto" | "queue" | "not_sent";
}

export async function dispatchConsolidatedBillingMessage(
  input: DispatchConsolidatedBillingInput,
  deps: BillingMonitorDeps = createDbBillingMonitorDeps(),
): Promise<DispatchBillingResult> {
  const uniqueIds = [...new Set(input.transactionIds)];
  if (uniqueIds.length === 0) {
    return { ok: false, notFound: true, reason: "Nenhum lançamento informado para cobrança consolidada" };
  }
  if (uniqueIds.length === 1) {
    return dispatchBillingMessage(
      {
        workspaceId: input.workspaceId,
        transactionId: uniqueIds[0],
        origin: input.origin,
        kind: input.kind,
        templateModel: input.templateModel,
        senderName: input.senderName,
        maxAttempts: input.maxAttempts,
        processImmediately: input.processImmediately,
        disconnectPolicy: input.disconnectPolicy,
      },
      deps,
    );
  }

  const now = deps.now();
  const maxAttempts = Math.max(1, input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const loaded = await Promise.all(uniqueIds.map((id) => deps.loadTransactionAndClient(input.workspaceId, id)));
  const records = loaded.filter(
    (r): r is { transaction: FinancialTransaction; client: Client | null } => Boolean(r && r.transaction.type === "inflow"),
  );
  if (records.length === 0) {
    return { ok: false, notFound: true, reason: "Lançamentos não encontrados" };
  }

  const sortedRecords = [...records].sort((a, b) => {
    const d = dueDay(a.transaction.dueDate).localeCompare(dueDay(b.transaction.dueDate));
    if (d !== 0) return d;
    if (b.transaction.amount !== a.transaction.amount) return b.transaction.amount - a.transaction.amount;
    return a.transaction.id.localeCompare(b.transaction.id);
  });
  const primary = sortedRecords[0];
  const client = primary.client;
  const transactions = sortedRecords.map((r) => r.transaction);
  const txIds = transactions.map((t) => t.id);

  const settings = await deps.loadWorkspaceSettings(input.workspaceId);
  const kind: BillingKind = input.kind ?? "billing_due";
  const composed = composeConsolidatedBilling(kind, transactions, client ?? { name: "Cliente" }, settings ?? {}, now);
  const resolvedModel = normalizeTemplateModelKey(input.templateModel ?? composed.templateKind, composed.templateKind);
  const dayISO = todaySaoPauloISO(now);
  const billingDedupeKey = buildConsolidatedBillingDedupeKey({
    clientId: client?.id ?? primary.transaction.clientId,
    transactionIds: txIds,
    templateModel: resolvedModel,
    dayISO,
  });
  const bodyText = storedBody(composed);

  const rawPhone = client?.phone?.trim() ?? "";
  const normalizedPhone = normalizeWhatsAppPhone(rawPhone);
  const canonicalPhone = normalizedPhone
    ? canonicalBrazilianPhone(normalizedPhone) || normalizedPhone
    : rawPhone;

  const hasDupConsolidated = await deps.hasActiveBillingDuplicate(input.workspaceId, billingDedupeKey);
  const hasAnyIndividualDup =
    hasDupConsolidated ||
    (
      await Promise.all(
        txIds.map((id) =>
          hasActiveCoverageForTransaction(deps, input.workspaceId, client?.id ?? primary.transaction.clientId, id, resolvedModel, dayISO),
        ),
      )
    ).some(Boolean);

  const eligibility = evaluateBillingEligibility({
    transaction: primary.transaction,
    client,
    workspaceId: input.workspaceId,
    settings,
    origin: input.origin,
    hasActiveDuplicate: hasAnyIndividualDup,
  });

  if (!eligibility.allowed) {
    const rowId = randomUUID();
    const { inserted } = await deps.insertMessage({
      id: rowId,
      workspaceId: input.workspaceId,
      transactionId: primary.transaction.id,
      relatedTransactionIds: txIds,
      clientId: client?.id ?? primary.transaction.clientId ?? null,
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

  if (!normalizedPhone) {
    const rowId = randomUUID();
    const errMsg = "Telefone de destino inválido para WhatsApp";
    const { inserted } = await deps.insertMessage({
      id: rowId,
      workspaceId: input.workspaceId,
      transactionId: primary.transaction.id,
      relatedTransactionIds: txIds,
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

  const sessionSnap = await deps.getSessionSnapshot(input.workspaceId);
  if (!sessionSnap.conectado) {
    const policy = input.disconnectPolicy ?? "auto";
    const shouldQueue = policy === "queue" || (policy === "auto" && canRetryOnDisconnect(sessionSnap));
    const disconnectCode = disconnectErrorCode(sessionSnap.estadoSessao);
    const disconnectMsg = sessionSnap.motivoDesconexao || "WhatsApp desconectado";
    const rowId = randomUUID();
    const attemptStatus = shouldQueue ? "queued" : "not_sent";
    const insertRes = await deps.insertMessage({
      id: rowId,
      workspaceId: input.workspaceId,
      transactionId: primary.transaction.id,
      relatedTransactionIds: txIds,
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
    return {
      ok: shouldQueue && !insertRes.conflict,
      blocked: !shouldQueue || insertRes.conflict,
      conflict: insertRes.conflict,
      queued: shouldQueue && !insertRes.conflict,
      reason: insertRes.conflict ? "Mensagem consolidada duplicada barrada" : disconnectMsg,
      reasonCode: insertRes.conflict ? "duplicada_barrada" : "whatsapp_desconectado",
      errorCode: disconnectCode,
      message: insertRes.inserted ?? undefined,
      created: Boolean(insertRes.inserted),
    };
  }

  const rowId = randomUUID();
  const insertRes = await deps.insertMessage({
    id: rowId,
    workspaceId: input.workspaceId,
    transactionId: primary.transaction.id,
    relatedTransactionIds: txIds,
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
    return {
      ok: false,
      blocked: true,
      conflict: true,
      reason: "Mensagem duplicada barrada: já existe cobrança consolidada enviada ou na fila hoje",
      reasonCode: "duplicada_barrada",
      created: false,
    };
  }

  if (input.processImmediately !== false) {
    const delivered = await deliverBillingMessage(
      insertRes.inserted,
      { skipClaimUpdate: false },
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

  const relatedIds =
    Array.isArray(message.relatedTransactionIds) && message.relatedTransactionIds.length > 1
      ? message.relatedTransactionIds
      : message.transactionId
        ? [message.transactionId]
        : [];

  // Revalidate business rules at delivery time
  if (relatedIds.length === 0) {
    return deps.updateMessage(message.id, {
      status: "cancelled",
      blockReason: "lancamento_abonado",
      cancelledAt: now,
      lastError: "Lançamento removido antes do envio",
      updatedAt: now,
    });
  }

  const loadedRecords = await Promise.all(
    relatedIds.map((txId) => deps.loadTransactionAndClient(message.workspaceId, txId)),
  );
  const existingRecords = loadedRecords.filter(
    (r): r is { transaction: FinancialTransaction; client: Client | null } => Boolean(r),
  );
  if (existingRecords.length === 0) {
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
  const eligibleRecords: Array<{ transaction: FinancialTransaction; client: Client }> = [];
  let firstBlocked: Extract<BillingEligibilityResult, { allowed: false }> | null = null;

  for (const rec of existingRecords) {
    const check = evaluateBillingEligibility({
      transaction: rec.transaction,
      client: rec.client,
      workspaceId: message.workspaceId,
      settings,
      origin,
      hasActiveDuplicate: false,
    });
    if (check.allowed && rec.client) {
      eligibleRecords.push({ transaction: rec.transaction, client: rec.client });
    } else if (!check.allowed && !firstBlocked) {
      firstBlocked = check;
    }
  }

  if (eligibleRecords.length === 0) {
    return deps.updateMessage(message.id, {
      status: "cancelled",
      blockReason: firstBlocked?.reason ?? "lancamento_abonado",
      cancelledAt: now,
      lastError: firstBlocked?.detail ?? "Lançamento não elegível no momento do envio",
      updatedAt: now,
    });
  }

  const record = eligibleRecords[0];
  const client = record.client;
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
    const customPix = buildPixAttachmentFromSettings(settings ?? {}, {
      amountCents: record.transaction.amount,
      reference: record.transaction.id,
      description: describeInstallment(record.transaction),
    });
    outbound = customPix && customPix.mode === "native"
      ? { text: storedText, pix: customPix.pix, pixMode: "native" }
      : { text: storedText };
  } else {
    const billingKind: BillingKind = (BILLING_KINDS as readonly string[]).includes(message.kind)
      ? (message.kind as BillingKind)
      : "manual_billing";
    const composed =
      eligibleRecords.length > 1
        ? composeConsolidatedBilling(
            billingKind,
            eligibleRecords.map((r) => r.transaction),
            client,
            settings ?? {},
            now,
          )
        : composeBilling(billingKind, record.transaction, client, settings ?? {}, now);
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
  ignoreWeekendRule?: boolean;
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
  const spNow = saoPauloNow(now);
  const { date: today, hour, isWeekend } = spNow;

  let settingsRows: WhatsappSettings[];
  if (options.workspaceId) {
    const single = await deps.loadWorkspaceSettings(options.workspaceId);
    settingsRows = single ? [single] : [];
  } else {
    settingsRows = await deps.listAllAutoBillingSettings();
  }

  const results: DispatchBillingResult[] = [];

  for (const settings of settingsRows) {
    if (!settings.autoBillingEnabled && !options.workspaceId) continue;
    if (!options.ignoreSendHour && hour < settings.dailySendHour) continue;
    const sendOnWeekends = (settings as Partial<WhatsappSettings>).sendOnWeekends !== false;
    if (!options.ignoreWeekendRule && isWeekend && !sendOnWeekends) continue;

    const consolidateSameDay = (settings as Partial<WhatsappSettings>).consolidateSameDayBilling !== false;

    const earliestDue = new Date(`${today}T00:00:00Z`);
    earliestDue.setUTCDate(earliestDue.getUTCDate() - settings.daysAfterDue);
    const latestDue = new Date(`${today}T00:00:00Z`);
    latestDue.setUTCDate(latestDue.getUTCDate() + settings.daysBeforeDue + 1);

    const candidates = await deps.listCandidateTransactionsForDailyRule(
      settings.workspaceId,
      earliestDue,
      latestDue,
    );

    // Group matching transactions by (clientId, billingKind) so eligible same-day charges can consolidate cleanly
    type AutoKind = Extract<BillingKind, "billing_before" | "billing_due" | "billing_overdue">;
    const eligibleGroups = new Map<string, { client: Client; kind: AutoKind; transactions: FinancialTransaction[] }>();
    const blockedItems: Array<{ transaction: FinancialTransaction; client: Client; kind: AutoKind; reason: BillingBlockReason }> = [];

    for (const { transaction, client } of candidates) {
      if (isNonOperationalTransaction(transaction)) continue;

      const due = dueDay(transaction.dueDate);
      const daysUntilDue = dayDifference(due, today);
      let kind: AutoKind | null = null;
      if (settings.daysBeforeDue > 0 && daysUntilDue === settings.daysBeforeDue) kind = "billing_before";
      else if (settings.sendOnDueDate && daysUntilDue === 0) kind = "billing_due";
      else if (settings.daysAfterDue > 0 && daysUntilDue === -settings.daysAfterDue) kind = "billing_overdue";
      if (!kind) continue;

      const hasDup = await hasActiveCoverageForTransaction(
        deps,
        settings.workspaceId,
        client.id,
        transaction.id,
        kind,
        today,
      );
      const preCheck = evaluateBillingEligibility({
        transaction,
        client,
        workspaceId: settings.workspaceId,
        settings,
        origin: "regua_automatica",
        hasActiveDuplicate: hasDup,
      });

      if (!preCheck.allowed) {
        blockedItems.push({ transaction, client, kind, reason: preCheck.reason });
        continue;
      }

      const groupKey = `${client.id}:${kind}`;
      const grp = eligibleGroups.get(groupKey) ?? { client, kind, transactions: [] };
      grp.transactions.push(transaction);
      eligibleGroups.set(groupKey, grp);
    }

    // 1. Handle blocked items individually (keeps full audit trail of blocked reasons per transaction)
    for (const item of blockedItems) {
      const billingDedupeKey = buildBillingDedupeKey({
        clientId: item.client.id,
        transactionId: item.transaction.id,
        templateModel: item.kind,
        dayISO: today,
      });
      if (options.schedulerMode) {
        const alreadyHandled = await deps.hasAutomaticRuleHandledToday(
          settings.workspaceId,
          billingDedupeKey,
          item.reason,
        );
        if (alreadyHandled) continue;
        // If duplicate was already satisfied by a manual/consolidated send today, skip spamming a duplicate row in scheduler mode
        if (item.reason === "duplicada_barrada") continue;
      }
      const res = await dispatchBillingMessage(
        {
          workspaceId: settings.workspaceId,
          transactionId: item.transaction.id,
          origin: "regua_automatica",
          kind: item.kind,
          templateModel: item.kind,
          senderName: settings.assistantName || "Nexus",
          maxAttempts: options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
          processImmediately: options.processImmediately ?? false,
          disconnectPolicy: options.disconnectPolicy ?? "auto",
        },
        deps,
      );
      results.push(res);
    }

    // 2. Dispatch eligible groups (consolidated when 2+ items for same client & kind and consolidation enabled)
    for (const grp of eligibleGroups.values()) {
      const sortedTxs = [...grp.transactions].sort((a, b) => {
        const d = dueDay(a.dueDate).localeCompare(dueDay(b.dueDate));
        if (d !== 0) return d;
        if (b.amount !== a.amount) return b.amount - a.amount;
        return a.id.localeCompare(b.id);
      });

      if (consolidateSameDay && sortedTxs.length > 1) {
        const txIds = sortedTxs.map((t) => t.id);
        const consolidatedKey = buildConsolidatedBillingDedupeKey({
          clientId: grp.client.id,
          transactionIds: txIds,
          templateModel: grp.kind,
          dayISO: today,
        });
        if (options.schedulerMode) {
          const snap = await deps.getSessionSnapshot(settings.workspaceId);
          const expectedReason: BillingBlockReason | null = snap.conectado ? null : "whatsapp_desconectado";
          const alreadyHandled = await deps.hasAutomaticRuleHandledToday(
            settings.workspaceId,
            consolidatedKey,
            expectedReason,
          );
          if (alreadyHandled) continue;
        }
        const res = await dispatchConsolidatedBillingMessage(
          {
            workspaceId: settings.workspaceId,
            transactionIds: txIds,
            origin: "regua_automatica",
            kind: grp.kind,
            templateModel: grp.kind,
            senderName: settings.assistantName || "Nexus",
            maxAttempts: options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
            processImmediately: options.processImmediately ?? false,
            disconnectPolicy: options.disconnectPolicy ?? "auto",
          },
          deps,
        );
        results.push(res);
        continue;
      }

      for (const transaction of sortedTxs) {
        const billingDedupeKey = buildBillingDedupeKey({
          clientId: grp.client.id,
          transactionId: transaction.id,
          templateModel: grp.kind,
          dayISO: today,
        });
        if (options.schedulerMode) {
          const snap = await deps.getSessionSnapshot(settings.workspaceId);
          const expectedReason: BillingBlockReason | null = snap.conectado ? null : "whatsapp_desconectado";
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
            kind: grp.kind,
            templateModel: grp.kind,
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
  }

  return results;
}

export async function diagnoseBillingRule(
  workspaceId: string,
  deps: BillingMonitorDeps = createDbBillingMonitorDeps(),
  options: { horizonDays?: number } = {},
) {
  const now = deps.now();
  const spNow = saoPauloNow(now);
  const settings = await deps.loadWorkspaceSettings(workspaceId);
  const horizonDays = Math.min(60, Math.max(1, options.horizonDays ?? 30));

  const effective = {
    configuracao_salva_no_banco: Boolean(settings),
    cobranca_automatica_ativa: settings?.autoBillingEnabled ?? false,
    dias_antes_vencimento: settings?.daysBeforeDue ?? 3,
    enviar_no_vencimento: settings?.sendOnDueDate ?? true,
    dias_apos_vencimento: settings?.daysAfterDue ?? 3,
    hora_envio_diario: settings?.dailySendHour ?? 10,
    enviar_fins_de_semana: (settings as Partial<WhatsappSettings> | null)?.sendOnWeekends !== false,
    consolidar_cobrancas_mesmo_dia: (settings as Partial<WhatsappSettings> | null)?.consolidateSameDayBilling !== false,
    cobre_lancamentos_avulsos: true,
    chave_pix_configurada: Boolean(settings?.pixKey?.trim()),
    nome_recebedor_pix: settings?.pixMerchantName?.trim() || null,
  };

  const sessionSnap = await deps.getSessionSnapshot(workspaceId);
  const alertas: string[] = [];
  if (!effective.cobranca_automatica_ativa) {
    alertas.push("Régua automática está DESATIVADA (auto_billing_enabled=false): nenhuma cobrança automática será disparada até ser ativada.");
  }
  if (!effective.chave_pix_configurada) {
    alertas.push("Chave Pix não configurada: cobranças sairão apenas com valor, vencimento e pedido de comprovante (sem bloco Pix).");
  }
  if (spNow.isWeekend && !effective.enviar_fins_de_semana) {
    alertas.push(`Hoje é fim de semana (${spNow.weekday}) e enviar_fins_de_semana está desativado.`);
  }
  if (spNow.hour < effective.hora_envio_diario) {
    alertas.push(`Ainda antes do horário configurado (${spNow.hour}h < ${effective.hora_envio_diario}h America/Sao_Paulo).`);
  }
  if (!sessionSnap.conectado) {
    alertas.push(`WhatsApp desconectado (${sessionSnap.estadoSessao}): ${sessionSnap.motivoDesconexao ?? "sem conexão"}.`);
  }

  const earliestDue = new Date(`${spNow.date}T00:00:00Z`);
  earliestDue.setUTCDate(earliestDue.getUTCDate() - effective.dias_apos_vencimento);
  const latestDue = new Date(`${spNow.date}T00:00:00Z`);
  latestDue.setUTCDate(latestDue.getUTCDate() + horizonDays + 1);

  const candidates = await deps.listCandidateTransactionsForDailyRule(workspaceId, earliestDue, latestDue);
  const upcomingPending = candidates
    .filter(({ transaction }) => transaction.status === "pending" && !isAbonadoTransaction(transaction) && !isNonOperationalTransaction(transaction))
    .sort((a, b) => dueDay(a.transaction.dueDate).localeCompare(dueDay(b.transaction.dueDate)));

  const proximosDisparos = upcomingPending.slice(0, 20).map(({ transaction, client }) => {
    const dueISO = dueDay(transaction.dueDate);
    const eligibility = evaluateBillingEligibility({
      transaction,
      client,
      workspaceId,
      settings: { autoBillingEnabled: true },
      origin: "regua_automatica",
      hasActiveDuplicate: false,
    });
    const triggers: Array<{ modelo: string; data_disparo: string }> = [];
    const baseMs = Date.parse(`${dueISO}T12:00:00Z`);
    if (effective.dias_antes_vencimento > 0) {
      const d = formatDateISO(new Date(baseMs - effective.dias_antes_vencimento * 86_400_000))!;
      if (d >= spNow.date) triggers.push({ modelo: "billing_before", data_disparo: d });
    }
    if (effective.enviar_no_vencimento && dueISO >= spNow.date) {
      triggers.push({ modelo: "billing_due", data_disparo: dueISO });
    }
    if (effective.dias_apos_vencimento > 0) {
      const d = formatDateISO(new Date(baseMs + effective.dias_apos_vencimento * 86_400_000))!;
      if (d >= spNow.date) triggers.push({ modelo: "billing_overdue", data_disparo: d });
    }
    return {
      lancamento_id: transaction.id,
      cliente_id: client.id,
      cliente_nome: client.name,
      descricao: transaction.description,
      tipo_receita: transaction.revenueType ?? (transaction.saleId ? "contrato" : "avulso"),
      ...moneyFields(transaction.amount),
      valor_formatado: formatBRL(transaction.amount),
      vencimento: dueISO,
      elegivel: eligibility.allowed,
      motivo_bloqueio: eligibility.allowed ? null : eligibility.reason,
      proximos_gatilhos: triggers,
    };
  });

  return {
    agora_sp: formatTimestampSaoPaulo(now),
    data_sp: spNow.date,
    hora_sp: spNow.hour,
    dia_semana: spNow.weekday,
    fim_de_semana: spNow.isWeekend,
    dentro_janela_horario: spNow.hour >= effective.hora_envio_diario,
    whatsapp_conectado: sessionSnap.conectado,
    configuracao: effective,
    alertas,
    proximos_vencimentos: proximosDisparos,
  };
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
