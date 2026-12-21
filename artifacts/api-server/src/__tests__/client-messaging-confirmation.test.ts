import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Client, FinancialTransaction, WhatsappMessage, WhatsappSettings } from "@workspace/db";
import type { McpPrincipal, McpScope } from "../mcp/types";
import { ALL_MCP_SCOPES } from "../mcp/types";

process.env.DATABASE_URL ??= "postgresql://unit:test@127.0.0.1:5432/unit_test";

const WS_ID = "00000000-0000-4000-8000-000000000001";

async function loadModules() {
  const [policy, mcpServer, mcpWrite, mcpAudit, mcpIdem, monitor, session] = await Promise.all([
    import("../services/client-messaging-policy"),
    import("../mcp/server"),
    import("../mcp/tools-write"),
    import("../mcp/audit"),
    import("../mcp/idempotency"),
    import("../services/whatsapp-billing-monitor"),
    import("../services/whatsapp-session"),
  ]);
  return { policy, mcpServer, mcpWrite, mcpAudit, mcpIdem, monitor, session };
}

function makePrincipal(scopes: readonly McpScope[] = ALL_MCP_SCOPES): McpPrincipal {
  return {
    keyId: "key-client-msg-test",
    name: "Muse Policy Test",
    actorLabel: "muse",
    workspaceId: WS_ID,
    userId: "11111111-1111-4111-8111-111111111111",
    userRole: "ceo",
    scopes: new Set(scopes),
  };
}

function makeSettings(overrides: Partial<WhatsappSettings> = {}): WhatsappSettings {
  return {
    workspaceId: WS_ID,
    autoBillingEnabled: true,
    daysBeforeDue: 3,
    sendOnDueDate: true,
    daysAfterDue: 3,
    dailySendHour: 10,
    sendOnWeekends: true,
    consolidateSameDayBilling: true,
    pixKey: "14998364338",
    internalAlertPhone: null,
    withdrawalAlertsEnabled: false,
    expenseAlertsEnabled: true,
    movementAlertsEnabled: true,
    clientMessagePushEnabled: true,
    vapidPublicKey: null,
    vapidPrivateKey: null,
    pixKeyType: "phone",
    pixMerchantName: "Teltech",
    pixMerchantCity: "SAO PAULO",
    pixDeliveryMode: "text",
    assistantName: "Nexus",
    companyName: "Teltech",
    receiptEnabled: true,
    confirmBeforeClientMessage: true,
    paymentAlertsEnabled: false,
    optOutHintEnabled: true,
    dailyMessageLimit: 100,
    templates: {},
    updatedAt: new Date("2026-12-17T13:00:00Z"),
    ...overrides,
  };
}

test("política pura: resolveClientMessageDecision exige escolha explícita quando confirmBeforeClientMessage=true e respeita true/false", async () => {
  const { policy } = await loadModules();

  // 1) Sem decisão explícita + política ativa -> exige decisão e bloqueia na confirmação
  const missing = policy.resolveClientMessageDecision({
    explicitSend: undefined,
    wouldSendClientMessage: true,
    confirmBeforeClientMessage: true,
    recipientName: "Loja Alfa",
    recipientPhone: "5514998887766",
    messageKindLabel: "recibo de pagamento",
    previewText: "Olá Loja Alfa, pagamento confirmado!",
  });
  assert.equal(missing.missingRequiredDecision, true);
  assert.equal(missing.decisionProvided, false);
  assert.equal(missing.mcpPreview.exige_decisao_envio_cliente, true);
  assert.equal(missing.mcpPreview.enviar_mensagem_cliente, null);
  assert.ok(missing.mcpPreview.pergunta_ao_usuario?.includes("enviar_mensagem_cliente=true"));
  assert.ok(missing.dryRunAviso?.includes("PERGUNTE AO USUÁRIO"));
  assert.throws(
    () => policy.assertClientMessageDecisionConfirmed(missing, "lancamento_baixar"),
    (err: any) => err?.codigo === "validacao" && err?.detalhes?.campo === "enviar_mensagem_cliente",
  );

  // 2) Com enviar_mensagem_cliente=false -> permite prosseguir sem enviar mensagem
  const disabled = policy.resolveClientMessageDecision({
    explicitSend: false,
    wouldSendClientMessage: true,
    confirmBeforeClientMessage: true,
    recipientName: "Loja Alfa",
    recipientPhone: "5514998887766",
    messageKindLabel: "recibo de pagamento",
  });
  assert.equal(disabled.missingRequiredDecision, false);
  assert.equal(disabled.shouldSend, false);
  assert.equal(disabled.mcpPreview.enviar_mensagem_cliente, false);
  assert.equal(disabled.mcpPreview.enviara_mensagem_cliente, false);
  assert.doesNotThrow(() => policy.assertClientMessageDecisionConfirmed(disabled, "lancamento_baixar"));

  // 3) Com enviar_mensagem_cliente=true -> permite prosseguir e envia mensagem
  const enabled = policy.resolveClientMessageDecision({
    explicitSend: true,
    wouldSendClientMessage: true,
    confirmBeforeClientMessage: true,
    recipientName: "Loja Alfa",
    recipientPhone: "5514998887766",
    messageKindLabel: "recibo de pagamento",
  });
  assert.equal(enabled.missingRequiredDecision, false);
  assert.equal(enabled.shouldSend, true);
  assert.equal(enabled.mcpPreview.enviar_mensagem_cliente, true);
  assert.equal(enabled.mcpPreview.enviara_mensagem_cliente, true);
  assert.doesNotThrow(() => policy.assertClientMessageDecisionConfirmed(enabled, "lancamento_baixar"));

  // 4) Quando política global está desligada (false) e o parâmetro foi omitido -> usa defaultWhenUnconfirmed sem bloquear
  const globalOff = policy.resolveClientMessageDecision({
    explicitSend: undefined,
    wouldSendClientMessage: true,
    confirmBeforeClientMessage: false,
    defaultWhenUnconfirmed: true,
    recipientName: "Loja Alfa",
    recipientPhone: "5514998887766",
    messageKindLabel: "recibo de pagamento",
  });
  assert.equal(globalOff.missingRequiredDecision, false);
  assert.equal(globalOff.shouldSend, true);
  assert.doesNotThrow(() => policy.assertClientMessageDecisionConfirmed(globalOff, "lancamento_baixar"));

  // 5) Quando ação NÃO envia mensagem (ex.: cliente sem opt-in) -> nunca bloqueia
  const ineligible = policy.resolveClientMessageDecision({
    explicitSend: undefined,
    wouldSendClientMessage: false,
    confirmBeforeClientMessage: true,
    recipientName: "Loja Sem OptIn",
    messageKindLabel: "recibo de pagamento",
    notEligibleReason: "Cliente sem autorização (opt-in) de WhatsApp",
  });
  assert.equal(ineligible.missingRequiredDecision, false);
  assert.equal(ineligible.shouldSend, false);
  assert.doesNotThrow(() => policy.assertClientMessageDecisionConfirmed(ineligible, "lancamento_baixar"));

  // 6) Conflito enviar_mensagem_cliente=true com silenciar_notificacoes=true -> erro de validação
  assert.throws(
    () =>
      policy.resolveClientMessageDecision({
        explicitSend: true,
        silenced: true,
        wouldSendClientMessage: true,
        confirmBeforeClientMessage: true,
        messageKindLabel: "recibo de pagamento",
      }),
    (err: any) => err?.codigo === "validacao",
  );
});

test("política pura: evaluateClientReceiptEligibility e parseRestClientMessageFlag", async () => {
  const { policy } = await loadModules();

  const activeClient = { name: "Cliente Ok", phone: "14998887766", status: "active", whatsappOptIn: true };
  assert.equal(policy.evaluateClientReceiptEligibility(activeClient, { receiptEnabled: true }).eligible, true);
  assert.equal(policy.evaluateClientReceiptEligibility(activeClient, { receiptEnabled: false }).eligible, false);
  assert.equal(policy.evaluateClientReceiptEligibility({ ...activeClient, whatsappOptIn: false }, { receiptEnabled: true }).eligible, false);
  assert.equal(policy.evaluateClientReceiptEligibility({ ...activeClient, status: "inactive" }, { receiptEnabled: true }).eligible, false);
  assert.equal(policy.evaluateClientReceiptEligibility({ ...activeClient, phone: null }, { receiptEnabled: true }).eligible, false);

  assert.equal(policy.parseRestClientMessageFlag({ sendClientMessage: false }), false);
  assert.equal(policy.parseRestClientMessageFlag({ sendReceipt: true }), true);
  assert.equal(policy.parseRestClientMessageFlag({ enviar_mensagem_cliente: false }), false);
  assert.equal(policy.parseRestClientMessageFlag({}), undefined);
  assert.throws(
    () => policy.parseRestClientMessageFlag({ sendClientMessage: true, sendReceipt: false }),
    (err: any) => err?.codigo === "validacao",
  );
  assert.throws(
    () => policy.parseRestClientMessageFlag({ sendClientMessage: "sim" as any }),
    (err: any) => err?.codigo === "validacao",
  );
});

test("catálogo MCP: todas as tools que enviam mensagem ao cliente expõem enviar_mensagem_cliente e whatsapp_admin_gerenciar expõe perguntar_antes_enviar_cliente", async () => {
  const { mcpServer } = await loadModules();

  const toolsWithClientToggle = [
    "lancamento_baixar",
    "lancamento_criar",
    "regularizacao_aplicar_lote",
    "cobranca_enviar_whatsapp",
    "whatsapp_enviar_mensagem",
    "whatsapp_enviar_pix",
    "whatsapp_conversa_agir",
    "lead_demo_agir",
  ];

  for (const name of toolsWithClientToggle) {
    const tool = mcpServer.ALL_MCP_TOOLS.find((t) => t.name === name);
    assert.ok(tool, `Ferramenta '${name}' deve existir no catálogo MCP`);
    assert.ok(
      tool.inputSchema.properties?.enviar_mensagem_cliente,
      `Ferramenta '${name}' deve declarar 'enviar_mensagem_cliente' no inputSchema`,
    );
  }

  const loteTool = mcpServer.ALL_MCP_TOOLS.find((t) => t.name === "regularizacao_aplicar_lote")!;
  assert.ok(
    loteTool.inputSchema.properties?.acoes?.items?.properties?.enviar_mensagem_cliente,
    "regularizacao_aplicar_lote deve aceitar enviar_mensagem_cliente por item em acoes[]",
  );

  const adminTool = mcpServer.ALL_MCP_TOOLS.find((t) => t.name === "whatsapp_admin_gerenciar")!;
  assert.ok(
    adminTool.inputSchema.properties?.perguntar_antes_enviar_cliente,
    "whatsapp_admin_gerenciar deve aceitar perguntar_antes_enviar_cliente",
  );

  // Validador estrito aceita enviar_mensagem_cliente e sugere o nome correto em caso de alias/typo
  const baixarTool = mcpServer.ALL_MCP_TOOLS.find((t) => t.name === "lancamento_baixar")!;
  assert.doesNotThrow(() => {
    mcpServer.validateToolArguments(baixarTool, {
      id: randomUUID(),
      enviar_mensagem_cliente: false,
      confirmado: false,
    });
  });
  assert.throws(
    () => {
      mcpServer.validateToolArguments(baixarTool, {
        id: randomUUID(),
        enviar_recibo: false,
        confirmado: false,
      });
    },
    (err: any) => err?.codigo === "validacao" && /enviar_mensagem_cliente/.test(err.message),
  );
});

test("MCP end-to-end em cobranca_enviar_whatsapp: dry_run pergunta ao usuário; confirmado sem flag bloqueia; false cancela sem disparar; true envia; política global false libera padrão", async () => {
  const { mcpServer, mcpWrite, mcpAudit, mcpIdem, monitor } = await loadModules();

  const client: Client = {
    id: randomUUID(),
    workspaceId: WS_ID,
    name: "Cliente Confirmação",
    email: "cli@teltech.com.br",
    phone: "5514998887700",
    document: null,
    status: "active",
    clientType: "normal",
    convertedToNormalAt: null,
    responsibleUserId: null,
    projectId: null,
    indicadoPorClienteId: null,
    photoUrl: null,
    photoVersion: 0,
    photoSource: null,
    whatsappOptIn: true,
    whatsappOptInAt: new Date("2026-12-01T12:00:00Z"),
    notes: null,
    createdAt: new Date("2026-12-01T12:00:00Z"),
    updatedAt: new Date("2026-12-01T12:00:00Z"),
  };
  const tx: FinancialTransaction = {
    id: randomUUID(),
    workspaceId: WS_ID,
    type: "inflow",
    status: "pending",
    description: "Mensalidade Dezembro",
    amount: 30000,
    originalAmount: null,
    dueDate: new Date("2026-12-17T12:00:00Z"),
    paidAt: null,
    paymentMethod: null,
    receiptUrl: null,
    paymentNotes: null,
    externalId: null,
    entryKind: "operational",
    excludeFromDre: false,
    actorLabel: null,
    accountId: null,
    costType: null,
    partnerId: null,
    supplierName: null,
    approvalStatus: "approved",
    approvedBy: null,
    approvedAt: null,
    rejectionReason: null,
    isReimbursement: false,
    reimbursementStatus: null,
    isRecurring: true,
    recurringInterval: "monthly",
    installmentNumber: null,
    installmentsTotal: null,
    installmentGroupId: null,
    pauseBilling: false,
    abonado: false,
    indicacaoId: null,
    motivoAbono: null,
    abonadoEm: null,
    categoryId: null,
    clientId: client.id,
    projectId: null,
    saleId: null,
    saleItemId: null,
    revenueType: "recurring",
    referenceMonth: "2026-12",
    teamMemberId: null,
    parentTransactionId: null,
    notes: null,
    deletedAt: null,
    deletedBy: null,
    deletionReason: null,
    createdAt: new Date("2026-12-01T12:00:00Z"),
    updatedAt: new Date("2026-12-01T12:00:00Z"),
  };

  let settings = makeSettings({ confirmBeforeClientMessage: true });
  const storedMessages: WhatsappMessage[] = [];
  let providerCalls = 0;

  const deps: import("../services/whatsapp-billing-monitor").BillingMonitorDeps = {
    now: () => new Date("2026-12-17T14:00:00-03:00"),
    loadTransactionAndClient: async (_wsId, txId) => (txId === tx.id ? { transaction: tx, client } : null),
    loadWorkspaceSettings: async () => settings,
    listAllAutoBillingSettings: async () => (settings.autoBillingEnabled ? [settings] : []),
    listCandidateTransactionsForDailyRule: async () => [{ transaction: tx, client }],
    hasActiveBillingDuplicate: async (_wsId, dedupeKey) =>
      storedMessages.some(
        (m) => m.billingDedupeKey === dedupeKey && (monitor.ACTIVE_BILLING_DB_STATUSES as readonly string[]).includes(m.status),
      ),
    hasAutomaticRuleHandledToday: async () => false,
    insertMessage: async (values) => {
      const row = {
        id: values.id ?? randomUUID(),
        workspaceId: values.workspaceId,
        transactionId: values.transactionId ?? null,
        clientId: values.clientId ?? null,
        demoLeadId: null,
        cadenceStep: null,
        dedupeKey: values.dedupeKey,
        billingDedupeKey: values.billingDedupeKey ?? null,
        kind: values.kind,
        templateModel: values.templateModel ?? null,
        channel: values.channel ?? "whatsapp",
        origin: values.origin ?? null,
        recipient: values.recipient,
        senderPhone: null,
        senderName: values.senderName ?? null,
        direction: values.direction ?? "outbound",
        isRead: true,
        body: values.body,
        mediaType: null,
        mediaUrl: null,
        mediaMimeType: null,
        mediaFilename: null,
        mediaSize: null,
        mediaDuration: null,
        status: values.status,
        blockReason: values.blockReason ?? null,
        attempts: values.attempts ?? 0,
        maxAttempts: values.maxAttempts ?? 5,
        nextAttemptAt: values.nextAttemptAt ?? new Date(),
        sentAt: values.sentAt ?? null,
        deliveredAt: null,
        readAt: null,
        failedAt: values.failedAt ?? null,
        cancelledAt: values.cancelledAt ?? null,
        waMessageId: values.waMessageId ?? null,
        providerErrorCode: values.providerErrorCode ?? null,
        providerErrorMessage: values.providerErrorMessage ?? null,
        lastError: values.lastError ?? null,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as WhatsappMessage;
      storedMessages.push(row);
      return { inserted: row, conflict: false };
    },
    updateMessage: async (id, patch) => {
      const idx = storedMessages.findIndex((m) => m.id === id);
      if (idx < 0) return null;
      const updated = { ...storedMessages[idx], ...patch } as WhatsappMessage;
      storedMessages[idx] = updated;
      return updated;
    },
    getMessageById: async (_wsId, id) => storedMessages.find((m) => m.id === id) ?? null,
    listMessagesWithMeta: async () => [],
    listAllWorkspaceMessages: async () => [...storedMessages],
    countDailySentMessages: async () => 0,
    getSessionSnapshot: async () => ({
      conectado: true,
      numeroConectado: "5514998364338",
      ultimoNumero: "5514998364338",
      estadoSessao: "conectado",
      conectadoDesde: new Date(),
      ultimaAtividade: new Date(),
      desconectadoDesde: null,
      desconectadoEm: null,
      motivoDesconexao: null,
      codigoDesconexao: null,
      paired: true,
      configured: true,
      reconnecting: false,
      qr: null,
    }),
    sendViaProvider: async () => {
      providerCalls += 1;
      return { mode: "plain", waMessageId: `wa-${providerCalls}` };
    },
  };

  const tools = [mcpWrite.createCobrancaEnviarWhatsAppTool({ deps, recordAudit: async () => {} })];
  const principal = makePrincipal(["cobranca:enviar", "whatsapp:ler"]);
  const audit = mcpAudit.createMemoryMcpAuditStore();
  const idem = mcpIdem.createMemoryIdempotencyStore();

  // 1) Dry-run sem enviar_mensagem_cliente retorna pergunta explícita no bloco mensagem_cliente
  const dry = await mcpServer.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "cobranca_enviar_whatsapp", arguments: { lancamento_id: tx.id, confirmado: false } },
    },
    principal,
    { tools, auditStore: audit.store, idempotencyStore: idem },
  );
  const dryBody = (dry?.result as any).structuredContent;
  assert.equal(dryBody.dry_run, true);
  assert.equal(dryBody.previa.mensagem_cliente.exige_decisao_envio_cliente, true);
  assert.equal(dryBody.previa.mensagem_cliente.enviar_mensagem_cliente, null);
  assert.ok(dryBody.avisos.some((a: string) => a.includes("PERGUNTE AO USUÁRIO")));

  // 2) Confirmado SEM enviar_mensagem_cliente -> bloqueia com erro validacao e NÃO envia
  const blockedNoFlag = await mcpServer.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "cobranca_enviar_whatsapp", arguments: { lancamento_id: tx.id, confirmado: true, idempotency_key: "c1" } },
    },
    principal,
    { tools, auditStore: audit.store, idempotencyStore: idem },
  );
  assert.equal((blockedNoFlag?.result as any).isError, true);
  assert.equal((blockedNoFlag?.result as any).structuredContent.erro.codigo, "validacao");
  assert.equal((blockedNoFlag?.result as any).structuredContent.erro.detalhes.campo, "enviar_mensagem_cliente");
  assert.equal(providerCalls, 0);

  // 3) Confirmado COM enviar_mensagem_cliente=false -> retorna nao_enviada (envio_desativado_operador) sem chamar provedor
  const cancelled = await mcpServer.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "cobranca_enviar_whatsapp",
        arguments: { lancamento_id: tx.id, confirmado: true, enviar_mensagem_cliente: false, idempotency_key: "c2" },
      },
    },
    principal,
    { tools, auditStore: audit.store, idempotencyStore: idem },
  );
  assert.equal((cancelled?.result as any).isError, false);
  const cancelBody = (cancelled?.result as any).structuredContent;
  assert.equal(cancelBody.enviado, false);
  assert.equal(cancelBody.enviar_mensagem_cliente, false);
  assert.equal(cancelBody.motivo, "envio_desativado_operador");
  assert.equal(providerCalls, 0);

  // 4) Confirmado COM enviar_mensagem_cliente=true -> dispara normalmente!
  const sent = await mcpServer.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "cobranca_enviar_whatsapp",
        arguments: { lancamento_id: tx.id, confirmado: true, enviar_mensagem_cliente: true, idempotency_key: "c3" },
      },
    },
    principal,
    { tools, auditStore: audit.store, idempotencyStore: idem },
  );
  assert.equal((sent?.result as any).isError, false);
  assert.equal((sent?.result as any).structuredContent.status, "enviada");
  assert.equal((sent?.result as any).structuredContent.enviar_mensagem_cliente, true);
  assert.equal(providerCalls, 1);

  // 5) Quando a opção global está DESATIVADA (confirmBeforeClientMessage=false), confirmado sem flag não bloqueia por validação
  storedMessages.length = 0;
  settings = makeSettings({ confirmBeforeClientMessage: false });
  const sentWithGlobalOff = await mcpServer.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "cobranca_enviar_whatsapp",
        arguments: { lancamento_id: tx.id, confirmado: true, idempotency_key: "c4" },
      },
    },
    principal,
    { tools, auditStore: audit.store, idempotencyStore: idem },
  );
  assert.equal((sentWithGlobalOff?.result as any).isError, false);
  assert.equal((sentWithGlobalOff?.result as any).structuredContent.status, "enviada");
  assert.equal(providerCalls, 2);
});
