import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import {
  db,
  clientsTable,
  financialTransactionsTable,
  whatsappContactsTable,
  whatsappMessagesTable,
  whatsappSettingsTable,
} from "@workspace/db";
import { and, asc, desc, eq, isNull, or } from "drizzle-orm";
import { detectPixKeyType, generatePixPayload, PIX_KEY_TYPE_LABEL, type PixKeyType } from "../lib/pix";
import {
  FinanceDomainError,
  formatBRL,
  formatTimestampSaoPaulo,
  moneyFields,
  parseMoneyToCents,
  parsePagination,
} from "../services/finance-format";
import { settleTransaction } from "../services/finance-domain";
import { INTERNAL_PARTNER_ALERT_KINDS, getBillingSchedulerTelemetry, requeueMessage } from "../services/whatsapp-automation";
import {
  assertClientMessageDecisionConfirmed,
  evaluateClientReceiptEligibility,
  loadClientMessagingSettings,
  parseOptionalClientMessageArg,
  resolveClientMessageDecision,
} from "../services/client-messaging-policy";
import { buildPixAttachmentFromSettings, composePreview, composeReceipt, storedBody } from "../services/whatsapp-compose";
import {
  canonicalBrazilianPhone,
  checkWhatsAppNumber,
  connectWhatsApp,
  disconnectWhatsApp,
  getWhatsAppStatus,
  normalizeWhatsAppPhone,
  phonesMatch,
  sendManualMediaMessage,
  sendManualTextMessage,
  sendWhatsAppMessage,
} from "../services/whatsapp-session";
import {
  isTemplateKind,
  renderTemplate,
  resolveTemplate,
  sampleVariables,
  TEMPLATE_META,
} from "../services/whatsapp-templates";
import {
  BILLING_BLOCK_REASONS,
  BILLING_ORIGINS,
  BILLING_STATUSES_MCP,
  QUEUED_DB_STATUSES,
  createDbBillingMonitorDeps,
  diagnoseBillingRule,
  getDetailedWhatsAppStatus,
  listBillingMessages,
  runDailyBillingRule,
  type BillingMonitorDeps,
} from "../services/whatsapp-billing-monitor";
import { assertScope, buildDryRunResponse, isUuid, requireReason } from "./helpers";
import { ingestMcpMedia } from "./media";
import type { McpToolDefinition } from "./types";

const CONFIRM_PROPS = {
  confirmado: { type: "boolean", description: "false (padrão) retorna prévia dry_run; true executa o envio/alteração.", default: false },
  idempotency_key: { type: "string" },
} as const;

export function createWhatsAppMonitoringTools(
  deps?: BillingMonitorDeps,
): McpToolDefinition[] {
  const resolveDeps = () => deps ?? createDbBillingMonitorDeps();

  return [
    // A. mensagens_listar (Monitoramento completo de mensagens de cobrança WhatsApp — leitura livre, sem confirmado)
    {
      name: "mensagens_listar",
      module: "whatsapp",
      description:
        "Lista mensagens de cobrança WhatsApp registradas (régua automática, interface manual e MCP) com filtros por período, status, cliente_id, lancamento_id, origem, modelo e motivo, paginação padrão e resumo agregado do filtro (totais por status, erros por motivo, duplicadas barradas e não enviadas por motivo). Leitura livre, sem confirmado.",
      requiredScope: "whatsapp:ler",
      requiredScopesAny: ["whatsapp:ler", "financeiro:ler", "cobranca:enviar"],
      isWrite: false,
      inputSchema: {
        type: "object",
        properties: {
          periodo_de: { type: "string", description: "Data/hora inicial (YYYY-MM-DD ou ISO-8601, America/Sao_Paulo)." },
          periodo_ate: { type: "string", description: "Data/hora final (YYYY-MM-DD ou ISO-8601, America/Sao_Paulo)." },
          de: { type: "string", description: "Alias para periodo_de (YYYY-MM-DD ou ISO-8601)." },
          ate: { type: "string", description: "Alias para periodo_ate (YYYY-MM-DD ou ISO-8601)." },
          status: {
            type: "string",
            enum: [...BILLING_STATUSES_MCP],
            description: "Filtra por status da mensagem.",
          },
          cliente_id: { type: "string", description: "UUID do cliente." },
          lancamento_id: { type: "string", description: "UUID do lançamento financeiro." },
          origem: {
            type: "string",
            enum: [...BILLING_ORIGINS],
            description: "Origem do disparo: regua_automatica, manual_ui ou mcp.",
          },
          modelo: {
            type: "string",
            description: "Modelo/template usado (ex.: billing_before, billing_due, billing_overdue, manual_billing).",
          },
          motivo: {
            type: "string",
            enum: [...BILLING_BLOCK_REASONS],
            description: "Filtra por motivo de não envio ou cancelamento.",
          },
          incluir_nao_cobrancas: {
            type: "boolean",
            default: false,
            description: "false (padrão) lista apenas mensagens de cobrança; true inclui demais mensagens de saída.",
          },
          pagina: { type: "integer", minimum: 1, default: 1 },
          por_pagina: { type: "integer", minimum: 1, maximum: 100, default: 20 },
        },
      },
      async execute(args, ctx) {
        const wsId = ctx.principal.workspaceId;
        if (args.cliente_id && !isUuid(args.cliente_id)) {
          throw new FinanceDomainError("validacao", "cliente_id deve ser um UUID válido.");
        }
        if (args.lancamento_id && !isUuid(args.lancamento_id)) {
          throw new FinanceDomainError("validacao", "lancamento_id deve ser um UUID válido.");
        }
        return listBillingMessages(
          wsId,
          {
            periodo_de: typeof args.periodo_de === "string" ? args.periodo_de : undefined,
            periodo_ate: typeof args.periodo_ate === "string" ? args.periodo_ate : undefined,
            de: typeof args.de === "string" ? args.de : undefined,
            ate: typeof args.ate === "string" ? args.ate : undefined,
            status: typeof args.status === "string" ? args.status : undefined,
            cliente_id: typeof args.cliente_id === "string" ? args.cliente_id : undefined,
            lancamento_id: typeof args.lancamento_id === "string" ? args.lancamento_id : undefined,
            origem: typeof args.origem === "string" ? args.origem : undefined,
            modelo: typeof args.modelo === "string" ? args.modelo : undefined,
            motivo: typeof args.motivo === "string" ? args.motivo : undefined,
            incluir_nao_cobrancas: args.incluir_nao_cobrancas === true,
            pagina: args.pagina as number | string | undefined,
            por_pagina: args.por_pagina as number | string | undefined,
          },
          resolveDeps(),
        );
      },
    },

    // B. whatsapp_status (Status operacional completo da sessão WhatsApp — leitura livre, sem confirmado)
    {
      name: "whatsapp_status",
      module: "whatsapp",
      description:
        "Retorna status operacional completo da conexão WhatsApp: conectado (true/false), número conectado, estado da sessão (conectado, desconectado, aguardando_qr, sessao_expirada, restrito, banido), conectado desde, última atividade, última mensagem enviada e recebida, data e motivo da desconexão (se desconectado) e fila atual aguardando envio. Leitura livre, sem confirmado.",
      requiredScope: "whatsapp:ler",
      requiredScopesAny: ["whatsapp:ler", "financeiro:ler", "cobranca:enviar"],
      isWrite: false,
      inputSchema: { type: "object", properties: {} },
      async execute(_args, ctx) {
        const result = await getDetailedWhatsAppStatus(ctx.principal.workspaceId, resolveDeps());
        return result as unknown as Record<string, unknown>;
      },
    },
  ];
}

export const WHATSAPP_TOOLS: McpToolDefinition[] = [
  ...createWhatsAppMonitoringTools(),

  // 1. whatsapp_status_e_metricas
  {
    name: "whatsapp_status_e_metricas",
    module: "whatsapp",
    description: "Retorna status da sessão WhatsApp (conectado, número pareado, reconexão) e estatísticas da inbox/monitoramento (conversas, não lidas, falhas).",
    requiredScope: "whatsapp:ler",
    isWrite: false,
    inputSchema: { type: "object", properties: {} },
    async execute(_args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const [status, detailed, msgs, settings, diag] = await Promise.all([
        getWhatsAppStatus(wsId),
        getDetailedWhatsAppStatus(wsId),
        db.select().from(whatsappMessagesTable).where(eq(whatsappMessagesTable.workspaceId, wsId)).orderBy(desc(whatsappMessagesTable.createdAt)).limit(500),
        db.select().from(whatsappSettingsTable).where(eq(whatsappSettingsTable.workspaceId, wsId)).limit(1),
        diagnoseBillingRule(wsId).catch(() => null),
      ]);

      const unread = msgs.filter((m) => m.direction === "inbound" && !m.isRead);
      const failed = msgs.filter((m) => m.status === "failed");
      const queued = msgs.filter((m) => m.direction === "outbound" && (QUEUED_DB_STATUSES as readonly string[]).includes(m.status));
      const phones = new Set(
        msgs.map((m) => canonicalBrazilianPhone(m.direction === "inbound" ? m.senderPhone : m.recipient)).filter(Boolean),
      );
      const cfg = settings[0] ?? null;

      return {
        conexao: status,
        sessao_detalhada: detailed,
        metricas: {
          conversas_recentes: phones.size,
          mensagens_nao_lidas: unread.length,
          conversas_nao_lidas: new Set(unread.map((m) => canonicalBrazilianPhone(m.senderPhone)).filter(Boolean)).size,
          mensagens_na_fila: queued.length,
          mensagens_com_falha: failed.length,
        },
        configuracoes_resumo: {
          configuracao_salva_no_banco: Boolean(cfg),
          cobranca_automatica_ativa: cfg?.autoBillingEnabled ?? false,
          dias_antes_vencimento: cfg?.daysBeforeDue ?? 3,
          enviar_no_vencimento: cfg?.sendOnDueDate ?? true,
          dias_apos_vencimento: cfg?.daysAfterDue ?? 3,
          hora_envio_diario: cfg?.dailySendHour ?? 10,
          enviar_fins_de_semana: cfg?.sendOnWeekends ?? true,
          consolidar_cobrancas_mesmo_dia: cfg?.consolidateSameDayBilling ?? true,
          cobre_lancamentos_avulsos: true,
          chave_pix_configurada: Boolean(cfg?.pixKey?.trim()),
          chave_pix: cfg?.pixKey ?? null,
          tipo_chave_pix: cfg?.pixKeyType ?? "auto",
          nome_recebedor_pix: cfg?.pixMerchantName ?? null,
          modo_envio_pix: cfg?.pixDeliveryMode ?? "native",
          nome_assistente: cfg?.assistantName ?? "Nexus",
          nome_empresa: cfg?.companyName ?? "Teltech",
          limite_diario: cfg?.dailyMessageLimit ?? 100,
          recibo_automatico_ativo: cfg?.receiptEnabled ?? true,
          perguntar_antes_enviar_cliente: cfg?.confirmBeforeClientMessage ?? true,
        },
        agendador_regua: getBillingSchedulerTelemetry(),
        diagnostico_regua: diag,
      };
    },
  },

  // 2. whatsapp_conversas_listar
  {
    name: "whatsapp_conversas_listar",
    module: "whatsapp",
    description: "Lista conversas da inbox/monitoramento WhatsApp ordenadas pela última interação, com contagem de não lidas e vínculo ao cliente.",
    requiredScope: "whatsapp:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        busca: { type: "string", description: "Filtrar por nome, telefone ou conteúdo da última mensagem." },
        apenas_nao_lidas: { type: "boolean", default: false },
        limite: { type: "number", default: 30, maximum: 100 },
      },
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const [msgs, clients] = await Promise.all([
        db.select().from(whatsappMessagesTable).where(eq(whatsappMessagesTable.workspaceId, wsId)).orderBy(desc(whatsappMessagesTable.createdAt)).limit(1000),
        db.select().from(clientsTable).where(eq(clientsTable.workspaceId, wsId)),
      ]);

      const convMap = new Map<
        string,
        {
          telefone: string;
          ultimaMensagem: (typeof msgs)[number];
          naoLidas: number;
          totalMensagens: number;
          cliente: (typeof clients)[number] | null;
        }
      >();

      for (const m of msgs) {
        const rawPhone = m.direction === "inbound" ? (m.senderPhone || m.recipient) : m.recipient;
        const canonical = canonicalBrazilianPhone(rawPhone) || rawPhone;
        if (!canonical) continue;
        let conv = convMap.get(canonical);
        if (!conv) {
          const client =
            (m.clientId ? clients.find((c) => c.id === m.clientId) : null) ||
            clients.find((c) => c.phone && phonesMatch(c.phone, canonical)) ||
            null;
          conv = { telefone: canonical, ultimaMensagem: m, naoLidas: 0, totalMensagens: 0, cliente: client };
          convMap.set(canonical, conv);
        }
        conv.totalMensagens += 1;
        if (m.direction === "inbound" && !m.isRead) conv.naoLidas += 1;
      }

      const search = typeof args.busca === "string" ? args.busca.trim().toLowerCase() : "";
      const onlyUnread = args.apenas_nao_lidas === true;
      const limit = Math.min(100, Math.max(1, Number(args.limite ?? 30)));

      const list = Array.from(convMap.values()).filter((c) => {
        if (onlyUnread && c.naoLidas === 0) return false;
        if (search) {
          const hay = [c.telefone, c.cliente?.name, c.ultimaMensagem.senderName, c.ultimaMensagem.body].filter(Boolean).join(" ").toLowerCase();
          if (!hay.includes(search)) return false;
        }
        return true;
      });

      return {
        total: list.length,
        conversas: list.slice(0, limit).map((c) => ({
          telefone: c.telefone,
          nome_exibicao: c.cliente?.name ?? c.ultimaMensagem.senderName ?? c.telefone,
          cliente: c.cliente ? { id: c.cliente.id, nome: c.cliente.name, whatsapp_opt_in: c.cliente.whatsappOptIn } : null,
          nao_lidas: c.naoLidas,
          total_mensagens: c.totalMensagens,
          ultima_mensagem: {
            id: c.ultimaMensagem.id,
            direcao: c.ultimaMensagem.direction,
            status: c.ultimaMensagem.status,
            texto: c.ultimaMensagem.body.slice(0, 240),
            tipo_midia: c.ultimaMensagem.mediaType,
            em: formatTimestampSaoPaulo(c.ultimaMensagem.sentAt ?? c.ultimaMensagem.createdAt),
          },
        })),
      };
    },
  },

  // 3. whatsapp_conversa_mensagens
  {
    name: "whatsapp_conversa_mensagens",
    module: "whatsapp",
    description: "Lê o histórico de mensagens de uma conversa específica do WhatsApp por telefone ou cliente_id.",
    requiredScope: "whatsapp:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        telefone: { type: "string", description: "Telefone do contato/cliente (DDD + número)." },
        cliente_id: { type: "string", description: "UUID opcional do cliente (resolve o telefone automaticamente)." },
        marcar_como_lidas: { type: "boolean", default: false },
        pagina: { type: "number", default: 1 },
        por_pagina: { type: "number", default: 40 },
      },
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      let targetPhone = typeof args.telefone === "string" ? args.telefone.trim() : "";
      let clientRow: typeof clientsTable.$inferSelect | null = null;

      if (args.cliente_id) {
        if (!isUuid(args.cliente_id)) throw new FinanceDomainError("validacao", "cliente_id inválido.");
        const [c] = await db.select().from(clientsTable).where(and(eq(clientsTable.id, args.cliente_id), eq(clientsTable.workspaceId, wsId))).limit(1);
        if (!c) throw new FinanceDomainError("nao_encontrado", "Cliente não encontrado.");
        clientRow = c;
        if (!targetPhone && c.phone) targetPhone = c.phone;
      }

      if (!targetPhone) throw new FinanceDomainError("validacao", "Informe 'telefone' ou 'cliente_id' (com telefone cadastrado).");
      const canonical = canonicalBrazilianPhone(targetPhone) || normalizeWhatsAppPhone(targetPhone) || targetPhone;

      const all = await db
        .select()
        .from(whatsappMessagesTable)
        .where(eq(whatsappMessagesTable.workspaceId, wsId))
        .orderBy(desc(whatsappMessagesTable.createdAt))
        .limit(1000);

      const matched = all.filter(
        (m) =>
          (clientRow && m.clientId === clientRow.id) ||
          phonesMatch(m.recipient, canonical) ||
          phonesMatch(m.senderPhone, canonical),
      );

      if (args.marcar_como_lidas === true) {
        const unreadIds = matched.filter((m) => m.direction === "inbound" && !m.isRead).map((m) => m.id);
        for (const id of unreadIds) {
          await db.update(whatsappMessagesTable).set({ isRead: true }).where(eq(whatsappMessagesTable.id, id));
        }
      }

      const { page, perPage, offset } = parsePagination(args.pagina, args.por_pagina);
      const slice = matched.slice(offset, offset + perPage).reverse();

      return {
        telefone: canonical,
        cliente: clientRow ? { id: clientRow.id, nome: clientRow.name } : null,
        paginacao: {
          pagina: page,
          por_pagina: perPage,
          total: matched.length,
          total_paginas: Math.max(1, Math.ceil(matched.length / perPage)),
        },
        mensagens: slice.map((m) => ({
          id: m.id,
          direcao: m.direction,
          tipo: m.kind,
          status: m.status,
          lida: m.isRead,
          remetente: m.senderName ?? m.senderPhone,
          texto: m.body,
          midia: m.mediaUrl ? { tipo: m.mediaType, url: m.mediaUrl, nome: m.mediaFilename, mime: m.mediaMimeType } : null,
          erro: m.lastError,
          em: formatTimestampSaoPaulo(m.sentAt ?? m.createdAt),
        })),
      };
    },
  },

  // 4. whatsapp_enviar_mensagem (Tier 2 — envio externo para cliente/contato)
  {
    name: "whatsapp_enviar_mensagem",
    module: "whatsapp",
    description:
      "Envia mensagem de texto livre ou mídia (imagem, áudio, PDF/documento por /uploads/..., URL HTTPS segura ou base64) via WhatsApp. Sempre requer confirmado=true (Tier 2).",
    requiredScope: "whatsapp:enviar",
    isWrite: true,
    requiresConfirmation: true,
    inputSchema: {
      type: "object",
      properties: {
        telefone: { type: "string", description: "Telefone destino (DDD + número)." },
        cliente_id: { type: "string", description: "UUID opcional do cliente (resolve telefone automaticamente)." },
        texto: { type: "string", description: "Mensagem de texto ou legenda da mídia." },
        midia_url: { type: "string", description: "URL HTTPS segura ou caminho /uploads/... para envio de mídia." },
        midia_base64: { type: "string", description: "Conteúdo base64 opcional da mídia (até 10 MB)." },
        nome_arquivo: { type: "string" },
        mime_type: { type: "string" },
        enviar_mensagem_cliente: { type: "boolean", description: "true envia ao cliente; false cancela o envio. Obrigatório se perguntar_antes_enviar_cliente estiver ativo." },
        ...CONFIRM_PROPS,
      },
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      let phone = typeof args.telefone === "string" ? args.telefone.trim() : "";
      let clientId: string | null = null;
      let clientName: string | null = null;

      if (args.cliente_id) {
        if (!isUuid(args.cliente_id)) throw new FinanceDomainError("validacao", "cliente_id inválido.");
        const [c] = await db.select().from(clientsTable).where(and(eq(clientsTable.id, args.cliente_id), eq(clientsTable.workspaceId, wsId))).limit(1);
        if (!c) throw new FinanceDomainError("nao_encontrado", "Cliente não encontrado.");
        clientId = c.id;
        clientName = c.name;
        if (!phone && c.phone) phone = c.phone;
      }

      const normalized = normalizeWhatsAppPhone(phone);
      if (!normalized) throw new FinanceDomainError("validacao", "Informe um 'telefone' válido ou 'cliente_id' com telefone.");
      const texto = typeof args.texto === "string" ? args.texto.trim() : "";
      const hasMedia = Boolean((typeof args.midia_url === "string" && args.midia_url.trim()) || (typeof args.midia_base64 === "string" && args.midia_base64.trim()));
      if (!texto && !hasMedia) throw new FinanceDomainError("validacao", "Informe 'texto' ou uma mídia ('midia_url' / 'midia_base64').");

      const explicitSend = parseOptionalClientMessageArg(args.enviar_mensagem_cliente);
      const policySettings = await loadClientMessagingSettings(wsId);
      const decision = resolveClientMessageDecision({
        explicitSend,
        wouldSendClientMessage: true,
        confirmBeforeClientMessage: policySettings.confirmBeforeClientMessage,
        recipientName: clientName,
        recipientPhone: normalized,
        messageKindLabel: hasMedia ? "mensagem com mídia" : "mensagem de texto",
        previewText: texto || (args.nome_arquivo ? `[Mídia: ${String(args.nome_arquivo)}]` : "[Mídia]"),
      });

      if (!ctx.confirmed) {
        return buildDryRunResponse(
          "whatsapp_enviar_mensagem",
          `Enviar WhatsApp ${hasMedia ? "com mídia" : "de texto"} para ${clientName ?? normalized} (${normalized})`,
          {
            telefone: normalized,
            cliente: clientName ? { id: clientId, nome: clientName } : null,
            texto: texto || null,
            tem_midia: hasMedia,
            nome_arquivo: args.nome_arquivo ?? null,
            mensagem_cliente: decision.mcpPreview,
          },
          decision.dryRunAviso ? [decision.dryRunAviso] : [],
        );
      }

      assertClientMessageDecisionConfirmed(decision, "whatsapp_enviar_mensagem");
      if (!decision.shouldSend) {
        return {
          ok: true,
          dry_run: false,
          confirmado: true,
          mensagem_enviada: false,
          enviar_mensagem_cliente: false,
          motivo: "Envio ao cliente desativado (enviar_mensagem_cliente=false).",
        };
      }

      if (hasMedia) {
        const ingested = await ingestMcpMedia({
          url: typeof args.midia_url === "string" ? args.midia_url : null,
          base64: typeof args.midia_base64 === "string" ? args.midia_base64 : null,
          filename: typeof args.nome_arquivo === "string" ? args.nome_arquivo : null,
          mimeType: typeof args.mime_type === "string" ? args.mime_type : null,
          subdir: "whatsapp",
        });
        const buffer = await fs.readFile(ingested.absPath);
        const sent = await sendManualMediaMessage(
          wsId,
          normalized,
          {
            buffer,
            mimetype: ingested.mimeType,
            filename: ingested.fileName,
            caption: texto || undefined,
            mediaType: ingested.mediaKind,
          },
          { clientId, senderName: ctx.principal.actorLabel },
        );
        return {
          ok: true,
          dry_run: false,
          confirmado: true,
          mensagem: { id: sent.id, telefone: sent.recipient, status: sent.status, midia_url: sent.mediaUrl, enviado_em: formatTimestampSaoPaulo(sent.sentAt) },
        };
      }

      const sent = await sendManualTextMessage(wsId, normalized, texto, { clientId, senderName: ctx.principal.actorLabel });
      return {
        ok: true,
        dry_run: false,
        confirmado: true,
        mensagem: { id: sent.id, telefone: sent.recipient, status: sent.status, texto: sent.body, enviado_em: formatTimestampSaoPaulo(sent.sentAt) },
      };
    },
  },

  // 5. whatsapp_enviar_pix (Tier 2)
  {
    name: "whatsapp_enviar_pix",
    module: "whatsapp",
    description: "Gera o código Pix Copia e Cola (padrão BACEN) usando a chave do workspace e envia direto numa conversa do WhatsApp. Sempre requer confirmado=true.",
    requiredScope: "whatsapp:enviar",
    isWrite: true,
    requiresConfirmation: true,
    inputSchema: {
      type: "object",
      properties: {
        telefone: { type: "string" },
        cliente_id: { type: "string" },
        valor: { type: ["number", "string"], description: "Valor em reais (ex.: 300.00)." },
        descricao: { type: "string", description: "Descrição exibida junto ao Pix." },
        lancamento_id: { type: "string", description: "UUID opcional do lançamento financeiro associado." },
        enviar_mensagem_cliente: { type: "boolean", description: "true envia o Pix ao cliente; false cancela o envio. Obrigatório se perguntar_antes_enviar_cliente estiver ativo." },
        ...CONFIRM_PROPS,
      },
      required: ["valor"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const [settings] = await db.select().from(whatsappSettingsTable).where(eq(whatsappSettingsTable.workspaceId, wsId)).limit(1);
      if (!settings?.pixKey) {
        throw new FinanceDomainError("conflito_estado", "Nenhuma chave Pix está configurada em Configurações -> WhatsApp.");
      }
      let phone = typeof args.telefone === "string" ? args.telefone.trim() : "";
      let clientId: string | null = null;
      let clientName: string | null = null;
      if (args.cliente_id && isUuid(args.cliente_id)) {
        const [c] = await db.select().from(clientsTable).where(and(eq(clientsTable.id, args.cliente_id), eq(clientsTable.workspaceId, wsId))).limit(1);
        if (c) {
          clientId = c.id;
          clientName = c.name;
          if (!phone && c.phone) phone = c.phone;
        }
      }
      const normalized = normalizeWhatsAppPhone(phone);
      if (!normalized) throw new FinanceDomainError("validacao", "Informe um telefone válido ou cliente_id com telefone.");

      const amountCents = parseMoneyToCents({ valor: args.valor as any, fieldName: "valor" });
      const descricao = typeof args.descricao === "string" && args.descricao.trim() ? args.descricao.trim() : "Pagamento Teltech";
      const merchantName = settings.pixMerchantName?.trim() || settings.companyName?.trim() || "Teltech";
      const pixBuilt = buildPixAttachmentFromSettings(settings, {
        amountCents,
        reference: isUuid(args.lancamento_id) ? args.lancamento_id : "PIXMCP",
        description: descricao,
      });
      const payload = pixBuilt?.pix.code ?? generatePixPayload({
        pixKey: settings.pixKey,
        pixKeyType: (settings.pixKeyType as PixKeyType | "auto") ?? "auto",
        amountCents,
        merchantName,
        merchantCity: settings.pixMerchantCity ?? "SAO PAULO",
      });
      const usesNativeButton = pixBuilt?.mode === "native";
      const text = usesNativeButton
        ? `Segue o Pix referente a *${descricao}* no valor de *${formatBRL(amountCents)}*:\n\n🔑 *Chave Pix*: ${settings.pixKey}\n👤 *Recebedor*: ${merchantName}\n\nPara pagar, toque no botão de *Pix* abaixo para copiar a chave. 👇`
        : `Segue o Pix referente a *${descricao}* no valor de *${formatBRL(amountCents)}*:\n\n🔑 *Chave Pix*: ${settings.pixKey}\n👤 *Recebedor*: ${merchantName}\n\n📋 Pix Copia e Cola:\n${payload}`;

      const explicitSend = parseOptionalClientMessageArg(args.enviar_mensagem_cliente);
      const decision = resolveClientMessageDecision({
        explicitSend,
        wouldSendClientMessage: true,
        confirmBeforeClientMessage: settings.confirmBeforeClientMessage ?? true,
        recipientName: clientName,
        recipientPhone: normalized,
        messageKindLabel: "cobrança Pix",
        previewText: text,
      });

      if (!ctx.confirmed) {
        return buildDryRunResponse(
          "whatsapp_enviar_pix",
          `Enviar cobrança Pix de ${formatBRL(amountCents)} para ${clientName ?? normalized}`,
          {
            telefone: normalized,
            valor: moneyFields(amountCents),
            descricao,
            modo_pix: usesNativeButton ? "botao_nativo" : "texto_copia_e_cola",
            previa_mensagem: text,
            mensagem_cliente: decision.mcpPreview,
          },
          decision.dryRunAviso ? [decision.dryRunAviso] : [],
        );
      }

      assertClientMessageDecisionConfirmed(decision, "whatsapp_enviar_pix");
      if (!decision.shouldSend) {
        return {
          ok: true,
          dry_run: false,
          confirmado: true,
          mensagem_enviada: false,
          enviar_mensagem_cliente: false,
          motivo: "Envio ao cliente desativado (enviar_mensagem_cliente=false).",
          payload_pix: payload,
        };
      }

      if (usesNativeButton && pixBuilt) {
        const messageId = randomUUID();
        const canonicalRecipient = canonicalBrazilianPhone(normalized) || normalized;
        const outcome = await sendWhatsAppMessage(
          wsId,
          normalized,
          { text, pix: pixBuilt.pix, pixMode: "native" },
          messageId,
        );
        const storedText = `${text}\n\nPix Copia e Cola:\n${payload}`;
        await db.insert(whatsappMessagesTable).values({
          id: messageId,
          workspaceId: wsId,
          clientId,
          transactionId: isUuid(args.lancamento_id) ? args.lancamento_id : null,
          dedupeKey: `outbound:${wsId}:${outcome.waMessageId ?? messageId}`,
          kind: "manual_billing",
          templateModel: "direct_pix",
          channel: "whatsapp",
          origin: "mcp",
          recipient: canonicalRecipient,
          senderName: ctx.principal.actorLabel,
          direction: "outbound",
          body: storedText,
          status: "sent",
          attempts: 1,
          isRead: true,
          sentAt: new Date(),
          waMessageId: outcome.waMessageId,
          lastError: outcome.fallbackReason
            ? `Botão de Pix indisponível; enviado como texto (${outcome.fallbackReason})`.slice(0, 500)
            : null,
        }).onConflictDoNothing();
        return {
          ok: true,
          dry_run: false,
          confirmado: true,
          mensagem_id: messageId,
          telefone: canonicalRecipient,
          modo_envio: outcome.mode,
          payload_pix: payload,
        };
      }

      const sent = await sendManualTextMessage(wsId, normalized, text, {
        clientId,
        transactionId: isUuid(args.lancamento_id) ? args.lancamento_id : null,
        senderName: ctx.principal.actorLabel,
      });
      return { ok: true, dry_run: false, confirmado: true, mensagem_id: sent.id, telefone: sent.recipient, payload_pix: payload };
    },
  },

  // 6. whatsapp_conversa_agir (Tier 2: dar baixa rápida, opt-in, retry)
  {
    name: "whatsapp_conversa_agir",
    module: "whatsapp",
    description:
      "Executa ações operacionais na inbox do WhatsApp: dar baixa rápida em lançamento do cliente, ativar/desativar opt-in de cobranças automáticas ou reenviar mensagem com falha (retry). Requer confirmado=true.",
    requiredScope: "whatsapp:enviar",
    isWrite: true,
    requiresConfirmation: true,
    inputSchema: {
      type: "object",
      properties: {
        acao: { type: "string", enum: ["reenviar_falha", "alternar_opt_in", "marcar_pago"] },
        mensagem_id: { type: "string", description: "UUID da mensagem com falha (para reenviar_falha)." },
        cliente_id: { type: "string", description: "UUID do cliente (para alternar_opt_in)." },
        opt_in: { type: "boolean", description: "Novo valor de opt-in WhatsApp do cliente." },
        lancamento_id: { type: "string", description: "UUID do lançamento (para marcar_pago)." },
        enviar_mensagem_cliente: { type: "boolean", description: "true envia mensagem/recibo ao cliente; false executa sem enviar (ou cancela reenvio)." },
        ...CONFIRM_PROPS,
      },
      required: ["acao"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const acao = String(args.acao);

      if (acao === "reenviar_falha") {
        if (!isUuid(args.mensagem_id)) throw new FinanceDomainError("validacao", "mensagem_id inválido.");
        const [msg] = await db
          .select()
          .from(whatsappMessagesTable)
          .where(and(eq(whatsappMessagesTable.id, args.mensagem_id), eq(whatsappMessagesTable.workspaceId, wsId)))
          .limit(1);
        if (!msg) throw new FinanceDomainError("nao_encontrado", "Mensagem não encontrada.");
        const isClientMsg = !(INTERNAL_PARTNER_ALERT_KINDS as readonly string[]).includes(msg.kind);
        const policySettings = await loadClientMessagingSettings(wsId);
        const explicitSend = parseOptionalClientMessageArg(args.enviar_mensagem_cliente);
        const decision = resolveClientMessageDecision({
          explicitSend,
          wouldSendClientMessage: isClientMsg,
          confirmBeforeClientMessage: policySettings.confirmBeforeClientMessage,
          recipientName: msg.senderName ?? null,
          recipientPhone: msg.recipient,
          messageKindLabel: "reenvio de mensagem WhatsApp",
          previewText: msg.body,
          notEligibleReason: isClientMsg ? null : "Alerta interno para sócio (não é mensagem ao cliente)",
        });
        if (!ctx.confirmed) {
          return buildDryRunResponse(
            "whatsapp_conversa_agir",
            `Reenfileirar mensagem WhatsApp ${args.mensagem_id} para reenvio`,
            {
              mensagem_id: args.mensagem_id,
              destinatario: msg.recipient,
              tipo: msg.kind,
              mensagem_cliente: decision.mcpPreview,
            },
            decision.dryRunAviso ? [decision.dryRunAviso] : [],
          );
        }
        assertClientMessageDecisionConfirmed(decision, "whatsapp_conversa_agir");
        if (isClientMsg && !decision.shouldSend) {
          return {
            ok: true,
            dry_run: false,
            confirmado: true,
            mensagem_enviada: false,
            enviar_mensagem_cliente: false,
            mensagem_id: args.mensagem_id,
            motivo: "Reenvio ao cliente cancelado (enviar_mensagem_cliente=false).",
          };
        }
        const res = await requeueMessage(wsId, args.mensagem_id);
        if (!res.ok) throw new FinanceDomainError("conflito_estado", res.reason || "Não foi possível reenfileirar a mensagem.");
        return { ok: true, dry_run: false, confirmado: true, mensagem_id: args.mensagem_id, enviar_mensagem_cliente: isClientMsg ? true : undefined };
      }

      if (acao === "alternar_opt_in") {
        if (!isUuid(args.cliente_id)) throw new FinanceDomainError("validacao", "cliente_id inválido.");
        const [client] = await db.select().from(clientsTable).where(and(eq(clientsTable.id, args.cliente_id), eq(clientsTable.workspaceId, wsId))).limit(1);
        if (!client) throw new FinanceDomainError("nao_encontrado", "Cliente não encontrado.");
        const nextOptIn = args.opt_in !== undefined ? Boolean(args.opt_in) : !client.whatsappOptIn;
        if (!ctx.confirmed) {
          return buildDryRunResponse("whatsapp_conversa_agir", `${nextOptIn ? "Ativar" : "Desativar"} opt-in de cobranças WhatsApp para "${client.name}"`, {
            cliente_id: client.id,
            nome: client.name,
            opt_in_atual: client.whatsappOptIn,
            opt_in_novo: nextOptIn,
          });
        }
        await db.update(clientsTable).set({ whatsappOptIn: nextOptIn }).where(eq(clientsTable.id, client.id));
        return { ok: true, dry_run: false, confirmado: true, cliente_id: client.id, opt_in: nextOptIn };
      }

      if (acao === "marcar_pago") {
        assertScope(ctx.principal, "financeiro:escrever", "dar baixa financeira pela conversa WhatsApp");
        if (!isUuid(args.lancamento_id)) throw new FinanceDomainError("validacao", "lancamento_id inválido.");
        const [tx] = await db
          .select()
          .from(financialTransactionsTable)
          .where(and(eq(financialTransactionsTable.id, args.lancamento_id), eq(financialTransactionsTable.workspaceId, wsId), isNull(financialTransactionsTable.deletedAt)))
          .limit(1);
        if (!tx) throw new FinanceDomainError("nao_encontrado", "Lançamento não encontrado.");
        const [client] = tx.clientId
          ? await db.select().from(clientsTable).where(and(eq(clientsTable.id, tx.clientId), eq(clientsTable.workspaceId, wsId))).limit(1)
          : [];
        const policySettings = await loadClientMessagingSettings(wsId);
        const eligibility = tx.type === "inflow" && client
          ? evaluateClientReceiptEligibility(client, policySettings)
          : { eligible: false, reason: "Lançamento sem recibo para cliente", recipientPhone: null };
        const receiptPreview = eligibility.eligible && client
          ? composeReceipt(
              {
                description: tx.description,
                amount: tx.amount,
                paidAt: new Date(),
                installmentNumber: tx.installmentNumber,
                installmentsTotal: tx.installmentsTotal,
              },
              client,
              policySettings,
            ).text
          : null;
        const explicitSend = parseOptionalClientMessageArg(args.enviar_mensagem_cliente);
        const decision = resolveClientMessageDecision({
          explicitSend,
          wouldSendClientMessage: eligibility.eligible,
          confirmBeforeClientMessage: policySettings.confirmBeforeClientMessage,
          defaultWhenUnconfirmed: policySettings.receiptEnabled,
          recipientName: client?.name ?? null,
          recipientPhone: eligibility.recipientPhone,
          messageKindLabel: "recibo de pagamento",
          previewText: receiptPreview,
          notEligibleReason: eligibility.reason,
        });
        if (!ctx.confirmed) {
          return buildDryRunResponse(
            "whatsapp_conversa_agir",
            `Baixar lançamento "${tx.description}" (${formatBRL(tx.amount)})`,
            {
              lancamento_id: tx.id,
              descricao: tx.description,
              valor: moneyFields(tx.amount),
              mensagem_cliente: decision.mcpPreview,
            },
            decision.dryRunAviso ? [decision.dryRunAviso] : [],
          );
        }
        assertClientMessageDecisionConfirmed(decision, "whatsapp_conversa_agir");
        const settled = await settleTransaction({
          workspaceId: wsId,
          transactionId: tx.id,
          sendClientReceipt: decision.shouldSend,
          actor: ctx.actor,
        });
        return {
          ok: true,
          dry_run: false,
          confirmado: true,
          enviar_mensagem_cliente: decision.shouldSend,
          mensagem_cliente_enviada: settled.clientReceiptQueued,
          baixa: settled,
        };
      }

      throw new FinanceDomainError("validacao", `Ação inválida: ${acao}`);
    },
  },

  // 7. whatsapp_contatos_gerenciar
  {
    name: "whatsapp_contatos_gerenciar",
    module: "whatsapp",
    description:
      "Lista contatos internos de alertas WhatsApp, verifica se um número existe no WhatsApp (leitura) ou cria/edita/exclui contatos internos (Tier 2 + whatsapp:enviar).",
    requiredScope: "whatsapp:ler",
    requiredScopesAny: ["whatsapp:ler", "whatsapp:enviar"],
    isWrite: true,
    requiresConfirmation: false,
    inputSchema: {
      type: "object",
      properties: {
        acao: { type: "string", enum: ["listar", "verificar_numero", "criar", "editar", "excluir"] },
        contato_id: { type: "string" },
        nome: { type: "string" },
        apelido: { type: "string" },
        cargo: { type: "string" },
        telefone: { type: "string" },
        ativo: { type: "boolean" },
        notificar_retiradas: { type: "boolean" },
        notificar_pagamentos: { type: "boolean" },
        notificar_despesas: { type: "boolean" },
        notificar_movimentacoes: { type: "boolean" },
        motivo: { type: "string" },
        ...CONFIRM_PROPS,
      },
      required: ["acao"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const acao = String(args.acao);

      if (acao === "listar") {
        assertScope(ctx.principal, "whatsapp:ler", "listar contatos WhatsApp");
        const contacts = await db
          .select()
          .from(whatsappContactsTable)
          .where(eq(whatsappContactsTable.workspaceId, wsId))
          .orderBy(asc(whatsappContactsTable.name));
        return {
          total: contacts.length,
          contatos: contacts.map((c) => ({
            id: c.id,
            nome: c.name,
            apelido: c.nickname,
            cargo: c.roleLabel,
            telefone: c.phone,
            ativo: c.active,
            alertas: {
              retiradas: c.notifyWithdrawals,
              pagamentos: c.notifyPayments,
              despesas: c.notifyExpenses,
              movimentacoes: c.notifyMovements,
            },
          })),
        };
      }

      if (acao === "verificar_numero") {
        assertScope(ctx.principal, "whatsapp:ler", "verificar número no WhatsApp");
        const phone = String(args.telefone ?? "").trim();
        if (!phone) throw new FinanceDomainError("validacao", "Informe 'telefone'.");
        const check = await checkWhatsAppNumber(wsId, phone);
        return { telefone: phone, resultado: check };
      }

      assertScope(ctx.principal, "whatsapp:enviar", `${acao} contato interno WhatsApp`);

      if (acao === "criar") {
        const nome = String(args.nome ?? "").trim();
        const phone = normalizeWhatsAppPhone(String(args.telefone ?? ""));
        if (!nome || !phone) throw new FinanceDomainError("validacao", "Informe 'nome' e 'telefone' válido.");
        if (!ctx.confirmed) {
          return buildDryRunResponse("whatsapp_contatos_gerenciar", `Cadastrar contato interno WhatsApp "${nome}" (${phone})`, {
            nome,
            telefone: phone,
            cargo: args.cargo ?? null,
          });
        }
        const [created] = await db
          .insert(whatsappContactsTable)
          .values({
            workspaceId: wsId,
            name: nome,
            nickname: typeof args.apelido === "string" ? args.apelido.trim() || null : null,
            roleLabel: typeof args.cargo === "string" ? args.cargo.trim() || null : null,
            phone,
            active: args.ativo !== false,
            notifyWithdrawals: args.notificar_retiradas !== false,
            notifyPayments: args.notificar_pagamentos === true,
            notifyExpenses: args.notificar_despesas !== false,
            notifyMovements: args.notificar_movimentacoes !== false,
          })
          .returning();
        return { ok: true, dry_run: false, confirmado: true, contato: { id: created.id, nome: created.name, telefone: created.phone } };
      }

      if (!isUuid(args.contato_id)) throw new FinanceDomainError("validacao", "contato_id inválido.");
      const [contact] = await db.select().from(whatsappContactsTable).where(and(eq(whatsappContactsTable.id, args.contato_id), eq(whatsappContactsTable.workspaceId, wsId))).limit(1);
      if (!contact) throw new FinanceDomainError("nao_encontrado", "Contato não encontrado.");

      if (acao === "editar") {
        const updates: Record<string, unknown> = { updatedAt: new Date() };
        if (args.nome !== undefined) updates.name = String(args.nome).trim();
        if (args.apelido !== undefined) updates.nickname = args.apelido ? String(args.apelido).trim() : null;
        if (args.cargo !== undefined) updates.roleLabel = args.cargo ? String(args.cargo).trim() : null;
        if (args.telefone !== undefined) {
          const p = normalizeWhatsAppPhone(String(args.telefone));
          if (!p) throw new FinanceDomainError("validacao", "Telefone inválido.");
          updates.phone = p;
        }
        if (args.ativo !== undefined) updates.active = Boolean(args.ativo);
        if (args.notificar_retiradas !== undefined) updates.notifyWithdrawals = Boolean(args.notificar_retiradas);
        if (args.notificar_pagamentos !== undefined) updates.notifyPayments = Boolean(args.notificar_pagamentos);
        if (args.notificar_despesas !== undefined) updates.notifyExpenses = Boolean(args.notificar_despesas);
        if (args.notificar_movimentacoes !== undefined) updates.notifyMovements = Boolean(args.notificar_movimentacoes);

        if (!ctx.confirmed) {
          return buildDryRunResponse("whatsapp_contatos_gerenciar", `Editar contato interno "${contact.name}"`, { id: contact.id, alteracoes: updates });
        }
        const [updated] = await db.update(whatsappContactsTable).set(updates).where(eq(whatsappContactsTable.id, contact.id)).returning();
        return { ok: true, dry_run: false, confirmado: true, contato: { id: updated.id, nome: updated.name, telefone: updated.phone, ativo: updated.active } };
      }

      if (acao === "excluir") {
        const motivo = requireReason(args, `excluir contato WhatsApp "${contact.name}"`);
        if (!ctx.confirmed) {
          return buildDryRunResponse("whatsapp_contatos_gerenciar", `Excluir contato interno "${contact.name}" (${contact.phone})`, {
            id: contact.id,
            nome: contact.name,
            motivo,
          });
        }
        await db.delete(whatsappContactsTable).where(eq(whatsappContactsTable.id, contact.id));
        return { ok: true, dry_run: false, confirmado: true, contato_excluido: { id: contact.id, nome: contact.name, motivo } };
      }

      throw new FinanceDomainError("validacao", `Ação inválida: ${acao}`);
    },
  },

  // 8. whatsapp_templates_e_previa
  {
    name: "whatsapp_templates_e_previa",
    module: "whatsapp",
    description: "Lista templates de mensagens WhatsApp do workspace, detecta tipo de chave Pix ou renderiza uma prévia de mensagem.",
    requiredScope: "whatsapp:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        acao: { type: "string", enum: ["listar_templates", "previa", "detectar_pix"], default: "listar_templates" },
        tipo_template: { type: "string", description: "Ex.: billing_before, billing_due, billing_overdue, payment_receipt..." },
        chave_pix: { type: "string" },
      },
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const acao = String(args.acao ?? "listar_templates");

      if (acao === "detectar_pix") {
        const key = String(args.chave_pix ?? "").trim();
        if (!key) throw new FinanceDomainError("validacao", "Informe 'chave_pix'.");
        const detected = detectPixKeyType(key);
        return { chave: key, tipo_detectado: detected, rotulo: detected ? PIX_KEY_TYPE_LABEL[detected] : null };
      }

      const [settings] = await db.select().from(whatsappSettingsTable).where(eq(whatsappSettingsTable.workspaceId, wsId)).limit(1);
      const customTemplates = settings?.templates ?? {};

      if (acao === "previa") {
        const kind = String(args.tipo_template ?? "billing_due");
        if (!isTemplateKind(kind)) {
          throw new FinanceDomainError("validacao", `tipo_template inválido: "${kind}".`, { validos: Object.keys(TEMPLATE_META) });
        }
        const body = resolveTemplate(kind, customTemplates);
        const preview = composePreview(kind, settings ?? {});
        return {
          tipo: kind,
          template_ativo: body,
          chave_pix_configurada: Boolean(settings?.pixKey?.trim()),
          nome_recebedor_pix: settings?.pixMerchantName?.trim() || null,
          previa_renderizada: preview.text,
          texto_completo_salvo: storedBody(preview),
        };
      }

      return {
        templates: Object.values(TEMPLATE_META).map((meta) => ({
          tipo: meta.kind,
          titulo: meta.label,
          audiencia: meta.audience,
          personalizado: Boolean(customTemplates[meta.kind]),
          corpo_ativo: resolveTemplate(meta.kind, customTemplates),
          variaveis: meta.variables.map((v) => v.key),
        })),
      };
    },
  },

  // 9. whatsapp_admin_gerenciar (Tier 2 + sistema:admin)
  {
    name: "whatsapp_admin_gerenciar",
    module: "whatsapp",
    description:
      "Gerencia administração da sessão e réguas globais do WhatsApp: atualizar configurações/réguas automáticas, reconectar, iniciar conexão ou desconectar sessão. Requer sistema:admin e confirmado=true.",
    requiredScope: "sistema:admin",
    isWrite: true,
    requiresConfirmation: true,
    inputSchema: {
      type: "object",
      properties: {
        acao: { type: "string", enum: ["atualizar_configuracoes", "executar_regua_agora", "conectar", "reconectar", "desconectar"] },
        cobranca_automatica_ativa: { type: "boolean" },
        dias_antes_vencimento: { type: "number" },
        enviar_no_vencimento: { type: "boolean" },
        dias_apos_vencimento: { type: "number" },
        hora_envio_diario: { type: "number" },
        enviar_fins_de_semana: { type: "boolean", description: "true (padrão) dispara cobranças inclusive aos sábados e domingos; false restringe a dias úteis." },
        consolidar_cobrancas_mesmo_dia: { type: "boolean", description: "true (padrão) consolida 2+ cobranças do mesmo cliente no mesmo dia em uma única mensagem." },
        ignorar_horario: { type: "boolean", description: "Usado com acao='executar_regua_agora' para disparar antes da hora_envio_diario." },
        chave_pix: { type: ["string", "null"] },
        tipo_chave_pix: { type: "string", enum: ["auto", "cpf", "cnpj", "phone", "email", "random"] },
        nome_recebedor_pix: { type: ["string", "null"], description: "Nome do recebedor exibido na cobrança Pix (sem hardcode)." },
        cidade_recebedor_pix: { type: ["string", "null"] },
        modo_envio_pix: { type: "string", enum: ["native", "text"] },
        nome_assistente: { type: "string" },
        nome_empresa: { type: "string" },
        limite_diario: { type: "number" },
        recibo_automatico: { type: "boolean" },
        perguntar_antes_enviar_cliente: { type: "boolean", description: "Global enable/disable: true exige enviar_mensagem_cliente=true|false antes de enviar mensagem ao cliente." },
        alertas_despesas: { type: "boolean" },
        alertas_retiradas: { type: "boolean" },
        alertas_movimentacoes: { type: "boolean" },
        motivo: { type: "string", description: "Motivo obrigatório ao desconectar sessão." },
        ...CONFIRM_PROPS,
      },
      required: ["acao"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const acao = String(args.acao);

      if (acao === "conectar" || acao === "reconectar") {
        if (!ctx.confirmed) {
          return buildDryRunResponse("whatsapp_admin_gerenciar", `Iniciar/reconectar sessão WhatsApp do workspace`, { acao });
        }
        await connectWhatsApp(wsId);
        const status = await getWhatsAppStatus(wsId);
        return { ok: true, dry_run: false, confirmado: true, status };
      }

      if (acao === "desconectar") {
        const motivo = requireReason(args, "desconectar a sessão do WhatsApp");
        if (!ctx.confirmed) {
          return buildDryRunResponse(
            "whatsapp_admin_gerenciar",
            "DESCONECTAR sessão do WhatsApp (será necessário novo QR Code para reconectar)",
            { acao, motivo },
            ["ATENÇÃO: automações de cobrança e cadência de leads ficarão paradas até novo pareamento."],
          );
        }
        await disconnectWhatsApp(wsId, motivo);
        return { ok: true, dry_run: false, confirmado: true, desconectado: true, motivo };
      }

      if (acao === "executar_regua_agora") {
        const ignorarHorario = args.ignorar_horario === true;
        const diag = await diagnoseBillingRule(wsId);
        if (!ctx.confirmed) {
          return buildDryRunResponse(
            "whatsapp_admin_gerenciar",
            `Executar régua automática de cobrança agora (${diag.data_sp}, ignorar_horario=${ignorarHorario})`,
            { acao, ignorar_horario: ignorarHorario, diagnostico: diag },
            diag.alertas,
          );
        }
        const results = await runDailyBillingRule({
          workspaceId: wsId,
          ignoreSendHour: ignorarHorario,
          schedulerMode: false,
          processImmediately: true,
        });
        return {
          ok: true,
          dry_run: false,
          confirmado: true,
          total_processadas: results.length,
          enviadas: results.filter((r) => r.ok && !r.queued).length,
          enfileiradas: results.filter((r) => r.queued).length,
          bloqueadas: results.filter((r) => r.blocked).length,
          erros: results.filter((r) => r.providerError).length,
          resultados: results.map((r) => ({
            ok: r.ok,
            bloqueada: Boolean(r.blocked),
            motivo: r.reasonCode ?? r.reason ?? null,
            mensagem_id: r.message?.id ?? null,
            lancamentos_ids: r.message?.relatedTransactionIds ?? (r.message?.transactionId ? [r.message.transactionId] : []),
          })),
        };
      }

      if (acao === "atualizar_configuracoes") {
        const updates: Record<string, unknown> = { updatedAt: new Date() };
        if (args.cobranca_automatica_ativa !== undefined) updates.autoBillingEnabled = Boolean(args.cobranca_automatica_ativa);
        if (args.dias_antes_vencimento !== undefined) updates.daysBeforeDue = Math.max(0, Math.round(Number(args.dias_antes_vencimento)));
        if (args.enviar_no_vencimento !== undefined) updates.sendOnDueDate = Boolean(args.enviar_no_vencimento);
        if (args.dias_apos_vencimento !== undefined) updates.daysAfterDue = Math.max(0, Math.round(Number(args.dias_apos_vencimento)));
        if (args.hora_envio_diario !== undefined) updates.dailySendHour = Math.min(23, Math.max(0, Math.round(Number(args.hora_envio_diario))));
        if (args.enviar_fins_de_semana !== undefined) updates.sendOnWeekends = Boolean(args.enviar_fins_de_semana);
        if (args.consolidar_cobrancas_mesmo_dia !== undefined) updates.consolidateSameDayBilling = Boolean(args.consolidar_cobrancas_mesmo_dia);
        if (args.chave_pix !== undefined) updates.pixKey = args.chave_pix ? String(args.chave_pix).trim() : null;
        if (args.tipo_chave_pix !== undefined) updates.pixKeyType = String(args.tipo_chave_pix);
        if (args.nome_recebedor_pix !== undefined) updates.pixMerchantName = args.nome_recebedor_pix ? String(args.nome_recebedor_pix).trim().slice(0, 80) : null;
        if (args.cidade_recebedor_pix !== undefined) updates.pixMerchantCity = args.cidade_recebedor_pix ? String(args.cidade_recebedor_pix).trim().slice(0, 15) : null;
        if (args.modo_envio_pix !== undefined) updates.pixDeliveryMode = String(args.modo_envio_pix);
        if (args.nome_assistente !== undefined) updates.assistantName = String(args.nome_assistente).trim();
        if (args.nome_empresa !== undefined) updates.companyName = String(args.nome_empresa).trim();
        if (args.limite_diario !== undefined) updates.dailyMessageLimit = Math.max(1, Math.round(Number(args.limite_diario)));
        if (args.recibo_automatico !== undefined) updates.receiptEnabled = Boolean(args.recibo_automatico);
        if (args.perguntar_antes_enviar_cliente !== undefined) updates.confirmBeforeClientMessage = Boolean(args.perguntar_antes_enviar_cliente);
        if (args.alertas_despesas !== undefined) updates.expenseAlertsEnabled = Boolean(args.alertas_despesas);
        if (args.alertas_retiradas !== undefined) updates.withdrawalAlertsEnabled = Boolean(args.alertas_retiradas);
        if (args.alertas_movimentacoes !== undefined) updates.movementAlertsEnabled = Boolean(args.alertas_movimentacoes);

        if (!ctx.confirmed) {
          return buildDryRunResponse("whatsapp_admin_gerenciar", "Atualizar configurações e réguas automáticas do WhatsApp", { alteracoes: updates });
        }

        const [existing] = await db.select().from(whatsappSettingsTable).where(eq(whatsappSettingsTable.workspaceId, wsId)).limit(1);
        if (existing) {
          await db.update(whatsappSettingsTable).set(updates).where(eq(whatsappSettingsTable.workspaceId, wsId));
        } else {
          await db.insert(whatsappSettingsTable).values({ workspaceId: wsId, ...(updates as any) });
        }
        return { ok: true, dry_run: false, confirmado: true, alteracoes_aplicadas: updates };
      }

      throw new FinanceDomainError("validacao", `Ação inválida: ${acao}`);
    },
  },
];
