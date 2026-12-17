import {
  db,
  clientsTable,
  clientContractsTable,
  clientSalesTable,
  saleItemsTable,
  saleModulesTable,
  financialTransactionsTable,
  indicacoesTable,
  whatsappMessagesTable,
  type Client,
  type FinancialTransaction,
  type Indicacao,
} from "@workspace/db";
import { and, asc, desc, eq, inArray, isNull, ne } from "drizzle-orm";
import { recordFinanceAudit, type AuditActor, type DbExecutor } from "./finance-audit";
import {
  FinanceDomainError,
  formatDateISO,
  isAbonadoTransaction,
  todaySaoPauloISO,
} from "./finance-format";
import {
  buildAbonoReason,
  isAbonoConsumed,
  isQualifyingPaidFirstMonthlyFee,
  isRecurringMonthlyTransaction,
  resolveReferralReferenceDateISO,
  selectNextEligibleMonthlyChargeForAbono,
} from "./referrals-logic";
import { subscriptionAmountAt, todayNoonUTC } from "./sales-schedule";

const SYSTEM_REFERRAL_ACTOR: AuditActor = {
  actorType: "system",
  actorLabel: "sistema-indicacoes",
  userId: null,
  toolName: "referrals_engine",
};

// ─── Resolve Referrer's Current Monthly Fee (in cents) ────────────────────────

export async function resolveClientMonthlyAmountCents(
  tx: DbExecutor,
  workspaceId: string,
  clientId: string,
  refDate: Date = todayNoonUTC(),
): Promise<number> {
  // 1. Active subscription items from active client_sales
  const activeSales = await tx
    .select({ id: clientSalesTable.id })
    .from(clientSalesTable)
    .where(
      and(
        eq(clientSalesTable.workspaceId, workspaceId),
        eq(clientSalesTable.clientId, clientId),
        eq(clientSalesTable.status, "active"),
      ),
    );

  if (activeSales.length > 0) {
    const saleIds = activeSales.map((s) => s.id);
    const subItems = await tx
      .select()
      .from(saleItemsTable)
      .where(
        and(
          eq(saleItemsTable.workspaceId, workspaceId),
          inArray(saleItemsTable.saleId, saleIds),
          eq(saleItemsTable.kind, "subscription"),
          inArray(saleItemsTable.status, ["active", "awaiting_start"]),
        ),
      );

    if (subItems.length > 0) {
      const itemIds = subItems.map((i) => i.id);
      const mods = await tx
        .select()
        .from(saleModulesTable)
        .where(inArray(saleModulesTable.saleItemId, itemIds));

      let total = 0;
      for (const item of subItems) {
        if (item.billingSource === "external" || (item.fixedAmount && item.fixedAmount > 0)) {
          total += item.fixedAmount ?? 0;
        } else {
          const itemMods = mods
            .filter((m) => m.saleItemId === item.id)
            .map((m) => ({
              price: m.price,
              startDate: new Date(m.startDate),
              endDate: m.endDate ? new Date(m.endDate) : null,
            }));
          total += subscriptionAmountAt(refDate, itemMods, item.fixedAmount);
        }
      }
      if (total > 0) return total;
    }
  }

  // 2. Active legacy client_contracts
  const legacyContracts = await tx
    .select({ monthlyAmount: clientContractsTable.monthlyAmount })
    .from(clientContractsTable)
    .where(
      and(
        eq(clientContractsTable.workspaceId, workspaceId),
        eq(clientContractsTable.clientId, clientId),
        eq(clientContractsTable.status, "active"),
      ),
    );
  const legacyTotal = legacyContracts.reduce((s, c) => s + (c.monthlyAmount || 0), 0);
  if (legacyTotal > 0) return legacyTotal;

  // 3. Fallback: latest non-deleted, non-cancelled recurring inflow transaction with amount > 0
  const recentTxs = await tx
    .select()
    .from(financialTransactionsTable)
    .where(
      and(
        eq(financialTransactionsTable.workspaceId, workspaceId),
        eq(financialTransactionsTable.clientId, clientId),
        eq(financialTransactionsTable.type, "inflow"),
        isNull(financialTransactionsTable.deletedAt),
      ),
    )
    .orderBy(desc(financialTransactionsTable.dueDate))
    .limit(20);

  const recurringTx = recentTxs.find(
    (t) => t.status !== "cancelled" && t.amount > 0 && isRecurringMonthlyTransaction(t),
  );
  return recurringTx?.amount ?? 0;
}

// ─── Load SaleItem Kinds for a Client's Transactions ──────────────────────────

async function loadSaleItemKindsMap(
  tx: DbExecutor,
  saleItemIds: Array<string | null | undefined>,
): Promise<Map<string, string>> {
  const uniqueIds = Array.from(new Set(saleItemIds.filter((id): id is string => Boolean(id))));
  if (uniqueIds.length === 0) return new Map();
  const rows = await tx
    .select({ id: saleItemsTable.id, kind: saleItemsTable.kind })
    .from(saleItemsTable)
    .where(inArray(saleItemsTable.id, uniqueIds));
  return new Map(rows.map((r) => [r.id, r.kind]));
}

// ─── Register Referral (New Client, Sale, or Existing Client) ─────────────────

export interface RegisterReferralInput {
  workspaceId: string;
  clienteIndicadorId: string;
  clienteIndicadoId: string;
  vendaIndicadoId?: string | null;
  observacoes?: string | null;
  actor: AuditActor;
  /** When called from venda_criar after cliente_criar, attach venda_indicado_id instead of failing on same referrer. */
  allowAttachExistingSameReferrer?: boolean;
  /** When registering retroactively for an existing client, trigger abono if client already has a qualifying paid monthly fee. */
  triggerIfAlreadyPaid?: boolean;
  referenceDateISO?: string;
}

export interface RegisterReferralResult {
  indicacao: Indicacao;
  attachedExisting: boolean;
  abonoTriggered: ReferralPaymentOutcome | null;
}

export async function registerReferralInTx(
  tx: DbExecutor,
  input: RegisterReferralInput,
): Promise<RegisterReferralResult> {
  if (input.clienteIndicadorId === input.clienteIndicadoId) {
    throw new FinanceDomainError("validacao", "Um cliente não pode indicar a si mesmo.");
  }

  const [indicador] = await tx
    .select()
    .from(clientsTable)
    .where(and(eq(clientsTable.id, input.clienteIndicadorId), eq(clientsTable.workspaceId, input.workspaceId)))
    .limit(1);
  if (!indicador) {
    throw new FinanceDomainError("nao_encontrado", `Cliente indicador não encontrado: ${input.clienteIndicadorId}`);
  }
  if (indicador.status !== "active") {
    throw new FinanceDomainError(
      "conflito_estado",
      `Cliente indicador "${indicador.name}" está inativo/cancelado e não pode registrar nova indicação.`,
      { cliente_indicador_id: indicador.id, status: indicador.status },
    );
  }

  const [indicado] = await tx
    .select()
    .from(clientsTable)
    .where(and(eq(clientsTable.id, input.clienteIndicadoId), eq(clientsTable.workspaceId, input.workspaceId)))
    .limit(1);
  if (!indicado) {
    throw new FinanceDomainError("nao_encontrado", `Cliente indicado não encontrado: ${input.clienteIndicadoId}`);
  }
  if (indicado.status !== "active") {
    throw new FinanceDomainError(
      "conflito_estado",
      `Cliente indicado "${indicado.name}" está inativo/cancelado e não pode receber indicação ativa.`,
      { cliente_indicado_id: indicado.id, status: indicado.status },
    );
  }

  let resolvedSaleId = input.vendaIndicadoId ?? null;
  if (resolvedSaleId) {
    const [sale] = await tx
      .select({ id: clientSalesTable.id, clientId: clientSalesTable.clientId })
      .from(clientSalesTable)
      .where(and(eq(clientSalesTable.id, resolvedSaleId), eq(clientSalesTable.workspaceId, input.workspaceId)))
      .limit(1);
    if (!sale) {
      throw new FinanceDomainError("nao_encontrado", `Venda indicada não encontrada: ${resolvedSaleId}`);
    }
    if (sale.clientId !== indicado.id) {
      throw new FinanceDomainError("validacao", "A venda informada não pertence ao cliente indicado.");
    }
  }

  // Check if there is already a non-cancelled indication for this referred client
  const [existing] = await tx
    .select()
    .from(indicacoesTable)
    .where(
      and(
        eq(indicacoesTable.workspaceId, input.workspaceId),
        eq(indicacoesTable.clienteIndicadoId, indicado.id),
        ne(indicacoesTable.status, "cancelada"),
      ),
    )
    .limit(1);

  if (existing) {
    if (existing.clienteIndicadorId === indicador.id && input.allowAttachExistingSameReferrer) {
      let updated = existing;
      if (resolvedSaleId && !existing.vendaIndicadoId) {
        [updated] = await tx
          .update(indicacoesTable)
          .set({ vendaIndicadoId: resolvedSaleId, updatedAt: new Date() })
          .where(eq(indicacoesTable.id, existing.id))
          .returning();

        await recordFinanceAudit(tx, {
          workspaceId: input.workspaceId,
          actor: input.actor,
          action: "indicacao_venda_vinculada",
          entityType: "indicacao",
          entityId: updated.id,
          beforeJson: { vendaIndicadoId: existing.vendaIndicadoId },
          afterJson: { vendaIndicadoId: updated.vendaIndicadoId },
        });
      }
      return { indicacao: updated, attachedExisting: true, abonoTriggered: null };
    }

    throw new FinanceDomainError(
      "conflito_estado",
      `O cliente "${indicado.name}" já possui uma indicação registrada (status: ${existing.status}).`,
      {
        indicacao_existente_id: existing.id,
        cliente_indicador_id: existing.clienteIndicadorId,
        status: existing.status,
      },
    );
  }

  // Persist indicado_por_cliente_id on clients table
  if (indicado.indicadoPorClienteId !== indicador.id) {
    await tx
      .update(clientsTable)
      .set({ indicadoPorClienteId: indicador.id, updatedAt: new Date() })
      .where(eq(clientsTable.id, indicado.id));
  }

  const [created] = await tx
    .insert(indicacoesTable)
    .values({
      workspaceId: input.workspaceId,
      clienteIndicadorId: indicador.id,
      clienteIndicadoId: indicado.id,
      vendaIndicadoId: resolvedSaleId,
      status: "aguardando_primeiro_pagamento",
      observacoes: input.observacoes?.trim() || null,
      createdBy: input.actor.userId ?? null,
    })
    .returning();

  await recordFinanceAudit(tx, {
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: "indicacao_registrada",
    entityType: "indicacao",
    entityId: created.id,
    paramsJson: {
      cliente_indicador_id: indicador.id,
      cliente_indicado_id: indicado.id,
      venda_indicado_id: resolvedSaleId,
    },
    afterJson: created as unknown as Record<string, unknown>,
  });

  // If registering retroactively for an existing client who ALREADY paid a qualifying first monthly fee:
  let abonoTriggered: ReferralPaymentOutcome | null = null;
  if (input.triggerIfAlreadyPaid) {
    const paidInflows = await tx
      .select()
      .from(financialTransactionsTable)
      .where(
        and(
          eq(financialTransactionsTable.workspaceId, input.workspaceId),
          eq(financialTransactionsTable.clientId, indicado.id),
          eq(financialTransactionsTable.type, "inflow"),
          eq(financialTransactionsTable.status, "paid"),
          isNull(financialTransactionsTable.deletedAt),
        ),
      )
      .orderBy(asc(financialTransactionsTable.paidAt), asc(financialTransactionsTable.dueDate));

    if (paidInflows.length > 0) {
      const kindsMap = await loadSaleItemKindsMap(tx, paidInflows.map((t) => t.saleItemId));
      for (const candidate of paidInflows) {
        const pendingChildren = await tx
          .select({ id: financialTransactionsTable.id })
          .from(financialTransactionsTable)
          .where(
            and(
              eq(financialTransactionsTable.workspaceId, input.workspaceId),
              eq(financialTransactionsTable.parentTransactionId, candidate.id),
              eq(financialTransactionsTable.status, "pending"),
              isNull(financialTransactionsTable.deletedAt),
            ),
          )
          .limit(1);

        const kind = candidate.saleItemId ? kindsMap.get(candidate.saleItemId) ?? null : null;
        if (isQualifyingPaidFirstMonthlyFee(candidate, { saleItemKind: kind, hasPendingRemainderChild: pendingChildren.length > 0 })) {
          abonoTriggered = await processReferralOnPaymentInTx(tx, {
            workspaceId: input.workspaceId,
            transaction: candidate,
            isPartial: false,
            actor: input.actor,
            referenceDateISO: input.referenceDateISO,
          });
          break;
        }
      }
    }
  }

  return {
    indicacao: abonoTriggered?.indicacao ?? created,
    attachedExisting: false,
    abonoTriggered,
  };
}

export async function registerReferral(input: RegisterReferralInput): Promise<RegisterReferralResult> {
  return db.transaction((tx) => registerReferralInTx(tx, input));
}

// ─── Apply a Stored Abono Credit to the Referrer's Next Future Monthly Fee ───

async function tryApplyReferralCreditInTx(
  tx: DbExecutor,
  input: {
    workspaceId: string;
    indicacao: Indicacao;
    referredClientName: string;
    referenceDateISO: string;
    actor: AuditActor;
  },
): Promise<{ indicacao: Indicacao; abonadoTransaction: FinancialTransaction | null }> {
  const { workspaceId, indicacao, referredClientName, referenceDateISO, actor } = input;
  if (indicacao.status !== "abono_gerado") {
    return { indicacao, abonadoTransaction: null };
  }

  // Ensure referrer is still active
  const [referrer] = await tx
    .select({ id: clientsTable.id, name: clientsTable.name, status: clientsTable.status })
    .from(clientsTable)
    .where(and(eq(clientsTable.id, indicacao.clienteIndicadorId), eq(clientsTable.workspaceId, workspaceId)))
    .limit(1);
  if (!referrer || referrer.status !== "active") {
    return { indicacao, abonadoTransaction: null };
  }

  const referrerTxs = await tx
    .select()
    .from(financialTransactionsTable)
    .where(
      and(
        eq(financialTransactionsTable.workspaceId, workspaceId),
        eq(financialTransactionsTable.clientId, referrer.id),
        eq(financialTransactionsTable.type, "inflow"),
        isNull(financialTransactionsTable.deletedAt),
      ),
    )
    .orderBy(asc(financialTransactionsTable.dueDate));

  const kindsMap = await loadSaleItemKindsMap(tx, referrerTxs.map((t) => t.saleItemId));
  const targetTx = selectNextEligibleMonthlyChargeForAbono(referrerTxs, referenceDateISO, kindsMap);

  if (!targetTx) {
    return { indicacao, abonadoTransaction: null };
  }

  const now = new Date();
  const paidAtISO = formatDateISO(indicacao.primeiroPagamentoEm ?? now) ?? referenceDateISO;
  const motivoAbono = buildAbonoReason({ referredClientName, paidAtISO });

  const [abonadoTx] = await tx
    .update(financialTransactionsTable)
    .set({
      status: "abonado",
      abonado: true,
      indicacaoId: indicacao.id,
      motivoAbono,
      abonadoEm: now,
      pauseBilling: true,
      updatedAt: now,
    })
    .where(
      and(
        eq(financialTransactionsTable.id, targetTx.id),
        eq(financialTransactionsTable.status, "pending"),
      ),
    )
    .returning();

  if (!abonadoTx) {
    return { indicacao, abonadoTransaction: null };
  }

  // Cancel any queued/retry WhatsApp billing messages for this abonado invoice
  await tx
    .update(whatsappMessagesTable)
    .set({
      status: "cancelled",
      blockReason: "lancamento_abonado",
      cancelledAt: now,
      lastError: motivoAbono,
      updatedAt: now,
    })
    .where(
      and(
        eq(whatsappMessagesTable.workspaceId, workspaceId),
        eq(whatsappMessagesTable.transactionId, abonadoTx.id),
        inArray(whatsappMessagesTable.status, ["queued", "retry"]),
        inArray(whatsappMessagesTable.kind, ["billing_before", "billing_due", "billing_overdue", "manual_billing"]),
      ),
    );

  // If valor_abono_centavos was 0/null at generation time (e.g. referrer hadn't had a contract price yet), capture targetTx.amount
  const effectiveValorAbono =
    indicacao.valorAbonoCentavos && indicacao.valorAbonoCentavos > 0
      ? indicacao.valorAbonoCentavos
      : abonadoTx.amount;

  const [updatedIndicacao] = await tx
    .update(indicacoesTable)
    .set({
      status: "abono_aplicado",
      valorAbonoCentavos: effectiveValorAbono,
      lancamentoAbonadoId: abonadoTx.id,
      abonoAplicadoEm: now,
      updatedAt: now,
    })
    .where(eq(indicacoesTable.id, indicacao.id))
    .returning();

  await recordFinanceAudit(tx, {
    workspaceId,
    actor,
    action: "mensalidade_abonada",
    entityType: "transaction",
    entityId: abonadoTx.id,
    transactionId: abonadoTx.id,
    beforeJson: targetTx as unknown as Record<string, unknown>,
    afterJson: abonadoTx as unknown as Record<string, unknown>,
    details: {
      indicacao_id: indicacao.id,
      cliente_indicador_id: referrer.id,
      cliente_indicado_id: indicacao.clienteIndicadoId,
      motivo: motivoAbono,
    },
  });

  await recordFinanceAudit(tx, {
    workspaceId,
    actor,
    action: "abono_aplicado",
    entityType: "indicacao",
    entityId: updatedIndicacao.id,
    beforeJson: indicacao as unknown as Record<string, unknown>,
    afterJson: updatedIndicacao as unknown as Record<string, unknown>,
    details: {
      lancamento_abonado_id: abonadoTx.id,
      vencimento_abonado: formatDateISO(abonadoTx.dueDate),
      valor_abono_centavos: effectiveValorAbono,
      motivo: motivoAbono,
    },
  });

  return { indicacao: updatedIndicacao, abonadoTransaction: abonadoTx };
}

// ─── Trigger on Payment Settlement of Referred Client ─────────────────────────

export interface ReferralPaymentOutcome {
  indicacao: Indicacao;
  abonadoTransaction: FinancialTransaction | null;
  creditStoredForFutureCharge: boolean;
}

export async function processReferralOnPaymentInTx(
  tx: DbExecutor,
  input: {
    workspaceId: string;
    transaction: FinancialTransaction;
    isPartial?: boolean;
    actor: AuditActor;
    referenceDateISO?: string;
  },
): Promise<ReferralPaymentOutcome | null> {
  const { workspaceId, transaction, actor } = input;
  if (!transaction.clientId || transaction.type !== "inflow" || transaction.status !== "paid") {
    return null;
  }
  if (isAbonadoTransaction(transaction) || transaction.amount <= 0) {
    return null;
  }

  // Check partial settlement: wait until the entire first monthly fee is settled
  if (input.isPartial) return null;
  const pendingChildren = await tx
    .select({ id: financialTransactionsTable.id })
    .from(financialTransactionsTable)
    .where(
      and(
        eq(financialTransactionsTable.workspaceId, workspaceId),
        eq(financialTransactionsTable.parentTransactionId, transaction.id),
        eq(financialTransactionsTable.status, "pending"),
        isNull(financialTransactionsTable.deletedAt),
      ),
    )
    .limit(1);

  let saleItemKind: string | null = null;
  if (transaction.saleItemId) {
    const [si] = await tx
      .select({ kind: saleItemsTable.kind })
      .from(saleItemsTable)
      .where(eq(saleItemsTable.id, transaction.saleItemId))
      .limit(1);
    saleItemKind = si?.kind ?? null;
  }

  if (
    !isQualifyingPaidFirstMonthlyFee(transaction, {
      saleItemKind,
      hasPendingRemainderChild: pendingChildren.length > 0,
    })
  ) {
    return null;
  }

  // Row-lock the waiting referral for this referred client (strict idempotency!)
  const [waiting] = await tx
    .select()
    .from(indicacoesTable)
    .where(
      and(
        eq(indicacoesTable.workspaceId, workspaceId),
        eq(indicacoesTable.clienteIndicadoId, transaction.clientId),
        eq(indicacoesTable.status, "aguardando_primeiro_pagamento"),
      ),
    )
    .limit(1)
    .for("update");

  if (!waiting) {
    return null;
  }

  // Load referred & referrer clients
  const [referredClient] = await tx
    .select({ id: clientsTable.id, name: clientsTable.name, status: clientsTable.status })
    .from(clientsTable)
    .where(eq(clientsTable.id, waiting.clienteIndicadoId))
    .limit(1);

  const [referrerClient] = await tx
    .select({ id: clientsTable.id, name: clientsTable.name, status: clientsTable.status })
    .from(clientsTable)
    .where(eq(clientsTable.id, waiting.clienteIndicadorId))
    .limit(1);

  const now = new Date();
  // If referrer already cancelled/exited before abono generation, cancel the referral cleanly (Rule 6)
  if (!referrerClient || referrerClient.status !== "active") {
    const [cancelled] = await tx
      .update(indicacoesTable)
      .set({
        status: "cancelada",
        motivoCancelamento: "Cliente indicador cancelou/inativou antes da geração do abono",
        updatedAt: now,
      })
      .where(eq(indicacoesTable.id, waiting.id))
      .returning();

    await recordFinanceAudit(tx, {
      workspaceId,
      actor,
      action: "indicacao_cancelada",
      entityType: "indicacao",
      entityId: cancelled.id,
      beforeJson: waiting as unknown as Record<string, unknown>,
      afterJson: cancelled as unknown as Record<string, unknown>,
    });
    return null;
  }

  const paidAtDate = transaction.paidAt ? new Date(transaction.paidAt) : now;
  const paidAtISO = formatDateISO(paidAtDate) ?? todaySaoPauloISO();
  const effectiveRefISO = input.referenceDateISO ?? resolveReferralReferenceDateISO(todaySaoPauloISO(), paidAtISO);

  const valorAbonoCentavos = await resolveClientMonthlyAmountCents(
    tx,
    workspaceId,
    referrerClient.id,
    new Date(`${effectiveRefISO}T12:00:00Z`),
  );

  const [generated] = await tx
    .update(indicacoesTable)
    .set({
      status: "abono_gerado",
      valorAbonoCentavos,
      primeiroPagamentoEm: paidAtDate,
      lancamentoPrimeiroPagamentoId: transaction.id,
      vendaIndicadoId: waiting.vendaIndicadoId ?? transaction.saleId ?? null,
      updatedAt: now,
    })
    .where(eq(indicacoesTable.id, waiting.id))
    .returning();

  await recordFinanceAudit(tx, {
    workspaceId,
    actor,
    action: "abono_gerado",
    entityType: "indicacao",
    entityId: generated.id,
    beforeJson: waiting as unknown as Record<string, unknown>,
    afterJson: generated as unknown as Record<string, unknown>,
    details: {
      lancamento_primeiro_pagamento_id: transaction.id,
      primeiro_pagamento_em: paidAtDate.toISOString(),
      valor_abono_centavos: valorAbonoCentavos,
    },
  });

  const applied = await tryApplyReferralCreditInTx(tx, {
    workspaceId,
    indicacao: generated,
    referredClientName: referredClient?.name ?? "Cliente indicado",
    referenceDateISO: effectiveRefISO,
    actor,
  });

  return {
    indicacao: applied.indicacao,
    abonadoTransaction: applied.abonadoTransaction,
    creditStoredForFutureCharge: applied.abonadoTransaction === null,
  };
}

// ─── Apply Stored Credits When New Subscription Charges Are Generated ─────────

export async function applyPendingReferralCreditsForClientInTx(
  tx: DbExecutor,
  input: {
    workspaceId: string;
    referrerClientId: string;
    actor?: AuditActor;
    referenceDateISO?: string;
  },
): Promise<Array<{ indicacao: Indicacao; abonadoTransaction: FinancialTransaction }>> {
  const actor = input.actor ?? SYSTEM_REFERRAL_ACTOR;
  const pendingCredits = await tx
    .select()
    .from(indicacoesTable)
    .where(
      and(
        eq(indicacoesTable.workspaceId, input.workspaceId),
        eq(indicacoesTable.clienteIndicadorId, input.referrerClientId),
        eq(indicacoesTable.status, "abono_gerado"),
      ),
    )
    .orderBy(asc(indicacoesTable.createdAt))
    .for("update");

  if (pendingCredits.length === 0) return [];

  const todayISO = todaySaoPauloISO();
  const appliedList: Array<{ indicacao: Indicacao; abonadoTransaction: FinancialTransaction }> = [];

  for (const credit of pendingCredits) {
    const [referred] = await tx
      .select({ name: clientsTable.name })
      .from(clientsTable)
      .where(eq(clientsTable.id, credit.clienteIndicadoId))
      .limit(1);

    const paidISO = formatDateISO(credit.primeiroPagamentoEm) ?? todayISO;
    const refISO = input.referenceDateISO ?? resolveReferralReferenceDateISO(todayISO, paidISO);

    const outcome = await tryApplyReferralCreditInTx(tx, {
      workspaceId: input.workspaceId,
      indicacao: credit,
      referredClientName: referred?.name ?? "Cliente indicado",
      referenceDateISO: refISO,
      actor,
    });

    if (outcome.abonadoTransaction) {
      appliedList.push({
        indicacao: outcome.indicacao,
        abonadoTransaction: outcome.abonadoTransaction,
      });
    }
  }

  return appliedList;
}

// ─── Revert Unconsumed Abono When Referred Client's First Payment Is Reverted ─

export interface ReferralReversalOutcome {
  indicacao: Indicacao;
  undone: boolean;
  restoredTransactionId: string | null;
  reason: string;
}

export async function revertReferralOnPaymentReversalInTx(
  tx: DbExecutor,
  input: {
    workspaceId: string;
    transaction: FinancialTransaction;
    reason: string;
    actor: AuditActor;
    referenceDateISO?: string;
  },
): Promise<ReferralReversalOutcome | null> {
  const { workspaceId, transaction, actor } = input;
  if (!transaction.clientId || transaction.type !== "inflow") return null;

  const candidateTriggerIds = [transaction.id];
  if (transaction.parentTransactionId) {
    candidateTriggerIds.push(transaction.parentTransactionId);
  }

  const [indicacao] = await tx
    .select()
    .from(indicacoesTable)
    .where(
      and(
        eq(indicacoesTable.workspaceId, workspaceId),
        inArray(indicacoesTable.lancamentoPrimeiroPagamentoId, candidateTriggerIds),
        inArray(indicacoesTable.status, ["abono_gerado", "abono_aplicado"]),
      ),
    )
    .limit(1)
    .for("update");

  if (!indicacao) return null;

  const now = new Date();
  const refISO = input.referenceDateISO ?? todaySaoPauloISO();

  if (indicacao.status === "abono_gerado") {
    const [reverted] = await tx
      .update(indicacoesTable)
      .set({
        status: "aguardando_primeiro_pagamento",
        valorAbonoCentavos: null,
        primeiroPagamentoEm: null,
        lancamentoPrimeiroPagamentoId: null,
        updatedAt: now,
      })
      .where(eq(indicacoesTable.id, indicacao.id))
      .returning();

    await recordFinanceAudit(tx, {
      workspaceId,
      actor,
      action: "abono_desfeito_reversao_pagamento",
      entityType: "indicacao",
      entityId: reverted.id,
      beforeJson: indicacao as unknown as Record<string, unknown>,
      afterJson: reverted as unknown as Record<string, unknown>,
      details: { motivo_reversao: input.reason, lancamento_revertido_id: transaction.id },
    });

    return {
      indicacao: reverted,
      undone: true,
      restoredTransactionId: null,
      reason: "Crédito de abono não aplicado foi desfeito e a indicação retornou para aguardando_primeiro_pagamento.",
    };
  }

  // status === "abono_aplicado": check if the abonado monthly fee has already been consumed
  const [abonadoTx] = indicacao.lancamentoAbonadoId
    ? await tx
        .select()
        .from(financialTransactionsTable)
        .where(
          and(
            eq(financialTransactionsTable.id, indicacao.lancamentoAbonadoId),
            eq(financialTransactionsTable.workspaceId, workspaceId),
          ),
        )
        .limit(1)
    : [];

  if (isAbonoConsumed(abonadoTx, refISO)) {
    // Already consumed in a past billing cycle — do not rewrite past history or allow duplicate generation
    await recordFinanceAudit(tx, {
      workspaceId,
      actor,
      action: "reversao_apos_abono_consumido",
      entityType: "indicacao",
      entityId: indicacao.id,
      details: {
        motivo_reversao: input.reason,
        lancamento_revertido_id: transaction.id,
        lancamento_abonado_id: indicacao.lancamentoAbonadoId,
        vencimento_abonado: abonadoTx ? formatDateISO(abonadoTx.dueDate) : null,
      },
    });
    return {
      indicacao,
      undone: false,
      restoredTransactionId: null,
      reason: "O abono já havia sido consumido em competência anterior; mantido intacto para preservar histórico e idempotência.",
    };
  }

  // Not yet consumed: restore referrer's invoice back to pending & revert indication
  let restoredTxId: string | null = null;
  if (abonadoTx && !abonadoTx.deletedAt && abonadoTx.status === "abonado") {
    const [restoredTx] = await tx
      .update(financialTransactionsTable)
      .set({
        status: "pending",
        abonado: false,
        indicacaoId: null,
        motivoAbono: null,
        abonadoEm: null,
        pauseBilling: false,
        updatedAt: now,
      })
      .where(eq(financialTransactionsTable.id, abonadoTx.id))
      .returning();

    restoredTxId = restoredTx?.id ?? null;

    if (restoredTx) {
      await recordFinanceAudit(tx, {
        workspaceId,
        actor,
        action: "abono_removido_reversao_pagamento",
        entityType: "transaction",
        entityId: restoredTx.id,
        transactionId: restoredTx.id,
        beforeJson: abonadoTx as unknown as Record<string, unknown>,
        afterJson: restoredTx as unknown as Record<string, unknown>,
        details: {
          indicacao_id: indicacao.id,
          lancamento_revertido_id: transaction.id,
          motivo_reversao: input.reason,
        },
      });
    }
  }

  const [reverted] = await tx
    .update(indicacoesTable)
    .set({
      status: "aguardando_primeiro_pagamento",
      valorAbonoCentavos: null,
      lancamentoAbonadoId: null,
      abonoAplicadoEm: null,
      primeiroPagamentoEm: null,
      lancamentoPrimeiroPagamentoId: null,
      updatedAt: now,
    })
    .where(eq(indicacoesTable.id, indicacao.id))
    .returning();

  await recordFinanceAudit(tx, {
    workspaceId,
    actor,
    action: "abono_desfeito_reversao_pagamento",
    entityType: "indicacao",
    entityId: reverted.id,
    beforeJson: indicacao as unknown as Record<string, unknown>,
    afterJson: reverted as unknown as Record<string, unknown>,
    details: {
      motivo_reversao: input.reason,
      lancamento_revertido_id: transaction.id,
      lancamento_restaurado_id: restoredTxId,
    },
  });

  return {
    indicacao: reverted,
    undone: true,
    restoredTransactionId: restoredTxId,
    reason: "Abono não consumido foi desfeito, a mensalidade do indicador voltou para pendente e a indicação voltou para aguardando_primeiro_pagamento.",
  };
}

// ─── Handle Soft Delete of an Abonado Transaction ─────────────────────────────

export async function handleAbonadoTransactionSoftDeleteInTx(
  tx: DbExecutor,
  input: {
    workspaceId: string;
    transaction: FinancialTransaction;
    reason?: string | null;
    actor: AuditActor;
    referenceDateISO?: string;
  },
): Promise<void> {
  if (!isAbonadoTransaction(input.transaction) || !input.transaction.indicacaoId) return;
  const refISO = input.referenceDateISO ?? todaySaoPauloISO();
  if (isAbonoConsumed(input.transaction, refISO)) return;

  const [indicacao] = await tx
    .select()
    .from(indicacoesTable)
    .where(
      and(
        eq(indicacoesTable.id, input.transaction.indicacaoId),
        eq(indicacoesTable.workspaceId, input.workspaceId),
        eq(indicacoesTable.status, "abono_aplicado"),
      ),
    )
    .limit(1);
  if (!indicacao) return;

  const nextStatus = indicacao.primeiroPagamentoEm ? "abono_gerado" : "aguardando_primeiro_pagamento";
  const [returned] = await tx
    .update(indicacoesTable)
    .set({
      status: nextStatus,
      lancamentoAbonadoId: null,
      abonoAplicadoEm: null,
      updatedAt: new Date(),
    })
    .where(eq(indicacoesTable.id, indicacao.id))
    .returning();

  await recordFinanceAudit(tx, {
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: "abono_retornado_credito",
    entityType: "indicacao",
    entityId: returned.id,
    beforeJson: indicacao as unknown as Record<string, unknown>,
    afterJson: returned as unknown as Record<string, unknown>,
    details: { lancamento_excluido_id: input.transaction.id, motivo: input.reason ?? null },
  });
}

// ─── Cancel Client (Rules 6 & 7 + Cancel Future Pending Charges & MRR) ────────

export interface CancelClientInput {
  workspaceId: string;
  clientId: string;
  reason?: string | null;
  actor: AuditActor;
  referenceDateISO?: string;
  /** Default false: overdue pending inflows (dueDate < refISO) are preserved (with WhatsApp paused) unless explicitly opted in. */
  cancelOverdue?: boolean;
}

export interface CancelClientResult {
  client: Client;
  cancelledSalesCount: number;
  cancelledContractsCount: number;
  cancelledFutureTransactionsCount: number;
  cancelledOverdueTransactionsCount: number;
  preservedOverdueTransactionsCount: number;
  cancelledReferrerCreditsCount: number;
  cancelledReferredIndicationsCount: number;
}

export async function cancelClientInTx(
  tx: DbExecutor,
  input: CancelClientInput,
): Promise<CancelClientResult> {
  const { workspaceId, clientId, actor } = input;
  const [existing] = await tx
    .select()
    .from(clientsTable)
    .where(and(eq(clientsTable.id, clientId), eq(clientsTable.workspaceId, workspaceId)))
    .limit(1);

  if (!existing) {
    throw new FinanceDomainError("nao_encontrado", `Cliente não encontrado: ${clientId}`);
  }

  const now = new Date();
  const refISO = input.referenceDateISO ?? todaySaoPauloISO();
  const motivoBase = input.reason?.trim() || "Cliente cancelado/inativado";

  // 1. Mark client inactive & revoke WhatsApp opt-in
  const [client] = await tx
    .update(clientsTable)
    .set({
      status: "inactive",
      whatsappOptIn: false,
      whatsappOptInAt: null,
      updatedAt: now,
    })
    .where(eq(clientsTable.id, clientId))
    .returning();

  // 2. Cancel legacy contracts
  const cancelledContracts = await tx
    .update(clientContractsTable)
    .set({ status: "cancelled", updatedAt: now })
    .where(
      and(
        eq(clientContractsTable.workspaceId, workspaceId),
        eq(clientContractsTable.clientId, clientId),
        ne(clientContractsTable.status, "cancelled"),
      ),
    )
    .returning({ id: clientContractsTable.id });

  // 3. Cancel active/paused sales & sale items (drops MRR immediately!)
  const cancelledSales = await tx
    .update(clientSalesTable)
    .set({ status: "cancelled", updatedAt: now })
    .where(
      and(
        eq(clientSalesTable.workspaceId, workspaceId),
        eq(clientSalesTable.clientId, clientId),
        ne(clientSalesTable.status, "cancelled"),
      ),
    )
    .returning({ id: clientSalesTable.id });

  if (cancelledSales.length > 0) {
    await tx
      .update(saleItemsTable)
      .set({ status: "cancelled", updatedAt: now })
      .where(
        and(
          eq(saleItemsTable.workspaceId, workspaceId),
          inArray(saleItemsTable.saleId, cancelledSales.map((s) => s.id)),
          ne(saleItemsTable.status, "cancelled"),
        ),
      );
  }

  // 4. Cancel future pending inflow transactions of this client (dueDate >= refISO)
  const clientTxs = await tx
    .select()
    .from(financialTransactionsTable)
    .where(
      and(
        eq(financialTransactionsTable.workspaceId, workspaceId),
        eq(financialTransactionsTable.clientId, clientId),
        eq(financialTransactionsTable.type, "inflow"),
        isNull(financialTransactionsTable.deletedAt),
      ),
    );

  const futurePendingTxs = clientTxs.filter((t) => {
    if (t.status !== "pending" || isAbonadoTransaction(t)) return false;
    const due = formatDateISO(t.dueDate);
    return Boolean(due && due >= refISO);
  });

  const overduePendingTxs = clientTxs.filter((t) => {
    if (t.status !== "pending" || isAbonadoTransaction(t)) return false;
    const due = formatDateISO(t.dueDate);
    return Boolean(due && due < refISO);
  });

  if (futurePendingTxs.length > 0) {
    const ids = futurePendingTxs.map((t) => t.id);
    await tx
      .update(financialTransactionsTable)
      .set({
        status: "cancelled",
        pauseBilling: true,
        paymentNotes: `Cancelado no encerramento do cliente: ${motivoBase}`,
        updatedAt: now,
      })
      .where(inArray(financialTransactionsTable.id, ids));
  }

  let cancelledOverdueTransactionsCount = 0;
  let preservedOverdueTransactionsCount = 0;

  if (overduePendingTxs.length > 0) {
    const overdueIds = overduePendingTxs.map((t) => t.id);
    if (input.cancelOverdue === true) {
      await tx
        .update(financialTransactionsTable)
        .set({
          status: "cancelled",
          pauseBilling: true,
          paymentNotes: `Vencido cancelado explicitamente no encerramento do cliente: ${motivoBase}`,
          updatedAt: now,
        })
        .where(inArray(financialTransactionsTable.id, overdueIds));
      cancelledOverdueTransactionsCount = overdueIds.length;
    } else {
      // Preserve overdue pending receivables, but pause WhatsApp billing rule cleanly
      await tx
        .update(financialTransactionsTable)
        .set({
          pauseBilling: true,
          updatedAt: now,
        })
        .where(inArray(financialTransactionsTable.id, overdueIds));
      preservedOverdueTransactionsCount = overdueIds.length;
    }
  }

  let cancelledFutureTransactionsCount = futurePendingTxs.length;

  // 5. Rule 6: Cancel unused referral credits where this client is the REFERRER (indicador) — zero payable generated!
  const asReferrer = await tx
    .select()
    .from(indicacoesTable)
    .where(
      and(
        eq(indicacoesTable.workspaceId, workspaceId),
        eq(indicacoesTable.clienteIndicadorId, clientId),
        ne(indicacoesTable.status, "cancelada"),
      ),
    )
    .for("update");

  let cancelledReferrerCreditsCount = 0;
  for (const ind of asReferrer) {
    if (ind.status === "aguardando_primeiro_pagamento" || ind.status === "abono_gerado") {
      const cancelReason =
        ind.status === "abono_gerado"
          ? `Cliente indicador cancelou antes de usar o abono (${motivoBase})`
          : `Cliente indicador cancelou antes da geração do abono (${motivoBase})`;

      const [updatedInd] = await tx
        .update(indicacoesTable)
        .set({
          status: "cancelada",
          motivoCancelamento: cancelReason,
          updatedAt: now,
        })
        .where(eq(indicacoesTable.id, ind.id))
        .returning();

      cancelledReferrerCreditsCount += 1;
      await recordFinanceAudit(tx, {
        workspaceId,
        actor,
        action: "abono_cancelado_churn_indicador",
        entityType: "indicacao",
        entityId: updatedInd.id,
        beforeJson: ind as unknown as Record<string, unknown>,
        afterJson: updatedInd as unknown as Record<string, unknown>,
      });
    } else if (ind.status === "abono_aplicado" && ind.lancamentoAbonadoId) {
      const abonadoTx = clientTxs.find((t) => t.id === ind.lancamentoAbonadoId) ?? null;
      // If the abonado invoice is still in the future (unused), cancel BOTH the credit and that future invoice!
      if (!isAbonoConsumed(abonadoTx, refISO)) {
        if (abonadoTx && abonadoTx.status !== "cancelled") {
          await tx
            .update(financialTransactionsTable)
            .set({
              status: "cancelled",
              abonado: false,
              motivoAbono: null,
              abonadoEm: null,
              pauseBilling: true,
              paymentNotes: `Mensalidade futura abonada cancelada no encerramento do cliente indicador: ${motivoBase}`,
              updatedAt: now,
            })
            .where(eq(financialTransactionsTable.id, abonadoTx.id));
          cancelledFutureTransactionsCount += 1;
        }

        const [updatedInd] = await tx
          .update(indicacoesTable)
          .set({
            status: "cancelada",
            motivoCancelamento: `Cliente indicador cancelou antes de usar o abono (${motivoBase})`,
            updatedAt: now,
          })
          .where(eq(indicacoesTable.id, ind.id))
          .returning();

        cancelledReferrerCreditsCount += 1;
        await recordFinanceAudit(tx, {
          workspaceId,
          actor,
          action: "abono_cancelado_churn_indicador",
          entityType: "indicacao",
          entityId: updatedInd.id,
          beforeJson: ind as unknown as Record<string, unknown>,
          afterJson: updatedInd as unknown as Record<string, unknown>,
        });
      }
    }
  }

  // 6. Rule 7: Cancel waiting referrals where this client is the REFERRED (indicado) before first payment
  const asReferredWaiting = await tx
    .select()
    .from(indicacoesTable)
    .where(
      and(
        eq(indicacoesTable.workspaceId, workspaceId),
        eq(indicacoesTable.clienteIndicadoId, clientId),
        eq(indicacoesTable.status, "aguardando_primeiro_pagamento"),
      ),
    )
    .for("update");

  let cancelledReferredIndicationsCount = 0;
  for (const ind of asReferredWaiting) {
    const [updatedInd] = await tx
      .update(indicacoesTable)
      .set({
        status: "cancelada",
        motivoCancelamento: `Cliente indicado cancelou antes de pagar a primeira mensalidade (${motivoBase})`,
        updatedAt: now,
      })
      .where(eq(indicacoesTable.id, ind.id))
      .returning();

    cancelledReferredIndicationsCount += 1;
    await recordFinanceAudit(tx, {
      workspaceId,
      actor,
      action: "indicacao_cancelada_churn_indicado",
      entityType: "indicacao",
      entityId: updatedInd.id,
      beforeJson: ind as unknown as Record<string, unknown>,
      afterJson: updatedInd as unknown as Record<string, unknown>,
    });
  }

  // 7. Cancel queued/retry WhatsApp messages for this client
  await tx
    .update(whatsappMessagesTable)
    .set({
      status: "cancelled",
      blockReason: "cliente_inativo",
      cancelledAt: now,
      lastError: `Contrato cancelado / cliente inativado (${motivoBase})`,
      updatedAt: now,
    })
    .where(
      and(
        eq(whatsappMessagesTable.workspaceId, workspaceId),
        eq(whatsappMessagesTable.clientId, clientId),
        inArray(whatsappMessagesTable.status, ["queued", "retry"]),
      ),
    );

  // 8. Audit client cancellation summary
  await recordFinanceAudit(tx, {
    workspaceId,
    actor,
    action: "client_cancelled",
    entityType: "client",
    entityId: client.id,
    beforeJson: existing as unknown as Record<string, unknown>,
    afterJson: {
      client,
      motivo: motivoBase,
      cancelledSalesCount: cancelledSales.length,
      cancelledContractsCount: cancelledContracts.length,
      cancelledFutureTransactionsCount,
      cancelledOverdueTransactionsCount,
      preservedOverdueTransactionsCount,
      cancelledReferrerCreditsCount,
      cancelledReferredIndicationsCount,
    },
  });

  return {
    client,
    cancelledSalesCount: cancelledSales.length,
    cancelledContractsCount: cancelledContracts.length,
    cancelledFutureTransactionsCount,
    cancelledOverdueTransactionsCount,
    preservedOverdueTransactionsCount,
    cancelledReferrerCreditsCount,
    cancelledReferredIndicationsCount,
  };
}

export async function cancelClient(input: CancelClientInput): Promise<CancelClientResult> {
  return db.transaction((tx) => cancelClientInTx(tx, input));
}

// ─── Cancel Waiting Referrals When a Referred Client's Sale Is Cancelled ──────

export async function cancelReferralsOnSaleCancelledInTx(
  tx: DbExecutor,
  input: {
    workspaceId: string;
    saleId: string;
    clientId: string;
    reason?: string | null;
    actor: AuditActor;
  },
): Promise<number> {
  const { workspaceId, saleId, clientId, actor } = input;
  // Check if client still has any OTHER active sale
  const otherActiveSales = await tx
    .select({ id: clientSalesTable.id })
    .from(clientSalesTable)
    .where(
      and(
        eq(clientSalesTable.workspaceId, workspaceId),
        eq(clientSalesTable.clientId, clientId),
        eq(clientSalesTable.status, "active"),
        ne(clientSalesTable.id, saleId),
      ),
    )
    .limit(1);

  const waiting = await tx
    .select()
    .from(indicacoesTable)
    .where(
      and(
        eq(indicacoesTable.workspaceId, workspaceId),
        eq(indicacoesTable.clienteIndicadoId, clientId),
        eq(indicacoesTable.status, "aguardando_primeiro_pagamento"),
      ),
    );

  const toCancel = waiting.filter(
    (w) => w.vendaIndicadoId === saleId || (!w.vendaIndicadoId && otherActiveSales.length === 0),
  );
  if (toCancel.length === 0) return 0;

  const now = new Date();
  const motivo = input.reason?.trim()
    ? `Venda do cliente indicado cancelada antes do primeiro pagamento (${input.reason.trim()})`
    : "Venda do cliente indicado cancelada antes de pagar a primeira mensalidade";

  for (const ind of toCancel) {
    const [updated] = await tx
      .update(indicacoesTable)
      .set({ status: "cancelada", motivoCancelamento: motivo, updatedAt: now })
      .where(eq(indicacoesTable.id, ind.id))
      .returning();

    await recordFinanceAudit(tx, {
      workspaceId,
      actor,
      action: "indicacao_cancelada_venda_cancelada",
      entityType: "indicacao",
      entityId: updated.id,
      beforeJson: ind as unknown as Record<string, unknown>,
      afterJson: updated as unknown as Record<string, unknown>,
    });
  }

  return toCancel.length;
}

// ─── Manual Abono (With Partner-Approved Exception Support) ──────────────────

export interface ManualAbonoEligibilityResult {
  exigeExcecao: boolean;
  motivosExcecao: string[];
  restaurandoExcluido: boolean;
  vencimentoISO: string | null;
}

/**
 * Pure, DB-free validator for manual abono rules and partner-approved exceptions.
 */
export function evaluateManualAbonoEligibility(input: {
  transaction: {
    id: string;
    type: string;
    status: string;
    abonado?: boolean | null;
    dueDate: Date | string;
    clientId?: string | null;
    deletedAt?: Date | string | null;
    deletionReason?: string | null;
    indicacaoId?: string | null;
    motivoAbono?: string | null;
  };
  indicacao?: {
    id: string;
    status: string;
    clienteIndicadorId: string;
    clienteIndicadoId: string;
    lancamentoAbonadoId?: string | null;
    abonoAplicadoEm?: Date | string | null;
    motivoCancelamento?: string | null;
  } | null;
  motivo: string;
  excecaoAprovada?: boolean;
  restaurarSeExcluido?: boolean;
  referenceDateISO?: string;
}): ManualAbonoEligibilityResult {
  const motivoTrim = (input.motivo ?? "").trim();
  if (motivoTrim.length < 3) {
    throw new FinanceDomainError(
      "validacao",
      "O campo 'motivo' (mínimo 3 caracteres) é obrigatório para abonar uma mensalidade manualmente.",
      { campo: "motivo" },
    );
  }

  const tx = input.transaction;
  const ind = input.indicacao ?? null;
  const todayISO = input.referenceDateISO ?? todaySaoPauloISO();
  const dueISO = formatDateISO(tx.dueDate);
  const restaurandoExcluido = Boolean(tx.deletedAt);

  if (restaurandoExcluido && !input.restaurarSeExcluido) {
    throw new FinanceDomainError(
      "conflito_estado",
      "Este lançamento está excluído (soft delete). Para restaurá-lo e marcá-lo como abonado, envie restaurar_se_excluido=true junto com excecao_aprovada=true.",
      {
        lancamento_id: tx.id,
        excluido_em: tx.deletedAt,
        motivo_exclusao: tx.deletionReason ?? null,
        campo: "restaurar_se_excluido",
      },
    );
  }

  if (tx.type !== "inflow") {
    throw new FinanceDomainError(
      "validacao",
      "Apenas lançamentos de entrada/mensalidade podem ser abonados.",
      { lancamento_id: tx.id, tipo: tx.type },
    );
  }

  if (tx.status === "paid") {
    throw new FinanceDomainError(
      "conflito_estado",
      "Este lançamento já está liquidado. Estorne a baixa antes de aplicar abono.",
      { lancamento_id: tx.id, status: tx.status },
    );
  }

  if (tx.status === "cancelled") {
    throw new FinanceDomainError(
      "conflito_estado",
      "Lançamento cancelado não pode ser abonado.",
      { lancamento_id: tx.id, status: tx.status },
    );
  }

  if (isAbonadoTransaction(tx)) {
    throw new FinanceDomainError(
      "conflito_estado",
      "Este lançamento já está marcado como abonado.",
      {
        lancamento_id: tx.id,
        indicacao_id: tx.indicacaoId ?? null,
        motivo_abono: tx.motivoAbono ?? null,
      },
    );
  }

  if (ind) {
    if (ind.status === "abono_aplicado") {
      throw new FinanceDomainError(
        "conflito_estado",
        "Esta indicação já possui abono aplicado e não pode gerar um segundo abono.",
        {
          indicacao_id: ind.id,
          lancamento_abonado_id: ind.lancamentoAbonadoId ?? null,
          abono_aplicado_em: ind.abonoAplicadoEm ?? null,
        },
      );
    }
    if (ind.status === "cancelada") {
      throw new FinanceDomainError(
        "conflito_estado",
        "Esta indicação está cancelada e não pode receber abono.",
        {
          indicacao_id: ind.id,
          motivo_cancelamento: ind.motivoCancelamento ?? null,
        },
      );
    }
    if (tx.clientId && tx.clientId !== ind.clienteIndicadorId) {
      throw new FinanceDomainError(
        "validacao",
        "O lançamento informado não pertence ao cliente indicador desta indicação.",
        {
          campo: "lancamento_id",
          lancamento_cliente_id: tx.clientId,
          indicador_cliente_id: ind.clienteIndicadorId,
        },
      );
    }
  }

  const motivosExcecao: string[] = [];
  const todayMonth = todayISO.slice(0, 7);
  const dueMonth = dueISO ? dueISO.slice(0, 7) : null;

  if (dueISO && (dueISO <= todayISO || (dueMonth && dueMonth <= todayMonth))) {
    motivosExcecao.push("mensalidade_atual_ou_vencida");
  }
  if (ind && ind.status === "aguardando_primeiro_pagamento") {
    motivosExcecao.push("antes_do_primeiro_pagamento_indicado");
  }
  if (restaurandoExcluido) {
    motivosExcecao.push("restauracao_lancamento_excluido");
  }

  const exigeExcecao = motivosExcecao.length > 0;
  if (exigeExcecao && !input.excecaoAprovada) {
    const labels: Record<string, string> = {
      mensalidade_atual_ou_vencida: `mensalidade atual ou já vencida (${dueISO})`,
      antes_do_primeiro_pagamento_indicado: "aplicação antecipada antes do primeiro pagamento do indicado",
      restauracao_lancamento_excluido: "restauração de lançamento excluído anteriormente",
    };
    const desc = motivosExcecao.map((m) => labels[m] ?? m).join("; ");
    throw new FinanceDomainError(
      "conflito_estado",
      `Este abono exige aprovação explícita de exceção pelo sócio (envie excecao_aprovada=true): ${desc}.`,
      {
        campo: "excecao_aprovada",
        exige_excecao_aprovada: true,
        motivos_excecao: motivosExcecao,
        vencimento: dueISO,
      },
    );
  }

  return {
    exigeExcecao,
    motivosExcecao,
    restaurandoExcluido,
    vencimentoISO: dueISO,
  };
}

export interface ApplyManualAbonoInput {
  workspaceId: string;
  transactionId?: string | null;
  indicacaoId?: string | null;
  motivo: string;
  excecaoAprovada?: boolean;
  restaurarSeExcluido?: boolean;
  actor: AuditActor;
  referenceDateISO?: string;
}

export interface ApplyManualAbonoResult {
  transaction: FinancialTransaction;
  indicacao: Indicacao | null;
  excecaoAprovada: boolean;
  motivosExcecao: string[];
  restauradoDeExclusao: boolean;
  cancelledWhatsAppCount: number;
}

export async function previewManualAbono(
  input: Omit<ApplyManualAbonoInput, "actor">,
): Promise<{
  transaction: FinancialTransaction;
  indicacao: Indicacao | null;
  indicadorNome: string | null;
  indicadoNome: string | null;
  eligibility: ManualAbonoEligibilityResult;
}> {
  const { workspaceId, indicacaoId } = input;
  let transactionId = input.transactionId ?? null;

  let indicacao: Indicacao | null = null;
  if (indicacaoId) {
    const [foundInd] = await db
      .select()
      .from(indicacoesTable)
      .where(and(eq(indicacoesTable.id, indicacaoId), eq(indicacoesTable.workspaceId, workspaceId)))
      .limit(1);
    if (!foundInd) {
      throw new FinanceDomainError("nao_encontrado", `Indicação não encontrada: ${indicacaoId}`);
    }
    indicacao = foundInd;
  }

  let transaction: FinancialTransaction | null = null;
  if (transactionId) {
    const [foundTx] = await db
      .select()
      .from(financialTransactionsTable)
      .where(and(eq(financialTransactionsTable.id, transactionId), eq(financialTransactionsTable.workspaceId, workspaceId)))
      .limit(1);
    if (!foundTx) {
      throw new FinanceDomainError("nao_encontrado", `Lançamento não encontrado: ${transactionId}`);
    }
    transaction = foundTx;
  } else if (indicacao) {
    // Automatically pick the referrer's next future eligible monthly fee when lancamento_id is omitted
    const referrerTxs = await db
      .select()
      .from(financialTransactionsTable)
      .where(
        and(
          eq(financialTransactionsTable.workspaceId, workspaceId),
          eq(financialTransactionsTable.clientId, indicacao.clienteIndicadorId),
          eq(financialTransactionsTable.type, "inflow"),
          isNull(financialTransactionsTable.deletedAt),
        ),
      )
      .orderBy(asc(financialTransactionsTable.dueDate));
    const kindsMap = await loadSaleItemKindsMap(db, referrerTxs.map((t) => t.saleItemId));
    const refISO = input.referenceDateISO ?? todaySaoPauloISO();
    transaction = selectNextEligibleMonthlyChargeForAbono(referrerTxs, refISO, kindsMap);
    if (!transaction) {
      throw new FinanceDomainError(
        "nao_encontrado",
        "Nenhuma mensalidade futura pendente foi encontrada para o cliente indicador. Informe 'lancamento_id' explicitamente (com excecao_aprovada=true se for a mensalidade atual/vencida).",
        { campo: "lancamento_id", cliente_indicador_id: indicacao.clienteIndicadorId },
      );
    }
  } else {
    throw new FinanceDomainError("validacao", "Informe 'lancamento_id' (ou 'indicacao_id').", { campo: "lancamento_id" });
  }

  const eligibility = evaluateManualAbonoEligibility({
    transaction,
    indicacao,
    motivo: input.motivo,
    excecaoAprovada: input.excecaoAprovada,
    restaurarSeExcluido: input.restaurarSeExcluido,
    referenceDateISO: input.referenceDateISO,
  });

  const clientIds = Array.from(
    new Set([transaction.clientId, indicacao?.clienteIndicadorId, indicacao?.clienteIndicadoId].filter((x): x is string => Boolean(x))),
  );
  const clientRows =
    clientIds.length > 0
      ? await db.select({ id: clientsTable.id, name: clientsTable.name }).from(clientsTable).where(inArray(clientsTable.id, clientIds))
      : [];
  const nameMap = new Map(clientRows.map((c) => [c.id, c.name]));

  return {
    transaction,
    indicacao,
    indicadorNome: indicacao ? (nameMap.get(indicacao.clienteIndicadorId) ?? null) : (transaction.clientId ? nameMap.get(transaction.clientId) ?? null : null),
    indicadoNome: indicacao ? (nameMap.get(indicacao.clienteIndicadoId) ?? null) : null,
    eligibility,
  };
}

export async function applyManualAbonoInTx(
  tx: DbExecutor,
  input: ApplyManualAbonoInput,
): Promise<ApplyManualAbonoResult> {
  const { workspaceId, indicacaoId, actor } = input;
  const motivoClean = input.motivo.trim();

  let indicacao: Indicacao | null = null;
  if (indicacaoId) {
    const [foundInd] = await tx
      .select()
      .from(indicacoesTable)
      .where(and(eq(indicacoesTable.id, indicacaoId), eq(indicacoesTable.workspaceId, workspaceId)))
      .limit(1)
      .for("update");
    if (!foundInd) {
      throw new FinanceDomainError("nao_encontrado", `Indicação não encontrada: ${indicacaoId}`);
    }
    indicacao = foundInd;
  }

  let targetTx: FinancialTransaction | null = null;
  if (input.transactionId) {
    const [foundTx] = await tx
      .select()
      .from(financialTransactionsTable)
      .where(and(eq(financialTransactionsTable.id, input.transactionId), eq(financialTransactionsTable.workspaceId, workspaceId)))
      .limit(1)
      .for("update");
    if (!foundTx) {
      throw new FinanceDomainError("nao_encontrado", `Lançamento não encontrado: ${input.transactionId}`);
    }
    targetTx = foundTx;
  } else if (indicacao) {
    const referrerTxs = await tx
      .select()
      .from(financialTransactionsTable)
      .where(
        and(
          eq(financialTransactionsTable.workspaceId, workspaceId),
          eq(financialTransactionsTable.clientId, indicacao.clienteIndicadorId),
          eq(financialTransactionsTable.type, "inflow"),
          isNull(financialTransactionsTable.deletedAt),
        ),
      )
      .orderBy(asc(financialTransactionsTable.dueDate));
    const kindsMap = await loadSaleItemKindsMap(tx, referrerTxs.map((t) => t.saleItemId));
    const refISO = input.referenceDateISO ?? todaySaoPauloISO();
    const candidate = selectNextEligibleMonthlyChargeForAbono(referrerTxs, refISO, kindsMap);
    if (!candidate) {
      throw new FinanceDomainError(
        "nao_encontrado",
        "Nenhuma mensalidade futura pendente foi encontrada para o cliente indicador. Informe 'lancamento_id' explicitamente (com excecao_aprovada=true se for a mensalidade atual/vencida).",
        { campo: "lancamento_id", cliente_indicador_id: indicacao.clienteIndicadorId },
      );
    }
    const [locked] = await tx
      .select()
      .from(financialTransactionsTable)
      .where(eq(financialTransactionsTable.id, candidate.id))
      .limit(1)
      .for("update");
    targetTx = locked ?? candidate;
  } else {
    throw new FinanceDomainError("validacao", "Informe 'lancamento_id' (ou 'indicacao_id').", { campo: "lancamento_id" });
  }

  const eligibility = evaluateManualAbonoEligibility({
    transaction: targetTx,
    indicacao,
    motivo: motivoClean,
    excecaoAprovada: input.excecaoAprovada,
    restaurarSeExcluido: input.restaurarSeExcluido,
    referenceDateISO: input.referenceDateISO,
  });

  const now = new Date();
  const [abonadoTx] = await tx
    .update(financialTransactionsTable)
    .set({
      status: "abonado",
      abonado: true,
      indicacaoId: indicacao?.id ?? null,
      motivoAbono: motivoClean,
      abonadoEm: now,
      pauseBilling: true,
      deletedAt: null,
      deletedBy: null,
      deletionReason: null,
      updatedAt: now,
    })
    .where(eq(financialTransactionsTable.id, targetTx.id))
    .returning();

  // Cancel any queued/retry WhatsApp billing messages for this abonado invoice
  const cancelledMsgs = await tx
    .update(whatsappMessagesTable)
    .set({
      status: "cancelled",
      blockReason: "lancamento_abonado",
      cancelledAt: now,
      lastError: motivoClean,
      updatedAt: now,
    })
    .where(
      and(
        eq(whatsappMessagesTable.workspaceId, workspaceId),
        eq(whatsappMessagesTable.transactionId, abonadoTx.id),
        inArray(whatsappMessagesTable.status, ["queued", "retry"]),
        inArray(whatsappMessagesTable.kind, ["billing_before", "billing_due", "billing_overdue", "manual_billing"]),
      ),
    )
    .returning({ id: whatsappMessagesTable.id });

  let updatedIndicacao: Indicacao | null = null;
  if (indicacao) {
    const effectiveValorAbono =
      indicacao.valorAbonoCentavos && indicacao.valorAbonoCentavos > 0
        ? indicacao.valorAbonoCentavos
        : abonadoTx.amount;
    const obsSuffix = eligibility.exigeExcecao
      ? `[Abono manual com exceção aprovada em ${eligibility.vencimentoISO ?? formatDateISO(now)}: ${motivoClean}]`
      : `[Abono manual aplicado em ${eligibility.vencimentoISO ?? formatDateISO(now)}: ${motivoClean}]`;
    const nextObs = indicacao.observacoes
      ? `${indicacao.observacoes}\n${obsSuffix}`
      : obsSuffix;

    [updatedIndicacao] = await tx
      .update(indicacoesTable)
      .set({
        status: "abono_aplicado",
        valorAbonoCentavos: effectiveValorAbono,
        lancamentoAbonadoId: abonadoTx.id,
        abonoAplicadoEm: now,
        observacoes: nextObs,
        updatedAt: now,
      })
      .where(eq(indicacoesTable.id, indicacao.id))
      .returning();

    await recordFinanceAudit(tx, {
      workspaceId,
      actor,
      action: "abono_aplicado_manual",
      entityType: "indicacao",
      entityId: updatedIndicacao.id,
      beforeJson: indicacao as unknown as Record<string, unknown>,
      afterJson: updatedIndicacao as unknown as Record<string, unknown>,
      details: {
        lancamento_abonado_id: abonadoTx.id,
        vencimento_abonado: eligibility.vencimentoISO,
        valor_abono_centavos: effectiveValorAbono,
        motivo: motivoClean,
        excecao_aprovada: Boolean(input.excecaoAprovada),
        motivos_excecao: eligibility.motivosExcecao,
        restaurado_de_exclusao: eligibility.restaurandoExcluido,
      },
    });
  }

  await recordFinanceAudit(tx, {
    workspaceId,
    actor,
    action: "mensalidade_abonada_manual",
    entityType: "transaction",
    entityId: abonadoTx.id,
    transactionId: abonadoTx.id,
    beforeJson: targetTx as unknown as Record<string, unknown>,
    afterJson: abonadoTx as unknown as Record<string, unknown>,
    details: {
      indicacao_id: updatedIndicacao?.id ?? null,
      motivo: motivoClean,
      excecao_aprovada: Boolean(input.excecaoAprovada),
      motivos_excecao: eligibility.motivosExcecao,
      restaurado_de_exclusao: eligibility.restaurandoExcluido,
      whatsapp_cancelados: cancelledMsgs.length,
    },
  });

  return {
    transaction: abonadoTx,
    indicacao: updatedIndicacao,
    excecaoAprovada: Boolean(input.excecaoAprovada),
    motivosExcecao: eligibility.motivosExcecao,
    restauradoDeExclusao: eligibility.restaurandoExcluido,
    cancelledWhatsAppCount: cancelledMsgs.length,
  };
}

export async function applyManualAbono(input: ApplyManualAbonoInput): Promise<ApplyManualAbonoResult> {
  return db.transaction((tx) => applyManualAbonoInTx(tx, input));
}
