import {
  db,
  clientsTable,
  financialAccountsTable,
  financialCategoriesTable,
  financialTransactionsTable,
  projectsTable,
  usersTable,
  whatsappMessagesTable,
  type FinancialTransaction,
  type WhatsappMessage,
} from "@workspace/db";
import { and, eq, inArray, isNull, ne } from "drizzle-orm";
import { recordFinanceAudit, type AuditActor } from "./finance-audit";
import {
  FinanceDomainError,
  costTypeToMcp,
  formatDateISO,
  formatTimestampSaoPaulo,
  isAbonadoTransaction,
  moneyFields,
  normalizeCostTypeToDb,
  normalizePaymentMethodToDb,
  parseIsoDateToNoonUtc,
  parseMoneyToCents,
  paymentMethodToMcp,
  txStatusToMcp,
} from "./finance-format";
import { formatAuditActorDisplay } from "./reserve-reconciliation-domain";
import { isBillingMessageRow, SENT_DB_STATUSES } from "./whatsapp-billing-monitor";
import {
  isUuid,
  normalizeSlug,
  resolvePartnerId,
  resolveProjectId,
  verifyAccountExists,
} from "../mcp/helpers";

export interface TransactionChangeEntry {
  campo: string;
  antes: unknown;
  depois: unknown;
}

export interface TransactionWithMeta {
  transaction: FinancialTransaction;
  categoryName?: string | null;
  clientName?: string | null;
  projectName?: string | null;
  accountName?: string | null;
  partnerName?: string | null;
}

export interface TransactionUpdateDeps {
  now: () => Date;
  loadTransactionWithMeta: (workspaceId: string, transactionId: string) => Promise<TransactionWithMeta | null>;
  listBillingMessagesForTransaction: (workspaceId: string, transactionId: string) => Promise<WhatsappMessage[]>;
  verifyAccount: (workspaceId: string, accountId: string) => Promise<{ id: string; name: string }>;
  resolveProject: (workspaceId: string, projeto: unknown) => Promise<{ projectId: string | null; projectName: string | null }>;
  resolvePartner: (workspaceId: string, socio: unknown) => Promise<{ id: string; name: string } | null>;
  checkExternalIdConflict: (workspaceId: string, externalId: string, excludeTxId: string) => Promise<string | null>;
  applyUpdateAndAudit: (input: {
    workspaceId: string;
    existing: FinancialTransaction;
    patch: Partial<FinancialTransaction>;
    changes: TransactionChangeEntry[];
    cancelQueuedMessageIds: string[];
    cancelReason: string;
    actor: AuditActor;
    paramsJson: Record<string, unknown>;
  }) => Promise<{ updated: FinancialTransaction; cancelledMessageIds: string[] }>;
}

function isMessageLinkedToTransaction(msg: WhatsappMessage, transactionId: string): boolean {
  if (msg.transactionId === transactionId) return true;
  if (Array.isArray(msg.relatedTransactionIds) && msg.relatedTransactionIds.includes(transactionId)) return true;
  return false;
}

export function createDbTransactionUpdateDeps(): TransactionUpdateDeps {
  return {
    now: () => new Date(),

    async loadTransactionWithMeta(workspaceId, transactionId) {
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
        .where(
          and(
            eq(financialTransactionsTable.id, transactionId),
            eq(financialTransactionsTable.workspaceId, workspaceId),
          ),
        )
        .limit(1);
      return row ?? null;
    },

    async listBillingMessagesForTransaction(workspaceId, transactionId) {
      const rows = await db
        .select()
        .from(whatsappMessagesTable)
        .where(
          and(
            eq(whatsappMessagesTable.workspaceId, workspaceId),
            eq(whatsappMessagesTable.direction, "outbound"),
          ),
        );
      return rows.filter((m) => isBillingMessageRow(m) && isMessageLinkedToTransaction(m, transactionId));
    },

    async verifyAccount(workspaceId, accountId) {
      const acc = await verifyAccountExists(workspaceId, accountId);
      return { id: acc.id, name: acc.name };
    },

    async resolveProject(workspaceId, projeto) {
      return resolveProjectId(workspaceId, projeto);
    },

    async resolvePartner(workspaceId, socio) {
      const p = await resolvePartnerId(workspaceId, socio);
      return p ? { id: p.id, name: p.name } : null;
    },

    async checkExternalIdConflict(workspaceId, externalId, excludeTxId) {
      const [hit] = await db
        .select({ id: financialTransactionsTable.id })
        .from(financialTransactionsTable)
        .where(
          and(
            eq(financialTransactionsTable.workspaceId, workspaceId),
            eq(financialTransactionsTable.externalId, externalId),
            ne(financialTransactionsTable.id, excludeTxId),
            isNull(financialTransactionsTable.deletedAt),
          ),
        )
        .limit(1);
      return hit?.id ?? null;
    },

    async applyUpdateAndAudit(input) {
      const now = new Date();
      return db.transaction(async (tx) => {
        const [updated] = await tx
          .update(financialTransactionsTable)
          .set({
            ...input.patch,
            updatedAt: now,
          })
          .where(
            and(
              eq(financialTransactionsTable.id, input.existing.id),
              eq(financialTransactionsTable.workspaceId, input.workspaceId),
              eq(financialTransactionsTable.status, "pending"),
            ),
          )
          .returning();

        if (!updated) {
          throw new FinanceDomainError(
            "conflito_estado",
            "O lançamento deixou de estar pendente durante a atualização; nenhuma alteração foi aplicada.",
            { id: input.existing.id },
          );
        }

        let cancelledMessageIds: string[] = [];
        if (input.cancelQueuedMessageIds.length > 0) {
          const cancelledRows = await tx
            .update(whatsappMessagesTable)
            .set({
              status: "cancelled",
              cancelledAt: now,
              lastError: input.cancelReason,
              updatedAt: now,
            })
            .where(
              and(
                eq(whatsappMessagesTable.workspaceId, input.workspaceId),
                inArray(whatsappMessagesTable.id, input.cancelQueuedMessageIds),
                inArray(whatsappMessagesTable.status, ["queued", "retry"]),
              ),
            )
            .returning({ id: whatsappMessagesTable.id });
          cancelledMessageIds = cancelledRows.map((r) => r.id);
        }

        const beforeFields: Record<string, unknown> = {};
        const afterFields: Record<string, unknown> = {};
        for (const ch of input.changes) {
          beforeFields[ch.campo] = ch.antes;
          afterFields[ch.campo] = ch.depois;
        }

        await recordFinanceAudit(tx, {
          workspaceId: input.workspaceId,
          actor: input.actor,
          action: "updated",
          entityType: "transaction",
          entityId: updated.id,
          transactionId: updated.id,
          paramsJson: input.paramsJson,
          beforeJson: {
            campos: beforeFields,
            snapshot: input.existing as unknown as Record<string, unknown>,
          },
          afterJson: {
            campos: afterFields,
            mensagens_fila_canceladas: cancelledMessageIds,
            snapshot: updated as unknown as Record<string, unknown>,
          },
        });

        return { updated, cancelledMessageIds };
      });
    },
  };
}

export interface PlannedTransactionUpdate {
  existingMeta: TransactionWithMeta;
  patch: Partial<FinancialTransaction>;
  changes: TransactionChangeEntry[];
  diffMap: Record<string, { antes: unknown; depois: unknown }>;
  queuedMessagesToCancel: WhatsappMessage[];
  cancelReason: string;
  sentBillingMessagesCount: number;
  resolvedAccountName?: string | null;
  resolvedProjectName?: string | null;
  resolvedPartnerName?: string | null;
}

export async function planPendingTransactionUpdate(
  workspaceId: string,
  args: Record<string, unknown>,
  deps: TransactionUpdateDeps = createDbTransactionUpdateDeps(),
): Promise<PlannedTransactionUpdate> {
  const id = typeof args.id === "string" ? args.id.trim() : "";
  if (!isUuid(id)) {
    throw new FinanceDomainError("validacao", "Campo 'id' deve ser um UUID válido.", { campo: "id" });
  }

  const existingMeta = await deps.loadTransactionWithMeta(workspaceId, id);
  if (!existingMeta) {
    throw new FinanceDomainError("nao_encontrado", `Lançamento não encontrado: ${id}`, { id });
  }

  const existing = existingMeta.transaction;

  if (existing.deletedAt) {
    throw new FinanceDomainError(
      "conflito_estado",
      "Lançamento com status 'excluido' não pode ser atualizado. Apenas lançamentos pendentes podem ser atualizados.",
      { id: existing.id, status_atual: "excluido" },
    );
  }

  const currentStatusMcp = txStatusToMcp(existing.status, existing.abonado);
  if (isAbonadoTransaction(existing) || existing.status !== "pending") {
    throw new FinanceDomainError(
      "conflito_estado",
      `Lançamento com status '${currentStatusMcp}' não pode ser atualizado. Apenas lançamentos com status 'pendente' podem ser alterados por lancamento_atualizar.`,
      { id: existing.id, status_atual: currentStatusMcp },
    );
  }

  // Inspect existing billing WhatsApp messages (sent vs queued)
  const billingMsgs = await deps.listBillingMessagesForTransaction(workspaceId, existing.id);
  const sentBillingMsgs = billingMsgs.filter((m) =>
    (SENT_DB_STATUSES as readonly string[]).includes(m.status),
  );
  const queuedBillingMsgs = billingMsgs.filter((m) => m.status === "queued" || m.status === "retry");

  const wantsAmountChange = args.valor !== undefined || args.valor_centavos !== undefined;
  const wantsDueDateChange = args.vencimento !== undefined;

  if (sentBillingMsgs.length > 0 && (wantsAmountChange || wantsDueDateChange)) {
    const blockedFields: string[] = [];
    if (wantsAmountChange) blockedFields.push("valor");
    if (wantsDueDateChange) blockedFields.push("vencimento");

    const sortedSent = [...sentBillingMsgs].sort(
      (a, b) => new Date(b.sentAt ?? b.createdAt).getTime() - new Date(a.sentAt ?? a.createdAt).getTime(),
    );
    const lastSentAt = formatTimestampSaoPaulo(sortedSent[0].sentAt ?? sortedSent[0].createdAt);

    throw new FinanceDomainError(
      "conflito_estado",
      `Não é possível alterar ${blockedFields.join(" e ")} deste lançamento porque já existe cobrança de WhatsApp enviada (${sentBillingMsgs.length} envio(s), último em ${lastSentAt}). Apenas campos como descrição e observação podem ser alterados.`,
      {
        id: existing.id,
        campos_bloqueados: blockedFields,
        cobrancas_whatsapp_enviadas: sentBillingMsgs.length,
        ultimo_envio_em: lastSentAt,
        mensagem_ids: sortedSent.map((m) => m.id),
      },
    );
  }

  const patch: Partial<FinancialTransaction> = {};
  const changes: TransactionChangeEntry[] = [];
  const diffMap: Record<string, { antes: unknown; depois: unknown }> = {};

  const recordChange = (campo: string, antes: unknown, depois: unknown) => {
    changes.push({ campo, antes, depois });
    diffMap[campo] = { antes, depois };
  };

  let resolvedAccountName = existingMeta.accountName ?? null;
  let resolvedProjectName = existingMeta.projectName ?? null;
  let resolvedPartnerName = existingMeta.partnerName ?? null;

  // descricao
  if (args.descricao !== undefined) {
    const d = typeof args.descricao === "string" ? args.descricao.trim() : "";
    if (!d) {
      throw new FinanceDomainError("validacao", "Campo 'descricao' não pode ficar vazio.", { campo: "descricao" });
    }
    if (d !== existing.description) {
      patch.description = d;
      recordChange("descricao", existing.description, d);
    }
  }

  // valor / valor_centavos
  if (args.valor !== undefined && args.valor_centavos !== undefined) {
    const c1 = parseMoneyToCents({ valor: args.valor as number | string, fieldName: "valor" });
    const c2 = parseMoneyToCents({ valor_centavos: args.valor_centavos as number, fieldName: "valor" });
    if (c1 !== c2) {
      throw new FinanceDomainError(
        "validacao",
        "Campos 'valor' e 'valor_centavos' possuem valores conflitantes.",
        { campo: "valor", valor_centavos_de_valor: c1, valor_centavos: c2 },
      );
    }
  }
  if (wantsAmountChange) {
    let nextAmountCents: number;
    try {
      nextAmountCents = parseMoneyToCents({
        valor: args.valor as number | string | undefined,
        valor_centavos: args.valor_centavos as number | undefined,
        fieldName: "valor",
      });
    } catch (err) {
      if (err instanceof FinanceDomainError) {
        throw new FinanceDomainError(err.codigo, err.message, {
          ...(err.detalhes ?? {}),
          campo: args.valor_centavos !== undefined ? "valor_centavos" : "valor",
        });
      }
      throw err;
    }
    if (nextAmountCents !== existing.amount) {
      patch.amount = nextAmountCents;
      recordChange("valor", moneyFields(existing.amount), moneyFields(nextAmountCents));
    }
  }

  // vencimento
  if (wantsDueDateChange) {
    let nextDueDate: Date;
    try {
      nextDueDate = parseIsoDateToNoonUtc(args.vencimento, "vencimento");
    } catch (err) {
      if (err instanceof FinanceDomainError) {
        throw new FinanceDomainError(err.codigo, err.message, { ...(err.detalhes ?? {}), campo: "vencimento" });
      }
      throw err;
    }
    const prevISO = formatDateISO(existing.dueDate);
    const nextISO = formatDateISO(nextDueDate);
    if (nextISO !== prevISO) {
      patch.dueDate = nextDueDate;
      recordChange("vencimento", prevISO, nextISO);
    }
  }

  // conta_id (does NOT alter account current_balance because tx is strictly pending!)
  if (args.conta_id !== undefined) {
    let nextAccountId: string | null;
    if (args.conta_id === null || args.conta_id === "" || args.conta_id === "conta_geral" || args.conta_id === "sem_conta") {
      nextAccountId = null;
      resolvedAccountName = null;
    } else {
      try {
        const acc = await deps.verifyAccount(workspaceId, String(args.conta_id));
        nextAccountId = acc.id;
        resolvedAccountName = acc.name;
      } catch (err) {
        if (err instanceof FinanceDomainError) {
          throw new FinanceDomainError(err.codigo, err.message, { ...(err.detalhes ?? {}), campo: "conta_id" });
        }
        throw err;
      }
    }
    if (nextAccountId !== existing.accountId) {
      patch.accountId = nextAccountId;
      recordChange("conta_id", existing.accountId ?? null, nextAccountId);
    }
  }

  // projeto / produto (same alias behavior as lancamento_criar)
  const rawProj =
    args.projeto !== undefined ? (args.projeto === null ? null : String(args.projeto).trim()) : undefined;
  const rawProd =
    args.produto !== undefined ? (args.produto === null ? null : String(args.produto).trim()) : undefined;
  if (rawProj && rawProd && normalizeSlug(rawProj) !== normalizeSlug(rawProd)) {
    throw new FinanceDomainError(
      "validacao",
      `Campos 'projeto' ("${rawProj}") e 'produto' ("${rawProd}") possuem valores conflitantes.`,
      { campo: "projeto", projeto: rawProj, produto: rawProd },
    );
  }
  if (args.projeto !== undefined || args.produto !== undefined) {
    const inputProj = args.projeto !== undefined ? args.projeto : args.produto;
    let resolved: { projectId: string | null; projectName: string | null };
    try {
      resolved = await deps.resolveProject(workspaceId, inputProj);
    } catch (err) {
      if (err instanceof FinanceDomainError) {
        throw new FinanceDomainError(err.codigo, err.message, {
          ...(err.detalhes ?? {}),
          campo: args.projeto !== undefined ? "projeto" : "produto",
        });
      }
      throw err;
    }
    resolvedProjectName = resolved.projectName;
    if (resolved.projectId !== existing.projectId) {
      patch.projectId = resolved.projectId;
      recordChange("projeto", existing.projectId ?? null, resolved.projectId);
    }
  }

  // socio_id (outflow only)
  if (args.socio_id !== undefined) {
    if (existing.type !== "outflow") {
      throw new FinanceDomainError("validacao", "Campo 'socio_id' só é válido em lançamentos de saída.", {
        campo: "socio_id",
      });
    }
    const partner = args.socio_id ? await deps.resolvePartner(workspaceId, args.socio_id) : null;
    const nextPartnerId = partner?.id ?? null;
    resolvedPartnerName = partner?.name ?? null;
    if (nextPartnerId !== existing.partnerId) {
      patch.partnerId = nextPartnerId;
      recordChange("socio_id", existing.partnerId ?? null, nextPartnerId);
    }
  }

  // fornecedor (outflow only)
  if (args.fornecedor !== undefined) {
    if (existing.type !== "outflow") {
      throw new FinanceDomainError("validacao", "Campo 'fornecedor' só é válido em lançamentos de saída.", {
        campo: "fornecedor",
      });
    }
    const nextSupplier = args.fornecedor ? String(args.fornecedor).trim() || null : null;
    if (nextSupplier !== (existing.supplierName ?? null)) {
      patch.supplierName = nextSupplier;
      recordChange("fornecedor", existing.supplierName ?? null, nextSupplier);
    }
  }

  // categoria_id
  if (args.categoria_id !== undefined) {
    if (args.categoria_id !== null && args.categoria_id !== "" && !isUuid(args.categoria_id)) {
      throw new FinanceDomainError("validacao", "Campo 'categoria_id' deve ser um UUID válido ou null.", {
        campo: "categoria_id",
      });
    }
    const nextCat = args.categoria_id ? String(args.categoria_id) : null;
    if (nextCat !== (existing.categoryId ?? null)) {
      patch.categoryId = nextCat;
      recordChange("categoria_id", existing.categoryId ?? null, nextCat);
    }
  }

  // competencia
  if (args.competencia !== undefined) {
    let nextComp: string | null;
    if (args.competencia === null || args.competencia === "") {
      nextComp = null;
    } else {
      const comp = String(args.competencia).trim();
      if (!/^\d{4}-\d{2}$/.test(comp)) {
        throw new FinanceDomainError("validacao", `Campo 'competencia' inválido ("${comp}"). Use o formato YYYY-MM.`, {
          campo: "competencia",
        });
      }
      const m = Number(comp.slice(5, 7));
      if (m < 1 || m > 12) {
        throw new FinanceDomainError("validacao", `Campo 'competencia' inválido ("${comp}"). Mês deve estar entre 01 e 12.`, {
          campo: "competencia",
        });
      }
      nextComp = comp;
    }
    if (nextComp !== (existing.referenceMonth ?? null)) {
      patch.referenceMonth = nextComp;
      recordChange("competencia", existing.referenceMonth ?? null, nextComp);
    }
  }

  // natureza_receita (inflow only)
  if (args.natureza_receita !== undefined) {
    if (existing.type !== "inflow") {
      throw new FinanceDomainError("validacao", "Campo 'natureza_receita' só é válido em lançamentos de entrada.", {
        campo: "natureza_receita",
      });
    }
    const nextRev = args.natureza_receita === "recorrente" ? "recurring" : "one_time";
    const nextIsRec = nextRev === "recurring";
    if (nextRev !== existing.revenueType || nextIsRec !== existing.isRecurring) {
      patch.revenueType = nextRev;
      patch.isRecurring = nextIsRec;
      recordChange(
        "natureza_receita",
        existing.revenueType === "recurring" ? "recorrente" : existing.revenueType === "one_time" ? "pontual" : null,
        args.natureza_receita,
      );
    }
  }

  // tipo_custo_dre (outflow only)
  if (args.tipo_custo_dre !== undefined) {
    if (existing.type !== "outflow") {
      throw new FinanceDomainError("validacao", "Campo 'tipo_custo_dre' só é válido em lançamentos de saída.", {
        campo: "tipo_custo_dre",
      });
    }
    const nextCost = normalizeCostTypeToDb(String(args.tipo_custo_dre), "outflow");
    if (nextCost !== existing.costType) {
      patch.costType = nextCost;
      recordChange("tipo_custo_dre", costTypeToMcp(existing.costType), costTypeToMcp(nextCost));
    }
  }

  // forma_pagamento
  if (args.forma_pagamento !== undefined) {
    const nextMethod =
      args.forma_pagamento === null || args.forma_pagamento === ""
        ? null
        : normalizePaymentMethodToDb(String(args.forma_pagamento));
    if (nextMethod !== (existing.paymentMethod ?? null)) {
      patch.paymentMethod = nextMethod;
      recordChange("forma_pagamento", paymentMethodToMcp(existing.paymentMethod), paymentMethodToMcp(nextMethod));
    }
  }

  // comprovante_url
  if (args.comprovante_url !== undefined) {
    const nextUrl = args.comprovante_url ? String(args.comprovante_url).trim() || null : null;
    if (nextUrl !== (existing.receiptUrl ?? null)) {
      patch.receiptUrl = nextUrl;
      recordChange("comprovante_url", existing.receiptUrl ?? null, nextUrl);
    }
  }

  // observacao
  if (args.observacao !== undefined) {
    const nextNotes = args.observacao ? String(args.observacao).trim() || null : null;
    if (nextNotes !== (existing.notes ?? null)) {
      patch.notes = nextNotes;
      recordChange("observacao", existing.notes ?? null, nextNotes);
    }
  }

  // observacao_baixa
  if (args.observacao_baixa !== undefined) {
    const nextPayNotes = args.observacao_baixa ? String(args.observacao_baixa).trim() || null : null;
    if (nextPayNotes !== (existing.paymentNotes ?? null)) {
      patch.paymentNotes = nextPayNotes;
      recordChange("observacao_baixa", existing.paymentNotes ?? null, nextPayNotes);
    }
  }

  // pausar_regua_whatsapp
  if (args.pausar_regua_whatsapp !== undefined) {
    const nextPause = Boolean(args.pausar_regua_whatsapp);
    if (nextPause !== Boolean(existing.pauseBilling)) {
      patch.pauseBilling = nextPause;
      recordChange("pausar_regua_whatsapp", Boolean(existing.pauseBilling), nextPause);
    }
  }

  // external_id
  if (args.external_id !== undefined) {
    const nextExt = args.external_id ? String(args.external_id).trim() || null : null;
    if (nextExt && nextExt !== existing.externalId) {
      const conflictId = await deps.checkExternalIdConflict(workspaceId, nextExt, existing.id);
      if (conflictId) {
        throw new FinanceDomainError(
          "conflito_estado",
          `Já existe outro lançamento ativo com external_id "${nextExt}".`,
          { campo: "external_id", external_id: nextExt, lancamento_existente_id: conflictId },
        );
      }
    }
    if (nextExt !== (existing.externalId ?? null)) {
      patch.externalId = nextExt;
      recordChange("external_id", existing.externalId ?? null, nextExt);
    }
  }

  // parcela_atual / parcela_total
  if (args.parcela_atual !== undefined) {
    const nextNum = args.parcela_atual === null ? null : Math.trunc(Number(args.parcela_atual));
    if (nextNum !== null && nextNum < 1) {
      throw new FinanceDomainError("validacao", "Campo 'parcela_atual' deve ser >= 1.", { campo: "parcela_atual" });
    }
    if (nextNum !== (existing.installmentNumber ?? null)) {
      patch.installmentNumber = nextNum;
      recordChange("parcela_atual", existing.installmentNumber ?? null, nextNum);
    }
  }
  if (args.parcela_total !== undefined) {
    const nextTot = args.parcela_total === null ? null : Math.trunc(Number(args.parcela_total));
    if (nextTot !== null && nextTot < 1) {
      throw new FinanceDomainError("validacao", "Campo 'parcela_total' deve ser >= 1.", { campo: "parcela_total" });
    }
    if (nextTot !== (existing.installmentsTotal ?? null)) {
      patch.installmentsTotal = nextTot;
      recordChange("parcela_total", existing.installmentsTotal ?? null, nextTot);
    }
  }

  const providedUpdateKeys = Object.keys(args).filter(
    (k) => k !== "id" && k !== "confirmado" && k !== "idempotency_key" && args[k] !== undefined,
  );
  if (providedUpdateKeys.length === 0) {
    throw new FinanceDomainError(
      "validacao",
      "Informe ao menos um campo para alterar em 'lancamento_atualizar' (ex.: vencimento, valor, descricao, observacao).",
      { campo: "arguments" },
    );
  }

  // Decide whether queued unsent billing messages must be cancelled to prevent stale/duplicate sends
  const shouldCancelQueued =
    queuedBillingMsgs.length > 0 &&
    (patch.dueDate !== undefined || patch.amount !== undefined || patch.pauseBilling === true);

  const cancelReasons: string[] = [];
  if (patch.dueDate !== undefined) cancelReasons.push("vencimento alterado");
  if (patch.amount !== undefined) cancelReasons.push("valor alterado");
  if (patch.pauseBilling === true) cancelReasons.push("régua pausada");
  const cancelReason =
    cancelReasons.length > 0
      ? `Cancelada automaticamente ao atualizar lançamento (${cancelReasons.join(", ")}); novo agendamento seguirá a régua sem duplicação`
      : "Cancelada automaticamente ao atualizar lançamento";

  return {
    existingMeta,
    patch,
    changes,
    diffMap,
    queuedMessagesToCancel: shouldCancelQueued ? queuedBillingMsgs : [],
    cancelReason,
    sentBillingMessagesCount: sentBillingMsgs.length,
    resolvedAccountName,
    resolvedProjectName,
    resolvedPartnerName,
  };
}

export function createMemoryTransactionUpdateDeps(initial: {
  transactions: FinancialTransaction[];
  messages?: WhatsappMessage[];
  accounts?: Array<{ id: string; name: string }>;
  projects?: Array<{ id: string; name: string }>;
  partners?: Array<{ id: string; name: string }>;
  now?: () => Date;
}) {
  const transactions = initial.transactions.map((t) => ({ ...t }));
  const messages = (initial.messages ?? []).map((m) => ({ ...m }));
  const auditLogs: Array<{
    action: string;
    actor: AuditActor;
    transactionId: string;
    beforeJson: Record<string, unknown>;
    afterJson: Record<string, unknown>;
  }> = [];
  const nowFn = initial.now ?? (() => new Date("2026-12-20T15:00:00Z"));

  const deps: TransactionUpdateDeps = {
    now: nowFn,
    async loadTransactionWithMeta(workspaceId, transactionId) {
      const tx = transactions.find((t) => t.id === transactionId && t.workspaceId === workspaceId);
      if (!tx) return null;
      const acc = initial.accounts?.find((a) => a.id === tx.accountId);
      const proj = initial.projects?.find((p) => p.id === tx.projectId);
      const partner = initial.partners?.find((p) => p.id === tx.partnerId);
      return {
        transaction: { ...tx },
        accountName: acc?.name ?? null,
        projectName: proj?.name ?? null,
        partnerName: partner?.name ?? null,
        clientName: tx.clientId ? `Cliente ${tx.clientId.slice(0, 6)}` : null,
      };
    },
    async listBillingMessagesForTransaction(workspaceId, transactionId) {
      return messages.filter(
        (m) => m.workspaceId === workspaceId && isBillingMessageRow(m) && isMessageLinkedToTransaction(m, transactionId),
      );
    },
    async verifyAccount(_wsId, accountId) {
      const acc = initial.accounts?.find((a) => a.id === accountId);
      if (!acc) throw new FinanceDomainError("nao_encontrado", `Conta não encontrada: ${accountId}`);
      return acc;
    },
    async resolveProject(_wsId, projeto) {
      if (!projeto || projeto === "geral") return { projectId: null, projectName: null };
      const raw = String(projeto);
      const found = initial.projects?.find(
        (p) => p.id === raw || normalizeSlug(p.name) === normalizeSlug(raw),
      );
      if (!found) throw new FinanceDomainError("nao_encontrado", `Projeto não encontrado: ${raw}`);
      return { projectId: found.id, projectName: found.name };
    },
    async resolvePartner(_wsId, socio) {
      if (!socio) return null;
      const raw = String(socio);
      const found = initial.partners?.find(
        (p) => p.id === raw || normalizeSlug(p.name) === normalizeSlug(raw),
      );
      if (!found) throw new FinanceDomainError("nao_encontrado", `Sócio não encontrado: ${raw}`);
      return found;
    },
    async checkExternalIdConflict(wsId, externalId, excludeTxId) {
      const hit = transactions.find(
        (t) => t.workspaceId === wsId && t.externalId === externalId && t.id !== excludeTxId && !t.deletedAt,
      );
      return hit?.id ?? null;
    },
    async applyUpdateAndAudit(input) {
      const now = nowFn();
      const idx = transactions.findIndex(
        (t) => t.id === input.existing.id && t.workspaceId === input.workspaceId && t.status === "pending",
      );
      if (idx === -1) {
        throw new FinanceDomainError("conflito_estado", "Lançamento não está mais pendente.");
      }
      const updated: FinancialTransaction = {
        ...transactions[idx],
        ...input.patch,
        updatedAt: now,
      };
      transactions[idx] = updated;

      const cancelledMessageIds: string[] = [];
      for (const msg of messages) {
        if (
          msg.workspaceId === input.workspaceId &&
          input.cancelQueuedMessageIds.includes(msg.id) &&
          (msg.status === "queued" || msg.status === "retry")
        ) {
          msg.status = "cancelled";
          msg.cancelledAt = now;
          msg.lastError = input.cancelReason;
          msg.updatedAt = now;
          cancelledMessageIds.push(msg.id);
        }
      }

      const beforeFields: Record<string, unknown> = {};
      const afterFields: Record<string, unknown> = {};
      for (const ch of input.changes) {
        beforeFields[ch.campo] = ch.antes;
        afterFields[ch.campo] = ch.depois;
      }

      auditLogs.push({
        action: "updated",
        actor: input.actor,
        transactionId: updated.id,
        beforeJson: { campos: beforeFields },
        afterJson: { campos: afterFields, mensagens_fila_canceladas: cancelledMessageIds },
      });

      return { updated: { ...updated }, cancelledMessageIds };
    },
  };

  return { deps, transactions, messages, auditLogs };
}
