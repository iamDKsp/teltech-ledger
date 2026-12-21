import {
  db,
  financialTransactionsTable,
  financialAccountsTable,
  financialCategoriesTable,
  financialSettingsTable,
  financialApprovalRulesTable,
  financialAuditLogsTable,
  clientsTable,
  clientContractsTable,
  clientSalesTable,
  saleItemsTable,
  saleModulesTable,
  saasModulesTable,
  projectsTable,
  usersTable,
  workspaceMembersTable,
  teamMembersTable,
  indicacoesTable,
} from "@workspace/db";
import { and, desc, eq, gte, inArray, isNull, lte, or } from "drizzle-orm";
import {
  CLIENT_TYPES,
  FinanceDomainError,
  calculateActiveMrr,
  calculateReceivablesForecast,
  calculateReserveSummary,
  computeOverdueInfo,
  entryKindToMcp,
  formatDateISO,
  formatTimestampSaoPaulo,
  isAbonadoTransaction,
  isNonBillableClientType,
  isNonOperationalTransaction,
  moneyFields,
  normalizeClientType,
  normalizeTxStatusToDb,
  normalizeTxTypeToDb,
  paginateList,
  parseMonthParam,
  summarizeClientsByType,
  todaySaoPauloISO,
} from "../services/finance-format";
import { getEmergencyReserveState } from "../services/reserve-reconciliation-domain";
import { INDICACAO_STATUSES } from "../services/referrals-logic";
import {
  getMonthlyDre,
  getProductProfitability,
  getStrategicPlan,
  runFinancialDiagnostics,
} from "../services/finance-domain";
import { subscriptionAmountAt, todayNoonUTC } from "../services/sales-schedule";
import {
  formatAccountMcp,
  formatTransactionListItemMcp,
  formatTransactionMcp,
  isUuid,
  normalizeSlug,
  resolveProjectId,
  verifyClientExists,
} from "./helpers";
import type { McpToolDefinition } from "./types";

async function loadFilteredTransactions(workspaceId: string, args: Record<string, unknown>) {
  const includeDeleted = args.incluir_excluidos === true;
  const rows = await db
    .select({
      transaction: financialTransactionsTable,
      categoryName: financialCategoriesTable.name,
      clientName: clientsTable.name,
      projectName: projectsTable.name,
      accountName: financialAccountsTable.name,
      partnerName: usersTable.name,
    })
    .from(financialTransactionsTable)
    .leftJoin(financialCategoriesTable, eq(financialTransactionsTable.categoryId, financialCategoriesTable.id))
    .leftJoin(clientsTable, eq(financialTransactionsTable.clientId, clientsTable.id))
    .leftJoin(projectsTable, eq(financialTransactionsTable.projectId, projectsTable.id))
    .leftJoin(financialAccountsTable, eq(financialTransactionsTable.accountId, financialAccountsTable.id))
    .leftJoin(usersTable, eq(financialTransactionsTable.partnerId, usersTable.id))
    .where(
      includeDeleted
        ? eq(financialTransactionsTable.workspaceId, workspaceId)
        : and(eq(financialTransactionsTable.workspaceId, workspaceId), isNull(financialTransactionsTable.deletedAt)),
    )
    .orderBy(desc(financialTransactionsTable.dueDate));

  const todayISO = todaySaoPauloISO();
  let filtered = rows;

  if (args.tipo) {
    const dbType = normalizeTxTypeToDb(String(args.tipo));
    filtered = filtered.filter((r) => r.transaction.type === dbType);
  }
  if (args.status) {
    const rawStatus = String(args.status).trim().toLowerCase();
    if (rawStatus === "atrasado" || rawStatus === "overdue") {
      filtered = filtered.filter((r) => computeOverdueInfo(r.transaction, todayISO).atrasado);
    } else if (rawStatus === "abonado" || rawStatus === "abonada") {
      filtered = filtered.filter((r) => isAbonadoTransaction(r.transaction));
    } else {
      const dbStatus = normalizeTxStatusToDb(rawStatus);
      filtered = filtered.filter((r) => r.transaction.status === dbStatus);
    }
  }
  if (args.atrasados === true) {
    filtered = filtered.filter((r) => computeOverdueInfo(r.transaction, todayISO).atrasado);
  }
  if (args.natureza_lancamento && String(args.natureza_lancamento).toLowerCase() !== "todos") {
    const nat = String(args.natureza_lancamento).trim().toLowerCase();
    filtered = filtered.filter((r) => entryKindToMcp(r.transaction.entryKind) === nat);
  }
  if (args.vencimento_de) {
    const from = String(args.vencimento_de).slice(0, 10);
    filtered = filtered.filter((r) => (formatDateISO(r.transaction.dueDate) ?? "") >= from);
  }
  if (args.vencimento_ate) {
    const to = String(args.vencimento_ate).slice(0, 10);
    filtered = filtered.filter((r) => (formatDateISO(r.transaction.dueDate) ?? "") <= to);
  }
  if (args.cliente_id) {
    filtered = filtered.filter((r) => r.transaction.clientId === String(args.cliente_id));
  }
  if (args.socio_id) {
    filtered = filtered.filter((r) => r.transaction.partnerId === String(args.socio_id));
  }
  if (args.conta_id) {
    const acc = String(args.conta_id);
    filtered = filtered.filter((r) =>
      acc === "conta_geral" || acc === "sem_conta" ? !r.transaction.accountId : r.transaction.accountId === acc,
    );
  }
  if (args.projeto) {
    const resolved = await resolveProjectId(workspaceId, args.projeto);
    filtered = filtered.filter((r) =>
      resolved.projectId ? r.transaction.projectId === resolved.projectId : !r.transaction.projectId,
    );
  }
  if (args.external_id) {
    const ext = String(args.external_id).trim();
    filtered = filtered.filter((r) => (r.transaction.externalId ?? "") === ext);
  }
  if (args.busca) {
    const q = String(args.busca).trim().toLowerCase();
    filtered = filtered.filter(
      (r) =>
        r.transaction.description.toLowerCase().includes(q) ||
        (r.transaction.externalId ?? "").toLowerCase().includes(q) ||
        (r.clientName ?? "").toLowerCase().includes(q) ||
        (r.partnerName ?? "").toLowerCase().includes(q) ||
        (r.transaction.supplierName ?? "").toLowerCase().includes(q) ||
        (r.categoryName ?? "").toLowerCase().includes(q) ||
        (r.projectName ?? "").toLowerCase().includes(q),
    );
  }

  const ordenar = String(args.ordenar ?? "vencimento_desc");
  if (ordenar === "vencimento_asc") {
    filtered = [...filtered].sort((a, b) => new Date(a.transaction.dueDate).getTime() - new Date(b.transaction.dueDate).getTime());
  } else {
    filtered = [...filtered].sort((a, b) => new Date(b.transaction.dueDate).getTime() - new Date(a.transaction.dueDate).getTime());
  }

  return { rows: filtered, todayISO };
}

function formatAuditOrigin(actorType: string | null | undefined): string {
  switch ((actorType ?? "").toLowerCase()) {
    case "mcp":
      return "via Muse";
    case "ui":
      return "interface";
    case "webhook":
      return "webhook";
    default:
      return "sistema";
  }
}

function formatAuditEntryMcp(
  log: typeof financialAuditLogsTable.$inferSelect,
  userName?: string | null,
) {
  const origem = formatAuditOrigin(log.actorType);
  const ator = userName || (log.actorLabel && log.actorLabel !== "muse" ? log.actorLabel : null) || log.actorLabel || "sistema";
  return {
    id: log.id,
    quando: formatTimestampSaoPaulo(log.createdAt),
    ator,
    usuario_id: log.userId ?? null,
    ator_tipo: log.actorType,
    origem,
    ator_exibicao: `${ator} (${origem})`,
    ferramenta: log.toolName ?? null,
    acao: log.action,
    entidade_tipo: log.entityType,
    entidade_id: log.entityId ?? log.transactionId ?? null,
    idempotency_key: log.idempotencyKey ?? null,
    parametros: log.paramsJson ?? null,
    antes: log.beforeJson ?? null,
    depois: log.afterJson ?? null,
  };
}

function formatEnrichedAccountMcp(
  acc: {
    id: string;
    name: string;
    type: string;
    color: string;
    initialBalance: number;
    currentBalance: number;
    isDefault: boolean;
    isActive: boolean;
  },
  settings: {
    emergencyReserveTarget: number;
    emergencyReserveCurrent?: number | null;
    emergencyReserveAccountId?: string | null;
    emergencyReserveConfigured?: boolean | null;
  },
  reserveSummary: ReturnType<typeof calculateReserveSummary>,
) {
  const isLinkedReserve = Boolean(
    settings.emergencyReserveAccountId && settings.emergencyReserveAccountId === acc.id,
  );
  const reservedOnAccCents = isLinkedReserve ? Math.max(0, settings.emergencyReserveCurrent ?? 0) : 0;
  const saldoLivreAccCents = acc.currentBalance - reservedOnAccCents;

  return {
    ...formatAccountMcp(acc),
    status: acc.isActive ? "ativa" : "inativa",
    saldo_livre: moneyFields(saldoLivreAccCents),
    reserva_vinculada: {
      vinculada: isLinkedReserve,
      valor_em_reserva: moneyFields(reservedOnAccCents),
      ...(isLinkedReserve
        ? {
            configurada: reserveSummary.configurada,
            meta: reserveSummary.meta,
            percentual: reserveSummary.percentual,
            faltando: reserveSummary.faltando,
          }
        : {}),
    },
  };
}

export function buildAccountsListingSnapshot(input: {
  allAccounts: Array<{
    id: string;
    name: string;
    type: string;
    color: string;
    initialBalance: number;
    currentBalance: number;
    isDefault: boolean;
    isActive: boolean;
  }>;
  settings?: {
    emergencyReserveTarget: number;
    emergencyReserveCurrent?: number | null;
    emergencyReserveAccountId?: string | null;
    emergencyReserveConfigured?: boolean | null;
  } | null;
  transactions: Array<{ id: string; accountId: string | null; status: string }>;
  includeInactive?: boolean;
}) {
  const activeAccounts = input.allAccounts.filter((a) => a.isActive);
  const displayedAccounts = input.includeInactive ? input.allAccounts : activeAccounts;
  const settings = input.settings ?? {
    emergencyReserveTarget: 0,
    emergencyReserveCurrent: 0,
    emergencyReserveAccountId: null,
    emergencyReserveConfigured: false,
  };

  const totalCashCents = activeAccounts.reduce((s, a) => s + a.currentBalance, 0);
  const linkedReserveAcc = settings.emergencyReserveAccountId
    ? activeAccounts.find((a) => a.id === settings.emergencyReserveAccountId) ?? null
    : null;

  const reserveSummary = calculateReserveSummary({
    totalCashCents,
    reserveTargetCents: settings.emergencyReserveTarget,
    reserveCurrentCents: settings.emergencyReserveCurrent ?? 0,
    configured: Boolean(settings.emergencyReserveConfigured),
    linkedAccount: linkedReserveAcc ? { id: linkedReserveAcc.id, nome: linkedReserveAcc.name } : null,
  });

  const activeIds = new Set(activeAccounts.map((a) => a.id));
  const orphans = input.transactions.filter(
    (t) => t.status !== "cancelled" && t.status !== "abonado" && (!t.accountId || !activeIds.has(t.accountId)),
  );
  const orphansPaid = orphans.filter((t) => t.status === "paid");

  return {
    contas: displayedAccounts.map((acc) => formatEnrichedAccountMcp(acc, settings, reserveSummary)),
    saldo_total: reserveSummary.saldo_total,
    saldo_livre: reserveSummary.saldo_livre,
    valor_em_reserva: reserveSummary.valor_em_reserva,
    resumo: {
      quantidade_contas: activeAccounts.length,
      quantidade_exibidas: displayedAccounts.length,
      saldo_total: reserveSummary.saldo_total,
      saldo_livre: reserveSummary.saldo_livre,
      valor_em_reserva: reserveSummary.valor_em_reserva,
      reserva_configurada: reserveSummary.configurada,
      conta_reserva: reserveSummary.conta_vinculada,
    },
    alerta_conta_nao_cadastrada:
      orphans.length > 0
        ? {
            existe_alerta: true,
            nome_exibido_ui: "Conta Geral",
            total_lancamentos: orphans.length,
            liquidados: orphansPaid.length,
            pendentes: orphans.length - orphansPaid.length,
            mensagem: `Existem ${orphans.length} lançamento(s) sem conta bancária válida (${orphansPaid.length} já liquidados). Isso causa divergência entre saldo bancário e DRE.`,
          }
        : { existe_alerta: false, total_lancamentos: 0, liquidados: 0, pendentes: 0 },
  };
}

async function loadAccountsListingMcp(workspaceId: string, includeInactive: boolean) {
  const [allAccounts, settingsList, txs] = await Promise.all([
    db
      .select()
      .from(financialAccountsTable)
      .where(eq(financialAccountsTable.workspaceId, workspaceId))
      .orderBy(desc(financialAccountsTable.isActive), desc(financialAccountsTable.isDefault), financialAccountsTable.name),
    db.select().from(financialSettingsTable).where(eq(financialSettingsTable.workspaceId, workspaceId)).limit(1),
    db
      .select({ id: financialTransactionsTable.id, accountId: financialTransactionsTable.accountId, status: financialTransactionsTable.status })
      .from(financialTransactionsTable)
      .where(and(eq(financialTransactionsTable.workspaceId, workspaceId), isNull(financialTransactionsTable.deletedAt))),
  ]);

  return buildAccountsListingSnapshot({
    allAccounts,
    settings: settingsList[0] ?? null,
    transactions: txs,
    includeInactive,
  });
}

export const READ_TOOLS: McpToolDefinition[] = [
  // 1. financeiro_resumo_mes
  {
    name: "financeiro_resumo_mes",
    description:
      "Retorna o resumo executivo do mês (caixa por conta + total, reserva de emergência, resultado do mês com DAS, previsão de recebimentos, contas em atraso apenas a receber, contas a pagar do mês, MRR, clientes ativos, ticket médio, contratado futuro e DAS estimado).",
    requiredScope: "financeiro:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        mes: { type: "string", description: "Mês no formato YYYY-MM (padrão: mês atual)." },
      },
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const period = parseMonthParam(args.mes as string | undefined);
      const todayISO = todaySaoPauloISO();

      const [transactions, accounts, settingsList, clients, sales, saleItems, saleModules, dre] = await Promise.all([
        db
          .select()
          .from(financialTransactionsTable)
          .where(and(eq(financialTransactionsTable.workspaceId, wsId), isNull(financialTransactionsTable.deletedAt))),
        db
          .select()
          .from(financialAccountsTable)
          .where(and(eq(financialAccountsTable.workspaceId, wsId), eq(financialAccountsTable.isActive, true))),
        db.select().from(financialSettingsTable).where(eq(financialSettingsTable.workspaceId, wsId)).limit(1),
        db.select().from(clientsTable).where(eq(clientsTable.workspaceId, wsId)),
        db.select().from(clientSalesTable).where(eq(clientSalesTable.workspaceId, wsId)),
        db.select().from(saleItemsTable).where(and(eq(saleItemsTable.workspaceId, wsId), eq(saleItemsTable.kind, "subscription"))),
        db.select().from(saleModulesTable).where(eq(saleModulesTable.workspaceId, wsId)),
        getMonthlyDre(wsId, period.year, period.month, "caixa"),
      ]);

      const settings = settingsList[0] ?? {
        taxRatePercent: 600,
        emergencyReserveTarget: 0,
        emergencyReserveCurrent: 0,
        emergencyReserveAccountId: null,
        emergencyReserveConfigured: false,
      };
      const totalCashCents = accounts.reduce((s, a) => s + a.currentBalance, 0);
      const linkedReserveAcc = settings.emergencyReserveAccountId
        ? accounts.find((a) => a.id === settings.emergencyReserveAccountId) ?? null
        : null;
      const reserveSummary = calculateReserveSummary({
        totalCashCents,
        reserveTargetCents: settings.emergencyReserveTarget,
        reserveCurrentCents: settings.emergencyReserveCurrent ?? 0,
        configured: Boolean(settings.emergencyReserveConfigured),
        linkedAccount: linkedReserveAcc ? { id: linkedReserveAcc.id, nome: linkedReserveAcc.name } : null,
      });

      const monthTxs = transactions.filter((t) => {
        const d = formatDateISO(t.dueDate);
        return Boolean(d && d >= period.startDateISO && d <= period.endDateISO);
      });

      const nonBillableClientIds = new Set(
        clients.filter((c) => isNonBillableClientType(c.clientType)).map((c) => c.id),
      );
      const clientBase = summarizeClientsByType(clients);

      const forecast = calculateReceivablesForecast({
        transactions,
        periodStartISO: period.startDateISO,
        periodEndISO: period.endDateISO,
        todayISO,
        nonBillableClientIds,
      });

      // Overdue payables (separate, excludes non-operational adjustments/reserve transfers)
      const overduePayTxs = transactions.filter((t) => {
        if (t.type !== "outflow" || t.status !== "pending" || isNonOperationalTransaction(t)) return false;
        const d = formatDateISO(t.dueDate);
        return Boolean(d && d < todayISO);
      });
      const overduePayCents = overduePayTxs.reduce((s, t) => s + t.amount, 0);

      const contasPagarMesTxs = monthTxs.filter((t) => t.type === "outflow" && t.status === "pending" && !isNonOperationalTransaction(t));
      const contasPagarMesCents = contasPagarMesTxs.reduce((s, t) => s + t.amount, 0);

      // Active MRR (excludes cancelled/inactive clients, non-billable/beta_tester clients AND abonado monthly fees)
      const now = new Date();
      const mrrCalc = calculateActiveMrr({
        clients,
        sales,
        saleItems,
        saleModules,
        transactions,
        periodKey: period.key,
        now,
      });
      const mrrCents = mrrCalc.mrrCents;
      const ticketMedioCents = mrrCalc.averageTicketCents;

      return {
        mes: period.key,
        caixa: {
          total: reserveSummary.saldo_total,
          saldo_total: reserveSummary.saldo_total,
          saldo_livre: reserveSummary.saldo_livre,
          valor_em_reserva: reserveSummary.valor_em_reserva,
          contas: accounts.map(formatAccountMcp),
        },
        reserva_emergencia: {
          configurada: reserveSummary.configurada,
          atual: reserveSummary.valor_atual,
          valor_atual: reserveSummary.valor_atual,
          valor_em_reserva: reserveSummary.valor_em_reserva,
          meta: reserveSummary.meta,
          percentual: reserveSummary.percentual,
          faltando: reserveSummary.faltando,
          excedente: reserveSummary.excedente,
          abaixo_meta: reserveSummary.abaixo_meta,
          atingida: reserveSummary.atingida,
          saldo_livre: reserveSummary.saldo_livre,
          saldo_total: reserveSummary.saldo_total,
          conta_vinculada: reserveSummary.conta_vinculada,
        },
        resultado_mes: {
          regime: dre.regime,
          receita_bruta: moneyFields(dre.grossRevenue),
          das_provisionado: moneyFields(dre.taxDeductions),
          receita_liquida: moneyFields(dre.netRevenue),
          despesas_totais: moneyFields(dre.totalCOGS + dre.totalOperatingExpenses + dre.partnerWithdrawals),
          lucro_liquido: moneyFields(dre.netProfit),
          margem_liquida_percentual: dre.netMarginPercent,
        },
        previsao_recebimentos_mes: {
          ...moneyFields(forecast.previsaoMesCents),
          quantidade_faturas: forecast.previsaoMesCount,
          quantidade_clientes: forecast.previsaoMesClientes,
        },
        contas_em_atraso_receber: {
          ...moneyFields(forecast.inadimplenciaCents),
          quantidade_faturas: forecast.inadimplenciaCount,
        },
        contas_em_atraso_pagar: {
          ...moneyFields(overduePayCents),
          quantidade_titulos: overduePayTxs.length,
        },
        contas_a_pagar_mes: {
          ...moneyFields(contasPagarMesCents),
          quantidade_titulos: contasPagarMesTxs.length,
        },
        mrr: moneyFields(mrrCents),
        abonos_mes: {
          ...moneyFields(forecast.abonadoMesCents),
          quantidade_faturas: forecast.abonadoMesCount,
        },
        clientes_ativos: clientBase.ativos_pagantes,
        clientes_ativos_pagantes: clientBase.ativos_pagantes,
        clientes_beta_testers: clientBase.beta_testers_ativos,
        clientes_nao_pagantes_ativos: clientBase.nao_pagantes_ativos,
        clientes_ativos_total: clientBase.ativos_total,
        base_clientes: clientBase,
        ticket_medio: moneyFields(ticketMedioCents),
        contratado_futuro: moneyFields(forecast.contratadoFuturoCents),
        das_estimado: {
          aliquota_percentual: Number((settings.taxRatePercent / 100).toFixed(2)),
          ...moneyFields(dre.taxDeductions),
        },
      };
    },
  },

  // 2. lancamentos_listar
  {
    name: "lancamentos_listar",
    description:
      "Lista lançamentos do Livro Caixa com filtros, ordenação, paginação e totais agregados do filtro (entradas, saídas, saldo).",
    requiredScope: "financeiro:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        tipo: { type: "string", enum: ["entrada", "saida"] },
        status: { type: "string", enum: ["pendente", "liquidado", "cancelado", "atrasado", "abonado"] },
        atrasados: { type: "boolean" },
        vencimento_de: { type: "string", description: "YYYY-MM-DD" },
        vencimento_ate: { type: "string", description: "YYYY-MM-DD" },
        cliente_id: { type: "string" },
        socio_id: { type: "string" },
        projeto: { type: "string", description: "Slug, nome ou UUID do projeto/produto" },
        conta_id: { type: "string", description: "UUID da conta ou 'conta_geral' para sem conta" },
        external_id: { type: "string", description: "Filtra por ID externo/legado exato" },
        natureza_lancamento: {
          type: "string",
          enum: ["operacional", "pro_labore", "ajuste_conciliacao", "transferencia_reserva", "todos"],
          description: "Filtra por natureza contábil (operacional, pro_labore, ajuste_conciliacao ou transferencia_reserva).",
        },
        busca: { type: "string" },
        incluir_excluidos: { type: "boolean", default: false },
        ordenar: { type: "string", enum: ["vencimento_asc", "vencimento_desc"], default: "vencimento_desc" },
        pagina: { type: "integer", minimum: 1, default: 1 },
        por_pagina: { type: "integer", minimum: 1, maximum: 100, default: 20 },
      },
    },
    async execute(args, ctx) {
      const { rows, todayISO } = await loadFilteredTransactions(ctx.principal.workspaceId, args);
      const formatted = rows.map((r) => formatTransactionListItemMcp(r, todayISO));

      const operationalRows = rows.filter((r) => !isNonOperationalTransaction(r.transaction));
      const entradasCents = operationalRows
        .filter((r) => r.transaction.type === "inflow" && r.transaction.status !== "cancelled" && !isAbonadoTransaction(r.transaction))
        .reduce((s, r) => s + r.transaction.amount, 0);
      const saidasCents = operationalRows
        .filter((r) => r.transaction.type === "outflow" && r.transaction.status !== "cancelled")
        .reduce((s, r) => s + r.transaction.amount, 0);
      const entradasPagasCents = operationalRows
        .filter((r) => r.transaction.type === "inflow" && r.transaction.status === "paid" && !isAbonadoTransaction(r.transaction))
        .reduce((s, r) => s + r.transaction.amount, 0);
      const saidasPagasCents = operationalRows
        .filter((r) => r.transaction.type === "outflow" && r.transaction.status === "paid")
        .reduce((s, r) => s + r.transaction.amount, 0);
      const abonadasCents = operationalRows
        .filter((r) => r.transaction.type === "inflow" && isAbonadoTransaction(r.transaction))
        .reduce((s, r) => s + r.transaction.amount, 0);
      const reconciliationRows = rows.filter((r) => r.transaction.entryKind === "reconciliation_adjustment");
      const reserveTransferRows = rows.filter((r) => r.transaction.entryKind === "reserve_transfer");

      const page = paginateList(formatted, args.pagina as number | undefined, args.por_pagina as number | undefined);
      return {
        itens: page.itens,
        paginacao: page.paginacao,
        totais_filtro: {
          entradas: moneyFields(entradasCents),
          saidas: moneyFields(saidasCents),
          saldo: moneyFields(entradasCents - saidasCents),
          realizado_entradas: moneyFields(entradasPagasCents),
          realizado_saidas: moneyFields(saidasPagasCents),
          realizado_saldo: moneyFields(entradasPagasCents - saidasPagasCents),
          abonadas: moneyFields(abonadasCents),
          ajustes_conciliacao_quantidade: reconciliationRows.length,
          transferencias_reserva_quantidade: reserveTransferRows.length,
        },
      };
    },
  },

  // 3. lancamento_obter
  {
    name: "lancamento_obter",
    description: "Obtém todos os detalhes de um lançamento específico e seu histórico completo de auditoria.",
    requiredScope: "financeiro:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "UUID do lançamento" },
      },
      required: ["id"],
    },
    async execute(args, ctx) {
      const id = String(args.id ?? "");
      if (!isUuid(id)) throw new FinanceDomainError("validacao", "id deve ser um UUID válido.");
      const wsId = ctx.principal.workspaceId;

      const [row] = await db
        .select({
          transaction: financialTransactionsTable,
          categoryName: financialCategoriesTable.name,
          clientName: clientsTable.name,
          projectName: projectsTable.name,
          accountName: financialAccountsTable.name,
          partnerName: usersTable.name,
        })
        .from(financialTransactionsTable)
        .leftJoin(financialCategoriesTable, eq(financialTransactionsTable.categoryId, financialCategoriesTable.id))
        .leftJoin(clientsTable, eq(financialTransactionsTable.clientId, clientsTable.id))
        .leftJoin(projectsTable, eq(financialTransactionsTable.projectId, projectsTable.id))
        .leftJoin(financialAccountsTable, eq(financialTransactionsTable.accountId, financialAccountsTable.id))
        .leftJoin(usersTable, eq(financialTransactionsTable.partnerId, usersTable.id))
        .where(and(eq(financialTransactionsTable.id, id), eq(financialTransactionsTable.workspaceId, wsId)))
        .limit(1);

      if (!row) throw new FinanceDomainError("nao_encontrado", `Lançamento não encontrado: ${id}`);

      const logs = await db
        .select({
          log: financialAuditLogsTable,
          userName: usersTable.name,
        })
        .from(financialAuditLogsTable)
        .leftJoin(usersTable, eq(financialAuditLogsTable.userId, usersTable.id))
        .where(and(eq(financialAuditLogsTable.workspaceId, wsId), eq(financialAuditLogsTable.transactionId, id)))
        .orderBy(desc(financialAuditLogsTable.createdAt))
        .limit(50);

      return {
        lancamento: formatTransactionMcp(row, todaySaoPauloISO()),
        auditoria: logs.map(({ log, userName }) => formatAuditEntryMcp(log, userName)),
      };
    },
  },

  // 4. contas_receber_vencidas
  {
    name: "contas_receber_vencidas",
    description:
      "Lista contas a receber vencidas agrupadas por cliente, indicando total vencido, dias de atraso, autorização de WhatsApp e se a régua está pausada.",
    requiredScope: "financeiro:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        dias_minimo_atraso: { type: "integer", minimum: 0, default: 0 },
        cliente_id: { type: "string" },
      },
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const minDays = Math.max(0, Number(args.dias_minimo_atraso ?? 0) || 0);
      const filterClientId = args.cliente_id ? String(args.cliente_id) : null;
      const todayISO = todaySaoPauloISO();

      const [rows, clients] = await Promise.all([
        db
          .select()
          .from(financialTransactionsTable)
          .where(
            and(
              eq(financialTransactionsTable.workspaceId, wsId),
              eq(financialTransactionsTable.type, "inflow"),
              eq(financialTransactionsTable.status, "pending"),
              isNull(financialTransactionsTable.deletedAt),
            ),
          ),
        db.select().from(clientsTable).where(eq(clientsTable.workspaceId, wsId)),
      ]);

      const clientMap = new Map(clients.map((c) => [c.id, c]));
      const grouped = new Map<string, { cliente: any; totalCents: number; maiorAtraso: number; faturas: any[] }>();

      for (const tx of rows) {
        if (filterClientId && tx.clientId !== filterClientId) continue;
        const client = tx.clientId ? clientMap.get(tx.clientId) : null;
        if (client && isNonBillableClientType(client.clientType)) continue;
        const overdue = computeOverdueInfo(tx, todayISO);
        if (!overdue.atrasado || overdue.dias_atraso < minDays) continue;

        const key = tx.clientId ?? "sem_cliente";
        const entry = grouped.get(key) ?? {
          cliente: client
            ? {
                id: client.id,
                nome: client.name,
                whatsapp: client.phone ?? null,
                email: client.email ?? null,
                status: client.status,
                autoriza_whatsapp: Boolean(client.whatsappOptIn),
              }
            : { id: null, nome: "Sem cliente vinculado", whatsapp: null, email: null, status: "active", autoriza_whatsapp: false },
          totalCents: 0,
          maiorAtraso: 0,
          faturas: [],
        };

        const podeCobrar = Boolean(
          client && client.status === "active" && client.whatsappOptIn && client.phone?.replace(/\D/g, "") && !tx.pauseBilling,
        );

        entry.totalCents += tx.amount;
        entry.maiorAtraso = Math.max(entry.maiorAtraso, overdue.dias_atraso);
        entry.faturas.push({
          id: tx.id,
          descricao: tx.description,
          ...moneyFields(tx.amount),
          vencimento: formatDateISO(tx.dueDate),
          dias_atraso: overdue.dias_atraso,
          regua_pausada: Boolean(tx.pauseBilling),
          pode_cobrar_whatsapp: podeCobrar,
          motivo_bloqueio_cobranca: podeCobrar
            ? null
            : !client
              ? "Sem cliente vinculado"
              : client.status !== "active"
                ? "Cliente inativo"
                : !client.whatsappOptIn
                  ? "WhatsApp não autorizado"
                  : !client.phone?.replace(/\D/g, "")
                    ? "Sem telefone WhatsApp cadastrado"
                    : tx.pauseBilling
                      ? "Régua de cobrança pausada nesta parcela"
                      : null,
        });
        grouped.set(key, entry);
      }

      const clientesList = Array.from(grouped.values())
        .sort((a, b) => b.totalCents - a.totalCents)
        .map((g) => ({
          cliente: g.cliente,
          total_vencido: moneyFields(g.totalCents),
          quantidade_faturas: g.faturas.length,
          maior_atraso_dias: g.maiorAtraso,
          faturas: g.faturas.sort((a, b) => a.vencimento.localeCompare(b.vencimento)),
        }));

      const totalGeralCents = clientesList.reduce((s, c) => s + c.total_vencido.valor_centavos, 0);
      const totalFaturas = clientesList.reduce((s, c) => s + c.quantidade_faturas, 0);

      return {
        data_referencia: todayISO,
        total_vencido: moneyFields(totalGeralCents),
        total_faturas: totalFaturas,
        total_clientes: clientesList.length,
        clientes: clientesList,
      };
    },
  },

  // 5. contas_pagar_proximas
  {
    name: "contas_pagar_proximas",
    description: "Retorna saídas pendentes vencidas e vencendo nos próximos N dias (padrão 30), agrupadas.",
    requiredScope: "financeiro:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        dias: { type: "integer", minimum: 1, maximum: 365, default: 30 },
      },
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const days = Math.min(365, Math.max(1, Number(args.dias ?? 30) || 30));
      const todayISO = todaySaoPauloISO();
      const limitDate = new Date(Date.parse(`${todayISO}T12:00:00Z`) + days * 24 * 60 * 60 * 1000);
      const limitISO = formatDateISO(limitDate)!;

      const { rows } = await loadFilteredTransactions(wsId, {
        tipo: "saida",
        status: "pendente",
        ordenar: "vencimento_asc",
      });

      const vencidas: any[] = [];
      const aVencer: any[] = [];
      for (const r of rows) {
        const dueISO = formatDateISO(r.transaction.dueDate) ?? "";
        if (dueISO > limitISO) continue;
        const formatted = formatTransactionMcp(r, todayISO);
        if (dueISO < todayISO) vencidas.push(formatted);
        else aVencer.push(formatted);
      }

      const vencidasCents = vencidas.reduce((s, t) => s + t.valor_centavos, 0);
      const aVencerCents = aVencer.reduce((s, t) => s + t.valor_centavos, 0);

      return {
        janela_dias: days,
        ate_data: limitISO,
        totais: {
          vencidas: { ...moneyFields(vencidasCents), quantidade: vencidas.length },
          a_vencer: { ...moneyFields(aVencerCents), quantidade: aVencer.length },
          total_periodo: { ...moneyFields(vencidasCents + aVencerCents), quantidade: vencidas.length + aVencer.length },
        },
        vencidas,
        a_vencer: aVencer,
      };
    },
  },

  // 6. clientes_listar
  {
    name: "clientes_listar",
    description:
      "Lista clientes com busca, filtro de status e tipo_cliente (normal, beta_tester, cortesia, interno, teste), paginação e resumo separando clientes ativos pagantes x beta testers.",
    requiredScope: "financeiro:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        busca: { type: "string" },
        status: { type: "string", enum: ["active", "inactive", "ativo", "inativo"] },
        tipo_cliente: { type: "string", enum: [...CLIENT_TYPES, "todos"] },
        pagina: { type: "integer", minimum: 1, default: 1 },
        por_pagina: { type: "integer", minimum: 1, maximum: 100, default: 20 },
      },
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const todayISO = todaySaoPauloISO();

      const [clients, projects, txs, sales, saleItems, saleModules] = await Promise.all([
        db.select().from(clientsTable).where(eq(clientsTable.workspaceId, wsId)).orderBy(clientsTable.name),
        db.select().from(projectsTable).where(eq(projectsTable.workspaceId, wsId)),
        db
          .select()
          .from(financialTransactionsTable)
          .where(and(eq(financialTransactionsTable.workspaceId, wsId), eq(financialTransactionsTable.type, "inflow"), isNull(financialTransactionsTable.deletedAt))),
        db.select().from(clientSalesTable).where(eq(clientSalesTable.workspaceId, wsId)),
        db.select().from(saleItemsTable).where(eq(saleItemsTable.workspaceId, wsId)),
        db.select().from(saleModulesTable).where(eq(saleModulesTable.workspaceId, wsId)),
      ]);

      const projMap = new Map(projects.map((p) => [p.id, p]));
      const clientById = new Map(clients.map((c) => [c.id, c]));
      let filtered = clients;

      if (args.status) {
        const s = String(args.status).toLowerCase();
        const mapped = s === "ativo" ? "active" : s === "inativo" ? "inactive" : s;
        filtered = filtered.filter((c) => c.status === mapped);
      }
      if (args.tipo_cliente && String(args.tipo_cliente).toLowerCase() !== "todos") {
        const targetType = normalizeClientType(args.tipo_cliente);
        filtered = filtered.filter((c) => (c.clientType ?? "normal") === targetType);
      }
      if (args.busca) {
        const q = String(args.busca).trim().toLowerCase();
        filtered = filtered.filter(
          (c) =>
            c.name.toLowerCase().includes(q) ||
            (c.document ?? "").toLowerCase().includes(q) ||
            (c.email ?? "").toLowerCase().includes(q) ||
            (c.phone ?? "").toLowerCase().includes(q),
        );
      }

      const items = filtered.map((c) => {
        const clientType = c.clientType ?? "normal";
        const isNonBillable = isNonBillableClientType(clientType);
        const cTxs = txs.filter((t) => t.clientId === c.id);
        const faturadoCents = isNonBillable
          ? 0
          : cTxs.filter((t) => t.status === "paid" && !isAbonadoTransaction(t)).reduce((s, t) => s + t.amount, 0);
        const pending = isNonBillable ? [] : cTxs.filter((t) => t.status === "pending" && !isAbonadoTransaction(t));
        const vencidoCents = pending
          .filter((t) => (formatDateISO(t.dueDate) ?? "") < todayISO)
          .reduce((s, t) => s + t.amount, 0);
        const futuroCents = pending
          .filter((t) => (formatDateISO(t.dueDate) ?? "") >= todayISO)
          .reduce((s, t) => s + t.amount, 0);
        const nextDue = pending
          .filter((t) => (formatDateISO(t.dueDate) ?? "") >= todayISO)
          .sort((a, b) => new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime())[0];

        const cSales = c.status === "active" ? sales.filter((s) => s.clientId === c.id && s.status === "active") : [];
        const cSaleIds = new Set(cSales.map((s) => s.id));
        const cSubs = saleItems.filter((i) => cSaleIds.has(i.saleId) && i.kind === "subscription" && i.status === "active");
        let contractedRefCents = 0;
        let billableMrrCents = 0;
        for (const sub of cSubs) {
          const mods = saleModules
            .filter((m) => m.saleItemId === sub.id)
            .map((m) => ({ price: m.price, startDate: new Date(m.startDate), endDate: m.endDate ? new Date(m.endDate) : null }));
          const subAmt = subscriptionAmountAt(todayNoonUTC(), mods, sub.fixedAmount);
          contractedRefCents += subAmt;
          const saleRow = cSales.find((s) => s.id === sub.saleId);
          if (!isNonBillable && saleRow?.isBillable !== false && sub.isBillable !== false) {
            billableMrrCents += subAmt;
          }
        }

        const proj = c.projectId ? projMap.get(c.projectId) : null;
        const referrer = c.indicadoPorClienteId ? clientById.get(c.indicadoPorClienteId) : null;
        return {
          id: c.id,
          nome: c.name,
          cpf_cnpj: c.document ?? null,
          email: c.email ?? null,
          whatsapp: c.phone ?? null,
          status: c.status,
          tipo_cliente: clientType,
          cobravel: !isNonBillable,
          data_conversao: formatDateISO(c.convertedToNormalAt),
          autoriza_whatsapp: Boolean(c.whatsappOptIn),
          indicado_por_cliente_id: c.indicadoPorClienteId ?? null,
          indicado_por: referrer ? { id: referrer.id, nome: referrer.name } : null,
          produto: proj ? { id: proj.id, nome: proj.name, slug: normalizeSlug(proj.name) } : null,
          mrr: moneyFields(billableMrrCents),
          ...(isNonBillable && contractedRefCents > 0 ? { valor_referencia_contrato: moneyFields(contractedRefCents) } : {}),
          total_faturado: moneyFields(faturadoCents),
          em_aberto_vencido: moneyFields(vencidoCents),
          em_aberto_futuro: moneyFields(futuroCents),
          proximo_vencimento: nextDue ? formatDateISO(nextDue.dueDate) : null,
        };
      });

      const paginated = paginateList(items, args.pagina as number | undefined, args.por_pagina as number | undefined);
      return {
        ...paginated,
        resumo: summarizeClientsByType(clients),
        resumo_filtro: summarizeClientsByType(filtered),
      };
    },
  },

  // 7. cliente_obter
  {
    name: "cliente_obter",
    description:
      "Retorna a ficha completa de um cliente com contratos, MRR, total faturado, em aberto VENCIDO e FUTURO separados, próximo vencimento, histórico de pagamentos e programa de indicações (quem indicou, clientes indicados e abonos pendentes/aplicados).",
    requiredScope: "financeiro:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "UUID do cliente" },
      },
      required: ["id"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const client = await verifyClientExists(wsId, String(args.id ?? ""));
      const todayISO = todaySaoPauloISO();

      const [txs, sales, legacyContracts, projects, users, relatedIndicacoes, allClients] = await Promise.all([
        db
          .select()
          .from(financialTransactionsTable)
          .where(
            and(
              eq(financialTransactionsTable.workspaceId, wsId),
              eq(financialTransactionsTable.clientId, client.id),
              eq(financialTransactionsTable.type, "inflow"),
              isNull(financialTransactionsTable.deletedAt),
            ),
          )
          .orderBy(desc(financialTransactionsTable.dueDate)),
        db.select().from(clientSalesTable).where(and(eq(clientSalesTable.workspaceId, wsId), eq(clientSalesTable.clientId, client.id))),
        db.select().from(clientContractsTable).where(and(eq(clientContractsTable.workspaceId, wsId), eq(clientContractsTable.clientId, client.id))),
        db.select().from(projectsTable).where(eq(projectsTable.workspaceId, wsId)),
        db.select({ id: usersTable.id, name: usersTable.name }).from(usersTable),
        db
          .select()
          .from(indicacoesTable)
          .where(
            and(
              eq(indicacoesTable.workspaceId, wsId),
              or(
                eq(indicacoesTable.clienteIndicadorId, client.id),
                eq(indicacoesTable.clienteIndicadoId, client.id),
              ),
            ),
          )
          .orderBy(desc(indicacoesTable.createdAt)),
        db
          .select({ id: clientsTable.id, name: clientsTable.name, status: clientsTable.status })
          .from(clientsTable)
          .where(eq(clientsTable.workspaceId, wsId)),
      ]);

      const saleIds = sales.map((s) => s.id);
      const saleItems = saleIds.length
        ? await db.select().from(saleItemsTable).where(inArray(saleItemsTable.saleId, saleIds))
        : [];
      const entityAuditIds = Array.from(
        new Set([client.id, ...saleIds, ...saleItems.map((si) => si.id), ...legacyContracts.map((lc) => lc.id)]),
      );
      const clientAuditLogs = await db
        .select({
          log: financialAuditLogsTable,
          userName: usersTable.name,
        })
        .from(financialAuditLogsTable)
        .leftJoin(usersTable, eq(financialAuditLogsTable.userId, usersTable.id))
        .where(
          and(
            eq(financialAuditLogsTable.workspaceId, wsId),
            inArray(financialAuditLogsTable.entityId, entityAuditIds),
          ),
        )
        .orderBy(desc(financialAuditLogsTable.createdAt))
        .limit(50);
      const saleModules = saleIds.length
        ? await db
            .select({
              row: saleModulesTable,
              name: saasModulesTable.name,
            })
            .from(saleModulesTable)
            .innerJoin(saasModulesTable, eq(saleModulesTable.moduleId, saasModulesTable.id))
            .where(inArray(saleModulesTable.saleItemId, saleItems.map((i) => i.id)))
        : [];

      const proj = client.projectId ? projects.find((p) => p.id === client.projectId) : null;
      const resp = client.responsibleUserId ? users.find((u) => u.id === client.responsibleUserId) : null;
      const clientMap = new Map(allClients.map((c) => [c.id, c]));
      const txMap = new Map(txs.map((t) => [t.id, t]));

      const clientType = client.clientType ?? "normal";
      const isNonBillable = isNonBillableClientType(clientType);
      const paidTxs = txs.filter((t) => t.status === "paid" && !isAbonadoTransaction(t));
      const pendingTxs = isNonBillable ? [] : txs.filter((t) => t.status === "pending" && !isAbonadoTransaction(t));
      const abonadoTxs = txs.filter((t) => isAbonadoTransaction(t));
      const overdueTxs = pendingTxs.filter((t) => (formatDateISO(t.dueDate) ?? "") < todayISO);
      const futureTxs = pendingTxs.filter((t) => (formatDateISO(t.dueDate) ?? "") >= todayISO);
      const nextDue = [...futureTxs].sort((a, b) => new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime())[0];

      let mrrCents = 0;
      let referenceMrrCents = 0;
      const contratos = sales.map((sale) => {
        const saleBillable = !isNonBillable && sale.isBillable !== false;
        const items = saleItems.filter((i) => i.saleId === sale.id).map((item) => {
          const mods = saleModules.filter((m) => m.row.saleItemId === item.id);
          const windows = mods.map((m) => ({
            price: m.row.price,
            startDate: new Date(m.row.startDate),
            endDate: m.row.endDate ? new Date(m.row.endDate) : null,
          }));
          const monthly = item.kind === "subscription" ? subscriptionAmountAt(todayNoonUTC(), windows, item.fixedAmount) : 0;
          const itemBillable = saleBillable && item.isBillable !== false;
          if (client.status === "active" && sale.status === "active" && item.status === "active") {
            referenceMrrCents += monthly;
            if (itemBillable) mrrCents += monthly;
          }
          return {
            id: item.id,
            tipo: item.kind,
            rotulo: item.label,
            status: item.status,
            cobravel: itemBillable,
            valor_mensal: moneyFields(monthly),
            valor_setup: moneyFields(item.totalAmount),
            dia_vencimento: item.billingDay,
            inicio: formatDateISO(item.startDate ?? item.firstDueDate),
            termino: formatDateISO(item.endDate),
            modulos: mods.map((m) => ({ id: m.row.moduleId, nome: m.name, preco: moneyFields(m.row.price) })),
          };
        });
        return {
          id: sale.id,
          origem: "venda",
          titulo: sale.title,
          status: sale.status,
          cobravel: saleBillable,
          itens: items,
        };
      });

      for (const lc of legacyContracts) {
        if (client.status === "active" && lc.status === "active") {
          referenceMrrCents += lc.monthlyAmount;
          if (!isNonBillable && mrrCents === 0) mrrCents += lc.monthlyAmount;
        }
        contratos.push({
          id: lc.id,
          origem: "contrato_legado",
          titulo: `Contrato ${projects.find((p) => p.id === lc.projectId)?.name ?? ""}`.trim(),
          status: lc.status,
          cobravel: !isNonBillable,
          itens: [
            {
              id: lc.id,
              tipo: "subscription",
              rotulo: "Mensalidade",
              status: lc.status,
              cobravel: !isNonBillable,
              valor_mensal: moneyFields(lc.monthlyAmount),
              valor_setup: moneyFields(0),
              dia_vencimento: lc.billingDay,
              inicio: formatDateISO(lc.contractStartDate),
              termino: formatDateISO(lc.contractEndDate),
              modulos: [],
            },
          ],
        });
      }

      // Build referral view: who referred this client, who they referred, and pending/applied abonos
      const receivedInd =
        relatedIndicacoes.find((i) => i.clienteIndicadoId === client.id && i.status !== "cancelada") ??
        relatedIndicacoes.find((i) => i.clienteIndicadoId === client.id) ??
        null;
      const referrerId = receivedInd?.clienteIndicadorId ?? client.indicadoPorClienteId ?? null;
      const referrerObj = referrerId ? clientMap.get(referrerId) ?? null : null;

      const madeInds = relatedIndicacoes.filter((i) => i.clienteIndicadorId === client.id);
      const formatMade = (ind: typeof indicacoesTable.$inferSelect) => {
        const indicated = clientMap.get(ind.clienteIndicadoId);
        const abTx = ind.lancamentoAbonadoId ? txMap.get(ind.lancamentoAbonadoId) ?? null : null;
        return {
          indicacao_id: ind.id,
          cliente_indicado: indicated
            ? { id: indicated.id, nome: indicated.name, status: indicated.status }
            : { id: ind.clienteIndicadoId, nome: null, status: null },
          venda_indicado_id: ind.vendaIndicadoId ?? null,
          status: ind.status,
          valor_abono: ind.valorAbonoCentavos != null ? moneyFields(ind.valorAbonoCentavos) : null,
          valor_abono_centavos: ind.valorAbonoCentavos ?? null,
          primeiro_pagamento_em: formatTimestampSaoPaulo(ind.primeiroPagamentoEm),
          abono_aplicado_em: formatTimestampSaoPaulo(ind.abonoAplicadoEm),
          mensalidade_abonada: abTx
            ? {
                id: abTx.id,
                descricao: abTx.description,
                vencimento: formatDateISO(abTx.dueDate),
                competencia: abTx.referenceMonth ?? null,
                ...moneyFields(abTx.amount),
                status: "abonado",
                motivo_abono: abTx.motivoAbono ?? null,
                regua_whatsapp_pausada: Boolean(abTx.pauseBilling),
              }
            : null,
          motivo_cancelamento: ind.motivoCancelamento ?? null,
          criado_em: formatTimestampSaoPaulo(ind.createdAt),
        };
      };

      const clientesIndicados = madeInds.map(formatMade);
      const abonosPendentes = clientesIndicados.filter((i) => i.status === "abono_gerado");
      const abonosAplicados = clientesIndicados.filter((i) => i.status === "abono_aplicado");

      return {
        ficha: {
          id: client.id,
          nome: client.name,
          cpf_cnpj: client.document ?? null,
          email: client.email ?? null,
          whatsapp: client.phone ?? null,
          responsavel: resp ? { id: resp.id, nome: resp.name } : null,
          produto: proj ? { id: proj.id, nome: proj.name, slug: normalizeSlug(proj.name) } : null,
          status: client.status,
          tipo_cliente: clientType,
          cobravel: !isNonBillable,
          data_conversao: formatDateISO(client.convertedToNormalAt),
          convertido_para_normal_em: formatTimestampSaoPaulo(client.convertedToNormalAt),
          autoriza_whatsapp: Boolean(client.whatsappOptIn),
          indicado_por_cliente_id: referrerId,
          indicado_por: referrerObj ? { id: referrerObj.id, nome: referrerObj.name, status: referrerObj.status } : null,
          observacoes: client.notes ?? null,
        },
        indicacoes: {
          indicado_por: referrerObj
            ? {
                id: referrerObj.id,
                nome: referrerObj.name,
                status_cliente: referrerObj.status,
                indicacao_id: receivedInd?.id ?? null,
                status_indicacao: receivedInd?.status ?? null,
                primeiro_pagamento_em: formatTimestampSaoPaulo(receivedInd?.primeiroPagamentoEm),
              }
            : null,
          clientes_indicados: clientesIndicados,
          abonos_pendentes: abonosPendentes,
          abonos_aplicados: abonosAplicados,
          resumo: {
            total_indicacoes_feitas: clientesIndicados.length,
            aguardando_primeiro_pagamento: clientesIndicados.filter((i) => i.status === "aguardando_primeiro_pagamento").length,
            abonos_pendentes_quantidade: abonosPendentes.length,
            abonos_pendentes_valor: moneyFields(abonosPendentes.reduce((s, i) => s + (i.valor_abono_centavos ?? 0), 0)),
            abonos_aplicados_quantidade: abonosAplicados.length,
            abonos_aplicados_valor: moneyFields(abonosAplicados.reduce((s, i) => s + (i.valor_abono_centavos ?? 0), 0)),
            canceladas: clientesIndicados.filter((i) => i.status === "cancelada").length,
          },
        },
        contratos,
        mrr: moneyFields(mrrCents),
        ...(isNonBillable && referenceMrrCents > 0 ? { valor_referencia_contrato: moneyFields(referenceMrrCents) } : {}),
        total_faturado: moneyFields(paidTxs.reduce((s, t) => s + t.amount, 0)),
        em_aberto_vencido: {
          ...moneyFields(overdueTxs.reduce((s, t) => s + t.amount, 0)),
          quantidade: overdueTxs.length,
        },
        em_aberto_futuro: {
          ...moneyFields(futureTxs.reduce((s, t) => s + t.amount, 0)),
          quantidade: futureTxs.length,
        },
        proximo_vencimento: nextDue
          ? { id: nextDue.id, data: formatDateISO(nextDue.dueDate), ...moneyFields(nextDue.amount), descricao: nextDue.description }
          : null,
        mensalidades_abonadas: abonadoTxs.map((t) => ({
          id: t.id,
          descricao: t.description,
          ...moneyFields(t.amount),
          vencimento: formatDateISO(t.dueDate),
          competencia: t.referenceMonth ?? null,
          indicacao_id: t.indicacaoId ?? null,
          motivo_abono: t.motivoAbono ?? null,
          abonado_em: formatTimestampSaoPaulo(t.abonadoEm),
          regua_whatsapp_pausada: Boolean(t.pauseBilling),
        })),
        historico_pagamentos: paidTxs.slice(0, 15).map((t) => ({
          id: t.id,
          descricao: t.description,
          ...moneyFields(t.amount),
          vencimento: formatDateISO(t.dueDate),
          pago_em: formatTimestampSaoPaulo(t.paidAt),
        })),
        historico_alteracoes: clientAuditLogs.map(({ log, userName }) => formatAuditEntryMcp(log, userName)),
      };
    },
  },

  // 8. contratos_listar
  {
    name: "contratos_listar",
    description:
      "Lista contratos (vendas/assinaturas e contratos legados) com valor mensal, dia de vencimento, início/fim, setup e contagem de parcelas pagas/pendentes/vencidas.",
    requiredScope: "financeiro:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        cliente_id: { type: "string" },
        status: { type: "string" },
        produto: { type: "string" },
        pagina: { type: "integer", minimum: 1, default: 1 },
        por_pagina: { type: "integer", minimum: 1, maximum: 100, default: 20 },
      },
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const todayISO = todaySaoPauloISO();
      const resolvedProj = args.produto ? await resolveProjectId(wsId, args.produto) : null;

      const [sales, items, mods, txs, clients, projects, contractAuditRows] = await Promise.all([
        db.select().from(clientSalesTable).where(eq(clientSalesTable.workspaceId, wsId)).orderBy(desc(clientSalesTable.createdAt)),
        db.select().from(saleItemsTable).where(eq(saleItemsTable.workspaceId, wsId)),
        db.select().from(saleModulesTable).where(eq(saleModulesTable.workspaceId, wsId)),
        db
          .select()
          .from(financialTransactionsTable)
          .where(and(eq(financialTransactionsTable.workspaceId, wsId), isNull(financialTransactionsTable.deletedAt))),
        db.select().from(clientsTable).where(eq(clientsTable.workspaceId, wsId)),
        db.select().from(projectsTable).where(eq(projectsTable.workspaceId, wsId)),
        db
          .select({
            log: financialAuditLogsTable,
            userName: usersTable.name,
          })
          .from(financialAuditLogsTable)
          .leftJoin(usersTable, eq(financialAuditLogsTable.userId, usersTable.id))
          .where(
            and(
              eq(financialAuditLogsTable.workspaceId, wsId),
              inArray(financialAuditLogsTable.entityType, ["sale", "sale_item", "client_contract"]),
            ),
          )
          .orderBy(desc(financialAuditLogsTable.createdAt))
          .limit(300),
      ]);

      const clientMap = new Map(clients.map((c) => [c.id, c]));
      const projMap = new Map(projects.map((p) => [p.id, p]));

      let filteredSales = sales;
      if (args.cliente_id) filteredSales = filteredSales.filter((s) => s.clientId === String(args.cliente_id));
      if (args.status) filteredSales = filteredSales.filter((s) => s.status === String(args.status));
      if (resolvedProj?.projectId) filteredSales = filteredSales.filter((s) => s.projectId === resolvedProj.projectId);

      const list = filteredSales.map((sale) => {
        const sItems = items.filter((i) => i.saleId === sale.id);
        const subItem = sItems.find((i) => i.kind === "subscription");
        const entryItem = sItems.find((i) => i.kind === "project");
        const subMods = subItem
          ? mods
              .filter((m) => m.saleItemId === subItem.id)
              .map((m) => ({ price: m.price, startDate: new Date(m.startDate), endDate: m.endDate ? new Date(m.endDate) : null }))
          : [];
        const monthlyCents = subItem ? subscriptionAmountAt(todayNoonUTC(), subMods, subItem.fixedAmount) : 0;

        const saleTxs = txs.filter((t) => t.saleId === sale.id);
        const pagas = saleTxs.filter((t) => t.status === "paid" && !isAbonadoTransaction(t));
        const pendentes = saleTxs.filter((t) => t.status === "pending" && !isAbonadoTransaction(t));
        const abonadas = saleTxs.filter((t) => isAbonadoTransaction(t));
        const vencidas = pendentes.filter((t) => (formatDateISO(t.dueDate) ?? "") < todayISO);

        const client = clientMap.get(sale.clientId);
        const proj = sale.projectId ? projMap.get(sale.projectId) : null;

        return {
          id: sale.id,
          subscription_item_id: subItem?.id ?? null,
          titulo: sale.title,
          status: sale.status,
          cliente: { id: sale.clientId, nome: client?.name ?? null },
          produto: proj ? { id: proj.id, nome: proj.name, slug: normalizeSlug(proj.name) } : null,
          valor_mensal: moneyFields(monthlyCents),
          dia_vencimento: subItem?.billingDay ?? null,
          inicio: formatDateISO(subItem?.startDate ?? entryItem?.firstDueDate),
          termino: formatDateISO(subItem?.endDate),
          setup: entryItem ? { ...moneyFields(entryItem.totalAmount), parcelas: entryItem.installmentsCount } : null,
          parcelas: {
            total: saleTxs.length,
            pagas: pagas.length,
            pendentes: pendentes.length,
            vencidas: vencidas.length,
            abonadas: abonadas.length,
            valor_pago: moneyFields(pagas.reduce((s, t) => s + t.amount, 0)),
            valor_pendente: moneyFields(pendentes.reduce((s, t) => s + t.amount, 0)),
            valor_vencido: moneyFields(vencidas.reduce((s, t) => s + t.amount, 0)),
            valor_abonado: moneyFields(abonadas.reduce((s, t) => s + t.amount, 0)),
          },
          historico_alteracoes: contractAuditRows
            .filter(({ log }) => log.entityId === sale.id || sItems.some((si) => si.id === log.entityId))
            .slice(0, 10)
            .map(({ log, userName }) => formatAuditEntryMcp(log, userName)),
        };
      });

      return paginateList(list, args.pagina as number | undefined, args.por_pagina as number | undefined);
    },
  },

  // 9. contas_bancarias_listar (alias legado compatível)
  {
    name: "contas_bancarias_listar",
    description:
      "Lista contas bancárias com saldo, saldo livre, reserva vinculada, status, marcação de principal e alerta de lançamentos em 'Conta Geral'.",
    requiredScope: "financeiro:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        incluir_inativas: { type: "boolean", default: false },
      },
    },
    async execute(args, ctx) {
      return loadAccountsListingMcp(ctx.principal.workspaceId, args.incluir_inativas === true);
    },
  },

  // 9b. contas_listar
  {
    name: "contas_listar",
    description:
      "Lista contas bancárias com saldo, saldo livre, reserva de emergência vinculada, status e resumo consolidado batendo com financeiro_resumo_mes.",
    requiredScope: "financeiro:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        incluir_inativas: { type: "boolean", default: false, description: "Incluir contas inativas/arquivadas." },
      },
    },
    async execute(args, ctx) {
      return loadAccountsListingMcp(ctx.principal.workspaceId, args.incluir_inativas === true);
    },
  },

  // 9c. conta_obter
  {
    name: "conta_obter",
    description:
      "Retorna os detalhes de uma conta bancária por UUID ou nome (ex.: 'Mercado Pago'), incluindo saldo, saldo livre, reserva vinculada, status e ajustes recentes.",
    requiredScope: "financeiro:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "UUID ou nome da conta bancária." },
        nome: { type: "string", description: "Nome ou slug da conta bancária (ex.: 'Mercado Pago')." },
        conta_id: { type: "string", description: "Alias de id (UUID ou nome da conta)." },
      },
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const rawLookup = String(args.id ?? args.conta_id ?? args.nome ?? "").trim();
      if (!rawLookup) {
        throw new FinanceDomainError(
          "validacao",
          "Informe 'id' ou 'nome' da conta bancária (ex.: { nome: \"Mercado Pago\" }).",
          { campo: "id" },
        );
      }

      const [allAccounts, settingsList, txs] = await Promise.all([
        db
          .select()
          .from(financialAccountsTable)
          .where(eq(financialAccountsTable.workspaceId, wsId))
          .orderBy(desc(financialAccountsTable.isActive), desc(financialAccountsTable.isDefault), financialAccountsTable.name),
        db.select().from(financialSettingsTable).where(eq(financialSettingsTable.workspaceId, wsId)).limit(1),
        db
          .select()
          .from(financialTransactionsTable)
          .where(and(eq(financialTransactionsTable.workspaceId, wsId), isNull(financialTransactionsTable.deletedAt)))
          .orderBy(desc(financialTransactionsTable.dueDate)),
      ]);

      const activeAccounts = allAccounts.filter((a) => a.isActive);
      const norm = normalizeSlug(rawLookup);

      const found =
        (isUuid(rawLookup) ? allAccounts.find((a) => a.id === rawLookup) : undefined) ??
        activeAccounts.find((a) => a.name.trim().toLowerCase() === rawLookup.toLowerCase()) ??
        activeAccounts.find((a) => normalizeSlug(a.name) === norm) ??
        activeAccounts.find((a) => normalizeSlug(a.name).includes(norm) || norm.includes(normalizeSlug(a.name))) ??
        allAccounts.find((a) => a.name.trim().toLowerCase() === rawLookup.toLowerCase() || normalizeSlug(a.name) === norm);

      if (!found) {
        throw new FinanceDomainError("nao_encontrado", `Conta bancária não encontrada: "${rawLookup}".`, {
          disponiveis: activeAccounts.map((a) => ({ id: a.id, nome: a.name, principal: a.isDefault })),
        });
      }

      const settings = settingsList[0] ?? {
        emergencyReserveTarget: 0,
        emergencyReserveCurrent: 0,
        emergencyReserveAccountId: null,
        emergencyReserveConfigured: false,
      };
      const totalCashCents = activeAccounts.reduce((s, a) => s + a.currentBalance, 0);
      const linkedAcc = settings.emergencyReserveAccountId
        ? activeAccounts.find((a) => a.id === settings.emergencyReserveAccountId) ?? null
        : null;
      const reserveSummary = calculateReserveSummary({
        totalCashCents,
        reserveTargetCents: settings.emergencyReserveTarget,
        reserveCurrentCents: settings.emergencyReserveCurrent ?? 0,
        configured: Boolean(settings.emergencyReserveConfigured),
        linkedAccount: linkedAcc ? { id: linkedAcc.id, nome: linkedAcc.name } : null,
      });

      const accFormatted = formatEnrichedAccountMcp(found, settings, reserveSummary);
      const accTxs = txs.filter((t) => t.accountId === found.id);
      const paidCount = accTxs.filter((t) => t.status === "paid" && !isNonOperationalTransaction(t)).length;
      const pendingCount = accTxs.filter((t) => t.status === "pending" && !isNonOperationalTransaction(t) && !isAbonadoTransaction(t)).length;
      const adjustments = accTxs.filter((t) => t.entryKind === "reconciliation_adjustment" || t.entryKind === "reserve_transfer");

      return {
        conta: accFormatted,
        resumo_lancamentos: {
          total: accTxs.length,
          liquidados: paidCount,
          pendentes: pendingCount,
          ajustes_conciliacao_e_reserva: adjustments.length,
        },
        ajustes_recentes: adjustments.slice(0, 10).map((t) => ({
          id: t.id,
          natureza: entryKindToMcp(t.entryKind),
          tipo: t.type === "inflow" ? "entrada" : "saida",
          descricao: t.description,
          ...moneyFields(t.amount),
          data: formatDateISO(t.paidAt ?? t.dueDate),
          ator: t.actorLabel ?? null,
          observacao: t.notes ?? null,
        })),
      };
    },
  },

  // 10. dre_mes
  {
    name: "dre_mes",
    description:
      "Retorna a DRE completa do mês: receita bruta, DAS, receita líquida, CPV, despesas operacionais, marketing, impostos pagos, investimentos, pró-labore, lucro líquido e margens.",
    requiredScope: "financeiro:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        mes: { type: "string", description: "YYYY-MM (padrão: mês atual)" },
        regime: { type: "string", enum: ["caixa", "competencia"], default: "caixa" },
      },
    },
    async execute(args, ctx) {
      const period = parseMonthParam(args.mes as string | undefined);
      const regime = args.regime === "competencia" ? "competencia" : "caixa";
      const dre = await getMonthlyDre(ctx.principal.workspaceId, period.year, period.month, regime);

      return {
        mes: dre.periodKey,
        regime: dre.regime,
        aliquota_das_percentual: Number((dre.taxRatePercent / 100).toFixed(2)),
        receita_bruta: moneyFields(dre.grossRevenue),
        receita_recorrente: moneyFields(dre.recurringRevenue),
        receita_pontual: moneyFields(dre.oneTimeRevenue),
        outras_receitas: moneyFields(dre.otherRevenue),
        das_provisionado: moneyFields(dre.taxDeductions),
        receita_liquida: moneyFields(dre.netRevenue),
        cpv: moneyFields(dre.totalCOGS),
        cpv_por_projeto: dre.cogsByProject.map((p) => ({ projeto_id: p.projectId, nome: p.name, ...moneyFields(p.cogs) })),
        lucro_bruto: moneyFields(dre.grossProfit),
        despesas_operacionais_fixas: moneyFields(dre.fixedExpenses),
        marketing: moneyFields(dre.marketingExpenses),
        impostos_pagos: moneyFields(dre.taxPaidExpenses),
        investimentos: moneyFields(dre.investments),
        despesas_operacionais_totais: moneyFields(dre.totalOperatingExpenses),
        pro_labore_dividendos: moneyFields(dre.partnerWithdrawals),
        lucro_liquido: moneyFields(dre.netProfit),
        margem_bruta_percentual: dre.grossMarginPercent,
        margem_liquida_percentual: dre.netMarginPercent,
      };
    },
  },

  // 11. fluxo_caixa
  {
    name: "fluxo_caixa",
    description: "Retorna entradas × saídas realizadas e previstas mês a mês.",
    requiredScope: "financeiro:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        meses: { type: "integer", minimum: 1, maximum: 24, default: 6 },
        de: { type: "string", description: "YYYY-MM inicial (opcional)" },
        ate: { type: "string", description: "YYYY-MM final (opcional)" },
      },
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const txs = await db
        .select()
        .from(financialTransactionsTable)
        .where(and(eq(financialTransactionsTable.workspaceId, wsId), isNull(financialTransactionsTable.deletedAt)));

      const monthKeys: string[] = [];
      if (args.de && args.ate) {
        const start = parseMonthParam(String(args.de));
        const end = parseMonthParam(String(args.ate));
        let y = start.year;
        let m = start.month;
        while ((y < end.year || (y === end.year && m <= end.month)) && monthKeys.length < 36) {
          monthKeys.push(`${y}-${String(m).padStart(2, "0")}`);
          m += 1;
          if (m > 12) {
            m = 1;
            y += 1;
          }
        }
      } else {
        const count = Math.min(24, Math.max(1, Number(args.meses ?? 6) || 6));
        const nowPeriod = parseMonthParam();
        for (let i = count - 1; i >= 0; i--) {
          const d = new Date(Date.UTC(nowPeriod.year, nowPeriod.month - 1 - i, 1));
          monthKeys.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`);
        }
      }

      const serie = monthKeys.map((key) => {
        let entReal = 0;
        let saiReal = 0;
        let entPrev = 0;
        let saiPrev = 0;

        for (const t of txs) {
          if (t.status === "cancelled" || isAbonadoTransaction(t)) continue;
          if (t.status === "paid") {
            const paidKey = t.paidAt ? formatTimestampSaoPaulo(t.paidAt)?.slice(0, 7) : formatDateISO(t.dueDate)?.slice(0, 7);
            if (paidKey === key) {
              if (t.type === "inflow") entReal += t.amount;
              else saiReal += t.amount;
            }
          } else if (t.status === "pending") {
            const dueKey = formatDateISO(t.dueDate)?.slice(0, 7);
            if (dueKey === key) {
              if (t.type === "inflow") entPrev += t.amount;
              else saiPrev += t.amount;
            }
          }
        }

        return {
          mes: key,
          realizado: {
            entradas: moneyFields(entReal),
            saidas: moneyFields(saiReal),
            saldo: moneyFields(entReal - saiReal),
          },
          previsto: {
            entradas: moneyFields(entPrev),
            saidas: moneyFields(saiPrev),
            saldo: moneyFields(entPrev - saiPrev),
          },
        };
      });

      return { meses: serie };
    },
  },

  // 12. rentabilidade_produto
  {
    name: "rentabilidade_produto",
    description:
      "Retorna receita, custo, margem e clientes ativos por produto. Passe 'mes' (YYYY-MM) para escopo mensal ou omita para acumulado (rotulado explicitamente).",
    requiredScope: "financeiro:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        mes: { type: "string", description: "YYYY-MM opcional (omitir = acumulado)" },
        regime: { type: "string", enum: ["caixa", "competencia"], default: "caixa" },
      },
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const period = args.mes ? parseMonthParam(String(args.mes)) : null;
      const activePeriod = period ?? parseMonthParam(undefined);
      const todayISO = todaySaoPauloISO();
      const regime = args.regime === "competencia" ? "competencia" : "caixa";

      const [res, clients, sales, saleItems, saleModules, allTxs] = await Promise.all([
        getProductProfitability(wsId, {
          month: period?.month ?? null,
          year: period?.year ?? null,
          regime,
        }),
        db.select().from(clientsTable).where(eq(clientsTable.workspaceId, wsId)),
        db.select().from(clientSalesTable).where(eq(clientSalesTable.workspaceId, wsId)),
        db.select().from(saleItemsTable).where(and(eq(saleItemsTable.workspaceId, wsId), eq(saleItemsTable.kind, "subscription"))),
        db.select().from(saleModulesTable).where(eq(saleModulesTable.workspaceId, wsId)),
        db.select().from(financialTransactionsTable).where(and(eq(financialTransactionsTable.workspaceId, wsId), isNull(financialTransactionsTable.deletedAt))),
      ]);

      const nonBillableClientIds = new Set(
        clients.filter((c) => isNonBillableClientType(c.clientType)).map((c) => c.id),
      );
      const clientProjectMap = new Map(clients.map((c) => [c.id, c.projectId ?? null]));
      const now = new Date();

      return {
        escopo: res.scope === "monthly" ? "mensal" : "acumulado",
        mes: res.periodKey,
        regime,
        resumo_base: summarizeClientsByType(clients),
        produtos: res.profitability.map((p) => {
          const prodClients = clients.filter((c) => c.projectId === p.id);
          const prodClientIds = new Set(prodClients.map((c) => c.id));
          const prodSales = sales.filter((s) => s.projectId === p.id || prodClientIds.has(s.clientId));
          const prodSaleIds = new Set(prodSales.map((s) => s.id));
          const prodSubItems = saleItems.filter((si) => prodSaleIds.has(si.saleId));
          const prodTxs = allTxs.filter((t) => {
            const resolvedProj = t.projectId ?? (t.clientId ? clientProjectMap.get(t.clientId) : null);
            return resolvedProj === p.id;
          });

          const prodMrr = calculateActiveMrr({
            clients: prodClients,
            sales: prodSales,
            saleItems: prodSubItems,
            saleModules,
            transactions: prodTxs,
            periodKey: activePeriod.key,
            now,
          });
          const prodForecast = calculateReceivablesForecast({
            transactions: prodTxs,
            periodStartISO: activePeriod.startDateISO,
            periodEndISO: activePeriod.endDateISO,
            todayISO,
            nonBillableClientIds,
          });

          return {
            id: p.id,
            nome: p.name,
            slug: normalizeSlug(p.name),
            clientes_ativos: p.activeClientsCount,
            clientes_ativos_pagantes: p.activeClientsCount,
            beta_testers: p.activeBetaTestersCount,
            nao_pagantes_ativos: p.activeNonBillableClientsCount,
            mrr: moneyFields(prodMrr.mrrCents),
            ticket_medio: moneyFields(prodMrr.averageTicketCents),
            previsao_recebimentos_mes: moneyFields(prodForecast.previsaoMesCents),
            receita: moneyFields(p.revenue),
            custo: moneyFields(p.cogs),
            margem: moneyFields(p.margin),
            margem_percentual: p.marginPercent,
          };
        }),
      };
    },
  },

  // 13. socios_resumo
  {
    name: "socios_resumo",
    description:
      "Retorna retiradas (pró-labore/dividendos), reembolsos pendentes e pagos, saldo a reembolsar e lançamentos vinculados por sócio.",
    requiredScope: "financeiro:ler",
    isWrite: false,
    inputSchema: { type: "object", properties: {} },
    async execute(_args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const todayISO = todaySaoPauloISO();
      const [members, txs] = await Promise.all([
        db
          .select({
            id: usersTable.id,
            name: usersTable.name,
            email: usersTable.email,
            role: workspaceMembersTable.role,
          })
          .from(usersTable)
          .innerJoin(workspaceMembersTable, eq(usersTable.id, workspaceMembersTable.userId))
          .where(eq(workspaceMembersTable.workspaceId, wsId)),
        db
          .select()
          .from(financialTransactionsTable)
          .where(and(eq(financialTransactionsTable.workspaceId, wsId), isNull(financialTransactionsTable.deletedAt))),
      ]);

      const partners = members.filter(
        (m) =>
          m.email !== "spiri@teltech.com.br" &&
          (m.email === "tarcisio@teltech.com.br" || m.email === "lucas@teltech.com.br" || ["ceo", "cto", "owner", "admin"].includes(m.role)),
      );

      return {
        socios: partners.map((p) => {
          const pTxs = txs.filter((t) => t.partnerId === p.id);
          const retiradasPagas = pTxs.filter((t) => (t.costType === "partner_withdrawal" || t.entryKind === "prolabore") && t.status === "paid").reduce((s, t) => s + t.amount, 0);
          const reembolsosPendentes = pTxs.filter((t) => t.isReimbursement && t.status === "pending").reduce((s, t) => s + t.amount, 0);
          const reembolsosPagos = pTxs.filter((t) => t.isReimbursement && t.status === "paid").reduce((s, t) => s + t.amount, 0);
          return {
            id: p.id,
            nome: p.name,
            email: p.email,
            papel: p.role,
            retiradas_liquidadas: moneyFields(retiradasPagas),
            reembolsos_pendentes: moneyFields(reembolsosPendentes),
            reembolsos_pagos: moneyFields(reembolsosPagos),
            saldo_a_reembolsar: moneyFields(reembolsosPendentes),
            quantidade_lancamentos: pTxs.length,
            lancamentos_recentes: pTxs.slice(0, 10).map((t) => formatTransactionMcp({ transaction: t, partnerName: p.name }, todayISO)),
          };
        }),
      };
    },
  },

  // 14. governanca_alcadas_pendentes
  {
    name: "governanca_alcadas_pendentes",
    description: "Lista despesas aguardando aprovação de alçada e os limites de governança configurados.",
    requiredScope: "financeiro:ler",
    isWrite: false,
    inputSchema: { type: "object", properties: {} },
    async execute(_args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const todayISO = todaySaoPauloISO();

      const [pending, rules] = await Promise.all([
        db
          .select({
            transaction: financialTransactionsTable,
            categoryName: financialCategoriesTable.name,
            projectName: projectsTable.name,
            clientName: clientsTable.name,
            partnerName: usersTable.name,
            accountName: financialAccountsTable.name,
          })
          .from(financialTransactionsTable)
          .leftJoin(financialCategoriesTable, eq(financialTransactionsTable.categoryId, financialCategoriesTable.id))
          .leftJoin(projectsTable, eq(financialTransactionsTable.projectId, projectsTable.id))
          .leftJoin(clientsTable, eq(financialTransactionsTable.clientId, clientsTable.id))
          .leftJoin(usersTable, eq(financialTransactionsTable.partnerId, usersTable.id))
          .leftJoin(financialAccountsTable, eq(financialTransactionsTable.accountId, financialAccountsTable.id))
          .where(
            and(
              eq(financialTransactionsTable.workspaceId, wsId),
              eq(financialTransactionsTable.approvalStatus, "pending_approval"),
              isNull(financialTransactionsTable.deletedAt),
            ),
          )
          .orderBy(desc(financialTransactionsTable.amount)),
        db.select().from(financialApprovalRulesTable).where(eq(financialApprovalRulesTable.workspaceId, wsId)).limit(1),
      ]);

      const rule = rules[0] ?? { maxAutoApprovalAmount: 50000, ceoThresholdAmount: 300000 };
      return {
        limites_alcada: {
          auto_aprovacao_ate: moneyFields(rule.maxAutoApprovalAmount),
          aprovacao_exclusiva_ceo_acima_de: moneyFields(rule.ceoThresholdAmount),
        },
        quantidade_pendentes: pending.length,
        pendentes: pending.map((row) => formatTransactionMcp(row, todayISO)),
      };
    },
  },

  // 15. equipe_folha
  {
    name: "equipe_folha",
    description: "Retorna colaboradores ativos, salários, comissões, bônus de meta, total da folha e status do fechamento na competência.",
    requiredScope: "financeiro:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        competencia: { type: "string", description: "YYYY-MM (padrão: mês atual)" },
      },
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const period = parseMonthParam(args.competencia as string | undefined);
      const startDate = new Date(Date.UTC(period.year, period.month - 1, 1, 0, 0, 0));
      const endDate = new Date(Date.UTC(period.year, period.month, 0, 23, 59, 59));

      const [members, sales, existingPayoutTxs] = await Promise.all([
        db
          .select()
          .from(teamMembersTable)
          .where(and(eq(teamMembersTable.workspaceId, wsId), eq(teamMembersTable.status, "active")))
          .orderBy(teamMembersTable.name),
        db
          .select()
          .from(clientSalesTable)
          .where(and(eq(clientSalesTable.workspaceId, wsId), gte(clientSalesTable.createdAt, startDate), lte(clientSalesTable.createdAt, endDate))),
        db
          .select()
          .from(financialTransactionsTable)
          .where(
            and(
              eq(financialTransactionsTable.workspaceId, wsId),
              eq(financialTransactionsTable.referenceMonth, period.key),
              eq(financialTransactionsTable.type, "outflow"),
              isNull(financialTransactionsTable.deletedAt),
            ),
          ),
      ]);

      const saleIds = sales.map((s) => s.id);
      const items = saleIds.length
        ? await db.select().from(saleItemsTable).where(inArray(saleItemsTable.saleId, saleIds))
        : [];

      let totalFolhaCents = 0;
      const colaboradores = members.map((m) => {
        const mSales = sales.filter((s) => s.sellerId === m.id);
        let firstInst = 0;
        let projAmt = 0;
        for (const s of mSales) {
          for (const it of items.filter((i) => i.saleId === s.id)) {
            if (it.kind === "project") {
              projAmt += it.totalAmount;
              firstInst += it.installmentsCount > 0 ? Math.round(it.totalAmount / it.installmentsCount) : it.totalAmount;
            } else if (it.kind === "subscription") {
              const mon = it.fixedAmount || 0;
              projAmt += mon;
              if (firstInst === 0) firstInst = mon;
            }
          }
        }
        const metaAtingida = mSales.length >= (m.targetClients || 4);
        const bonus = metaAtingida ? (m.targetBonus || 80000) : 0;
        const comissaoPrimeira = m.commissionType !== "none" ? firstInst : 0;
        const comissaoProj =
          m.role === "personnalite" || m.commissionType === "project_percentage"
            ? Math.round(projAmt * ((m.projectPercentage || 2500) / 10000))
            : 0;
        const total = (m.baseSalary || 0) + comissaoPrimeira + comissaoProj + bonus;
        totalFolhaCents += total;
        const tx = existingPayoutTxs.find((t) => t.teamMemberId === m.id);
        return {
          id: m.id,
          nome: m.name,
          cargo: m.role,
          titulo_cargo: m.roleTitle,
          salario_base: moneyFields(m.baseSalary),
          comissao: moneyFields(comissaoPrimeira + comissaoProj),
          bonus_meta: moneyFields(bonus),
          total_a_pagar: moneyFields(total),
          clientes_fechados: mSales.length,
          meta_clientes: m.targetClients,
          folha_lancada: Boolean(tx),
          lancamento_id: tx?.id ?? null,
          status_lancamento: tx?.status ?? null,
        };
      });

      const todosLancados = colaboradores.length > 0 && colaboradores.every((c) => c.folha_lancada);
      return {
        competencia: period.key,
        quantidade_colaboradores: colaboradores.length,
        total_folha: moneyFields(totalFolhaCents),
        status_fechamento: colaboradores.length === 0 ? "sem_colaboradores" : todosLancados ? "fechada" : "aberta",
        colaboradores,
      };
    },
  },

  // 16. metas_projecao
  {
    name: "metas_projecao",
    description: "Retorna a meta de MRR 6M, MRR atual, projeção mês a mês e preços configurados por produto.",
    requiredScope: "financeiro:ler",
    isWrite: false,
    inputSchema: { type: "object", properties: {} },
    async execute(_args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const [plan, modules, clients, sales, saleItems, saleModules] = await Promise.all([
        getStrategicPlan(wsId),
        db.select().from(saasModulesTable).where(eq(saasModulesTable.workspaceId, wsId)),
        db.select().from(clientsTable).where(eq(clientsTable.workspaceId, wsId)),
        db.select().from(clientSalesTable).where(eq(clientSalesTable.workspaceId, wsId)),
        db.select().from(saleItemsTable).where(and(eq(saleItemsTable.workspaceId, wsId), eq(saleItemsTable.kind, "subscription"))),
        db.select().from(saleModulesTable).where(eq(saleModulesTable.workspaceId, wsId)),
      ]);

      const activeClientIds = new Set(clients.filter((c) => c.status === "active").map((c) => c.id));
      const activeSaleIds = new Set(sales.filter((s) => s.status === "active" && activeClientIds.has(s.clientId)).map((s) => s.id));
      let mrrAtualCents = 0;
      for (const item of saleItems.filter((i) => activeSaleIds.has(i.saleId) && i.status === "active")) {
        const mods = saleModules
          .filter((m) => m.saleItemId === item.id)
          .map((m) => ({ price: m.price, startDate: new Date(m.startDate), endDate: m.endDate ? new Date(m.endDate) : null }));
        mrrAtualCents += subscriptionAmountAt(todayNoonUTC(), mods, item.fixedAmount);
      }

      let accMrrReais = 0;
      const projecao = plan.months.map((m) => {
        const caixaImediatoReais =
          m.pdvCount * plan.pricing.pdvSetup +
          m.sharkSaasCount * plan.pricing.sharkSaasSetup +
          m.sharkPersonnaliteCount * plan.pricing.sharkPersonnaliteEntry;
        const novoMrrReais =
          m.pdvCount * plan.pricing.pdvMonthly +
          m.pdvMultiCount * plan.pricing.pdvMultiMonthly +
          m.sharkSaasCount * plan.pricing.sharkSaasMonthly +
          m.sharkPersonnaliteCount * plan.pricing.sharkPersonnaliteMonthly;
        accMrrReais += novoMrrReais;
        const faturamentoTotalReais = caixaImediatoReais + accMrrReais;
        return {
          mes_indice: m.monthIndex,
          rotulo: m.monthLabel,
          metas_vendas: {
            pdv: m.pdvCount,
            pdv_multi: m.pdvMultiCount,
            shark_saas: m.sharkSaasCount,
            shark_personnalite: m.sharkPersonnaliteCount,
          },
          caixa_imediato: moneyFields(Math.round(caixaImediatoReais * 100)),
          novo_mrr: moneyFields(Math.round(novoMrrReais * 100)),
          mrr_acumulado: moneyFields(Math.round(accMrrReais * 100)),
          faturamento_total: moneyFields(Math.round(faturamentoTotalReais * 100)),
        };
      });

      const metaMrr6mCents = projecao[projecao.length - 1]?.mrr_acumulado.valor_centavos ?? 0;

      return {
        mrr_atual: moneyFields(mrrAtualCents),
        meta_mrr_6m: moneyFields(metaMrr6mCents),
        precos_produtos: {
          pdv_mensal: moneyFields(Math.round(plan.pricing.pdvMonthly * 100)),
          pdv_setup: moneyFields(Math.round(plan.pricing.pdvSetup * 100)),
          pdv_multi_mensal: moneyFields(Math.round(plan.pricing.pdvMultiMonthly * 100)),
          shark_saas_mensal: moneyFields(Math.round(plan.pricing.sharkSaasMonthly * 100)),
          shark_saas_setup: moneyFields(Math.round(plan.pricing.sharkSaasSetup * 100)),
          shark_personnalite_entrada: moneyFields(Math.round(plan.pricing.sharkPersonnaliteEntry * 100)),
          shark_personnalite_mensal: moneyFields(Math.round(plan.pricing.sharkPersonnaliteMonthly * 100)),
        },
        modulos_saas: modules.map((m) => ({
          id: m.id,
          nome: m.name,
          preco_padrao: moneyFields(m.defaultPrice),
          ativo: m.isActive,
        })),
        projecao_mensal: projecao,
        atualizado_em: formatTimestampSaoPaulo(plan.updatedAt),
      };
    },
  },

  // 17. exportar_csv
  {
    name: "exportar_csv",
    description: "Exporta lançamentos filtrados em formato CSV (UTF-8 com separador ';').",
    requiredScope: "financeiro:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        tipo: { type: "string", enum: ["entrada", "saida"] },
        status: { type: "string", enum: ["pendente", "liquidado", "cancelado", "atrasado", "abonado"] },
        atrasados: { type: "boolean" },
        vencimento_de: { type: "string" },
        vencimento_ate: { type: "string" },
        cliente_id: { type: "string" },
        socio_id: { type: "string" },
        projeto: { type: "string" },
        conta_id: { type: "string" },
        busca: { type: "string" },
      },
    },
    async execute(args, ctx) {
      const { rows, todayISO } = await loadFilteredTransactions(ctx.principal.workspaceId, args);
      const escape = (v?: string | null) => `"${(v ?? "").replace(/"/g, '""')}"`;
      const header = [
        "ID",
        "Vencimento",
        "Pago Em",
        "Tipo",
        "Status",
        "Atrasado",
        "Descricao",
        "Valor (BRL)",
        "Centro de Custo",
        "Forma Pagamento",
        "Categoria",
        "Cliente",
        "Fornecedor",
        "Socio",
        "Projeto",
        "Conta",
        "Observacao",
      ].join(";");

      const lines = rows.map((r) => {
        const f = formatTransactionMcp(r, todayISO);
        return [
          f.id,
          f.vencimento ?? "",
          f.pago_em ?? "",
          f.tipo,
          f.status,
          f.atrasado ? "sim" : "nao",
          escape(f.descricao),
          f.valor.toFixed(2).replace(".", ","),
          escape(f.tipo_custo_dre),
          escape(f.forma_pagamento),
          escape(f.categoria?.nome),
          escape(f.cliente?.nome),
          escape(f.fornecedor),
          escape(f.socio?.nome),
          escape(f.projeto?.nome),
          escape(f.conta?.nome),
          escape(f.observacao),
        ].join(";");
      });

      return {
        total_linhas: rows.length,
        formato: "text/csv; charset=utf-8",
        conteudo_csv: [header, ...lines].join("\r\n"),
      };
    },
  },

  // 18. auditoria_listar
  {
    name: "auditoria_listar",
    description: "Lista o log de auditoria das escritas financeiras feitas via MCP e UI.",
    requiredScope: "financeiro:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        de: { type: "string", description: "YYYY-MM-DD" },
        ate: { type: "string", description: "YYYY-MM-DD" },
        ferramenta: { type: "string" },
        ator: { type: "string" },
        entidade_id: { type: "string" },
        pagina: { type: "integer", minimum: 1, default: 1 },
        por_pagina: { type: "integer", minimum: 1, maximum: 100, default: 20 },
      },
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const rows = await db
        .select({
          log: financialAuditLogsTable,
          userName: usersTable.name,
        })
        .from(financialAuditLogsTable)
        .leftJoin(usersTable, eq(financialAuditLogsTable.userId, usersTable.id))
        .where(eq(financialAuditLogsTable.workspaceId, wsId))
        .orderBy(desc(financialAuditLogsTable.createdAt))
        .limit(500);

      let filtered = rows;
      if (args.de) {
        const from = String(args.de).slice(0, 10);
        filtered = filtered.filter((r) => (formatDateISO(r.log.createdAt) ?? "") >= from);
      }
      if (args.ate) {
        const to = String(args.ate).slice(0, 10);
        filtered = filtered.filter((r) => (formatDateISO(r.log.createdAt) ?? "") <= to);
      }
      if (args.ferramenta) {
        const f = String(args.ferramenta).toLowerCase();
        filtered = filtered.filter((r) => (r.log.toolName ?? "").toLowerCase().includes(f) || r.log.action.toLowerCase().includes(f));
      }
      if (args.ator) {
        const a = String(args.ator).trim().toLowerCase();
        const aSlug = normalizeSlug(a);
        filtered = filtered.filter((r) => {
          const origem = formatAuditOrigin(r.log.actorType).toLowerCase();
          const fields = [r.userName ?? "", r.log.actorLabel ?? "", r.log.actorType ?? "", origem];
          return fields.some((f) => f.toLowerCase().includes(a) || (aSlug && normalizeSlug(f).includes(aSlug)));
        });
      }
      if (args.entidade_id) {
        const eid = String(args.entidade_id);
        filtered = filtered.filter((r) => r.log.entityId === eid || r.log.transactionId === eid);
      }

      const items = filtered.map(({ log, userName }) => formatAuditEntryMcp(log, userName));

      return paginateList(items, args.pagina as number | undefined, args.por_pagina as number | undefined);
    },
  },

  // 19. diagnostico_inconsistencias
  {
    name: "diagnostico_inconsistencias",
    description:
      "Executa varredura completa do módulo Financeiro apontando mensalidades pendentes em sequência, baixas fora de ordem, lançamentos em 'Conta Geral', receitas com tipo de custo de despesa, clientes sem CPF/CNPJ e contratos/cobranças inconsistentes.",
    requiredScope: "financeiro:ler",
    isWrite: false,
    inputSchema: { type: "object", properties: {} },
    async execute(_args, ctx) {
      return runFinancialDiagnostics(ctx.principal.workspaceId);
    },
  },

  // 20. socios_listar
  {
    name: "socios_listar",
    description:
      "Lista os sócios e usuários do workspace com UUID (pronto para usar em socio_id de lançamentos, retiradas e reembolsos), nome, e-mail, papel e resumo de retiradas do mês.",
    requiredScope: "financeiro:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        apenas_socios: {
          type: "boolean",
          default: false,
          description: "true filtra apenas papéis societários/gestão (owner, ceo, cto, cmo, admin); false (padrão) retorna todos os usuários do workspace.",
        },
        mes: { type: "string", description: "Mês YYYY-MM para somar retiradas (padrão: mês atual)." },
      },
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const period = parseMonthParam(typeof args.mes === "string" ? args.mes : undefined);
      const partnerRoles = new Set(["owner", "ceo", "cto", "cmo", "admin"]);

      const [members, withdrawals] = await Promise.all([
        db
          .select({
            id: usersTable.id,
            name: usersTable.name,
            email: usersTable.email,
            phone: usersTable.phone,
            role: workspaceMembersTable.role,
          })
          .from(workspaceMembersTable)
          .innerJoin(usersTable, eq(workspaceMembersTable.userId, usersTable.id))
          .where(eq(workspaceMembersTable.workspaceId, wsId)),
        db
          .select({
            partnerId: financialTransactionsTable.partnerId,
            amount: financialTransactionsTable.amount,
            status: financialTransactionsTable.status,
            dueDate: financialTransactionsTable.dueDate,
            paidAt: financialTransactionsTable.paidAt,
          })
          .from(financialTransactionsTable)
          .where(
            and(
              eq(financialTransactionsTable.workspaceId, wsId),
              eq(financialTransactionsTable.type, "outflow"),
              isNull(financialTransactionsTable.deletedAt),
            ),
          ),
      ]);

      const onlyPartners = args.apenas_socios === true;
      const filtered = onlyPartners ? members.filter((m) => partnerRoles.has(m.role.toLowerCase())) : members;

      const socios = filtered.map((m) => {
        const myTxs = withdrawals.filter((w) => {
          if (w.partnerId !== m.id || w.status === "cancelled") return false;
          const refDate = formatDateISO(w.paidAt ?? w.dueDate);
          return Boolean(refDate && refDate >= period.startDateISO && refDate <= period.endDateISO);
        });
        const pagoCents = myTxs.filter((w) => w.status === "paid").reduce((s, w) => s + w.amount, 0);
        const pendenteCents = myTxs.filter((w) => w.status === "pending").reduce((s, w) => s + w.amount, 0);
        return {
          id: m.id,
          nome: m.name,
          email: m.email,
          telefone: m.phone ?? null,
          papel: m.role,
          eh_socio: partnerRoles.has(m.role.toLowerCase()),
          movimentacoes_mes: {
            mes: period.key,
            quantidade: myTxs.length,
            liquidado: moneyFields(pagoCents),
            pendente: moneyFields(pendenteCents),
          },
        };
      });

      return {
        mes: period.key,
        total: socios.length,
        socios,
      };
    },
  },

  // 21. indicacoes_listar
  {
    name: "indicacoes_listar",
    description:
      "Lista indicações de clientes com filtro por status, indicador e indicado, mostrando valor do abono, status, datas e dados da mensalidade abonada.",
    requiredScope: "financeiro:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: [...INDICACAO_STATUSES],
          description: "Filtra por status: aguardando_primeiro_pagamento, abono_gerado, abono_aplicado ou cancelada.",
        },
        indicador: {
          type: "string",
          description: "UUID ou nome (parcial) do cliente indicador.",
        },
        indicador_id: {
          type: "string",
          description: "UUID exato do cliente indicador (alias de indicador).",
        },
        indicado: {
          type: "string",
          description: "UUID ou nome (parcial) do cliente indicado.",
        },
        indicado_id: {
          type: "string",
          description: "UUID exato do cliente indicado (alias de indicado).",
        },
        pagina: { type: "integer", minimum: 1, default: 1 },
        por_pagina: { type: "integer", minimum: 1, maximum: 100, default: 20 },
      },
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;

      if (args.status !== undefined && args.status !== null && String(args.status).trim() !== "") {
        const s = String(args.status).trim();
        if (!(INDICACAO_STATUSES as readonly string[]).includes(s)) {
          throw new FinanceDomainError("validacao", `status inválido: "${s}".`, {
            permitidos: INDICACAO_STATUSES,
          });
        }
      }

      const [rows, clients, txs] = await Promise.all([
        db
          .select()
          .from(indicacoesTable)
          .where(eq(indicacoesTable.workspaceId, wsId))
          .orderBy(desc(indicacoesTable.createdAt)),
        db
          .select({ id: clientsTable.id, name: clientsTable.name, status: clientsTable.status })
          .from(clientsTable)
          .where(eq(clientsTable.workspaceId, wsId)),
        db
          .select()
          .from(financialTransactionsTable)
          .where(and(eq(financialTransactionsTable.workspaceId, wsId), isNull(financialTransactionsTable.deletedAt))),
      ]);

      const clientMap = new Map(clients.map((c) => [c.id, c]));
      const txMap = new Map(txs.map((t) => [t.id, t]));

      const filterStatus = typeof args.status === "string" && args.status.trim() ? args.status.trim() : null;
      const filterIndicador = String(args.indicador_id ?? args.indicador ?? "").trim();
      const filterIndicado = String(args.indicado_id ?? args.indicado ?? "").trim();

      let filtered = rows;
      if (filterStatus) {
        filtered = filtered.filter((r) => r.status === filterStatus);
      }
      if (filterIndicador) {
        if (isUuid(filterIndicador as unknown)) {
          filtered = filtered.filter((r) => r.clienteIndicadorId === filterIndicador);
        } else {
          const q = filterIndicador.toLowerCase();
          filtered = filtered.filter((r) => (clientMap.get(r.clienteIndicadorId)?.name ?? "").toLowerCase().includes(q));
        }
      }
      if (filterIndicado) {
        if (isUuid(filterIndicado as unknown)) {
          filtered = filtered.filter((r) => r.clienteIndicadoId === filterIndicado);
        } else {
          const q = filterIndicado.toLowerCase();
          filtered = filtered.filter((r) => (clientMap.get(r.clienteIndicadoId)?.name ?? "").toLowerCase().includes(q));
        }
      }

      const formatted = filtered.map((r) => {
        const indicador = clientMap.get(r.clienteIndicadorId);
        const indicado = clientMap.get(r.clienteIndicadoId);
        const abonadoTx = r.lancamentoAbonadoId ? txMap.get(r.lancamentoAbonadoId) ?? null : null;
        return {
          id: r.id,
          status: r.status,
          indicador: indicador
            ? { id: indicador.id, nome: indicador.name, status: indicador.status }
            : { id: r.clienteIndicadorId, nome: null, status: null },
          indicado: indicado
            ? { id: indicado.id, nome: indicado.name, status: indicado.status }
            : { id: r.clienteIndicadoId, nome: null, status: null },
          venda_indicado_id: r.vendaIndicadoId ?? null,
          valor_abono: r.valorAbonoCentavos != null ? moneyFields(r.valorAbonoCentavos) : null,
          valor_abono_centavos: r.valorAbonoCentavos ?? null,
          lancamento_primeiro_pagamento_id: r.lancamentoPrimeiroPagamentoId ?? null,
          primeiro_pagamento_em: formatTimestampSaoPaulo(r.primeiroPagamentoEm),
          abono_aplicado_em: formatTimestampSaoPaulo(r.abonoAplicadoEm),
          mensalidade_abonada: abonadoTx
            ? {
                id: abonadoTx.id,
                descricao: abonadoTx.description,
                vencimento: formatDateISO(abonadoTx.dueDate),
                competencia: abonadoTx.referenceMonth ?? null,
                ...moneyFields(abonadoTx.amount),
                status: "abonado",
                motivo_abono: abonadoTx.motivoAbono ?? null,
                regua_whatsapp_pausada: Boolean(abonadoTx.pauseBilling),
              }
            : null,
          motivo_cancelamento: r.motivoCancelamento ?? null,
          observacoes: r.observacoes ?? null,
          criado_em: formatTimestampSaoPaulo(r.createdAt),
          atualizado_em: formatTimestampSaoPaulo(r.updatedAt),
        };
      });

      const page = paginateList(formatted, args.pagina as number | undefined, args.por_pagina as number | undefined);
      const abonosPendentesCents = filtered
        .filter((r) => r.status === "abono_gerado")
        .reduce((s, r) => s + (r.valorAbonoCentavos ?? 0), 0);
      const abonosAplicadosCents = filtered
        .filter((r) => r.status === "abono_aplicado")
        .reduce((s, r) => s + (r.valorAbonoCentavos ?? 0), 0);

      return {
        itens: page.itens,
        paginacao: page.paginacao,
        resumo: {
          total: filtered.length,
          aguardando_primeiro_pagamento: filtered.filter((r) => r.status === "aguardando_primeiro_pagamento").length,
          abono_gerado: filtered.filter((r) => r.status === "abono_gerado").length,
          abono_aplicado: filtered.filter((r) => r.status === "abono_aplicado").length,
          cancelada: filtered.filter((r) => r.status === "cancelada").length,
          valor_abonos_pendentes: moneyFields(abonosPendentesCents),
          valor_abonos_aplicados: moneyFields(abonosAplicadosCents),
        },
      };
    },
  },

  // 22. reserva_obter
  {
    name: "reserva_obter",
    description:
      "Retorna estado completo da reserva de emergência: meta, valor atual, percentual, quanto falta, abaixo da meta, saldo livre, saldo total e movimentações recentes.",
    requiredScope: "financeiro:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {},
    },
    async execute(_args, ctx) {
      const state = await getEmergencyReserveState(ctx.principal.workspaceId);
      return {
        ...state.resumo,
        movimentacoes_recentes: state.movimentacoes_recentes,
      };
    },
  },
];
