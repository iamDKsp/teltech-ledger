import { Router, type IRouter, type Request, type Response } from "express";
import {
  db,
  financialTransactionsTable,
  financialCategoriesTable,
  clientsTable,
  clientContractsTable,
  workspaceMembersTable,
  projectsTable,
  usersTable,
  financialAccountsTable,
  financialApprovalRulesTable,
  financialBudgetsTable,
  financialAuditLogsTable,
  financialSettingsTable,
  financialStrategicPlansTable,
  mcpApiKeysTable,
  whatsappMessagesTable,
  clientSalesTable,
  saleItemsTable,
  saleModulesTable,
  saasModulesTable,
  teamCommissionsTable,
  tasksTable,
  workspacesTable,
  indicacoesTable,
} from "@workspace/db";
import { eq, and, or, lt, desc, sql, inArray, isNotNull, isNull } from "drizzle-orm";
import { requireAuth, type AuthenticatedRequest } from "../middlewares/auth";
import {
  enqueueExpenseAlert,
  enqueueMovementAlert,
  enqueuePaymentReceipt,
  enqueueWithdrawalAlert,
  triggerImmediateWorker,
} from "../services/whatsapp-automation";
import { normalizeWhatsAppPhone } from "../services/whatsapp-session";
import { parseRestClientMessageFlag } from "../services/client-messaging-policy";
import { syncAllSubscriptions } from "../services/sales-billing";
import { listMcpAuditLogs } from "../mcp/audit";
import { buildFullMcpDocsPayload } from "../mcp/docs";
import { ALL_MCP_SCOPES, MCP_SCOPE_PRESETS } from "../mcp/types";
import { ALL_MCP_TOOLS } from "../mcp/server";
import {
  FinanceDomainError,
  calculateActiveMrr,
  calculateReserveSummary,
  computeOverdueInfo,
  formatDateISO,
  isAbonadoTransaction,
  isNonBillableClientType,
  isNonOperationalTransaction,
  normalizeClientType,
  normalizeCostTypeToDb,
  normalizePaymentMethodToDb,
  parseIsoDateToNoonUtc,
  summarizeClientsByType,
  todaySaoPauloISO,
} from "../services/finance-format";
import { applyClientTypeTransitionInTx } from "../services/client-type-domain";
import {
  applyManualAbono,
  applyPendingReferralCreditsForClientInTx,
  cancelClientInTx,
  processReferralOnPaymentInTx,
  registerReferralInTx,
  revertReferralOnPaymentReversalInTx,
} from "../services/referrals-domain";
import {
  getMonthlyDre,
  getProductProfitability,
  getStrategicPlan,
  reconcileOrphanTransactions,
  recordFinanceAudit,
  resolveDefaultAccountId,
  restoreTransaction,
  revertTransactionSettlement,
  runFinancialDiagnostics,
  saveStrategicPlan,
  settleTransaction,
  softDeleteTransaction,
  type AuditActor,
} from "../services/finance-domain";
import { createHash, randomBytes, randomUUID } from "node:crypto";

const router: IRouter = Router();

// ─── Helpers ──────────────────────────────────────────────────────────────────

export async function getWorkspaceId(req: Request): Promise<string | null> {
  const user = (req as AuthenticatedRequest).user;
  const userId = user?.userId;
  if (!userId) return null;
  const requestedWsId = req.headers["x-workspace-id"] as string | undefined;
  if (requestedWsId) {
    try {
      const [member] = await db
        .select({ workspaceId: workspaceMembersTable.workspaceId })
        .from(workspaceMembersTable)
        .where(and(eq(workspaceMembersTable.userId, userId), eq(workspaceMembersTable.workspaceId, requestedWsId)))
        .limit(1);
      if (member) return member.workspaceId;
    } catch {}
  }
  try {
    const [member] = await db
      .select({ workspaceId: workspaceMembersTable.workspaceId })
      .from(workspaceMembersTable)
      .where(eq(workspaceMembersTable.userId, userId))
      .limit(1);
    if (member) return member.workspaceId;
  } catch {}

  if (user?.workspaceId) {
    return user.workspaceId;
  }

  try {
    const [firstWs] = await db.select({ id: workspacesTable.id }).from(workspacesTable).limit(1);
    return firstWs?.id ?? null;
  } catch {
    return null;
  }
}

export async function getUserInfo(req: Request, wsId?: string | null): Promise<{ userId: string; role: string } | null> {
  const userId = (req as AuthenticatedRequest).user?.userId;
  if (!userId) return null;
  if (wsId) {
    const [member] = await db
      .select({ role: workspaceMembersTable.role })
      .from(workspaceMembersTable)
      .where(and(eq(workspaceMembersTable.userId, userId), eq(workspaceMembersTable.workspaceId, wsId)))
      .limit(1);
    if (member) return { userId, role: member.role };
  }
  const [member] = await db
    .select({ role: workspaceMembersTable.role })
    .from(workspaceMembersTable)
    .where(eq(workspaceMembersTable.userId, userId))
    .limit(1);
  return { userId, role: member?.role ?? "member" };
}

function computeStatus(tx: { status: string; dueDate: Date }): string {
  return computeOverdueInfo(tx).computedStatus;
}

function buildUiActor(req: Request, userInfo: { userId: string; role: string } | null, toolName?: string): AuditActor {
  const email = (req as AuthenticatedRequest).user?.email;
  const label = email ? email.split("@")[0] : "usuario";
  return {
    actorType: "ui",
    actorLabel: label,
    userId: userInfo?.userId ?? null,
    toolName: toolName ?? `${req.method} ${req.path}`,
  };
}

function sendDomainError(res: Response, err: unknown): void {
  if (err instanceof FinanceDomainError) {
    res.status(err.httpStatus).json({
      error: err.message,
      message: err.message,
      ...err.toStructuredError(),
    });
    return;
  }
  console.error(err);
  const msg = err instanceof Error ? err.message : "Internal server error";
  res.status(500).json({ error: msg, message: msg });
}

function addMonthsClamped(date: Date, months: number): Date {
  const result = new Date(date);
  const dayOfMonth = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const lastDayOfMonth = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(dayOfMonth, lastDayOfMonth));
  return result;
}

async function updateAccountBalance(tx: any, accountId: string, deltaCents: number) {
  if (!accountId || deltaCents === 0) return;
  await tx
    .update(financialAccountsTable)
    .set({
      currentBalance: sql`${financialAccountsTable.currentBalance} + ${deltaCents}`,
      updatedAt: new Date(),
    })
    .where(eq(financialAccountsTable.id, accountId));
}

async function logAudit(
  tx: any,
  workspaceId: string,
  transactionId: string | null,
  userId: string | null,
  action: string,
  details: any
) {
  try {
    await tx.insert(financialAuditLogsTable).values({
      workspaceId,
      transactionId,
      userId,
      action,
      details: typeof details === "string" ? details : JSON.stringify(details),
    });
  } catch (err) {
    console.error("Failed to log audit in transaction:", err);
    throw err; // Ensure audit failures fail the transaction to guarantee auditability
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// DASHBOARD
// ─────────────────────────────────────────────────────────────────────────────

router.get("/dashboard", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }

    const now = new Date();
    const reqMonth = req.query.month ? parseInt(req.query.month as string) - 1 : now.getMonth();
    const reqYear = req.query.year ? parseInt(req.query.year as string) : now.getFullYear();

    const startOfMonth = new Date(reqYear, reqMonth, 1);
    const endOfMonth = new Date(reqYear, reqMonth + 1, 0, 23, 59, 59);

    // Sincronização automática contínua de mensalidades
    try { await syncAllSubscriptions(workspaceId); } catch (e) { /* non-blocking */ }

    const [transactions, accounts, categories, settingsList, budgets, users, clients, projects, saleItems, sales, saleModules] = await Promise.all([
      db.select().from(financialTransactionsTable).where(and(eq(financialTransactionsTable.workspaceId, workspaceId), isNull(financialTransactionsTable.deletedAt))),
      db.select().from(financialAccountsTable).where(and(eq(financialAccountsTable.workspaceId, workspaceId), eq(financialAccountsTable.isActive, true))),
      db.select().from(financialCategoriesTable).where(eq(financialCategoriesTable.workspaceId, workspaceId)),
      db.select().from(financialSettingsTable).where(eq(financialSettingsTable.workspaceId, workspaceId)).limit(1),
      db.select().from(financialBudgetsTable).where(and(eq(financialBudgetsTable.workspaceId, workspaceId), eq(financialBudgetsTable.year, reqYear), eq(financialBudgetsTable.month, reqMonth + 1))),
      db.select({ id: usersTable.id, name: usersTable.name, email: usersTable.email }).from(usersTable),
      db.select().from(clientsTable).where(eq(clientsTable.workspaceId, workspaceId)),
      db.select().from(projectsTable).where(eq(projectsTable.workspaceId, workspaceId)),
      db.select().from(saleItemsTable).where(and(eq(saleItemsTable.workspaceId, workspaceId), eq(saleItemsTable.kind, "subscription"))),
      db.select().from(clientSalesTable).where(eq(clientSalesTable.workspaceId, workspaceId)),
      db.select().from(saleModulesTable).where(eq(saleModulesTable.workspaceId, workspaceId)),
    ]);

    const settings = settingsList[0] ?? {
      taxRatePercent: 600,
      emergencyReserveTarget: 0,
      emergencyReserveCurrent: 0,
      emergencyReserveAccountId: null,
      emergencyReserveConfigured: false,
    };
    const nonBillableClientIds = new Set(
      clients.filter(c => isNonBillableClientType(c.clientType)).map(c => c.id),
    );
    const clientBase = summarizeClientsByType(clients);
    const isBillableInflow = (t: { type: string; clientId: string | null }) =>
      !(t.type === "inflow" && t.clientId && nonBillableClientIds.has(t.clientId));
    const operationalTransactions = transactions.filter(t => !isNonOperationalTransaction(t));

    // ── Current/selected month stats (exclui clientes beta_tester e ajustes/transferências fora da DRE)
    const monthTxs = operationalTransactions.filter(tx => {
      const d = new Date(tx.dueDate);
      return d >= startOfMonth && d <= endOfMonth;
    });

    const monthInflow = monthTxs.filter(t => t.type === "inflow" && t.status === "paid" && !isAbonadoTransaction(t) && isBillableInflow(t)).reduce((s, t) => s + t.amount, 0);
    const monthInflowPending = monthTxs.filter(t => t.type === "inflow" && t.status === "pending" && !isAbonadoTransaction(t) && isBillableInflow(t)).reduce((s, t) => s + t.amount, 0);
    const monthOutflow = monthTxs.filter(t => t.type === "outflow" && t.status === "paid").reduce((s, t) => s + t.amount, 0);
    const monthOutflowPending = monthTxs.filter(t => t.type === "outflow" && t.status === "pending").reduce((s, t) => s + t.amount, 0);
    const monthGrossBalance = monthInflow - monthOutflow;

    // ── Contracted MRR & MRR Previsto no Mês (exclui clientes/vendas cancelados, beta_tester/não cobráveis e abonadas)
    const selectedPeriodKey = `${reqYear}-${String(reqMonth + 1).padStart(2, "0")}`;
    const mrrCalc = calculateActiveMrr({
      clients,
      sales,
      saleItems,
      saleModules,
      transactions: operationalTransactions,
      periodKey: selectedPeriodKey,
      now,
    });
    const contractedMrr = mrrCalc.contractedMrrCents;
    const monthMrr = mrrCalc.monthMrrCents;
    const mrr = mrrCalc.mrrCents;

    // ── Receita pontual (projetos/entradas) prevista no mês e receita contratada para meses futuros
    const oneTimeContracted = monthTxs
      .filter(t => t.type === "inflow" && t.revenueType === "one_time" && t.status !== "cancelled" && !isAbonadoTransaction(t) && isBillableInflow(t))
      .reduce((s, t) => s + t.amount, 0);
    const contractedReceivable = operationalTransactions
      .filter(t => t.type === "inflow" && t.saleId && t.status === "pending" && !isAbonadoTransaction(t) && isBillableInflow(t) && new Date(t.dueDate) > endOfMonth)
      .reduce((s, t) => s + t.amount, 0);

    // ── Fluxo de Caixa Realizado no Mês (agrupado por paidAt com fallback para dueDate, exclui ajustes/reserva)
    const cashRealizedInflow = operationalTransactions.filter(t => {
      if (t.type !== "inflow" || t.status !== "paid" || isAbonadoTransaction(t) || !isBillableInflow(t)) return false;
      const d = new Date(t.paidAt ?? t.dueDate);
      return d >= startOfMonth && d <= endOfMonth;
    }).reduce((s, t) => s + t.amount, 0);

    const cashRealizedOutflow = operationalTransactions.filter(t => {
      if (t.type !== "outflow" || t.status !== "paid") return false;
      const d = new Date(t.paidAt ?? t.dueDate);
      return d >= startOfMonth && d <= endOfMonth;
    }).reduce((s, t) => s + t.amount, 0);

    const cashRealizedBalance = cashRealizedInflow - cashRealizedOutflow;

    // ── Time markers (America/Sao_Paulo calendar day for zero Cockpit vs Central 360 drift)
    const todayISO = todaySaoPauloISO(now);

    // ── Overdue RECEIVABLES ONLY (type === "inflow", strictly dueDate < todayISO, excludes beta_tester/non-billable)
    const overdueInflowTxs = operationalTransactions.filter(t => {
      if (t.type !== "inflow" || t.status !== "pending" || isAbonadoTransaction(t) || !isBillableInflow(t)) return false;
      const due = formatDateISO(t.dueDate);
      return Boolean(due && due < todayISO);
    });
    const overdueAmount = overdueInflowTxs.reduce((s, t) => s + t.amount, 0);
    const overdueCount = overdueInflowTxs.length;

    // ── Overdue PAYABLES (tracked separately, never mixed with receivables!)
    const overdueOutflowTxs = operationalTransactions.filter(t => {
      if (t.type !== "outflow" || t.status !== "pending") return false;
      const due = formatDateISO(t.dueDate);
      return Boolean(due && due < todayISO);
    });
    const overduePayablesAmount = overdueOutflowTxs.reduce((s, t) => s + t.amount, 0);
    const overduePayablesCount = overdueOutflowTxs.length;

    // ── Orphan Account ("Conta Geral") count
    const activeAccountIds = new Set(accounts.map(a => a.id));
    const orphanTxs = operationalTransactions.filter(t => t.status !== "cancelled" && !isAbonadoTransaction(t) && (!t.accountId || !activeAccountIds.has(t.accountId)));
    const orphanAccountTransactionsCount = orphanTxs.length;
    const orphanAccountPaidCount = orphanTxs.filter(t => t.status === "paid").length;

    // ── Total Cash in Bank Accounts & Emergency Reserve Breakdown (never double-counted)
    const totalCash = accounts.reduce((acc, a) => acc + a.currentBalance, 0);
    const linkedReserveAcc = settings.emergencyReserveAccountId
      ? accounts.find(a => a.id === settings.emergencyReserveAccountId) ?? null
      : null;
    const reserveSummary = calculateReserveSummary({
      totalCashCents: totalCash,
      reserveTargetCents: settings.emergencyReserveTarget,
      reserveCurrentCents: settings.emergencyReserveCurrent ?? 0,
      configured: Boolean(settings.emergencyReserveConfigured),
      linkedAccount: linkedReserveAcc ? { id: linkedReserveAcc.id, nome: linkedReserveAcc.name } : null,
    });
    const isBelowReserve = reserveSummary.abaixo_meta;

    // ── Tax Provision for the month (DAS) & Net Result subtracting DAS
    const taxProvision = Math.round((monthInflow * settings.taxRatePercent) / 10000);
    const monthNetProfit = monthInflow - taxProvision - monthOutflow;
    const monthBalance = monthNetProfit;

    // ── Burn Rate & Runway Calculation (based on last 3 months paid operational outflows)
    const threeMonthsAgo = new Date(now.getFullYear(), now.getMonth() - 3, 1);
    const pastOutflows = operationalTransactions.filter(t => t.type === "outflow" && t.status === "paid" && new Date(t.paidAt ?? t.dueDate) >= threeMonthsAgo);
    const pastTotalOutflow = pastOutflows.reduce((s, t) => s + t.amount, 0);
    const burnRate = Math.round(pastTotalOutflow / 3) || monthOutflow || 0;
    const runwayMonths = burnRate > 0 ? Number((totalCash / burnRate).toFixed(1)) : null;

    const todayNoonMs = Date.parse(`${todayISO}T12:00:00Z`);

    // ── Pending Approvals Count & List
    const pendingApprovals = transactions.filter(t => t.approvalStatus === "pending_approval");
    const pendingApprovalsCount = pendingApprovals.length;
    const pendingApprovalsList = pendingApprovals
      .map(t => ({
        id: t.id,
        description: t.description,
        amount: t.amount,
        dueDate: t.dueDate,
        costType: t.costType,
        partnerId: t.partnerId,
        partnerName: users.find(u => u.id === t.partnerId)?.name ?? null,
      }))
      .slice(0, 20);

    // ── Overdue Inflows (customers to charge) — exact same source as overdueAmount/overdueCount
    const overdueInflowsList = overdueInflowTxs
      .sort((a, b) => new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime())
      .map(t => {
        const client = clients.find(c => c.id === t.clientId);
        const { dias_atraso } = computeOverdueInfo(t, todayISO);
        return {
          id: t.id,
          description: t.description,
          amount: t.amount,
          dueDate: t.dueDate,
          daysOverdue: dias_atraso,
          clientId: t.clientId,
          clientName: client?.name ?? "Cliente Teltech",
          clientPhone: client?.phone ?? null,
          whatsappOptIn: client?.whatsappOptIn ?? false,
          clientStatus: client?.status ?? "active",
          isRecurring: t.isRecurring,
          installmentNumber: t.installmentNumber,
          installmentsTotal: t.installmentsTotal,
          pauseBilling: t.pauseBilling,
        };
      })
      .slice(0, 50);

    // ── Today Due Inflows (excludes beta_tester/non-billable)
    const todayDueInflowsList = transactions
      .filter(t => t.type === "inflow" && t.status === "pending" && !isAbonadoTransaction(t) && isBillableInflow(t) && formatDateISO(t.dueDate) === todayISO)
      .sort((a, b) => new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime())
      .map(t => {
        const client = clients.find(c => c.id === t.clientId);
        return {
          id: t.id,
          description: t.description,
          amount: t.amount,
          dueDate: t.dueDate,
          isToday: true,
          clientId: t.clientId,
          clientName: client?.name ?? "Cliente Teltech",
          clientPhone: client?.phone ?? null,
          whatsappOptIn: client?.whatsappOptIn ?? false,
          clientStatus: client?.status ?? "active",
          isRecurring: t.isRecurring,
          installmentNumber: t.installmentNumber,
          installmentsTotal: t.installmentsTotal,
          pauseBilling: t.pauseBilling,
        };
      });

    // ── Upcoming Inflows (today and future pending receivables, excludes beta_tester/non-billable)
    const upcomingInflowsList = transactions
      .filter(t => {
        if (t.type !== "inflow" || t.status !== "pending" || isAbonadoTransaction(t) || !isBillableInflow(t)) return false;
        const due = formatDateISO(t.dueDate);
        return Boolean(due && due >= todayISO);
      })
      .sort((a, b) => new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime())
      .map(t => {
        const client = clients.find(c => c.id === t.clientId);
        const dueISO = formatDateISO(t.dueDate) ?? todayISO;
        const isToday = dueISO === todayISO;
        const diffDays = Math.round((Date.parse(`${dueISO}T12:00:00Z`) - todayNoonMs) / (1000 * 60 * 60 * 24));
        return {
          id: t.id,
          description: t.description,
          amount: t.amount,
          dueDate: t.dueDate,
          isToday,
          diffDays,
          clientId: t.clientId,
          clientName: client?.name ?? "Cliente Teltech",
          clientPhone: client?.phone ?? null,
          whatsappOptIn: client?.whatsappOptIn ?? false,
          clientStatus: client?.status ?? "active",
          isRecurring: t.isRecurring,
          installmentNumber: t.installmentNumber,
          installmentsTotal: t.installmentsTotal,
          pauseBilling: t.pauseBilling,
        };
      })
      .slice(0, 50);

    // ── Overdue Outflows (bills overdue)
    const overdueOutflowsList = overdueOutflowTxs
      .sort((a, b) => new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime())
      .map(t => ({
        id: t.id,
        description: t.description,
        amount: t.amount,
        dueDate: t.dueDate,
        costType: t.costType,
        supplierName: t.supplierName,
      }))
      .slice(0, 30);

    // ── Today Due Outflows
    const todayDueOutflowsList = transactions
      .filter(t => t.type === "outflow" && t.status === "pending" && formatDateISO(t.dueDate) === todayISO)
      .sort((a, b) => new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime())
      .map(t => ({
        id: t.id,
        description: t.description,
        amount: t.amount,
        dueDate: t.dueDate,
        costType: t.costType,
        supplierName: t.supplierName,
      }))
      .slice(0, 30);

    // ── Upcoming Outflows (future bills)
    const upcomingOutflowsList = transactions
      .filter(t => {
        if (t.type !== "outflow" || t.status !== "pending") return false;
        const due = formatDateISO(t.dueDate);
        return Boolean(due && due > todayISO);
      })
      .sort((a, b) => new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime())
      .map(t => ({
        id: t.id,
        description: t.description,
        amount: t.amount,
        dueDate: t.dueDate,
        costType: t.costType,
        supplierName: t.supplierName,
      }))
      .slice(0, 30);

    // ── Category Distribution (Outflow for the selected month)
    const categoryMap = new Map(categories.map(c => [c.id, { name: c.name, color: c.color, total: 0 }]));
    let uncategorizedOutflow = 0;
    for (const tx of monthTxs.filter(t => t.type === "outflow" && t.status === "paid")) {
      if (tx.categoryId && categoryMap.has(tx.categoryId)) {
        categoryMap.get(tx.categoryId)!.total += tx.amount;
      } else {
        uncategorizedOutflow += tx.amount;
      }
    }
    const categoryDistribution: Array<{ name: string; color: string; amount: number; percentage: number }> = [];
    categoryMap.forEach((v) => {
      if (v.total > 0) {
        categoryDistribution.push({
          name: v.name,
          color: v.color,
          amount: v.total,
          percentage: monthOutflow > 0 ? Math.round((v.total / monthOutflow) * 100) : 0,
        });
      }
    });
    if (uncategorizedOutflow > 0) {
      categoryDistribution.push({
        name: "Outros / Sem categoria",
        color: "#6B7280",
        amount: uncategorizedOutflow,
        percentage: monthOutflow > 0 ? Math.round((uncategorizedOutflow / monthOutflow) * 100) : 0,
      });
    }

    // ── Department Budgets Progress (Strictly protected against NaN)
    const budgetProgress = budgets.map(b => {
      const spent = monthTxs
        .filter(t => t.type === "outflow" && t.status === "paid" && (b.categoryId ? t.categoryId === b.categoryId : true))
        .reduce((s, t) => s + t.amount, 0);
      const amount = b.amount || 0;
      const percentage = amount > 0 ? Math.min(Math.round((spent / amount) * 100), 200) : 0;
      return {
        id: b.id,
        department: b.department || "Geral",
        amount,
        spent,
        percentage: isNaN(percentage) ? 0 : percentage,
      };
    });

    // ── Last 6 months chart data
    const chartData: Array<{ month: string; inflow: number; outflow: number; balance: number }> = [];
    for (let i = 5; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const start = new Date(d.getFullYear(), d.getMonth(), 1);
      const end = new Date(d.getFullYear(), d.getMonth() + 1, 0, 23, 59, 59);
      const label = d.toLocaleString("pt-BR", { month: "short", year: "2-digit" });

      const sliceTxs = operationalTransactions.filter(tx => {
        const td = new Date(tx.dueDate);
        return td >= start && td <= end;
      });

      const inf = sliceTxs.filter(t => t.type === "inflow" && t.status === "paid" && !isAbonadoTransaction(t) && isBillableInflow(t)).reduce((s, t) => s + t.amount, 0);
      const out = sliceTxs.filter(t => t.type === "outflow" && t.status === "paid").reduce((s, t) => s + t.amount, 0);
      chartData.push({ month: label, inflow: inf, outflow: out, balance: inf - out });
    }

    // ── Next 5 upcoming inflow transactions (pending, not overdue)
    const upcoming = operationalTransactions
      .filter(t => t.type === "inflow" && t.status === "pending" && !isAbonadoTransaction(t) && isBillableInflow(t) && new Date(t.dueDate) >= now)
      .sort((a, b) => new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime())
      .slice(0, 5);

    // ── Relatório Macro: Faturamento por Produto & Mês ─────────────────────
    interface MacroMonthItem {
      key: string;       // "YYYY-MM"
      label: string;     // "mai/26"
      shortLabel: string;// "Mai"
      year: number;
      month: number;
      isCurrent: boolean;
      isPast: boolean;
      isFuture: boolean;
    }

    interface MacroAmountItem {
      paid: number;
      pending: number;
      total: number;
      recurring: number;
      oneTime: number;
      txCount: number;
    }

    const macroMonths: MacroMonthItem[] = [];
    const macroMonthKeysSet = new Set<string>();

    for (let offset = -5; offset <= 6; offset++) {
      const d = new Date(reqYear, reqMonth + offset, 1);
      const y = d.getFullYear();
      const m = d.getMonth() + 1;
      const key = `${y}-${String(m).padStart(2, "0")}`;
      macroMonthKeysSet.add(key);

      const isCurrentMonth = y === now.getFullYear() && d.getMonth() === now.getMonth();
      const isPastMonth = d < new Date(now.getFullYear(), now.getMonth(), 1);
      const isFutureMonth = d > new Date(now.getFullYear(), now.getMonth(), 1);

      macroMonths.push({
        key,
        label: d.toLocaleString("pt-BR", { month: "short", year: "2-digit" }),
        shortLabel: d.toLocaleString("pt-BR", { month: "short" }),
        year: y,
        month: m,
        isCurrent: isCurrentMonth,
        isPast: isPastMonth,
        isFuture: isFutureMonth,
      });
    }

    const createEmptyAmount = (): MacroAmountItem => ({
      paid: 0,
      pending: 0,
      total: 0,
      recurring: 0,
      oneTime: 0,
      txCount: 0,
    });

    const clientMap = new Map(clients.map(c => [c.id, c]));

    const productRowsMap = new Map<string, {
      productId: string;
      productName: string;
      productColor: string;
      productIcon: string | null;
      status: string;
      activeClientsCount: number;
      activeBetaTestersCount: number;
      activeNonBillableClientsCount: number;
      months: Record<string, MacroAmountItem>;
      totalPeriod: MacroAmountItem;
      averageMonthly: number;
      sharePercent: number;
    }>();

    for (const p of projects) {
      const activeProjClients = clients.filter(c => c.projectId === p.id && c.status === "active");
      const activeClients = activeProjClients.filter(c => !isNonBillableClientType(c.clientType)).length;
      const activeBetas = activeProjClients.filter(c => c.clientType === "beta_tester").length;
      const activeNonBillable = activeProjClients.filter(c => isNonBillableClientType(c.clientType)).length;
      const monthsRecord: Record<string, MacroAmountItem> = {};
      for (const m of macroMonths) {
        monthsRecord[m.key] = createEmptyAmount();
      }
      productRowsMap.set(p.id, {
        productId: p.id,
        productName: p.name,
        productColor: p.color || "#8B5CF6",
        productIcon: p.icon ?? null,
        status: p.status || "active",
        activeClientsCount: activeClients,
        activeBetaTestersCount: activeBetas,
        activeNonBillableClientsCount: activeNonBillable,
        months: monthsRecord,
        totalPeriod: createEmptyAmount(),
        averageMonthly: 0,
        sharePercent: 0,
      });
    }

    // Unallocated / Serviços Avulsos / Geral
    const unallocatedActiveList = clients.filter(c => !c.projectId && c.status === "active");
    const unallocatedActiveClients = unallocatedActiveList.filter(c => !isNonBillableClientType(c.clientType)).length;
    const unallocatedMonthsRecord: Record<string, MacroAmountItem> = {};
    for (const m of macroMonths) {
      unallocatedMonthsRecord[m.key] = createEmptyAmount();
    }
    productRowsMap.set("unallocated", {
      productId: "unallocated",
      productName: "Serviços Avulsos / Geral",
      productColor: "#71717A",
      productIcon: "Layers",
      status: "active",
      activeClientsCount: unallocatedActiveClients,
      activeBetaTestersCount: unallocatedActiveList.filter(c => c.clientType === "beta_tester").length,
      activeNonBillableClientsCount: unallocatedActiveList.filter(c => isNonBillableClientType(c.clientType)).length,
      months: unallocatedMonthsRecord,
      totalPeriod: createEmptyAmount(),
      averageMonthly: 0,
      sharePercent: 0,
    });

    const totalsByMonth: Record<string, MacroAmountItem> = {};
    for (const m of macroMonths) {
      totalsByMonth[m.key] = createEmptyAmount();
    }
    const macroGrandTotal = createEmptyAmount();

    for (const tx of operationalTransactions) {
      if (tx.type !== "inflow" || tx.status === "cancelled" || isAbonadoTransaction(tx) || !isBillableInflow(tx)) continue;

      const txDate = new Date(tx.dueDate);
      const txMonthKey = `${txDate.getFullYear()}-${String(txDate.getMonth() + 1).padStart(2, "0")}`;
      if (!macroMonthKeysSet.has(txMonthKey)) continue;

      let targetId = tx.projectId;
      if (!targetId && tx.clientId) {
        targetId = clientMap.get(tx.clientId)?.projectId ?? null;
      }
      if (!targetId || !productRowsMap.has(targetId)) {
        targetId = "unallocated";
      }

      const prod = productRowsMap.get(targetId)!;
      const amt = tx.amount || 0;
      const isPaid = tx.status === "paid";
      const isPending = tx.status === "pending";
      const isRec = tx.revenueType === "recurring" || (tx.isRecurring && tx.revenueType !== "one_time");

      // Acumula no produto no mês
      const prodMonth = prod.months[txMonthKey];
      if (isPaid) prodMonth.paid += amt;
      if (isPending) prodMonth.pending += amt;
      prodMonth.total += amt;
      if (isRec) prodMonth.recurring += amt;
      else prodMonth.oneTime += amt;
      prodMonth.txCount += 1;

      // Acumula no total do período do produto
      if (isPaid) prod.totalPeriod.paid += amt;
      if (isPending) prod.totalPeriod.pending += amt;
      prod.totalPeriod.total += amt;
      if (isRec) prod.totalPeriod.recurring += amt;
      else prod.totalPeriod.oneTime += amt;
      prod.totalPeriod.txCount += 1;

      // Acumula nos totais do mês da Teltech
      const monthTot = totalsByMonth[txMonthKey];
      if (isPaid) monthTot.paid += amt;
      if (isPending) monthTot.pending += amt;
      monthTot.total += amt;
      if (isRec) monthTot.recurring += amt;
      else monthTot.oneTime += amt;
      monthTot.txCount += 1;

      // Acumula no Total Geral
      if (isPaid) macroGrandTotal.paid += amt;
      if (isPending) macroGrandTotal.pending += amt;
      macroGrandTotal.total += amt;
      if (isRec) macroGrandTotal.recurring += amt;
      else macroGrandTotal.oneTime += amt;
      macroGrandTotal.txCount += 1;
    }

    const productRows = Array.from(productRowsMap.values());
    for (const p of productRows) {
      p.averageMonthly = macroMonths.length > 0 ? Math.round(p.totalPeriod.total / macroMonths.length) : 0;
      p.sharePercent = macroGrandTotal.total > 0 ? Math.round((p.totalPeriod.total / macroGrandTotal.total) * 100) : 0;
    }

    const finalProducts = productRows.filter(p => {
      if (p.productId === "unallocated" && p.totalPeriod.total === 0 && p.activeClientsCount === 0) {
        return false;
      }
      return true;
    });

    finalProducts.sort((a, b) => {
      if (b.totalPeriod.total !== a.totalPeriod.total) {
        return b.totalPeriod.total - a.totalPeriod.total;
      }
      return a.productName.localeCompare(b.productName);
    });

    const productMacroReport = {
      months: macroMonths,
      products: finalProducts,
      totalsByMonth,
      grandTotal: macroGrandTotal,
    };

    res.json({
      dashboard: {
        mrr,
        contractedMrr,
        monthMrr,
        averageTicket: mrrCalc.averageTicketCents,
        activePayingClientsCount: clientBase.ativos_pagantes,
        activeBetaTestersCount: clientBase.beta_testers_ativos,
        activeNonBillableClientsCount: clientBase.nao_pagantes_ativos,
        clientBase,
        abonadoMonthAmount: mrrCalc.abonadoMonthCents,
        abonadoMonthCount: mrrCalc.abonadoMonthCount,
        oneTimeContracted,
        contractedReceivable,
        monthInflow, monthInflowPending,
        monthOutflow, monthOutflowPending,
        monthGrossBalance,
        monthNetProfit,
        monthBalance,
        cashRealizedInflow, cashRealizedOutflow, cashRealizedBalance,
        overdueAmount, overdueCount,
        overduePayablesAmount, overduePayablesCount,
        orphanAccountTransactionsCount, orphanAccountPaidCount,
        totalCash,
        freeBalance: reserveSummary.saldo_livre.valor_centavos,
        emergencyReserveTarget: settings.emergencyReserveTarget,
        emergencyReserveCurrent: reserveSummary.valor_atual.valor_centavos,
        emergencyReservePercent: reserveSummary.percentual,
        emergencyReserveMissing: reserveSummary.faltando.valor_centavos,
        emergencyReserveConfigured: reserveSummary.configurada,
        emergencyReserveAccountId: settings.emergencyReserveAccountId ?? null,
        emergencyReserveAccountName: linkedReserveAcc?.name ?? null,
        isBelowReserve,
        taxProvision,
        taxRatePercent: settings.taxRatePercent,
        burnRate,
        runwayMonths,
        pendingApprovalsCount,
        pendingApprovalsList,
        overdueInflowsList,
        todayDueInflowsList,
        upcomingInflowsList,
        overdueOutflowsList,
        todayDueOutflowsList,
        upcomingOutflowsList,
        categoryDistribution,
        budgetProgress,
        chartData,
        upcoming,
        productMacroReport,
        selectedMonth: reqMonth + 1,
        selectedYear: reqYear,
      }
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// BANK ACCOUNTS
// ─────────────────────────────────────────────────────────────────────────────

router.get("/accounts", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }

    const [accounts, orphanRows] = await Promise.all([
      db
        .select()
        .from(financialAccountsTable)
        .where(and(eq(financialAccountsTable.workspaceId, workspaceId), eq(financialAccountsTable.isActive, true)))
        .orderBy(desc(financialAccountsTable.isDefault), financialAccountsTable.name),
      db
        .select({ status: financialTransactionsTable.status, amount: financialTransactionsTable.amount, type: financialTransactionsTable.type })
        .from(financialTransactionsTable)
        .where(and(
          eq(financialTransactionsTable.workspaceId, workspaceId),
          isNull(financialTransactionsTable.accountId),
          isNull(financialTransactionsTable.deletedAt),
        )),
    ]);

    const orphanSummary = {
      totalCount: orphanRows.length,
      paidCount: orphanRows.filter((r) => r.status === "paid").length,
      pendingCount: orphanRows.filter((r) => r.status === "pending").length,
    };

    res.json({ accounts, orphanSummary });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/accounts", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const userInfo = await getUserInfo(req, workspaceId);

    const { name, type, color, initialBalance, isDefault } = req.body;
    const cleanName = typeof name === "string" ? name.trim() : "";
    if (!cleanName) { res.status(400).json({ error: "name is required" }); return; }

    const activeAccounts = await db
      .select({ id: financialAccountsTable.id, name: financialAccountsTable.name })
      .from(financialAccountsTable)
      .where(and(eq(financialAccountsTable.workspaceId, workspaceId), eq(financialAccountsTable.isActive, true)));

    const dupAcc = activeAccounts.find((a) => a.name.trim().toLowerCase() === cleanName.toLowerCase());
    if (dupAcc) {
      res.status(409).json({
        error: `Já existe uma conta bancária ativa chamada "${dupAcc.name}". Edite a conta existente em vez de duplicar.`,
        existingAccountId: dupAcc.id,
      });
      return;
    }

    const bal = initialBalance ?? 0;
    const account = await db.transaction(async (tx) => {
      const shouldBeDefault = Boolean(isDefault) || activeAccounts.length === 0;
      if (shouldBeDefault) {
        await tx
          .update(financialAccountsTable)
          .set({ isDefault: false, updatedAt: new Date() })
          .where(eq(financialAccountsTable.workspaceId, workspaceId));
      }

      const [created] = await tx
        .insert(financialAccountsTable)
        .values({
          workspaceId,
          name: cleanName,
          type: type ?? "checking",
          color: color ?? "#7C5AC2",
          initialBalance: bal,
          currentBalance: bal,
          isDefault: shouldBeDefault,
        })
        .returning();

      await recordFinanceAudit(tx, {
        workspaceId,
        actor: buildUiActor(req, userInfo, "POST /finance/accounts"),
        action: "created",
        entityType: "account",
        entityId: created.id,
        afterJson: created as unknown as Record<string, unknown>,
      });

      return created;
    });

    res.status(201).json({ account });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.put("/accounts/:id", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const userInfo = await getUserInfo(req, workspaceId);
    const id = req.params.id as string;

    const { name, type, color, isDefault, initialBalance } = req.body;
    const account = await db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(financialAccountsTable)
        .where(and(eq(financialAccountsTable.id, id), eq(financialAccountsTable.workspaceId, workspaceId)))
        .limit(1);
      if (!existing) return null;

      if (isDefault === true) {
        await tx
          .update(financialAccountsTable)
          .set({ isDefault: false, updatedAt: new Date() })
          .where(eq(financialAccountsTable.workspaceId, workspaceId));
      }

      const patch: Record<string, unknown> = { updatedAt: new Date() };
      if (name) patch.name = name;
      if (type) patch.type = type;
      if (color) patch.color = color;
      if (isDefault !== undefined) patch.isDefault = Boolean(isDefault);
      if (typeof initialBalance === "number" && Number.isFinite(initialBalance)) {
        const diff = Math.round(initialBalance) - existing.initialBalance;
        patch.initialBalance = Math.round(initialBalance);
        patch.currentBalance = existing.currentBalance + diff;
      }

      const [updated] = await tx
        .update(financialAccountsTable)
        .set(patch)
        .where(and(eq(financialAccountsTable.id, id), eq(financialAccountsTable.workspaceId, workspaceId)))
        .returning();

      await recordFinanceAudit(tx, {
        workspaceId,
        actor: buildUiActor(req, userInfo, "PUT /finance/accounts/:id"),
        action: "updated",
        entityType: "account",
        entityId: updated.id,
        beforeJson: existing as unknown as Record<string, unknown>,
        afterJson: updated as unknown as Record<string, unknown>,
      });

      return updated;
    });

    if (!account) { res.status(404).json({ error: "Account not found" }); return; }
    res.json({ account });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/accounts/:id/reconcile-orphans", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const userInfo = await getUserInfo(req, workspaceId);
    const id = req.params.id as string;
    const recalculateBalance = req.body?.recalculateBalance !== false;

    const result = await reconcileOrphanTransactions({
      workspaceId,
      targetAccountId: id,
      recalculateBalance,
      actor: buildUiActor(req, userInfo, "POST /finance/accounts/:id/reconcile-orphans"),
    });

    res.json({ ok: true, ...result });
  } catch (err) {
    sendDomainError(res, err);
  }
});

router.delete("/accounts/:id", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const id = req.params.id as string;

    // Governança Contábil: verificar se existem lançamentos vinculados
    const [txCount] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(financialTransactionsTable)
      .where(and(eq(financialTransactionsTable.accountId, id), isNull(financialTransactionsTable.deletedAt)));

    if (txCount && txCount.count > 0) {
      // Se possui lançamentos, NUNCA exclui fisicamente para manter o histórico e a auditoria
      await db
        .update(financialAccountsTable)
        .set({ isActive: false, updatedAt: new Date() })
        .where(and(eq(financialAccountsTable.id, id), eq(financialAccountsTable.workspaceId, workspaceId)));
      res.json({ success: true, archived: true, message: "Conta bancária desativada (histórico contábil preservado)." });
    } else {
      // Se não possui nenhum lançamento (conta de teste ou criada por engano), remoção limpa
      await db
        .delete(financialAccountsTable)
        .where(and(eq(financialAccountsTable.id, id), eq(financialAccountsTable.workspaceId, workspaceId)));
      res.json({ success: true, archived: false, message: "Conta removida com sucesso." });
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// CATEGORIES
// ─────────────────────────────────────────────────────────────────────────────

router.get("/categories", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }

    const categories = await db
      .select()
      .from(financialCategoriesTable)
      .where(eq(financialCategoriesTable.workspaceId, workspaceId))
      .orderBy(financialCategoriesTable.name);

    res.json({ categories });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/categories", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }

    const { name, color, type } = req.body;
    if (!name) { res.status(400).json({ error: "name is required" }); return; }

    const [category] = await db
      .insert(financialCategoriesTable)
      .values({ workspaceId, name, color: color ?? "#7C5AC2", type: type ?? "both" })
      .returning();

    res.status(201).json({ category });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.delete("/categories/:id", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const id = req.params.id as string;

    await db
      .delete(financialCategoriesTable)
      .where(and(eq(financialCategoriesTable.id, id), eq(financialCategoriesTable.workspaceId, workspaceId), eq(financialCategoriesTable.isDefault, false)));

    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// CLIENTS
// ─────────────────────────────────────────────────────────────────────────────

router.get("/clients", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }

    const [rows, indicacoes] = await Promise.all([
      db
        .select({
          client: clientsTable,
          projectName: projectsTable.name,
          projectColor: projectsTable.color,
        })
        .from(clientsTable)
        .leftJoin(projectsTable, eq(clientsTable.projectId, projectsTable.id))
        .where(eq(clientsTable.workspaceId, workspaceId))
        .orderBy(clientsTable.name),
      db.select().from(indicacoesTable).where(eq(indicacoesTable.workspaceId, workspaceId)),
    ]);

    const nameById = new Map(rows.map((r) => [r.client.id, r.client.name]));

    const filterTypeRaw = (req.query.clientType ?? req.query.tipo_cliente) as string | undefined;
    const filterType = filterTypeRaw && filterTypeRaw !== "all" && filterTypeRaw !== "todos"
      ? normalizeClientType(filterTypeRaw)
      : null;

    const allClientsList = rows.map(r => {
      const feitas = indicacoes.filter((i) => i.clienteIndicadorId === r.client.id);
      return {
        ...r.client,
        clientType: r.client.clientType ?? "normal",
        tipo_cliente: r.client.clientType ?? "normal",
        data_conversao: formatDateISO(r.client.convertedToNormalAt),
        projectName: r.projectName ?? undefined,
        projectColor: r.projectColor ?? undefined,
        indicadoPorNome: r.client.indicadoPorClienteId ? (nameById.get(r.client.indicadoPorClienteId) ?? null) : null,
        indicacoesFeitasCount: feitas.length,
        abonosPendentesCount: feitas.filter((i) => i.status === "abono_gerado").length,
        abonosAplicadosCount: feitas.filter((i) => i.status === "abono_aplicado").length,
      };
    });

    const clients = filterType
      ? allClientsList.filter((c) => c.clientType === filterType)
      : allClientsList;

    res.json({
      clients,
      summary: summarizeClientsByType(rows.map((r) => r.client)),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/clients", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const userInfo = await getUserInfo(req, workspaceId);

    const {
      name, document, email, phone, notes, whatsappOptIn, projectId, responsibleUserId,
      indicadoPorClienteId, indicado_por_cliente_id, clientType, tipo_cliente,
    } = req.body;
    if (!name) { res.status(400).json({ error: "name is required" }); return; }
    if (whatsappOptIn !== undefined && typeof whatsappOptIn !== "boolean") {
      res.status(400).json({ error: "whatsappOptIn must be a boolean" }); return;
    }

    const normalizedClientType = normalizeClientType(clientType ?? tipo_cliente, "normal");
    const referrerId = (indicadoPorClienteId ?? indicado_por_cliente_id ?? null) as string | null;
    const actor = buildUiActor(req, userInfo, "POST /finance/clients");

    const result = await db.transaction(async (tx) => {
      const [client] = await tx
        .insert(clientsTable)
        .values({
          workspaceId, name, document, email, phone, notes,
          clientType: normalizedClientType,
          whatsappOptIn: whatsappOptIn === true,
          whatsappOptInAt: whatsappOptIn === true ? new Date() : null,
          projectId: projectId || null,
          responsibleUserId: responsibleUserId || null,
          indicadoPorClienteId: referrerId || null,
        })
        .returning();

      let indicacao = null;
      if (referrerId) {
        const reg = await registerReferralInTx(tx, {
          workspaceId,
          clienteIndicadorId: referrerId,
          clienteIndicadoId: client.id,
          actor,
        });
        indicacao = reg.indicacao;
      }

      return { client, indicacao };
    });

    res.status(201).json(result);
  } catch (err) {
    sendDomainError(res, err);
  }
});

router.put("/clients/:id", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const userInfo = await getUserInfo(req, workspaceId);
    const id = req.params.id as string;

    const {
      name, document, email, phone, notes, status, whatsappOptIn, projectId, responsibleUserId,
      indicadoPorClienteId, indicado_por_cliente_id, reason, motivo,
      clientType, tipo_cliente, conversionDate, data_conversao, generateCharges, gerar_cobrancas,
    } = req.body;
    if (whatsappOptIn !== undefined && typeof whatsappOptIn !== "boolean") {
      res.status(400).json({ error: "whatsappOptIn must be a boolean" }); return;
    }
    if (phone !== undefined && phone !== null && typeof phone !== "string") {
      res.status(400).json({ error: "phone must be a string or null" }); return;
    }
    const [existing] = await db.select()
      .from(clientsTable)
      .where(and(eq(clientsTable.id, id), eq(clientsTable.workspaceId, workspaceId)))
      .limit(1);
    if (!existing) { res.status(404).json({ error: "Client not found" }); return; }

    const incomingTypeRaw = clientType !== undefined ? clientType : tipo_cliente;
    const nextClientType = incomingTypeRaw !== undefined
      ? normalizeClientType(incomingTypeRaw)
      : normalizeClientType(existing.clientType, "normal");
    const conversionDateRaw = conversionDate ?? data_conversao ?? null;
    const conversionDateISO =
      conversionDateRaw !== null && conversionDateRaw !== undefined && String(conversionDateRaw).trim() !== ""
        ? formatDateISO(parseIsoDateToNoonUtc(conversionDateRaw, "data_conversao"))
        : null;

    const phoneChanged = phone !== undefined
      && normalizeWhatsAppPhone(phone) !== normalizeWhatsAppPhone(existing.phone);
    const optInUpdate = phoneChanged
      ? { whatsappOptIn: false, whatsappOptInAt: null }
      : whatsappOptIn === undefined ? {} : {
        whatsappOptIn,
        whatsappOptInAt: whatsappOptIn ? sql`coalesce(${clientsTable.whatsappOptInAt}, now())` : null,
      };
    const referrerInput = indicadoPorClienteId !== undefined ? indicadoPorClienteId : indicado_por_cliente_id;
    const actor = buildUiActor(req, userInfo, "PUT /finance/clients/:id");

    const updatedResult = await db.transaction(async (tx) => {
      let [client] = await tx
        .update(clientsTable)
        .set({
          name, document, email, phone, notes, status,
          projectId: projectId ?? undefined,
          ...(responsibleUserId !== undefined ? { responsibleUserId: responsibleUserId || null } : {}),
          ...optInUpdate,
          updatedAt: new Date(),
        })
        .where(and(eq(clientsTable.id, id), eq(clientsTable.workspaceId, workspaceId)))
        .returning();

      let transition = null;
      if (nextClientType !== (existing.clientType ?? "normal")) {
        transition = await applyClientTypeTransitionInTx(tx, {
          workspaceId,
          client,
          nextType: nextClientType,
          conversionDateISO,
          generateChargesOnConvertToNormal: (generateCharges ?? gerar_cobrancas) !== false,
          reason: typeof reason === "string" ? reason : typeof motivo === "string" ? motivo : null,
        });
        client = transition.client;
        await recordFinanceAudit(tx, {
          workspaceId,
          actor,
          action: "client_type_changed",
          entityType: "client",
          entityId: client.id,
          beforeJson: { clientType: existing.clientType, convertedToNormalAt: existing.convertedToNormalAt },
          afterJson: { clientType: client.clientType, convertedToNormalAt: client.convertedToNormalAt },
        });
      }

      if (status === "inactive" && existing.status !== "inactive") {
        const cancelled = await cancelClientInTx(tx, {
          workspaceId,
          clientId: id,
          reason: typeof reason === "string" ? reason : typeof motivo === "string" ? motivo : null,
          actor,
        });
        return { client: cancelled.client, transition };
      }

      if (referrerInput && referrerInput !== existing.indicadoPorClienteId) {
        await registerReferralInTx(tx, {
          workspaceId,
          clienteIndicadorId: String(referrerInput),
          clienteIndicadoId: id,
          actor,
          triggerIfAlreadyPaid: true,
        });
        const [refreshed] = await tx.select().from(clientsTable).where(eq(clientsTable.id, id)).limit(1);
        return { client: refreshed ?? client, transition };
      }

      return { client, transition };
    });

    if (!updatedResult?.client) { res.status(404).json({ error: "Client not found" }); return; }
    res.json({ client: updatedResult.client, transition: updatedResult.transition });
  } catch (err) {
    sendDomainError(res, err);
  }
});

router.post("/clients/:id/cancel", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const userInfo = await getUserInfo(req, workspaceId);
    const id = req.params.id as string;
    const reason = typeof req.body?.reason === "string" ? req.body.reason : typeof req.body?.motivo === "string" ? req.body.motivo : null;
    const cancelOverdue = req.body?.cancelOverdue === true || req.body?.cancelar_vencidos === true;

    const result = await db.transaction((tx) =>
      cancelClientInTx(tx, {
        workspaceId,
        clientId: id,
        reason,
        cancelOverdue,
        actor: buildUiActor(req, userInfo, "POST /finance/clients/:id/cancel"),
      }),
    );

    res.json({ ok: true, ...result });
  } catch (err) {
    sendDomainError(res, err);
  }
});

router.delete("/clients/:id", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const userInfo = await getUserInfo(req, workspaceId);
    const id = req.params.id as string;

    const [client] = await db
      .select({ id: clientsTable.id, name: clientsTable.name })
      .from(clientsTable)
      .where(and(eq(clientsTable.id, id), eq(clientsTable.workspaceId, workspaceId)))
      .limit(1);

    if (!client) { res.status(404).json({ error: "Cliente não encontrado" }); return; }

    // Verifica se possui transações, vendas ou indicações vinculadas
    const [[txCount], [salesCount], [refCount]] = await Promise.all([
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(financialTransactionsTable)
        .where(and(eq(financialTransactionsTable.clientId, id), eq(financialTransactionsTable.workspaceId, workspaceId), isNull(financialTransactionsTable.deletedAt))),
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(clientSalesTable)
        .where(and(eq(clientSalesTable.clientId, id), eq(clientSalesTable.workspaceId, workspaceId))),
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(indicacoesTable)
        .where(and(
          eq(indicacoesTable.workspaceId, workspaceId),
          or(eq(indicacoesTable.clienteIndicadorId, id), eq(indicacoesTable.clienteIndicadoId, id)),
        )),
    ]);

    const hasHistory = Boolean((txCount && txCount.count > 0) || (salesCount && salesCount.count > 0) || (refCount && refCount.count > 0));

    if (hasHistory) {
      // Governança Contábil: cancela contrato, vendas, lançamentos futuros pendentes e créditos/indicações em aberto
      const summary = await db.transaction((tx) =>
        cancelClientInTx(tx, {
          workspaceId,
          clientId: id,
          reason: typeof req.body?.reason === "string" ? req.body.reason : "Cancelamento de cliente",
          cancelOverdue: req.body?.cancelOverdue === true || req.body?.cancelar_vencidos === true,
          actor: buildUiActor(req, userInfo, "DELETE /finance/clients/:id"),
        }),
      );

      res.json({
        ok: true,
        archived: true,
        summary,
        message: `Contrato de "${client.name}" cancelado com sucesso. Histórico financeiro preservado, lançamentos futuros e créditos de indicação não usados cancelados.`,
      });
    } else {
      // Cliente sem histórico vinculado: remoção completa e definitiva
      await db.transaction(async (tx) => {
        await tx
          .delete(clientContractsTable)
          .where(and(eq(clientContractsTable.clientId, id), eq(clientContractsTable.workspaceId, workspaceId)));

        await tx
          .delete(whatsappMessagesTable)
          .where(and(eq(whatsappMessagesTable.clientId, id), eq(whatsappMessagesTable.workspaceId, workspaceId)));

        await tx
          .delete(clientsTable)
          .where(and(eq(clientsTable.id, id), eq(clientsTable.workspaceId, workspaceId)));
      });

      res.json({
        ok: true,
        deleted: true,
        message: `Cliente "${client.name}" excluído definitivamente com sucesso.`,
      });
    }
  } catch (err) {
    sendDomainError(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// INDICAÇÕES DE CLIENTES & ABONOS DE MENSALIDADE
// ─────────────────────────────────────────────────────────────────────────────

router.get("/indicacoes", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }

    const [rows, clients, txs] = await Promise.all([
      db
        .select()
        .from(indicacoesTable)
        .where(eq(indicacoesTable.workspaceId, workspaceId))
        .orderBy(desc(indicacoesTable.createdAt)),
      db.select({ id: clientsTable.id, name: clientsTable.name, status: clientsTable.status }).from(clientsTable).where(eq(clientsTable.workspaceId, workspaceId)),
      db.select().from(financialTransactionsTable).where(and(eq(financialTransactionsTable.workspaceId, workspaceId), isNull(financialTransactionsTable.deletedAt))),
    ]);

    const clientMap = new Map(clients.map((c) => [c.id, c]));
    const txMap = new Map(txs.map((t) => [t.id, t]));

    let filtered = rows;
    if (typeof req.query.status === "string" && req.query.status.trim()) {
      filtered = filtered.filter((r) => r.status === req.query.status);
    }
    if (typeof req.query.indicador_id === "string" && req.query.indicador_id.trim()) {
      filtered = filtered.filter((r) => r.clienteIndicadorId === req.query.indicador_id);
    }
    if (typeof req.query.indicado_id === "string" && req.query.indicado_id.trim()) {
      filtered = filtered.filter((r) => r.clienteIndicadoId === req.query.indicado_id);
    }

    const indicacoes = filtered.map((r) => {
      const indicador = clientMap.get(r.clienteIndicadorId);
      const indicado = clientMap.get(r.clienteIndicadoId);
      const abonadoTx = r.lancamentoAbonadoId ? txMap.get(r.lancamentoAbonadoId) ?? null : null;
      return {
        ...r,
        indicadorNome: indicador?.name ?? null,
        indicadorStatus: indicador?.status ?? null,
        indicadoNome: indicado?.name ?? null,
        indicadoStatus: indicado?.status ?? null,
        mensalidadeAbonada: abonadoTx
          ? {
              id: abonadoTx.id,
              description: abonadoTx.description,
              amount: abonadoTx.amount,
              dueDate: abonadoTx.dueDate,
              referenceMonth: abonadoTx.referenceMonth,
              status: abonadoTx.status,
              motivoAbono: abonadoTx.motivoAbono,
              pauseBilling: abonadoTx.pauseBilling,
            }
          : null,
      };
    });

    res.json({ indicacoes });
  } catch (err) {
    sendDomainError(res, err);
  }
});

router.post("/indicacoes", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const userInfo = await getUserInfo(req, workspaceId);

    const clienteIndicadorId = req.body?.clienteIndicadorId ?? req.body?.cliente_indicador_id;
    const clienteIndicadoId = req.body?.clienteIndicadoId ?? req.body?.cliente_indicado_id;
    const vendaIndicadoId = req.body?.vendaIndicadoId ?? req.body?.venda_indicado_id ?? null;
    const observacoes = req.body?.observacoes ?? req.body?.notes ?? null;

    if (!clienteIndicadorId || !clienteIndicadoId) {
      res.status(400).json({ error: "cliente_indicador_id e cliente_indicado_id são obrigatórios" });
      return;
    }

    const result = await db.transaction((tx) =>
      registerReferralInTx(tx, {
        workspaceId,
        clienteIndicadorId: String(clienteIndicadorId),
        clienteIndicadoId: String(clienteIndicadoId),
        vendaIndicadoId: vendaIndicadoId ? String(vendaIndicadoId) : null,
        observacoes: typeof observacoes === "string" ? observacoes : null,
        actor: buildUiActor(req, userInfo, "POST /finance/indicacoes"),
        triggerIfAlreadyPaid: true,
      }),
    );

    res.status(201).json(result);
  } catch (err) {
    sendDomainError(res, err);
  }
});

router.post("/indicacoes/:id/aplicar-abono", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const userInfo = await getUserInfo(req, workspaceId);
    if (!userInfo || !["owner", "admin", "ceo", "cto"].includes(userInfo.role)) {
      res.status(403).json({ error: "Apenas sócios/administradores podem aplicar abono manual." });
      return;
    }

    const indicacaoId = req.params.id as string;
    const transactionId = req.body?.lancamento_id ?? req.body?.transactionId ?? null;
    const motivo = String(req.body?.motivo ?? "").trim();
    const excecaoAprovada = req.body?.excecao_aprovada === true || req.body?.excecaoAprovada === true;
    const restaurarSeExcluido = req.body?.restaurar_se_excluido === true || req.body?.restaurarSeExcluido === true;

    const applied = await applyManualAbono({
      workspaceId,
      indicacaoId,
      transactionId: transactionId ? String(transactionId) : null,
      motivo,
      excecaoAprovada,
      restaurarSeExcluido,
      actor: buildUiActor(req, userInfo, "POST /finance/indicacoes/:id/aplicar-abono"),
    });

    res.json({ ok: true, ...applied });
  } catch (err) {
    sendDomainError(res, err);
  }
});

router.post("/clients/:id/reactivate", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const id = req.params.id as string;

    const [client] = await db
      .select({ id: clientsTable.id, name: clientsTable.name })
      .from(clientsTable)
      .where(and(eq(clientsTable.id, id), eq(clientsTable.workspaceId, workspaceId)))
      .limit(1);

    if (!client) { res.status(404).json({ error: "Cliente não encontrado" }); return; }

    const userInfo = await getUserInfo(req, workspaceId);
    // Reativar cliente nunca ressuscita lançamentos cancelados nem contratos encerrados
    await db.transaction(async (tx) => {
      await tx
        .update(clientsTable)
        .set({ status: "active", updatedAt: new Date() })
        .where(and(eq(clientsTable.id, id), eq(clientsTable.workspaceId, workspaceId)));

      await recordFinanceAudit(tx, {
        workspaceId,
        actor: buildUiActor(req, userInfo, "POST /finance/clients/:id/reactivate"),
        action: "reactivated",
        entityType: "client",
        entityId: id,
        beforeJson: { status: "inactive" },
        afterJson: { status: "active", ressuscita_lancamentos_cancelados: false },
      });
    });

    res.json({
      ok: true,
      message: `Cliente "${client.name}" reativado com sucesso (lançamentos cancelados preservados).`,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// CLIENT CONTRACTS — Configuração de faturamento por cliente/produto
// ─────────────────────────────────────────────────────────────────────────────

// GET /finance/projects/:projectId/clients — clientes de um projeto com contrato
router.get("/projects/:projectId/clients", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const projectId = req.params.projectId as string;

    // 1. Busca contratos ativos ou existentes deste projeto
    const contracts = await db
      .select()
      .from(clientContractsTable)
      .where(and(
        eq(clientContractsTable.workspaceId, workspaceId),
        eq(clientContractsTable.projectId, projectId),
      ));

    const contractByClientId = new Map(contracts.map(c => [c.clientId, c]));
    const sales = await db.select({ clientId: clientSalesTable.clientId }).from(clientSalesTable)
      .where(and(eq(clientSalesTable.workspaceId, workspaceId), eq(clientSalesTable.projectId, projectId)));
    const clientIdsWithContract = [...new Set([...contracts.map(c => c.clientId), ...sales.map(s => s.clientId)])];

    // 2. Busca clientes vinculados diretamente via clientsTable.projectId OU via clientContractsTable.projectId
    const whereConditions = [
      eq(clientsTable.workspaceId, workspaceId),
      clientIdsWithContract.length > 0
        ? or(eq(clientsTable.projectId, projectId), inArray(clientsTable.id, clientIdsWithContract))
        : eq(clientsTable.projectId, projectId),
    ];

    const clients = await db
      .select()
      .from(clientsTable)
      .where(and(...whereConditions))
      .orderBy(clientsTable.name);

    // 3. Verifica se os clientes possuem faturas em atraso
    const overdueTransactions = await db
      .select({ clientId: financialTransactionsTable.clientId })
      .from(financialTransactionsTable)
      .where(and(
        eq(financialTransactionsTable.workspaceId, workspaceId),
        eq(financialTransactionsTable.type, "inflow"),
        eq(financialTransactionsTable.status, "pending"),
        isNull(financialTransactionsTable.deletedAt),
        lt(financialTransactionsTable.dueDate, new Date())
      ));

    const overdueClientIds = new Set(overdueTransactions.map(t => t.clientId).filter(Boolean));

    const result = clients.map(c => ({
      ...c,
      contract: contractByClientId.get(c.id) ?? null,
      pendingOverdue: overdueClientIds.has(c.id),
    }));

    res.json({ clients: result });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// GET /finance/clients/:id/contract — contrato vigente de um cliente (legado + vendas/assinaturas modernas)
router.get("/clients/:id/contract", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const id = req.params.id as string;

    const [[contract], sales] = await Promise.all([
      db
        .select()
        .from(clientContractsTable)
        .where(and(eq(clientContractsTable.clientId, id), eq(clientContractsTable.workspaceId, workspaceId)))
        .orderBy(desc(clientContractsTable.createdAt))
        .limit(1),
      db
        .select({
          sale: clientSalesTable,
          projectName: projectsTable.name,
        })
        .from(clientSalesTable)
        .leftJoin(projectsTable, eq(clientSalesTable.projectId, projectsTable.id))
        .where(and(eq(clientSalesTable.clientId, id), eq(clientSalesTable.workspaceId, workspaceId)))
        .orderBy(desc(clientSalesTable.createdAt)),
    ]);

    const saleIds = sales.map((s) => s.sale.id);
    const items = saleIds.length
      ? await db.select().from(saleItemsTable).where(inArray(saleItemsTable.saleId, saleIds))
      : [];
    const mods = saleIds.length
      ? await db
          .select({
            saleItemId: saleModulesTable.saleItemId,
            price: saleModulesTable.price,
            endDate: saleModulesTable.endDate,
            moduleName: saasModulesTable.name,
          })
          .from(saleModulesTable)
          .innerJoin(saasModulesTable, eq(saleModulesTable.moduleId, saasModulesTable.id))
          .innerJoin(saleItemsTable, eq(saleModulesTable.saleItemId, saleItemsTable.id))
          .where(inArray(saleItemsTable.saleId, saleIds))
      : [];

    const activeSales = sales.map(({ sale, projectName }) => {
      const saleItemsList = items
        .filter((i) => i.saleId === sale.id)
        .map((item) => {
          const itemMods = mods.filter((m) => m.saleItemId === item.id && !m.endDate);
          const monthlyAmount =
            item.kind === "subscription"
              ? itemMods.length > 0
                ? itemMods.reduce((s, m) => s + m.price, 0)
                : (item.fixedAmount ?? 0)
              : 0;
          return {
            ...item,
            monthlyAmount,
            modules: itemMods,
          };
        });
      return {
        ...sale,
        projectName,
        items: saleItemsList,
      };
    });

    // If no legacy contract exists, synthesize a prefill view from the active subscription so the modal never opens empty!
    let resolvedContract: any = contract ?? null;
    if (!resolvedContract) {
      const activeSubSale = activeSales.find((s) => s.status === "active" && s.items.some((i) => i.kind === "subscription"));
      const activeSubItem = activeSubSale?.items.find((i) => i.kind === "subscription");
      if (activeSubSale && activeSubItem) {
        resolvedContract = {
          id: activeSubItem.id,
          source: "client_sales",
          saleId: activeSubSale.id,
          clientId: id,
          projectId: activeSubSale.projectId,
          monthlyAmount: activeSubItem.monthlyAmount,
          billingDay: activeSubItem.billingDay,
          billingCycleMonths: 1,
          contractStartDate: activeSubItem.startDate,
          contractEndDate: activeSubItem.endDate,
          totalInstallments: null,
          installmentsPaid: 0,
          status: activeSubItem.status,
          notes: activeSubSale.notes,
        };
      }
    }

    res.json({ contract: resolvedContract, activeSales });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// PUT /finance/clients/:id/contract — criar ou atualizar contrato de um cliente
router.put("/clients/:id/contract", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const clientId = req.params.id as string;

    const {
      projectId, monthlyAmount, billingDay, billingCycleMonths,
      contractStartDate, contractEndDate, totalInstallments, notes,
    } = req.body;

    if (!projectId) { res.status(400).json({ error: "projectId is required" }); return; }
    if (monthlyAmount === undefined || monthlyAmount < 0) {
      res.status(400).json({ error: "monthlyAmount must be >= 0" }); return;
    }

    // Verifica se o cliente pertence ao workspace
    const [client] = await db
      .select({ id: clientsTable.id })
      .from(clientsTable)
      .where(and(eq(clientsTable.id, clientId), eq(clientsTable.workspaceId, workspaceId)))
      .limit(1);
    if (!client) { res.status(404).json({ error: "Client not found" }); return; }

    // Upsert: busca contrato existente para aquele cliente/projeto
    const [existing] = await db
      .select({ id: clientContractsTable.id })
      .from(clientContractsTable)
      .where(and(
        eq(clientContractsTable.clientId, clientId),
        eq(clientContractsTable.projectId, projectId),
        eq(clientContractsTable.workspaceId, workspaceId),
      ))
      .limit(1);

    let contract;
    const payload = {
      monthlyAmount: Math.round(monthlyAmount),
      billingDay: billingDay ?? 1,
      billingCycleMonths: billingCycleMonths ?? 1,
      contractStartDate: contractStartDate ? new Date(contractStartDate) : null,
      contractEndDate: contractEndDate ? new Date(contractEndDate) : null,
      totalInstallments: totalInstallments ?? null,
      notes: notes ?? null,
      status: "active" as const,
      updatedAt: new Date(),
    };

    if (existing) {
      [contract] = await db
        .update(clientContractsTable)
        .set(payload)
        .where(eq(clientContractsTable.id, existing.id))
        .returning();
    } else {
      [contract] = await db
        .insert(clientContractsTable)
        .values({ workspaceId, clientId, projectId, ...payload })
        .returning();
    }

    // Garante que o cliente está vinculado ao projeto
    await db
      .update(clientsTable)
      .set({ projectId, updatedAt: new Date() })
      .where(eq(clientsTable.id, clientId));

    res.json({ contract });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// POST /finance/clients/:id/contract/generate-installments — gera parcelas/faturas automáticas
router.post("/clients/:id/contract/generate-installments", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const clientId = req.params.id as string;
    const { months = 3 } = req.body; // quantos meses gerar, default 3

    // Busca contrato ativo
    const [contract] = await db
      .select()
      .from(clientContractsTable)
      .where(and(
        eq(clientContractsTable.clientId, clientId),
        eq(clientContractsTable.workspaceId, workspaceId),
        eq(clientContractsTable.status, "active"),
      ))
      .limit(1);

    if (!contract) { res.status(404).json({ error: "No active contract found for this client" }); return; }

    const [clientData] = await db
      .select({ name: clientsTable.name, clientType: clientsTable.clientType })
      .from(clientsTable)
      .where(eq(clientsTable.id, clientId))
      .limit(1);

    if (isNonBillableClientType(clientData?.clientType)) {
      res.status(409).json({
        error: `Cliente classificado como ${clientData?.clientType} (não cobrável) não gera cobranças. Converta-o para normal primeiro.`,
      });
      return;
    }

    const defaultAccountId = await resolveDefaultAccountId(db, workspaceId);
    const created: any[] = [];
    const now = new Date();

    for (let i = 0; i < months; i++) {
      const dueDate = new Date(Date.UTC(now.getFullYear(), now.getMonth() + i, contract.billingDay, 12, 0, 0));
      // Ajusta para dia válido no mês
      while (dueDate.getUTCDate() !== contract.billingDay && dueDate.getUTCDate() > 28) {
        dueDate.setUTCDate(dueDate.getUTCDate() - 1);
      }

      const description = `${clientData?.name ?? "Cliente"} — Mensalidade ${String(dueDate.getUTCMonth() + 1).padStart(2, "0")}/${dueDate.getUTCFullYear()}`;

      const [tx] = await db
        .insert(financialTransactionsTable)
        .values({
          workspaceId,
          type: "inflow",
          status: "pending",
          description,
          amount: contract.monthlyAmount,
          dueDate,
          accountId: defaultAccountId,
          costType: null,
          clientId,
          projectId: contract.projectId,
          revenueType: contract.totalInstallments === null ? "recurring" : "one_time",
          referenceMonth: `${dueDate.getUTCFullYear()}-${String(dueDate.getUTCMonth() + 1).padStart(2, "0")}`,
          isRecurring: contract.totalInstallments === null,
          recurringInterval: contract.totalInstallments === null ? "monthly" : null,
          installmentNumber: contract.totalInstallments ? (contract.installmentsPaid + i + 1) : null,
          installmentsTotal: contract.totalInstallments ?? null,
          approvalStatus: "approved",
        })
        .returning();

      created.push(tx);
    }

    if (contract.totalInstallments === null && created.length > 0) {
      await db.transaction((tx) =>
        applyPendingReferralCreditsForClientInTx(tx, {
          workspaceId,
          referrerClientId: clientId,
        }),
      );
    }

    res.json({ created, count: created.length });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// TRANSACTIONS
// ─────────────────────────────────────────────────────────────────────────────

router.get("/transactions", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }

    const includeDeleted = req.query.includeDeleted === "true";
    const onlyDeleted = req.query.onlyDeleted === "true";

    const baseCondition = onlyDeleted
      ? and(eq(financialTransactionsTable.workspaceId, workspaceId), isNotNull(financialTransactionsTable.deletedAt))
      : includeDeleted
        ? eq(financialTransactionsTable.workspaceId, workspaceId)
        : and(eq(financialTransactionsTable.workspaceId, workspaceId), isNull(financialTransactionsTable.deletedAt));

    const transactions = await db
      .select({
        transaction: financialTransactionsTable,
        categoryName: financialCategoriesTable.name,
        categoryColor: financialCategoriesTable.color,
        clientName: clientsTable.name,
        projectName: projectsTable.name,
        projectColor: projectsTable.color,
        accountName: financialAccountsTable.name,
        accountColor: financialAccountsTable.color,
        partnerName: usersTable.name,
      })
      .from(financialTransactionsTable)
      .leftJoin(financialCategoriesTable, eq(financialTransactionsTable.categoryId, financialCategoriesTable.id))
      .leftJoin(clientsTable, eq(financialTransactionsTable.clientId, clientsTable.id))
      .leftJoin(projectsTable, eq(financialTransactionsTable.projectId, projectsTable.id))
      .leftJoin(financialAccountsTable, eq(financialTransactionsTable.accountId, financialAccountsTable.id))
      .leftJoin(usersTable, eq(financialTransactionsTable.partnerId, usersTable.id))
      .where(baseCondition)
      .orderBy(desc(financialTransactionsTable.dueDate));

    const todayISO = todaySaoPauloISO();
    let enriched = transactions.map(row => {
      const overdue = computeOverdueInfo(row.transaction, todayISO);
      return {
        ...row.transaction,
        computedStatus: overdue.computedStatus,
        daysOverdue: overdue.dias_atraso,
        categoryName: row.categoryName,
        categoryColor: row.categoryColor,
        clientName: row.clientName,
        projectName: row.projectName,
        projectColor: row.projectColor,
        accountName: row.accountName,
        accountColor: row.accountColor,
        partnerName: row.partnerName,
      };
    });

    // Optional server-side filtering
    const qType = typeof req.query.type === "string" ? req.query.type : null;
    const qStatus = typeof req.query.status === "string" ? req.query.status : null;
    const qOverdue = req.query.overdue === "true";
    const qFrom = typeof req.query.from === "string" ? req.query.from : null;
    const qTo = typeof req.query.to === "string" ? req.query.to : null;
    const qClientId = typeof req.query.clientId === "string" ? req.query.clientId : null;
    const qPartnerId = typeof req.query.partnerId === "string" ? req.query.partnerId : null;
    const qProjectId = typeof req.query.projectId === "string" ? req.query.projectId : null;
    const qAccountId = typeof req.query.accountId === "string" ? req.query.accountId : null;
    const qSearch = typeof req.query.search === "string" ? req.query.search.trim().toLowerCase() : null;

    if (qType) enriched = enriched.filter((t) => t.type === qType);
    if (qStatus) enriched = enriched.filter((t) => t.status === qStatus || t.computedStatus === qStatus);
    if (qOverdue) enriched = enriched.filter((t) => t.computedStatus === "overdue");
    if (qFrom) enriched = enriched.filter((t) => (formatDateISO(t.dueDate) ?? "") >= qFrom);
    if (qTo) enriched = enriched.filter((t) => (formatDateISO(t.dueDate) ?? "") <= qTo);
    if (qClientId) enriched = enriched.filter((t) => t.clientId === qClientId);
    if (qPartnerId) enriched = enriched.filter((t) => t.partnerId === qPartnerId);
    if (qProjectId) enriched = enriched.filter((t) => t.projectId === qProjectId);
    if (qAccountId) enriched = enriched.filter((t) => (qAccountId === "none" ? !t.accountId : t.accountId === qAccountId));
    if (qSearch) {
      enriched = enriched.filter((t) =>
        t.description.toLowerCase().includes(qSearch) ||
        (t.clientName ?? "").toLowerCase().includes(qSearch) ||
        (t.partnerName ?? "").toLowerCase().includes(qSearch) ||
        (t.supplierName ?? "").toLowerCase().includes(qSearch) ||
        (t.categoryName ?? "").toLowerCase().includes(qSearch)
      );
    }

    if (req.query.sort === "dueDate_asc") {
      enriched.sort((a, b) => new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime());
    }

    if (req.query.page || req.query.limit) {
      const page = Math.max(1, parseInt(String(req.query.page ?? "1"), 10) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit ?? "50"), 10) || 50));
      const total = enriched.length;
      const pages = total === 0 ? 0 : Math.ceil(total / limit);
      const start = (page - 1) * limit;
      res.json({
        transactions: enriched.slice(start, start + limit),
        pagination: { page, limit, total, pages },
      });
      return;
    }

    res.json({ transactions: enriched });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/transactions", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const userInfo = await getUserInfo(req, workspaceId);

    const {
      type, description, amount, dueDate,
      categoryId, clientId, projectId, accountId, partnerId, supplierName,
      costType, notes, status, paymentMethod, paidAt, receiptUrl, paymentNotes,
      isReimbursement, isRecurring, recurringInterval,
      installmentsTotal, isInstallmentBatch, installmentMode,
      pauseBilling,
    } = req.body;

    if (!type || !description || !amount || !dueDate) {
      res.status(400).json({ error: "type, description, amount, dueDate are required" });
      return;
    }

    if (type === "inflow" && clientId) {
      const [targetClient] = await db
        .select({ id: clientsTable.id, name: clientsTable.name, clientType: clientsTable.clientType })
        .from(clientsTable)
        .where(and(eq(clientsTable.id, clientId), eq(clientsTable.workspaceId, workspaceId)))
        .limit(1);
      if (targetClient && isNonBillableClientType(targetClient.clientType) && (status !== "paid" || isRecurring)) {
        res.status(409).json({
          error: `Cliente "${targetClient.name}" está classificado como ${targetClient.clientType} (não cobrável) e não gera cobranças/mensalidades. Converta para normal primeiro.`,
        });
        return;
      }
    }

    const sendClientMessage = parseRestClientMessageFlag(req.body);
    const normalizedCostType = normalizeCostTypeToDb(costType, type);
    const normalizedPaymentMethod = normalizePaymentMethodToDb(paymentMethod);
    const parsedDueDate =
      typeof dueDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(dueDate.trim())
        ? parseIsoDateToNoonUtc(dueDate, "dueDate")
        : new Date(dueDate);
    const actor = buildUiActor(req, userInfo, "POST /finance/transactions");

    const [rule] = await db
      .select()
      .from(financialApprovalRulesTable)
      .where(eq(financialApprovalRulesTable.workspaceId, workspaceId))
      .limit(1);

    const maxAuto = rule?.maxAutoApprovalAmount ?? 50000;
    const isExec = userInfo?.role === "ceo" || userInfo?.role === "cto" || userInfo?.role === "owner" || userInfo?.role === "admin";

    // ── CASE 1: Batch Installment Generation (ACID Transaction)
    if (isInstallmentBatch && installmentsTotal && Number(installmentsTotal) > 1) {
      const n = parseInt(installmentsTotal);
      const groupId = randomUUID();
      const baseDueDate = parsedDueDate;

      const isPerInstallment = installmentMode === "per_installment";
      const perInstallment = isPerInstallment ? amount : Math.floor(amount / n);
      const remainder = isPerInstallment ? 0 : amount - perInstallment * n;

      let batchClientMessageQueued = false;
      const createdList = await db.transaction(async (tx) => {
        const effectiveAccountId = accountId || (await resolveDefaultAccountId(tx, workspaceId));
        const list = [];
        for (let i = 1; i <= n; i++) {
          const instDueDate = addMonthsClamped(baseDueDate, i - 1);

          const instAmount = i === n ? perInstallment + remainder : perInstallment;
          const requiresApproval = type === "outflow" && instAmount > maxAuto && !isExec;
          const approvalStatus = requiresApproval ? "pending_approval" : "approved";
          const isFirstPaid = i === 1 && status === "paid" && !requiresApproval;

          const [txRecord] = await tx
            .insert(financialTransactionsTable)
            .values({
              workspaceId,
              type,
              description: `${description} (${i}/${n})`,
              amount: instAmount,
              dueDate: instDueDate,
              categoryId: categoryId || null,
              clientId: clientId || null,
              projectId: projectId || null,
              accountId: effectiveAccountId,
              partnerId: partnerId || null,
              supplierName: type === "outflow" ? (supplierName?.trim() || null) : null,
              costType: normalizedCostType,
              notes: notes || null,
              status: isFirstPaid ? "paid" : "pending",
              paymentMethod: normalizedPaymentMethod,
              paidAt: isFirstPaid && paidAt ? new Date(paidAt) : isFirstPaid ? new Date() : null,
              receiptUrl: receiptUrl || null,
              paymentNotes: paymentNotes?.trim() || null,
              approvalStatus,
              isReimbursement: isReimbursement ?? false,
              reimbursementStatus: isReimbursement ? "pending" : null,
              isRecurring: false,
              installmentNumber: i,
              installmentsTotal: n,
              installmentGroupId: groupId,
              pauseBilling: pauseBilling === true,
            })
            .returning();

          list.push(txRecord);

          if (isFirstPaid && effectiveAccountId) {
            const delta = type === "inflow" ? instAmount : -instAmount;
            await updateAccountBalance(tx, effectiveAccountId, delta);
          }

          await recordFinanceAudit(tx, {
            workspaceId,
            actor,
            action: "created",
            entityType: "transaction",
            entityId: txRecord.id,
            transactionId: txRecord.id,
            afterJson: txRecord as unknown as Record<string, unknown>,
            details: { batch: true, installment: i, total: n },
          });
          if (txRecord.type === "outflow") {
            if (txRecord.costType === "partner_withdrawal" && txRecord.status === "paid") {
              await enqueueWithdrawalAlert(tx, workspaceId, txRecord, userInfo?.userId ?? null);
            } else if (i === 1 || txRecord.status === "paid") {
              await enqueueExpenseAlert(tx, workspaceId, txRecord, userInfo?.userId ?? null, true);
            }
          } else if (txRecord.type === "inflow") {
            if (txRecord.status === "paid" && txRecord.clientId) {
              const queued = await enqueuePaymentReceipt(tx, workspaceId, txRecord, {
                sendClientReceipt: sendClientMessage,
              });
              if (queued) batchClientMessageQueued = true;
            } else if (i === 1 || txRecord.status === "paid") {
              await enqueueMovementAlert(tx, workspaceId, txRecord, userInfo?.userId ?? null, txRecord.status === "paid" ? "paid" : "registered");
            }
          }
        }
        return list;
      });

      triggerImmediateWorker();
      res.status(201).json({ transactions: createdList, clientMessageQueued: batchClientMessageQueued });
      return;
    }

    // ── CASE 2: Single Transaction (ACID Transaction)
    const requiresApproval = type === "outflow" && amount > maxAuto && !isExec;
    const approvalStatus = requiresApproval ? "pending_approval" : "approved";
    const effectiveStatus = requiresApproval ? "pending" : (status ?? "pending");
    const isPaid = effectiveStatus === "paid";

    let singleClientMessageQueued = false;
    const transaction = await db.transaction(async (tx) => {
      const effectiveAccountId = accountId || (await resolveDefaultAccountId(tx, workspaceId));
      const [record] = await tx
        .insert(financialTransactionsTable)
        .values({
          workspaceId,
          type,
          description,
          amount,
          dueDate: parsedDueDate,
          categoryId: categoryId || null,
          clientId: clientId || null,
          projectId: projectId || null,
          accountId: effectiveAccountId,
          partnerId: partnerId || null,
          supplierName: type === "outflow" ? (supplierName?.trim() || null) : null,
          costType: normalizedCostType,
          notes: notes || null,
          status: effectiveStatus,
          paymentMethod: normalizedPaymentMethod,
          paidAt: isPaid && paidAt ? new Date(paidAt) : isPaid ? new Date() : null,
          receiptUrl: receiptUrl || null,
          paymentNotes: paymentNotes?.trim() || null,
          approvalStatus,
          isReimbursement: isReimbursement ?? false,
          reimbursementStatus: isReimbursement ? "pending" : null,
          isRecurring: isRecurring ?? false,
          recurringInterval: recurringInterval || null,
          installmentNumber: req.body.installmentNumber ? parseInt(req.body.installmentNumber) : null,
          installmentsTotal: req.body.installmentsTotal ? parseInt(req.body.installmentsTotal) : null,
          pauseBilling: pauseBilling === true,
        })
        .returning();

      if (isPaid && effectiveAccountId) {
        const delta = type === "inflow" ? amount : -amount;
        await updateAccountBalance(tx, effectiveAccountId, delta);
      }

      await recordFinanceAudit(tx, {
        workspaceId,
        actor,
        action: "created",
        entityType: "transaction",
        entityId: record.id,
        transactionId: record.id,
        afterJson: record as unknown as Record<string, unknown>,
      });
      if (record.type === "outflow") {
        if (record.costType === "partner_withdrawal" && record.status === "paid") {
          await enqueueWithdrawalAlert(tx, workspaceId, record, userInfo?.userId ?? null);
        } else {
          await enqueueExpenseAlert(tx, workspaceId, record, userInfo?.userId ?? null, true);
        }
      } else if (record.type === "inflow") {
        if (record.status === "paid" && record.clientId) {
          await processReferralOnPaymentInTx(tx, { workspaceId, transaction: record, isPartial: false, actor });
          singleClientMessageQueued = await enqueuePaymentReceipt(tx, workspaceId, record, {
            sendClientReceipt: sendClientMessage,
          });
        } else if (record.status === "pending" && record.clientId && (record.isRecurring || record.revenueType === "recurring")) {
          await applyPendingReferralCreditsForClientInTx(tx, { workspaceId, referrerClientId: record.clientId, actor });
          await enqueueMovementAlert(tx, workspaceId, record, userInfo?.userId ?? null, "registered");
        } else {
          await enqueueMovementAlert(tx, workspaceId, record, userInfo?.userId ?? null, record.status === "paid" ? "paid" : "registered");
        }
      }
      return record;
    });

    triggerImmediateWorker();
    res.status(201).json({
      transaction: { ...transaction, computedStatus: computeStatus(transaction) },
      clientMessageQueued: singleClientMessageQueued,
    });
  } catch (err: any) {
    sendDomainError(res, err);
  }
});

router.put("/transactions/:id", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const userInfo = await getUserInfo(req, workspaceId);
    const id = req.params.id as string;

    const [existing] = await db
      .select()
      .from(financialTransactionsTable)
      .where(and(eq(financialTransactionsTable.id, id), eq(financialTransactionsTable.workspaceId, workspaceId), isNull(financialTransactionsTable.deletedAt)))
      .limit(1);

    if (!existing) { res.status(404).json({ error: "Transaction not found" }); return; }

    const {
      type, description, amount, dueDate,
      categoryId, clientId, projectId, accountId, partnerId, supplierName,
      costType, notes, status, paymentMethod, paidAt, receiptUrl, paymentNotes,
      isReimbursement, reimbursementStatus,
      isRecurring, recurringInterval, installmentNumber, installmentsTotal,
      pauseBilling,
    } = req.body;

    // Security: approvalStatus CANNOT be modified directly via PUT /transactions/:id
    // If expense requires approval and is pending, forbid marking as paid directly
    if (existing.approvalStatus === "pending_approval" && status === "paid") {
      res.status(400).json({
        error: "Forbidden",
        message: "Esta despesa requer aprovação de alçada formal antes de ser marcada como paga",
      });
      return;
    }
    if (isAbonadoTransaction(existing) && status === "paid") {
      res.status(409).json({
        error: "Conflict",
        message: "Esta mensalidade está abonada e não pode ser marcada como liquidada.",
      });
      return;
    }

    const effectiveType = (type ?? existing.type) as "inflow" | "outflow";
    const updateData: Record<string, any> = { updatedAt: new Date() };
    if (type !== undefined) updateData.type = type;
    if (description !== undefined) updateData.description = description;
    if (amount !== undefined) updateData.amount = amount;
    if (dueDate !== undefined) {
      updateData.dueDate =
        typeof dueDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(dueDate.trim())
          ? parseIsoDateToNoonUtc(dueDate, "dueDate")
          : new Date(dueDate);
    }
    if (categoryId !== undefined) updateData.categoryId = categoryId || null;
    if (clientId !== undefined) updateData.clientId = clientId || null;
    if (projectId !== undefined) updateData.projectId = projectId || null;
    if (accountId !== undefined) updateData.accountId = accountId || null;
    if (partnerId !== undefined) updateData.partnerId = partnerId || null;
    if (supplierName !== undefined) updateData.supplierName = effectiveType === "outflow" ? (supplierName?.trim() || null) : null;
    // CRITICAL FIX: inflows MUST always store costType = null (never fails NOT NULL, never inherits expense cost type)
    if (effectiveType === "inflow") {
      updateData.costType = null;
    } else if (costType !== undefined) {
      updateData.costType = normalizeCostTypeToDb(costType, "outflow");
    }
    if (notes !== undefined) updateData.notes = notes;
    if (status !== undefined) updateData.status = status;
    if (paymentMethod !== undefined) updateData.paymentMethod = normalizePaymentMethodToDb(paymentMethod);
    if (paidAt !== undefined) {
      updateData.paidAt = paidAt ? new Date(paidAt) : null;
    } else if (status === "pending" && existing.status === "paid") {
      updateData.paidAt = null;
    } else if (status === "paid" && existing.status !== "paid" && !existing.paidAt) {
      updateData.paidAt = new Date();
    }
    if (receiptUrl !== undefined) updateData.receiptUrl = receiptUrl || null;
    if (paymentNotes !== undefined) updateData.paymentNotes = paymentNotes?.trim() || null;
    if (isReimbursement !== undefined) updateData.isReimbursement = isReimbursement;
    if (reimbursementStatus !== undefined) updateData.reimbursementStatus = reimbursementStatus;
    if (isRecurring !== undefined) updateData.isRecurring = isRecurring;
    if (recurringInterval !== undefined) updateData.recurringInterval = recurringInterval;
    if (installmentNumber !== undefined) updateData.installmentNumber = installmentNumber;
    if (installmentsTotal !== undefined) updateData.installmentsTotal = installmentsTotal;
    if (pauseBilling !== undefined) updateData.pauseBilling = Boolean(pauseBilling);

    const sendClientMessage = parseRestClientMessageFlag(req.body);
    const actor = buildUiActor(req, userInfo, "PUT /finance/transactions/:id");

    let putClientMessageQueued = false;
    const updated = await db.transaction(async (tx) => {
      const [transaction] = await tx
        .update(financialTransactionsTable)
        .set(updateData)
        .where(eq(financialTransactionsTable.id, id))
        .returning();

      // Precise balance adjustment accounting
      const wasPaid = existing.status === "paid" && Boolean(existing.accountId);
      const isNowPaid = transaction.status === "paid" && Boolean(transaction.accountId);
      const oldAccId = existing.accountId;
      const newAccId = transaction.accountId;

      const revertOldDelta = existing.type === "inflow" ? -existing.amount : existing.amount;
      const applyNewDelta = transaction.type === "inflow" ? transaction.amount : -transaction.amount;

      if (wasPaid && isNowPaid) {
        if (oldAccId === newAccId && oldAccId) {
          const netDelta = (transaction.type === existing.type && transaction.amount === existing.amount)
            ? 0
            : revertOldDelta + applyNewDelta;
          if (netDelta !== 0) {
            await updateAccountBalance(tx, oldAccId, netDelta);
          }
        } else {
          // Account was changed while paid: revert on old, credit/debit on new
          if (oldAccId) await updateAccountBalance(tx, oldAccId, revertOldDelta);
          if (newAccId) await updateAccountBalance(tx, newAccId, applyNewDelta);
        }
      } else if (wasPaid && !isNowPaid) {
        // Was paid, now reverted to pending/cancelled: revert on old account
        if (oldAccId) await updateAccountBalance(tx, oldAccId, revertOldDelta);
      } else if (!wasPaid && isNowPaid) {
        // Was pending, now paid: apply to new account
        if (newAccId) await updateAccountBalance(tx, newAccId, applyNewDelta);
      }

      await recordFinanceAudit(tx, {
        workspaceId,
        actor,
        action: existing.status === "paid" && transaction.status === "pending" ? "settlement_reverted" : "updated",
        entityType: "transaction",
        entityId: transaction.id,
        transactionId: transaction.id,
        beforeJson: existing as unknown as Record<string, unknown>,
        afterJson: transaction as unknown as Record<string, unknown>,
      });

      if (existing.status !== "paid" && transaction.status === "paid") {
        if (transaction.type === "outflow") {
          if (transaction.costType === "partner_withdrawal") {
            await enqueueWithdrawalAlert(tx, workspaceId, transaction, userInfo?.userId ?? null);
          } else {
            await enqueueExpenseAlert(tx, workspaceId, transaction, userInfo?.userId ?? null, false);
          }
        } else if (transaction.type === "inflow") {
          if (transaction.clientId) {
            await processReferralOnPaymentInTx(tx, { workspaceId, transaction, isPartial: false, actor });
            putClientMessageQueued = await enqueuePaymentReceipt(tx, workspaceId, transaction, {
              sendClientReceipt: sendClientMessage,
            });
          } else {
            await enqueueMovementAlert(tx, workspaceId, transaction, userInfo?.userId ?? null, "paid");
          }
        }
      } else if (existing.status === "paid" && transaction.status !== "paid" && transaction.type === "inflow") {
        await revertReferralOnPaymentReversalInTx(tx, {
          workspaceId,
          transaction: existing,
          reason: paymentNotes?.trim() || "Status alterado manualmente de liquidado para " + transaction.status,
          actor,
        });
      }

      return transaction;
    });

    if (existing.status !== "paid" && updated.status === "paid") {
      triggerImmediateWorker();
    }

    res.json({
      transaction: { ...updated, computedStatus: computeStatus(updated) },
      clientMessageQueued: putClientMessageQueued,
    });
  } catch (err: any) {
    sendDomainError(res, err);
  }
});

// Structured settlement (full or partial) with account, paymentMethod, receiptUrl & audit
router.post("/transactions/:id/settle", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const userInfo = await getUserInfo(req, workspaceId);
    const id = req.params.id as string;

    const { paidAt, receivedAmount, accountId, paymentMethod, receiptUrl, paymentNotes } = req.body ?? {};
    const sendClientMessage = parseRestClientMessageFlag(req.body);
    const result = await settleTransaction({
      workspaceId,
      transactionId: id,
      paidAt: paidAt ?? new Date(),
      receivedAmountCents: receivedAmount !== undefined && receivedAmount !== null ? Math.round(Number(receivedAmount)) : null,
      accountId: accountId || null,
      paymentMethod: paymentMethod ?? undefined,
      receiptUrl: receiptUrl ?? undefined,
      paymentNotes: paymentNotes ?? undefined,
      sendClientReceipt: sendClientMessage,
      actor: buildUiActor(req, userInfo, "POST /finance/transactions/:id/settle"),
    });

    res.json({
      ok: true,
      partial: result.partial,
      clientMessageQueued: result.clientReceiptQueued,
      transaction: { ...result.transaction, computedStatus: computeStatus(result.transaction) },
      remainderTransaction: result.remainderTransaction
        ? { ...result.remainderTransaction, computedStatus: computeStatus(result.remainderTransaction) }
        : null,
      referralOutcome: result.referralOutcome,
    });
  } catch (err) {
    sendDomainError(res, err);
  }
});

// Safe settlement reversal (undo "Baixar") with reason, balance reversal & audit
router.post("/transactions/:id/revert-settlement", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const userInfo = await getUserInfo(req, workspaceId);
    const id = req.params.id as string;

    const reason = String(req.body?.reason ?? req.body?.motivo ?? "");
    const result = await revertTransactionSettlement({
      workspaceId,
      transactionId: id,
      reason,
      actor: buildUiActor(req, userInfo, "POST /finance/transactions/:id/revert-settlement"),
    });

    res.json({
      ok: true,
      transaction: { ...result.transaction, computedStatus: computeStatus(result.transaction) },
      revertedAmountCents: result.revertedAmountCents,
      removedRemainderIds: result.removedRemainderIds,
      referralReversal: result.referralReversal,
    });
  } catch (err) {
    sendDomainError(res, err);
  }
});

// Soft delete (never physically deletes accounting rows)
router.delete("/transactions/:id", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const userInfo = await getUserInfo(req, workspaceId);
    const id = req.params.id as string;
    const reason = (req.body?.reason ?? req.query.reason ?? null) as string | null;

    const deleted = await softDeleteTransaction({
      workspaceId,
      transactionId: id,
      reason,
      actor: buildUiActor(req, userInfo, "DELETE /finance/transactions/:id"),
    });

    res.json({ ok: true, softDeleted: true, transaction: deleted });
  } catch (err: any) {
    sendDomainError(res, err);
  }
});

// Restore soft-deleted transaction
router.post("/transactions/:id/restore", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const userInfo = await getUserInfo(req, workspaceId);
    const id = req.params.id as string;

    const restored = await restoreTransaction({
      workspaceId,
      transactionId: id,
      actor: buildUiActor(req, userInfo, "POST /finance/transactions/:id/restore"),
    });

    res.json({ ok: true, transaction: { ...restored, computedStatus: computeStatus(restored) } });
  } catch (err) {
    sendDomainError(res, err);
  }
});

// Apply manual abono to a transaction (with optional referral link & partner exception)
router.post("/transactions/:id/abonar", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const userInfo = await getUserInfo(req, workspaceId);
    if (!userInfo || !["owner", "admin", "ceo", "cto"].includes(userInfo.role)) {
      res.status(403).json({ error: "Apenas sócios/administradores podem aplicar abono manual." });
      return;
    }

    const id = req.params.id as string;
    const indicacaoId = req.body?.indicacao_id ?? req.body?.indicacaoId ?? null;
    const motivo = String(req.body?.motivo ?? "").trim();
    const excecaoAprovada = req.body?.excecao_aprovada === true || req.body?.excecaoAprovada === true;
    const restaurarSeExcluido = req.body?.restaurar_se_excluido === true || req.body?.restaurarSeExcluido === true;

    const applied = await applyManualAbono({
      workspaceId,
      transactionId: id,
      indicacaoId: indicacaoId ? String(indicacaoId) : null,
      motivo,
      excecaoAprovada,
      restaurarSeExcluido,
      actor: buildUiActor(req, userInfo, "POST /finance/transactions/:id/abonar"),
    });

    res.json({
      ok: true,
      ...applied,
      transaction: { ...applied.transaction, computedStatus: computeStatus(applied.transaction) },
    });
  } catch (err) {
    sendDomainError(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// APPROVALS & ALÇADAS
// ─────────────────────────────────────────────────────────────────────────────

router.get("/approvals", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }

    const pending = await db
      .select({
        transaction: financialTransactionsTable,
        categoryName: financialCategoriesTable.name,
        categoryColor: financialCategoriesTable.color,
        projectName: projectsTable.name,
        clientName: clientsTable.name,
        partnerName: usersTable.name,
      })
      .from(financialTransactionsTable)
      .leftJoin(financialCategoriesTable, eq(financialTransactionsTable.categoryId, financialCategoriesTable.id))
      .leftJoin(projectsTable, eq(financialTransactionsTable.projectId, projectsTable.id))
      .leftJoin(clientsTable, eq(financialTransactionsTable.clientId, clientsTable.id))
      .leftJoin(usersTable, eq(financialTransactionsTable.partnerId, usersTable.id))
      .where(and(eq(financialTransactionsTable.workspaceId, workspaceId), eq(financialTransactionsTable.approvalStatus, "pending_approval"), isNull(financialTransactionsTable.deletedAt)))
      .orderBy(desc(financialTransactionsTable.amount));

    const enriched = pending.map(p => ({
      ...p.transaction,
      categoryName: p.categoryName,
      categoryColor: p.categoryColor,
      projectName: p.projectName,
      clientName: p.clientName,
      partnerName: p.partnerName,
    }));

    res.json({ pending: enriched });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/approvals/:id/approve", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const userInfo = await getUserInfo(req, workspaceId);
    const id = req.params.id as string;

    const isExec = userInfo?.role === "ceo" || userInfo?.role === "cto" || userInfo?.role === "owner" || userInfo?.role === "admin";
    if (!isExec) {
      res.status(403).json({ error: "Forbidden", message: "Apenas membros da diretoria podem aprovar despesas" });
      return;
    }

    const [existing] = await db
      .select()
      .from(financialTransactionsTable)
      .where(and(eq(financialTransactionsTable.id, id), eq(financialTransactionsTable.workspaceId, workspaceId)))
      .limit(1);

    if (!existing) { res.status(404).json({ error: "Transaction not found" }); return; }

    const [rule] = await db
      .select()
      .from(financialApprovalRulesTable)
      .where(eq(financialApprovalRulesTable.workspaceId, workspaceId))
      .limit(1);

    const ceoThreshold = rule?.ceoThresholdAmount ?? 300000; // R$ 3.000,00
    if (existing.amount > ceoThreshold && userInfo?.role !== "ceo" && userInfo?.role !== "owner") {
      res.status(403).json({
        error: "Forbidden",
        message: `Despesas acima de R$ ${(ceoThreshold / 100).toFixed(2)} exigem aprovação exclusiva do CEO`,
      });
      return;
    }

    const updated = await db.transaction(async (tx) => {
      const [approvedTx] = await tx
        .update(financialTransactionsTable)
        .set({
          approvalStatus: "approved",
          approvedBy: userInfo?.userId,
          approvedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(financialTransactionsTable.id, id))
        .returning();

      await logAudit(tx, workspaceId, approvedTx.id, userInfo?.userId ?? null, "approved", { approvedBy: userInfo?.userId });
      return approvedTx;
    });

    res.json({ transaction: updated });
  } catch (err: any) {
    console.error(err);
    res.status(500).json({ error: err.message || "Internal server error" });
  }
});

router.post("/approvals/:id/reject", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const userInfo = await getUserInfo(req, workspaceId);
    const id = req.params.id as string;
    const { reason } = req.body;

    const isExec = userInfo?.role === "ceo" || userInfo?.role === "cto" || userInfo?.role === "owner" || userInfo?.role === "admin";
    if (!isExec) {
      res.status(403).json({ error: "Forbidden", message: "Apenas membros da diretoria podem rejeitar despesas" });
      return;
    }

    const updated = await db.transaction(async (tx) => {
      const [rejectedTx] = await tx
        .update(financialTransactionsTable)
        .set({
          approvalStatus: "rejected",
          rejectionReason: reason || "Rejeitado pela diretoria",
          updatedAt: new Date(),
        })
        .where(and(eq(financialTransactionsTable.id, id), eq(financialTransactionsTable.workspaceId, workspaceId)))
        .returning();

      if (!rejectedTx) return null;

      await logAudit(tx, workspaceId, rejectedTx.id, userInfo?.userId ?? null, "rejected", { reason });
      return rejectedTx;
    });

    if (!updated) { res.status(404).json({ error: "Transaction not found" }); return; }

    res.json({ transaction: updated });
  } catch (err: any) {
    console.error(err);
    res.status(500).json({ error: err.message || "Internal server error" });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// DRE GERENCIAL & UNIT ECONOMICS
// ─────────────────────────────────────────────────────────────────────────────

router.get("/dre", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }

    const now = new Date();
    const reqMonth = req.query.month ? parseInt(req.query.month as string) : now.getMonth() + 1;
    const reqYear = req.query.year ? parseInt(req.query.year as string) : now.getFullYear();
    const regime = req.query.regime === "competencia" ? "competencia" : "caixa";

    const dre = await getMonthlyDre(workspaceId, reqYear, reqMonth, regime);
    res.json({ dre });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// LUCRATIVIDADE POR PROJETO / PRODUTO
// ─────────────────────────────────────────────────────────────────────────────

router.get("/project-profitability", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }

    const scopeParam = req.query.scope as string | undefined;
    const month = scopeParam === "accumulated" ? null : req.query.month ? parseInt(req.query.month as string) : null;
    const year = scopeParam === "accumulated" ? null : req.query.year ? parseInt(req.query.year as string) : null;
    const regime = req.query.regime === "competencia" ? "competencia" : "caixa";

    const result = await getProductProfitability(workspaceId, { month, year, regime });
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// SÓCIOS & REEMBOLSOS
// ─────────────────────────────────────────────────────────────────────────────

router.get("/partners", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }

    const [members, transactions] = await Promise.all([
      db
        .select({
          id: usersTable.id,
          name: usersTable.name,
          email: usersTable.email,
          role: workspaceMembersTable.role,
        })
        .from(usersTable)
        .leftJoin(workspaceMembersTable, eq(usersTable.id, workspaceMembersTable.userId))
        .where(eq(workspaceMembersTable.workspaceId, workspaceId)),
      db.select().from(financialTransactionsTable).where(and(eq(financialTransactionsTable.workspaceId, workspaceId), isNull(financialTransactionsTable.deletedAt))),
    ]);

    const PARTNER_COLORS: Record<string, string> = {
      "tarcisio@teltech.com.br": "#8B5CF6", // Amethyst / Purple
      "lucas@teltech.com.br": "#10B981",    // Emerald Green
    };

    // Only active equal co-founders (Tarcísio and Lucas)
    const validPartners = members.filter(m => m.email !== "spiri@teltech.com.br" && (m.email === "tarcisio@teltech.com.br" || m.email === "lucas@teltech.com.br" || m.role === "ceo" || m.role === "cto" || m.role === "owner" || m.role === "admin"));

    const partners = validPartners.map(m => {
      const partnerTxs = transactions.filter(t => t.partnerId === m.id);
      const withdrawalsPaid = partnerTxs.filter(t => (t.costType === "partner_withdrawal" || t.entryKind === "prolabore") && t.status === "paid").reduce((s, t) => s + t.amount, 0);
      const reimbursementsPending = partnerTxs.filter(t => t.isReimbursement && t.status === "pending").reduce((s, t) => s + t.amount, 0);
      const reimbursementsPaid = partnerTxs.filter(t => t.isReimbursement && t.status === "paid").reduce((s, t) => s + t.amount, 0);

      return {
        id: m.id,
        name: m.name,
        email: m.email,
        role: "Sócio Co-Founder (50%)",
        color: PARTNER_COLORS[m.email] ?? "#8B5CF6",
        withdrawalsPaid,
        reimbursementsPending,
        reimbursementsPaid,
        transactionsCount: partnerTxs.length,
      };
    });

    res.json({ partners });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ORÇAMENTOS (BUDGETS)
// ─────────────────────────────────────────────────────────────────────────────

router.get("/budgets", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }

    const now = new Date();
    const month = req.query.month ? parseInt(req.query.month as string) : now.getMonth() + 1;
    const year = req.query.year ? parseInt(req.query.year as string) : now.getFullYear();

    const [budgets, categories] = await Promise.all([
      db.select().from(financialBudgetsTable).where(and(eq(financialBudgetsTable.workspaceId, workspaceId), eq(financialBudgetsTable.month, month), eq(financialBudgetsTable.year, year))),
      db.select().from(financialCategoriesTable).where(eq(financialCategoriesTable.workspaceId, workspaceId)),
    ]);

    res.json({ budgets, categories });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/budgets", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }

    const { department, categoryId, month, year, amount } = req.body;
    if (!department || !month || !year || amount === undefined) {
      res.status(400).json({ error: "department, month, year, amount are required" });
      return;
    }

    const [budget] = await db
      .insert(financialBudgetsTable)
      .values({ workspaceId, department, categoryId: categoryId || null, month, year, amount })
      .returning();

    res.status(201).json({ budget });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// EXPORTAÇÃO CSV
// ─────────────────────────────────────────────────────────────────────────────

router.get("/export", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }

    const transactions = await db
      .select({
        id: financialTransactionsTable.id,
        dueDate: financialTransactionsTable.dueDate,
        paidAt: financialTransactionsTable.paidAt,
        type: financialTransactionsTable.type,
        status: financialTransactionsTable.status,
        description: financialTransactionsTable.description,
        amount: financialTransactionsTable.amount,
        costType: financialTransactionsTable.costType,
        paymentMethod: financialTransactionsTable.paymentMethod,
        categoryName: financialCategoriesTable.name,
        clientName: clientsTable.name,
        projectName: projectsTable.name,
        accountName: financialAccountsTable.name,
        partnerName: usersTable.name,
        supplierName: financialTransactionsTable.supplierName,
        notes: financialTransactionsTable.notes,
      })
      .from(financialTransactionsTable)
      .leftJoin(financialCategoriesTable, eq(financialTransactionsTable.categoryId, financialCategoriesTable.id))
      .leftJoin(clientsTable, eq(financialTransactionsTable.clientId, clientsTable.id))
      .leftJoin(projectsTable, eq(financialTransactionsTable.projectId, projectsTable.id))
      .leftJoin(financialAccountsTable, eq(financialTransactionsTable.accountId, financialAccountsTable.id))
      .leftJoin(usersTable, eq(financialTransactionsTable.partnerId, usersTable.id))
      .where(and(eq(financialTransactionsTable.workspaceId, workspaceId), isNull(financialTransactionsTable.deletedAt)))
      .orderBy(desc(financialTransactionsTable.dueDate));

    const header = [
      "ID",
      "Vencimento",
      "Data Pagamento",
      "Tipo",
      "Status",
      "Descricao",
      "Valor (BRL)",
      "Centro de Custo",
      "Forma Pagamento",
      "Categoria",
      "Cliente",
      "Projeto",
      "Conta Bancaria",
      "Socio",
      "Fornecedor",
      "Notas",
    ].join(";");

    const rows = transactions.map(t => {
      const escape = (val?: string | null) => `"${(val ?? "").replace(/"/g, '""')}"`;
      return [
        t.id,
        new Date(t.dueDate).toISOString().slice(0, 10),
        t.paidAt ? new Date(t.paidAt).toISOString().slice(0, 10) : "",
        t.type === "inflow" ? "Entrada" : "Saída",
        t.status,
        escape(t.description),
        (t.amount / 100).toFixed(2).replace(".", ","),
        escape(t.costType),
        escape(t.paymentMethod),
        escape(t.categoryName),
        escape(t.clientName),
        escape(t.projectName),
        escape(t.accountName),
        escape(t.partnerName),
        escape(t.supplierName),
        escape(t.notes),
      ].join(";");
    });

    const csv = [header, ...rows].join("\r\n");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="teltech-financeiro-export.csv"');
    res.send("\uFEFF" + csv);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── Configurações Financeiras (Reserva de Emergência e Impostos) ─────────────
router.get("/settings", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }

    const [settings] = await db
      .select()
      .from(financialSettingsTable)
      .where(eq(financialSettingsTable.workspaceId, workspaceId))
      .limit(1);

    res.json({
      settings: settings ?? {
        workspaceId,
        emergencyReserveTarget: 0,
        taxRatePercent: 600,
      },
    });
  } catch (err) {
    console.error("Erro ao buscar configurações financeiras:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.put("/settings", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }

    const { emergencyReserveTarget, taxRatePercent } = req.body || {};

    const [existing] = await db
      .select()
      .from(financialSettingsTable)
      .where(eq(financialSettingsTable.workspaceId, workspaceId))
      .limit(1);

    const updateData: Partial<typeof financialSettingsTable.$inferInsert> = {
      updatedAt: new Date(),
    };

    if (typeof emergencyReserveTarget === "number" && !isNaN(emergencyReserveTarget) && emergencyReserveTarget >= 0) {
      updateData.emergencyReserveTarget = Math.round(emergencyReserveTarget);
    }
    if (typeof taxRatePercent === "number" && !isNaN(taxRatePercent) && taxRatePercent >= 0) {
      updateData.taxRatePercent = Math.round(taxRatePercent);
    }

    let saved;
    if (existing) {
      [saved] = await db
        .update(financialSettingsTable)
        .set(updateData)
        .where(eq(financialSettingsTable.id, existing.id))
        .returning();
    } else {
      [saved] = await db
        .insert(financialSettingsTable)
        .values({
          workspaceId,
          emergencyReserveTarget: updateData.emergencyReserveTarget ?? 0,
          taxRatePercent: updateData.taxRatePercent ?? 600,
        })
        .returning();
    }

    res.json({ success: true, settings: saved });
  } catch (err) {
    console.error("Erro ao atualizar configurações financeiras:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── Plano Estratégico (Metas 6M & Preços por Produto) ────────────────────────

router.get("/strategic-plan", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const plan = await getStrategicPlan(workspaceId);
    res.json({ plan });
  } catch (err) {
    sendDomainError(res, err);
  }
});

router.put("/strategic-plan", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const userInfo = await getUserInfo(req, workspaceId);
    const { pricing, months } = req.body ?? {};
    const plan = await saveStrategicPlan(workspaceId, {
      pricing,
      months,
      actor: buildUiActor(req, userInfo, "PUT /finance/strategic-plan"),
    });
    res.json({ ok: true, plan });
  } catch (err) {
    sendDomainError(res, err);
  }
});

// ─── Diagnóstico de Inconsistências & Auditoria ───────────────────────────────

router.get("/diagnostics", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const report = await runFinancialDiagnostics(workspaceId);
    res.json(report);
  } catch (err) {
    sendDomainError(res, err);
  }
});

router.get("/audit-logs", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit ?? "50"), 10) || 50));

    const logs = await db
      .select({
        log: financialAuditLogsTable,
        userName: usersTable.name,
      })
      .from(financialAuditLogsTable)
      .leftJoin(usersTable, eq(financialAuditLogsTable.userId, usersTable.id))
      .where(eq(financialAuditLogsTable.workspaceId, workspaceId))
      .orderBy(desc(financialAuditLogsTable.createdAt))
      .limit(limit);

    res.json({
      logs: logs.map((r) => ({ ...r.log, userName: r.userName })),
    });
  } catch (err) {
    sendDomainError(res, err);
  }
});

// ─── Gestão de Chaves de API MCP (Muse / Agentes) ─────────────────────────────

const ALLOWED_MCP_SCOPES = ALL_MCP_SCOPES;

router.get("/mcp-keys", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const userInfo = await getUserInfo(req, workspaceId);
    if (!userInfo || !["owner", "admin", "ceo", "cto"].includes(userInfo.role)) {
      res.status(403).json({ error: "Apenas sócios/administradores podem gerenciar chaves MCP." });
      return;
    }

    const [keys, members] = await Promise.all([
      db
        .select({
          id: mcpApiKeysTable.id,
          name: mcpApiKeysTable.name,
          actorLabel: mcpApiKeysTable.actorLabel,
          userId: mcpApiKeysTable.userId,
          ownerName: usersTable.name,
          ownerEmail: usersTable.email,
          ownerRole: workspaceMembersTable.role,
          keyPrefix: mcpApiKeysTable.keyPrefix,
          scopes: mcpApiKeysTable.scopes,
          isActive: mcpApiKeysTable.isActive,
          lastUsedAt: mcpApiKeysTable.lastUsedAt,
          expiresAt: mcpApiKeysTable.expiresAt,
          createdAt: mcpApiKeysTable.createdAt,
          revokedAt: mcpApiKeysTable.revokedAt,
        })
        .from(mcpApiKeysTable)
        .leftJoin(usersTable, eq(mcpApiKeysTable.userId, usersTable.id))
        .leftJoin(
          workspaceMembersTable,
          and(
            eq(workspaceMembersTable.userId, mcpApiKeysTable.userId),
            eq(workspaceMembersTable.workspaceId, workspaceId),
          ),
        )
        .where(eq(mcpApiKeysTable.workspaceId, workspaceId))
        .orderBy(desc(mcpApiKeysTable.createdAt)),
      db
        .select({
          id: usersTable.id,
          name: usersTable.name,
          email: usersTable.email,
          role: workspaceMembersTable.role,
        })
        .from(workspaceMembersTable)
        .innerJoin(usersTable, eq(workspaceMembersTable.userId, usersTable.id))
        .where(eq(workspaceMembersTable.workspaceId, workspaceId)),
    ]);

    const roleOrder: Record<string, number> = { ceo: 0, cto: 1, owner: 2, cmo: 3, admin: 4, member: 5, viewer: 6 };
    const sortedMembers = [...members].sort(
      (a, b) => (roleOrder[a.role] ?? 99) - (roleOrder[b.role] ?? 99) || a.name.localeCompare(b.name),
    );

    const toolsByScope: Record<string, number> = {};
    for (const scope of ALLOWED_MCP_SCOPES) {
      toolsByScope[scope] = ALL_MCP_TOOLS.filter(
        (t) => t.requiredScope === scope || Boolean(t.requiredScopesAny?.includes(scope)),
      ).length;
    }

    res.json({
      keys: keys.map((k) => ({
        ...k,
        actorLabel: k.ownerName ?? k.actorLabel,
      })),
      members: sortedMembers,
      availableScopes: ALLOWED_MCP_SCOPES,
      presets: MCP_SCOPE_PRESETS,
      totalTools: ALL_MCP_TOOLS.length,
      toolsByScope,
    });
  } catch (err) {
    sendDomainError(res, err);
  }
});

router.post("/mcp-keys", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const userInfo = await getUserInfo(req, workspaceId);
    if (!userInfo || !["owner", "admin", "ceo", "cto"].includes(userInfo.role)) {
      res.status(403).json({ error: "Apenas sócios/administradores podem criar chaves MCP." });
      return;
    }

    const name = String(req.body?.name ?? "").trim();
    const targetUserId = typeof req.body?.userId === "string" && req.body.userId.trim() ? req.body.userId.trim() : userInfo.userId;

    // Toda chave MCP DEVE estar vinculada a um usuário real do workspace (ex.: Tarcísio ou Lucas)
    const [ownerRow] = await db
      .select({
        id: usersTable.id,
        name: usersTable.name,
        email: usersTable.email,
        role: workspaceMembersTable.role,
      })
      .from(workspaceMembersTable)
      .innerJoin(usersTable, eq(workspaceMembersTable.userId, usersTable.id))
      .where(and(eq(workspaceMembersTable.workspaceId, workspaceId), eq(workspaceMembersTable.userId, targetUserId)))
      .limit(1);

    if (!ownerRow) {
      res.status(400).json({ error: "Selecione um usuário válido do workspace como dono da chave MCP (ex.: Tarcísio ou Lucas)." });
      return;
    }

    // Sempre registrar o nome real do dono como actorLabel (nada de chave compartilhada anônima)
    const actorLabel = ownerRow.name;
    const requestedScopes: string[] = Array.isArray(req.body?.scopes) && req.body.scopes.length > 0
      ? req.body.scopes
      : ["financeiro:ler"];
    const validScopes = requestedScopes.filter((s): s is (typeof ALLOWED_MCP_SCOPES)[number] =>
      (ALLOWED_MCP_SCOPES as readonly string[]).includes(s),
    );
    if (!name) {
      res.status(400).json({ error: `Informe um nome para a chave MCP (ex.: Muse — ${ownerRow.name}).` });
      return;
    }
    if (validScopes.length === 0) {
      res.status(400).json({ error: "Selecione ao menos um escopo válido." });
      return;
    }

    const rawSecret = `ttm_${randomBytes(32).toString("hex")}`;
    const keyHash = createHash("sha256").update(rawSecret).digest("hex");
    const keyPrefix = `${rawSecret.slice(0, 12)}...${rawSecret.slice(-4)}`;
    const expiresAt = req.body?.expiresAt ? new Date(req.body.expiresAt) : null;

    const [created] = await db
      .insert(mcpApiKeysTable)
      .values({
        workspaceId,
        name,
        actorLabel,
        userId: ownerRow.id,
        keyPrefix,
        keyHash,
        scopes: validScopes,
        isActive: true,
        expiresAt,
        createdBy: userInfo.userId,
      })
      .returning({
        id: mcpApiKeysTable.id,
        name: mcpApiKeysTable.name,
        actorLabel: mcpApiKeysTable.actorLabel,
        userId: mcpApiKeysTable.userId,
        keyPrefix: mcpApiKeysTable.keyPrefix,
        scopes: mcpApiKeysTable.scopes,
        isActive: mcpApiKeysTable.isActive,
        expiresAt: mcpApiKeysTable.expiresAt,
        createdAt: mcpApiKeysTable.createdAt,
      });

    await recordFinanceAudit(db, {
      workspaceId,
      actor: buildUiActor(req, userInfo, "POST /finance/mcp-keys"),
      action: "mcp_key_created",
      entityType: "mcp_api_key",
      entityId: created.id,
      afterJson: {
        ...created,
        ownerName: ownerRow.name,
        ownerEmail: ownerRow.email,
        ownerRole: ownerRow.role,
      } as unknown as Record<string, unknown>,
    });

    // Return plaintext token ONCE — never stored or retrievable again!
    res.status(201).json({
      key: {
        ...created,
        ownerName: ownerRow.name,
        ownerEmail: ownerRow.email,
        ownerRole: ownerRow.role,
      },
      token: rawSecret,
    });
  } catch (err) {
    sendDomainError(res, err);
  }
});

router.put("/mcp-keys/:id", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const userInfo = await getUserInfo(req, workspaceId);
    if (!userInfo || !["owner", "admin", "ceo", "cto"].includes(userInfo.role)) {
      res.status(403).json({ error: "Apenas sócios/administradores podem editar chaves MCP." });
      return;
    }

    const id = req.params.id as string;
    const patch: Record<string, unknown> = {};
    if (req.body?.name) patch.name = String(req.body.name).trim();
    if (Array.isArray(req.body?.scopes)) {
      const validScopes = req.body.scopes.filter((s: unknown) =>
        typeof s === "string" && (ALLOWED_MCP_SCOPES as readonly string[]).includes(s),
      );
      if (validScopes.length === 0) {
        res.status(400).json({ error: "Selecione ao menos um escopo válido." });
        return;
      }
      patch.scopes = validScopes;
    }
    if (typeof req.body?.isActive === "boolean") {
      patch.isActive = req.body.isActive;
      if (!req.body.isActive) patch.revokedAt = new Date();
      else patch.revokedAt = null;
    }

    const [updated] = await db
      .update(mcpApiKeysTable)
      .set(patch)
      .where(and(eq(mcpApiKeysTable.id, id), eq(mcpApiKeysTable.workspaceId, workspaceId)))
      .returning({
        id: mcpApiKeysTable.id,
        name: mcpApiKeysTable.name,
        actorLabel: mcpApiKeysTable.actorLabel,
        keyPrefix: mcpApiKeysTable.keyPrefix,
        scopes: mcpApiKeysTable.scopes,
        isActive: mcpApiKeysTable.isActive,
        lastUsedAt: mcpApiKeysTable.lastUsedAt,
        createdAt: mcpApiKeysTable.createdAt,
        revokedAt: mcpApiKeysTable.revokedAt,
      });

    if (!updated) { res.status(404).json({ error: "Chave MCP não encontrada" }); return; }
    res.json({ key: updated });
  } catch (err) {
    sendDomainError(res, err);
  }
});

router.delete("/mcp-keys/:id", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const userInfo = await getUserInfo(req, workspaceId);
    if (!userInfo || !["owner", "admin", "ceo", "cto"].includes(userInfo.role)) {
      res.status(403).json({ error: "Apenas sócios/administradores podem revogar chaves MCP." });
      return;
    }

    const id = req.params.id as string;
    const [revoked] = await db
      .update(mcpApiKeysTable)
      .set({ isActive: false, revokedAt: new Date() })
      .where(and(eq(mcpApiKeysTable.id, id), eq(mcpApiKeysTable.workspaceId, workspaceId)))
      .returning({ id: mcpApiKeysTable.id, name: mcpApiKeysTable.name });

    if (!revoked) { res.status(404).json({ error: "Chave MCP não encontrada" }); return; }

    await recordFinanceAudit(db, {
      workspaceId,
      actor: buildUiActor(req, userInfo, "DELETE /finance/mcp-keys/:id"),
      action: "mcp_key_revoked",
      entityType: "mcp_api_key",
      entityId: revoked.id,
    });

    res.json({ ok: true, revoked: true });
  } catch (err) {
    sendDomainError(res, err);
  }
});

// Auditoria unificada de todas as execuções MCP (todos os 10 módulos)
router.get("/mcp-audit", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }
    const userInfo = await getUserInfo(req, workspaceId);
    if (!userInfo || !["owner", "admin", "ceo", "cto"].includes(userInfo.role)) {
      res.status(403).json({ error: "Apenas sócios/administradores podem consultar a auditoria MCP." });
      return;
    }

    const data = await listMcpAuditLogs(workspaceId, {
      module: typeof req.query.modulo === "string" && req.query.modulo !== "todos" ? req.query.modulo : null,
      toolName: typeof req.query.ferramenta === "string" && req.query.ferramenta.trim() ? req.query.ferramenta.trim() : null,
      actorLabel: typeof req.query.ator === "string" && req.query.ator.trim() ? req.query.ator.trim() : null,
      status: typeof req.query.status === "string" && req.query.status !== "todos" ? req.query.status : null,
      pagina: req.query.pagina ?? req.query.page,
      por_pagina: req.query.por_pagina ?? req.query.limit ?? 25,
    });

    res.json(data);
  } catch (err) {
    sendDomainError(res, err);
  }
});

// Biblioteca interativa de API & MCP (gerada dinamicamente a partir do catálogo real)
router.get("/mcp-docs", requireAuth, async (req: Request, res: Response) => {
  try {
    const proto = (req.headers["x-forwarded-proto"] as string)?.split(",")[0]?.trim() || req.protocol || "https";
    const host = req.get("host") || "leadger.teltech.com.br";
    const origin = `${proto}://${host}`;
    const payload = buildFullMcpDocsPayload(origin);
    if (req.query.format === "markdown" || req.query.format === "md") {
      res.setHeader("Content-Type", "text/markdown; charset=utf-8");
      res.send(payload.markdownExport);
      return;
    }
    res.json(payload);
  } catch (err) {
    sendDomainError(res, err);
  }
});

// ─── Reset do Módulo Financeiro ──────────────────────────────────────────────
router.post("/reset-all", requireAuth, async (req: Request, res: Response) => {
  try {
    const workspaceId = await getWorkspaceId(req);
    if (!workspaceId) { res.status(403).json({ error: "No workspace" }); return; }

    const userInfo = await getUserInfo(req, workspaceId);
    if (!userInfo || !["owner", "ceo", "cto", "admin"].includes(userInfo.role)) {
      res.status(403).json({ error: "Apenas administradores ou sócios (CEO/CTO/Owner) podem resetar o financeiro." });
      return;
    }

    const { confirm, password } = req.body || {};
    if (confirm !== "RESET_FINANCE") {
      res.status(400).json({ error: "Confirmação inválida. Envie { confirm: 'RESET_FINANCE' } para autorizar o reset." });
      return;
    }
    if (password && password !== "1234") {
      res.status(403).json({ error: "Senha de segurança incorreta. A senha é 1234." });
      return;
    }

    await db.transaction(async (tx) => {
      // 1. Desvincular clientes das tarefas do Kanban
      await tx
        .update(tasksTable)
        .set({ clientId: null })
        .where(isNotNull(tasksTable.clientId));

      // 2. Limpar mensagens de cobrança e clientes no WhatsApp
      await tx
        .delete(whatsappMessagesTable)
        .where(eq(whatsappMessagesTable.workspaceId, workspaceId));

      // 3. Limpar logs de auditoria
      await tx
        .delete(financialAuditLogsTable)
        .where(eq(financialAuditLogsTable.workspaceId, workspaceId));

      // 3.5 Limpar indicações de clientes
      await tx
        .delete(indicacoesTable)
        .where(eq(indicacoesTable.workspaceId, workspaceId));

      // 4. Limpar transações
      await tx
        .delete(financialTransactionsTable)
        .where(eq(financialTransactionsTable.workspaceId, workspaceId));

      // 5. Limpar comissões, módulos, itens de vendas e vendas comerciais
      await tx
        .delete(teamCommissionsTable)
        .where(eq(teamCommissionsTable.workspaceId, workspaceId));

      await tx
        .delete(saleModulesTable)
        .where(eq(saleModulesTable.workspaceId, workspaceId));

      await tx
        .delete(saleItemsTable)
        .where(eq(saleItemsTable.workspaceId, workspaceId));

      await tx
        .delete(clientSalesTable)
        .where(eq(clientSalesTable.workspaceId, workspaceId));

      // 6. Limpar contratos antigos
      await tx
        .delete(clientContractsTable)
        .where(eq(clientContractsTable.workspaceId, workspaceId));

      // 7. Limpar clientes
      await tx
        .delete(clientsTable)
        .where(eq(clientsTable.workspaceId, workspaceId));

      // 8. Limpar orçamentos
      await tx
        .delete(financialBudgetsTable)
        .where(eq(financialBudgetsTable.workspaceId, workspaceId));

      // 9. Zerar saldos das contas bancárias
      await tx
        .update(financialAccountsTable)
        .set({ currentBalance: 0 })
        .where(eq(financialAccountsTable.workspaceId, workspaceId));
    });

    res.json({ success: true, message: "Todos os dados do módulo financeiro foram resetados com sucesso." });
  } catch (err) {
    console.error("Erro ao resetar financeiro:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;

