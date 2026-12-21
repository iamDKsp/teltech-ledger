// Pure formatting, validation, enum mapping, and accounting math helpers
// shared between REST routes, MCP tools, and unit tests.

export type FinanceErrorCode =
  | "nao_encontrado"
  | "validacao"
  | "conflito_estado"
  | "sem_permissao"
  | "alcada_necessaria";

export class FinanceDomainError extends Error {
  public readonly codigo: FinanceErrorCode;
  public readonly httpStatus: number;
  public readonly detalhes?: Record<string, unknown>;

  constructor(
    codigo: FinanceErrorCode,
    mensagem: string,
    detalhes?: Record<string, unknown>,
    httpStatus?: number,
  ) {
    super(mensagem);
    this.name = "FinanceDomainError";
    this.codigo = codigo;
    this.detalhes = detalhes;
    this.httpStatus = httpStatus ?? defaultHttpStatusForCode(codigo);
  }

  toStructuredError() {
    return {
      erro: {
        codigo: this.codigo,
        mensagem: this.message,
        detalhes: this.detalhes ?? null,
      },
    };
  }
}

function defaultHttpStatusForCode(code: FinanceErrorCode): number {
  switch (code) {
    case "nao_encontrado":
      return 404;
    case "validacao":
      return 400;
    case "conflito_estado":
      return 409;
    case "sem_permissao":
      return 403;
    case "alcada_necessaria":
      return 403;
  }
}

// ─── Money helpers ────────────────────────────────────────────────────────────

export interface MoneyValue {
  valor: number;
  valor_centavos: number;
}

export function centsToDecimal(cents: number | null | undefined): number {
  const safe = typeof cents === "number" && Number.isFinite(cents) ? Math.round(cents) : 0;
  return Number((safe / 100).toFixed(2));
}

export function moneyFields(cents: number | null | undefined): MoneyValue {
  const safe = typeof cents === "number" && Number.isFinite(cents) ? Math.round(cents) : 0;
  return {
    valor: centsToDecimal(safe),
    valor_centavos: safe,
  };
}

export function formatBRL(cents: number | null | undefined): string {
  const safe = typeof cents === "number" && Number.isFinite(cents) ? Math.round(cents) : 0;
  return (safe / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

/**
 * Parses money input from MCP or REST:
 * - If `valor_centavos` is provided, uses it directly as integer cents.
 * - Else if `valor` is provided as number (reais, e.g. 300 or 300.5) or decimal string ("300.50" / "300,50"), converts to integer cents.
 */
export function parseMoneyToCents(input: {
  valor?: number | string | null;
  valor_centavos?: number | null;
  fieldName?: string;
  allowZero?: boolean;
}): number {
  const field = input.fieldName ?? "valor";
  let cents: number | null = null;

  if (input.valor_centavos !== undefined && input.valor_centavos !== null) {
    const n = Number(input.valor_centavos);
    if (!Number.isFinite(n) || !Number.isInteger(n)) {
      throw new FinanceDomainError("validacao", `${field}_centavos deve ser um número inteiro de centavos.`);
    }
    cents = n;
  } else if (input.valor !== undefined && input.valor !== null && input.valor !== "") {
    let num: number;
    if (typeof input.valor === "number") {
      num = input.valor;
    } else {
      const cleaned = String(input.valor).trim().replace(/^R\$\s*/i, "");
      // Support "1.234,56" (pt-BR) or "1234.56" (ISO)
      const normalized =
        cleaned.includes(",") && cleaned.includes(".")
          ? cleaned.replace(/\./g, "").replace(",", ".")
          : cleaned.includes(",")
            ? cleaned.replace(",", ".")
            : cleaned;
      num = Number(normalized);
    }
    if (!Number.isFinite(num)) {
      throw new FinanceDomainError("validacao", `${field} inválido.`);
    }
    cents = Math.round(num * 100);
  }

  if (cents === null) {
    throw new FinanceDomainError("validacao", `${field} é obrigatório.`);
  }
  if (input.allowZero ? cents < 0 : cents <= 0) {
    throw new FinanceDomainError(
      "validacao",
      input.allowZero ? `${field} deve ser maior ou igual a zero.` : `${field} deve ser maior que zero.`,
    );
  }
  return cents;
}

// ─── Date & Timezone (America/Sao_Paulo) helpers ──────────────────────────────

const SP_TIMEZONE = "America/Sao_Paulo";

/** Formats date-only column (`dueDate`, etc.) as ISO YYYY-MM-DD without TZ drift. */
export function formatDateISO(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

/** Formats timestamp as ISO 8601 in America/Sao_Paulo (e.g. 2026-12-16T21:49:01-03:00). */
export function formatTimestampSaoPaulo(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;

  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: SP_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    timeZoneName: "longOffset",
  }).formatToParts(d);

  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const rawOffset = get("timeZoneName").replace(/^GMT/, ""); // e.g. "-03:00" or ""
  const offset = rawOffset === "" || rawOffset === "Z" ? "+00:00" : rawOffset;

  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}${offset}`;
}

/** Returns today's calendar date YYYY-MM-DD in America/Sao_Paulo. */
export function todaySaoPauloISO(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: SP_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** Parses YYYY-MM-DD (or ISO) into a noon-UTC Date so it never drifts across timezones. */
export function parseIsoDateToNoonUtc(value: unknown, fieldName = "data"): Date {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const iso = value.toISOString().slice(0, 10);
    return parseIsoDateToNoonUtc(iso, fieldName);
  }
  if (typeof value !== "string") {
    throw new FinanceDomainError("validacao", `${fieldName} inválida. Use o formato YYYY-MM-DD.`);
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value.trim());
  if (!m) {
    throw new FinanceDomainError("validacao", `${fieldName} inválida ("${value}"). Use o formato YYYY-MM-DD.`);
  }
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, day, 12, 0, 0));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== day) {
    throw new FinanceDomainError("validacao", `${fieldName} inexistente ("${value}").`);
  }
  return dt;
}

/** Parses YYYY-MM into { year, month (1..12), key, startUtc, endUtc }. */
export function parseMonthParam(mes?: string | null, now: Date = new Date()): {
  year: number;
  month: number;
  key: string;
  startDateISO: string;
  endDateISO: string;
} {
  let year: number;
  let month: number;
  if (!mes) {
    const today = todaySaoPauloISO(now);
    year = Number(today.slice(0, 4));
    month = Number(today.slice(5, 7));
  } else {
    const m = /^(\d{4})-(\d{2})$/.exec(mes.trim());
    if (!m) {
      throw new FinanceDomainError("validacao", `Mês inválido ("${mes}"). Use o formato YYYY-MM.`);
    }
    year = Number(m[1]);
    month = Number(m[2]);
    if (month < 1 || month > 12) {
      throw new FinanceDomainError("validacao", `Mês inválido ("${mes}"). Deve estar entre 01 e 12.`);
    }
  }
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const key = `${year}-${String(month).padStart(2, "0")}`;
  return {
    year,
    month,
    key,
    startDateISO: `${key}-01`,
    endDateISO: `${key}-${String(lastDay).padStart(2, "0")}`,
  };
}

/** Checks whether a financial transaction is abonado (waived by referral or courtesy). */
export function isAbonadoTransaction(tx: { status?: string | null; abonado?: boolean | null }): boolean {
  return tx.status === "abonado" || tx.abonado === true;
}

/** Computes overdue status & days overdue using America/Sao_Paulo calendar day. */
export function computeOverdueInfo(
  tx: { status: string; abonado?: boolean | null; dueDate: Date | string },
  todayISO: string = todaySaoPauloISO(),
): { atrasado: boolean; dias_atraso: number; computedStatus: "pending" | "paid" | "cancelled" | "overdue" | "abonado" } {
  if (isAbonadoTransaction(tx)) {
    return { atrasado: false, dias_atraso: 0, computedStatus: "abonado" };
  }
  if (tx.status !== "pending") {
    const s = tx.status === "paid" ? "paid" : tx.status === "cancelled" ? "cancelled" : "pending";
    return { atrasado: false, dias_atraso: 0, computedStatus: s };
  }
  const dueISO = formatDateISO(tx.dueDate);
  if (!dueISO || dueISO >= todayISO) {
    return { atrasado: false, dias_atraso: 0, computedStatus: "pending" };
  }
  const dueMs = Date.parse(`${dueISO}T12:00:00Z`);
  const todayMs = Date.parse(`${todayISO}T12:00:00Z`);
  const dias = Math.max(1, Math.round((todayMs - dueMs) / (1000 * 60 * 60 * 24)));
  return { atrasado: true, dias_atraso: dias, computedStatus: "overdue" };
}

// ─── Enum Normalization (PT-BR MCP <-> Internal DB) ───────────────────────────

export type DbCostType =
  | "fixed_operating"
  | "direct_cogs"
  | "investment"
  | "partner_withdrawal"
  | "marketing"
  | "tax";

export type McpCostType =
  | "operacional_fixa"
  | "cpv"
  | "investimento"
  | "pro_labore_dividendos"
  | "marketing"
  | "impostos_taxas";

const COST_TYPE_TO_DB: Record<string, DbCostType> = {
  fixed_operating: "fixed_operating",
  operacional_fixa: "fixed_operating",
  direct_cogs: "direct_cogs",
  cpv: "direct_cogs",
  investment: "investment",
  investimento: "investment",
  partner_withdrawal: "partner_withdrawal",
  pro_labore_dividendos: "partner_withdrawal",
  marketing: "marketing",
  tax: "tax",
  impostos_taxas: "tax",
};

const COST_TYPE_TO_MCP: Record<DbCostType, McpCostType> = {
  fixed_operating: "operacional_fixa",
  direct_cogs: "cpv",
  investment: "investimento",
  partner_withdrawal: "pro_labore_dividendos",
  marketing: "marketing",
  tax: "impostos_taxas",
};

export function normalizeCostTypeToDb(value: string | null | undefined, txType: "inflow" | "outflow"): DbCostType | null {
  if (txType === "inflow") return null;
  if (!value) return "fixed_operating";
  const mapped = COST_TYPE_TO_DB[value.trim().toLowerCase()];
  if (!mapped) {
    throw new FinanceDomainError("validacao", `Tipo de custo DRE inválido: "${value}".`, {
      permitidos: Object.keys(COST_TYPE_TO_MCP),
    });
  }
  return mapped;
}

export function costTypeToMcp(dbValue: string | null | undefined): McpCostType | null {
  if (!dbValue) return null;
  return COST_TYPE_TO_MCP[dbValue as DbCostType] ?? null;
}

export type DbPaymentMethod = "pix" | "boleto" | "credit_card" | "bank_transfer" | "cash";
export type McpPaymentMethod = "pix" | "boleto" | "cartao" | "transferencia" | "dinheiro";

const PAYMENT_METHOD_TO_DB: Record<string, DbPaymentMethod> = {
  pix: "pix",
  boleto: "boleto",
  credit_card: "credit_card",
  cartao: "credit_card",
  cartao_credito: "credit_card",
  bank_transfer: "bank_transfer",
  transferencia: "bank_transfer",
  ted: "bank_transfer",
  cash: "cash",
  dinheiro: "cash",
};

const PAYMENT_METHOD_TO_MCP: Record<DbPaymentMethod, McpPaymentMethod> = {
  pix: "pix",
  boleto: "boleto",
  credit_card: "cartao",
  bank_transfer: "transferencia",
  cash: "dinheiro",
};

export function normalizePaymentMethodToDb(value: string | null | undefined): DbPaymentMethod | null {
  if (!value || value.trim() === "") return null;
  const mapped = PAYMENT_METHOD_TO_DB[value.trim().toLowerCase()];
  if (!mapped) {
    throw new FinanceDomainError("validacao", `Forma de pagamento inválida: "${value}".`, {
      permitidos: ["pix", "boleto", "cartao", "transferencia", "dinheiro"],
    });
  }
  return mapped;
}

export function paymentMethodToMcp(dbValue: string | null | undefined): McpPaymentMethod | null {
  if (!dbValue) return null;
  return PAYMENT_METHOD_TO_MCP[dbValue as DbPaymentMethod] ?? null;
}

const TX_TYPE_TO_DB: Record<string, "inflow" | "outflow"> = {
  inflow: "inflow",
  entrada: "inflow",
  outflow: "outflow",
  saida: "outflow",
  saída: "outflow",
};

export function normalizeTxTypeToDb(value: string): "inflow" | "outflow" {
  const mapped = TX_TYPE_TO_DB[value?.trim().toLowerCase()];
  if (!mapped) {
    throw new FinanceDomainError("validacao", `Tipo de lançamento inválido: "${value}". Use "entrada" ou "saida".`);
  }
  return mapped;
}

export function txTypeToMcp(dbValue: string): "entrada" | "saida" {
  return dbValue === "inflow" ? "entrada" : "saida";
}

const TX_STATUS_TO_DB: Record<string, "pending" | "paid" | "cancelled" | "abonado"> = {
  pending: "pending",
  pendente: "pending",
  paid: "paid",
  liquidado: "paid",
  pago: "paid",
  cancelled: "cancelled",
  cancelado: "cancelled",
  abonado: "abonado",
  abonada: "abonado",
};

export function normalizeTxStatusToDb(value: string): "pending" | "paid" | "cancelled" | "abonado" {
  const mapped = TX_STATUS_TO_DB[value?.trim().toLowerCase()];
  if (!mapped) {
    throw new FinanceDomainError("validacao", `Status inválido: "${value}". Use "pendente", "liquidado", "cancelado" ou "abonado".`);
  }
  return mapped;
}

export function txStatusToMcp(dbValue: string, abonado?: boolean | null): "pendente" | "liquidado" | "cancelado" | "abonado" {
  if (dbValue === "abonado" || abonado === true) return "abonado";
  if (dbValue === "paid") return "liquidado";
  if (dbValue === "cancelled") return "cancelado";
  return "pendente";
}

const ACCOUNT_TYPE_TO_DB: Record<string, string> = {
  checking: "checking",
  corrente_pj: "checking",
  pagamentos_pix: "pagamentos_pix",
  carteira_digital: "carteira_digital",
  cash: "cash",
  caixa_fisico: "cash",
  credit_card: "credit_card",
  investment: "investment",
};

const ACCOUNT_TYPE_TO_MCP: Record<string, string> = {
  checking: "corrente_pj",
  corrente_pj: "corrente_pj",
  pagamentos_pix: "pagamentos_pix",
  carteira_digital: "carteira_digital",
  cash: "caixa_fisico",
  caixa_fisico: "caixa_fisico",
  credit_card: "credit_card",
  investment: "investment",
};

export function normalizeAccountTypeToDb(value: string | null | undefined): string {
  if (!value) return "checking";
  const mapped = ACCOUNT_TYPE_TO_DB[value.trim().toLowerCase()];
  if (!mapped) {
    throw new FinanceDomainError("validacao", `Tipo de conta inválido: "${value}".`, {
      permitidos: ["corrente_pj", "pagamentos_pix", "carteira_digital", "caixa_fisico", "checking", "credit_card", "investment", "cash"],
    });
  }
  return mapped;
}

export function accountTypeToMcp(dbValue: string): string {
  return ACCOUNT_TYPE_TO_MCP[dbValue] ?? dbValue;
}

// ─── Client Type Classification (Beta Tester / Cortesia / Interno / Teste) ───

export const CLIENT_TYPES = ["normal", "beta_tester", "cortesia", "interno", "teste"] as const;
export type ClientType = (typeof CLIENT_TYPES)[number];

export const NON_BILLABLE_CLIENT_TYPES = ["beta_tester", "cortesia", "interno", "teste"] as const;
export type NonBillableClientType = (typeof NON_BILLABLE_CLIENT_TYPES)[number];

export const CLIENT_TYPE_LABELS: Record<ClientType, string> = {
  normal: "Normal (Pagante)",
  beta_tester: "Beta Tester",
  cortesia: "Cortesia",
  interno: "Interno",
  teste: "Teste",
};

export function isNonBillableClientType(clientType?: string | null): boolean {
  if (!clientType) return false;
  return clientType !== "normal";
}

export function isBetaTesterClient(client?: { clientType?: string | null } | null): boolean {
  return client?.clientType === "beta_tester";
}

export function isNonBillableClient(client?: { clientType?: string | null } | null): boolean {
  return isNonBillableClientType(client?.clientType);
}

export function normalizeClientType(value: unknown, fallback: ClientType = "normal"): ClientType {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value !== "string") {
    throw new FinanceDomainError("validacao", `tipo_cliente inválido.`, {
      permitidos: [...CLIENT_TYPES],
    });
  }
  const normalized = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if ((CLIENT_TYPES as readonly string[]).includes(normalized)) {
    return normalized as ClientType;
  }
  throw new FinanceDomainError("validacao", `tipo_cliente inválido: "${value}".`, {
    permitidos: [...CLIENT_TYPES],
  });
}

export interface ClientBaseBreakdown {
  total: number;
  ativos_total: number;
  ativos_pagantes: number;
  beta_testers: number;
  beta_testers_ativos: number;
  cortesia: number;
  interno: number;
  teste: number;
  nao_pagantes_ativos: number;
  inativos: number;
}

export function summarizeClientsByType(
  clients: Array<{ status: string; clientType?: string | null }>,
): ClientBaseBreakdown {
  let ativosTotal = 0;
  let ativosPagantes = 0;
  let betaTesters = 0;
  let betaTestersAtivos = 0;
  let cortesia = 0;
  let interno = 0;
  let teste = 0;
  let naoPagantesAtivos = 0;
  let inativos = 0;

  for (const c of clients) {
    const type = (c.clientType ?? "normal") as ClientType;
    const isActive = c.status === "active";
    if (isActive) ativosTotal += 1;
    else inativos += 1;

    if (type === "beta_tester") {
      betaTesters += 1;
      if (isActive) betaTestersAtivos += 1;
    } else if (type === "cortesia") {
      cortesia += 1;
    } else if (type === "interno") {
      interno += 1;
    } else if (type === "teste") {
      teste += 1;
    }

    if (isActive) {
      if (isNonBillableClientType(type)) naoPagantesAtivos += 1;
      else ativosPagantes += 1;
    }
  }

  return {
    total: clients.length,
    ativos_total: ativosTotal,
    ativos_pagantes: ativosPagantes,
    beta_testers: betaTesters,
    beta_testers_ativos: betaTestersAtivos,
    cortesia,
    interno,
    teste,
    nao_pagantes_ativos: naoPagantesAtivos,
    inativos,
  };
}

// ─── Pagination helper ────────────────────────────────────────────────────────

export function parsePagination(
  pagina?: unknown,
  porPagina?: unknown,
  defaultPerPage = 25,
): { page: number; perPage: number; offset: number } {
  const page = Math.max(1, Math.floor(Number(pagina ?? 1) || 1));
  const perPage = Math.min(100, Math.max(1, Math.floor(Number(porPagina ?? defaultPerPage) || defaultPerPage)));
  return { page, perPage, offset: (page - 1) * perPage };
}

export function paginateList<T>(
  items: T[],
  paginaRaw?: number | string | null,
  porPaginaRaw?: number | string | null,
): {
  itens: T[];
  paginacao: { pagina: number; por_pagina: number; total: number; paginas: number };
} {
  const pagina = Math.max(1, Math.trunc(Number(paginaRaw ?? 1) || 1));
  const porPagina = Math.min(100, Math.max(1, Math.trunc(Number(porPaginaRaw ?? 20) || 20)));
  const total = items.length;
  const paginas = total === 0 ? 0 : Math.ceil(total / porPagina);
  const start = (pagina - 1) * porPagina;
  return {
    itens: items.slice(start, start + porPagina),
    paginacao: { pagina, por_pagina: porPagina, total, paginas },
  };
}

export const TRANSACTION_ENTRY_KINDS = [
  "operational",
  "prolabore",
  "reconciliation_adjustment",
  "reserve_transfer",
] as const;
export type TransactionEntryKind = (typeof TRANSACTION_ENTRY_KINDS)[number];

export function entryKindToMcp(
  entryKind?: string | null,
): "operacional" | "pro_labore" | "ajuste_conciliacao" | "transferencia_reserva" {
  if (entryKind === "prolabore") return "pro_labore";
  if (entryKind === "reconciliation_adjustment") return "ajuste_conciliacao";
  if (entryKind === "reserve_transfer") return "transferencia_reserva";
  return "operacional";
}

export function isProLaboreTransaction(
  tx: { type?: string | null; entryKind?: string | null; costType?: string | null } | null | undefined,
): boolean {
  if (!tx) return false;
  return tx.type === "outflow" && (tx.entryKind === "prolabore" || tx.costType === "partner_withdrawal");
}

/**
 * Returns true if the transaction is an internal non-operational ledger entry
 * (balance reconciliation adjustment or internal reserve transfer) that MUST NEVER
 * count as revenue, expense, MRR, DRE, forecast, or overdue receivables.
 */
export function isNonOperationalTransaction(
  tx: { entryKind?: string | null; excludeFromDre?: boolean | null } | null | undefined,
): boolean {
  if (!tx) return false;
  return (
    tx.excludeFromDre === true ||
    tx.entryKind === "reconciliation_adjustment" ||
    tx.entryKind === "reserve_transfer"
  );
}

export interface ReserveSummary {
  configurada: boolean;
  meta: MoneyValue;
  valor_atual: MoneyValue;
  percentual: number | null;
  faltando: MoneyValue;
  excedente: MoneyValue;
  abaixo_meta: boolean;
  atingida: boolean;
  saldo_total: MoneyValue;
  saldo_livre: MoneyValue;
  valor_em_reserva: MoneyValue;
  conta_vinculada: { id: string; nome: string } | null;
}

/**
 * Pure accounting helper for emergency reserve & free-vs-reserved cash breakdown.
 * Never double-counts reserve in total cash: `saldo_total = saldo_livre + valor_em_reserva`.
 */
export function calculateReserveSummary(input: {
  totalCashCents: number;
  reserveTargetCents: number;
  reserveCurrentCents: number;
  configured?: boolean;
  linkedAccount?: { id: string; nome: string } | null;
}): ReserveSummary {
  const totalCash = Math.round(input.totalCashCents || 0);
  const target = Math.max(0, Math.round(input.reserveTargetCents || 0));
  const current = Math.max(0, Math.round(input.reserveCurrentCents || 0));
  const configurada = Boolean(input.configured || target > 0 || current > 0);
  const percentual = target > 0 ? Number(((current / target) * 100).toFixed(2)) : null;
  const faltandoCents = target > 0 ? Math.max(0, target - current) : 0;
  const excedenteCents = target > 0 ? Math.max(0, current - target) : 0;
  const saldoLivreCents = totalCash - current;

  return {
    configurada,
    meta: moneyFields(target),
    valor_atual: moneyFields(current),
    percentual,
    faltando: moneyFields(faltandoCents),
    excedente: moneyFields(excedenteCents),
    abaixo_meta: target > 0 && current < target,
    atingida: target > 0 && current >= target,
    saldo_total: moneyFields(totalCash),
    saldo_livre: moneyFields(saldoLivreCents),
    valor_em_reserva: moneyFields(current),
    conta_vinculada: input.linkedAccount ?? null,
  };
}

// ─── Pure Accounting Engines (Unit-Testable) ──────────────────────────────────

export interface TxForCalculation {
  id: string;
  type: "inflow" | "outflow";
  status: "pending" | "paid" | "cancelled" | "abonado";
  abonado?: boolean | null;
  indicacaoId?: string | null;
  entryKind?: string | null;
  excludeFromDre?: boolean | null;
  description: string;
  amount: number;
  dueDate: Date | string;
  paidAt?: Date | string | null;
  costType?: string | null;
  accountId?: string | null;
  projectId?: string | null;
  clientId?: string | null;
  saleId?: string | null;
  saleItemId?: string | null;
  revenueType?: string | null;
  isRecurring?: boolean | null;
  referenceMonth?: string | null;
  installmentNumber?: number | null;
  installmentsTotal?: number | null;
  installmentGroupId?: string | null;
  deletedAt?: Date | string | null;
}

export interface DreResult {
  month: number;
  year: number;
  periodKey: string;
  regime: "caixa" | "competencia";
  taxRatePercent: number;
  grossRevenue: number;
  recurringRevenue: number;
  oneTimeRevenue: number;
  otherRevenue: number;
  taxDeductions: number;
  netRevenue: number;
  totalCOGS: number;
  cogsByProject: Array<{ projectId: string; name: string; color: string; cogs: number }>;
  unallocatedCOGS: number;
  grossProfit: number;
  fixedExpenses: number;
  marketingExpenses: number;
  taxPaidExpenses: number;
  investments: number;
  partnerWithdrawals: number;
  totalOperatingExpenses: number;
  netProfit: number;
  grossMarginPercent: number;
  netMarginPercent: number;
}

export function calculateMonthlyDre(input: {
  transactions: TxForCalculation[];
  projects: Array<{ id: string; name: string; color: string }>;
  year: number;
  month: number; // 1..12
  taxRatePercent: number; // basis points (600 = 6.00%)
  regime?: "caixa" | "competencia";
  nonBillableClientIds?: ReadonlySet<string>;
}): DreResult {
  const regime = input.regime ?? "caixa";
  const periodKey = `${input.year}-${String(input.month).padStart(2, "0")}`;
  const nonBillableIds = input.nonBillableClientIds;

  const activePaid = input.transactions.filter((t) => {
    if (t.deletedAt) return false;
    if (isAbonadoTransaction(t)) return false;
    if (isNonOperationalTransaction(t)) return false;
    if (t.status !== "paid") return false;
    if (t.type === "inflow" && t.clientId && nonBillableIds?.has(t.clientId)) return false;
    const refDate = regime === "caixa" ? (t.paidAt ?? t.dueDate) : t.dueDate;
    const dateISO = regime === "caixa" && t.paidAt
      ? formatTimestampSaoPaulo(t.paidAt)?.slice(0, 7)
      : formatDateISO(refDate)?.slice(0, 7);
    return dateISO === periodKey;
  });

  const inflowTxs = activePaid.filter((t) => t.type === "inflow");
  const outflowTxs = activePaid.filter((t) => t.type === "outflow");

  const grossRevenue = inflowTxs.reduce((s, t) => s + t.amount, 0);
  const recurringRevenue = inflowTxs.filter((t) => t.revenueType === "recurring").reduce((s, t) => s + t.amount, 0);
  const oneTimeRevenue = inflowTxs.filter((t) => t.revenueType === "one_time").reduce((s, t) => s + t.amount, 0);
  const otherRevenue = grossRevenue - recurringRevenue - oneTimeRevenue;

  // DAS / Simples Nacional provisioned over gross revenue
  const taxDeductions = Math.round((grossRevenue * input.taxRatePercent) / 10000);
  const netRevenue = grossRevenue - taxDeductions;

  const projectMap = new Map(
    input.projects.map((p) => [p.id, { projectId: p.id, name: p.name, color: p.color, cogs: 0 }]),
  );
  let unallocatedCOGS = 0;

  for (const t of outflowTxs.filter((o) => o.costType === "direct_cogs")) {
    if (t.projectId && projectMap.has(t.projectId)) {
      projectMap.get(t.projectId)!.cogs += t.amount;
    } else {
      unallocatedCOGS += t.amount;
    }
  }

  const cogsByProject = Array.from(projectMap.values()).filter((p) => p.cogs > 0);
  const totalCOGS = cogsByProject.reduce((s, p) => s + p.cogs, 0) + unallocatedCOGS;
  const grossProfit = netRevenue - totalCOGS;

  const fixedExpenses = outflowTxs
    .filter((t) => t.entryKind !== "prolabore" && (!t.costType || t.costType === "fixed_operating"))
    .reduce((s, t) => s + t.amount, 0);
  const marketingExpenses = outflowTxs
    .filter((t) => t.entryKind !== "prolabore" && t.costType === "marketing")
    .reduce((s, t) => s + t.amount, 0);
  const taxPaidExpenses = outflowTxs
    .filter((t) => t.entryKind !== "prolabore" && t.costType === "tax")
    .reduce((s, t) => s + t.amount, 0);
  const investments = outflowTxs
    .filter((t) => t.entryKind !== "prolabore" && t.costType === "investment")
    .reduce((s, t) => s + t.amount, 0);
  const partnerWithdrawals = outflowTxs
    .filter((t) => t.entryKind === "prolabore" || t.costType === "partner_withdrawal")
    .reduce((s, t) => s + t.amount, 0);

  const totalOperatingExpenses = fixedExpenses + marketingExpenses + taxPaidExpenses + investments;
  // Net profit properly subtracts DAS provision (already in grossProfit via netRevenue) AND all outflows
  const netProfit = grossProfit - totalOperatingExpenses - partnerWithdrawals;

  return {
    month: input.month,
    year: input.year,
    periodKey,
    regime,
    taxRatePercent: input.taxRatePercent,
    grossRevenue,
    recurringRevenue,
    oneTimeRevenue,
    otherRevenue,
    taxDeductions,
    netRevenue,
    totalCOGS,
    cogsByProject,
    unallocatedCOGS,
    grossProfit,
    fixedExpenses,
    marketingExpenses,
    taxPaidExpenses,
    investments,
    partnerWithdrawals,
    totalOperatingExpenses,
    netProfit,
    grossMarginPercent: grossRevenue > 0 ? Math.round((grossProfit / grossRevenue) * 100) : 0,
    netMarginPercent: grossRevenue > 0 ? Math.round((netProfit / grossRevenue) * 100) : 0,
  };
}

export interface ProductProfitabilityRow {
  id: string;
  name: string;
  color: string;
  revenue: number;
  cogs: number;
  margin: number;
  marginPercent: number;
  activeClientsCount: number;
  activeBetaTestersCount: number;
  activeNonBillableClientsCount: number;
  averageTicketCents: number;
}

export function calculateProductProfitability(input: {
  transactions: TxForCalculation[];
  projects: Array<{ id: string; name: string; color: string }>;
  clients: Array<{ id: string; projectId?: string | null; status: string; clientType?: string | null }>;
  month?: number | null; // 1..12
  year?: number | null;
  regime?: "caixa" | "competencia";
}): { scope: "monthly" | "accumulated"; periodKey: string | null; profitability: ProductProfitabilityRow[] } {
  const isMonthly = Boolean(input.month && input.year);
  const periodKey = isMonthly ? `${input.year}-${String(input.month).padStart(2, "0")}` : null;
  const regime = input.regime ?? "caixa";
  const clientProjectMap = new Map(input.clients.map((c) => [c.id, c.projectId ?? null]));
  const nonBillableClientIds = new Set(
    input.clients.filter((c) => isNonBillableClientType(c.clientType)).map((c) => c.id),
  );

  const filtered = input.transactions.filter((t) => {
    if (t.deletedAt || isAbonadoTransaction(t) || isNonOperationalTransaction(t) || t.status !== "paid") return false;
    if (t.type === "inflow" && t.clientId && nonBillableClientIds.has(t.clientId)) return false;
    if (!isMonthly) return true;
    const refDate = regime === "caixa" ? (t.paidAt ?? t.dueDate) : t.dueDate;
    const dateKey = regime === "caixa" && t.paidAt
      ? formatTimestampSaoPaulo(t.paidAt)?.slice(0, 7)
      : formatDateISO(refDate)?.slice(0, 7);
    return dateKey === periodKey;
  });

  const profitability: ProductProfitabilityRow[] = input.projects.map((p) => {
    const projTxs = filtered.filter((t) => {
      const resolvedProj = t.projectId ?? (t.clientId ? clientProjectMap.get(t.clientId) : null);
      return resolvedProj === p.id;
    });
    const revenue = projTxs.filter((t) => t.type === "inflow").reduce((s, t) => s + t.amount, 0);
    const cogs = projTxs.filter((t) => t.type === "outflow").reduce((s, t) => s + t.amount, 0);
    const margin = revenue - cogs;
    const marginPercent = revenue > 0 ? Math.round((margin / revenue) * 100) : 0;
    const activeProjClients = input.clients.filter((c) => c.projectId === p.id && c.status === "active");
    const activeClientsCount = activeProjClients.filter((c) => !isNonBillableClientType(c.clientType)).length;
    const activeBetaTestersCount = activeProjClients.filter((c) => c.clientType === "beta_tester").length;
    const activeNonBillableClientsCount = activeProjClients.filter((c) => isNonBillableClientType(c.clientType)).length;
    const averageTicketCents = activeClientsCount > 0 ? Math.round(revenue / activeClientsCount) : 0;

    return {
      id: p.id,
      name: p.name,
      color: p.color,
      revenue,
      cogs,
      margin,
      marginPercent,
      activeClientsCount,
      activeBetaTestersCount,
      activeNonBillableClientsCount,
      averageTicketCents,
    };
  });

  return {
    scope: isMonthly ? "monthly" : "accumulated",
    periodKey,
    profitability,
  };
}

export interface DiagnosticIssue {
  tipo:
    | "mensalidades_pendentes_em_sequencia"
    | "baixa_fora_de_ordem"
    | "lancamentos_conta_nao_cadastrada"
    | "receitas_com_tipo_custo_despesa"
    | "clientes_sem_documento"
    | "divergencia_cockpit_central"
    | "contratos_sem_cobrancas"
    | "cobrancas_orfas_sem_contrato";
  severidade: "critica" | "alta" | "media" | "baixa";
  titulo: string;
  descricao: string;
  quantidade: number;
  ids: string[];
  detalhes?: Record<string, unknown>;
  sugestao_correcao: string;
}

export function detectFinancialInconsistencies(input: {
  transactions: TxForCalculation[];
  clients: Array<{ id: string; name: string; document?: string | null; status: string; clientType?: string | null }>;
  accounts: Array<{ id: string; name: string; isActive: boolean }>;
  sales: Array<{ id: string; clientId: string; title: string; status: string; isBillable?: boolean | null }>;
  saleItems: Array<{ id: string; saleId: string; kind: string; status: string; label: string; isBillable?: boolean | null }>;
  todayISO?: string;
}): DiagnosticIssue[] {
  const todayISO = input.todayISO ?? todaySaoPauloISO();
  const nonBillableClientIds = new Set(
    input.clients.filter((c) => isNonBillableClientType(c.clientType)).map((c) => c.id),
  );
  const nonDeletedNonCancelledTxs = input.transactions.filter(
    (t) =>
      !t.deletedAt &&
      t.status !== "cancelled" &&
      !isNonOperationalTransaction(t) &&
      !(t.type === "inflow" && t.clientId && nonBillableClientIds.has(t.clientId)),
  );
  const activeTxs = nonDeletedNonCancelledTxs.filter((t) => !isAbonadoTransaction(t));
  const activeAccountIds = new Set(input.accounts.filter((a) => a.isActive).map((a) => a.id));
  const clientNameById = new Map(input.clients.map((c) => [c.id, c.name]));
  const issues: DiagnosticIssue[] = [];

  // 1. Clientes com 2+ mensalidades vencidas em sequência (provável baixa não registrada)
  const overdueInflowsByClient = new Map<string, TxForCalculation[]>();
  for (const t of activeTxs) {
    if (t.type !== "inflow" || t.status !== "pending" || !t.clientId) continue;
    const dueISO = formatDateISO(t.dueDate);
    if (!dueISO || dueISO >= todayISO) continue;
    const arr = overdueInflowsByClient.get(t.clientId) ?? [];
    arr.push(t);
    overdueInflowsByClient.set(t.clientId, arr);
  }
  const sequentialClients: Array<{ clientId: string; clientName: string; count: number; fromDueDate: string; txIds: string[] }> = [];
  for (const [clientId, list] of overdueInflowsByClient.entries()) {
    if (list.length >= 2) {
      const sorted = [...list].sort((a, b) => (formatDateISO(a.dueDate) ?? "").localeCompare(formatDateISO(b.dueDate) ?? ""));
      sequentialClients.push({
        clientId,
        clientName: clientNameById.get(clientId) ?? clientId,
        count: sorted.length,
        fromDueDate: formatDateISO(sorted[0].dueDate) ?? "",
        txIds: sorted.map((x) => x.id),
      });
    }
  }
  if (sequentialClients.length > 0) {
    issues.push({
      tipo: "mensalidades_pendentes_em_sequencia",
      severidade: "alta",
      titulo: `${sequentialClients.length} cliente(s) com 2+ faturas vencidas em sequência`,
      descricao: "Pode indicar baixas não registradas no sistema em meses anteriores, em vez de inadimplência real.",
      quantidade: sequentialClients.length,
      ids: sequentialClients.flatMap((c) => c.txIds),
      detalhes: { clientes: sequentialClients },
      sugestao_correcao: "Conferir extrato bancário com os sócios e aplicar regularizacao_aplicar_lote para baixar as faturas já pagas.",
    });
  }

  // 2. Baixas fora de ordem (parcela/mensalidade futura liquidada com anterior pendente)
  const outOfOrderItems: Array<{
    grupo: string;
    paidId: string;
    paidDescription: string;
    paidDueDate: string;
    earlierPendingIds: string[];
  }> = [];

  const groups = new Map<string, TxForCalculation[]>();
  for (const t of activeTxs) {
    const key = t.installmentGroupId
      ? `group:${t.installmentGroupId}`
      : t.saleItemId
        ? `saleItem:${t.saleItemId}`
        : t.clientId && t.type === "inflow"
          ? `client:${t.clientId}`
          : null;
    if (!key) continue;
    const arr = groups.get(key) ?? [];
    arr.push(t);
    groups.set(key, arr);
  }

  for (const [groupKey, list] of groups.entries()) {
    const paidTxs = list.filter((t) => t.status === "paid");
    const pendingTxs = list.filter((t) => t.status === "pending");
    if (paidTxs.length === 0 || pendingTxs.length === 0) continue;

    for (const paid of paidTxs) {
      const paidDue = formatDateISO(paid.dueDate) ?? "";
      const earlierPending = pendingTxs.filter((p) => {
        const pDue = formatDateISO(p.dueDate) ?? "";
        if (paid.installmentNumber != null && p.installmentNumber != null) {
          return p.installmentNumber < paid.installmentNumber;
        }
        return pDue < paidDue;
      });
      if (earlierPending.length > 0) {
        outOfOrderItems.push({
          grupo: groupKey,
          paidId: paid.id,
          paidDescription: paid.description,
          paidDueDate: paidDue,
          earlierPendingIds: earlierPending.map((e) => e.id),
        });
      }
    }
  }

  if (outOfOrderItems.length > 0) {
    issues.push({
      tipo: "baixa_fora_de_ordem",
      severidade: "critica",
      titulo: `${outOfOrderItems.length} baixa(s) fora de ordem detectada(s)`,
      descricao: "Parcela ou mensalidade futura marcada como liquidada enquanto parcelas anteriores permanecem pendentes.",
      quantidade: outOfOrderItems.length,
      ids: outOfOrderItems.map((i) => i.paidId),
      detalhes: { ocorrencias: outOfOrderItems },
      sugestao_correcao: "Usar lancamento_reverter_baixa na parcela errada e lancamento_baixar na parcela correta (ou regularizacao_aplicar_lote).",
    });
  }

  // 3. Lançamentos em conta não cadastrada ("Conta Geral" / accountId null ou inativa)
  const orphanAccountTxs = activeTxs.filter((t) => !t.accountId || !activeAccountIds.has(t.accountId));
  if (orphanAccountTxs.length > 0) {
    const paidOrphans = orphanAccountTxs.filter((t) => t.status === "paid");
    issues.push({
      tipo: "lancamentos_conta_nao_cadastrada",
      severidade: paidOrphans.length > 0 ? "critica" : "alta",
      titulo: `${orphanAccountTxs.length} lançamento(s) sem conta bancária válida ("Conta Geral")`,
      descricao: `${paidOrphans.length} deles já estão liquidados e entram no DRE sem impactar o saldo de nenhuma conta bancária cadastrada.`,
      quantidade: orphanAccountTxs.length,
      ids: orphanAccountTxs.map((t) => t.id),
      detalhes: {
        liquidados_sem_conta: paidOrphans.length,
        pendentes_sem_conta: orphanAccountTxs.length - paidOrphans.length,
      },
      sugestao_correcao: "Vincular os lançamentos à conta bancária principal (ex.: Mercado Pago) e recalcular o saldo via conciliação.",
    });
  }

  // 4. Receitas com tipo de custo de despesa preenchido
  const inflowsWithCostType = activeTxs.filter((t) => t.type === "inflow" && Boolean(t.costType));
  if (inflowsWithCostType.length > 0) {
    issues.push({
      tipo: "receitas_com_tipo_custo_despesa",
      severidade: "media",
      titulo: `${inflowsWithCostType.length} receita(s) marcadas com tipo de custo de despesa`,
      descricao: "Lançamentos de entrada não devem possuir cost_type de despesa (ex.: fixed_operating).",
      quantidade: inflowsWithCostType.length,
      ids: inflowsWithCostType.map((t) => t.id),
      sugestao_correcao: "Limpar o campo cost_type (null) em todos os lançamentos de entrada.",
    });
  }

  // 5. Clientes ativos pagantes sem CPF/CNPJ
  const clientsWithoutDoc = input.clients.filter(
    (c) => c.status === "active" && !isNonBillableClientType(c.clientType) && (!c.document || !c.document.trim()),
  );
  if (clientsWithoutDoc.length > 0) {
    issues.push({
      tipo: "clientes_sem_documento",
      severidade: "baixa",
      titulo: `${clientsWithoutDoc.length} cliente(s) ativo(s) sem CPF/CNPJ cadastrado`,
      descricao: "Cadastro incompleto para emissão fiscal ou identificação inequívoca em integrações.",
      quantidade: clientsWithoutDoc.length,
      ids: clientsWithoutDoc.map((c) => c.id),
      detalhes: { nomes: clientsWithoutDoc.map((c) => ({ id: c.id, nome: c.name })) },
      sugestao_correcao: "Atualizar a ficha dos clientes via cliente_editar informando o CPF ou CNPJ.",
    });
  }

  // 6. Contratos/vendas ativos cobráveis sem cobranças geradas (contratos de beta testers / não cobráveis são ignorados)
  const activeSaleIds = new Set(
    input.sales
      .filter((s) => s.status === "active" && s.isBillable !== false && !nonBillableClientIds.has(s.clientId))
      .map((s) => s.id),
  );
  const txSaleItemIds = new Set(nonDeletedNonCancelledTxs.map((t) => t.saleItemId).filter(Boolean) as string[]);
  const itemsWithoutCharges = input.saleItems.filter(
    (item) => activeSaleIds.has(item.saleId) && item.status === "active" && item.isBillable !== false && !txSaleItemIds.has(item.id),
  );
  if (itemsWithoutCharges.length > 0) {
    issues.push({
      tipo: "contratos_sem_cobrancas",
      severidade: "media",
      titulo: `${itemsWithoutCharges.length} item(ns) de contrato ativo sem cobranças geradas`,
      descricao: "Existem contratos ou mensalidades ativos sem nenhum lançamento vinculado no Livro Caixa.",
      quantidade: itemsWithoutCharges.length,
      ids: itemsWithoutCharges.map((i) => i.id),
      detalhes: { itens: itemsWithoutCharges.map((i) => ({ id: i.id, saleId: i.saleId, label: i.label, kind: i.kind })) },
      sugestao_correcao: "Executar geração/regeneração de cobranças para os contratos listados.",
    });
  }

  // 7. Cobranças órfãs (referenciam saleId/saleItemId que não existe mais ou venda cancelada com cobrança pendente)
  const allSaleIds = new Set(input.sales.map((s) => s.id));
  const cancelledSaleIds = new Set(input.sales.filter((s) => s.status === "cancelled").map((s) => s.id));
  const orphanCharges = activeTxs.filter(
    (t) =>
      t.type === "inflow" &&
      t.status === "pending" &&
      t.saleId &&
      (!allSaleIds.has(t.saleId) || cancelledSaleIds.has(t.saleId)),
  );
  if (orphanCharges.length > 0) {
    issues.push({
      tipo: "cobrancas_orfas_sem_contrato",
      severidade: "alta",
      titulo: `${orphanCharges.length} cobrança(s) pendente(s) vinculadas a contrato inexistente ou cancelado`,
      descricao: "Faturas ainda em aberto cujo contrato de origem foi cancelado ou removido.",
      quantidade: orphanCharges.length,
      ids: orphanCharges.map((t) => t.id),
      sugestao_correcao: "Revisar e cancelar/excluir (soft delete) as cobranças que não devem mais ser cobradas.",
    });
  }

  return issues;
}

/**
 * Pure schedule generator for MCP `venda_criar` (exact `duracao_meses` monthly charges with end-of-month clamping).
 */
export function buildRecurringSaleSchedule(input: {
  dataInicio: Date;
  diaVencimento?: number | null;
  duracaoMeses: number;
  valorMensalidadeCents: number;
}): Array<{ competencia: string; vencimento: Date; valor_centavos: number; parcela: number; total: number }> {
  const duracao = Math.max(1, Math.min(60, Math.trunc(input.duracaoMeses)));
  const day = input.diaVencimento
    ? Math.max(1, Math.min(31, Math.trunc(input.diaVencimento)))
    : input.dataInicio.getUTCDate();

  const startY = input.dataInicio.getUTCFullYear();
  const startM = input.dataInicio.getUTCMonth();
  const lastDayStart = new Date(Date.UTC(startY, startM + 1, 0)).getUTCDate();
  const firstDue = new Date(Date.UTC(startY, startM, Math.min(day, lastDayStart), 12, 0, 0));

  const out: Array<{ competencia: string; vencimento: Date; valor_centavos: number; parcela: number; total: number }> = [];
  for (let i = 0; i < duracao; i++) {
    const targetMonthDate = new Date(Date.UTC(firstDue.getUTCFullYear(), firstDue.getUTCMonth() + i, 1, 12, 0, 0));
    const lastDay = new Date(Date.UTC(targetMonthDate.getUTCFullYear(), targetMonthDate.getUTCMonth() + 1, 0)).getUTCDate();
    targetMonthDate.setUTCDate(Math.min(day, lastDay));
    const competencia = `${targetMonthDate.getUTCFullYear()}-${String(targetMonthDate.getUTCMonth() + 1).padStart(2, "0")}`;
    out.push({
      competencia,
      vencimento: targetMonthDate,
      valor_centavos: input.valorMensalidadeCents,
      parcela: i + 1,
      total: duracao,
    });
  }
  return out;
}

export interface ActiveMrrResult {
  mrrCents: number;
  contractedMrrCents: number;
  grossContractedMrrCents: number;
  monthMrrCents: number;
  abonadoMonthCents: number;
  abonadoMonthCount: number;
  activePayingClientsCount: number;
  activeBetaTestersCount: number;
  activeNonBillableClientsCount: number;
  averageTicketCents: number;
}

/**
 * Computes active MRR for a target month (`YYYY-MM`), ensuring:
 * - inactive clients, non-billable clients (beta_tester, cortesia, interno, teste), non-billable reference contracts,
 *   and cancelled sales/items are excluded (churn / beta classification immediately lowers MRR);
 * - abonado monthly fees (referral abono or free conversion month) are NEVER counted as MRR/revenue in the abonado month;
 * - ticket médio uses strictly active paying clients as denominator.
 */
export function calculateActiveMrr(input: {
  clients: Array<{ id: string; status: string; clientType?: string | null }>;
  sales: Array<{ id: string; clientId: string; status: string; isBillable?: boolean | null }>;
  saleItems: Array<{
    id: string;
    saleId: string;
    kind: string;
    status: string;
    fixedAmount?: number | null;
    billingSource?: string | null;
    isBillable?: boolean | null;
  }>;
  saleModules?: Array<{
    saleItemId: string;
    price: number;
    startDate: Date | string;
    endDate?: Date | string | null;
  }>;
  transactions: TxForCalculation[];
  periodKey: string;
  now?: Date;
}): ActiveMrrResult {
  const now = input.now ?? new Date();
  const refMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 12, 0, 0);
  const saleModules = input.saleModules ?? [];

  const nonBillableClientIds = new Set(
    input.clients.filter((c) => isNonBillableClientType(c.clientType)).map((c) => c.id),
  );
  const activePayingClients = input.clients.filter(
    (c) => c.status === "active" && !isNonBillableClientType(c.clientType),
  );
  const activePayingClientIds = new Set(activePayingClients.map((c) => c.id));
  const activeBetaTestersCount = input.clients.filter(
    (c) => c.status === "active" && c.clientType === "beta_tester",
  ).length;
  const activeNonBillableClientsCount = input.clients.filter(
    (c) => c.status === "active" && isNonBillableClientType(c.clientType),
  ).length;

  const activeSales = input.sales.filter(
    (s) => s.status === "active" && s.isBillable !== false && activePayingClientIds.has(s.clientId),
  );
  const activeSaleById = new Map(activeSales.map((s) => [s.id, s]));
  const activeSubs = input.saleItems.filter(
    (i) =>
      i.kind === "subscription" &&
      i.isBillable !== false &&
      activeSaleById.has(i.saleId) &&
      (i.status === "active" || i.status === "awaiting_start"),
  );

  const txMonthKey = (t: TxForCalculation) => t.referenceMonth ?? formatDateISO(t.dueDate)?.slice(0, 7) ?? "";

  const abonadoRecurringMonthTxs = input.transactions.filter(
    (t) =>
      !t.deletedAt &&
      t.type === "inflow" &&
      (!t.clientId || !nonBillableClientIds.has(t.clientId)) &&
      isAbonadoTransaction(t) &&
      (t.isRecurring || t.revenueType === "recurring") &&
      txMonthKey(t) === input.periodKey,
  );

  const abonadoSaleItemIds = new Set(
    abonadoRecurringMonthTxs.map((t) => t.saleItemId).filter((id): id is string => Boolean(id)),
  );
  const abonadoStandaloneByClient = new Map<string, number>();
  for (const t of abonadoRecurringMonthTxs) {
    if (!t.saleItemId && t.clientId) {
      abonadoStandaloneByClient.set(t.clientId, (abonadoStandaloneByClient.get(t.clientId) ?? 0) + t.amount);
    }
  }
  const abonadoMonthCents = abonadoRecurringMonthTxs.reduce((s, t) => s + t.amount, 0);

  let grossContractedMrrCents = 0;
  let netContractedMrrCents = 0;
  const payingClientsWithSub = new Set<string>();

  for (const item of activeSubs) {
    let itemAmount = 0;
    if (item.billingSource === "external" || (item.fixedAmount && item.fixedAmount > 0)) {
      itemAmount = item.fixedAmount ?? 0;
    } else {
      const itemMods = saleModules.filter((m) => m.saleItemId === item.id);
      const activeMods = itemMods.filter((m) => {
        const s = new Date(m.startDate).getTime();
        const e = m.endDate ? new Date(m.endDate).getTime() : null;
        return s <= refMs && (e === null || e >= refMs);
      });
      itemAmount = (activeMods.length > 0 ? activeMods : itemMods).reduce((sum, m) => sum + m.price, 0);
    }

    const sale = activeSaleById.get(item.saleId);
    if (sale && itemAmount > 0) payingClientsWithSub.add(sale.clientId);

    grossContractedMrrCents += itemAmount;
    if (abonadoSaleItemIds.has(item.id)) {
      continue;
    }
    const clientCredit = sale ? (abonadoStandaloneByClient.get(sale.clientId) ?? 0) : 0;
    if (sale && clientCredit > 0) {
      const deducted = Math.min(itemAmount, clientCredit);
      abonadoStandaloneByClient.set(sale.clientId, clientCredit - deducted);
      netContractedMrrCents += Math.max(0, itemAmount - deducted);
    } else {
      netContractedMrrCents += itemAmount;
    }
  }

  const monthMrrCents = input.transactions
    .filter(
      (t) =>
        !t.deletedAt &&
        !isNonOperationalTransaction(t) &&
        t.type === "inflow" &&
        (!t.clientId || !nonBillableClientIds.has(t.clientId)) &&
        (t.isRecurring || t.revenueType === "recurring") &&
        t.status !== "cancelled" &&
        !isAbonadoTransaction(t) &&
        txMonthKey(t) === input.periodKey,
    )
    .reduce((s, t) => s + t.amount, 0);

  const mrrCents = activeSubs.length > 0 ? netContractedMrrCents : monthMrrCents;
  const ticketDenominator = activePayingClients.length > 0 ? activePayingClients.length : payingClientsWithSub.size;
  const averageTicketCents = ticketDenominator > 0 ? Math.round(mrrCents / ticketDenominator) : 0;

  return {
    mrrCents,
    contractedMrrCents: netContractedMrrCents,
    grossContractedMrrCents,
    monthMrrCents,
    abonadoMonthCents,
    abonadoMonthCount: abonadoRecurringMonthTxs.length,
    activePayingClientsCount: activePayingClients.length,
    activeBetaTestersCount,
    activeNonBillableClientsCount,
    averageTicketCents,
  };
}

export interface ReceivablesForecastResult {
  previsaoMesCents: number;
  previsaoMesCount: number;
  previsaoMesClientes: number;
  inadimplenciaCents: number;
  inadimplenciaCount: number;
  contratadoFuturoCents: number;
  contratadoFuturoCount: number;
  abonadoMesCents: number;
  abonadoMesCount: number;
}

/**
 * Computes monthly receivable forecast, overdue receivables (inadimplência), and future contracted receivables.
 * Explicitly guarantees that abonado transactions AND non-billable clients (beta_tester, cortesia, interno, teste)
 * are NEVER counted as pending forecast or overdue.
 */
export function calculateReceivablesForecast(input: {
  transactions: TxForCalculation[];
  periodStartISO: string;
  periodEndISO: string;
  todayISO: string;
  nonBillableClientIds?: ReadonlySet<string>;
}): ReceivablesForecastResult {
  const nonBillableIds = input.nonBillableClientIds;
  const validInflows = input.transactions.filter(
    (t) => !t.deletedAt && !isNonOperationalTransaction(t) && t.type === "inflow" && (!t.clientId || !nonBillableIds?.has(t.clientId)),
  );
  const pendingInflows = validInflows.filter((t) => t.status === "pending" && !isAbonadoTransaction(t));

  const prevMes = pendingInflows.filter((t) => {
    const due = formatDateISO(t.dueDate);
    return Boolean(due && due >= input.periodStartISO && due <= input.periodEndISO);
  });
  const overdue = pendingInflows.filter((t) => {
    const due = formatDateISO(t.dueDate);
    return Boolean(due && due < input.todayISO);
  });
  const future = pendingInflows.filter((t) => {
    const due = formatDateISO(t.dueDate);
    return Boolean(due && due > input.periodEndISO);
  });
  const abonadoMes = validInflows.filter((t) => {
    if (!isAbonadoTransaction(t)) return false;
    const due = formatDateISO(t.dueDate);
    return Boolean(due && due >= input.periodStartISO && due <= input.periodEndISO);
  });

  return {
    previsaoMesCents: prevMes.reduce((s, t) => s + t.amount, 0),
    previsaoMesCount: prevMes.length,
    previsaoMesClientes: new Set(prevMes.map((t) => t.clientId).filter(Boolean)).size,
    inadimplenciaCents: overdue.reduce((s, t) => s + t.amount, 0),
    inadimplenciaCount: overdue.length,
    contratadoFuturoCents: future.reduce((s, t) => s + t.amount, 0),
    contratadoFuturoCount: future.length,
    abonadoMesCents: abonadoMes.reduce((s, t) => s + t.amount, 0),
    abonadoMesCount: abonadoMes.length,
  };
}
