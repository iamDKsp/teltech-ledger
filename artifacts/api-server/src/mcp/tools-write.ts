import { randomUUID } from "node:crypto";
import {
  db,
  financialTransactionsTable,
  financialAccountsTable,
  financialApprovalRulesTable,
  financialCategoriesTable,
  financialSettingsTable,
  clientsTable,
  clientContractsTable,
  clientSalesTable,
  saleItemsTable,
  saasModulesTable,
  teamMembersTable,
  whatsappSettingsTable,
} from "@workspace/db";
import { and, eq, gte, inArray, isNull, lte } from "drizzle-orm";
import {
  FinanceDomainError,
  buildRecurringSaleSchedule,
  formatBRL,
  formatDateISO,
  formatTimestampSaoPaulo,
  moneyFields,
  normalizeAccountTypeToDb,
  normalizeCostTypeToDb,
  normalizePaymentMethodToDb,
  normalizeTxStatusToDb,
  normalizeTxTypeToDb,
  parseIsoDateToNoonUtc,
  parseMoneyToCents,
  parseMonthParam,
  todaySaoPauloISO,
} from "../services/finance-format";
import {
  getStrategicPlan,
  reconcileOrphanTransactions,
  recordFinanceAudit,
  resolveDefaultAccountId,
  restoreTransaction,
  restoreTransactionInTx,
  revertTransactionSettlement,
  revertTransactionSettlementInTx,
  saveStrategicPlan,
  settleTransaction,
  settleTransactionInTx,
  softDeleteTransaction,
  softDeleteTransactionInTx,
  updateAccountBalance,
} from "../services/finance-domain";
import { addMonthsClamped, buildEntrySchedule, monthKey, splitInstallments } from "../services/sales-schedule";
import { enqueueManualBilling, enqueueExpenseAlert, enqueueMovementAlert, enqueuePaymentReceipt, enqueueWithdrawalAlert, triggerImmediateWorker } from "../services/whatsapp-automation";
import { composeBilling } from "../services/whatsapp-compose";
import { canonicalBrazilianPhone, getWhatsAppStatus, normalizeWhatsAppPhone, sendManualTextMessage } from "../services/whatsapp-session";
import {
  buildDryRunResponse,
  formatAccountMcp,
  formatTransactionMcp,
  isUuid,
  resolvePartnerId,
  resolveProjectId,
  verifyAccountExists,
  verifyClientExists,
} from "./helpers";
import type { JsonSchemaProperty, McpToolDefinition } from "./types";

const WRITE_BASE_PROPS: Record<string, JsonSchemaProperty> = {
  confirmado: {
    type: "boolean",
    default: false,
    description: "Se false (padrão), executa dry_run retornando apenas a prévia sem gravar nada. Envie true somente após confirmação humana.",
  },
  idempotency_key: {
    type: "string",
    description: "Chave única gerada pelo cliente para garantir idempotência em retentativas.",
  },
};

export { buildRecurringSaleSchedule };

function parseOptionalPaymentDate(value: unknown, fieldName = "data_pagamento"): Date | null {
  if (value === undefined || value === null || value === "") return null;
  const raw = String(value).trim();
  if (!raw) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return parseIsoDateToNoonUtc(raw, fieldName);
  }
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new FinanceDomainError("validacao", `${fieldName} inválida ("${raw}"). Use YYYY-MM-DD ou ISO-8601.`);
  }
  return parsed;
}

export const WRITE_TOOLS: McpToolDefinition[] = [
  // 1. lancamento_criar
  {
    name: "lancamento_criar",
    description:
      "Cria lançamento de entrada ou saída (único ou parcelado em lote até 48x). Aceita status_inicial='liquidado' com data_pagamento histórica (YYYY-MM-DD ou ISO), external_id único para evitar duplicação em retries, vínculo a contrato/competência e silenciamento de notificações em migração. Requer confirmado=true para gravar.",
    requiredScope: "financeiro:escrever",
    isWrite: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        tipo: { type: "string", enum: ["entrada", "saida"] },
        descricao: { type: "string" },
        valor: { type: ["number", "string"], description: "Valor em reais (ex.: 150.50)" },
        valor_centavos: { type: "integer", description: "Alternativa exata em centavos" },
        vencimento: { type: "string", description: "Data YYYY-MM-DD" },
        conta_id: {
          type: ["string", "null"],
          description: "UUID da conta, 'conta_geral'/'sem_conta' (ou null) para deixar sem conta bancária, ou omita para usar a conta principal.",
        },
        status_inicial: { type: "string", enum: ["pendente", "liquidado"], default: "pendente" },
        data_pagamento: {
          type: "string",
          description: "Data/hora real do pagamento (YYYY-MM-DD ou ISO-8601) quando status_inicial='liquidado'. Permite importar pagamentos históricos antigos preservando a data original.",
        },
        external_id: {
          type: "string",
          description: "ID externo/legado único por workspace (evita duplicação em retries ou migração de base antiga).",
        },
        projeto: { type: "string" },
        cliente_id: { type: "string" },
        socio_id: { type: "string" },
        fornecedor: { type: "string" },
        categoria_id: { type: "string" },
        contrato_id: { type: "string", description: "UUID opcional da venda/contrato (client_sales.id)." },
        item_contrato_id: { type: "string", description: "UUID opcional do item do contrato (sale_items.id)." },
        competencia: { type: "string", description: "Mês de competência YYYY-MM (ex.: 2026-10)." },
        natureza_receita: { type: "string", enum: ["recorrente", "pontual"] },
        parcela_atual: { type: "integer", minimum: 1 },
        parcela_total: { type: "integer", minimum: 1 },
        tipo_custo_dre: {
          type: "string",
          enum: ["operacional_fixa", "cpv", "investimento", "pro_labore_dividendos", "marketing", "impostos_taxas"],
        },
        forma_pagamento: { type: "string", enum: ["pix", "boleto", "cartao", "transferencia", "dinheiro"] },
        comprovante_url: { type: "string" },
        observacao: { type: "string" },
        observacao_baixa: { type: "string" },
        pausar_regua_whatsapp: { type: "boolean", default: false },
        atualizar_saldo_conta: {
          type: "boolean",
          default: true,
          description: "true (padrão) credita/debita a conta quando status_inicial='liquidado'; false mantém o saldo da conta inalterado (útil se o saldo inicial da conta já inclui o histórico).",
        },
        silenciar_notificacoes: {
          type: "boolean",
          description: "true evita enfileirar recibos/alertas no WhatsApp (ativado automaticamente quando data_pagamento é anterior a hoje).",
        },
        parcelas: {
          type: "object",
          properties: {
            quantidade: { type: "integer", minimum: 1, maximum: 48 },
            modo: { type: "string", enum: ["valor_por_parcela", "valor_total"], default: "valor_por_parcela" },
          },
        },
      },
      required: ["tipo", "descricao", "vencimento"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const dbType = normalizeTxTypeToDb(String(args.tipo ?? ""));
      const description = String(args.descricao ?? "").trim();
      if (!description) throw new FinanceDomainError("validacao", "descricao é obrigatória.");

      const amountCents = parseMoneyToCents({
        valor: args.valor as number | string | undefined,
        valor_centavos: args.valor_centavos as number | undefined,
      });
      const dueDate = parseIsoDateToNoonUtc(args.vencimento, "vencimento");
      const statusDb = args.status_inicial ? normalizeTxStatusToDb(String(args.status_inicial)) : "pending";
      const explicitPaidAt = parseOptionalPaymentDate(args.data_pagamento, "data_pagamento");
      const todayISO = todaySaoPauloISO();
      const paidAtDateISO = explicitPaidAt ? formatDateISO(explicitPaidAt) : null;
      const isHistoricalPaid = statusDb === "paid" && Boolean(paidAtDateISO && paidAtDateISO < todayISO);
      const rawExternalId = typeof args.external_id === "string" && args.external_id.trim() ? args.external_id.trim() : null;
      const atualizarSaldoConta = args.atualizar_saldo_conta !== false;
      const silenciarNotificacoes =
        args.silenciar_notificacoes === true || (args.silenciar_notificacoes !== false && (isHistoricalPaid || Boolean(rawExternalId)));

      const costTypeDb = normalizeCostTypeToDb(args.tipo_custo_dre as string | undefined, dbType);
      const paymentMethodDb = normalizePaymentMethodToDb(args.forma_pagamento as string | undefined);
      const { projectId, projectName } = await resolveProjectId(wsId, args.projeto);

      let clientName: string | null = null;
      let clientId: string | null = null;
      if (dbType === "inflow" && args.cliente_id) {
        const c = await verifyClientExists(wsId, String(args.cliente_id));
        clientId = c.id;
        clientName = c.name;
      }

      let partnerId: string | null = null;
      let partnerName: string | null = null;
      if (dbType === "outflow" && args.socio_id) {
        const p = await resolvePartnerId(wsId, args.socio_id);
        if (p) {
          partnerId = p.id;
          partnerName = p.name;
        }
      }

      let accountId: string | null;
      if (args.conta_id === null || args.conta_id === "conta_geral" || args.conta_id === "sem_conta") {
        accountId = null;
      } else if (args.conta_id !== undefined && String(args.conta_id).trim() !== "") {
        accountId = (await verifyAccountExists(wsId, String(args.conta_id))).id;
      } else {
        accountId = await resolveDefaultAccountId(db, wsId);
      }

      const parcelasObj = (args.parcelas as { quantidade?: number; modo?: string } | undefined) ?? null;
      const qty = parcelasObj?.quantidade ? Math.trunc(Number(parcelasObj.quantidade)) : 1;
      if (qty < 1 || qty > 48) {
        throw new FinanceDomainError("validacao", "parcelas.quantidade deve estar entre 1 e 48.");
      }
      const modo = parcelasObj?.modo === "valor_total" ? "valor_total" : "valor_por_parcela";

      // Deduplication check by external_id
      const candidateExternalIds = rawExternalId
        ? qty === 1
          ? [rawExternalId]
          : Array.from({ length: qty }, (_, idx) => `${rawExternalId}-p${idx + 1}`)
        : [];
      if (candidateExternalIds.length > 0) {
        const existingByExt = await db
          .select({ id: financialTransactionsTable.id, externalId: financialTransactionsTable.externalId })
          .from(financialTransactionsTable)
          .where(
            and(
              eq(financialTransactionsTable.workspaceId, wsId),
              inArray(financialTransactionsTable.externalId, candidateExternalIds),
              isNull(financialTransactionsTable.deletedAt),
            ),
          );
        if (existingByExt.length > 0) {
          throw new FinanceDomainError(
            "conflito_estado",
            `Já existe lançamento ativo com external_id "${existingByExt[0].externalId}".`,
            {
              external_id: existingByExt[0].externalId,
              lancamento_existente_id: existingByExt[0].id,
            },
          );
        }
      }

      const [rule] = await db
        .select()
        .from(financialApprovalRulesTable)
        .where(eq(financialApprovalRulesTable.workspaceId, wsId))
        .limit(1);
      const maxAuto = rule?.maxAutoApprovalAmount ?? 50000;

      const amounts = qty === 1
        ? [amountCents]
        : modo === "valor_total"
          ? splitInstallments(amountCents, qty)
          : Array.from({ length: qty }, () => amountCents);

      const planned = amounts.map((amt, idx) => {
        const instDue = addMonthsClamped(dueDate, idx);
        // Despesas novas acima da alçada caem em aprovação cruzada; pagamentos históricos já liquidados (com data_pagamento passada) entram aprovados.
        const isPaidItem = idx === 0 && statusDb === "paid";
        const bypassAlcadaHistorico = isPaidItem && isHistoricalPaid;
        const requiresApproval = dbType === "outflow" && amt > maxAuto && !bypassAlcadaHistorico;
        const effectiveStatus = requiresApproval ? "pending" : isPaidItem ? "paid" : "pending";
        const effectivePaidAt = effectiveStatus === "paid" ? (explicitPaidAt ?? new Date()) : null;
        return {
          parcela: qty > 1 ? `${idx + 1}/${qty}` : "única",
          descricao: qty > 1 ? `${description} (${idx + 1}/${qty})` : description,
          vencimento: formatDateISO(instDue)!,
          dueDate: instDue,
          pago_em: effectivePaidAt ? formatTimestampSaoPaulo(effectivePaidAt) : null,
          paidAtDate: effectivePaidAt,
          external_id: candidateExternalIds[idx] ?? null,
          ...moneyFields(amt),
          status_inicial: effectiveStatus === "paid" ? "liquidado" : "pendente",
          exige_alcada: requiresApproval,
        };
      });

      const totalCents = amounts.reduce((s, v) => s + v, 0);
      const avisos: string[] = [];
      if (planned.some((p) => p.exige_alcada)) {
        avisos.push(`Despesa acima do limite de alçada (${formatBRL(maxAuto)}): será criada aguardando aprovação do outro sócio.`);
      }
      if (isHistoricalPaid) {
        avisos.push(`Pagamento histórico detectado (${paidAtDateISO}): entrará liquidado na data informada e notificações WhatsApp serão silenciadas.`);
      }
      if (!atualizarSaldoConta && statusDb === "paid") {
        avisos.push("atualizar_saldo_conta=false: o saldo da conta bancária não será alterado.");
      }
      if (!accountId) {
        avisos.push("Nenhuma conta bancária ativa encontrada; o lançamento ficará sem conta vinculada.");
      }

      if (!ctx.confirmed) {
        return buildDryRunResponse(
          "lancamento_criar",
          `Criar ${qty} lançamento(s) de ${args.tipo} totalizando ${formatBRL(totalCents)} (${description}).`,
          {
            tipo: args.tipo,
            external_id: rawExternalId,
            data_pagamento: paidAtDateISO,
            atualizar_saldo_conta: atualizarSaldoConta,
            silenciar_notificacoes: silenciarNotificacoes,
            projeto: projectName,
            cliente: clientName,
            socio: partnerName,
            fornecedor: dbType === "outflow" ? (args.fornecedor ?? null) : null,
            conta_id: accountId,
            contrato_id: isUuid(args.contrato_id) ? args.contrato_id : null,
            item_contrato_id: isUuid(args.item_contrato_id) ? args.item_contrato_id : null,
            competencia: typeof args.competencia === "string" ? args.competencia : null,
            total: moneyFields(totalCents),
            lancamentos_a_gerar: planned.map(({ dueDate: _d, paidAtDate: _p, ...rest }) => rest),
          },
          avisos,
        );
      }

      const groupId = qty > 1 ? randomUUID() : null;
      const explicitInstNum = args.parcela_atual !== undefined ? Math.max(1, Math.trunc(Number(args.parcela_atual))) : null;
      const explicitInstTot = args.parcela_total !== undefined ? Math.max(1, Math.trunc(Number(args.parcela_total))) : null;
      const revenueType =
        args.natureza_receita === "recorrente"
          ? "recurring"
          : args.natureza_receita === "pontual"
            ? "one_time"
            : null;
      const referenceMonth = typeof args.competencia === "string" && /^\d{4}-\d{2}$/.test(args.competencia.trim())
        ? args.competencia.trim()
        : null;

      const created = await db.transaction(async (tx) => {
        const list = [];
        for (let i = 0; i < planned.length; i++) {
          const item = planned[i];
          const isPaid = item.status_inicial === "liquidado" && !item.exige_alcada;
          const [row] = await tx
            .insert(financialTransactionsTable)
            .values({
              workspaceId: wsId,
              type: dbType,
              status: isPaid ? "paid" : "pending",
              description: item.descricao,
              amount: item.valor_centavos,
              dueDate: item.dueDate,
              paidAt: isPaid ? (item.paidAtDate ?? new Date()) : null,
              accountId,
              paymentMethod: paymentMethodDb,
              receiptUrl: typeof args.comprovante_url === "string" && args.comprovante_url.trim() ? args.comprovante_url.trim() : null,
              paymentNotes: typeof args.observacao_baixa === "string" && args.observacao_baixa.trim() ? args.observacao_baixa.trim() : null,
              externalId: item.external_id,
              costType: costTypeDb,
              categoryId: isUuid(args.categoria_id) ? args.categoria_id : null,
              clientId,
              partnerId,
              supplierName: dbType === "outflow" && args.fornecedor ? String(args.fornecedor).trim() : null,
              projectId,
              saleId: isUuid(args.contrato_id) ? args.contrato_id : null,
              saleItemId: isUuid(args.item_contrato_id) ? args.item_contrato_id : null,
              revenueType,
              referenceMonth,
              isRecurring: revenueType === "recurring",
              recurringInterval: revenueType === "recurring" ? "monthly" : null,
              notes: args.observacao ? String(args.observacao).trim() : null,
              approvalStatus: item.exige_alcada ? "pending_approval" : "approved",
              installmentNumber: qty > 1 ? i + 1 : explicitInstNum,
              installmentsTotal: qty > 1 ? qty : explicitInstTot,
              installmentGroupId: groupId,
              pauseBilling: dbType === "inflow" && args.pausar_regua_whatsapp === true,
            })
            .returning();

          if (isPaid && accountId && atualizarSaldoConta) {
            await updateAccountBalance(tx, accountId, dbType === "inflow" ? row.amount : -row.amount);
          }

          await recordFinanceAudit(tx, {
            workspaceId: wsId,
            actor: ctx.actor,
            action: "created",
            entityType: "transaction",
            entityId: row.id,
            transactionId: row.id,
            paramsJson: args,
            afterJson: row as unknown as Record<string, unknown>,
          });

          if (!silenciarNotificacoes) {
            if (row.type === "outflow") {
              if (row.costType === "partner_withdrawal" && row.status === "paid") {
                await enqueueWithdrawalAlert(tx, wsId, row, ctx.actor.userId ?? null);
              } else if (i === 0 || row.status === "paid") {
                await enqueueExpenseAlert(tx, wsId, row, ctx.actor.userId ?? null, true);
              }
            } else if (row.type === "inflow") {
              if (row.status === "paid" && row.clientId) {
                await enqueuePaymentReceipt(tx, wsId, row);
              } else if (i === 0 || row.status === "paid") {
                await enqueueMovementAlert(tx, wsId, row, ctx.actor.userId ?? null, row.status === "paid" ? "paid" : "registered");
              }
            }
          }
          list.push(row);
        }
        return list;
      });

      if (!silenciarNotificacoes) {
        triggerImmediateWorker();
      }
      return {
        dry_run: false,
        confirmado: true,
        quantidade_criada: created.length,
        alcada_necessaria: created.some((r) => r.approvalStatus === "pending_approval"),
        total: moneyFields(totalCents),
        lancamentos: created.map((r) => formatTransactionMcp({ transaction: r }, todayISO)),
      };
    },
  },

  // 2. lancamento_editar
  {
    name: "lancamento_editar",
    description:
      "Edita campos de um lançamento pendente. Em lançamentos já liquidados, permite editar campos de classificação/metadados (projeto, socio_id, categoria_id, contrato_id, item_contrato_id, competencia, fornecedor, tipo_custo_dre, forma_pagamento, descricao, observacao), mantendo valor, conta e vencimento travados (reverta a baixa antes para alterar valores/conta).",
    requiredScope: "financeiro:escrever",
    isWrite: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        id: { type: "string" },
        descricao: { type: "string" },
        valor: { type: ["number", "string"] },
        valor_centavos: { type: "integer" },
        vencimento: { type: "string" },
        conta_id: { type: ["string", "null"], description: "UUID da conta ou 'conta_geral'/null (somente pendentes)." },
        projeto: { type: ["string", "null"], description: "UUID, nome ou slug do produto/projeto (ou 'geral'/null)." },
        cliente_id: { type: ["string", "null"] },
        socio_id: { type: ["string", "null"], description: "UUID, nome ou e-mail do sócio (use socios_listar)." },
        categoria_id: { type: ["string", "null"] },
        contrato_id: { type: ["string", "null"] },
        item_contrato_id: { type: ["string", "null"] },
        competencia: { type: ["string", "null"], description: "YYYY-MM" },
        fornecedor: { type: ["string", "null"] },
        tipo_custo_dre: { type: "string" },
        forma_pagamento: { type: "string" },
        observacao: { type: ["string", "null"] },
        pausar_regua_whatsapp: { type: "boolean" },
      },
      required: ["id"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const id = String(args.id ?? "");
      if (!isUuid(id)) throw new FinanceDomainError("validacao", "id deve ser um UUID válido.");

      const [existing] = await db
        .select()
        .from(financialTransactionsTable)
        .where(and(eq(financialTransactionsTable.id, id), eq(financialTransactionsTable.workspaceId, wsId), isNull(financialTransactionsTable.deletedAt)))
        .limit(1);

      if (!existing) throw new FinanceDomainError("nao_encontrado", `Lançamento não encontrado: ${id}`);

      const touchesFinancialFields =
        args.valor !== undefined ||
        args.valor_centavos !== undefined ||
        args.vencimento !== undefined ||
        args.conta_id !== undefined;

      if (existing.status === "paid" && touchesFinancialFields) {
        throw new FinanceDomainError(
          "conflito_estado",
          "Em lançamentos já liquidados, apenas campos de classificação (projeto, socio_id, categoria_id, contrato_id, fornecedor, tipo_custo_dre, observacao, etc.) podem ser editados. Para alterar valor, conta ou vencimento, execute lancamento_reverter_baixa antes.",
          { id: existing.id, status: "liquidado" },
        );
      }

      const patch: Record<string, any> = { updatedAt: new Date() };
      const diff: Record<string, { antes: unknown; depois: unknown }> = {};

      if (args.descricao !== undefined) {
        const d = String(args.descricao).trim();
        if (!d) throw new FinanceDomainError("validacao", "descricao não pode ficar vazia.");
        patch.description = d;
        diff.descricao = { antes: existing.description, depois: d };
      }
      if (args.valor !== undefined || args.valor_centavos !== undefined) {
        const amt = parseMoneyToCents({ valor: args.valor as any, valor_centavos: args.valor_centavos as any });
        patch.amount = amt;
        diff.valor = { antes: moneyFields(existing.amount), depois: moneyFields(amt) };
      }
      if (args.vencimento !== undefined) {
        const dt = parseIsoDateToNoonUtc(args.vencimento, "vencimento");
        patch.dueDate = dt;
        diff.vencimento = { antes: formatDateISO(existing.dueDate), depois: formatDateISO(dt) };
      }
      if (args.conta_id !== undefined) {
        if (args.conta_id === null || args.conta_id === "" || args.conta_id === "conta_geral" || args.conta_id === "sem_conta") {
          patch.accountId = null;
        } else {
          const acc = await verifyAccountExists(wsId, String(args.conta_id));
          patch.accountId = acc.id;
        }
        diff.conta_id = { antes: existing.accountId, depois: patch.accountId };
      }
      if (args.projeto !== undefined) {
        const { projectId } = await resolveProjectId(wsId, args.projeto);
        patch.projectId = projectId;
        diff.projeto_id = { antes: existing.projectId, depois: projectId };
      }
      if (args.cliente_id !== undefined && existing.type === "inflow") {
        if (args.cliente_id) await verifyClientExists(wsId, String(args.cliente_id));
        patch.clientId = args.cliente_id || null;
        diff.cliente_id = { antes: existing.clientId, depois: patch.clientId };
      }
      if (args.socio_id !== undefined && existing.type === "outflow") {
        const partner = args.socio_id ? await resolvePartnerId(wsId, args.socio_id) : null;
        patch.partnerId = partner?.id ?? null;
        diff.socio_id = { antes: existing.partnerId, depois: patch.partnerId };
      }
      if (args.categoria_id !== undefined) {
        if (args.categoria_id && !isUuid(args.categoria_id)) throw new FinanceDomainError("validacao", "categoria_id deve ser UUID válido ou null.");
        patch.categoryId = args.categoria_id || null;
        diff.categoria_id = { antes: existing.categoryId, depois: patch.categoryId };
      }
      if (args.contrato_id !== undefined) {
        if (args.contrato_id && !isUuid(args.contrato_id)) throw new FinanceDomainError("validacao", "contrato_id deve ser UUID válido ou null.");
        patch.saleId = args.contrato_id || null;
        diff.contrato_id = { antes: existing.saleId, depois: patch.saleId };
      }
      if (args.item_contrato_id !== undefined) {
        if (args.item_contrato_id && !isUuid(args.item_contrato_id)) throw new FinanceDomainError("validacao", "item_contrato_id deve ser UUID válido ou null.");
        patch.saleItemId = args.item_contrato_id || null;
        diff.item_contrato_id = { antes: existing.saleItemId, depois: patch.saleItemId };
      }
      if (args.competencia !== undefined) {
        if (args.competencia === null || args.competencia === "") {
          patch.referenceMonth = null;
        } else {
          const comp = String(args.competencia).trim();
          if (!/^\d{4}-\d{2}$/.test(comp)) throw new FinanceDomainError("validacao", "competencia deve estar no formato YYYY-MM.");
          patch.referenceMonth = comp;
        }
        diff.competencia = { antes: existing.referenceMonth, depois: patch.referenceMonth };
      }
      if (args.fornecedor !== undefined && existing.type === "outflow") {
        patch.supplierName = args.fornecedor ? String(args.fornecedor).trim() : null;
        diff.fornecedor = { antes: existing.supplierName, depois: patch.supplierName };
      }
      if (args.tipo_custo_dre !== undefined) {
        patch.costType = normalizeCostTypeToDb(String(args.tipo_custo_dre), existing.type);
        diff.tipo_custo_dre = { antes: existing.costType, depois: patch.costType };
      } else if (existing.type === "inflow" && existing.costType !== null) {
        patch.costType = null;
      }
      if (args.forma_pagamento !== undefined) {
        patch.paymentMethod = normalizePaymentMethodToDb(args.forma_pagamento as string | null);
        diff.forma_pagamento = { antes: existing.paymentMethod, depois: patch.paymentMethod };
      }
      if (args.observacao !== undefined) {
        patch.notes = args.observacao ? String(args.observacao).trim() : null;
        diff.observacao = { antes: existing.notes, depois: patch.notes };
      }
      if (args.pausar_regua_whatsapp !== undefined) {
        patch.pauseBilling = Boolean(args.pausar_regua_whatsapp);
        diff.regua_whatsapp_pausada = { antes: existing.pauseBilling, depois: patch.pauseBilling };
      }

      if (!ctx.confirmed) {
        return buildDryRunResponse(
          "lancamento_editar",
          `Alterar lançamento "${existing.description}" (${Object.keys(diff).length} campo(s)).`,
          { id: existing.id, alteracoes: diff },
        );
      }

      const updated = await db.transaction(async (tx) => {
        const [row] = await tx
          .update(financialTransactionsTable)
          .set(patch)
          .where(eq(financialTransactionsTable.id, existing.id))
          .returning();

        await recordFinanceAudit(tx, {
          workspaceId: wsId,
          actor: ctx.actor,
          action: "updated",
          entityType: "transaction",
          entityId: row.id,
          transactionId: row.id,
          paramsJson: args,
          beforeJson: existing as unknown as Record<string, unknown>,
          afterJson: row as unknown as Record<string, unknown>,
        });
        return row;
      });

      return {
        dry_run: false,
        confirmado: true,
        alteracoes: diff,
        lancamento: formatTransactionMcp({ transaction: updated }, todaySaoPauloISO()),
      };
    },
  },

  // 3. lancamento_baixar
  {
    name: "lancamento_baixar",
    description:
      "Dá baixa (liquida) em um lançamento pendente, com suporte a data de pagamento, valor parcial (gera saldo restante), conta bancária e forma de pagamento. Requer confirmado=true.",
    requiredScope: "financeiro:escrever",
    isWrite: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        id: { type: "string" },
        data_pagamento: { type: "string", description: "YYYY-MM-DD ou ISO (padrão: hoje)" },
        valor_recebido: { type: ["number", "string"], description: "Opcional; menor que o total = baixa parcial" },
        valor_recebido_centavos: { type: "integer" },
        conta_id: { type: "string" },
        forma_pagamento: { type: "string", enum: ["pix", "boleto", "cartao", "transferencia", "dinheiro"] },
        comprovante_url: { type: "string" },
        observacao: { type: "string" },
      },
      required: ["id"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const id = String(args.id ?? "");
      if (!isUuid(id)) throw new FinanceDomainError("validacao", "id deve ser um UUID válido.");

      const [existing] = await db
        .select()
        .from(financialTransactionsTable)
        .where(and(eq(financialTransactionsTable.id, id), eq(financialTransactionsTable.workspaceId, wsId), isNull(financialTransactionsTable.deletedAt)))
        .limit(1);

      if (!existing) throw new FinanceDomainError("nao_encontrado", `Lançamento não encontrado: ${id}`);
      if (existing.status === "paid") {
        throw new FinanceDomainError("conflito_estado", "Este lançamento já está liquidado/pago.", {
          id: existing.id,
          pago_em: formatTimestampSaoPaulo(existing.paidAt),
        });
      }
      if (existing.approvalStatus === "pending_approval") {
        throw new FinanceDomainError("alcada_necessaria", "Despesa aguarda aprovação de alçada antes da baixa.");
      }

      const receivedCents =
        args.valor_recebido !== undefined || args.valor_recebido_centavos !== undefined
          ? parseMoneyToCents({
              valor: args.valor_recebido as any,
              valor_centavos: args.valor_recebido_centavos as any,
              fieldName: "valor_recebido",
            })
          : existing.amount;
      if (receivedCents > existing.amount) {
        throw new FinanceDomainError("validacao", "valor_recebido não pode exceder o valor do lançamento.");
      }

      const targetAccountId = args.conta_id
        ? (await verifyAccountExists(wsId, String(args.conta_id))).id
        : existing.accountId ?? (await resolveDefaultAccountId(db, wsId));
      const [account] = targetAccountId
        ? await db.select().from(financialAccountsTable).where(eq(financialAccountsTable.id, targetAccountId)).limit(1)
        : [];

      const paidAtStr = args.data_pagamento ? String(args.data_pagamento) : todaySaoPauloISO();
      const paymentMethodDb = args.forma_pagamento ? normalizePaymentMethodToDb(String(args.forma_pagamento)) : existing.paymentMethod;
      const isPartial = receivedCents < existing.amount;
      const remainderCents = existing.amount - receivedCents;

      if (!ctx.confirmed) {
        const delta = existing.type === "inflow" ? receivedCents : -receivedCents;
        return buildDryRunResponse(
          "lancamento_baixar",
          `${isPartial ? "Baixa PARCIAL" : "Dar baixa"} em "${existing.description}" no valor de ${formatBRL(receivedCents)} em ${paidAtStr}${account ? ` na conta ${account.name}` : ""}.`,
          {
            lancamento_id: existing.id,
            descricao: existing.description,
            valor_original: moneyFields(existing.amount),
            valor_recebido: moneyFields(receivedCents),
            baixa_parcial: isPartial,
            saldo_restante_novo_lancamento: isPartial ? moneyFields(remainderCents) : null,
            data_pagamento: paidAtStr,
            forma_pagamento: paymentMethodDb,
            conta: account
              ? {
                  id: account.id,
                  nome: account.name,
                  saldo_atual: moneyFields(account.currentBalance),
                  saldo_projetado: moneyFields(account.currentBalance + delta),
                }
              : null,
          },
          isPartial ? [`Será gerado automaticamente um novo lançamento pendente de ${formatBRL(remainderCents)} com o saldo restante.`] : [],
        );
      }

      const result = await settleTransaction({
        workspaceId: wsId,
        transactionId: existing.id,
        paidAt: paidAtStr,
        receivedAmountCents: receivedCents,
        accountId: targetAccountId,
        paymentMethod: args.forma_pagamento as string | undefined,
        receiptUrl: args.comprovante_url as string | undefined,
        paymentNotes: args.observacao as string | undefined,
        actor: ctx.actor,
      });

      const todayISO = todaySaoPauloISO();
      return {
        dry_run: false,
        confirmado: true,
        baixa_parcial: result.partial,
        lancamento: formatTransactionMcp({ transaction: result.transaction }, todayISO),
        saldo_restante_lancamento: result.remainderTransaction
          ? formatTransactionMcp({ transaction: result.remainderTransaction }, todayISO)
          : null,
      };
    },
  },

  // 4. lancamento_reverter_baixa
  {
    name: "lancamento_reverter_baixa",
    description:
      "Reverte a baixa de um lançamento liquidado, voltando-o para pendente, estornando o saldo da conta bancária e gravando auditoria completa.",
    requiredScope: "financeiro:escrever",
    isWrite: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        id: { type: "string" },
        motivo: { type: "string", description: "Motivo obrigatório da reversão" },
      },
      required: ["id", "motivo"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const id = String(args.id ?? "");
      const motivo = String(args.motivo ?? "").trim();
      if (!isUuid(id)) throw new FinanceDomainError("validacao", "id deve ser um UUID válido.");
      if (motivo.length < 3) throw new FinanceDomainError("validacao", "motivo é obrigatório (mínimo 3 caracteres).");

      const [existing] = await db
        .select()
        .from(financialTransactionsTable)
        .where(and(eq(financialTransactionsTable.id, id), eq(financialTransactionsTable.workspaceId, wsId), isNull(financialTransactionsTable.deletedAt)))
        .limit(1);

      if (!existing) throw new FinanceDomainError("nao_encontrado", `Lançamento não encontrado: ${id}`);
      if (existing.status !== "paid") {
        throw new FinanceDomainError("conflito_estado", "Este lançamento não está liquidado; não há baixa para reverter.", {
          id: existing.id,
          status: existing.status,
        });
      }

      if (!ctx.confirmed) {
        return buildDryRunResponse(
          "lancamento_reverter_baixa",
          `Reverter baixa de "${existing.description}" (${formatBRL(existing.amount)}) para Pendente. Motivo: ${motivo}.`,
          {
            lancamento_id: existing.id,
            descricao: existing.description,
            valor_estornado: moneyFields(existing.amount),
            valor_restaurado: moneyFields(existing.originalAmount ?? existing.amount),
            pago_em_anterior: formatTimestampSaoPaulo(existing.paidAt),
            conta_id: existing.accountId,
            motivo,
          },
        );
      }

      const result = await revertTransactionSettlement({
        workspaceId: wsId,
        transactionId: existing.id,
        reason: motivo,
        actor: ctx.actor,
      });

      return {
        dry_run: false,
        confirmado: true,
        valor_estornado: moneyFields(result.revertedAmountCents),
        saldos_parciais_removidos: result.removedRemainderIds,
        lancamento: formatTransactionMcp({ transaction: result.transaction }, todaySaoPauloISO()),
      };
    },
  },

  // 5. lancamento_excluir (soft delete)
  {
    name: "lancamento_excluir",
    description: "Exclui lançamento via soft delete (marca excluido_em, nunca apaga fisicamente; restaurável via lancamento_restaurar).",
    requiredScope: "financeiro:escrever",
    isWrite: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        id: { type: "string" },
        motivo: { type: "string" },
      },
      required: ["id"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const id = String(args.id ?? "");
      if (!isUuid(id)) throw new FinanceDomainError("validacao", "id deve ser um UUID válido.");

      const [existing] = await db
        .select()
        .from(financialTransactionsTable)
        .where(and(eq(financialTransactionsTable.id, id), eq(financialTransactionsTable.workspaceId, wsId)))
        .limit(1);

      if (!existing) throw new FinanceDomainError("nao_encontrado", `Lançamento não encontrado: ${id}`);
      if (existing.deletedAt) throw new FinanceDomainError("conflito_estado", "Lançamento já está excluído.");

      const motivo = args.motivo ? String(args.motivo).trim() : "Excluído via MCP";

      if (!ctx.confirmed) {
        return buildDryRunResponse(
          "lancamento_excluir",
          `Excluir (soft delete) lançamento "${existing.description}" (${formatBRL(existing.amount)}).`,
          {
            lancamento_id: existing.id,
            descricao: existing.description,
            valor: moneyFields(existing.amount),
            status_atual: existing.status,
            estorna_saldo_conta: existing.status === "paid" && Boolean(existing.accountId),
            motivo,
          },
        );
      }

      const deleted = await softDeleteTransaction({
        workspaceId: wsId,
        transactionId: existing.id,
        reason: motivo,
        actor: ctx.actor,
      });

      return {
        dry_run: false,
        confirmado: true,
        soft_delete: true,
        lancamento: formatTransactionMcp({ transaction: deleted }, todaySaoPauloISO()),
      };
    },
  },

  // 6. lancamento_restaurar
  {
    name: "lancamento_restaurar",
    description: "Restaura um lançamento excluído via soft delete.",
    requiredScope: "financeiro:escrever",
    isWrite: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        id: { type: "string" },
      },
      required: ["id"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const id = String(args.id ?? "");
      if (!isUuid(id)) throw new FinanceDomainError("validacao", "id deve ser um UUID válido.");

      const [existing] = await db
        .select()
        .from(financialTransactionsTable)
        .where(and(eq(financialTransactionsTable.id, id), eq(financialTransactionsTable.workspaceId, wsId)))
        .limit(1);
      if (!existing) throw new FinanceDomainError("nao_encontrado", `Lançamento não encontrado: ${id}`);
      if (!existing.deletedAt) throw new FinanceDomainError("conflito_estado", "Este lançamento não está excluído.");

      if (!ctx.confirmed) {
        return buildDryRunResponse(
          "lancamento_restaurar",
          `Restaurar lançamento "${existing.description}" (${formatBRL(existing.amount)}).`,
          {
            lancamento_id: existing.id,
            descricao: existing.description,
            excluido_em: formatTimestampSaoPaulo(existing.deletedAt),
            motivo_exclusao: existing.deletionReason,
          },
        );
      }

      const restored = await restoreTransaction({
        workspaceId: wsId,
        transactionId: existing.id,
        actor: ctx.actor,
      });

      return {
        dry_run: false,
        confirmado: true,
        lancamento: formatTransactionMcp({ transaction: restored }, todaySaoPauloISO()),
      };
    },
  },

  // 7. cliente_criar
  {
    name: "cliente_criar",
    description: "Cadastra um novo cliente na carteira financeira.",
    requiredScope: "clientes:escrever",
    isWrite: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        nome: { type: "string" },
        cpf_cnpj: { type: "string" },
        email: { type: "string" },
        whatsapp: { type: "string" },
        responsavel_id: { type: "string" },
        produto: { type: "string" },
        autoriza_whatsapp: { type: "boolean", default: false },
        observacoes: { type: "string" },
      },
      required: ["nome"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const nome = String(args.nome ?? "").trim();
      if (!nome) throw new FinanceDomainError("validacao", "nome é obrigatório.");
      const { projectId, projectName } = await resolveProjectId(wsId, args.produto);

      if (!ctx.confirmed) {
        return buildDryRunResponse("cliente_criar", `Cadastrar cliente "${nome}".`, {
          nome,
          cpf_cnpj: args.cpf_cnpj ?? null,
          email: args.email ?? null,
          whatsapp: args.whatsapp ?? null,
          produto: projectName,
          autoriza_whatsapp: args.autoriza_whatsapp === true,
        });
      }

      const created = await db.transaction(async (tx) => {
        const [c] = await tx
          .insert(clientsTable)
          .values({
            workspaceId: wsId,
            name: nome,
            document: args.cpf_cnpj ? String(args.cpf_cnpj).trim() : null,
            email: args.email ? String(args.email).trim() : null,
            phone: args.whatsapp ? String(args.whatsapp).trim() : null,
            responsibleUserId: isUuid(args.responsavel_id) ? args.responsavel_id : null,
            projectId,
            whatsappOptIn: args.autoriza_whatsapp === true,
            whatsappOptInAt: args.autoriza_whatsapp === true ? new Date() : null,
            notes: args.observacoes ? String(args.observacoes).trim() : null,
          })
          .returning();

        await recordFinanceAudit(tx, {
          workspaceId: wsId,
          actor: ctx.actor,
          action: "created",
          entityType: "client",
          entityId: c.id,
          paramsJson: args,
          afterJson: c as unknown as Record<string, unknown>,
        });
        return c;
      });

      return { dry_run: false, confirmado: true, cliente: created };
    },
  },

  // 8. cliente_editar
  {
    name: "cliente_editar",
    description: "Atualiza ficha cadastral de um cliente (nome, CPF/CNPJ, e-mail, WhatsApp, produto, status, autorização WhatsApp).",
    requiredScope: "clientes:escrever",
    isWrite: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        id: { type: "string" },
        nome: { type: "string" },
        cpf_cnpj: { type: "string" },
        email: { type: "string" },
        whatsapp: { type: "string" },
        responsavel_id: { type: "string" },
        produto: { type: "string" },
        status: { type: "string", enum: ["active", "inactive", "ativo", "inativo"] },
        autoriza_whatsapp: { type: "boolean" },
        observacoes: { type: "string" },
      },
      required: ["id"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const existing = await verifyClientExists(wsId, String(args.id ?? ""));
      const patch: Record<string, any> = { updatedAt: new Date() };
      const diff: Record<string, { antes: unknown; depois: unknown }> = {};

      if (args.nome !== undefined) {
        patch.name = String(args.nome).trim();
        diff.nome = { antes: existing.name, depois: patch.name };
      }
      if (args.cpf_cnpj !== undefined) {
        patch.document = args.cpf_cnpj ? String(args.cpf_cnpj).trim() : null;
        diff.cpf_cnpj = { antes: existing.document, depois: patch.document };
      }
      if (args.email !== undefined) {
        patch.email = args.email ? String(args.email).trim() : null;
        diff.email = { antes: existing.email, depois: patch.email };
      }
      if (args.whatsapp !== undefined) {
        patch.phone = args.whatsapp ? String(args.whatsapp).trim() : null;
        diff.whatsapp = { antes: existing.phone, depois: patch.phone };
      }
      if (args.responsavel_id !== undefined) {
        patch.responsibleUserId = isUuid(args.responsavel_id) ? args.responsavel_id : null;
        diff.responsavel_id = { antes: existing.responsibleUserId, depois: patch.responsibleUserId };
      }
      if (args.produto !== undefined) {
        const { projectId } = await resolveProjectId(wsId, args.produto);
        patch.projectId = projectId;
        diff.produto_id = { antes: existing.projectId, depois: projectId };
      }
      if (args.status !== undefined) {
        const s = String(args.status).toLowerCase();
        patch.status = s === "ativo" ? "active" : s === "inativo" ? "inactive" : s;
        diff.status = { antes: existing.status, depois: patch.status };
      }
      if (args.autoriza_whatsapp !== undefined) {
        patch.whatsappOptIn = Boolean(args.autoriza_whatsapp);
        patch.whatsappOptInAt = patch.whatsappOptIn ? (existing.whatsappOptInAt ?? new Date()) : null;
        diff.autoriza_whatsapp = { antes: existing.whatsappOptIn, depois: patch.whatsappOptIn };
      }
      if (args.observacoes !== undefined) {
        patch.notes = args.observacoes ? String(args.observacoes).trim() : null;
        diff.observacoes = { antes: existing.notes, depois: patch.notes };
      }

      if (!ctx.confirmed) {
        return buildDryRunResponse("cliente_editar", `Atualizar cliente "${existing.name}".`, {
          cliente_id: existing.id,
          alteracoes: diff,
        });
      }

      const updated = await db.transaction(async (tx) => {
        const [c] = await tx.update(clientsTable).set(patch).where(eq(clientsTable.id, existing.id)).returning();
        await recordFinanceAudit(tx, {
          workspaceId: wsId,
          actor: ctx.actor,
          action: "updated",
          entityType: "client",
          entityId: c.id,
          paramsJson: args,
          beforeJson: existing as unknown as Record<string, unknown>,
          afterJson: c as unknown as Record<string, unknown>,
        });
        return c;
      });

      return { dry_run: false, confirmado: true, alteracoes: diff, cliente: updated };
    },
  },

  // 9. venda_criar
  {
    name: "venda_criar",
    description:
      "Cria uma nova venda (cliente existente ou novo), configurando setup/entrada (à vista, parcelado ou marcos) e/ou mensalidade recorrente com exatamente duracao_meses cobranças geradas nas datas certas.",
    requiredScope: "clientes:escrever",
    isWrite: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        cliente_id: { type: "string" },
        novo_cliente: {
          type: "object",
          properties: {
            nome: { type: "string" },
            whatsapp: { type: "string" },
            email: { type: "string" },
            cpf_cnpj: { type: "string" },
            autoriza_whatsapp: { type: "boolean" },
          },
          required: ["nome"],
        },
        produto: { type: "string" },
        responsavel_id: { type: "string", description: "UUID do vendedor (team_members.id) opcional" },
        tipo_venda: { type: "string", enum: ["recorrente_mensal", "projeto_unico"] },
        valor_setup: { type: ["number", "string"] },
        valor_setup_centavos: { type: "integer" },
        parcelas_setup: { type: "integer", minimum: 1, maximum: 12, default: 1 },
        data_primeiro_vencimento_setup: { type: "string", description: "YYYY-MM-DD" },
        forma_setup: { type: "string", enum: ["a_vista_parcelado", "marcos"], default: "a_vista_parcelado" },
        marcos: {
          type: "array",
          items: {
            type: "object",
            properties: {
              descricao: { type: "string" },
              valor: { type: ["number", "string"] },
              valor_centavos: { type: "integer" },
              vencimento: { type: "string" },
            },
          },
        },
        valor_mensalidade: { type: ["number", "string"] },
        valor_mensalidade_centavos: { type: "integer" },
        dia_vencimento: { type: "integer", minimum: 1, maximum: 31 },
        data_inicio: { type: "string", description: "YYYY-MM-DD (padrão: hoje)" },
        duracao_meses: { type: "integer", minimum: 1, maximum: 60, default: 6 },
        gerar_cobrancas: {
          type: "boolean",
          default: true,
          description: "true (padrão) gera cobranças no Livro Caixa; false cria apenas o contrato/venda e seus itens sem gerar lançamentos (ideal para migração histórica sem duplicar mensalidades).",
        },
        gerado_ate: {
          type: "string",
          description: "Competência YYYY-MM até a qual o agendador automático NÃO deve regerar mensalidades quando gerar_cobrancas=false (padrão: último mês da agenda ou mês atual).",
        },
        observacoes: { type: "string" },
      },
      required: ["tipo_venda"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const tipoVenda = String(args.tipo_venda ?? "");
      if (!["recorrente_mensal", "projeto_unico"].includes(tipoVenda)) {
        throw new FinanceDomainError("validacao", "tipo_venda deve ser 'recorrente_mensal' ou 'projeto_unico'.");
      }

      const existingClient = args.cliente_id ? await verifyClientExists(wsId, String(args.cliente_id)) : null;
      const novoCliente = args.novo_cliente as { nome?: string; whatsapp?: string; email?: string; cpf_cnpj?: string; autoriza_whatsapp?: boolean } | undefined;
      if (!existingClient && !novoCliente?.nome?.trim()) {
        throw new FinanceDomainError("validacao", "Informe cliente_id ou novo_cliente.nome.");
      }

      const clientName = existingClient ? existingClient.name : novoCliente!.nome!.trim();
      const { projectId, projectName } = await resolveProjectId(wsId, args.produto);
      const dataInicio = args.data_inicio ? parseIsoDateToNoonUtc(args.data_inicio, "data_inicio") : parseIsoDateToNoonUtc(todaySaoPauloISO(), "data_inicio");

      // Entry / setup parcels
      const formaSetup = args.forma_setup === "marcos" ? "marcos" : "a_vista_parcelado";
      let entryParcels: Array<{ label: string; amount: number; dueDate: Date }> = [];

      if (formaSetup === "marcos" && Array.isArray(args.marcos) && args.marcos.length > 0) {
        const marcosParsed = (args.marcos as any[]).map((m, idx) => ({
          label: String(m.descricao ?? `Marco ${idx + 1}`).trim(),
          amount: parseMoneyToCents({ valor: m.valor, valor_centavos: m.valor_centavos, fieldName: `marcos[${idx}].valor` }),
          dueDate: parseIsoDateToNoonUtc(m.vencimento ?? formatDateISO(dataInicio), `marcos[${idx}].vencimento`),
        }));
        entryParcels = buildEntrySchedule({
          mode: "milestones",
          label: "Setup",
          totalAmount: marcosParsed.reduce((s, m) => s + m.amount, 0),
          installmentsCount: marcosParsed.length,
          firstDueDate: marcosParsed[0].dueDate,
          milestones: marcosParsed,
        });
      } else if (args.valor_setup !== undefined || args.valor_setup_centavos !== undefined) {
        const setupCents = parseMoneyToCents({
          valor: args.valor_setup as any,
          valor_centavos: args.valor_setup_centavos as any,
          fieldName: "valor_setup",
          allowZero: true,
        });
        if (setupCents > 0) {
          const parcelasSetup = Math.max(1, Math.min(12, Math.trunc(Number(args.parcelas_setup ?? 1) || 1)));
          const setupFirstDue = args.data_primeiro_vencimento_setup
            ? parseIsoDateToNoonUtc(args.data_primeiro_vencimento_setup, "data_primeiro_vencimento_setup")
            : dataInicio;
          entryParcels = buildEntrySchedule({
            mode: "installments",
            label: "Setup / Entrada",
            totalAmount: setupCents,
            installmentsCount: parcelasSetup,
            firstDueDate: setupFirstDue,
          });
        }
      }

      // Subscription schedule (exact duracao_meses charges!)
      let monthlySchedule: ReturnType<typeof buildRecurringSaleSchedule> = [];
      let valorMensalidadeCents = 0;
      const duracaoMeses = Math.max(1, Math.min(60, Math.trunc(Number(args.duracao_meses ?? 6) || 6)));
      const diaVencimento = args.dia_vencimento ? Math.max(1, Math.min(31, Math.trunc(Number(args.dia_vencimento)))) : dataInicio.getUTCDate();

      if (tipoVenda === "recorrente_mensal" || args.valor_mensalidade !== undefined || args.valor_mensalidade_centavos !== undefined) {
        valorMensalidadeCents = parseMoneyToCents({
          valor: args.valor_mensalidade as any,
          valor_centavos: args.valor_mensalidade_centavos as any,
          fieldName: "valor_mensalidade",
        });
        monthlySchedule = buildRecurringSaleSchedule({
          dataInicio,
          diaVencimento,
          duracaoMeses,
          valorMensalidadeCents,
        });
      }

      if (entryParcels.length === 0 && monthlySchedule.length === 0) {
        throw new FinanceDomainError("validacao", "Informe valor_setup (ou marcos) e/ou valor_mensalidade.");
      }

      const totalSetupCents = entryParcels.reduce((s, p) => s + p.amount, 0);
      const totalMensalidadesCents = monthlySchedule.reduce((s, m) => s + m.valor_centavos, 0);
      const totalContratoCents = totalSetupCents + totalMensalidadesCents;
      const gerarCobrancas = args.gerar_cobrancas !== false;
      const explicitGeradoAte =
        typeof args.gerado_ate === "string" && /^\d{4}-\d{2}$/.test(args.gerado_ate.trim())
          ? args.gerado_ate.trim()
          : null;
      const effectiveGeneratedThrough =
        explicitGeradoAte ??
        (monthlySchedule.length > 0 ? monthlySchedule[monthlySchedule.length - 1].competencia : todaySaoPauloISO().slice(0, 7));

      if (!ctx.confirmed) {
        return buildDryRunResponse(
          "venda_criar",
          gerarCobrancas
            ? `Criar venda (${tipoVenda}) para ${clientName}${projectName ? ` — ${projectName}` : ""}: total do contrato ${formatBRL(totalContratoCents)} (${entryParcels.length} parcela(s) de setup + ${monthlySchedule.length} mensalidade(s)).`
            : `Cadastrar APENAS contrato (${tipoVenda}) para ${clientName}${projectName ? ` — ${projectName}` : ""} SEM gerar cobranças (gerar_cobrancas=false, gerado_ate=${effectiveGeneratedThrough}).`,
          {
            cliente: existingClient ? { id: existingClient.id, nome: existingClient.name, novo: false } : { nome: clientName, novo: true },
            produto: projectName,
            tipo_venda: tipoVenda,
            gerar_cobrancas: gerarCobrancas,
            gerado_ate: effectiveGeneratedThrough,
            quantidade_cobrancas_a_gerar: gerarCobrancas ? entryParcels.length + monthlySchedule.length : 0,
            total_setup: moneyFields(totalSetupCents),
            total_mensalidades: moneyFields(totalMensalidadesCents),
            total_contrato: moneyFields(totalContratoCents),
            parcelas_setup: gerarCobrancas
              ? entryParcels.map((p) => ({ descricao: p.label, vencimento: formatDateISO(p.dueDate), ...moneyFields(p.amount) }))
              : [],
            mensalidades: gerarCobrancas
              ? monthlySchedule.map((m) => ({
                  parcela: `${m.parcela}/${m.total}`,
                  competencia: m.competencia,
                  vencimento: formatDateISO(m.vencimento),
                  ...moneyFields(m.valor_centavos),
                }))
              : [],
          },
          gerarCobrancas
            ? []
            : ["gerar_cobrancas=false: nenhum lançamento financeiro será criado agora. Use lancamento_criar ou importacao_lote com contrato_id/item_contrato_id para importar o histórico sem duplicação."],
        );
      }

      const result = await db.transaction(async (tx) => {
        const defaultAccountId = await resolveDefaultAccountId(tx, wsId);
        let clientId = existingClient?.id;

        if (!clientId) {
          const [createdClient] = await tx
            .insert(clientsTable)
            .values({
              workspaceId: wsId,
              name: clientName,
              phone: novoCliente?.whatsapp?.trim() || null,
              email: novoCliente?.email?.trim() || null,
              document: novoCliente?.cpf_cnpj?.trim() || null,
              whatsappOptIn: novoCliente?.autoriza_whatsapp === true,
              whatsappOptInAt: novoCliente?.autoriza_whatsapp === true ? new Date() : null,
              projectId,
            })
            .returning();
          clientId = createdClient.id;
        } else if (projectId) {
          await tx.update(clientsTable).set({ projectId, updatedAt: new Date() }).where(eq(clientsTable.id, clientId));
        }

        const title = `${clientName} — ${projectName || (tipoVenda === "recorrente_mensal" ? "Mensalidade" : "Projeto")}`;
        const [sale] = await tx
          .insert(clientSalesTable)
          .values({
            workspaceId: wsId,
            clientId,
            projectId,
            sellerId: isUuid(args.responsavel_id) ? args.responsavel_id : null,
            title,
            notes: args.observacoes ? String(args.observacoes).trim() : null,
          })
          .returning();

        const createdTransactions = [];
        const createdItems: Array<{ id: string; tipo: string; rotulo: string; gerado_ate: string | null }> = [];

        if (entryParcels.length > 0) {
          const [entryItem] = await tx
            .insert(saleItemsTable)
            .values({
              workspaceId: wsId,
              saleId: sale.id,
              kind: "project",
              label: "Setup / Entrada",
              totalAmount: totalSetupCents,
              installmentsCount: entryParcels.length,
              firstDueDate: entryParcels[0].dueDate,
              paymentMode: formaSetup === "marcos" ? "milestones" : "installments",
            })
            .returning();
          createdItems.push({ id: entryItem.id, tipo: "setup", rotulo: entryItem.label, gerado_ate: null });

          if (gerarCobrancas) {
            const insertedEntry = await tx
              .insert(financialTransactionsTable)
              .values(
                entryParcels.map((p, idx) => ({
                  workspaceId: wsId,
                  type: "inflow" as const,
                  status: "pending" as const,
                  description: `${clientName} — ${p.label}`,
                  amount: p.amount,
                  dueDate: p.dueDate,
                  accountId: defaultAccountId,
                  costType: null,
                  clientId,
                  projectId,
                  saleId: sale.id,
                  saleItemId: entryItem.id,
                  revenueType: "one_time",
                  isRecurring: false,
                  installmentNumber: idx + 1,
                  installmentsTotal: entryParcels.length,
                  installmentGroupId: entryItem.id,
                  approvalStatus: "approved",
                })),
              )
              .returning();
            createdTransactions.push(...insertedEntry);
          }
        }

        if (monthlySchedule.length > 0) {
          const firstDue = monthlySchedule[0].vencimento;
          const lastDue = monthlySchedule[monthlySchedule.length - 1].vencimento;
          const [subItem] = await tx
            .insert(saleItemsTable)
            .values({
              workspaceId: wsId,
              saleId: sale.id,
              kind: "subscription",
              label: "Mensalidade",
              startMode: "fixed_date",
              billingDay: diaVencimento,
              startDate: firstDue,
              endDate: lastDue,
              fixedAmount: valorMensalidadeCents,
              generatedThrough: effectiveGeneratedThrough,
              status: "active",
            })
            .returning();
          createdItems.push({ id: subItem.id, tipo: "mensalidade", rotulo: subItem.label, gerado_ate: subItem.generatedThrough });

          if (gerarCobrancas) {
            const insertedSubs = await tx
              .insert(financialTransactionsTable)
              .values(
                monthlySchedule.map((m) => {
                  const [y, mo] = m.competencia.split("-");
                  return {
                    workspaceId: wsId,
                    type: "inflow" as const,
                    status: "pending" as const,
                    description: `${clientName} — Mensalidade ${mo}/${y}`,
                    amount: m.valor_centavos,
                    dueDate: m.vencimento,
                    accountId: defaultAccountId,
                    costType: null,
                    clientId,
                    projectId,
                    saleId: sale.id,
                    saleItemId: subItem.id,
                    revenueType: "recurring",
                    referenceMonth: m.competencia,
                    isRecurring: true,
                    recurringInterval: "monthly",
                    installmentNumber: m.parcela,
                    installmentsTotal: m.total,
                    installmentGroupId: subItem.id,
                    approvalStatus: "approved",
                  };
                }),
              )
              .returning();
            createdTransactions.push(...insertedSubs);
          }
        }

        await recordFinanceAudit(tx, {
          workspaceId: wsId,
          actor: ctx.actor,
          action: "sale_created",
          entityType: "sale",
          entityId: sale.id,
          paramsJson: args,
          afterJson: { sale, gerarCobrancas, items: createdItems, transactionsCreated: createdTransactions.length },
        });

        return { sale, clientId, createdItems, createdTransactions };
      });

      const todayISO = todaySaoPauloISO();
      return {
        dry_run: false,
        confirmado: true,
        venda_id: result.sale.id,
        cliente_id: result.clientId,
        gerar_cobrancas: gerarCobrancas,
        itens_contrato: result.createdItems,
        total_contrato: moneyFields(totalContratoCents),
        quantidade_cobrancas_geradas: result.createdTransactions.length,
        lancamentos: result.createdTransactions.map((t) => formatTransactionMcp({ transaction: t }, todayISO)),
      };
    },
  },

  // 10. contrato_configurar
  {
    name: "contrato_configurar",
    description:
      "Configura/atualiza parâmetros de um contrato ou assinatura existente (valor mensalidade, dia de vencimento, início, término, status).",
    requiredScope: "clientes:escrever",
    isWrite: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        contrato_id: { type: "string", description: "UUID do sale_item, client_sale ou client_contract" },
        valor_mensalidade: { type: ["number", "string"] },
        valor_mensalidade_centavos: { type: "integer" },
        dia_vencimento: { type: "integer", minimum: 1, maximum: 31 },
        data_inicio: { type: "string" },
        data_termino: { type: "string" },
        status: { type: "string", enum: ["active", "paused", "cancelled"] },
      },
      required: ["contrato_id"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const cid = String(args.contrato_id ?? "");
      if (!isUuid(cid)) throw new FinanceDomainError("validacao", "contrato_id deve ser um UUID válido.");

      // Locate either sale_items (by id or saleId) or legacy client_contracts
      let [subItem] = await db
        .select()
        .from(saleItemsTable)
        .where(and(eq(saleItemsTable.workspaceId, wsId), eq(saleItemsTable.id, cid)))
        .limit(1);
      if (!subItem) {
        [subItem] = await db
          .select()
          .from(saleItemsTable)
          .where(and(eq(saleItemsTable.workspaceId, wsId), eq(saleItemsTable.saleId, cid), eq(saleItemsTable.kind, "subscription")))
          .limit(1);
      }

      const [legacyContract] = !subItem
        ? await db
            .select()
            .from(clientContractsTable)
            .where(and(eq(clientContractsTable.workspaceId, wsId), eq(clientContractsTable.id, cid)))
            .limit(1)
        : [];

      if (!subItem && !legacyContract) {
        throw new FinanceDomainError("nao_encontrado", `Contrato não encontrado: ${cid}`);
      }

      const nextAmount =
        args.valor_mensalidade !== undefined || args.valor_mensalidade_centavos !== undefined
          ? parseMoneyToCents({ valor: args.valor_mensalidade as any, valor_centavos: args.valor_mensalidade_centavos as any, fieldName: "valor_mensalidade" })
          : undefined;
      const nextDay = args.dia_vencimento !== undefined ? Math.max(1, Math.min(31, Math.trunc(Number(args.dia_vencimento)))) : undefined;
      const nextStart = args.data_inicio ? parseIsoDateToNoonUtc(args.data_inicio, "data_inicio") : undefined;
      const nextEnd = args.data_termino === null || args.data_termino === "" ? null : args.data_termino ? parseIsoDateToNoonUtc(args.data_termino, "data_termino") : undefined;

      const beforeSnapshot = subItem ?? legacyContract!;
      const previewChanges = {
        valor_mensalidade: nextAmount !== undefined ? moneyFields(nextAmount) : undefined,
        dia_vencimento: nextDay,
        data_inicio: nextStart ? formatDateISO(nextStart) : undefined,
        data_termino: nextEnd === null ? null : nextEnd ? formatDateISO(nextEnd) : undefined,
        status: args.status,
      };

      if (!ctx.confirmed) {
        return buildDryRunResponse("contrato_configurar", `Atualizar contrato ${cid}.`, {
          contrato_id: beforeSnapshot.id,
          origem: subItem ? "sale_item" : "client_contract",
          alteracoes: previewChanges,
        });
      }

      const updated = await db.transaction(async (tx) => {
        if (subItem) {
          const patch: Record<string, any> = { updatedAt: new Date() };
          if (nextAmount !== undefined) patch.fixedAmount = nextAmount;
          if (nextDay !== undefined) patch.billingDay = nextDay;
          if (nextStart !== undefined) patch.startDate = nextStart;
          if (nextEnd !== undefined) patch.endDate = nextEnd;
          if (args.status !== undefined) patch.status = String(args.status);

          const [row] = await tx.update(saleItemsTable).set(patch).where(eq(saleItemsTable.id, subItem.id)).returning();
          if (args.status !== undefined) {
            await tx.update(clientSalesTable).set({ status: String(args.status), updatedAt: new Date() }).where(eq(clientSalesTable.id, subItem.saleId));
          }
          await recordFinanceAudit(tx, {
            workspaceId: wsId,
            actor: ctx.actor,
            action: "contract_configured",
            entityType: "sale_item",
            entityId: row.id,
            paramsJson: args,
            beforeJson: subItem as unknown as Record<string, unknown>,
            afterJson: row as unknown as Record<string, unknown>,
          });
          return row;
        } else {
          const patch: Record<string, any> = { updatedAt: new Date() };
          if (nextAmount !== undefined) patch.monthlyAmount = nextAmount;
          if (nextDay !== undefined) patch.billingDay = nextDay;
          if (nextStart !== undefined) patch.contractStartDate = nextStart;
          if (nextEnd !== undefined) patch.contractEndDate = nextEnd;
          if (args.status !== undefined) patch.status = String(args.status);

          const [row] = await tx.update(clientContractsTable).set(patch).where(eq(clientContractsTable.id, legacyContract!.id)).returning();
          await recordFinanceAudit(tx, {
            workspaceId: wsId,
            actor: ctx.actor,
            action: "contract_configured",
            entityType: "client_contract",
            entityId: row.id,
            paramsJson: args,
            beforeJson: legacyContract as unknown as Record<string, unknown>,
            afterJson: row as unknown as Record<string, unknown>,
          });
          return row;
        }
      });

      return { dry_run: false, confirmado: true, contrato: updated };
    },
  },

  // 11. contrato_regenerar_cobrancas
  {
    name: "contrato_regenerar_cobrancas",
    description:
      "Regenera cobranças PENDENTES futuras de uma assinatura sem NUNCA apagar nem alterar lançamentos liquidados. Exige confirmado=true E confirmacao_reforcada=true.",
    requiredScope: "financeiro:escrever",
    isWrite: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        contrato_id: { type: "string" },
        duracao_meses: { type: "integer", minimum: 1, maximum: 60, default: 6 },
        confirmacao_reforcada: {
          type: "boolean",
          default: false,
          description: "Trava extra obrigatória para regenerar cobranças pendentes.",
        },
      },
      required: ["contrato_id"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const cid = String(args.contrato_id ?? "");
      if (!isUuid(cid)) throw new FinanceDomainError("validacao", "contrato_id deve ser um UUID válido.");

      let [subItem] = await db
        .select()
        .from(saleItemsTable)
        .where(and(eq(saleItemsTable.workspaceId, wsId), eq(saleItemsTable.id, cid), eq(saleItemsTable.kind, "subscription")))
        .limit(1);
      if (!subItem) {
        [subItem] = await db
          .select()
          .from(saleItemsTable)
          .where(and(eq(saleItemsTable.workspaceId, wsId), eq(saleItemsTable.saleId, cid), eq(saleItemsTable.kind, "subscription")))
          .limit(1);
      }
      if (!subItem) throw new FinanceDomainError("nao_encontrado", "Assinatura/contrato recorrente não encontrado.");

      const [sale] = await db.select().from(clientSalesTable).where(eq(clientSalesTable.id, subItem.saleId)).limit(1);
      const client = sale ? await verifyClientExists(wsId, sale.clientId) : null;
      if (!sale || !client) throw new FinanceDomainError("nao_encontrado", "Venda/cliente do contrato não encontrados.");

      const existingTxs = await db
        .select()
        .from(financialTransactionsTable)
        .where(and(eq(financialTransactionsTable.saleItemId, subItem.id), isNull(financialTransactionsTable.deletedAt)));

      const paidTxs = existingTxs.filter((t) => t.status === "paid");
      const paidMonths = new Set(paidTxs.map((t) => t.referenceMonth ?? formatDateISO(t.dueDate)?.slice(0, 7)).filter(Boolean));
      const pendingToReplace = existingTxs.filter((t) => t.status === "pending");

      const duracao = Math.max(1, Math.min(60, Math.trunc(Number(args.duracao_meses ?? 6) || 6)));
      const monthlyAmount = subItem.fixedAmount ?? paidTxs[0]?.amount ?? pendingToReplace[0]?.amount ?? 0;
      if (monthlyAmount <= 0) {
        throw new FinanceDomainError("validacao", "Configure valor_mensalidade no contrato antes de regenerar cobranças.");
      }

      const startDate = subItem.startDate ? new Date(subItem.startDate) : parseIsoDateToNoonUtc(todaySaoPauloISO());
      const schedule = buildRecurringSaleSchedule({
        dataInicio: startDate,
        diaVencimento: subItem.billingDay,
        duracaoMeses: duracao,
        valorMensalidadeCents: monthlyAmount,
      }).filter((m) => !paidMonths.has(m.competencia)); // NEVER recreate already-paid months!

      if (!ctx.confirmed || args.confirmacao_reforcada !== true) {
        return buildDryRunResponse(
          "contrato_regenerar_cobrancas",
          `Regenerar cobranças pendentes de "${sale.title}": substituir ${pendingToReplace.length} pendente(s) por ${schedule.length} nova(s), preservando ${paidTxs.length} liquidada(s).`,
          {
            contrato_id: subItem.id,
            preservados_liquidados: paidTxs.map((t) => ({ id: t.id, descricao: t.description, vencimento: formatDateISO(t.dueDate), ...moneyFields(t.amount) })),
            pendentes_a_soft_deletar: pendingToReplace.map((t) => ({ id: t.id, descricao: t.description, vencimento: formatDateISO(t.dueDate), ...moneyFields(t.amount) })),
            novas_cobrancas_a_criar: schedule.map((m) => ({ competencia: m.competencia, vencimento: formatDateISO(m.vencimento), ...moneyFields(m.valor_centavos) })),
          },
          ["Exige confirmado=true E confirmacao_reforcada=true. Lançamentos liquidados NUNCA são apagados ou alterados."],
        );
      }

      const result = await db.transaction(async (tx) => {
        const defaultAccountId = await resolveDefaultAccountId(tx, wsId);
        for (const p of pendingToReplace) {
          await softDeleteTransactionInTx(tx, {
            workspaceId: wsId,
            transactionId: p.id,
            reason: `Regeneração de cobranças do contrato ${subItem!.id}`,
            actor: ctx.actor,
          });
        }

        const inserted = schedule.length
          ? await tx
              .insert(financialTransactionsTable)
              .values(
                schedule.map((m) => {
                  const [y, mo] = m.competencia.split("-");
                  return {
                    workspaceId: wsId,
                    type: "inflow" as const,
                    status: "pending" as const,
                    description: `${client.name} — ${subItem!.label} ${mo}/${y}`,
                    amount: m.valor_centavos,
                    dueDate: m.vencimento,
                    accountId: defaultAccountId,
                    costType: null,
                    clientId: client.id,
                    projectId: sale.projectId,
                    saleId: sale.id,
                    saleItemId: subItem!.id,
                    revenueType: "recurring",
                    referenceMonth: m.competencia,
                    isRecurring: true,
                    recurringInterval: "monthly",
                    approvalStatus: "approved",
                  };
                }),
              )
              .returning()
          : [];

        if (schedule.length > 0) {
          await tx
            .update(saleItemsTable)
            .set({ generatedThrough: schedule[schedule.length - 1].competencia, updatedAt: new Date() })
            .where(eq(saleItemsTable.id, subItem!.id));
        }

        await recordFinanceAudit(tx, {
          workspaceId: wsId,
          actor: ctx.actor,
          action: "contract_charges_regenerated",
          entityType: "sale_item",
          entityId: subItem!.id,
          paramsJson: args,
          afterJson: {
            softDeletedPending: pendingToReplace.length,
            preservedPaid: paidTxs.length,
            createdCount: inserted.length,
          },
        });

        return inserted;
      });

      return {
        dry_run: false,
        confirmado: true,
        preservados_liquidados: paidTxs.length,
        substituidos_pendentes: pendingToReplace.length,
        criados: result.length,
      };
    },
  },

  // 12. cobranca_enviar_whatsapp
  {
    name: "cobranca_enviar_whatsapp",
    description:
      "Envia cobrança via WhatsApp oficial (Baileys + Pix) ou retorna link wa.me pronto. Respeita autorização do cliente, régua pausada e exige confirmado=true.",
    requiredScope: "cobranca:enviar",
    isWrite: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        lancamento_id: { type: "string" },
        cliente_id: { type: "string" },
        modelo: { type: "string" },
        mensagem: { type: "string", description: "Mensagem customizada opcional" },
      },
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      let txRow: typeof financialTransactionsTable.$inferSelect | undefined;

      if (args.lancamento_id) {
        if (!isUuid(args.lancamento_id)) throw new FinanceDomainError("validacao", "lancamento_id inválido.");
        [txRow] = await db
          .select()
          .from(financialTransactionsTable)
          .where(and(eq(financialTransactionsTable.id, args.lancamento_id), eq(financialTransactionsTable.workspaceId, wsId), isNull(financialTransactionsTable.deletedAt)))
          .limit(1);
      } else if (args.cliente_id) {
        const client = await verifyClientExists(wsId, String(args.cliente_id));
        const pending = await db
          .select()
          .from(financialTransactionsTable)
          .where(
            and(
              eq(financialTransactionsTable.workspaceId, wsId),
              eq(financialTransactionsTable.clientId, client.id),
              eq(financialTransactionsTable.type, "inflow"),
              eq(financialTransactionsTable.status, "pending"),
              isNull(financialTransactionsTable.deletedAt),
            ),
          );
        txRow = pending.sort((a, b) => new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime())[0];
      } else {
        throw new FinanceDomainError("validacao", "Informe lancamento_id ou cliente_id.");
      }

      if (!txRow) throw new FinanceDomainError("nao_encontrado", "Nenhuma parcela pendente encontrada para cobrança.");
      if (txRow.type !== "inflow" || txRow.status !== "pending") {
        throw new FinanceDomainError("conflito_estado", "Somente recebíveis pendentes podem ser cobrados.");
      }
      if (txRow.pauseBilling) {
        throw new FinanceDomainError("conflito_estado", "Régua de cobrança está pausada para este lançamento.", { lancamento_id: txRow.id });
      }
      if (!txRow.clientId) throw new FinanceDomainError("validacao", "Lançamento sem cliente vinculado.");

      const client = await verifyClientExists(wsId, txRow.clientId);
      if (client.status !== "active") throw new FinanceDomainError("conflito_estado", "Cliente inativo.");
      if (!client.whatsappOptIn) {
        throw new FinanceDomainError("sem_permissao", "Cliente não autorizou cobranças via WhatsApp (whatsappOptIn=false).");
      }
      const phoneNorm = normalizeWhatsAppPhone(client.phone);
      const phoneCanon = phoneNorm ? canonicalBrazilianPhone(phoneNorm) || phoneNorm : null;
      if (!phoneCanon) throw new FinanceDomainError("validacao", "Cliente sem número de WhatsApp válido.");

      const [waSettings] = await db.select().from(whatsappSettingsTable).where(eq(whatsappSettingsTable.workspaceId, wsId)).limit(1);
      const composed = composeBilling("manual_billing", txRow, client, waSettings ?? ({} as any));
      const previewText = args.mensagem ? String(args.mensagem).trim() : composed.text;
      const waLink = `https://wa.me/${phoneCanon.replace(/\D/g, "")}?text=${encodeURIComponent(previewText)}`;

      if (!ctx.confirmed) {
        return buildDryRunResponse(
          "cobranca_enviar_whatsapp",
          `Enviar cobrança WhatsApp para ${client.name} (${phoneCanon}) referente a "${txRow.description}" (${formatBRL(txRow.amount)}).`,
          {
            lancamento_id: txRow.id,
            cliente: { id: client.id, nome: client.name, whatsapp: phoneCanon },
            valor: moneyFields(txRow.amount),
            vencimento: formatDateISO(txRow.dueDate),
            mensagem_previa: previewText,
            link_wa_me: waLink,
          },
        );
      }

      const waStatus = await getWhatsAppStatus(wsId);
      let dispatchResult: Record<string, unknown>;
      if (args.mensagem && waStatus.status === "connected") {
        const sent = await sendManualTextMessage(wsId, phoneCanon, previewText);
        dispatchResult = { canal: "whatsapp_empresa", enviado: true, wa_message_id: sent.waMessageId };
      } else if (!args.mensagem && waStatus.status === "connected") {
        const enq = await enqueueManualBilling(wsId, txRow.id);
        if (!enq.ok) throw new FinanceDomainError("conflito_estado", enq.reason || "Não foi possível enfileirar cobrança.");
        dispatchResult = { canal: "whatsapp_empresa", enviado: true, status: enq.message?.status ?? "queued", message_id: enq.message?.id ?? null };
      } else {
        dispatchResult = {
          canal: "link_wa_me",
          enviado: false,
          motivo: "Sessão WhatsApp da empresa não está conectada no momento; use o link wa.me pronto.",
          link_wa_me: waLink,
        };
      }

      await recordFinanceAudit(db, {
        workspaceId: wsId,
        actor: ctx.actor,
        action: "billing_sent_whatsapp",
        entityType: "transaction",
        entityId: txRow.id,
        transactionId: txRow.id,
        paramsJson: { cliente_id: client.id, lancamento_id: txRow.id },
        afterJson: dispatchResult,
      });

      return {
        dry_run: false,
        confirmado: true,
        link_wa_me: waLink,
        ...dispatchResult,
      };
    },
  },

  // 13. conta_bancaria_criar
  {
    name: "conta_bancaria_criar",
    description: "Cria uma nova conta bancária (corrente PJ, pagamentos/Pix, carteira digital, caixa físico).",
    requiredScope: "financeiro:escrever",
    isWrite: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        nome: { type: "string" },
        tipo: { type: "string", enum: ["corrente_pj", "pagamentos_pix", "carteira_digital", "caixa_fisico"] },
        saldo_inicial: { type: ["number", "string"], default: 0 },
        saldo_inicial_centavos: { type: "integer" },
        principal: { type: "boolean", default: false },
        cor: { type: "string", default: "#7C5AC2" },
      },
      required: ["nome"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const nome = String(args.nome ?? "").trim();
      if (!nome) throw new FinanceDomainError("validacao", "nome é obrigatório.");
      const dbType = normalizeAccountTypeToDb(args.tipo as string | undefined);
      const saldoCents =
        args.saldo_inicial !== undefined || args.saldo_inicial_centavos !== undefined
          ? parseMoneyToCents({
              valor: args.saldo_inicial as any,
              valor_centavos: args.saldo_inicial_centavos as any,
              fieldName: "saldo_inicial",
              allowZero: true,
            })
          : 0;

      if (!ctx.confirmed) {
        return buildDryRunResponse("conta_bancaria_criar", `Criar conta bancária "${nome}" com saldo inicial ${formatBRL(saldoCents)}.`, {
          nome,
          tipo: args.tipo ?? "corrente_pj",
          saldo_inicial: moneyFields(saldoCents),
          principal: Boolean(args.principal),
        });
      }

      const acc = await db.transaction(async (tx) => {
        if (args.principal === true) {
          await tx.update(financialAccountsTable).set({ isDefault: false, updatedAt: new Date() }).where(eq(financialAccountsTable.workspaceId, wsId));
        }
        const [created] = await tx
          .insert(financialAccountsTable)
          .values({
            workspaceId: wsId,
            name: nome,
            type: dbType,
            color: String(args.cor ?? "#7C5AC2"),
            initialBalance: saldoCents,
            currentBalance: saldoCents,
            isDefault: Boolean(args.principal),
          })
          .returning();

        await recordFinanceAudit(tx, {
          workspaceId: wsId,
          actor: ctx.actor,
          action: "created",
          entityType: "account",
          entityId: created.id,
          paramsJson: args,
          afterJson: created as unknown as Record<string, unknown>,
        });
        return created;
      });

      return { dry_run: false, confirmado: true, conta: formatAccountMcp(acc) };
    },
  },

  // 14. conta_bancaria_editar
  {
    name: "conta_bancaria_editar",
    description:
      "Edita uma conta bancária existente (nome, tipo, saldo inicial, saldo atual conciliado com auditoria, principal).",
    requiredScope: "financeiro:escrever",
    isWrite: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        id: { type: "string" },
        nome: { type: "string" },
        tipo: { type: "string" },
        saldo_inicial: { type: ["number", "string"] },
        saldo_inicial_centavos: { type: "integer" },
        saldo_atual: { type: ["number", "string"], description: "Ajuste direto/conciliação do saldo atual da conta em reais (registrado em auditoria)." },
        saldo_atual_centavos: { type: "integer", description: "Alternativa exata em centavos para saldo_atual." },
        motivo: { type: "string", description: "Motivo da conciliação/ajuste de saldo." },
        principal: { type: "boolean" },
        cor: { type: "string" },
      },
      required: ["id"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const existing = await verifyAccountExists(wsId, String(args.id ?? ""));
      const patch: Record<string, any> = { updatedAt: new Date() };
      if (args.nome !== undefined) patch.name = String(args.nome).trim();
      if (args.tipo !== undefined) patch.type = normalizeAccountTypeToDb(String(args.tipo));
      if (args.cor !== undefined) patch.color = String(args.cor);
      if (args.principal !== undefined) patch.isDefault = Boolean(args.principal);
      if (args.saldo_inicial !== undefined || args.saldo_inicial_centavos !== undefined) {
        const nextInit = parseMoneyToCents({
          valor: args.saldo_inicial as any,
          valor_centavos: args.saldo_inicial_centavos as any,
          fieldName: "saldo_inicial",
          allowZero: true,
        });
        patch.initialBalance = nextInit;
        patch.currentBalance = existing.currentBalance + (nextInit - existing.initialBalance);
      }
      if (args.saldo_atual !== undefined || args.saldo_atual_centavos !== undefined) {
        const nextCurrent = parseMoneyToCents({
          valor: args.saldo_atual as any,
          valor_centavos: args.saldo_atual_centavos as any,
          fieldName: "saldo_atual",
          allowZero: true,
        });
        patch.currentBalance = nextCurrent;
      }

      if (!ctx.confirmed) {
        return buildDryRunResponse("conta_bancaria_editar", `Editar conta "${existing.name}".`, {
          conta_id: existing.id,
          saldo_atual_antes: moneyFields(existing.currentBalance),
          saldo_atual_depois: moneyFields(patch.currentBalance ?? existing.currentBalance),
          motivo: args.motivo ?? null,
          alteracoes: patch,
        });
      }

      const updated = await db.transaction(async (tx) => {
        if (patch.isDefault === true) {
          await tx.update(financialAccountsTable).set({ isDefault: false, updatedAt: new Date() }).where(eq(financialAccountsTable.workspaceId, wsId));
        }
        const [acc] = await tx.update(financialAccountsTable).set(patch).where(eq(financialAccountsTable.id, existing.id)).returning();
        await recordFinanceAudit(tx, {
          workspaceId: wsId,
          actor: ctx.actor,
          action: "updated",
          entityType: "account",
          entityId: acc.id,
          paramsJson: args,
          beforeJson: existing as unknown as Record<string, unknown>,
          afterJson: acc as unknown as Record<string, unknown>,
        });
        return acc;
      });

      return { dry_run: false, confirmado: true, conta: formatAccountMcp(updated) };
    },
  },

  // 15. reserva_ajustar_meta
  {
    name: "reserva_ajustar_meta",
    description: "Ajusta a meta da Reserva de Emergência (nunca reseta a base).",
    requiredScope: "financeiro:escrever",
    isWrite: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        valor_meta: { type: ["number", "string"] },
        valor_meta_centavos: { type: "integer" },
      },
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const metaCents = parseMoneyToCents({
        valor: args.valor_meta as any,
        valor_centavos: args.valor_meta_centavos as any,
        fieldName: "valor_meta",
        allowZero: true,
      });

      const [existing] = await db.select().from(financialSettingsTable).where(eq(financialSettingsTable.workspaceId, wsId)).limit(1);
      const oldMeta = existing?.emergencyReserveTarget ?? 5000000;

      if (!ctx.confirmed) {
        return buildDryRunResponse("reserva_ajustar_meta", `Alterar meta de reserva de ${formatBRL(oldMeta)} para ${formatBRL(metaCents)}.`, {
          meta_anterior: moneyFields(oldMeta),
          meta_nova: moneyFields(metaCents),
        });
      }

      const saved = await db.transaction(async (tx) => {
        const [row] = existing
          ? await tx
              .update(financialSettingsTable)
              .set({ emergencyReserveTarget: metaCents, updatedAt: new Date() })
              .where(eq(financialSettingsTable.id, existing.id))
              .returning()
          : await tx
              .insert(financialSettingsTable)
              .values({ workspaceId: wsId, emergencyReserveTarget: metaCents, taxRatePercent: 600 })
              .returning();

        await recordFinanceAudit(tx, {
          workspaceId: wsId,
          actor: ctx.actor,
          action: "reserve_target_updated",
          entityType: "settings",
          entityId: row.id,
          paramsJson: args,
          beforeJson: { emergencyReserveTarget: oldMeta },
          afterJson: { emergencyReserveTarget: metaCents },
        });
        return row;
      });

      return { dry_run: false, confirmado: true, meta_reserva: moneyFields(saved.emergencyReserveTarget) };
    },
  },

  // 16. reembolso_solicitar
  {
    name: "reembolso_solicitar",
    description: "Cria uma solicitação de reembolso (saída pendente vinculada ao sócio).",
    requiredScope: "financeiro:escrever",
    isWrite: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        socio_id: { type: "string" },
        descricao: { type: "string" },
        valor: { type: ["number", "string"] },
        valor_centavos: { type: "integer" },
        vencimento: { type: "string" },
        projeto: { type: "string" },
        observacao: { type: "string" },
      },
      required: ["socio_id", "descricao", "vencimento"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const partner = await resolvePartnerId(wsId, args.socio_id);
      if (!partner) throw new FinanceDomainError("validacao", "socio_id é obrigatório (UUID, nome ou e-mail — consulte socios_listar).");
      const description = String(args.descricao ?? "").trim();
      if (!description) throw new FinanceDomainError("validacao", "descricao é obrigatória.");
      const amountCents = parseMoneyToCents({ valor: args.valor as any, valor_centavos: args.valor_centavos as any });
      const dueDate = parseIsoDateToNoonUtc(args.vencimento, "vencimento");
      const { projectId } = await resolveProjectId(wsId, args.projeto);

      const [rule] = await db.select().from(financialApprovalRulesTable).where(eq(financialApprovalRulesTable.workspaceId, wsId)).limit(1);
      const maxAuto = rule?.maxAutoApprovalAmount ?? 50000;
      const needsApproval = amountCents > maxAuto;

      if (!ctx.confirmed) {
        return buildDryRunResponse(
          "reembolso_solicitar",
          `Solicitar reembolso de ${formatBRL(amountCents)} para ${partner.name} (${description}).`,
          {
            socio: { id: partner.id, nome: partner.name },
            descricao: description,
            valor: moneyFields(amountCents),
            vencimento: formatDateISO(dueDate),
            exige_alcada: needsApproval,
          },
        );
      }

      const row = await db.transaction(async (tx) => {
        const accountId = await resolveDefaultAccountId(tx, wsId);
        const [created] = await tx
          .insert(financialTransactionsTable)
          .values({
            workspaceId: wsId,
            type: "outflow",
            status: "pending",
            description: `Reembolso: ${description}`,
            amount: amountCents,
            dueDate,
            accountId,
            partnerId: partner.id,
            projectId,
            costType: "fixed_operating",
            notes: args.observacao ? String(args.observacao).trim() : null,
            isReimbursement: true,
            reimbursementStatus: "pending",
            approvalStatus: needsApproval ? "pending_approval" : "approved",
          })
          .returning();

        await recordFinanceAudit(tx, {
          workspaceId: wsId,
          actor: ctx.actor,
          action: "reimbursement_requested",
          entityType: "transaction",
          entityId: created.id,
          transactionId: created.id,
          paramsJson: args,
          afterJson: created as unknown as Record<string, unknown>,
        });
        return created;
      });

      return { dry_run: false, confirmado: true, lancamento: formatTransactionMcp({ transaction: row, partnerName: partner.name }, todaySaoPauloISO()) };
    },
  },

  // 17. alcada_aprovar
  {
    name: "alcada_aprovar",
    description: "Aprova uma despesa pendente de alçada, respeitando o papel do sócio aprovador e o teto exclusivo do CEO.",
    requiredScope: "financeiro:escrever",
    isWrite: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        lancamento_id: { type: "string" },
      },
      required: ["lancamento_id"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const id = String(args.lancamento_id ?? "");
      if (!isUuid(id)) throw new FinanceDomainError("validacao", "lancamento_id deve ser um UUID válido.");

      const role = ctx.principal.userRole;
      if (!role || !["owner", "admin", "ceo", "cto"].includes(role)) {
        throw new FinanceDomainError("sem_permissao", "A chave MCP precisa estar vinculada a um sócio (CEO/CTO/Owner) para aprovar alçadas.");
      }

      const [existing] = await db
        .select()
        .from(financialTransactionsTable)
        .where(and(eq(financialTransactionsTable.id, id), eq(financialTransactionsTable.workspaceId, wsId), isNull(financialTransactionsTable.deletedAt)))
        .limit(1);
      if (!existing) throw new FinanceDomainError("nao_encontrado", "Lançamento não encontrado.");
      if (existing.approvalStatus !== "pending_approval") {
        throw new FinanceDomainError("conflito_estado", `Lançamento não está aguardando aprovação (status atual: ${existing.approvalStatus}).`);
      }

      const [rule] = await db.select().from(financialApprovalRulesTable).where(eq(financialApprovalRulesTable.workspaceId, wsId)).limit(1);
      const ceoThreshold = rule?.ceoThresholdAmount ?? 300000;
      if (existing.amount > ceoThreshold && role !== "ceo" && role !== "owner") {
        throw new FinanceDomainError(
          "alcada_necessaria",
          `Despesas acima de ${formatBRL(ceoThreshold)} exigem aprovação exclusiva do CEO.`,
        );
      }

      if (!ctx.confirmed) {
        return buildDryRunResponse("alcada_aprovar", `Aprovar alçada da despesa "${existing.description}" (${formatBRL(existing.amount)}).`, {
          lancamento_id: existing.id,
          descricao: existing.description,
          valor: moneyFields(existing.amount),
          aprovador_papel: role,
        });
      }

      const approved = await db.transaction(async (tx) => {
        const [row] = await tx
          .update(financialTransactionsTable)
          .set({
            approvalStatus: "approved",
            approvedBy: ctx.principal.userId,
            approvedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(financialTransactionsTable.id, existing.id))
          .returning();

        await recordFinanceAudit(tx, {
          workspaceId: wsId,
          actor: ctx.actor,
          action: "approved",
          entityType: "transaction",
          entityId: row.id,
          transactionId: row.id,
          paramsJson: args,
          beforeJson: { approvalStatus: existing.approvalStatus },
          afterJson: { approvalStatus: row.approvalStatus, approvedBy: row.approvedBy },
        });
        return row;
      });

      return { dry_run: false, confirmado: true, lancamento: formatTransactionMcp({ transaction: approved }, todaySaoPauloISO()) };
    },
  },

  // 18. alcada_rejeitar
  {
    name: "alcada_rejeitar",
    description: "Rejeita uma despesa pendente de alçada com motivo obrigatório.",
    requiredScope: "financeiro:escrever",
    isWrite: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        lancamento_id: { type: "string" },
        motivo: { type: "string" },
      },
      required: ["lancamento_id", "motivo"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const id = String(args.lancamento_id ?? "");
      const motivo = String(args.motivo ?? "").trim();
      if (!isUuid(id)) throw new FinanceDomainError("validacao", "lancamento_id inválido.");
      if (motivo.length < 3) throw new FinanceDomainError("validacao", "motivo é obrigatório (mínimo 3 caracteres).");

      const role = ctx.principal.userRole;
      if (!role || !["owner", "admin", "ceo", "cto"].includes(role)) {
        throw new FinanceDomainError("sem_permissao", "Apenas sócios/administradores podem rejeitar alçadas.");
      }

      const [existing] = await db
        .select()
        .from(financialTransactionsTable)
        .where(and(eq(financialTransactionsTable.id, id), eq(financialTransactionsTable.workspaceId, wsId), isNull(financialTransactionsTable.deletedAt)))
        .limit(1);
      if (!existing) throw new FinanceDomainError("nao_encontrado", "Lançamento não encontrado.");
      if (existing.approvalStatus !== "pending_approval") {
        throw new FinanceDomainError("conflito_estado", `Lançamento não está aguardando aprovação (${existing.approvalStatus}).`);
      }

      if (!ctx.confirmed) {
        return buildDryRunResponse("alcada_rejeitar", `Rejeitar despesa "${existing.description}" (${formatBRL(existing.amount)}). Motivo: ${motivo}.`, {
          lancamento_id: existing.id,
          motivo,
        });
      }

      const rejected = await db.transaction(async (tx) => {
        const [row] = await tx
          .update(financialTransactionsTable)
          .set({ approvalStatus: "rejected", rejectionReason: motivo, updatedAt: new Date() })
          .where(eq(financialTransactionsTable.id, existing.id))
          .returning();

        await recordFinanceAudit(tx, {
          workspaceId: wsId,
          actor: ctx.actor,
          action: "rejected",
          entityType: "transaction",
          entityId: row.id,
          transactionId: row.id,
          paramsJson: args,
          beforeJson: { approvalStatus: existing.approvalStatus },
          afterJson: { approvalStatus: "rejected", rejectionReason: motivo },
        });
        return row;
      });

      return { dry_run: false, confirmado: true, lancamento: formatTransactionMcp({ transaction: rejected }, todaySaoPauloISO()) };
    },
  },

  // 19. colaborador_criar
  {
    name: "colaborador_criar",
    description: "Cadastra um novo colaborador no módulo Equipe & Metas.",
    requiredScope: "financeiro:escrever",
    isWrite: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        nome: { type: "string" },
        email: { type: "string" },
        telefone: { type: "string" },
        cargo: { type: "string", enum: ["vendedor", "hunter", "pos_venda", "personnalite", "custom"], default: "vendedor" },
        titulo_cargo: { type: "string" },
        salario_base: { type: ["number", "string"], default: 0 },
        salario_base_centavos: { type: "integer" },
        tipo_comissao: { type: "string", enum: ["first_installment", "project_percentage", "both", "none"], default: "first_installment" },
        percentual_projeto: { type: "integer", default: 0, description: "Em basis points (2500 = 25%)" },
        meta_clientes: { type: "integer", default: 4 },
        bonus_meta: { type: ["number", "string"], default: 800 },
        chave_pix: { type: "string" },
      },
      required: ["nome"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const nome = String(args.nome ?? "").trim();
      if (!nome) throw new FinanceDomainError("validacao", "nome é obrigatório.");
      const baseSalaryCents =
        args.salario_base !== undefined || args.salario_base_centavos !== undefined
          ? parseMoneyToCents({ valor: args.salario_base as any, valor_centavos: args.salario_base_centavos as any, fieldName: "salario_base", allowZero: true })
          : 0;
      const bonusCents =
        args.bonus_meta !== undefined
          ? parseMoneyToCents({ valor: args.bonus_meta as any, fieldName: "bonus_meta", allowZero: true })
          : 80000;

      if (!ctx.confirmed) {
        return buildDryRunResponse("colaborador_criar", `Cadastrar colaborador "${nome}" (${args.cargo ?? "vendedor"}).`, {
          nome,
          cargo: args.cargo ?? "vendedor",
          salario_base: moneyFields(baseSalaryCents),
          bonus_meta: moneyFields(bonusCents),
        });
      }

      const [member] = await db
        .insert(teamMembersTable)
        .values({
          workspaceId: wsId,
          name: nome,
          email: args.email ? String(args.email).trim() : null,
          phone: args.telefone ? String(args.telefone).trim() : null,
          role: String(args.cargo ?? "vendedor"),
          roleTitle: String(args.titulo_cargo ?? "Vendedor"),
          baseSalary: baseSalaryCents,
          commissionType: String(args.tipo_comissao ?? "first_installment"),
          projectPercentage: Number(args.percentual_projeto ?? 0) || 0,
          targetClients: Number(args.meta_clientes ?? 4) || 4,
          targetBonus: bonusCents,
          pixKey: args.chave_pix ? String(args.chave_pix).trim() : null,
        })
        .returning();

      await recordFinanceAudit(db, {
        workspaceId: wsId,
        actor: ctx.actor,
        action: "created",
        entityType: "team_member",
        entityId: member.id,
        paramsJson: args,
        afterJson: member as unknown as Record<string, unknown>,
      });

      return { dry_run: false, confirmado: true, colaborador: member };
    },
  },

  // 20. colaborador_editar
  {
    name: "colaborador_editar",
    description: "Atualiza dados de um colaborador existente.",
    requiredScope: "financeiro:escrever",
    isWrite: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        id: { type: "string" },
        nome: { type: "string" },
        email: { type: "string" },
        telefone: { type: "string" },
        cargo: { type: "string" },
        titulo_cargo: { type: "string" },
        salario_base: { type: ["number", "string"] },
        salario_base_centavos: { type: "integer" },
        meta_clientes: { type: "integer" },
        bonus_meta: { type: ["number", "string"] },
        chave_pix: { type: "string" },
        status: { type: "string", enum: ["active", "inactive"] },
      },
      required: ["id"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const id = String(args.id ?? "");
      if (!isUuid(id)) throw new FinanceDomainError("validacao", "id inválido.");

      const [existing] = await db
        .select()
        .from(teamMembersTable)
        .where(and(eq(teamMembersTable.id, id), eq(teamMembersTable.workspaceId, wsId)))
        .limit(1);
      if (!existing) throw new FinanceDomainError("nao_encontrado", "Colaborador não encontrado.");

      const patch: Record<string, any> = { updatedAt: new Date() };
      if (args.nome !== undefined) patch.name = String(args.nome).trim();
      if (args.email !== undefined) patch.email = args.email ? String(args.email).trim() : null;
      if (args.telefone !== undefined) patch.phone = args.telefone ? String(args.telefone).trim() : null;
      if (args.cargo !== undefined) patch.role = String(args.cargo);
      if (args.titulo_cargo !== undefined) patch.roleTitle = String(args.titulo_cargo);
      if (args.salario_base !== undefined || args.salario_base_centavos !== undefined) {
        patch.baseSalary = parseMoneyToCents({ valor: args.salario_base as any, valor_centavos: args.salario_base_centavos as any, allowZero: true });
      }
      if (args.meta_clientes !== undefined) patch.targetClients = Number(args.meta_clientes);
      if (args.bonus_meta !== undefined) patch.targetBonus = parseMoneyToCents({ valor: args.bonus_meta as any, allowZero: true });
      if (args.chave_pix !== undefined) patch.pixKey = args.chave_pix ? String(args.chave_pix).trim() : null;
      if (args.status !== undefined) patch.status = String(args.status);

      if (!ctx.confirmed) {
        return buildDryRunResponse("colaborador_editar", `Editar colaborador "${existing.name}".`, {
          colaborador_id: existing.id,
          alteracoes: patch,
        });
      }

      const [updated] = await db.update(teamMembersTable).set(patch).where(eq(teamMembersTable.id, existing.id)).returning();
      await recordFinanceAudit(db, {
        workspaceId: wsId,
        actor: ctx.actor,
        action: "updated",
        entityType: "team_member",
        entityId: updated.id,
        paramsJson: args,
        beforeJson: existing as unknown as Record<string, unknown>,
        afterJson: updated as unknown as Record<string, unknown>,
      });

      return { dry_run: false, confirmado: true, colaborador: updated };
    },
  },

  // 21. folha_gerar_lancamentos
  {
    name: "folha_gerar_lancamentos",
    description:
      "Gera os lançamentos de saída da folha de pagamento para a competência (YYYY-MM) com prévia completa por colaborador antes de gravar.",
    requiredScope: "financeiro:escrever",
    isWrite: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        competencia: { type: "string", description: "YYYY-MM" },
        data_vencimento: { type: "string", description: "YYYY-MM-DD (padrão: dia 05 do mês seguinte)" },
      },
      required: ["competencia"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const period = parseMonthParam(String(args.competencia ?? ""));
      const startDate = new Date(Date.UTC(period.year, period.month - 1, 1, 0, 0, 0));
      const endDate = new Date(Date.UTC(period.year, period.month, 0, 23, 59, 59));
      const dueDate = args.data_vencimento
        ? parseIsoDateToNoonUtc(args.data_vencimento, "data_vencimento")
        : new Date(Date.UTC(period.year, period.month, 5, 12, 0, 0));

      const [members, sales, existingTxs] = await Promise.all([
        db.select().from(teamMembersTable).where(and(eq(teamMembersTable.workspaceId, wsId), eq(teamMembersTable.status, "active"))),
        db.select().from(clientSalesTable).where(and(eq(clientSalesTable.workspaceId, wsId), gte(clientSalesTable.createdAt, startDate), lte(clientSalesTable.createdAt, endDate))),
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
      const items = saleIds.length ? await db.select().from(saleItemsTable).where(inArray(saleItemsTable.saleId, saleIds)) : [];

      const toGenerate: Array<{ member: typeof teamMembersTable.$inferSelect; total: number; desc: string; notes: string; costType: string }> = [];
      for (const member of members) {
        if (existingTxs.some((t) => t.teamMemberId === member.id)) continue;
        const mSales = sales.filter((s) => s.sellerId === member.id);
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
        const target = member.targetClients || 4;
        const bonus = mSales.length >= target ? (member.targetBonus || 80000) : 0;
        const base = member.baseSalary || 0;
        const comm = member.commissionType !== "none" ? firstInst : 0;
        const projComm =
          member.role === "personnalite" || member.commissionType === "project_percentage"
            ? Math.round(projAmt * ((member.projectPercentage || 2500) / 10000))
            : 0;
        const total = base + comm + projComm + bonus;
        if (total <= 0) continue;

        toGenerate.push({
          member,
          total,
          desc: `Folha ${String(period.month).padStart(2, "0")}/${period.year} - ${member.name} (${member.roleTitle})`,
          notes: `Base: ${formatBRL(base)} | Comissões: ${formatBRL(comm + projComm)} | Bônus: ${formatBRL(bonus)}`,
          costType: base > 0 && comm === 0 ? "fixed_operating" : "direct_cogs",
        });
      }

      const grandTotal = toGenerate.reduce((s, x) => s + x.total, 0);
      if (!ctx.confirmed) {
        return buildDryRunResponse(
          "folha_gerar_lancamentos",
          `Gerar ${toGenerate.length} lançamento(s) de folha da competência ${period.key} totalizando ${formatBRL(grandTotal)}.`,
          {
            competencia: period.key,
            vencimento: formatDateISO(dueDate),
            total: moneyFields(grandTotal),
            lancamentos_a_gerar: toGenerate.map((x) => ({
              colaborador_id: x.member.id,
              colaborador: x.member.name,
              descricao: x.desc,
              ...moneyFields(x.total),
              detalhe: x.notes,
            })),
          },
        );
      }

      const created = await db.transaction(async (tx) => {
        const defaultAccountId = await resolveDefaultAccountId(tx, wsId);
        let [category] = await tx
          .select()
          .from(financialCategoriesTable)
          .where(and(eq(financialCategoriesTable.workspaceId, wsId), eq(financialCategoriesTable.name, "Folha & Comissões de Equipe")))
          .limit(1);
        if (!category) {
          [category] = await tx
            .insert(financialCategoriesTable)
            .values({ workspaceId: wsId, name: "Folha & Comissões de Equipe", color: "#8B5CF6", type: "outflow" })
            .returning();
        }

        const rows = [];
        for (const item of toGenerate) {
          const [row] = await tx
            .insert(financialTransactionsTable)
            .values({
              workspaceId: wsId,
              type: "outflow",
              status: "pending",
              description: item.desc,
              amount: item.total,
              notes: item.notes,
              dueDate,
              accountId: defaultAccountId,
              categoryId: category.id,
              costType: item.costType,
              teamMemberId: item.member.id,
              referenceMonth: period.key,
              approvalStatus: "pending_approval",
            })
            .returning();
          await recordFinanceAudit(tx, {
            workspaceId: wsId,
            actor: ctx.actor,
            action: "payroll_generated",
            entityType: "transaction",
            entityId: row.id,
            transactionId: row.id,
            paramsJson: { competencia: period.key },
            afterJson: row as unknown as Record<string, unknown>,
          });
          rows.push(row);
        }
        return rows;
      });

      return {
        dry_run: false,
        confirmado: true,
        competencia: period.key,
        quantidade_gerada: created.length,
        total: moneyFields(grandTotal),
      };
    },
  },

  // 22. precos_configurar
  {
    name: "precos_configurar",
    description: "Configura preços mensais e de setup dos produtos (usados em projeção 6M e novas vendas) ou de um módulo SaaS específico.",
    requiredScope: "financeiro:escrever",
    isWrite: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        pdv_mensal: { type: "number" },
        pdv_setup: { type: "number" },
        pdv_multi_mensal: { type: "number" },
        shark_saas_mensal: { type: "number" },
        shark_saas_setup: { type: "number" },
        shark_personnalite_entrada: { type: "number" },
        shark_personnalite_mensal: { type: "number" },
        modulo_id: { type: "string", description: "Opcional: UUID de módulo SaaS em saas_modules" },
        modulo_preco_padrao: { type: ["number", "string"] },
      },
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const currentPlan = await getStrategicPlan(wsId);
      const pricingPatch: Record<string, number> = {};
      if (typeof args.pdv_mensal === "number") pricingPatch.pdvMonthly = args.pdv_mensal;
      if (typeof args.pdv_setup === "number") pricingPatch.pdvSetup = args.pdv_setup;
      if (typeof args.pdv_multi_mensal === "number") pricingPatch.pdvMultiMonthly = args.pdv_multi_mensal;
      if (typeof args.shark_saas_mensal === "number") pricingPatch.sharkSaasMonthly = args.shark_saas_mensal;
      if (typeof args.shark_saas_setup === "number") pricingPatch.sharkSaasSetup = args.shark_saas_setup;
      if (typeof args.shark_personnalite_entrada === "number") pricingPatch.sharkPersonnaliteEntry = args.shark_personnalite_entrada;
      if (typeof args.shark_personnalite_mensal === "number") pricingPatch.sharkPersonnaliteMonthly = args.shark_personnalite_mensal;

      const modPriceCents =
        args.modulo_id && args.modulo_preco_padrao !== undefined
          ? parseMoneyToCents({ valor: args.modulo_preco_padrao as any, fieldName: "modulo_preco_padrao", allowZero: true })
          : null;

      if (!ctx.confirmed) {
        return buildDryRunResponse("precos_configurar", "Atualizar tabela de preços de produtos/módulos.", {
          antes: currentPlan.pricing,
          alteracoes_plano: pricingPatch,
          modulo_id: args.modulo_id ?? null,
          modulo_preco_novo: modPriceCents !== null ? moneyFields(modPriceCents) : null,
        });
      }

      const savedPlan = Object.keys(pricingPatch).length > 0
        ? await saveStrategicPlan(wsId, { pricing: pricingPatch, actor: ctx.actor })
        : currentPlan;

      let updatedModule = null;
      if (args.modulo_id && modPriceCents !== null) {
        if (!isUuid(args.modulo_id)) throw new FinanceDomainError("validacao", "modulo_id inválido.");
        const [mod] = await db
          .update(saasModulesTable)
          .set({ defaultPrice: modPriceCents, updatedAt: new Date() })
          .where(and(eq(saasModulesTable.id, args.modulo_id), eq(saasModulesTable.workspaceId, wsId)))
          .returning();
        if (!mod) throw new FinanceDomainError("nao_encontrado", "Módulo SaaS não encontrado.");
        updatedModule = mod;
      }

      return { dry_run: false, confirmado: true, precos: savedPlan.pricing, modulo: updatedModule };
    },
  },

  // 23. regularizacao_aplicar_lote
  {
    name: "regularizacao_aplicar_lote",
    description:
      "Aplica um lote de regularização (baixar, reverter_baixa, editar, excluir, restaurar, migrar_conta_geral) de forma 100% transacional (tudo ou nada) com relatório item a item.",
    requiredScope: "financeiro:escrever",
    isWrite: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        acoes: {
          type: "array",
          items: {
            type: "object",
            properties: {
              acao: { type: "string", enum: ["baixar", "reverter_baixa", "editar", "excluir", "restaurar", "migrar_conta_geral"] },
              lancamento_id: { type: "string" },
              data_pagamento: { type: "string" },
              valor_recebido: { type: ["number", "string"] },
              valor_recebido_centavos: { type: "integer" },
              conta_id: { type: "string" },
              forma_pagamento: { type: "string" },
              motivo: { type: "string" },
              recalcular_saldo: { type: "boolean" },
              campos: { type: "object" },
            },
            required: ["acao"],
          },
        },
      },
      required: ["acoes"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const acoes = args.acoes;
      if (!Array.isArray(acoes) || acoes.length === 0) {
        throw new FinanceDomainError("validacao", "Informe ao menos uma ação em 'acoes'.");
      }
      if (acoes.length > 200) {
        throw new FinanceDomainError("validacao", "Limite máximo de 200 ações por lote.");
      }

      // Validate all items upfront for dry-run preview
      const previewItems = acoes.map((item: any, index: number) => {
        const acao = String(item?.acao ?? "");
        if (!["baixar", "reverter_baixa", "editar", "excluir", "restaurar", "migrar_conta_geral"].includes(acao)) {
          throw new FinanceDomainError("validacao", `Ação inválida no item #${index + 1}: "${acao}".`);
        }
        if (acao !== "migrar_conta_geral" && !isUuid(item.lancamento_id)) {
          throw new FinanceDomainError("validacao", `lancamento_id inválido no item #${index + 1}.`);
        }
        return { indice: index + 1, ...item };
      });

      if (!ctx.confirmed) {
        return buildDryRunResponse(
          "regularizacao_aplicar_lote",
          `Executar lote transacional (tudo ou nada) com ${previewItems.length} ação(ões) de regularização.`,
          {
            total_acoes: previewItems.length,
            acoes: previewItems,
          },
          ["A execução é atômica: se qualquer item falhar, nenhuma alteração do lote é aplicada."],
        );
      }

      // Separate orphan account migration if present, and run row operations inside one ACID transaction
      const relatorio: Array<{ indice: number; acao: string; lancamento_id?: string; ok: boolean; resumo: string }> = [];

      await db.transaction(async (tx) => {
        for (let i = 0; i < previewItems.length; i++) {
          const item = previewItems[i];
          const acao = String(item.acao);

          if (acao === "baixar") {
            const received =
              item.valor_recebido !== undefined || item.valor_recebido_centavos !== undefined
                ? parseMoneyToCents({ valor: item.valor_recebido, valor_centavos: item.valor_recebido_centavos })
                : null;
            const res = await settleTransactionInTx(tx, {
              workspaceId: wsId,
              transactionId: item.lancamento_id,
              paidAt: item.data_pagamento ?? todaySaoPauloISO(),
              receivedAmountCents: received,
              accountId: item.conta_id ?? null,
              paymentMethod: item.forma_pagamento,
              paymentNotes: item.observacao,
              actor: ctx.actor,
            });
            relatorio.push({
              indice: i + 1,
              acao,
              lancamento_id: item.lancamento_id,
              ok: true,
              resumo: `Liquidado ${formatBRL(res.transaction.amount)}${res.partial ? " (parcial)" : ""}`,
            });
          } else if (acao === "reverter_baixa") {
            const res = await revertTransactionSettlementInTx(tx, {
              workspaceId: wsId,
              transactionId: item.lancamento_id,
              reason: String(item.motivo ?? "Regularização em lote"),
              actor: ctx.actor,
            });
            relatorio.push({
              indice: i + 1,
              acao,
              lancamento_id: item.lancamento_id,
              ok: true,
              resumo: `Baixa revertida (${formatBRL(res.revertedAmountCents)})`,
            });
          } else if (acao === "excluir") {
            await softDeleteTransactionInTx(tx, {
              workspaceId: wsId,
              transactionId: item.lancamento_id,
              reason: String(item.motivo ?? "Regularização em lote"),
              actor: ctx.actor,
            });
            relatorio.push({ indice: i + 1, acao, lancamento_id: item.lancamento_id, ok: true, resumo: "Excluído (soft delete)" });
          } else if (acao === "restaurar") {
            await restoreTransactionInTx(tx, {
              workspaceId: wsId,
              transactionId: item.lancamento_id,
              actor: ctx.actor,
            });
            relatorio.push({ indice: i + 1, acao, lancamento_id: item.lancamento_id, ok: true, resumo: "Restaurado" });
          } else if (acao === "editar") {
            const [existing] = await tx
              .select()
              .from(financialTransactionsTable)
              .where(and(eq(financialTransactionsTable.id, item.lancamento_id), eq(financialTransactionsTable.workspaceId, wsId), isNull(financialTransactionsTable.deletedAt)))
              .limit(1);
            if (!existing) throw new FinanceDomainError("nao_encontrado", `Item #${i + 1}: lançamento não encontrado.`);
            const campos = (item.campos ?? {}) as Record<string, any>;
            const touchesMoney =
              campos.valor !== undefined ||
              campos.valor_centavos !== undefined ||
              campos.vencimento !== undefined ||
              campos.conta_id !== undefined;
            if (existing.status === "paid" && touchesMoney) {
              throw new FinanceDomainError(
                "conflito_estado",
                `Item #${i + 1}: em lançamento liquidado só é permitido editar classificação (projeto, socio_id, categoria_id, contrato_id, fornecedor, observacao, etc.). Reverta a baixa antes para alterar valor, conta ou vencimento.`,
              );
            }
            const patch: Record<string, any> = { updatedAt: new Date() };
            if (campos.descricao !== undefined) patch.description = String(campos.descricao).trim();
            if (campos.valor !== undefined || campos.valor_centavos !== undefined) {
              patch.amount = parseMoneyToCents({ valor: campos.valor, valor_centavos: campos.valor_centavos });
            }
            if (campos.vencimento !== undefined) patch.dueDate = parseIsoDateToNoonUtc(campos.vencimento, "vencimento");
            if (campos.conta_id !== undefined) {
              if (campos.conta_id === null || campos.conta_id === "" || campos.conta_id === "conta_geral" || campos.conta_id === "sem_conta") {
                patch.accountId = null;
              } else {
                patch.accountId = (await verifyAccountExists(wsId, String(campos.conta_id))).id;
              }
            }
            if (campos.projeto !== undefined) {
              const { projectId } = await resolveProjectId(wsId, campos.projeto);
              patch.projectId = projectId;
            }
            if (campos.socio_id !== undefined && existing.type === "outflow") {
              const p = campos.socio_id ? await resolvePartnerId(wsId, campos.socio_id) : null;
              patch.partnerId = p?.id ?? null;
            }
            if (campos.cliente_id !== undefined && existing.type === "inflow") {
              if (campos.cliente_id) await verifyClientExists(wsId, String(campos.cliente_id));
              patch.clientId = campos.cliente_id || null;
            }
            if (campos.categoria_id !== undefined) {
              if (campos.categoria_id && !isUuid(campos.categoria_id)) throw new FinanceDomainError("validacao", `Item #${i + 1}: categoria_id inválido.`);
              patch.categoryId = campos.categoria_id || null;
            }
            if (campos.contrato_id !== undefined) {
              if (campos.contrato_id && !isUuid(campos.contrato_id)) throw new FinanceDomainError("validacao", `Item #${i + 1}: contrato_id inválido.`);
              patch.saleId = campos.contrato_id || null;
            }
            if (campos.item_contrato_id !== undefined) {
              if (campos.item_contrato_id && !isUuid(campos.item_contrato_id)) throw new FinanceDomainError("validacao", `Item #${i + 1}: item_contrato_id inválido.`);
              patch.saleItemId = campos.item_contrato_id || null;
            }
            if (campos.competencia !== undefined) {
              patch.referenceMonth = campos.competencia ? String(campos.competencia).trim() : null;
            }
            if (campos.observacao !== undefined) {
              patch.notes = campos.observacao ? String(campos.observacao).trim() : null;
            }
            if (campos.fornecedor !== undefined && existing.type === "outflow") patch.supplierName = campos.fornecedor || null;
            if (campos.forma_pagamento !== undefined) patch.paymentMethod = normalizePaymentMethodToDb(campos.forma_pagamento);
            if (campos.tipo_custo_dre !== undefined) patch.costType = normalizeCostTypeToDb(campos.tipo_custo_dre, existing.type);
            if (existing.type === "inflow") patch.costType = null;

            const [upd] = await tx.update(financialTransactionsTable).set(patch).where(eq(financialTransactionsTable.id, existing.id)).returning();
            await recordFinanceAudit(tx, {
              workspaceId: wsId,
              actor: ctx.actor,
              action: "batch_edited",
              entityType: "transaction",
              entityId: upd.id,
              transactionId: upd.id,
              beforeJson: existing as unknown as Record<string, unknown>,
              afterJson: upd as unknown as Record<string, unknown>,
            });
            relatorio.push({ indice: i + 1, acao, lancamento_id: item.lancamento_id, ok: true, resumo: "Campos atualizados" });
          } else if (acao === "migrar_conta_geral") {
            const targetAccId = item.conta_id
              ? (await verifyAccountExists(wsId, String(item.conta_id))).id
              : await resolveDefaultAccountId(tx, wsId);
            if (!targetAccId) throw new FinanceDomainError("validacao", "Nenhuma conta bancária ativa encontrada para migração.");
            const migrated = await tx
              .update(financialTransactionsTable)
              .set({ accountId: targetAccId, updatedAt: new Date() })
              .where(and(eq(financialTransactionsTable.workspaceId, wsId), isNull(financialTransactionsTable.accountId), isNull(financialTransactionsTable.deletedAt)))
              .returning({ id: financialTransactionsTable.id });
            relatorio.push({
              indice: i + 1,
              acao,
              ok: true,
              resumo: `${migrated.length} lançamento(s) migrados da Conta Geral para ${targetAccId}`,
            });
          }
        }
      });

      // If any item requested balance recalculation after migrating orphans
      const recalcAction = previewItems.find((i: any) => i.acao === "migrar_conta_geral" && i.recalcular_saldo === true);
      if (recalcAction) {
        const targetId = recalcAction.conta_id ?? (await resolveDefaultAccountId(db, wsId));
        if (targetId) {
          await reconcileOrphanTransactions({
            workspaceId: wsId,
            targetAccountId: targetId,
            recalculateBalance: true,
            actor: ctx.actor,
          });
        }
      }

      triggerImmediateWorker();
      return {
        dry_run: false,
        confirmado: true,
        total_executado: relatorio.length,
        relatorio,
      };
    },
  },

  // 24. importacao_lote (Importação histórica atômica com prévia, data_pagamento antiga, external_id e dedupe)
  {
    name: "importacao_lote",
    description:
      "Importa até 200 lançamentos financeiros (entradas e saídas, pendentes ou liquidados com data_pagamento histórica) em uma única transação atômica com prévia dry_run, deduplicação automática por external_id, silenciamento de WhatsApp e projeção de saldo por conta.",
    requiredScope: "financeiro:escrever",
    isWrite: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        atualizar_saldo_conta: {
          type: "boolean",
          default: true,
          description: "true (padrão) aplica o impacto líquido dos lançamentos liquidados no saldo das contas; false importa apenas histórico sem alterar saldo atual.",
        },
        ignorar_duplicados_external_id: {
          type: "boolean",
          default: true,
          description: "true (padrão) ignora itens cujo external_id já exista no banco (seguro em retries); false aborta o lote em caso de duplicidade.",
        },
        silenciar_notificacoes: {
          type: "boolean",
          default: true,
          description: "true (padrão) nunca envia alertas/recibos de WhatsApp para itens importados.",
        },
        lancamentos: {
          type: "array",
          description: "Lista de até 200 lançamentos para importar.",
          items: {
            type: "object",
            properties: {
              external_id: { type: "string", description: "ID único legado/externo para idempotência e dedupe." },
              tipo: { type: "string", enum: ["entrada", "saida"] },
              descricao: { type: "string" },
              valor: { type: ["number", "string"] },
              valor_centavos: { type: "integer" },
              vencimento: { type: "string", description: "YYYY-MM-DD" },
              status: { type: "string", enum: ["pendente", "liquidado", "cancelado"], default: "pendente" },
              data_pagamento: { type: "string", description: "YYYY-MM-DD ou ISO-8601 (usado quando status='liquidado')." },
              conta_id: {
                type: ["string", "null"],
                description: "UUID da conta, 'conta_geral'/'sem_conta' (ou null) para histórico legado sem conta bancária, ou omita para usar a conta principal.",
              },
              atualizar_saldo_conta: {
                type: "boolean",
                description: "Override por item: false importa liquidado sem alterar o saldo da conta bancária (ideal para histórico legado no mesmo lote); se omitido, herda a configuração do lote.",
              },
              cliente_id: { type: "string" },
              socio_id: { type: "string", description: "UUID, nome ou e-mail do sócio (consulte socios_listar)." },
              fornecedor: { type: "string" },
              projeto: { type: "string" },
              categoria_id: { type: "string" },
              tipo_custo_dre: {
                type: "string",
                enum: ["operacional_fixa", "cpv", "investimento", "pro_labore_dividendos", "marketing", "impostos_taxas"],
              },
              forma_pagamento: { type: "string", enum: ["pix", "boleto", "cartao", "transferencia", "dinheiro"] },
              comprovante_url: { type: "string" },
              contrato_id: { type: "string" },
              item_contrato_id: { type: "string" },
              competencia: { type: "string", description: "YYYY-MM" },
              natureza_receita: { type: "string", enum: ["recorrente", "pontual"] },
              parcela_atual: { type: "integer", minimum: 1 },
              parcela_total: { type: "integer", minimum: 1 },
              observacao: { type: "string" },
              observacao_baixa: { type: "string" },
              pausar_regua_whatsapp: { type: "boolean", default: false },
            },
            required: ["tipo", "descricao", "vencimento"],
          },
        },
      },
      required: ["lancamentos"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const rawItems = Array.isArray(args.lancamentos) ? (args.lancamentos as Record<string, unknown>[]) : [];
      if (rawItems.length === 0) {
        throw new FinanceDomainError("validacao", "Informe ao menos 1 item em 'lancamentos'.");
      }
      if (rawItems.length > 200) {
        throw new FinanceDomainError("validacao", "Limite máximo de 200 lançamentos por chamada em importacao_lote (divida em lotes de até 200).");
      }

      const atualizarSaldo = args.atualizar_saldo_conta !== false;
      const ignorarDuplicados = args.ignorar_duplicados_external_id !== false;

      // Preload accounts, projects, clients, and existing external_ids once for fast, exact validation
      const [accounts, defaultAccId] = await Promise.all([
        db.select().from(financialAccountsTable).where(and(eq(financialAccountsTable.workspaceId, wsId), eq(financialAccountsTable.isActive, true))),
        resolveDefaultAccountId(db, wsId),
      ]);
      const accountMap = new Map(accounts.map((a) => [a.id, a]));

      const incomingExtIds = rawItems
        .map((it) => (typeof it.external_id === "string" ? it.external_id.trim() : ""))
        .filter(Boolean);
      const existingExtRows =
        incomingExtIds.length > 0
          ? await db
              .select({ id: financialTransactionsTable.id, externalId: financialTransactionsTable.externalId })
              .from(financialTransactionsTable)
              .where(
                and(
                  eq(financialTransactionsTable.workspaceId, wsId),
                  inArray(financialTransactionsTable.externalId, incomingExtIds),
                  isNull(financialTransactionsTable.deletedAt),
                ),
              )
          : [];
      const existingExtMap = new Map(existingExtRows.map((r) => [r.externalId!, r.id]));

      const seenBatchExt = new Set<string>();
      const projectCache = new Map<string, string | null>();
      const partnerCache = new Map<string, string | null>();
      const duplicatedItems: Array<{ indice: number; external_id: string; lancamento_existente_id: string | null; motivo: string }> = [];

      interface PreparedImportRow {
        index: number;
        externalId: string | null;
        type: "inflow" | "outflow";
        status: "pending" | "paid" | "cancelled";
        description: string;
        amount: number;
        dueDate: Date;
        paidAt: Date | null;
        accountId: string | null;
        applyBalance: boolean;
        paymentMethod: ReturnType<typeof normalizePaymentMethodToDb>;
        costType: ReturnType<typeof normalizeCostTypeToDb>;
        categoryId: string | null;
        clientId: string | null;
        partnerId: string | null;
        supplierName: string | null;
        projectId: string | null;
        saleId: string | null;
        saleItemId: string | null;
        revenueType: string | null;
        referenceMonth: string | null;
        installmentNumber: number | null;
        installmentsTotal: number | null;
        receiptUrl: string | null;
        notes: string | null;
        paymentNotes: string | null;
        pauseBilling: boolean;
      }

      const prepared: PreparedImportRow[] = [];

      for (let i = 0; i < rawItems.length; i++) {
        const it = rawItems[i];
        const idxLabel = `lancamentos[${i}]`;
        const extId = typeof it.external_id === "string" && it.external_id.trim() ? it.external_id.trim() : null;

        if (extId) {
          if (existingExtMap.has(extId)) {
            if (!ignorarDuplicados) {
              throw new FinanceDomainError("conflito_estado", `${idxLabel}: external_id "${extId}" já existe no banco.`, {
                external_id: extId,
                lancamento_existente_id: existingExtMap.get(extId),
              });
            }
            duplicatedItems.push({ indice: i + 1, external_id: extId, lancamento_existente_id: existingExtMap.get(extId)!, motivo: "ja_existe_no_banco" });
            continue;
          }
          if (seenBatchExt.has(extId)) {
            if (!ignorarDuplicados) {
              throw new FinanceDomainError("conflito_estado", `${idxLabel}: external_id "${extId}" repetido dentro do próprio lote.`);
            }
            duplicatedItems.push({ indice: i + 1, external_id: extId, lancamento_existente_id: null, motivo: "duplicado_no_lote" });
            continue;
          }
          seenBatchExt.add(extId);
        }

        const dbType = normalizeTxTypeToDb(String(it.tipo ?? ""));
        const description = String(it.descricao ?? "").trim();
        if (!description) throw new FinanceDomainError("validacao", `${idxLabel}.descricao é obrigatória.`);

        const amount = parseMoneyToCents({
          valor: it.valor as any,
          valor_centavos: it.valor_centavos as any,
          fieldName: `${idxLabel}.valor`,
        });
        const dueDate = parseIsoDateToNoonUtc(it.vencimento, `${idxLabel}.vencimento`);
        const statusDb = it.status ? normalizeTxStatusToDb(String(it.status)) : "pending";
        const parsedPaidAt = parseOptionalPaymentDate(it.data_pagamento, `${idxLabel}.data_pagamento`);
        const paidAt = statusDb === "paid" ? (parsedPaidAt ?? dueDate) : null;

        let accountId: string | null = defaultAccId;
        if (it.conta_id === null) {
          accountId = null;
        } else if (it.conta_id !== undefined && String(it.conta_id).trim() !== "") {
          const accIdStr = String(it.conta_id).trim();
          if (accIdStr === "conta_geral" || accIdStr === "sem_conta") {
            accountId = null;
          } else if (!accountMap.has(accIdStr)) {
            throw new FinanceDomainError("nao_encontrado", `${idxLabel}.conta_id não encontrada ou inativa: ${accIdStr}`);
          } else {
            accountId = accIdStr;
          }
        }
        const itemApplyBalance =
          typeof it.atualizar_saldo_conta === "boolean" ? it.atualizar_saldo_conta : atualizarSaldo;

        let projectId: string | null = null;
        if (it.projeto !== undefined && it.projeto !== null && String(it.projeto).trim() !== "") {
          const pKey = String(it.projeto).trim();
          if (projectCache.has(pKey)) {
            projectId = projectCache.get(pKey)!;
          } else {
            const resolved = await resolveProjectId(wsId, pKey);
            projectId = resolved.projectId;
            projectCache.set(pKey, projectId);
          }
        }

        let clientId: string | null = null;
        if (dbType === "inflow" && it.cliente_id) {
          if (!isUuid(it.cliente_id)) throw new FinanceDomainError("validacao", `${idxLabel}.cliente_id deve ser UUID.`);
          clientId = it.cliente_id;
        }

        let partnerId: string | null = null;
        if (dbType === "outflow" && it.socio_id !== undefined && it.socio_id !== null && String(it.socio_id).trim() !== "") {
          const sKey = String(it.socio_id).trim();
          if (partnerCache.has(sKey)) {
            partnerId = partnerCache.get(sKey)!;
          } else {
            const resolvedPartner = await resolvePartnerId(wsId, sKey);
            partnerId = resolvedPartner?.id ?? null;
            partnerCache.set(sKey, partnerId);
          }
        }

        let categoryId: string | null = null;
        if (it.categoria_id !== undefined && it.categoria_id !== null && String(it.categoria_id).trim() !== "") {
          if (!isUuid(it.categoria_id)) throw new FinanceDomainError("validacao", `${idxLabel}.categoria_id deve ser UUID.`);
          categoryId = it.categoria_id;
        }

        let saleId: string | null = null;
        if (it.contrato_id !== undefined && it.contrato_id !== null && String(it.contrato_id).trim() !== "") {
          if (!isUuid(it.contrato_id)) throw new FinanceDomainError("validacao", `${idxLabel}.contrato_id deve ser UUID.`);
          saleId = it.contrato_id;
        }

        let saleItemId: string | null = null;
        if (it.item_contrato_id !== undefined && it.item_contrato_id !== null && String(it.item_contrato_id).trim() !== "") {
          if (!isUuid(it.item_contrato_id)) throw new FinanceDomainError("validacao", `${idxLabel}.item_contrato_id deve ser UUID.`);
          saleItemId = it.item_contrato_id;
        }

        const revenueType =
          it.natureza_receita === "recorrente"
            ? "recurring"
            : it.natureza_receita === "pontual"
              ? "one_time"
              : null;
        let referenceMonth: string | null = null;
        if (it.competencia !== undefined && it.competencia !== null && String(it.competencia).trim() !== "") {
          const comp = String(it.competencia).trim();
          if (!/^\d{4}-\d{2}$/.test(comp)) {
            throw new FinanceDomainError("validacao", `${idxLabel}.competencia deve estar no formato YYYY-MM.`);
          }
          referenceMonth = comp;
        }

        prepared.push({
          index: i + 1,
          externalId: extId,
          type: dbType,
          status: statusDb,
          description,
          amount,
          dueDate,
          paidAt,
          accountId,
          applyBalance: itemApplyBalance,
          paymentMethod: normalizePaymentMethodToDb(it.forma_pagamento as string | undefined),
          costType: normalizeCostTypeToDb(it.tipo_custo_dre as string | undefined, dbType),
          categoryId,
          clientId,
          partnerId,
          supplierName: dbType === "outflow" && it.fornecedor ? String(it.fornecedor).trim() : null,
          projectId,
          saleId,
          saleItemId,
          revenueType,
          referenceMonth,
          installmentNumber: it.parcela_atual !== undefined ? Math.max(1, Math.trunc(Number(it.parcela_atual))) : null,
          installmentsTotal: it.parcela_total !== undefined ? Math.max(1, Math.trunc(Number(it.parcela_total))) : null,
          receiptUrl: typeof it.comprovante_url === "string" && it.comprovante_url.trim() ? it.comprovante_url.trim() : null,
          notes: typeof it.observacao === "string" && it.observacao.trim() ? it.observacao.trim() : null,
          paymentNotes: typeof it.observacao_baixa === "string" && it.observacao_baixa.trim() ? it.observacao_baixa.trim() : null,
          pauseBilling: dbType === "inflow" && it.pausar_regua_whatsapp === true,
        });
      }

      // Compute summary & projected balance deltas per account
      let entradasLiquidadas = 0;
      let entradasPendentes = 0;
      let saidasLiquidadas = 0;
      let saidasPendentes = 0;
      const deltaByAccount = new Map<string, number>();

      for (const r of prepared) {
        if (r.type === "inflow") {
          if (r.status === "paid") entradasLiquidadas += r.amount;
          else if (r.status === "pending") entradasPendentes += r.amount;
        } else {
          if (r.status === "paid") saidasLiquidadas += r.amount;
          else if (r.status === "pending") saidasPendentes += r.amount;
        }
        if (r.applyBalance && r.status === "paid" && r.accountId) {
          const delta = r.type === "inflow" ? r.amount : -r.amount;
          deltaByAccount.set(r.accountId, (deltaByAccount.get(r.accountId) ?? 0) + delta);
        }
      }

      const impactoPorConta = Array.from(deltaByAccount.entries()).map(([accId, delta]) => {
        const acc = accountMap.get(accId);
        const atual = acc?.currentBalance ?? 0;
        return {
          conta_id: accId,
          conta_nome: acc?.name ?? accId,
          saldo_atual: moneyFields(atual),
          impacto_lote: moneyFields(delta),
          saldo_projetado: moneyFields(atual + delta),
        };
      });

      if (!ctx.confirmed) {
        return buildDryRunResponse(
          "importacao_lote",
          `Importar ${prepared.length} lançamento(s) (${duplicatedItems.length} duplicado(s) ignorado(s)): entradas liquidadas ${formatBRL(entradasLiquidadas)}, saídas liquidadas ${formatBRL(saidasLiquidadas)}.`,
          {
            total_recebidos: rawItems.length,
            total_a_importar: prepared.length,
            duplicados_ignorados_count: duplicatedItems.length,
            duplicados_ignorados: duplicatedItems.slice(0, 30),
            atualizar_saldo_conta: atualizarSaldo,
            silenciar_notificacoes: args.silenciar_notificacoes !== false,
            resumo_financeiro: {
              entradas_liquidadas: moneyFields(entradasLiquidadas),
              entradas_pendentes: moneyFields(entradasPendentes),
              saidas_liquidadas: moneyFields(saidasLiquidadas),
              saidas_pendentes: moneyFields(saidasPendentes),
              liquido_realizado: moneyFields(entradasLiquidadas - saidasLiquidadas),
            },
            impacto_saldo_por_conta: impactoPorConta,
            amostra_primeiros_10: prepared.slice(0, 10).map((p) => ({
              indice: p.index,
              external_id: p.externalId,
              tipo: p.type === "inflow" ? "entrada" : "saida",
              descricao: p.description,
              ...moneyFields(p.amount),
              vencimento: formatDateISO(p.dueDate),
              status: p.status === "paid" ? "liquidado" : p.status === "cancelled" ? "cancelado" : "pendente",
              pago_em: p.paidAt ? formatTimestampSaoPaulo(p.paidAt) : null,
            })),
          },
          [
            "Transação única tudo-ou-nada (ACID): se algum item falhar no banco, nenhum lançamento do lote é gravado.",
            "Notificações WhatsApp permanecem silenciadas durante a importação histórica.",
          ],
        );
      }

      if (prepared.length === 0) {
        return {
          dry_run: false,
          confirmado: true,
          importados: 0,
          duplicados_ignorados_count: duplicatedItems.length,
          duplicados_ignorados: duplicatedItems,
          saldos_atualizados: [],
          mapa_external_id_para_id: Object.fromEntries(existingExtMap.entries()),
        };
      }

      const inserted = await db.transaction(async (tx) => {
        const rows = await tx
          .insert(financialTransactionsTable)
          .values(
            prepared.map((p) => ({
              workspaceId: wsId,
              type: p.type,
              status: p.status,
              description: p.description,
              amount: p.amount,
              dueDate: p.dueDate,
              paidAt: p.paidAt,
              accountId: p.accountId,
              paymentMethod: p.paymentMethod,
              receiptUrl: p.receiptUrl,
              paymentNotes: p.paymentNotes,
              externalId: p.externalId,
              costType: p.costType,
              categoryId: p.categoryId,
              clientId: p.clientId,
              partnerId: p.partnerId,
              supplierName: p.supplierName,
              projectId: p.projectId,
              saleId: p.saleId,
              saleItemId: p.saleItemId,
              revenueType: p.revenueType,
              referenceMonth: p.referenceMonth,
              isRecurring: p.revenueType === "recurring",
              recurringInterval: p.revenueType === "recurring" ? "monthly" : null,
              installmentNumber: p.installmentNumber,
              installmentsTotal: p.installmentsTotal,
              notes: p.notes,
              approvalStatus: "approved",
              pauseBilling: p.pauseBilling,
            })),
          )
          .returning({
            id: financialTransactionsTable.id,
            externalId: financialTransactionsTable.externalId,
          });

        for (const [accId, delta] of deltaByAccount.entries()) {
          if (delta !== 0) {
            await updateAccountBalance(tx, accId, delta);
          }
        }

        await recordFinanceAudit(tx, {
          workspaceId: wsId,
          actor: ctx.actor,
          action: "batch_imported",
          entityType: "transaction_batch",
          paramsJson: {
            totalRecebidos: rawItems.length,
            importados: rows.length,
            duplicadosIgnorados: duplicatedItems.length,
            atualizarSaldo,
          },
          afterJson: {
            entradasLiquidadas,
            saidasLiquidadas,
            impactoPorConta,
          },
        });

        return rows;
      });

      const mapaExt: Record<string, string> = {};
      for (const r of inserted) {
        if (r.externalId) mapaExt[r.externalId] = r.id;
      }

      return {
        dry_run: false,
        confirmado: true,
        importados: inserted.length,
        duplicados_ignorados_count: duplicatedItems.length,
        duplicados_ignorados: duplicatedItems,
        saldos_atualizados: impactoPorConta,
        mapa_external_id_para_id: mapaExt,
      };
    },
  },
];
