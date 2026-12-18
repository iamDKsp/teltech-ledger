import {
  db,
  financialTransactionsTable,
  financialAccountsTable,
  financialSettingsTable,
  financialStrategicPlansTable,
  clientsTable,
  clientSalesTable,
  saleItemsTable,
  projectsTable,
  type FinancialTransaction,
} from "@workspace/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { recordFinanceAudit, type AuditActor, type DbExecutor } from "./finance-audit";
import {
  FinanceDomainError,
  calculateMonthlyDre,
  calculateProductProfitability,
  detectFinancialInconsistencies,
  formatDateISO,
  isAbonadoTransaction,
  isNonBillableClientType,
  normalizePaymentMethodToDb,
  parseIsoDateToNoonUtc,
  todaySaoPauloISO,
} from "./finance-format";
import {
  handleAbonadoTransactionSoftDeleteInTx,
  processReferralOnPaymentInTx,
  revertReferralOnPaymentReversalInTx,
  type ReferralPaymentOutcome,
  type ReferralReversalOutcome,
} from "./referrals-domain";
import {
  enqueueExpenseAlert,
  enqueueMovementAlert,
  enqueuePaymentReceipt,
  enqueueWithdrawalAlert,
  triggerImmediateWorker,
} from "./whatsapp-automation";

export { recordFinanceAudit, type AuditActor, type DbExecutor };

export async function updateAccountBalance(ex: DbExecutor, accountId: string | null | undefined, deltaCents: number): Promise<void> {
  if (!accountId || deltaCents === 0) return;
  await ex
    .update(financialAccountsTable)
    .set({
      currentBalance: sql`${financialAccountsTable.currentBalance} + ${deltaCents}`,
      updatedAt: new Date(),
    })
    .where(eq(financialAccountsTable.id, accountId));
}

export async function resolveDefaultAccountId(ex: DbExecutor, workspaceId: string): Promise<string | null> {
  const accounts = await ex
    .select({
      id: financialAccountsTable.id,
      isDefault: financialAccountsTable.isDefault,
    })
    .from(financialAccountsTable)
    .where(and(eq(financialAccountsTable.workspaceId, workspaceId), eq(financialAccountsTable.isActive, true)));

  if (accounts.length === 0) return null;
  const primary = accounts.find((a) => a.isDefault);
  return primary?.id ?? accounts[0].id;
}

// ─── Settle Transaction (Full or Partial) ─────────────────────────────────────

export interface SettleTransactionInput {
  workspaceId: string;
  transactionId: string;
  paidAt?: Date | string | null;
  receivedAmountCents?: number | null;
  accountId?: string | null;
  paymentMethod?: string | null;
  receiptUrl?: string | null;
  paymentNotes?: string | null;
  /** Explicit toggle: true sends WhatsApp receipt to client (if eligible), false suppresses it. */
  sendClientReceipt?: boolean;
  actor: AuditActor;
}

export interface SettleTransactionResult {
  transaction: FinancialTransaction;
  remainderTransaction: FinancialTransaction | null;
  partial: boolean;
  accountIdUsed: string | null;
  referralOutcome: ReferralPaymentOutcome | null;
  clientReceiptQueued: boolean;
}

export async function settleTransactionInTx(
  tx: DbExecutor,
  input: SettleTransactionInput,
): Promise<SettleTransactionResult> {
  const [existing] = await tx
    .select()
    .from(financialTransactionsTable)
    .where(
      and(
        eq(financialTransactionsTable.id, input.transactionId),
        eq(financialTransactionsTable.workspaceId, input.workspaceId),
      ),
    )
    .limit(1);

  if (!existing || existing.deletedAt) {
    throw new FinanceDomainError("nao_encontrado", "Lançamento financeiro não encontrado.");
  }
  if (existing.status === "paid") {
    throw new FinanceDomainError("conflito_estado", "Este lançamento já está liquidado/pago.", {
      id: existing.id,
      status: existing.status,
      paidAt: existing.paidAt,
    });
  }
  if (existing.status === "cancelled") {
    throw new FinanceDomainError("conflito_estado", "Não é possível baixar um lançamento cancelado.", {
      id: existing.id,
      status: existing.status,
    });
  }
  if (isAbonadoTransaction(existing)) {
    throw new FinanceDomainError(
      "conflito_estado",
      "Esta mensalidade está abonada (não gera cobrança nem receita) e não pode ser liquidada.",
      {
        id: existing.id,
        status: existing.status,
        indicacao_id: existing.indicacaoId ?? null,
        motivo_abono: existing.motivoAbono ?? null,
      },
    );
  }
  if (existing.approvalStatus === "pending_approval") {
    throw new FinanceDomainError(
      "alcada_necessaria",
      "Esta despesa aguarda aprovação de alçada antes de ser liquidada.",
      { id: existing.id, approvalStatus: existing.approvalStatus },
    );
  }
  if (existing.approvalStatus === "rejected") {
    throw new FinanceDomainError("conflito_estado", "Esta despesa foi reprovada na alçada e não pode ser liquidada.", {
      id: existing.id,
    });
  }

  // Resolve target bank account (explicit -> existing -> workspace primary)
  const targetAccountId = input.accountId ?? existing.accountId ?? (await resolveDefaultAccountId(tx, input.workspaceId));
  if (targetAccountId) {
    const [acc] = await tx
      .select({ id: financialAccountsTable.id, isActive: financialAccountsTable.isActive })
      .from(financialAccountsTable)
      .where(and(eq(financialAccountsTable.id, targetAccountId), eq(financialAccountsTable.workspaceId, input.workspaceId)))
      .limit(1);
    if (!acc || !acc.isActive) {
      throw new FinanceDomainError("validacao", "Conta bancária informada não existe ou está inativa.");
    }
  }

  const receivedCents = input.receivedAmountCents ?? existing.amount;
  if (!Number.isInteger(receivedCents) || receivedCents <= 0) {
    throw new FinanceDomainError("validacao", "Valor recebido/pago deve ser maior que zero.");
  }
  if (receivedCents > existing.amount) {
    throw new FinanceDomainError(
      "validacao",
      "Valor recebido/pago não pode ser maior que o valor do lançamento. Edite o lançamento se houve acréscimo de juros/multa.",
      { valor_lancamento_centavos: existing.amount, valor_recebido_centavos: receivedCents },
    );
  }

  const paidAtDate = input.paidAt
    ? typeof input.paidAt === "string" && /^\d{4}-\d{2}-\d{2}$/.test(input.paidAt.trim())
      ? parseIsoDateToNoonUtc(input.paidAt, "data_pagamento")
      : new Date(input.paidAt)
    : new Date();
  if (Number.isNaN(paidAtDate.getTime())) {
    throw new FinanceDomainError("validacao", "Data de pagamento inválida.");
  }

  const paymentMethodDb =
    input.paymentMethod !== undefined
      ? normalizePaymentMethodToDb(input.paymentMethod)
      : existing.paymentMethod ?? null;

  const isPartial = receivedCents < existing.amount;
  const remainderCents = existing.amount - receivedCents;

  const [updated] = await tx
    .update(financialTransactionsTable)
    .set({
      status: "paid",
      paidAt: paidAtDate,
      accountId: targetAccountId,
      paymentMethod: paymentMethodDb,
      receiptUrl: input.receiptUrl !== undefined ? input.receiptUrl || null : existing.receiptUrl,
      paymentNotes: input.paymentNotes !== undefined ? input.paymentNotes?.trim() || null : existing.paymentNotes,
      amount: receivedCents,
      originalAmount: isPartial ? existing.originalAmount ?? existing.amount : existing.originalAmount,
      updatedAt: new Date(),
    })
    .where(eq(financialTransactionsTable.id, existing.id))
    .returning();

  let remainderTransaction: FinancialTransaction | null = null;
  if (isPartial && remainderCents > 0) {
    const [child] = await tx
      .insert(financialTransactionsTable)
      .values({
        workspaceId: existing.workspaceId,
        type: existing.type,
        status: "pending",
        description: `${existing.description} (Saldo restante)`,
        amount: remainderCents,
        notes: existing.notes,
        dueDate: existing.dueDate,
        paidAt: null,
        paymentMethod: null,
        receiptUrl: null,
        accountId: targetAccountId,
        costType: existing.type === "inflow" ? null : existing.costType,
        partnerId: existing.partnerId,
        supplierName: existing.supplierName,
        approvalStatus: "approved",
        isReimbursement: existing.isReimbursement,
        reimbursementStatus: existing.reimbursementStatus,
        isRecurring: false,
        recurringInterval: null,
        installmentNumber: existing.installmentNumber,
        installmentsTotal: existing.installmentsTotal,
        installmentGroupId: existing.installmentGroupId,
        pauseBilling: existing.pauseBilling,
        categoryId: existing.categoryId,
        clientId: existing.clientId,
        projectId: existing.projectId,
        saleId: existing.saleId,
        saleItemId: existing.saleItemId,
        revenueType: existing.revenueType,
        referenceMonth: existing.referenceMonth,
        teamMemberId: existing.teamMemberId,
        parentTransactionId: existing.id,
        originalAmount: existing.originalAmount ?? existing.amount,
      })
      .returning();
    remainderTransaction = child;
  }

  // Update bank balance atomically
  if (targetAccountId) {
    const delta = updated.type === "inflow" ? updated.amount : -updated.amount;
    await updateAccountBalance(tx, targetAccountId, delta);
  }

  await recordFinanceAudit(tx, {
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: isPartial ? "partial_settled" : "settled",
    entityType: "transaction",
    entityId: updated.id,
    transactionId: updated.id,
    paramsJson: {
      paidAt: paidAtDate.toISOString(),
      receivedAmountCents: receivedCents,
      accountId: targetAccountId,
      paymentMethod: paymentMethodDb,
      paymentNotes: input.paymentNotes ?? null,
      sendClientReceipt: input.sendClientReceipt ?? null,
    },
    beforeJson: existing as unknown as Record<string, unknown>,
    afterJson: {
      transaction: updated,
      remainderTransaction,
    } as unknown as Record<string, unknown>,
  });

  // Trigger referral abono if this is the referred client's first actually paid recurring monthly fee
  const referralOutcome = await processReferralOnPaymentInTx(tx, {
    workspaceId: input.workspaceId,
    transaction: updated,
    isPartial,
    actor: input.actor,
  });

  // Trigger WhatsApp notifications inside the same transaction
  let clientReceiptQueued = false;
  if (updated.type === "outflow") {
    if (updated.costType === "partner_withdrawal") {
      await enqueueWithdrawalAlert(tx, input.workspaceId, updated, input.actor.userId ?? null);
    } else {
      await enqueueExpenseAlert(tx, input.workspaceId, updated, input.actor.userId ?? null, false);
    }
  } else if (updated.type === "inflow") {
    if (updated.clientId) {
      clientReceiptQueued = await enqueuePaymentReceipt(tx, input.workspaceId, updated, {
        sendClientReceipt: input.sendClientReceipt,
      });
    } else {
      await enqueueMovementAlert(tx, input.workspaceId, updated, input.actor.userId ?? null, "paid");
    }
  }

  return {
    transaction: updated,
    remainderTransaction,
    partial: isPartial,
    accountIdUsed: targetAccountId,
    referralOutcome,
    clientReceiptQueued,
  };
}

export async function settleTransaction(input: SettleTransactionInput): Promise<SettleTransactionResult> {
  const result = await db.transaction((tx) => settleTransactionInTx(tx, input));
  triggerImmediateWorker();
  return result;
}

// ─── Revert Settlement (Undo "Baixar") ────────────────────────────────────────

export interface RevertSettlementInput {
  workspaceId: string;
  transactionId: string;
  reason: string;
  actor: AuditActor;
}

export interface RevertSettlementResult {
  transaction: FinancialTransaction;
  revertedAmountCents: number;
  removedRemainderIds: string[];
  referralReversal: ReferralReversalOutcome | null;
}

export async function revertTransactionSettlementInTx(
  tx: DbExecutor,
  input: RevertSettlementInput,
): Promise<RevertSettlementResult> {
  const reason = input.reason?.trim();
  if (!reason || reason.length < 3) {
    throw new FinanceDomainError("validacao", "Informe o motivo da reversão da baixa (mínimo 3 caracteres).");
  }

  const [existing] = await tx
    .select()
    .from(financialTransactionsTable)
    .where(
      and(
        eq(financialTransactionsTable.id, input.transactionId),
        eq(financialTransactionsTable.workspaceId, input.workspaceId),
      ),
    )
    .limit(1);

  if (!existing || existing.deletedAt) {
    throw new FinanceDomainError("nao_encontrado", "Lançamento financeiro não encontrado.");
  }
  if (existing.status !== "paid") {
    throw new FinanceDomainError(
      "conflito_estado",
      "Somente lançamentos liquidados podem ter a baixa revertida.",
      { id: existing.id, status: existing.status },
    );
  }

  // Check if this transaction spawned partial-settlement remainder children
  const children = await tx
    .select()
    .from(financialTransactionsTable)
    .where(
      and(
        eq(financialTransactionsTable.workspaceId, input.workspaceId),
        eq(financialTransactionsTable.parentTransactionId, existing.id),
        isNull(financialTransactionsTable.deletedAt),
      ),
    );

  const paidChild = children.find((c) => c.status === "paid");
  if (paidChild) {
    throw new FinanceDomainError(
      "conflito_estado",
      "Este lançamento teve baixa parcial e o saldo restante já foi liquidado. Reverta primeiro o lançamento de saldo restante.",
      { remainderTransactionId: paidChild.id },
    );
  }

  const removedRemainderIds: string[] = [];
  let restoredAmount = existing.amount;
  if (children.length > 0 && existing.originalAmount && existing.originalAmount > existing.amount) {
    restoredAmount = existing.originalAmount;
    for (const child of children) {
      await tx
        .update(financialTransactionsTable)
        .set({
          deletedAt: new Date(),
          deletedBy: input.actor.userId ?? null,
          deletionReason: `Reversão de baixa parcial do lançamento ${existing.id}: ${reason}`,
          updatedAt: new Date(),
        })
        .where(eq(financialTransactionsTable.id, child.id));
      removedRemainderIds.push(child.id);
    }
  }

  // Revert account balance delta
  if (existing.accountId) {
    const revertDelta = existing.type === "inflow" ? -existing.amount : existing.amount;
    await updateAccountBalance(tx, existing.accountId, revertDelta);
  }

  const [reverted] = await tx
    .update(financialTransactionsTable)
    .set({
      status: "pending",
      paidAt: null,
      amount: restoredAmount,
      originalAmount: null,
      paymentNotes: `Baixa revertida: ${reason}`,
      updatedAt: new Date(),
    })
    .where(eq(financialTransactionsTable.id, existing.id))
    .returning();

  await recordFinanceAudit(tx, {
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: "settlement_reverted",
    entityType: "transaction",
    entityId: reverted.id,
    transactionId: reverted.id,
    paramsJson: { reason, removedRemainderIds },
    beforeJson: existing as unknown as Record<string, unknown>,
    afterJson: reverted as unknown as Record<string, unknown>,
  });

  // Undo any unconsumed referral abono generated by this payment (idempotent!)
  const referralReversal = await revertReferralOnPaymentReversalInTx(tx, {
    workspaceId: input.workspaceId,
    transaction: existing,
    reason,
    actor: input.actor,
  });

  return {
    transaction: reverted,
    revertedAmountCents: existing.amount,
    removedRemainderIds,
    referralReversal,
  };
}

export async function revertTransactionSettlement(input: RevertSettlementInput): Promise<RevertSettlementResult> {
  return db.transaction((tx) => revertTransactionSettlementInTx(tx, input));
}

// ─── Soft Delete & Restore Transaction ────────────────────────────────────────

export async function softDeleteTransactionInTx(
  tx: DbExecutor,
  input: {
    workspaceId: string;
    transactionId: string;
    reason?: string | null;
    actor: AuditActor;
  },
): Promise<FinancialTransaction> {
  const [existing] = await tx
    .select()
    .from(financialTransactionsTable)
    .where(
      and(
        eq(financialTransactionsTable.id, input.transactionId),
        eq(financialTransactionsTable.workspaceId, input.workspaceId),
      ),
    )
    .limit(1);

  if (!existing) {
    throw new FinanceDomainError("nao_encontrado", "Lançamento financeiro não encontrado.");
  }
  if (existing.deletedAt) {
    throw new FinanceDomainError("conflito_estado", "Este lançamento já está excluído.", {
      id: existing.id,
      deletedAt: existing.deletedAt,
    });
  }

  if (existing.status === "paid" && existing.accountId) {
    const delta = existing.type === "inflow" ? -existing.amount : existing.amount;
    await updateAccountBalance(tx, existing.accountId, delta);
  }

  const [deleted] = await tx
    .update(financialTransactionsTable)
    .set({
      deletedAt: new Date(),
      deletedBy: input.actor.userId ?? null,
      deletionReason: input.reason?.trim() || "Excluído pelo usuário",
      updatedAt: new Date(),
    })
    .where(eq(financialTransactionsTable.id, existing.id))
    .returning();

  await recordFinanceAudit(tx, {
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: "deleted",
    entityType: "transaction",
    entityId: deleted.id,
    transactionId: deleted.id,
    paramsJson: { reason: input.reason ?? null },
    beforeJson: existing as unknown as Record<string, unknown>,
    afterJson: deleted as unknown as Record<string, unknown>,
  });

  if (existing.status === "paid" && existing.type === "inflow") {
    await revertReferralOnPaymentReversalInTx(tx, {
      workspaceId: input.workspaceId,
      transaction: existing,
      reason: input.reason?.trim() || "Lançamento excluído (soft delete)",
      actor: input.actor,
    });
  } else if (isAbonadoTransaction(existing)) {
    await handleAbonadoTransactionSoftDeleteInTx(tx, {
      workspaceId: input.workspaceId,
      transaction: existing,
      reason: input.reason,
      actor: input.actor,
    });
  }

  return deleted;
}

export async function softDeleteTransaction(input: {
  workspaceId: string;
  transactionId: string;
  reason?: string | null;
  actor: AuditActor;
}): Promise<FinancialTransaction> {
  return db.transaction((tx) => softDeleteTransactionInTx(tx, input));
}

export async function restoreTransactionInTx(
  tx: DbExecutor,
  input: {
    workspaceId: string;
    transactionId: string;
    actor: AuditActor;
  },
): Promise<FinancialTransaction> {
  const [existing] = await tx
    .select()
    .from(financialTransactionsTable)
    .where(
      and(
        eq(financialTransactionsTable.id, input.transactionId),
        eq(financialTransactionsTable.workspaceId, input.workspaceId),
      ),
    )
    .limit(1);

  if (!existing) {
    throw new FinanceDomainError("nao_encontrado", "Lançamento financeiro não encontrado.");
  }
  if (!existing.deletedAt) {
    throw new FinanceDomainError("conflito_estado", "Este lançamento não está excluído.", { id: existing.id });
  }

  const [restored] = await tx
    .update(financialTransactionsTable)
    .set({
      deletedAt: null,
      deletedBy: null,
      deletionReason: null,
      updatedAt: new Date(),
    })
    .where(eq(financialTransactionsTable.id, existing.id))
    .returning();

  if (restored.status === "paid" && restored.accountId) {
    const delta = restored.type === "inflow" ? restored.amount : -restored.amount;
    await updateAccountBalance(tx, restored.accountId, delta);
  }

  await recordFinanceAudit(tx, {
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: "restored",
    entityType: "transaction",
    entityId: restored.id,
    transactionId: restored.id,
    beforeJson: existing as unknown as Record<string, unknown>,
    afterJson: restored as unknown as Record<string, unknown>,
  });

  return restored;
}

export async function restoreTransaction(input: {
  workspaceId: string;
  transactionId: string;
  actor: AuditActor;
}): Promise<FinancialTransaction> {
  return db.transaction((tx) => restoreTransactionInTx(tx, input));
}

// ─── Reconcile Orphan "Conta Geral" Transactions ──────────────────────────────

export async function reconcileOrphanTransactions(input: {
  workspaceId: string;
  targetAccountId: string;
  recalculateBalance: boolean;
  actor: AuditActor;
}): Promise<{ migratedCount: number; paidMigratedCount: number; previousBalance: number; newBalance: number }> {
  return db.transaction(async (tx) => {
    const [account] = await tx
      .select()
      .from(financialAccountsTable)
      .where(
        and(
          eq(financialAccountsTable.id, input.targetAccountId),
          eq(financialAccountsTable.workspaceId, input.workspaceId),
          eq(financialAccountsTable.isActive, true),
        ),
      )
      .limit(1);

    if (!account) {
      throw new FinanceDomainError("nao_encontrado", "Conta bancária de destino não encontrada ou inativa.");
    }

    const orphans = await tx
      .select()
      .from(financialTransactionsTable)
      .where(
        and(
          eq(financialTransactionsTable.workspaceId, input.workspaceId),
          isNull(financialTransactionsTable.accountId),
          isNull(financialTransactionsTable.deletedAt),
        ),
      );

    let paidMigratedCount = 0;
    if (orphans.length > 0) {
      paidMigratedCount = orphans.filter((o) => o.status === "paid").length;
      await tx
        .update(financialTransactionsTable)
        .set({ accountId: account.id, updatedAt: new Date() })
        .where(
          and(
            eq(financialTransactionsTable.workspaceId, input.workspaceId),
            isNull(financialTransactionsTable.accountId),
            isNull(financialTransactionsTable.deletedAt),
          ),
        );
    }

    let newBalance = account.currentBalance;
    if (input.recalculateBalance) {
      const accountPaidTxs = await tx
        .select({ type: financialTransactionsTable.type, amount: financialTransactionsTable.amount })
        .from(financialTransactionsTable)
        .where(
          and(
            eq(financialTransactionsTable.workspaceId, input.workspaceId),
            eq(financialTransactionsTable.accountId, account.id),
            eq(financialTransactionsTable.status, "paid"),
            isNull(financialTransactionsTable.deletedAt),
          ),
        );

      const netDelta = accountPaidTxs.reduce((sum, row) => sum + (row.type === "inflow" ? row.amount : -row.amount), 0);
      newBalance = account.initialBalance + netDelta;

      await tx
        .update(financialAccountsTable)
        .set({ currentBalance: newBalance, updatedAt: new Date() })
        .where(eq(financialAccountsTable.id, account.id));
    }

    await recordFinanceAudit(tx, {
      workspaceId: input.workspaceId,
      actor: input.actor,
      action: "reconciled_orphan_account",
      entityType: "account",
      entityId: account.id,
      paramsJson: {
        targetAccountId: account.id,
        recalculateBalance: input.recalculateBalance,
      },
      beforeJson: { currentBalance: account.currentBalance, orphanCount: orphans.length },
      afterJson: { currentBalance: newBalance, migratedCount: orphans.length, paidMigratedCount },
    });

    return {
      migratedCount: orphans.length,
      paidMigratedCount,
      previousBalance: account.currentBalance,
      newBalance,
    };
  });
}

// ─── Monthly DRE & Product Profitability (DB Wrappers) ────────────────────────

export async function getMonthlyDre(
  workspaceId: string,
  year: number,
  month: number,
  regime: "caixa" | "competencia" = "caixa",
) {
  const [transactions, settingsList, projects, clients] = await Promise.all([
    db
      .select()
      .from(financialTransactionsTable)
      .where(and(eq(financialTransactionsTable.workspaceId, workspaceId), isNull(financialTransactionsTable.deletedAt))),
    db.select().from(financialSettingsTable).where(eq(financialSettingsTable.workspaceId, workspaceId)).limit(1),
    db.select().from(projectsTable).where(eq(projectsTable.workspaceId, workspaceId)),
    db.select({ id: clientsTable.id, clientType: clientsTable.clientType }).from(clientsTable).where(eq(clientsTable.workspaceId, workspaceId)),
  ]);

  const nonBillableClientIds = new Set(
    clients.filter((c) => isNonBillableClientType(c.clientType)).map((c) => c.id),
  );
  const settings = settingsList[0] ?? { taxRatePercent: 600 };
  return calculateMonthlyDre({
    transactions,
    projects,
    year,
    month,
    taxRatePercent: settings.taxRatePercent,
    regime,
    nonBillableClientIds,
  });
}

export async function getProductProfitability(
  workspaceId: string,
  options?: { month?: number | null; year?: number | null; regime?: "caixa" | "competencia" },
) {
  const [projects, transactions, clients] = await Promise.all([
    db.select().from(projectsTable).where(eq(projectsTable.workspaceId, workspaceId)),
    db
      .select()
      .from(financialTransactionsTable)
      .where(
        and(
          eq(financialTransactionsTable.workspaceId, workspaceId),
          eq(financialTransactionsTable.status, "paid"),
          isNull(financialTransactionsTable.deletedAt),
        ),
      ),
    db.select().from(clientsTable).where(eq(clientsTable.workspaceId, workspaceId)),
  ]);

  return calculateProductProfitability({
    transactions,
    projects,
    clients,
    month: options?.month ?? null,
    year: options?.year ?? null,
    regime: options?.regime ?? "caixa",
  });
}

// ─── Diagnostics Runner (DB Wrapper) ──────────────────────────────────────────

export async function runFinancialDiagnostics(workspaceId: string) {
  const [transactions, clients, accounts, sales, saleItems] = await Promise.all([
    db
      .select()
      .from(financialTransactionsTable)
      .where(and(eq(financialTransactionsTable.workspaceId, workspaceId), isNull(financialTransactionsTable.deletedAt))),
    db.select().from(clientsTable).where(eq(clientsTable.workspaceId, workspaceId)),
    db.select().from(financialAccountsTable).where(eq(financialAccountsTable.workspaceId, workspaceId)),
    db.select().from(clientSalesTable).where(eq(clientSalesTable.workspaceId, workspaceId)),
    db.select().from(saleItemsTable).where(eq(saleItemsTable.workspaceId, workspaceId)),
  ]);

  const todayISO = todaySaoPauloISO();
  const issues = detectFinancialInconsistencies({
    transactions,
    clients,
    accounts,
    sales,
    saleItems,
    todayISO,
  });

  return {
    gerado_em: formatDateISO(new Date()),
    total_problemas: issues.length,
    resumo_severidade: {
      critica: issues.filter((i) => i.severidade === "critica").length,
      alta: issues.filter((i) => i.severidade === "alta").length,
      media: issues.filter((i) => i.severidade === "media").length,
      baixa: issues.filter((i) => i.severidade === "baixa").length,
    },
    inconsistencias: issues,
  };
}

// ─── Strategic Plan (6M Goals + Product Pricing) ──────────────────────────────

export interface ProductPricingConfig {
  pdvMonthly: number;
  pdvSetup: number;
  pdvMultiMonthly: number;
  sharkSaasMonthly: number;
  sharkSaasSetup: number;
  sharkPersonnaliteEntry: number;
  sharkPersonnaliteMonthly: number;
}

export interface StrategicMonthGoal {
  monthIndex: number;
  monthLabel: string;
  pdvCount: number;
  pdvMultiCount: number;
  sharkSaasCount: number;
  sharkPersonnaliteCount: number;
}

export const DEFAULT_STRATEGIC_PRICING: ProductPricingConfig = {
  pdvMonthly: 140,
  pdvSetup: 120,
  pdvMultiMonthly: 90,
  sharkSaasMonthly: 250,
  sharkSaasSetup: 500,
  sharkPersonnaliteEntry: 3000,
  sharkPersonnaliteMonthly: 300,
};

export function buildDefaultStrategicMonths(now: Date = new Date()): StrategicMonthGoal[] {
  const shortMonths = ["Jan", "Fev", "Mar", "Abr", "Mai", "Jun", "Jul", "Ago", "Set", "Out", "Nov", "Dez"];
  const labels: string[] = [];
  for (let i = 0; i < 6; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() + i, 1);
    labels.push(`Mês ${i + 1} (${shortMonths[d.getMonth()]}/${String(d.getFullYear()).slice(-2)})`);
  }
  return [
    { monthIndex: 1, monthLabel: labels[0], pdvCount: 3, pdvMultiCount: 0, sharkSaasCount: 0, sharkPersonnaliteCount: 0 },
    { monthIndex: 2, monthLabel: labels[1], pdvCount: 4, pdvMultiCount: 1, sharkSaasCount: 1, sharkPersonnaliteCount: 0 },
    { monthIndex: 3, monthLabel: labels[2], pdvCount: 4, pdvMultiCount: 0, sharkSaasCount: 1, sharkPersonnaliteCount: 1 },
    { monthIndex: 4, monthLabel: labels[3], pdvCount: 5, pdvMultiCount: 1, sharkSaasCount: 1, sharkPersonnaliteCount: 0 },
    { monthIndex: 5, monthLabel: labels[4], pdvCount: 5, pdvMultiCount: 1, sharkSaasCount: 1, sharkPersonnaliteCount: 0 },
    { monthIndex: 6, monthLabel: labels[5], pdvCount: 6, pdvMultiCount: 1, sharkSaasCount: 1, sharkPersonnaliteCount: 1 },
  ];
}

export async function getStrategicPlan(workspaceId: string): Promise<{
  version: number;
  pricing: ProductPricingConfig;
  months: StrategicMonthGoal[];
  updatedAt: string;
  persisted: boolean;
}> {
  const [row] = await db
    .select()
    .from(financialStrategicPlansTable)
    .where(eq(financialStrategicPlansTable.workspaceId, workspaceId))
    .limit(1);

  if (!row) {
    return {
      version: 2,
      pricing: { ...DEFAULT_STRATEGIC_PRICING },
      months: buildDefaultStrategicMonths(),
      updatedAt: new Date().toISOString(),
      persisted: false,
    };
  }

  return {
    version: row.version,
    pricing: { ...DEFAULT_STRATEGIC_PRICING, ...(row.pricing as Partial<ProductPricingConfig>) },
    months: Array.isArray(row.months) && row.months.length === 6
      ? (row.months as unknown as StrategicMonthGoal[])
      : buildDefaultStrategicMonths(),
    updatedAt: row.updatedAt.toISOString(),
    persisted: true,
  };
}

export async function saveStrategicPlan(
  workspaceId: string,
  input: {
    pricing?: Partial<ProductPricingConfig>;
    months?: StrategicMonthGoal[];
    actor?: AuditActor;
  },
) {
  const current = await getStrategicPlan(workspaceId);
  const nextPricing: ProductPricingConfig = {
    ...current.pricing,
    ...(input.pricing ?? {}),
  };
  const nextMonths: StrategicMonthGoal[] =
    Array.isArray(input.months) && input.months.length === 6 ? input.months : current.months;

  const [saved] = await db
    .insert(financialStrategicPlansTable)
    .values({
      workspaceId,
      version: 2,
      pricing: nextPricing as unknown as Record<string, number>,
      months: nextMonths as unknown as Array<Record<string, unknown>>,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: financialStrategicPlansTable.workspaceId,
      set: {
        pricing: nextPricing as unknown as Record<string, number>,
        months: nextMonths as unknown as Array<Record<string, unknown>>,
        updatedAt: new Date(),
      },
    })
    .returning();

  if (input.actor) {
    await recordFinanceAudit(db, {
      workspaceId,
      actor: input.actor,
      action: "updated_strategic_plan",
      entityType: "strategic_plan",
      entityId: saved.id,
      beforeJson: { pricing: current.pricing, months: current.months },
      afterJson: { pricing: nextPricing, months: nextMonths },
    });
  }

  return {
    version: saved.version,
    pricing: nextPricing,
    months: nextMonths,
    updatedAt: saved.updatedAt.toISOString(),
    persisted: true,
  };
}
