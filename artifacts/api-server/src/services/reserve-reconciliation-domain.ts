import {
  db,
  financialAccountsTable,
  financialSettingsTable,
  financialTransactionsTable,
  emergencyReserveMovementsTable,
  type FinancialAccount,
  type FinancialTransaction,
  type EmergencyReserveMovement,
} from "@workspace/db";
import { and, desc, eq } from "drizzle-orm";
import { recordFinanceAudit, type AuditActor, type DbExecutor } from "./finance-audit";
import {
  FinanceDomainError,
  calculateReserveSummary,
  formatBRL,
  formatDateISO,
  formatTimestampSaoPaulo,
  moneyFields,
  parseIsoDateToNoonUtc,
  todaySaoPauloISO,
  type ReserveSummary,
} from "./finance-format";

export type ReserveMovementDirection = "deposit" | "withdraw";

// ─── Pure Helpers (Unit-Testable, DB-Free) ────────────────────────────────────

export function formatAuditActorDisplay(actor: AuditActor): string {
  const base = (actor.actorLabel || "Sistema").trim();
  if (actor.actorType === "mcp") {
    return base.toLowerCase().includes("via muse") ? base : `${base} (via Muse)`;
  }
  return base;
}

/**
 * Parses signed money values (allows negative, zero, and positive real balances).
 */
export function parseSignedMoneyToCents(input: {
  valor?: number | string | null;
  valor_centavos?: number | null;
  fieldName?: string;
}): number {
  const field = input.fieldName ?? "valor";
  if (input.valor_centavos !== undefined && input.valor_centavos !== null) {
    const n = Number(input.valor_centavos);
    if (!Number.isFinite(n) || !Number.isInteger(n)) {
      throw new FinanceDomainError("validacao", `${field}_centavos deve ser um número inteiro de centavos.`);
    }
    return n;
  }
  if (input.valor !== undefined && input.valor !== null && input.valor !== "") {
    let num: number;
    if (typeof input.valor === "number") {
      num = input.valor;
    } else {
      const cleaned = String(input.valor).trim().replace(/^R\$\s*/i, "");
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
    return Math.round(num * 100);
  }
  throw new FinanceDomainError("validacao", `Informe ${field} ou ${field}_centavos.`);
}

export function normalizeReserveDirection(raw: unknown): ReserveMovementDirection {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  if (["guardar", "depositar", "deposito", "aporte", "adicionar", "deposit", "in"].includes(s)) {
    return "deposit";
  }
  if (["retirar", "resgatar", "resgate", "saque", "sacar", "withdraw", "out"].includes(s)) {
    return "withdraw";
  }
  throw new FinanceDomainError("validacao", `Tipo de movimentação inválido: "${String(raw ?? "")}". Use "guardar" ou "retirar".`, {
    permitidos: ["guardar", "retirar"],
  });
}

export function computeReserveMovementPlan(input: {
  direction: ReserveMovementDirection;
  amountCents: number;
  currentReserveCents: number;
  totalCashCents: number;
}): {
  direction: ReserveMovementDirection;
  amountCents: number;
  reserveBeforeCents: number;
  reserveAfterCents: number;
  freeBalanceBeforeCents: number;
  freeBalanceAfterCents: number;
  totalCashCents: number;
  warning: string | null;
} {
  if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
    throw new FinanceDomainError("validacao", "O valor da movimentação na reserva deve ser maior que zero.");
  }

  const reserveBefore = Math.max(0, Math.round(input.currentReserveCents || 0));
  const totalCash = Math.round(input.totalCashCents || 0);
  const freeBefore = totalCash - reserveBefore;

  if (input.direction === "withdraw" && input.amountCents > reserveBefore) {
    throw new FinanceDomainError(
      "conflito_estado",
      `Saldo insuficiente na reserva de emergência: tentativa de retirar ${formatBRL(input.amountCents)}, mas há apenas ${formatBRL(reserveBefore)} guardado.`,
      {
        valor_solicitado_centavos: input.amountCents,
        valor_atual_reserva_centavos: reserveBefore,
      },
    );
  }

  const reserveAfter =
    input.direction === "deposit" ? reserveBefore + input.amountCents : reserveBefore - input.amountCents;
  const freeAfter = totalCash - reserveAfter;

  const warning =
    input.direction === "deposit" && freeAfter < 0
      ? `Atenção: o saldo livre ficará negativo (${formatBRL(freeAfter)}) porque a reserva (${formatBRL(reserveAfter)}) excederá o saldo total atual em contas (${formatBRL(totalCash)}).`
      : null;

  return {
    direction: input.direction,
    amountCents: input.amountCents,
    reserveBeforeCents: reserveBefore,
    reserveAfterCents: reserveAfter,
    freeBalanceBeforeCents: freeBefore,
    freeBalanceAfterCents: freeAfter,
    totalCashCents: totalCash,
    warning,
  };
}

export function computeReconciliationPlan(input: {
  accountBalanceCents: number;
  realBalanceCents: number;
}): {
  saldoAnteriorCents: number;
  saldoRealCents: number;
  diferencaCents: number;
  valorAbsolutoCents: number;
  tipoLancamento: "inflow" | "outflow";
  precisaAjuste: boolean;
} {
  const saldoAnteriorCents = Math.round(input.accountBalanceCents || 0);
  const saldoRealCents = Math.round(input.realBalanceCents || 0);
  const diferencaCents = saldoRealCents - saldoAnteriorCents;
  return {
    saldoAnteriorCents,
    saldoRealCents,
    diferencaCents,
    valorAbsolutoCents: Math.abs(diferencaCents),
    tipoLancamento: diferencaCents >= 0 ? "inflow" : "outflow",
    precisaAjuste: diferencaCents !== 0,
  };
}

export function formatSignedBRL(cents: number): string {
  const safe = Math.round(cents || 0);
  if (safe > 0) return `+${formatBRL(safe)}`;
  if (safe < 0) return `-${formatBRL(Math.abs(safe))}`;
  return formatBRL(0);
}

// ─── Account Lookup (UUID or Name) ────────────────────────────────────────────

function normalizeAccountSlug(val: string): string {
  return val
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ");
}

export async function resolveActiveAccountByIdOrName(
  ex: DbExecutor,
  workspaceId: string,
  accountRef: string,
): Promise<FinancialAccount> {
  const ref = accountRef.trim();
  const accounts = await ex
    .select()
    .from(financialAccountsTable)
    .where(and(eq(financialAccountsTable.workspaceId, workspaceId), eq(financialAccountsTable.isActive, true)));

  const isUuidLike = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ref);
  if (isUuidLike) {
    const match = accounts.find((a) => a.id === ref);
    if (match) return match;
  }

  const targetSlug = normalizeAccountSlug(ref);
  const exact = accounts.find((a) => normalizeAccountSlug(a.name) === targetSlug);
  if (exact) return exact;

  const partial = accounts.filter((a) => normalizeAccountSlug(a.name).includes(targetSlug));
  if (partial.length === 1) return partial[0];

  throw new FinanceDomainError("nao_encontrado", `Conta bancária ativa não encontrada: "${accountRef}".`, {
    contas_disponiveis: accounts.map((a) => ({ id: a.id, nome: a.name })),
  });
}

// ─── DB Services ──────────────────────────────────────────────────────────────

export async function getEmergencyReserveState(
  workspaceId: string,
  ex: DbExecutor = db,
): Promise<{
  resumo: ReserveSummary;
  movimentacoes_recentes: Array<{
    id: string;
    tipo: "guardar" | "retirar" | "configuracao";
    valor: { valor: number; valor_centavos: number };
    saldo_reserva_antes: { valor: number; valor_centavos: number };
    saldo_reserva_depois: { valor: number; valor_centavos: number };
    data: string | null;
    observacao: string | null;
    ator: string | null;
    criado_em: string | null;
  }>;
}> {
  const [settingsList, accounts, movements] = await Promise.all([
    ex.select().from(financialSettingsTable).where(eq(financialSettingsTable.workspaceId, workspaceId)).limit(1),
    ex
      .select()
      .from(financialAccountsTable)
      .where(and(eq(financialAccountsTable.workspaceId, workspaceId), eq(financialAccountsTable.isActive, true))),
    ex
      .select()
      .from(emergencyReserveMovementsTable)
      .where(eq(emergencyReserveMovementsTable.workspaceId, workspaceId))
      .orderBy(desc(emergencyReserveMovementsTable.movementDate), desc(emergencyReserveMovementsTable.createdAt))
      .limit(15),
  ]);

  const settings = settingsList[0] ?? null;
  const totalCashCents = accounts.reduce((s, a) => s + a.currentBalance, 0);
  const linkedAcc = settings?.emergencyReserveAccountId
    ? accounts.find((a) => a.id === settings.emergencyReserveAccountId) ?? null
    : null;

  const resumo = calculateReserveSummary({
    totalCashCents,
    reserveTargetCents: settings?.emergencyReserveTarget ?? 0,
    reserveCurrentCents: settings?.emergencyReserveCurrent ?? 0,
    configured: Boolean(settings?.emergencyReserveConfigured),
    linkedAccount: linkedAcc ? { id: linkedAcc.id, nome: linkedAcc.name } : null,
  });

  return {
    resumo,
    movimentacoes_recentes: movements.map((m) => ({
      id: m.id,
      tipo: m.direction === "deposit" ? "guardar" : m.direction === "withdraw" ? "retirar" : "configuracao",
      valor: moneyFields(m.amount),
      saldo_reserva_antes: moneyFields(m.balanceBefore),
      saldo_reserva_depois: moneyFields(m.balanceAfter),
      data: formatDateISO(m.movementDate),
      observacao: m.notes ?? null,
      ator: m.actorLabel ?? null,
      criado_em: formatTimestampSaoPaulo(m.createdAt),
    })),
  };
}

export async function configureEmergencyReserveInTx(
  tx: DbExecutor,
  input: {
    workspaceId: string;
    metaCents: number;
    valorAtualCents: number;
    accountId: string | null;
    observacao?: string | null;
    actor: AuditActor;
    paramsJson?: Record<string, unknown>;
  },
): Promise<{
  resumo: ReserveSummary;
  movement: EmergencyReserveMovement | null;
}> {
  if (!Number.isInteger(input.metaCents) || input.metaCents < 0) {
    throw new FinanceDomainError("validacao", "meta_centavos deve ser um inteiro maior ou igual a zero.");
  }
  if (!Number.isInteger(input.valorAtualCents) || input.valorAtualCents < 0) {
    throw new FinanceDomainError("validacao", "valor_atual_centavos deve ser um inteiro maior ou igual a zero.");
  }

  const [existing] = await tx
    .select()
    .from(financialSettingsTable)
    .where(eq(financialSettingsTable.workspaceId, input.workspaceId))
    .limit(1);

  const beforeState = {
    emergencyReserveTarget: existing?.emergencyReserveTarget ?? 0,
    emergencyReserveCurrent: existing?.emergencyReserveCurrent ?? 0,
    emergencyReserveAccountId: existing?.emergencyReserveAccountId ?? null,
    emergencyReserveConfigured: existing?.emergencyReserveConfigured ?? false,
  };

  const now = new Date();
  const [saved] = existing
    ? await tx
        .update(financialSettingsTable)
        .set({
          emergencyReserveTarget: input.metaCents,
          emergencyReserveCurrent: input.valorAtualCents,
          emergencyReserveAccountId: input.accountId,
          emergencyReserveConfigured: true,
          updatedAt: now,
        })
        .where(eq(financialSettingsTable.id, existing.id))
        .returning()
    : await tx
        .insert(financialSettingsTable)
        .values({
          workspaceId: input.workspaceId,
          taxRatePercent: 600,
          emergencyReserveTarget: input.metaCents,
          emergencyReserveCurrent: input.valorAtualCents,
          emergencyReserveAccountId: input.accountId,
          emergencyReserveConfigured: true,
        })
        .returning();

  const actorDisplay = formatAuditActorDisplay(input.actor);
  let movement: EmergencyReserveMovement | null = null;
  if (!beforeState.emergencyReserveConfigured || beforeState.emergencyReserveCurrent !== input.valorAtualCents) {
    const [mv] = await tx
      .insert(emergencyReserveMovementsTable)
      .values({
        workspaceId: input.workspaceId,
        accountId: input.accountId,
        direction: "configure",
        amount: Math.abs(input.valorAtualCents - beforeState.emergencyReserveCurrent),
        balanceBefore: beforeState.emergencyReserveCurrent,
        balanceAfter: input.valorAtualCents,
        movementDate: parseIsoDateToNoonUtc(todaySaoPauloISO(), "data"),
        notes:
          input.observacao?.trim() ||
          `Configuração da reserva de emergência (meta ${formatBRL(input.metaCents)}, valor atual ${formatBRL(input.valorAtualCents)})`,
        actorLabel: actorDisplay,
        userId: input.actor.userId ?? null,
      })
      .returning();
    movement = mv;
  }

  await recordFinanceAudit(tx, {
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: "reserve_configured",
    entityType: "settings",
    entityId: saved.id,
    paramsJson: input.paramsJson,
    beforeJson: beforeState,
    afterJson: {
      emergencyReserveTarget: saved.emergencyReserveTarget,
      emergencyReserveCurrent: saved.emergencyReserveCurrent,
      emergencyReserveAccountId: saved.emergencyReserveAccountId,
      emergencyReserveConfigured: saved.emergencyReserveConfigured,
    },
  });

  const { resumo } = await getEmergencyReserveState(input.workspaceId, tx);
  return { resumo, movement };
}

export async function moveEmergencyReserveInTx(
  tx: DbExecutor,
  input: {
    workspaceId: string;
    direction: ReserveMovementDirection;
    amountCents: number;
    movementDateISO?: string | null;
    notes?: string | null;
    sourceAccountId?: string | null;
    actor: AuditActor;
    paramsJson?: Record<string, unknown>;
  },
): Promise<{
  movement: EmergencyReserveMovement;
  transaction: FinancialTransaction;
  resumo: ReserveSummary;
  plan: ReturnType<typeof computeReserveMovementPlan>;
}> {
  const [existing] = await tx
    .select()
    .from(financialSettingsTable)
    .where(eq(financialSettingsTable.workspaceId, input.workspaceId))
    .limit(1);

  const accounts = await tx
    .select()
    .from(financialAccountsTable)
    .where(and(eq(financialAccountsTable.workspaceId, input.workspaceId), eq(financialAccountsTable.isActive, true)));

  const totalCashCents = accounts.reduce((s, a) => s + a.currentBalance, 0);
  const currentReserveCents = existing?.emergencyReserveCurrent ?? 0;

  const plan = computeReserveMovementPlan({
    direction: input.direction,
    amountCents: input.amountCents,
    currentReserveCents,
    totalCashCents,
  });

  const movementDate = parseIsoDateToNoonUtc(input.movementDateISO || todaySaoPauloISO(), "data");
  const now = new Date();
  const linkedAccountId = existing?.emergencyReserveAccountId ?? accounts.find((a) => a.isDefault)?.id ?? accounts[0]?.id ?? null;
  const sourceAccId = input.sourceAccountId ?? linkedAccountId;

  // If moving between two DIFFERENT bank accounts (e.g. checking -> dedicated reserve account),
  // transfer the cash between them while preserving total workspace cash.
  if (sourceAccId && linkedAccountId && sourceAccId !== linkedAccountId) {
    const sourceDelta = input.direction === "deposit" ? -input.amountCents : input.amountCents;
    const destDelta = -sourceDelta;
    const src = accounts.find((a) => a.id === sourceAccId);
    const dst = accounts.find((a) => a.id === linkedAccountId);
    if (src && dst) {
      await tx
        .update(financialAccountsTable)
        .set({ currentBalance: src.currentBalance + sourceDelta, updatedAt: now })
        .where(eq(financialAccountsTable.id, src.id));
      await tx
        .update(financialAccountsTable)
        .set({ currentBalance: dst.currentBalance + destDelta, updatedAt: now })
        .where(eq(financialAccountsTable.id, dst.id));
    }
  }

  // Persist new reserve balance (never affects DRE/MRR)
  const [savedSettings] = existing
    ? await tx
        .update(financialSettingsTable)
        .set({
          emergencyReserveCurrent: plan.reserveAfterCents,
          emergencyReserveAccountId: linkedAccountId,
          emergencyReserveConfigured: true,
          updatedAt: now,
        })
        .where(eq(financialSettingsTable.id, existing.id))
        .returning()
    : await tx
        .insert(financialSettingsTable)
        .values({
          workspaceId: input.workspaceId,
          taxRatePercent: 600,
          emergencyReserveTarget: 0,
          emergencyReserveCurrent: plan.reserveAfterCents,
          emergencyReserveAccountId: linkedAccountId,
          emergencyReserveConfigured: true,
        })
        .returning();

  const actorDisplay = formatAuditActorDisplay(input.actor);
  const labelAction = input.direction === "deposit" ? "Guardar na reserva de emergência" : "Retirar da reserva de emergência";
  const cleanNotes = input.notes?.trim() || null;

  // Record an internal transfer entry in financial_transactions explicitly marked fora da DRE
  // (entryKind='reserve_transfer', excludeFromDre=true) so it is visible in the statement without ever touching DRE or MRR.
  const [ledgerTx] = await tx
    .insert(financialTransactionsTable)
    .values({
      workspaceId: input.workspaceId,
      type: input.direction === "deposit" ? "outflow" : "inflow",
      status: "paid",
      description: `Transferência interna — ${labelAction}`,
      amount: input.amountCents,
      dueDate: movementDate,
      paidAt: movementDate,
      accountId: linkedAccountId,
      costType: null,
      entryKind: "reserve_transfer",
      excludeFromDre: true,
      actorLabel: actorDisplay,
      notes: cleanNotes,
      paymentNotes: `Transferência interna (fora da DRE): reserva ${formatBRL(plan.reserveBeforeCents)} → ${formatBRL(plan.reserveAfterCents)}${cleanNotes ? ` | ${cleanNotes}` : ""} | Ator: ${actorDisplay}`,
      approvalStatus: "approved",
    })
    .returning();

  const [movement] = await tx
    .insert(emergencyReserveMovementsTable)
    .values({
      workspaceId: input.workspaceId,
      accountId: linkedAccountId,
      sourceAccountId: sourceAccId,
      direction: input.direction,
      amount: input.amountCents,
      balanceBefore: plan.reserveBeforeCents,
      balanceAfter: plan.reserveAfterCents,
      movementDate,
      notes: cleanNotes,
      actorLabel: actorDisplay,
      userId: input.actor.userId ?? null,
      transactionId: ledgerTx.id,
    })
    .returning();

  await recordFinanceAudit(tx, {
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: input.direction === "deposit" ? "reserve_deposit" : "reserve_withdraw",
    entityType: "settings",
    entityId: savedSettings.id,
    transactionId: ledgerTx.id,
    paramsJson: input.paramsJson,
    beforeJson: {
      emergencyReserveCurrent: plan.reserveBeforeCents,
      freeBalance: plan.freeBalanceBeforeCents,
    },
    afterJson: {
      emergencyReserveCurrent: plan.reserveAfterCents,
      freeBalance: plan.freeBalanceAfterCents,
      movementId: movement.id,
    },
    reason: cleanNotes,
  });

  const { resumo } = await getEmergencyReserveState(input.workspaceId, tx);
  return { movement, transaction: ledgerTx, resumo, plan };
}

export async function reconcileAccountBalanceInTx(
  tx: DbExecutor,
  input: {
    workspaceId: string;
    account: FinancialAccount;
    realBalanceCents: number;
    reason: string;
    adjustmentDateISO?: string | null;
    actor: AuditActor;
    paramsJson?: Record<string, unknown>;
  },
): Promise<{
  account: FinancialAccount;
  adjustmentTransaction: FinancialTransaction | null;
  plan: ReturnType<typeof computeReconciliationPlan>;
  actorDisplay: string;
}> {
  const cleanReason = input.reason.trim();
  if (cleanReason.length < 3) {
    throw new FinanceDomainError("validacao", "motivo é obrigatório (mínimo 3 caracteres) para conciliar saldo de conta.");
  }

  const plan = computeReconciliationPlan({
    accountBalanceCents: input.account.currentBalance,
    realBalanceCents: input.realBalanceCents,
  });
  const actorDisplay = formatAuditActorDisplay(input.actor);

  if (!plan.precisaAjuste) {
    return {
      account: input.account,
      adjustmentTransaction: null,
      plan,
      actorDisplay,
    };
  }

  const now = new Date();
  const adjustmentDate = parseIsoDateToNoonUtc(input.adjustmentDateISO || todaySaoPauloISO(), "data");

  // Update ONLY the target account balance — never modify or delete any existing transaction.
  const [updatedAccount] = await tx
    .update(financialAccountsTable)
    .set({
      currentBalance: plan.saldoRealCents,
      updatedAt: now,
    })
    .where(and(eq(financialAccountsTable.id, input.account.id), eq(financialAccountsTable.workspaceId, input.workspaceId)))
    .returning();

  const diffFormatted = formatSignedBRL(plan.diferencaCents);
  const [adjustmentTransaction] = await tx
    .insert(financialTransactionsTable)
    .values({
      workspaceId: input.workspaceId,
      type: plan.tipoLancamento,
      status: "paid",
      description: `Ajuste de conciliação — ${input.account.name}`,
      amount: plan.valorAbsolutoCents,
      dueDate: adjustmentDate,
      paidAt: adjustmentDate,
      accountId: input.account.id,
      costType: null,
      entryKind: "reconciliation_adjustment",
      excludeFromDre: true,
      actorLabel: actorDisplay,
      notes: cleanReason,
      paymentNotes: `Ajuste de conciliação (fora da DRE): sistema ${formatBRL(plan.saldoAnteriorCents)} → real ${formatBRL(plan.saldoRealCents)} (diferença ${diffFormatted}) | Motivo: ${cleanReason} | Ator: ${actorDisplay}`,
      approvalStatus: "approved",
    })
    .returning();

  await recordFinanceAudit(tx, {
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: "account_balance_reconciled",
    entityType: "account",
    entityId: updatedAccount.id,
    transactionId: adjustmentTransaction.id,
    paramsJson: input.paramsJson,
    beforeJson: {
      accountId: input.account.id,
      name: input.account.name,
      currentBalance: plan.saldoAnteriorCents,
    },
    afterJson: {
      accountId: updatedAccount.id,
      name: updatedAccount.name,
      currentBalance: plan.saldoRealCents,
      diferencaCents: plan.diferencaCents,
      adjustmentTransactionId: adjustmentTransaction.id,
    },
    reason: cleanReason,
  });

  return {
    account: updatedAccount,
    adjustmentTransaction,
    plan,
    actorDisplay,
  };
}
