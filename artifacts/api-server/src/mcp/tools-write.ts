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
  indicacoesTable,
  saleItemsTable,
  saasModulesTable,
  teamMembersTable,
} from "@workspace/db";
import { and, asc, eq, gte, inArray, isNull, lte, ne } from "drizzle-orm";
import {
  CLIENT_TYPES,
  FinanceDomainError,
  buildRecurringSaleSchedule,
  formatBRL,
  formatDateISO,
  formatTimestampSaoPaulo,
  isAbonadoTransaction,
  isNonBillableClientType,
  moneyFields,
  normalizeAccountTypeToDb,
  normalizeClientType,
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
  applyClientTypeTransitionInTx,
  planClientTypeTransition,
} from "../services/client-type-domain";
import {
  computeReconciliationPlan,
  computeReserveMovementPlan,
  configureEmergencyReserveInTx,
  formatAuditActorDisplay,
  formatSignedBRL,
  getEmergencyReserveState,
  moveEmergencyReserveInTx,
  normalizeReserveDirection,
  parseSignedMoneyToCents,
  reconcileAccountBalanceInTx,
  resolveActiveAccountByIdOrName,
} from "../services/reserve-reconciliation-domain";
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
import {
  applyManualAbono,
  applyPendingReferralCreditsForClientInTx,
  cancelClientInTx,
  previewManualAbono,
  processReferralOnPaymentInTx,
  registerReferralInTx,
  resolveClientMonthlyAmountCents,
  type ReferralPaymentOutcome,
} from "../services/referrals-domain";
import { isQualifyingPaidFirstMonthlyFee } from "../services/referrals-logic";
import { enqueueExpenseAlert, enqueueMovementAlert, enqueuePaymentReceipt, enqueueWithdrawalAlert, triggerImmediateWorker } from "../services/whatsapp-automation";
import {
  buildBillingDedupeKey,
  createDbBillingMonitorDeps,
  dbStatusToMcp,
  dispatchBillingMessage,
  evaluateBillingEligibility,
  normalizeTemplateModelKey,
  type BillingMonitorDeps,
} from "../services/whatsapp-billing-monitor";
import { composeBilling, composeReceipt } from "../services/whatsapp-compose";
import {
  assertClientMessageDecisionConfirmed,
  evaluateClientReceiptEligibility,
  loadClientMessagingSettings,
  parseOptionalClientMessageArg,
  resolveClientMessageDecision,
  type ClientMessageDecisionResult,
} from "../services/client-messaging-policy";
import { canonicalBrazilianPhone, normalizeWhatsAppPhone } from "../services/whatsapp-session";
import {
  createDbTransactionUpdateDeps,
  planPendingTransactionUpdate,
  type TransactionUpdateDeps,
} from "../services/transaction-update-domain";
import {
  buildDryRunResponse,
  formatAccountMcp,
  formatTransactionMcp,
  isUuid,
  normalizeSlug,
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

export function createCobrancaEnviarWhatsAppTool(options?: {
  deps?: BillingMonitorDeps;
  recordAudit?: (params: {
    workspaceId: string;
    actor: Parameters<typeof recordFinanceAudit>[1]["actor"];
    transactionId: string;
    clientId: string | null;
    afterJson: Record<string, unknown>;
  }) => Promise<void>;
  findTransactionByClient?: (workspaceId: string, clientId: string) => Promise<string | null>;
}): McpToolDefinition {
  const resolveDeps = () => options?.deps ?? createDbBillingMonitorDeps();
  const writeAudit =
    options?.recordAudit ??
    (async ({ workspaceId, actor, transactionId, clientId, afterJson }) => {
      await recordFinanceAudit(db, {
        workspaceId,
        actor,
        action: "billing_sent_whatsapp",
        entityType: "transaction",
        entityId: transactionId,
        transactionId,
        paramsJson: { cliente_id: clientId, lancamento_id: transactionId },
        afterJson,
      });
    });

  const findTxIdByClient =
    options?.findTransactionByClient ??
    (async (workspaceId: string, clientId: string) => {
      await verifyClientExists(workspaceId, clientId);
      const txs = await db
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
      const pending = txs.filter((t) => t.status === "pending" && !isAbonadoTransaction(t));
      const pool = pending.length > 0 ? pending : txs.filter((t) => !isAbonadoTransaction(t));
      const chosen = pool.sort((a, b) => new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime())[0];
      return chosen?.id ?? null;
    });

  return {
    name: "cobranca_enviar_whatsapp",
    description:
      "Envia cobrança via WhatsApp oficial (Baileys + Pix) registrando toda tentativa (enviada, na fila, erro ou não enviada com motivo) na tabela de monitoramento com origem 'mcp' e deduplicação diária. Respeita autorização do cliente, régua pausada, cliente ativo e status do lançamento. Exige confirmado=true.",
    requiredScope: "cobranca:enviar",
    isWrite: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        lancamento_id: { type: "string" },
        cliente_id: { type: "string" },
        modelo: { type: "string", description: "Modelo/template opcional (ex.: billing_before, billing_due, billing_overdue)." },
        mensagem: { type: "string", description: "Mensagem customizada opcional" },
        enviar_mensagem_cliente: {
          type: "boolean",
          description: "true envia a cobrança ao cliente; false cancela sem enviar. Obrigatório se perguntar_antes_enviar_cliente estiver ativo.",
        },
      },
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const deps = resolveDeps();
      const explicitSend = parseOptionalClientMessageArg(args.enviar_mensagem_cliente);
      let transactionId: string | null = null;

      if (args.lancamento_id) {
        if (!isUuid(args.lancamento_id)) throw new FinanceDomainError("validacao", "lancamento_id inválido.");
        transactionId = String(args.lancamento_id);
      } else if (args.cliente_id) {
        if (!isUuid(args.cliente_id)) throw new FinanceDomainError("validacao", "cliente_id inválido.");
        transactionId = await findTxIdByClient(wsId, String(args.cliente_id));
      } else {
        throw new FinanceDomainError("validacao", "Informe lancamento_id ou cliente_id.");
      }

      if (!transactionId) {
        // Even with zero pending charges (expected for beta_tester/non-billable clients),
        // an explicit billing attempt by cliente_id must be blocked and logged as nao_enviada (cliente_beta_tester).
        if (args.cliente_id && isUuid(args.cliente_id)) {
          const [targetClient] = await db
            .select()
            .from(clientsTable)
            .where(and(eq(clientsTable.workspaceId, wsId), eq(clientsTable.id, String(args.cliente_id))))
            .limit(1);

          if (targetClient && isNonBillableClientType(targetClient.clientType)) {
            const now = deps.now();
            const dayISO = todaySaoPauloISO(now);
            const resolvedModel = normalizeTemplateModelKey(
              typeof args.modelo === "string" && args.modelo.trim() ? args.modelo.trim() : "manual_billing",
              "manual_billing",
            );
            const dedupeKey = buildBillingDedupeKey({
              clientId: targetClient.id,
              transactionId: null,
              templateModel: resolvedModel,
              dayISO,
            });
            const phoneNorm = normalizeWhatsAppPhone(targetClient.phone);
            const phoneCanon = phoneNorm ? canonicalBrazilianPhone(phoneNorm) || phoneNorm : targetClient.phone ?? "";
            const detail = `Cliente classificado como ${targetClient.clientType} (não cobrável) — cobranças via WhatsApp bloqueadas`;

            if (!ctx.confirmed) {
              return buildDryRunResponse(
                "cobranca_enviar_whatsapp",
                `Tentativa de cobrança para ${targetClient.name} (${targetClient.clientType}) será barrada como nao_enviada (cliente_beta_tester).`,
                {
                  lancamento_id: null,
                  cliente: {
                    id: targetClient.id,
                    nome: targetClient.name,
                    status: targetClient.status,
                    tipo_cliente: targetClient.clientType,
                    whatsapp: phoneCanon || null,
                    autoriza_whatsapp: Boolean(targetClient.whatsappOptIn),
                  },
                  modelo: resolvedModel,
                  chave_deduplicacao: dedupeKey,
                  elegivel: false,
                  motivo_bloqueio: "cliente_beta_tester",
                },
                [`Ao confirmar, esta cobrança será barrada e registrada como nao_enviada (cliente_beta_tester): ${detail}.`],
              );
            }

            if (explicitSend === false) {
              return {
                dry_run: false,
                confirmado: true,
                enviado: false,
                enfileirado: false,
                bloqueado: false,
                mensagem_enviada: false,
                enviar_mensagem_cliente: false,
                status: "nao_enviada",
                motivo: "envio_desativado_operador",
                detalhe: "Envio ao cliente desativado (enviar_mensagem_cliente=false).",
                cliente: {
                  id: targetClient.id,
                  nome: targetClient.name,
                  tipo_cliente: targetClient.clientType,
                },
                lancamento_id: null,
                origem: "mcp",
                modelo: resolvedModel,
              };
            }

            const { inserted } = await deps.insertMessage({
              workspaceId: wsId,
              transactionId: null,
              clientId: targetClient.id,
              dedupeKey: `${wsId}:mcp_blocked:${targetClient.id}:cliente_beta_tester:${randomUUID()}`,
              billingDedupeKey: dedupeKey,
              kind: "manual_billing",
              templateModel: resolvedModel,
              channel: "whatsapp",
              origin: "mcp",
              recipient: phoneCanon || "sem_telefone",
              senderName: ctx.principal.actorLabel,
              direction: "outbound",
              body: typeof args.mensagem === "string" && args.mensagem.trim()
                ? args.mensagem.trim()
                : `[Bloqueada] Cobrança para cliente ${targetClient.clientType}`,
              status: "not_sent",
              blockReason: "cliente_beta_tester",
              attempts: 0,
              maxAttempts: 0,
              lastError: detail,
              cancelledAt: now,
            });

            return {
              enviado: false,
              enfileirado: false,
              bloqueado: true,
              status: "nao_enviada",
              motivo: "cliente_beta_tester",
              detalhe: detail,
              mensagem_id: inserted?.id ?? null,
              cliente: {
                id: targetClient.id,
                nome: targetClient.name,
                tipo_cliente: targetClient.clientType,
              },
              lancamento_id: null,
              origem: "mcp",
              modelo: resolvedModel,
            };
          }
        }
        throw new FinanceDomainError("nao_encontrado", "Nenhuma parcela encontrada para cobrança.");
      }

      const record = await deps.loadTransactionAndClient(wsId, transactionId);
      if (!record) {
        throw new FinanceDomainError("nao_encontrado", `Lançamento não encontrado: ${transactionId}`);
      }
      const { transaction: txRow, client } = record;
      if (txRow.type !== "inflow") {
        throw new FinanceDomainError("conflito_estado", "Somente lançamentos de entrada (a receber) podem ser cobrados.");
      }

      const waSettings = await deps.loadWorkspaceSettings(wsId);
      const now = deps.now();
      const composed = composeBilling("manual_billing", txRow, client ?? { name: "Cliente" }, waSettings ?? {}, now);
      const explicitModel =
        typeof args.modelo === "string" && args.modelo.trim() ? args.modelo.trim() : null;
      const customMessage =
        typeof args.mensagem === "string" && args.mensagem.trim() ? args.mensagem.trim() : null;
      const resolvedModel = normalizeTemplateModelKey(explicitModel ?? composed.templateKind, composed.templateKind);
      const dayISO = todaySaoPauloISO(now);
      const dedupeKey = buildBillingDedupeKey({
        clientId: client?.id ?? txRow.clientId,
        transactionId: txRow.id,
        templateModel: resolvedModel,
        dayISO,
      });

      const phoneNorm = normalizeWhatsAppPhone(client?.phone);
      const phoneCanon = phoneNorm ? canonicalBrazilianPhone(phoneNorm) || phoneNorm : null;
      const previewText = customMessage ?? composed.text;
      const waLink = phoneCanon
        ? `https://wa.me/${phoneCanon.replace(/\D/g, "")}?text=${encodeURIComponent(previewText)}`
        : null;

      const clientMsgDecision = resolveClientMessageDecision({
        explicitSend,
        wouldSendClientMessage: true,
        confirmBeforeClientMessage: waSettings?.confirmBeforeClientMessage ?? true,
        recipientName: client?.name ?? null,
        recipientPhone: phoneCanon,
        messageKindLabel: "cobrança Pix",
        previewText,
      });

      if (!ctx.confirmed) {
        const [hasDup, sessionSnap] = await Promise.all([
          deps.hasActiveBillingDuplicate(wsId, dedupeKey),
          deps.getSessionSnapshot(wsId),
        ]);
        const eligibility = evaluateBillingEligibility({
          transaction: txRow,
          client,
          workspaceId: wsId,
          settings: waSettings,
          origin: "mcp",
          hasActiveDuplicate: hasDup,
        });
        const avisos: string[] = [];
        if (clientMsgDecision.dryRunAviso) {
          avisos.push(clientMsgDecision.dryRunAviso);
        }
        if (!eligibility.allowed) {
          avisos.push(`Ao confirmar, esta cobrança será barrada e registrada como nao_enviada (${eligibility.reason}): ${eligibility.detail}.`);
        } else if (!phoneCanon) {
          avisos.push("Cliente sem telefone válido: ao confirmar, será registrada com status erro (INVALID_PHONE_NUMBER).");
        } else if (!sessionSnap.conectado) {
          avisos.push(`WhatsApp está desconectado (${sessionSnap.estadoSessao}): não será marcada como enviada (${sessionSnap.motivoDesconexao ?? "sem conexão"}).`);
        }
        return buildDryRunResponse(
          "cobranca_enviar_whatsapp",
          `Enviar cobrança WhatsApp para ${client?.name ?? "Cliente"} (${phoneCanon ?? "sem telefone válido"}) referente a "${txRow.description}" (${formatBRL(txRow.amount)}).`,
          {
            lancamento_id: txRow.id,
            cliente: client
              ? {
                  id: client.id,
                  nome: client.name,
                  status: client.status,
                  tipo_cliente: client.clientType ?? "normal",
                  whatsapp: phoneCanon,
                  autoriza_whatsapp: Boolean(client.whatsappOptIn),
                }
              : null,
            modelo: resolvedModel,
            chave_deduplicacao: dedupeKey,
            elegivel: eligibility.allowed && Boolean(phoneCanon),
            motivo_bloqueio: eligibility.allowed ? null : eligibility.reason,
            whatsapp_conectado: sessionSnap.conectado,
            estado_sessao: sessionSnap.estadoSessao,
            valor: moneyFields(txRow.amount),
            vencimento: formatDateISO(txRow.dueDate),
            mensagem_previa: previewText,
            link_wa_me: waLink,
            mensagem_cliente: clientMsgDecision.mcpPreview,
          },
          avisos,
        );
      }

      assertClientMessageDecisionConfirmed(clientMsgDecision, "cobranca_enviar_whatsapp");
      if (!clientMsgDecision.shouldSend) {
        return {
          dry_run: false,
          confirmado: true,
          canal: "whatsapp",
          origem: "mcp",
          enviado: false,
          na_fila: false,
          bloqueada: false,
          mensagem_enviada: false,
          enviar_mensagem_cliente: false,
          status: "nao_enviada",
          motivo: "envio_desativado_operador",
          modelo: resolvedModel,
          chave_deduplicacao: dedupeKey,
          detalhe: "Envio de cobrança ao cliente desativado (enviar_mensagem_cliente=false).",
          link_wa_me: waLink,
        };
      }

      const result = await dispatchBillingMessage(
        {
          workspaceId: wsId,
          transactionId: txRow.id,
          origin: "mcp",
          kind: "manual_billing",
          templateModel: resolvedModel,
          customBody: customMessage,
          senderName: ctx.principal.actorLabel,
          processImmediately: true,
        },
        deps,
      );

      const statusMcp = result.message ? dbStatusToMcp(result.message.status) : "nao_enviada";
      const dispatchPayload: Record<string, unknown> = {
        canal: "whatsapp",
        origem: "mcp",
        enviar_mensagem_cliente: true,
        enviado: statusMcp === "enviada" || statusMcp === "entregue" || statusMcp === "lida",
        na_fila: statusMcp === "na_fila",
        bloqueada: Boolean(result.blocked),
        mensagem_id: result.message?.id ?? null,
        message_id: result.message?.id ?? null,
        wa_message_id: result.message?.waMessageId ?? null,
        status: statusMcp,
        motivo: result.reasonCode ?? null,
        modelo: result.message?.templateModel ?? resolvedModel,
        chave_deduplicacao: result.message?.billingDedupeKey ?? dedupeKey,
        tentativas: result.message?.attempts ?? 0,
        erro_codigo: result.errorCode ?? result.message?.providerErrorCode ?? null,
        erro_mensagem: result.providerError ? (result.reason ?? result.message?.providerErrorMessage ?? null) : null,
        detalhe: result.reason ?? null,
      };

      await writeAudit({
        workspaceId: wsId,
        actor: ctx.actor,
        transactionId: txRow.id,
        clientId: client?.id ?? txRow.clientId ?? null,
        afterJson: dispatchPayload,
      });

      return {
        dry_run: false,
        confirmado: true,
        link_wa_me: waLink,
        ...dispatchPayload,
      };
    },
  };
}

export function createLancamentoAtualizarTool(deps?: TransactionUpdateDeps): McpToolDefinition {
  const resolveDeps = () => deps ?? createDbTransactionUpdateDeps();

  return {
    name: "lancamento_atualizar",
    module: "financeiro",
    description:
      "Atualiza campos de um lançamento pendente preservando ID, cliente, contrato e histórico (auditoria com ator e antes/depois). Bloqueia liquidado/abonado/cancelado, bloqueia valor e vencimento se já houver cobrança WhatsApp enviada (descrição/observação continuam permitidas), não mexe em saldo/caixa nem DRE realizado, e cancela mensagens enfileiradas obsoletas sem duplicar. Requer confirmado=true.",
    requiredScope: "financeiro:escrever",
    isWrite: true,
    requiresConfirmation: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        id: { type: "string", description: "UUID obrigatório do lançamento pendente a atualizar." },
        descricao: { type: "string" },
        valor: { type: ["number", "string"], description: "Valor em reais (ex.: 150.50)." },
        valor_centavos: { type: "integer", minimum: 1, description: "Alternativa exata em centavos." },
        vencimento: { type: "string", description: "Nova data de vencimento YYYY-MM-DD." },
        conta_id: {
          type: "string",
          description: "UUID da conta, 'conta_geral'/'sem_conta' ou null.",
        },
        projeto: { type: "string", description: "UUID, nome ou slug do projeto/produto." },
        produto: { type: "string", description: "Alias de 'projeto'." },
        socio_id: { type: "string", description: "Sócio (somente saídas)." },
        fornecedor: { type: "string", description: "Fornecedor (somente saídas)." },
        categoria_id: { type: "string" },
        competencia: { type: "string", description: "Mês de competência YYYY-MM." },
        natureza_receita: { type: "string", enum: ["recorrente", "pontual"] },
        tipo_custo_dre: {
          type: "string",
          enum: ["operacional_fixa", "cpv", "investimento", "pro_labore_dividendos", "marketing", "impostos_taxas"],
        },
        forma_pagamento: {
          type: "string",
          enum: ["pix", "boleto", "cartao", "transferencia", "dinheiro"],
        },
        comprovante_url: { type: "string" },
        observacao: { type: "string" },
        observacao_baixa: { type: "string" },
        pausar_regua_whatsapp: { type: "boolean" },
        external_id: { type: "string" },
        parcela_atual: { type: "integer", minimum: 1 },
        parcela_total: { type: "integer", minimum: 1 },
      },
      required: ["id"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const activeDeps = resolveDeps();
      const plan = await planPendingTransactionUpdate(wsId, args, activeDeps);
      const actorDisplay = formatAuditActorDisplay(ctx.actor);
      const existing = plan.existingMeta.transaction;

      if (!ctx.confirmed) {
        const avisos: string[] = [];
        if (plan.queuedMessagesToCancel.length > 0) {
          avisos.push(
            `${plan.queuedMessagesToCancel.length} mensagem(ns) de cobrança na fila (não enviada(s)) será(ão) cancelada(s) para evitar disparo com dados antigos ou duplicação.`,
          );
        }
        if (plan.changes.length === 0) {
          avisos.push("Os valores informados são iguais aos valores atuais; nenhuma alteração efetiva será gravada.");
        }
        return buildDryRunResponse(
          "lancamento_atualizar",
          `Atualizar lançamento pendente "${existing.description}" (ID ${existing.id}) — ${plan.changes.length} campo(s) alterado(s), sem mexer em saldo/caixa nem DRE realizado.`,
          {
            id: existing.id,
            status_atual: "pendente",
            cliente_id_preservado: existing.clientId ?? null,
            contrato_id_preservado: existing.saleId ?? null,
            ator: actorDisplay,
            mudancas: plan.changes,
            alteracoes: plan.diffMap,
            mensagens_fila_a_cancelar: plan.queuedMessagesToCancel.map((m) => m.id),
            impacta_saldo_caixa: false,
            impacta_dre_realizado: false,
          },
          avisos,
        );
      }

      if (plan.changes.length === 0) {
        return {
          dry_run: false,
          confirmado: true,
          ator: actorDisplay,
          lancamento: formatTransactionMcp(plan.existingMeta, todaySaoPauloISO(activeDeps.now())),
          mudancas: [],
          alteracoes: {},
          mensagens_fila_canceladas: [],
          impacta_saldo_caixa: false,
          impacta_dre_realizado: false,
        };
      }

      const { updated, cancelledMessageIds } = await activeDeps.applyUpdateAndAudit({
        workspaceId: wsId,
        existing,
        patch: plan.patch,
        changes: plan.changes,
        cancelQueuedMessageIds: plan.queuedMessagesToCancel.map((m) => m.id),
        cancelReason: plan.cancelReason,
        actor: ctx.actor,
        paramsJson: args,
      });

      return {
        dry_run: false,
        confirmado: true,
        ator: actorDisplay,
        lancamento: formatTransactionMcp(
          {
            transaction: updated,
            categoryName: plan.existingMeta.categoryName,
            clientName: plan.existingMeta.clientName,
            projectName: plan.resolvedProjectName,
            accountName: plan.resolvedAccountName,
            partnerName: plan.resolvedPartnerName,
          },
          todaySaoPauloISO(activeDeps.now()),
        ),
        mudancas: plan.changes,
        alteracoes: plan.diffMap,
        mensagens_fila_canceladas: cancelledMessageIds,
        impacta_saldo_caixa: false,
        impacta_dre_realizado: false,
      };
    },
  };
}

export const WRITE_TOOLS: McpToolDefinition[] = [
  createLancamentoAtualizarTool(),
  // 1. lancamento_criar
  {
    name: "lancamento_criar",
    description:
      "Cria lançamento de entrada ou saída (único ou parcelado até 48x). Aceita status/status_inicial='liquidado' com data_pagamento (YYYY-MM-DD ou ISO) e forma_pagamento, external_id único, vínculo a contrato/competência e silenciamento de notificações. Requer confirmado=true.",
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
        status: {
          type: "string",
          enum: ["pendente", "liquidado"],
          description: "Status inicial do lançamento ('pendente' ou 'liquidado'). Alias direto de status_inicial.",
        },
        status_inicial: { type: "string", enum: ["pendente", "liquidado"], default: "pendente" },
        data_pagamento: {
          type: "string",
          description: "Data/hora real do pagamento (YYYY-MM-DD ou ISO-8601) quando status/status_inicial='liquidado'. Permite importar pagamentos históricos preservando a data original.",
        },
        external_id: {
          type: "string",
          description: "ID externo/legado único por workspace (evita duplicação em retries ou migração de base antiga).",
        },
        projeto: { type: "string", description: "UUID, nome ou slug do projeto/produto." },
        produto: { type: "string", description: "Alias de 'projeto' (UUID, nome ou slug do produto/projeto)." },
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
        enviar_mensagem_cliente: {
          type: "boolean",
          description: "true envia recibo WhatsApp ao cliente; false cria sem enviar mensagem ao cliente. Obrigatório se entrada liquidada com cliente e perguntar_antes_enviar_cliente ativo.",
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
      const rawStatusArg =
        args.status !== undefined && args.status !== null && String(args.status).trim() !== ""
          ? String(args.status).trim()
          : null;
      const rawStatusInicialArg =
        args.status_inicial !== undefined && args.status_inicial !== null && String(args.status_inicial).trim() !== ""
          ? String(args.status_inicial).trim()
          : null;
      if (
        rawStatusArg &&
        rawStatusInicialArg &&
        normalizeTxStatusToDb(rawStatusArg) !== normalizeTxStatusToDb(rawStatusInicialArg)
      ) {
        throw new FinanceDomainError(
          "validacao",
          `Campos 'status' ("${rawStatusArg}") e 'status_inicial' ("${rawStatusInicialArg}") possuem valores conflitantes.`,
          { campo: "status", status: rawStatusArg, status_inicial: rawStatusInicialArg },
        );
      }
      const chosenStatus = rawStatusArg ?? rawStatusInicialArg;
      const statusDb = chosenStatus ? normalizeTxStatusToDb(chosenStatus) : "pending";
      if (statusDb !== "pending" && statusDb !== "paid") {
        throw new FinanceDomainError(
          "validacao",
          `Valor inválido para o campo 'status': "${chosenStatus}". Use 'pendente' ou 'liquidado'.`,
          { campo: "status", permitidos: ["pendente", "liquidado"] },
        );
      }
      const explicitPaidAt = parseOptionalPaymentDate(args.data_pagamento, "data_pagamento");
      if (explicitPaidAt && statusDb !== "paid") {
        throw new FinanceDomainError(
          "validacao",
          "Campo 'data_pagamento' exige status='liquidado' (ou status_inicial='liquidado'). Não informe data_pagamento em lançamento pendente.",
          { campo: "data_pagamento", status: chosenStatus ?? "pendente" },
        );
      }
      const todayISO = todaySaoPauloISO();
      const paidAtDateISO = explicitPaidAt ? formatDateISO(explicitPaidAt) : null;
      const isHistoricalPaid = statusDb === "paid" && Boolean(paidAtDateISO && paidAtDateISO < todayISO);
      const rawExternalId = typeof args.external_id === "string" && args.external_id.trim() ? args.external_id.trim() : null;
      const atualizarSaldoConta = args.atualizar_saldo_conta !== false;
      const explicitSendClientMessage = parseOptionalClientMessageArg(args.enviar_mensagem_cliente);
      if (explicitSendClientMessage === true && args.silenciar_notificacoes === true) {
        throw new FinanceDomainError(
          "validacao",
          "Parâmetros conflitantes: não é possível informar enviar_mensagem_cliente=true junto com silenciar_notificacoes=true.",
          { campos: ["enviar_mensagem_cliente", "silenciar_notificacoes"] },
        );
      }
      const silenciarNotificacoes =
        args.silenciar_notificacoes === true ||
        (args.silenciar_notificacoes !== false && explicitSendClientMessage !== true && (isHistoricalPaid || Boolean(rawExternalId)));

      const costTypeDb = normalizeCostTypeToDb(args.tipo_custo_dre as string | undefined, dbType);
      const paymentMethodDb = normalizePaymentMethodToDb(args.forma_pagamento as string | undefined);
      const rawProj = args.projeto !== undefined && args.projeto !== null && String(args.projeto).trim() !== "" ? String(args.projeto).trim() : null;
      const rawProd = args.produto !== undefined && args.produto !== null && String(args.produto).trim() !== "" ? String(args.produto).trim() : null;
      if (rawProj && rawProd && normalizeSlug(rawProj) !== normalizeSlug(rawProd)) {
        throw new FinanceDomainError(
          "validacao",
          `Campos 'projeto' ("${rawProj}") e 'produto' ("${rawProd}") possuem valores conflitantes.`,
          { campo: "projeto", projeto: rawProj, produto: rawProd },
        );
      }
      const { projectId, projectName } = await resolveProjectId(wsId, rawProj ?? rawProd);

      let clientName: string | null = null;
      let clientId: string | null = null;
      let clientRow: Awaited<ReturnType<typeof verifyClientExists>> | null = null;
      if (dbType === "inflow" && args.cliente_id) {
        const c = await verifyClientExists(wsId, String(args.cliente_id));
        if (
          isNonBillableClientType(c.clientType) &&
          (statusDb === "pending" || args.natureza_receita === "recorrente")
        ) {
          throw new FinanceDomainError(
            "conflito_estado",
            `Cliente "${c.name}" é classificado como ${c.clientType} (não cobrável) e não gera mensalidade nem lançamento de cobrança. Converta para normal via cliente_editar antes de gerar cobranças.`,
            { cliente_id: c.id, tipo_cliente: c.clientType },
          );
        }
        clientRow = c;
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
          status: effectiveStatus === "paid" ? "liquidado" : "pendente",
          status_inicial: effectiveStatus === "paid" ? "liquidado" : "pendente",
          forma_pagamento: paymentMethodDb ? (args.forma_pagamento ?? paymentMethodDb) : null,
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

      const firstPaidPlanned = planned.find((p) => p.status_inicial === "liquidado" && !p.exige_alcada) ?? null;
      let clientMsgDecision: ClientMessageDecisionResult | null = null;
      if (dbType === "inflow" && clientRow && firstPaidPlanned) {
        const policySettings = await loadClientMessagingSettings(wsId);
        const eligibility = evaluateClientReceiptEligibility(clientRow, policySettings);
        const receiptPreview = eligibility.eligible
          ? composeReceipt(
              {
                description: firstPaidPlanned.descricao,
                amount: firstPaidPlanned.valor_centavos,
                paidAt: firstPaidPlanned.paidAtDate ?? new Date(),
              },
              clientRow,
              policySettings,
            ).text
          : null;
        clientMsgDecision = resolveClientMessageDecision({
          explicitSend: explicitSendClientMessage,
          silenced: silenciarNotificacoes,
          wouldSendClientMessage: eligibility.eligible,
          confirmBeforeClientMessage: policySettings.confirmBeforeClientMessage,
          defaultWhenUnconfirmed: policySettings.receiptEnabled,
          recipientName: clientRow.name,
          recipientPhone: eligibility.recipientPhone,
          messageKindLabel: "recibo de pagamento",
          previewText: receiptPreview,
          notEligibleReason: eligibility.reason,
        });
        if (clientMsgDecision.dryRunAviso) {
          avisos.push(clientMsgDecision.dryRunAviso);
        }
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
            mensagem_cliente: clientMsgDecision?.mcpPreview ?? null,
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

      if (clientMsgDecision) {
        assertClientMessageDecisionConfirmed(clientMsgDecision, "lancamento_criar");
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

      const createdResult = await db.transaction(async (tx) => {
        const list = [];
        const referralOutcomes: ReferralPaymentOutcome[] = [];
        let clientReceiptQueued = false;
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

          if (row.type === "inflow" && row.clientId && row.status === "paid") {
            const outcome = await processReferralOnPaymentInTx(tx, {
              workspaceId: wsId,
              transaction: row,
              isPartial: false,
              actor: ctx.actor,
            });
            if (outcome) referralOutcomes.push(outcome);
          }

          if (!silenciarNotificacoes) {
            if (row.type === "outflow") {
              if (row.costType === "partner_withdrawal" && row.status === "paid") {
                await enqueueWithdrawalAlert(tx, wsId, row, ctx.actor.userId ?? null);
              } else if (i === 0 || row.status === "paid") {
                await enqueueExpenseAlert(tx, wsId, row, ctx.actor.userId ?? null, true);
              }
            } else if (row.type === "inflow") {
              if (row.status === "paid" && row.clientId) {
                const queued = await enqueuePaymentReceipt(tx, wsId, row, {
                  sendClientReceipt: clientMsgDecision ? clientMsgDecision.shouldSend : explicitSendClientMessage,
                });
                if (queued) clientReceiptQueued = true;
              } else if (i === 0 || row.status === "paid") {
                await enqueueMovementAlert(tx, wsId, row, ctx.actor.userId ?? null, row.status === "paid" ? "paid" : "registered");
              }
            }
          }
          list.push(row);
        }

        if (dbType === "inflow" && clientId && revenueType === "recurring" && list.some((r) => r.status === "pending")) {
          const appliedCredits = await applyPendingReferralCreditsForClientInTx(tx, {
            workspaceId: wsId,
            referrerClientId: clientId,
            actor: ctx.actor,
          });
          if (appliedCredits.length > 0) {
            const updatedById = new Map(appliedCredits.map((a) => [a.abonadoTransaction.id, a.abonadoTransaction]));
            for (let idx = 0; idx < list.length; idx++) {
              const repl = updatedById.get(list[idx].id);
              if (repl) list[idx] = repl;
            }
          }
        }

        return { list, referralOutcomes, clientReceiptQueued };
      });
      const created = createdResult.list;

      if (!silenciarNotificacoes) {
        triggerImmediateWorker();
      }
      return {
        dry_run: false,
        confirmado: true,
        quantidade_criada: created.length,
        alcada_necessaria: created.some((r) => r.approvalStatus === "pending_approval"),
        enviar_mensagem_cliente: clientMsgDecision ? clientMsgDecision.shouldSend : false,
        mensagem_cliente_enviada: createdResult.clientReceiptQueued,
        total: moneyFields(totalCents),
        lancamentos: created.map((r) => formatTransactionMcp({ transaction: r }, todayISO)),
        indicacoes_processadas: createdResult.referralOutcomes.map((o) => ({
          indicacao_id: o.indicacao.id,
          status: o.indicacao.status,
          lancamento_abonado_id: o.abonadoTransaction?.id ?? null,
          credito_aguardando_proxima_mensalidade: o.creditStoredForFutureCharge,
        })),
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
      if (isAbonadoTransaction(existing) && (touchesFinancialFields || args.pausar_regua_whatsapp === false)) {
        throw new FinanceDomainError(
          "conflito_estado",
          "Lançamento abonado não pode ter valor, conta, vencimento nem reativação da régua WhatsApp alterados.",
          { id: existing.id, status: "abonado", motivo_abono: existing.motivoAbono ?? null },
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
        enviar_mensagem_cliente: {
          type: "boolean",
          description: "true envia recibo WhatsApp ao cliente; false liquida sem enviar mensagem ao cliente. Obrigatório em entradas de cliente se perguntar_antes_enviar_cliente estiver ativo.",
        },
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
      if (isAbonadoTransaction(existing)) {
        throw new FinanceDomainError(
          "conflito_estado",
          "Este lançamento está abonado (indicação/cortesia) e não pode ser baixado como receita.",
          {
            id: existing.id,
            status: "abonado",
            indicacao_id: existing.indicacaoId ?? null,
            motivo_abono: existing.motivoAbono ?? null,
          },
        );
      }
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

      const explicitSendClientMessage = parseOptionalClientMessageArg(args.enviar_mensagem_cliente);
      let clientMsgDecision: ClientMessageDecisionResult | null = null;
      if (existing.type === "inflow" && existing.clientId) {
        const [[client], policySettings] = await Promise.all([
          db.select().from(clientsTable).where(and(eq(clientsTable.id, existing.clientId), eq(clientsTable.workspaceId, wsId))).limit(1),
          loadClientMessagingSettings(wsId),
        ]);
        const eligibility = evaluateClientReceiptEligibility(client, policySettings);
        const receiptPreview = eligibility.eligible && client
          ? composeReceipt(
              {
                description: existing.description,
                amount: receivedCents,
                paidAt: parseOptionalPaymentDate(paidAtStr, "data_pagamento") ?? new Date(),
              },
              client,
              policySettings,
            ).text
          : null;
        clientMsgDecision = resolveClientMessageDecision({
          explicitSend: explicitSendClientMessage,
          wouldSendClientMessage: eligibility.eligible,
          confirmBeforeClientMessage: policySettings.confirmBeforeClientMessage,
          defaultWhenUnconfirmed: policySettings.receiptEnabled,
          recipientName: client?.name ?? null,
          recipientPhone: eligibility.recipientPhone,
          messageKindLabel: "recibo de pagamento",
          previewText: receiptPreview,
          notEligibleReason: eligibility.reason,
        });
      }

      if (!ctx.confirmed) {
        const delta = existing.type === "inflow" ? receivedCents : -receivedCents;
        const avisos: string[] = [];
        if (isPartial) {
          avisos.push(`Será gerado automaticamente um novo lançamento pendente de ${formatBRL(remainderCents)} com o saldo restante.`);
        }
        if (clientMsgDecision?.dryRunAviso) {
          avisos.push(clientMsgDecision.dryRunAviso);
        }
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
            mensagem_cliente: clientMsgDecision?.mcpPreview ?? null,
            conta: account
              ? {
                  id: account.id,
                  nome: account.name,
                  saldo_atual: moneyFields(account.currentBalance),
                  saldo_projetado: moneyFields(account.currentBalance + delta),
                }
              : null,
          },
          avisos,
        );
      }

      if (clientMsgDecision) {
        assertClientMessageDecisionConfirmed(clientMsgDecision, "lancamento_baixar");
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
        sendClientReceipt: clientMsgDecision ? clientMsgDecision.shouldSend : explicitSendClientMessage,
        actor: ctx.actor,
      });

      const todayISO = todaySaoPauloISO();
      return {
        dry_run: false,
        confirmado: true,
        baixa_parcial: result.partial,
        enviar_mensagem_cliente: clientMsgDecision ? clientMsgDecision.shouldSend : false,
        mensagem_cliente_enviada: result.clientReceiptQueued,
        lancamento: formatTransactionMcp({ transaction: result.transaction }, todayISO),
        saldo_restante_lancamento: result.remainderTransaction
          ? formatTransactionMcp({ transaction: result.remainderTransaction }, todayISO)
          : null,
        indicacao_abono: result.referralOutcome
          ? {
              indicacao_id: result.referralOutcome.indicacao.id,
              status: result.referralOutcome.indicacao.status,
              valor_abono:
                result.referralOutcome.indicacao.valorAbonoCentavos !== null
                  ? moneyFields(result.referralOutcome.indicacao.valorAbonoCentavos)
                  : null,
              credito_aguardando_proxima_mensalidade: result.referralOutcome.creditStoredForFutureCharge,
              lancamento_abonado_id: result.referralOutcome.abonadoTransaction?.id ?? null,
              vencimento_abonado: result.referralOutcome.abonadoTransaction
                ? formatDateISO(result.referralOutcome.abonadoTransaction.dueDate)
                : null,
              motivo_abono: result.referralOutcome.abonadoTransaction?.motivoAbono ?? null,
            }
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
        indicacao_reversao: result.referralReversal
          ? {
              indicacao_id: result.referralReversal.indicacao.id,
              status_atual: result.referralReversal.indicacao.status,
              abono_desfeito: result.referralReversal.undone,
              lancamento_indicador_restaurado_id: result.referralReversal.restoredTransactionId,
              detalhe: result.referralReversal.reason,
            }
          : null,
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
    description:
      "Cadastra um novo cliente na carteira financeira. Aceita tipo_cliente (normal, beta_tester, cortesia, interno, teste; padrão normal) e indicado_por_cliente_id opcional.",
    requiredScope: "clientes:escrever",
    isWrite: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        nome: { type: "string" },
        tipo_cliente: {
          type: "string",
          enum: [...CLIENT_TYPES],
          default: "normal",
          description: "Classificação comercial: normal (pagante), beta_tester, cortesia, interno ou teste.",
        },
        cpf_cnpj: { type: "string" },
        email: { type: "string" },
        whatsapp: { type: "string" },
        responsavel_id: { type: "string" },
        produto: { type: "string" },
        autoriza_whatsapp: { type: "boolean", default: false },
        indicado_por_cliente_id: {
          type: "string",
          description: "UUID opcional do cliente que indicou este novo cliente (gera 1 mensalidade abonada para o indicador após o 1º pagamento real).",
        },
        observacoes: { type: "string" },
      },
      required: ["nome"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const nome = String(args.nome ?? "").trim();
      if (!nome) throw new FinanceDomainError("validacao", "nome é obrigatório.");
      const clientType = normalizeClientType(args.tipo_cliente, "normal");
      const isNonBillable = isNonBillableClientType(clientType);
      const { projectId, projectName } = await resolveProjectId(wsId, args.produto);

      let referrer: Awaited<ReturnType<typeof verifyClientExists>> | null = null;
      if (args.indicado_por_cliente_id !== undefined && args.indicado_por_cliente_id !== null && String(args.indicado_por_cliente_id).trim() !== "") {
        referrer = await verifyClientExists(wsId, String(args.indicado_por_cliente_id).trim());
        if (referrer.status !== "active") {
          throw new FinanceDomainError(
            "conflito_estado",
            `Cliente indicador "${referrer.name}" está inativo/cancelado e não pode registrar nova indicação.`,
            { cliente_indicador_id: referrer.id, status: referrer.status },
          );
        }
      }

      if (!ctx.confirmed) {
        return buildDryRunResponse(
          "cliente_criar",
          `Cadastrar cliente "${nome}" (${clientType})${referrer ? ` (indicado por ${referrer.name})` : ""}.`,
          {
            nome,
            tipo_cliente: clientType,
            cobravel: !isNonBillable,
            cpf_cnpj: args.cpf_cnpj ?? null,
            email: args.email ?? null,
            whatsapp: args.whatsapp ?? null,
            produto: projectName,
            autoriza_whatsapp: args.autoriza_whatsapp === true,
            indicado_por: referrer ? { id: referrer.id, nome: referrer.name } : null,
          },
          isNonBillable
            ? [
                `Cliente ${clientType} ficará ativo no produto, mas não gera mensalidades/cobranças, não entra na régua WhatsApp e não contabiliza em MRR, DRE, ticket médio, previsão ou inadimplência.`,
              ]
            : [],
        );
      }

      const createdResult = await db.transaction(async (tx) => {
        const [c] = await tx
          .insert(clientsTable)
          .values({
            workspaceId: wsId,
            name: nome,
            clientType,
            document: args.cpf_cnpj ? String(args.cpf_cnpj).trim() : null,
            email: args.email ? String(args.email).trim() : null,
            phone: args.whatsapp ? String(args.whatsapp).trim() : null,
            responsibleUserId: isUuid(args.responsavel_id) ? args.responsavel_id : null,
            projectId,
            indicadoPorClienteId: referrer?.id ?? null,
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

        let indicacao = null;
        if (referrer) {
          const reg = await registerReferralInTx(tx, {
            workspaceId: wsId,
            clienteIndicadorId: referrer.id,
            clienteIndicadoId: c.id,
            actor: ctx.actor,
            triggerIfAlreadyPaid: false,
          });
          indicacao = reg.indicacao;
        }
        return { client: c, indicacao };
      });

      return {
        dry_run: false,
        confirmado: true,
        tipo_cliente: createdResult.client.clientType,
        cobravel: !isNonBillableClientType(createdResult.client.clientType),
        data_conversao: formatDateISO(createdResult.client.convertedToNormalAt),
        cliente: createdResult.client,
        indicacao: createdResult.indicacao
          ? {
              id: createdResult.indicacao.id,
              cliente_indicador_id: createdResult.indicacao.clienteIndicadorId,
              cliente_indicado_id: createdResult.indicacao.clienteIndicadoId,
              status: createdResult.indicacao.status,
            }
          : null,
      };
    },
  },

  // 8. cliente_editar
  {
    name: "cliente_editar",
    description:
      "Atualiza ficha cadastral de um cliente (nome, tipo_cliente, CPF/CNPJ, e-mail, WhatsApp, produto, status, autorização WhatsApp, indicado_por_cliente_id). Suporta conversão entre normal e beta_tester/cortesia/interno/teste (cancelando cobranças futuras sem tocar histórico pago, ou gerando mensalidades apenas a partir da data_conversao sem retroativo).",
    requiredScope: "clientes:escrever",
    isWrite: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        id: { type: "string" },
        nome: { type: "string" },
        tipo_cliente: {
          type: "string",
          enum: [...CLIENT_TYPES],
          description: "Classificação comercial: normal, beta_tester, cortesia, interno ou teste.",
        },
        data_conversao: {
          type: "string",
          description: "YYYY-MM-DD opcional ao converter beta_tester/cortesia para normal (padrão: hoje). Mensalidades passam a ser geradas apenas dessa data em diante, sem retroativo.",
        },
        gerar_cobrancas: {
          type: "boolean",
          default: true,
          description: "Usado ao converter para normal: true (padrão) gera mensalidades futuras a partir da data_conversao para contratos de referência ativos.",
        },
        cpf_cnpj: { type: "string" },
        email: { type: "string" },
        whatsapp: { type: "string" },
        responsavel_id: { type: "string" },
        produto: { type: "string" },
        status: { type: "string", enum: ["active", "inactive", "ativo", "inativo"] },
        autoriza_whatsapp: { type: "boolean" },
        indicado_por_cliente_id: { type: "string", description: "UUID opcional do cliente indicador." },
        cancelar_vencidos: { type: "boolean", default: false, description: "Usado somente ao inativar/cancelar cliente: true cancela também lançamentos vencidos." },
        motivo: { type: "string", description: "Motivo opcional (usado ao inativar/cancelar cliente)." },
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
      let newReferrer: Awaited<ReturnType<typeof verifyClientExists>> | null = null;
      if (args.indicado_por_cliente_id !== undefined && args.indicado_por_cliente_id !== null && String(args.indicado_por_cliente_id).trim() !== "") {
        const refId = String(args.indicado_por_cliente_id).trim();
        if (refId === existing.id) {
          throw new FinanceDomainError("validacao", "Um cliente não pode indicar a si mesmo.");
        }
        newReferrer = await verifyClientExists(wsId, refId);
        if (newReferrer.status !== "active") {
          throw new FinanceDomainError("conflito_estado", `Cliente indicador "${newReferrer.name}" está inativo/cancelado.`);
        }
        diff.indicado_por_cliente_id = { antes: existing.indicadoPorClienteId, depois: newReferrer.id };
      }
      if (args.observacoes !== undefined) {
        patch.notes = args.observacoes ? String(args.observacoes).trim() : null;
        diff.observacoes = { antes: existing.notes, depois: patch.notes };
      }

      const previousClientType = normalizeClientType(existing.clientType, "normal");
      const targetClientType =
        args.tipo_cliente !== undefined ? normalizeClientType(args.tipo_cliente) : previousClientType;
      const conversionDateISO =
        args.data_conversao !== undefined && args.data_conversao !== null && String(args.data_conversao).trim() !== ""
          ? formatDateISO(parseIsoDateToNoonUtc(args.data_conversao, "data_conversao"))
          : null;
      const transitionPlan = planClientTypeTransition({
        previousType: previousClientType,
        nextType: targetClientType,
        conversionDateISO,
      });
      if (transitionPlan.changed) {
        diff.tipo_cliente = { antes: previousClientType, depois: targetClientType };
        if (transitionPlan.effectiveConversionDateISO) {
          diff.data_conversao = { antes: formatDateISO(existing.convertedToNormalAt), depois: transitionPlan.effectiveConversionDateISO };
        }
      }

      const willCancelClient = patch.status === "inactive" && existing.status !== "inactive";

      if (!ctx.confirmed) {
        const avisos: string[] = [];
        if (willCancelClient) {
          avisos.push(
            "Ao cancelar/inativar o cliente, serão cancelados automaticamente seus contratos ativos (reduzindo o MRR), lançamentos futuros pendentes, créditos de abono não usados como indicador e indicações aguardando primeiro pagamento em que ele é o indicado.",
          );
        }
        if (transitionPlan.direction === "to_non_billable" || transitionPlan.direction === "between_non_billable") {
          avisos.push(
            `Ao alterar para ${targetClientType}, o cliente permanece ativo no produto, seus contratos ficam marcados como não cobráveis (apenas referência histórica), cobranças futuras pendentes são canceladas, o histórico pago é preservado, a régua WhatsApp é bloqueada e o cliente sai imediatamente do MRR, DRE, ticket médio, previsão e inadimplência.`,
          );
        } else if (transitionPlan.direction === "to_normal") {
          avisos.push(
            `Conversão de ${previousClientType} para normal com data_conversao=${transitionPlan.effectiveConversionDateISO}: contratos de referência ativos voltarão a ser cobráveis e mensalidades serão geradas somente de ${transitionPlan.effectiveConversionDateISO} em diante, sem nenhuma cobrança retroativa do período anterior.`,
          );
        }
        return buildDryRunResponse(
          "cliente_editar",
          `${willCancelClient ? "Cancelar/inativar e atualizar" : transitionPlan.changed ? `Alterar tipo (${previousClientType} -> ${targetClientType}) e atualizar` : "Atualizar"} cliente "${existing.name}".`,
          {
            cliente_id: existing.id,
            tipo_cliente_atual: previousClientType,
            tipo_cliente_novo: targetClientType,
            data_conversao: transitionPlan.effectiveConversionDateISO ?? formatDateISO(existing.convertedToNormalAt),
            alteracoes: diff,
          },
          avisos,
        );
      }

      const updatedResult = await db.transaction(async (tx) => {
        const nonStatusPatch = { ...patch };
        if (willCancelClient) {
          delete nonStatusPatch.status;
          delete nonStatusPatch.whatsappOptIn;
          delete nonStatusPatch.whatsappOptInAt;
        }
        let c = existing;
        if (Object.keys(nonStatusPatch).length > 1) {
          [c] = await tx.update(clientsTable).set(nonStatusPatch).where(eq(clientsTable.id, existing.id)).returning();
        } else if (!willCancelClient && !transitionPlan.changed) {
          [c] = await tx.update(clientsTable).set(patch).where(eq(clientsTable.id, existing.id)).returning();
        }

        let conversaoTipo = null;
        if (transitionPlan.changed) {
          conversaoTipo = await applyClientTypeTransitionInTx(tx, {
            workspaceId: wsId,
            client: c,
            nextType: targetClientType,
            conversionDateISO,
            generateChargesOnConvertToNormal: args.gerar_cobrancas !== false,
            reason: typeof args.motivo === "string" ? args.motivo.trim() : null,
          });
          c = conversaoTipo.client;
        }

        let cancelamento = null;
        let indicacao = null;
        if (willCancelClient) {
          cancelamento = await cancelClientInTx(tx, {
            workspaceId: wsId,
            clientId: existing.id,
            reason: typeof args.motivo === "string" ? args.motivo.trim() : "Cliente inativado via cliente_editar",
            cancelOverdue: args.cancelar_vencidos === true,
            actor: ctx.actor,
          });
          c = cancelamento.client;
        } else if (newReferrer && newReferrer.id !== existing.indicadoPorClienteId) {
          const reg = await registerReferralInTx(tx, {
            workspaceId: wsId,
            clienteIndicadorId: newReferrer.id,
            clienteIndicadoId: existing.id,
            actor: ctx.actor,
            allowAttachExistingSameReferrer: true,
            triggerIfAlreadyPaid: true,
          });
          indicacao = reg.indicacao;
          [c] = await tx.select().from(clientsTable).where(eq(clientsTable.id, existing.id)).limit(1);
        }

        await recordFinanceAudit(tx, {
          workspaceId: wsId,
          actor: ctx.actor,
          action: transitionPlan.changed ? "client_type_changed" : "updated",
          entityType: "client",
          entityId: c.id,
          paramsJson: args,
          beforeJson: existing as unknown as Record<string, unknown>,
          afterJson: c as unknown as Record<string, unknown>,
        });
        return { client: c, cancelamento, indicacao, conversaoTipo };
      });

      return {
        dry_run: false,
        confirmado: true,
        alteracoes: diff,
        tipo_cliente: updatedResult.client.clientType,
        cobravel: !isNonBillableClientType(updatedResult.client.clientType),
        data_conversao: formatDateISO(updatedResult.client.convertedToNormalAt),
        cliente: updatedResult.client,
        conversao_tipo_cliente: updatedResult.conversaoTipo
          ? {
              tipo_anterior: updatedResult.conversaoTipo.previousType,
              tipo_novo: updatedResult.conversaoTipo.newType,
              direcao: updatedResult.conversaoTipo.direction,
              data_conversao: updatedResult.conversaoTipo.convertedToNormalAt,
              contratos_marcados_nao_cobraveis: updatedResult.conversaoTipo.nonBillableContractsCount,
              contratos_reativados_para_cobranca: updatedResult.conversaoTipo.reEnabledContractsCount,
              lancamentos_futuros_cancelados: updatedResult.conversaoTipo.cancelledFutureTransactionsCount,
              lancamentos_pagos_preservados: updatedResult.conversaoTipo.preservedPaidTransactionsCount,
              mensagens_whatsapp_bloqueadas: updatedResult.conversaoTipo.pausedWhatsAppMessagesCount,
              mensalidades_geradas_pos_conversao: updatedResult.conversaoTipo.generatedChargesCount,
              primeiro_vencimento_gerado: updatedResult.conversaoTipo.firstGeneratedDueDate,
            }
          : null,
        cancelamento: updatedResult.cancelamento
          ? {
              vendas_canceladas: updatedResult.cancelamento.cancelledSalesCount,
              contratos_cancelados: updatedResult.cancelamento.cancelledContractsCount,
              lancamentos_futuros_cancelados: updatedResult.cancelamento.cancelledFutureTransactionsCount,
              creditos_abono_cancelados: updatedResult.cancelamento.cancelledReferrerCreditsCount,
              indicacoes_como_indicado_canceladas: updatedResult.cancelamento.cancelledReferredIndicationsCount,
            }
          : null,
        indicacao: updatedResult.indicacao
          ? {
              id: updatedResult.indicacao.id,
              status: updatedResult.indicacao.status,
              cliente_indicador_id: updatedResult.indicacao.clienteIndicadorId,
            }
          : null,
      };
    },
  },

  // 9. venda_criar
  {
    name: "venda_criar",
    description:
      "Cria uma nova venda (cliente existente ou novo), configurando setup/entrada (à vista, parcelado ou marcos) e/ou mensalidade recorrente com exatamente duracao_meses cobranças geradas nas datas certas. Aceita indicado_por_cliente_id (no nível raiz e/ou em novo_cliente) e primeiro_mes_gratis opcional.",
    requiredScope: "clientes:escrever",
    isWrite: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        cliente_id: { type: "string" },
        indicado_por_cliente_id: {
          type: "string",
          description: "UUID opcional do cliente que indicou este cliente/venda (gera abono de 1 mensalidade após o 1º pagamento real).",
        },
        novo_cliente: {
          type: "object",
          properties: {
            nome: { type: "string" },
            whatsapp: { type: "string" },
            email: { type: "string" },
            cpf_cnpj: { type: "string" },
            tipo_cliente: { type: "string", enum: [...CLIENT_TYPES], default: "normal" },
            autoriza_whatsapp: { type: "boolean" },
            indicado_por_cliente_id: {
              type: "string",
              description: "UUID opcional do cliente que indicou o novo cliente.",
            },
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
        primeiro_mes_gratis: {
          type: "boolean",
          default: false,
          description: "Se true, marca a 1ª mensalidade como cortesia abonada (sem cobrança e sem disparar abono de indicação até o pagamento da 1ª mensalidade real).",
        },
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
      const novoCliente = args.novo_cliente as
        | {
            nome?: string;
            whatsapp?: string;
            email?: string;
            cpf_cnpj?: string;
            tipo_cliente?: string;
            autoriza_whatsapp?: boolean;
            indicado_por_cliente_id?: string;
          }
        | undefined;
      if (!existingClient && !novoCliente?.nome?.trim()) {
        throw new FinanceDomainError("validacao", "Informe cliente_id ou novo_cliente.nome.");
      }
      const targetClientType = existingClient
        ? normalizeClientType(existingClient.clientType, "normal")
        : normalizeClientType(novoCliente?.tipo_cliente, "normal");
      const isBillableClient = !isNonBillableClientType(targetClientType);

      const topRefRaw =
        args.indicado_por_cliente_id !== undefined && args.indicado_por_cliente_id !== null && String(args.indicado_por_cliente_id).trim() !== ""
          ? String(args.indicado_por_cliente_id).trim()
          : null;
      const nestedRefRaw =
        novoCliente?.indicado_por_cliente_id !== undefined &&
        novoCliente?.indicado_por_cliente_id !== null &&
        String(novoCliente.indicado_por_cliente_id).trim() !== ""
          ? String(novoCliente.indicado_por_cliente_id).trim()
          : null;
      if (topRefRaw && nestedRefRaw && topRefRaw !== nestedRefRaw) {
        throw new FinanceDomainError("validacao", "indicado_por_cliente_id divergente entre o campo raiz e novo_cliente.");
      }
      const explicitReferrerId = topRefRaw ?? nestedRefRaw;
      let referrer: Awaited<ReturnType<typeof verifyClientExists>> | null = null;
      if (explicitReferrerId) {
        if (existingClient && explicitReferrerId === existingClient.id) {
          throw new FinanceDomainError("validacao", "Um cliente não pode indicar a si mesmo.");
        }
        referrer = await verifyClientExists(wsId, explicitReferrerId);
        if (referrer.status !== "active") {
          throw new FinanceDomainError(
            "conflito_estado",
            `Cliente indicador "${referrer.name}" está inativo/cancelado e não pode registrar nova indicação.`,
            { cliente_indicador_id: referrer.id, status: referrer.status },
          );
        }
      }

      const primeiroMesGratis = args.primeiro_mes_gratis === true;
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
      const totalMensalidadesCents = monthlySchedule.reduce(
        (s, m, idx) => s + (primeiroMesGratis && idx === 0 ? 0 : m.valor_centavos),
        0,
      );
      const totalContratoCents = totalSetupCents + totalMensalidadesCents;
      const gerarCobrancas = isBillableClient && args.gerar_cobrancas !== false;
      const explicitGeradoAte =
        typeof args.gerado_ate === "string" && /^\d{4}-\d{2}$/.test(args.gerado_ate.trim())
          ? args.gerado_ate.trim()
          : null;
      const effectiveGeneratedThrough =
        explicitGeradoAte ??
        (monthlySchedule.length > 0 ? monthlySchedule[monthlySchedule.length - 1].competencia : todaySaoPauloISO().slice(0, 7));

      const dryRunAvisos: string[] = [];
      if (!isBillableClient) {
        dryRunAvisos.push(
          `Cliente classificado como ${targetClientType} (não cobrável): o contrato será salvo apenas como referência histórica (cobravel=false), sem gerar nenhuma cobrança e sem contabilizar em MRR, DRE ou previsão.`,
        );
      } else if (!gerarCobrancas) {
        dryRunAvisos.push(
          "gerar_cobrancas=false: nenhum lançamento financeiro será criado agora. Use lancamento_criar ou importacao_lote com contrato_id/item_contrato_id para importar o histórico sem duplicação.",
        );
      }
      if (primeiroMesGratis && monthlySchedule.length > 0) {
        dryRunAvisos.push(
          "primeiro_mes_gratis=true: a 1ª mensalidade será marcada como abonada (cortesia de conversão, sem cobrança) e NÃO disparará abono de indicação até o pagamento da 1ª mensalidade paga.",
        );
      }
      if (referrer) {
        dryRunAvisos.push(
          `Indicação registrada para "${referrer.name}": o abono de 1 mensalidade será gerado somente quando "${clientName}" pagar sua primeira mensalidade efetiva.`,
        );
      }

      if (!ctx.confirmed) {
        return buildDryRunResponse(
          "venda_criar",
          gerarCobrancas
            ? `Criar venda (${tipoVenda}) para ${clientName}${projectName ? ` — ${projectName}` : ""}: total do contrato ${formatBRL(totalContratoCents)} (${entryParcels.length} parcela(s) de setup + ${monthlySchedule.length} mensalidade(s)${primeiroMesGratis ? ", 1º mês grátis" : ""}).`
            : `Cadastrar APENAS contrato (${tipoVenda}) para ${clientName}${projectName ? ` — ${projectName}` : ""} SEM gerar cobranças (gerar_cobrancas=false, gerado_ate=${effectiveGeneratedThrough}).`,
          {
            cliente: existingClient ? { id: existingClient.id, nome: existingClient.name, novo: false } : { nome: clientName, novo: true },
            indicado_por: referrer ? { id: referrer.id, nome: referrer.name } : null,
            primeiro_mes_gratis: primeiroMesGratis,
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
              ? monthlySchedule.map((m, idx) => ({
                  parcela: `${m.parcela}/${m.total}`,
                  competencia: m.competencia,
                  vencimento: formatDateISO(m.vencimento),
                  status_inicial: primeiroMesGratis && idx === 0 ? "abonado" : "pendente",
                  cortesia_primeiro_mes_gratis: primeiroMesGratis && idx === 0,
                  ...moneyFields(m.valor_centavos),
                }))
              : [],
          },
          dryRunAvisos,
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
              clientType: targetClientType,
              phone: novoCliente?.whatsapp?.trim() || null,
              email: novoCliente?.email?.trim() || null,
              document: novoCliente?.cpf_cnpj?.trim() || null,
              whatsappOptIn: novoCliente?.autoriza_whatsapp === true,
              whatsappOptInAt: novoCliente?.autoriza_whatsapp === true ? new Date() : null,
              indicadoPorClienteId: referrer?.id ?? null,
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
            isBillable: isBillableClient,
            notes: args.observacoes ? String(args.observacoes).trim() : null,
          })
          .returning();

        // Register or attach referral record for this sale
        let indicacaoRecord = null;
        if (referrer) {
          const reg = await registerReferralInTx(tx, {
            workspaceId: wsId,
            clienteIndicadorId: referrer.id,
            clienteIndicadoId: clientId,
            vendaIndicadoId: sale.id,
            allowAttachExistingSameReferrer: true,
            triggerIfAlreadyPaid: false,
            actor: ctx.actor,
          });
          indicacaoRecord = reg.indicacao;
        } else if (existingClient?.indicadoPorClienteId) {
          const [waitingInd] = await tx
            .select()
            .from(indicacoesTable)
            .where(
              and(
                eq(indicacoesTable.workspaceId, wsId),
                eq(indicacoesTable.clienteIndicadoId, clientId),
                ne(indicacoesTable.status, "cancelada"),
              ),
            )
            .limit(1);
          if (waitingInd && !waitingInd.vendaIndicadoId) {
            const [linked] = await tx
              .update(indicacoesTable)
              .set({ vendaIndicadoId: sale.id, updatedAt: new Date() })
              .where(eq(indicacoesTable.id, waitingInd.id))
              .returning();
            indicacaoRecord = linked;
          } else {
            indicacaoRecord = waitingInd ?? null;
          }
        }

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
              isBillable: isBillableClient,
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

        const now = new Date();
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
              generatedThrough: isBillableClient ? effectiveGeneratedThrough : null,
              isBillable: isBillableClient,
              status: "active",
            })
            .returning();
          createdItems.push({ id: subItem.id, tipo: "mensalidade", rotulo: subItem.label, gerado_ate: subItem.generatedThrough });

          if (gerarCobrancas) {
            const insertedSubs = await tx
              .insert(financialTransactionsTable)
              .values(
                monthlySchedule.map((m, idx) => {
                  const [y, mo] = m.competencia.split("-");
                  const isFreeFirstMonth = primeiroMesGratis && idx === 0;
                  return {
                    workspaceId: wsId,
                    type: "inflow" as const,
                    status: isFreeFirstMonth ? ("abonado" as const) : ("pending" as const),
                    abonado: isFreeFirstMonth,
                    motivoAbono: isFreeFirstMonth ? "Primeiro mês grátis (cortesia de conversão)" : null,
                    abonadoEm: isFreeFirstMonth ? now : null,
                    pauseBilling: isFreeFirstMonth,
                    description: `${clientName} — Mensalidade ${mo}/${y}${isFreeFirstMonth ? " (1º mês grátis)" : ""}`,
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

            // If this client is also a referrer with a stored abono_gerado credit, apply it now
            const appliedCredits = await applyPendingReferralCreditsForClientInTx(tx, {
              workspaceId: wsId,
              referrerClientId: clientId,
              actor: ctx.actor,
            });
            if (appliedCredits.length > 0) {
              const updatedById = new Map(appliedCredits.map((a) => [a.abonadoTransaction.id, a.abonadoTransaction]));
              for (let idx = 0; idx < createdTransactions.length; idx++) {
                const repl = updatedById.get(createdTransactions[idx].id);
                if (repl) createdTransactions[idx] = repl;
              }
            }
          }
        }

        await recordFinanceAudit(tx, {
          workspaceId: wsId,
          actor: ctx.actor,
          action: "sale_created",
          entityType: "sale",
          entityId: sale.id,
          paramsJson: args,
          afterJson: {
            sale,
            gerarCobrancas,
            primeiroMesGratis,
            indicacaoId: indicacaoRecord?.id ?? null,
            items: createdItems,
            transactionsCreated: createdTransactions.length,
          },
        });

        return { sale, clientId, createdItems, createdTransactions, indicacaoRecord };
      });

      const todayISO = todaySaoPauloISO();
      return {
        dry_run: false,
        confirmado: true,
        venda_id: result.sale.id,
        cliente_id: result.clientId,
        tipo_cliente: targetClientType,
        cobravel: isBillableClient,
        gerar_cobrancas: gerarCobrancas,
        primeiro_mes_gratis: primeiroMesGratis,
        indicacao: result.indicacaoRecord
          ? {
              id: result.indicacaoRecord.id,
              cliente_indicador_id: result.indicacaoRecord.clienteIndicadorId,
              cliente_indicado_id: result.indicacaoRecord.clienteIndicadoId,
              venda_indicado_id: result.indicacaoRecord.vendaIndicadoId,
              status: result.indicacaoRecord.status,
            }
          : null,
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

      const preservedTxs = existingTxs.filter((t) => t.status === "paid" || isAbonadoTransaction(t));
      const preservedMonths = new Set(
        preservedTxs.map((t) => t.referenceMonth ?? formatDateISO(t.dueDate)?.slice(0, 7)).filter(Boolean),
      );
      const pendingToReplace = existingTxs.filter((t) => t.status === "pending" && !isAbonadoTransaction(t));

      const duracao = Math.max(1, Math.min(60, Math.trunc(Number(args.duracao_meses ?? 6) || 6)));
      const monthlyAmount = subItem.fixedAmount ?? preservedTxs[0]?.amount ?? pendingToReplace[0]?.amount ?? 0;
      if (monthlyAmount <= 0) {
        throw new FinanceDomainError("validacao", "Configure valor_mensalidade no contrato antes de regenerar cobranças.");
      }

      const startDate = subItem.startDate ? new Date(subItem.startDate) : parseIsoDateToNoonUtc(todaySaoPauloISO());
      const schedule = buildRecurringSaleSchedule({
        dataInicio: startDate,
        diaVencimento: subItem.billingDay,
        duracaoMeses: duracao,
        valorMensalidadeCents: monthlyAmount,
      }).filter((m) => !preservedMonths.has(m.competencia)); // NEVER recreate already-paid or abonado months!

      if (!ctx.confirmed || args.confirmacao_reforcada !== true) {
        return buildDryRunResponse(
          "contrato_regenerar_cobrancas",
          `Regenerar cobranças pendentes de "${sale.title}": substituir ${pendingToReplace.length} pendente(s) por ${schedule.length} nova(s), preservando ${preservedTxs.length} liquidada(s)/abonada(s).`,
          {
            contrato_id: subItem.id,
            preservados_liquidados: preservedTxs.map((t) => ({ id: t.id, descricao: t.description, status: t.status, vencimento: formatDateISO(t.dueDate), ...moneyFields(t.amount) })),
            pendentes_a_soft_deletar: pendingToReplace.map((t) => ({ id: t.id, descricao: t.description, vencimento: formatDateISO(t.dueDate), ...moneyFields(t.amount) })),
            novas_cobrancas_a_criar: schedule.map((m) => ({ competencia: m.competencia, vencimento: formatDateISO(m.vencimento), ...moneyFields(m.valor_centavos) })),
          },
          ["Exige confirmado=true E confirmacao_reforcada=true. Lançamentos liquidados e abonados NUNCA são apagados ou alterados."],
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

        if (inserted.length > 0) {
          await applyPendingReferralCreditsForClientInTx(tx, {
            workspaceId: wsId,
            referrerClientId: client.id,
            actor: ctx.actor,
          });
        }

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
            preservedPaidOrAbonado: preservedTxs.length,
            createdCount: inserted.length,
          },
        });

        return inserted;
      });

      return {
        dry_run: false,
        confirmado: true,
        preservados_liquidados: preservedTxs.length,
        substituidos_pendentes: pendingToReplace.length,
        criados: result.length,
      };
    },
  },

  // 12. cobranca_enviar_whatsapp
  createCobrancaEnviarWhatsAppTool(),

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

      const existingActive = await db
        .select({ id: financialAccountsTable.id, name: financialAccountsTable.name })
        .from(financialAccountsTable)
        .where(and(eq(financialAccountsTable.workspaceId, wsId), eq(financialAccountsTable.isActive, true)));

      const duplicate = existingActive.find((a) => normalizeSlug(a.name) === normalizeSlug(nome));
      if (duplicate) {
        throw new FinanceDomainError(
          "conflito_estado",
          `Já existe conta bancária ativa com o nome "${duplicate.name}". Use conta_bancaria_editar para ajustá-la em vez de duplicar.`,
          { conta_existente_id: duplicate.id, nome: duplicate.name },
        );
      }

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
      const shouldBeDefault = args.principal === true || existingActive.length === 0;

      if (!ctx.confirmed) {
        return buildDryRunResponse("conta_bancaria_criar", `Criar conta bancária "${nome}" com saldo inicial ${formatBRL(saldoCents)}.`, {
          nome,
          tipo: args.tipo ?? "corrente_pj",
          saldo_inicial: moneyFields(saldoCents),
          principal: shouldBeDefault,
        });
      }

      const acc = await db.transaction(async (tx) => {
        if (shouldBeDefault) {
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
            isDefault: shouldBeDefault,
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
      const oldMeta = existing?.emergencyReserveTarget ?? 0;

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
              .set({ emergencyReserveTarget: metaCents, emergencyReserveConfigured: true, updatedAt: new Date() })
              .where(eq(financialSettingsTable.id, existing.id))
              .returning()
          : await tx
              .insert(financialSettingsTable)
              .values({ workspaceId: wsId, emergencyReserveTarget: metaCents, emergencyReserveConfigured: true, taxRatePercent: 600 })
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

  // 15b. reserva_configurar
  {
    name: "reserva_configurar",
    description:
      "Configura reserva de emergência definindo meta_centavos (ou meta), conta_id vinculada e valor_atual_centavos (ou valor_atual), sem alterar lançamentos nem DRE.",
    requiredScope: "financeiro:escrever",
    isWrite: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        meta_centavos: { type: "integer", description: "Meta da reserva em centavos (ex.: 1000000 = R$ 10.000,00)." },
        meta: { type: ["number", "string"], description: "Alternativa em reais (ex.: 10000)." },
        valor_atual_centavos: { type: "integer", description: "Valor atualmente guardado na reserva em centavos (ex.: 90763 = R$ 907,63)." },
        valor_atual: { type: ["number", "string"], description: "Alternativa em reais (ex.: 907.63)." },
        conta_id: { type: ["string", "null"], description: "UUID ou nome da conta bancária vinculada à reserva (opcional)." },
        observacao: { type: "string" },
      },
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const currentState = await getEmergencyReserveState(wsId);
      const [existingSettings] = await db
        .select()
        .from(financialSettingsTable)
        .where(eq(financialSettingsTable.workspaceId, wsId))
        .limit(1);

      const metaCents =
        args.meta_centavos !== undefined || args.meta !== undefined
          ? parseMoneyToCents({
              valor: args.meta as any,
              valor_centavos: args.meta_centavos as any,
              fieldName: "meta",
              allowZero: true,
            })
          : (existingSettings?.emergencyReserveTarget ?? 0);

      const valorAtualCents =
        args.valor_atual_centavos !== undefined || args.valor_atual !== undefined
          ? parseMoneyToCents({
              valor: args.valor_atual as any,
              valor_centavos: args.valor_atual_centavos as any,
              fieldName: "valor_atual",
              allowZero: true,
            })
          : (existingSettings?.emergencyReserveCurrent ?? 0);

      let linkedAccount: { id: string; nome: string } | null = currentState.resumo.conta_vinculada;
      if (args.conta_id === null || args.conta_id === "") {
        linkedAccount = null;
      } else if (args.conta_id !== undefined) {
        const acc = await resolveActiveAccountByIdOrName(db, wsId, String(args.conta_id));
        linkedAccount = { id: acc.id, nome: acc.name };
      } else if (!linkedAccount) {
        const defaultAccId = await resolveDefaultAccountId(db, wsId);
        if (defaultAccId) {
          const acc = await resolveActiveAccountByIdOrName(db, wsId, defaultAccId);
          linkedAccount = { id: acc.id, nome: acc.name };
        }
      }

      const previewPct = metaCents > 0 ? Number(((valorAtualCents / metaCents) * 100).toFixed(2)) : null;
      const previewFaltando = metaCents > 0 ? Math.max(0, metaCents - valorAtualCents) : 0;
      const totalCashCents = currentState.resumo.saldo_total.valor_centavos;
      const previewLivreCents = totalCashCents - valorAtualCents;

      if (!ctx.confirmed) {
        const avisos: string[] = [];
        if (previewLivreCents < 0) {
          avisos.push(
            `Valor em reserva (${formatBRL(valorAtualCents)}) supera o saldo total atual nas contas (${formatBRL(totalCashCents)}); saldo livre ficará em ${formatBRL(previewLivreCents)} até conciliar/atualizar as contas.`,
          );
        }
        return buildDryRunResponse(
          "reserva_configurar",
          `Configurar reserva de emergência: meta ${formatBRL(metaCents)}, valor atual ${formatBRL(valorAtualCents)}${previewPct !== null ? ` (${previewPct.toFixed(2).replace(".", ",")}%)` : ""}${linkedAccount ? ` vinculada à conta ${linkedAccount.nome}` : ""}.`,
          {
            antes: currentState.resumo,
            depois: {
              configurada: true,
              meta: moneyFields(metaCents),
              valor_atual: moneyFields(valorAtualCents),
              percentual: previewPct,
              faltando: moneyFields(previewFaltando),
              abaixo_meta: metaCents > 0 && valorAtualCents < metaCents,
              conta_vinculada: linkedAccount,
              saldo_total: moneyFields(totalCashCents),
              saldo_livre: moneyFields(previewLivreCents),
              valor_em_reserva: moneyFields(valorAtualCents),
            },
            fora_da_dre: true,
            altera_lancamentos_existentes: false,
          },
          avisos,
        );
      }

      const saved = await db.transaction((tx) =>
        configureEmergencyReserveInTx(tx, {
          workspaceId: wsId,
          metaCents,
          valorAtualCents,
          accountId: linkedAccount?.id ?? null,
          observacao: typeof args.observacao === "string" ? args.observacao : null,
          actor: ctx.actor,
          paramsJson: args,
        }),
      );

      return {
        dry_run: false,
        confirmado: true,
        fora_da_dre: true,
        ator: formatAuditActorDisplay(ctx.actor),
        reserva: saved.resumo,
      };
    },
  },

  // 15c. reserva_movimentar
  {
    name: "reserva_movimentar",
    description:
      "Registra transferência interna para guardar ou retirar valor da reserva de emergência (sem alterar DRE, MRR ou resultado do mês).",
    requiredScope: "financeiro:escrever",
    isWrite: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        tipo: { type: "string", enum: ["guardar", "retirar"] },
        valor: { type: ["number", "string"], description: "Valor em reais (ex.: 100)." },
        valor_centavos: { type: "integer", description: "Alternativa em centavos (ex.: 10000)." },
        data: { type: "string", description: "YYYY-MM-DD (padrão: hoje)." },
        observacao: { type: "string" },
        conta_origem_id: { type: "string", description: "Opcional: UUID ou nome da conta de origem/destino se diferente da conta da reserva." },
      },
      required: ["tipo"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const direction = normalizeReserveDirection(args.tipo);
      const amountCents = parseMoneyToCents({
        valor: args.valor as any,
        valor_centavos: args.valor_centavos as any,
        fieldName: "valor",
      });
      const movementDateISO =
        args.data !== undefined && args.data !== null && String(args.data).trim() !== ""
          ? formatDateISO(parseIsoDateToNoonUtc(args.data, "data"))
          : todaySaoPauloISO();
      const observacao = typeof args.observacao === "string" && args.observacao.trim() ? args.observacao.trim() : null;

      let sourceAccountId: string | null = null;
      if (args.conta_origem_id !== undefined && args.conta_origem_id !== null && String(args.conta_origem_id).trim() !== "") {
        const src = await resolveActiveAccountByIdOrName(db, wsId, String(args.conta_origem_id));
        sourceAccountId = src.id;
      }

      const currentState = await getEmergencyReserveState(wsId);
      const plan = computeReserveMovementPlan({
        direction,
        amountCents,
        currentReserveCents: currentState.resumo.valor_atual.valor_centavos,
        totalCashCents: currentState.resumo.saldo_total.valor_centavos,
      });

      if (!ctx.confirmed) {
        return buildDryRunResponse(
          "reserva_movimentar",
          `${direction === "deposit" ? "Guardar" : "Retirar"} ${formatBRL(amountCents)} ${direction === "deposit" ? "na" : "da"} reserva de emergência em ${movementDateISO} (transferência interna fora da DRE).`,
          {
            tipo: direction === "deposit" ? "guardar" : "retirar",
            valor: moneyFields(amountCents),
            data: movementDateISO,
            observacao,
            reserva_antes: moneyFields(plan.reserveBeforeCents),
            reserva_depois: moneyFields(plan.reserveAfterCents),
            saldo_livre_antes: moneyFields(plan.freeBalanceBeforeCents),
            saldo_livre_depois: moneyFields(plan.freeBalanceAfterCents),
            saldo_total: moneyFields(plan.totalCashCents),
            impacto_dre: false,
            impacto_mrr: false,
            altera_lancamentos_existentes: false,
          },
          plan.warning ? [plan.warning] : [],
        );
      }

      const res = await db.transaction((tx) =>
        moveEmergencyReserveInTx(tx, {
          workspaceId: wsId,
          direction,
          amountCents,
          movementDateISO,
          notes: observacao,
          sourceAccountId,
          actor: ctx.actor,
          paramsJson: args,
        }),
      );

      return {
        dry_run: false,
        confirmado: true,
        fora_da_dre: true,
        ator: formatAuditActorDisplay(ctx.actor),
        movimentacao: {
          id: res.movement.id,
          tipo: direction === "deposit" ? "guardar" : "retirar",
          valor: moneyFields(amountCents),
          data: formatDateISO(res.movement.movementDate),
          observacao: res.movement.notes ?? null,
          lancamento_transferencia_id: res.transaction.id,
          reserva_antes: moneyFields(res.plan.reserveBeforeCents),
          reserva_depois: moneyFields(res.plan.reserveAfterCents),
          saldo_livre_antes: moneyFields(res.plan.freeBalanceBeforeCents),
          saldo_livre_depois: moneyFields(res.plan.freeBalanceAfterCents),
        },
        reserva: res.resumo,
      };
    },
  },

  // 15d. conta_ajustar_saldo
  {
    name: "conta_ajustar_saldo",
    description:
      "Concilia o saldo de uma conta com o saldo real informado, gerando lançamento de ajuste de conciliação fora da DRE com motivo obrigatório, sem alterar lançamentos existentes.",
    requiredScope: "financeiro:escrever",
    isWrite: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        conta_id: { type: "string", description: "UUID ou nome da conta bancária (ex.: 'Mercado Pago')." },
        saldo_real: { type: ["number", "string"], description: "Saldo real atual da conta em reais (ex.: 907.63)." },
        saldo_real_centavos: { type: "integer", description: "Alternativa exata em centavos (ex.: 90763)." },
        motivo: { type: "string", description: "Motivo obrigatório da conciliação (mínimo 3 caracteres)." },
        data: { type: "string", description: "YYYY-MM-DD do ajuste (padrão: hoje)." },
      },
      required: ["conta_id", "motivo"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const contaRef = String(args.conta_id ?? "").trim();
      if (!contaRef) throw new FinanceDomainError("validacao", "conta_id é obrigatório.");
      const motivo = String(args.motivo ?? "").trim();
      if (motivo.length < 3) {
        throw new FinanceDomainError("validacao", "motivo é obrigatório (mínimo 3 caracteres) para conciliar o saldo da conta.");
      }

      const saldoRealCents = parseSignedMoneyToCents({
        valor: args.saldo_real as any,
        valor_centavos: args.saldo_real_centavos as any,
        fieldName: "saldo_real",
      });
      const adjustmentDateISO =
        args.data !== undefined && args.data !== null && String(args.data).trim() !== ""
          ? formatDateISO(parseIsoDateToNoonUtc(args.data, "data"))
          : todaySaoPauloISO();

      const account = await resolveActiveAccountByIdOrName(db, wsId, contaRef);
      const plan = computeReconciliationPlan({
        accountBalanceCents: account.currentBalance,
        realBalanceCents: saldoRealCents,
      });
      const actorDisplay = formatAuditActorDisplay(ctx.actor);

      if (!ctx.confirmed) {
        return buildDryRunResponse(
          "conta_ajustar_saldo",
          plan.precisaAjuste
            ? `Conciliar conta "${account.name}": sistema ${formatBRL(plan.saldoAnteriorCents)} → real ${formatBRL(plan.saldoRealCents)} (diferença ${formatSignedBRL(plan.diferencaCents)}). Será gerado 1 lançamento de ajuste de conciliação fora da DRE.`
            : `A conta "${account.name}" já está com saldo ${formatBRL(plan.saldoRealCents)} (diferença R$ 0,00). Nenhum ajuste necessário.`,
          {
            conta: { id: account.id, nome: account.name },
            saldo_atual_sistema: moneyFields(plan.saldoAnteriorCents),
            saldo_real_informado: moneyFields(plan.saldoRealCents),
            diferenca: {
              ...moneyFields(plan.diferencaCents),
              formatado: formatSignedBRL(plan.diferencaCents),
            },
            precisa_ajuste: plan.precisaAjuste,
            data: adjustmentDateISO,
            motivo,
            ator: actorDisplay,
            lancamento_ajuste_previa: plan.precisaAjuste
              ? {
                  descricao: `Ajuste de conciliação — ${account.name}`,
                  natureza_lancamento: "ajuste_conciliacao",
                  tipo: plan.tipoLancamento === "inflow" ? "entrada" : "saida",
                  ...moneyFields(plan.valorAbsolutoCents),
                  fora_da_dre: true,
                }
              : null,
            altera_lancamentos_existentes: false,
          },
          [
            "Nenhum lançamento existente será alterado ou apagado. O ajuste de conciliação fica fora da DRE e aparece identificado no extrato com ator e motivo.",
          ],
        );
      }

      const res = await db.transaction((tx) =>
        reconcileAccountBalanceInTx(tx, {
          workspaceId: wsId,
          account,
          realBalanceCents: saldoRealCents,
          reason: motivo,
          adjustmentDateISO,
          actor: ctx.actor,
          paramsJson: args,
        }),
      );

      const reserveState = await getEmergencyReserveState(wsId);

      return {
        dry_run: false,
        confirmado: true,
        fora_da_dre: true,
        ator: res.actorDisplay,
        motivo,
        conta: formatAccountMcp(res.account),
        saldo_atual_sistema_anterior: moneyFields(res.plan.saldoAnteriorCents),
        saldo_real_informado: moneyFields(res.plan.saldoRealCents),
        diferenca: {
          ...moneyFields(res.plan.diferencaCents),
          formatado: formatSignedBRL(res.plan.diferencaCents),
        },
        precisa_ajuste: res.plan.precisaAjuste,
        lancamento_ajuste: res.adjustmentTransaction
          ? formatTransactionMcp({ transaction: res.adjustmentTransaction, accountName: res.account.name }, todaySaoPauloISO())
          : null,
        caixa_atualizado: {
          saldo_total: reserveState.resumo.saldo_total,
          saldo_livre: reserveState.resumo.saldo_livre,
          valor_em_reserva: reserveState.resumo.valor_em_reserva,
        },
      };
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
        enviar_mensagem_cliente: {
          type: "boolean",
          description: "Padrão do lote para ações 'baixar': true envia recibo WhatsApp aos clientes; false liquida sem enviar mensagem.",
        },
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
              enviar_mensagem_cliente: { type: "boolean" },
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

      const batchSendClientFlag = parseOptionalClientMessageArg(args.enviar_mensagem_cliente);
      // Validate all items upfront for dry-run preview
      const previewItems = acoes.map((item: any, index: number) => {
        const acao = String(item?.acao ?? "");
        if (!["baixar", "reverter_baixa", "editar", "excluir", "restaurar", "migrar_conta_geral"].includes(acao)) {
          throw new FinanceDomainError("validacao", `Ação inválida no item #${index + 1}: "${acao}".`);
        }
        if (acao !== "migrar_conta_geral" && !isUuid(item.lancamento_id)) {
          throw new FinanceDomainError("validacao", `lancamento_id inválido no item #${index + 1}.`);
        }
        const itemSendFlag = parseOptionalClientMessageArg(
          item.enviar_mensagem_cliente,
          `acoes[${index}].enviar_mensagem_cliente`,
        );
        return { indice: index + 1, ...item, _resolvedSendClientFlag: itemSendFlag ?? batchSendClientFlag };
      });

      // Evaluate whether any 'baixar' action in the batch would trigger a client WhatsApp receipt
      const settleIds = previewItems
        .filter((i: any) => i.acao === "baixar" && isUuid(i.lancamento_id))
        .map((i: any) => String(i.lancamento_id));

      let batchPolicyConfirm = true;
      let batchDefaultSend = true;
      const eligibleClientSettles: Array<{
        indice: number;
        lancamento_id: string;
        cliente_nome: string;
        telefone: string | null;
        enviar_mensagem_cliente: boolean | null;
      }> = [];

      if (settleIds.length > 0) {
        const [policySettings, settleTxs] = await Promise.all([
          loadClientMessagingSettings(wsId),
          db
            .select()
            .from(financialTransactionsTable)
            .where(
              and(
                eq(financialTransactionsTable.workspaceId, wsId),
                inArray(financialTransactionsTable.id, settleIds),
                isNull(financialTransactionsTable.deletedAt),
              ),
            ),
        ]);
        batchPolicyConfirm = policySettings.confirmBeforeClientMessage;
        batchDefaultSend = policySettings.receiptEnabled;
        const clientIds = Array.from(
          new Set(settleTxs.filter((t) => t.type === "inflow" && t.clientId).map((t) => t.clientId!)),
        );
        const clients = clientIds.length
          ? await db
              .select()
              .from(clientsTable)
              .where(and(eq(clientsTable.workspaceId, wsId), inArray(clientsTable.id, clientIds)))
          : [];
        const txById = new Map(settleTxs.map((t) => [t.id, t]));
        const clientById = new Map(clients.map((c) => [c.id, c]));

        for (const item of previewItems) {
          if (item.acao !== "baixar") continue;
          const t = txById.get(String(item.lancamento_id));
          if (!t || t.type !== "inflow" || !t.clientId) continue;
          const c = clientById.get(t.clientId);
          const elig = evaluateClientReceiptEligibility(c, policySettings);
          if (elig.eligible && c) {
            eligibleClientSettles.push({
              indice: item.indice,
              lancamento_id: t.id,
              cliente_nome: c.name,
              telefone: elig.recipientPhone,
              enviar_mensagem_cliente: item._resolvedSendClientFlag ?? null,
            });
          }
        }
      }

      const missingClientDecisionItems = batchPolicyConfirm
        ? eligibleClientSettles.filter((e) => e.enviar_mensagem_cliente === null)
        : [];

      if (!ctx.confirmed) {
        const avisos = ["A execução é atômica: se qualquer item falhar, nenhuma alteração do lote é aplicada."];
        if (missingClientDecisionItems.length > 0) {
          avisos.push(
            `PERGUNTE AO USUÁRIO ANTES DE CONFIRMAR: ${missingClientDecisionItems.length} baixa(s) enviaria(m) recibo de pagamento no WhatsApp para clientes (${missingClientDecisionItems.map((m) => m.cliente_nome).join(", ")}). Informe enviar_mensagem_cliente=true (enviar) ou enviar_mensagem_cliente=false (não enviar) no lote ou por item.`,
          );
        }
        return buildDryRunResponse(
          "regularizacao_aplicar_lote",
          `Executar lote transacional (tudo ou nada) com ${previewItems.length} ação(ões) de regularização.`,
          {
            total_acoes: previewItems.length,
            acoes: previewItems.map(({ _resolvedSendClientFlag: _f, ...rest }) => rest),
            mensagem_cliente: eligibleClientSettles.length > 0
              ? {
                  perguntar_antes_enviar_cliente: batchPolicyConfirm,
                  exige_decisao_envio_cliente: batchPolicyConfirm,
                  baixas_elegiveis_recibo: eligibleClientSettles,
                  pergunta_ao_usuario:
                    missingClientDecisionItems.length > 0
                      ? "Deseja enviar recibo de pagamento no WhatsApp aos clientes das baixas deste lote? Informe enviar_mensagem_cliente=true ou enviar_mensagem_cliente=false."
                      : null,
                }
              : null,
          },
          avisos,
        );
      }

      if (missingClientDecisionItems.length > 0) {
        throw new FinanceDomainError(
          "validacao",
          `Confirmação de envio ao cliente obrigatória em 'regularizacao_aplicar_lote': ${missingClientDecisionItems.length} baixa(s) enviariam recibo WhatsApp aos clientes (${missingClientDecisionItems.map((m) => m.cliente_nome).join(", ")}). Pergunte ao usuário e informe enviar_mensagem_cliente=true ou enviar_mensagem_cliente=false.`,
          {
            ferramenta: "regularizacao_aplicar_lote",
            campo: "enviar_mensagem_cliente",
            perguntar_antes_enviar_cliente: true,
            opcoes_permitidas: [true, false],
            itens_pendentes: missingClientDecisionItems,
          },
        );
      }

      // Separate orphan account migration if present, and run row operations inside one ACID transaction
      const relatorio: Array<{ indice: number; acao: string; lancamento_id?: string; ok: boolean; resumo: string; mensagem_cliente_enviada?: boolean }> = [];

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
              sendClientReceipt: item._resolvedSendClientFlag ?? batchDefaultSend,
              actor: ctx.actor,
            });
            relatorio.push({
              indice: i + 1,
              acao,
              lancamento_id: item.lancamento_id,
              ok: true,
              mensagem_cliente_enviada: res.clientReceiptQueued,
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
        status: "pending" | "paid" | "cancelled" | "abonado";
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

  // 25. indicacao_registrar
  {
    name: "indicacao_registrar",
    module: "financeiro",
    description:
      "Registra uma indicação de cliente para um cliente já existente (vinculando indicado_por_cliente_id e criando o registro em indicacoes). Gera o abono de 1 mensalidade para o indicador assim que o indicado pagar sua primeira mensalidade efetiva (ou imediatamente se já tiver pago). Suporta dry_run (confirmado=false), confirmado=true e idempotency_key.",
    requiredScope: "clientes:escrever",
    requiredScopesAny: ["clientes:escrever", "financeiro:escrever"],
    isWrite: true,
    requiresConfirmation: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        cliente_indicador_id: {
          type: "string",
          description: "UUID do cliente que fez a indicação (quem receberá o abono de 1 mensalidade).",
        },
        cliente_indicado_id: {
          type: "string",
          description: "UUID do cliente indicado já cadastrado.",
        },
        venda_indicado_id: {
          type: "string",
          description: "UUID opcional da venda/contrato do cliente indicado.",
        },
        observacoes: {
          type: "string",
          description: "Observações opcionais sobre a indicação.",
        },
      },
      required: ["cliente_indicador_id", "cliente_indicado_id"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const indicadorId = String(args.cliente_indicador_id ?? "").trim();
      const indicadoId = String(args.cliente_indicado_id ?? "").trim();
      const vendaId =
        args.venda_indicado_id !== undefined && args.venda_indicado_id !== null && String(args.venda_indicado_id).trim() !== ""
          ? String(args.venda_indicado_id).trim()
          : null;
      const observacoes = typeof args.observacoes === "string" && args.observacoes.trim() ? args.observacoes.trim() : null;

      if (!isUuid(indicadorId)) throw new FinanceDomainError("validacao", "cliente_indicador_id deve ser um UUID válido.");
      if (!isUuid(indicadoId)) throw new FinanceDomainError("validacao", "cliente_indicado_id deve ser um UUID válido.");
      if (indicadorId === indicadoId) {
        throw new FinanceDomainError("validacao", "Um cliente não pode indicar a si mesmo.");
      }
      if (vendaId && !isUuid(vendaId)) {
        throw new FinanceDomainError("validacao", "venda_indicado_id deve ser um UUID válido.");
      }

      const [indicador, indicado] = await Promise.all([
        verifyClientExists(wsId, indicadorId),
        verifyClientExists(wsId, indicadoId),
      ]);

      if (indicador.status !== "active") {
        throw new FinanceDomainError(
          "conflito_estado",
          `Cliente indicador "${indicador.name}" está inativo/cancelado e não pode registrar nova indicação.`,
          { cliente_indicador_id: indicador.id, status: indicador.status },
        );
      }
      if (indicado.status !== "active") {
        throw new FinanceDomainError(
          "conflito_estado",
          `Cliente indicado "${indicado.name}" está inativo/cancelado e não pode receber indicação ativa.`,
          { cliente_indicado_id: indicado.id, status: indicado.status },
        );
      }

      if (vendaId) {
        const [sale] = await db
          .select({ id: clientSalesTable.id, clientId: clientSalesTable.clientId })
          .from(clientSalesTable)
          .where(and(eq(clientSalesTable.id, vendaId), eq(clientSalesTable.workspaceId, wsId)))
          .limit(1);
        if (!sale) throw new FinanceDomainError("nao_encontrado", `Venda indicada não encontrada: ${vendaId}`);
        if (sale.clientId !== indicado.id) {
          throw new FinanceDomainError("validacao", "A venda informada não pertence ao cliente indicado.");
        }
      }

      const [existingInd] = await db
        .select()
        .from(indicacoesTable)
        .where(
          and(
            eq(indicacoesTable.workspaceId, wsId),
            eq(indicacoesTable.clienteIndicadoId, indicado.id),
            ne(indicacoesTable.status, "cancelada"),
          ),
        )
        .limit(1);
      if (existingInd) {
        throw new FinanceDomainError(
          "conflito_estado",
          `O cliente "${indicado.name}" já possui uma indicação registrada (status: ${existingInd.status}).`,
          {
            indicacao_existente_id: existingInd.id,
            cliente_indicador_id: existingInd.clienteIndicadorId,
            status: existingInd.status,
          },
        );
      }

      if (!ctx.confirmed) {
        const [valorMensalIndicador, paidInflows] = await Promise.all([
          resolveClientMonthlyAmountCents(db, wsId, indicador.id),
          db
            .select()
            .from(financialTransactionsTable)
            .where(
              and(
                eq(financialTransactionsTable.workspaceId, wsId),
                eq(financialTransactionsTable.clientId, indicado.id),
                eq(financialTransactionsTable.type, "inflow"),
                eq(financialTransactionsTable.status, "paid"),
                isNull(financialTransactionsTable.deletedAt),
              ),
            )
            .orderBy(asc(financialTransactionsTable.paidAt), asc(financialTransactionsTable.dueDate)),
        ]);

        const saleItemIds = Array.from(new Set(paidInflows.map((t) => t.saleItemId).filter((x): x is string => Boolean(x))));
        const saleItemRows =
          saleItemIds.length > 0
            ? await db.select({ id: saleItemsTable.id, kind: saleItemsTable.kind }).from(saleItemsTable).where(inArray(saleItemsTable.id, saleItemIds))
            : [];
        const kindsMap = new Map(saleItemRows.map((r) => [r.id, r.kind]));
        const firstQualifyingPaid = paidInflows.find((t) =>
          isQualifyingPaidFirstMonthlyFee(t, { saleItemKind: t.saleItemId ? kindsMap.get(t.saleItemId) ?? null : null }),
        );

        const avisos: string[] = [];
        if (firstQualifyingPaid) {
          avisos.push(
            `O cliente indicado "${indicado.name}" já possui mensalidade paga (${formatDateISO(firstQualifyingPaid.paidAt ?? firstQualifyingPaid.dueDate)}). Ao confirmar, o abono será gerado imediatamente e aplicado na próxima mensalidade futura de "${indicador.name}" (ou guardado como crédito se ela ainda não foi gerada).`,
          );
        } else {
          avisos.push(
            `O abono de 1 mensalidade para "${indicador.name}" só será gerado quando "${indicado.name}" pagar sua primeira mensalidade real (meses gratuitos de conversão não disparam o abono).`,
          );
        }

        return buildDryRunResponse(
          "indicacao_registrar",
          `Registrar indicação: "${indicador.name}" indicou "${indicado.name}".`,
          {
            cliente_indicador: {
              id: indicador.id,
              nome: indicador.name,
              mensalidade_atual_referencia: moneyFields(valorMensalIndicador),
            },
            cliente_indicado: {
              id: indicado.id,
              nome: indicado.name,
            },
            venda_indicado_id: vendaId,
            observacoes,
            ja_possui_primeira_mensalidade_paga: Boolean(firstQualifyingPaid),
            status_inicial_previsto: firstQualifyingPaid ? "abono_gerado_ou_aplicado" : "aguardando_primeiro_pagamento",
          },
          avisos,
        );
      }

      const reg = await db.transaction((tx) =>
        registerReferralInTx(tx, {
          workspaceId: wsId,
          clienteIndicadorId: indicador.id,
          clienteIndicadoId: indicado.id,
          vendaIndicadoId: vendaId,
          observacoes,
          triggerIfAlreadyPaid: true,
          actor: ctx.actor,
        }),
      );

      return {
        dry_run: false,
        confirmado: true,
        indicacao: {
          id: reg.indicacao.id,
          status: reg.indicacao.status,
          cliente_indicador: { id: indicador.id, nome: indicador.name },
          cliente_indicado: { id: indicado.id, nome: indicado.name },
          venda_indicado_id: reg.indicacao.vendaIndicadoId,
          valor_abono: reg.indicacao.valorAbonoCentavos !== null ? moneyFields(reg.indicacao.valorAbonoCentavos) : null,
          lancamento_abonado_id: reg.indicacao.lancamentoAbonadoId,
          primeiro_pagamento_em: formatTimestampSaoPaulo(reg.indicacao.primeiroPagamentoEm),
          abono_aplicado_em: formatTimestampSaoPaulo(reg.indicacao.abonoAplicadoEm),
          observacoes: reg.indicacao.observacoes,
        },
        abono_disparado: reg.abonoTriggered
          ? {
              credito_aguardando_proxima_mensalidade: reg.abonoTriggered.creditStoredForFutureCharge,
              lancamento_abonado: reg.abonoTriggered.abonadoTransaction
                ? formatTransactionMcp({ transaction: reg.abonoTriggered.abonadoTransaction }, todaySaoPauloISO())
                : null,
            }
          : null,
      };
    },
  },

  // 26. lancamento_abonar
  {
    name: "lancamento_abonar",
    module: "financeiro",
    description:
      "Abona manualmente uma mensalidade (status='abonado', fora de receita/DRE, inadimplência e régua WhatsApp), com motivo obrigatório, vínculo opcional a indicacao_id e suporte a exceção aprovada pelo sócio (ex.: mensalidade atual ou antes do 1º pagamento do indicado, marcando a indicação como abono_aplicado). Requer confirmado=true.",
    requiredScope: "financeiro:escrever",
    isWrite: true,
    requiresConfirmation: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        lancamento_id: {
          type: "string",
          description: "UUID do lançamento/mensalidade a ser abonado.",
        },
        motivo: {
          type: "string",
          description: "Motivo obrigatório do abono manual (mínimo 3 caracteres).",
        },
        indicacao_id: {
          type: "string",
          description: "UUID opcional da indicação vinculada (será marcada como abono_aplicado para evitar abono duplicado).",
        },
        excecao_aprovada: {
          type: "boolean",
          default: false,
          description: "true autoriza exceção aprovada pelo sócio (mensalidade atual/vencida ou antes do 1º pagamento do indicado).",
        },
        restaurar_se_excluido: {
          type: "boolean",
          default: false,
          description: "true restaura um lançamento excluído (soft delete) para convertê-lo em abonado.",
        },
      },
      required: ["lancamento_id", "motivo"],
    },
    async execute(args, ctx) {
      return executeManualAbonoMcpTool("lancamento_abonar", args, ctx);
    },
  },

  // 27. indicacao_aplicar_abono
  {
    name: "indicacao_aplicar_abono",
    module: "financeiro",
    description:
      "Aplica o abono de uma indicação manualmente em uma mensalidade específica do indicador (ou na próxima mensalidade futura elegível), marcando o lançamento como abonado e a indicação como abono_aplicado para nunca gerar segundo abono automático. Aceita excecao_aprovada=true para exceções combinadas pelo sócio. Requer confirmado=true.",
    requiredScope: "financeiro:escrever",
    requiredScopesAny: ["financeiro:escrever", "clientes:escrever"],
    isWrite: true,
    requiresConfirmation: true,
    inputSchema: {
      type: "object",
      properties: {
        ...WRITE_BASE_PROPS,
        indicacao_id: {
          type: "string",
          description: "UUID da indicação a ser quitada com abono.",
        },
        lancamento_id: {
          type: "string",
          description: "UUID da mensalidade do indicador a abonar (opcional: se omitido, escolhe a próxima mensalidade futura elegível).",
        },
        motivo: {
          type: "string",
          description: "Motivo obrigatório do abono (mínimo 3 caracteres).",
        },
        excecao_aprovada: {
          type: "boolean",
          default: false,
          description: "true autoriza exceção aprovada pelo sócio (ex.: mensalidade atual ou antes do 1º pagamento do indicado).",
        },
        restaurar_se_excluido: {
          type: "boolean",
          default: false,
          description: "true restaura lançamento excluído (soft delete) para convertê-lo em abonado.",
        },
      },
      required: ["indicacao_id", "motivo"],
    },
    async execute(args, ctx) {
      return executeManualAbonoMcpTool("indicacao_aplicar_abono", args, ctx);
    },
  },
];

async function executeManualAbonoMcpTool(
  toolName: "lancamento_abonar" | "indicacao_aplicar_abono",
  args: Record<string, unknown>,
  ctx: Parameters<McpToolDefinition["execute"]>[1],
): Promise<Record<string, unknown>> {
  const wsId = ctx.principal.workspaceId;
  const lancamentoId =
    args.lancamento_id !== undefined && args.lancamento_id !== null && String(args.lancamento_id).trim() !== ""
      ? String(args.lancamento_id).trim()
      : null;
  const indicacaoId =
    args.indicacao_id !== undefined && args.indicacao_id !== null && String(args.indicacao_id).trim() !== ""
      ? String(args.indicacao_id).trim()
      : null;
  const motivo = typeof args.motivo === "string" ? args.motivo.trim() : "";
  const excecaoAprovada = args.excecao_aprovada === true;
  const restaurarSeExcluido = args.restaurar_se_excluido === true;

  if (lancamentoId && !isUuid(lancamentoId)) {
    throw new FinanceDomainError("validacao", "lancamento_id deve ser um UUID válido.", { campo: "lancamento_id" });
  }
  if (indicacaoId && !isUuid(indicacaoId)) {
    throw new FinanceDomainError("validacao", "indicacao_id deve ser um UUID válido.", { campo: "indicacao_id" });
  }

  if (!ctx.confirmed) {
    const preview = await previewManualAbono({
      workspaceId: wsId,
      transactionId: lancamentoId,
      indicacaoId,
      motivo,
      excecaoAprovada,
      restaurarSeExcluido,
    });

    const avisos: string[] = [
      "O lançamento passará para status 'abonado' (fora de receita/DRE, inadimplência e régua WhatsApp).",
    ];
    if (preview.indicacao) {
      avisos.push(
        "A indicação será marcada como 'abono_aplicado' para garantir que nenhum segundo abono automático seja gerado depois.",
      );
    }
    if (preview.eligibility.exigeExcecao) {
      avisos.push(
        `Exceção aprovada pelo sócio ativa (${preview.eligibility.motivosExcecao.join(", ")}).`,
      );
    }

    return buildDryRunResponse(
      toolName,
      `Abonar mensalidade "${preview.transaction.description}" (${formatBRL(preview.transaction.amount)}, venc. ${preview.eligibility.vencimentoISO})${preview.indicacao ? ` vinculada à indicação ${preview.indicacao.id}` : ""}.`,
      {
        lancamento: {
          id: preview.transaction.id,
          descricao: preview.transaction.description,
          ...moneyFields(preview.transaction.amount),
          vencimento: preview.eligibility.vencimentoISO,
          status_atual: preview.transaction.status,
          excluido_atualmente: Boolean(preview.transaction.deletedAt),
        },
        indicacao: preview.indicacao
          ? {
              id: preview.indicacao.id,
              status_atual: preview.indicacao.status,
              status_pos_confirmacao: "abono_aplicado",
              indicador: preview.indicadorNome,
              indicado: preview.indicadoNome,
            }
          : null,
        motivo,
        excecao_aprovada: excecaoAprovada,
        motivos_excecao: preview.eligibility.motivosExcecao,
        restaurar_se_excluido: restaurarSeExcluido,
      },
      avisos,
    );
  }

  const applied = await applyManualAbono({
    workspaceId: wsId,
    transactionId: lancamentoId,
    indicacaoId,
    motivo,
    excecaoAprovada,
    restaurarSeExcluido,
    actor: ctx.actor,
  });

  return {
    dry_run: false,
    confirmado: true,
    excecao_aprovada: applied.excecaoAprovada,
    motivos_excecao: applied.motivosExcecao,
    restaurado_de_exclusao: applied.restauradoDeExclusao,
    mensagens_whatsapp_canceladas: applied.cancelledWhatsAppCount,
    lancamento: formatTransactionMcp({ transaction: applied.transaction }, todaySaoPauloISO()),
    indicacao: applied.indicacao
      ? {
          id: applied.indicacao.id,
          status: applied.indicacao.status,
          valor_abono: applied.indicacao.valorAbonoCentavos != null ? moneyFields(applied.indicacao.valorAbonoCentavos) : null,
          lancamento_abonado_id: applied.indicacao.lancamentoAbonadoId,
          abono_aplicado_em: formatTimestampSaoPaulo(applied.indicacao.abonoAplicadoEm),
          observacoes: applied.indicacao.observacoes,
        }
      : null,
  };
}
