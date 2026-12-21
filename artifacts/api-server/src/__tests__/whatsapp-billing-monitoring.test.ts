import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Client, FinancialTransaction, WhatsappMessage, WhatsappSettings } from "@workspace/db";
import type { McpPrincipal, McpScope } from "../mcp/types";

process.env.DATABASE_URL ??= "postgresql://unit:test@127.0.0.1:5432/unit_test";

async function loadModules() {
  const [monitor, session, mcpServer, mcpWhatsapp, mcpWrite, mcpAudit, mcpIdem] = await Promise.all([
    import("../services/whatsapp-billing-monitor"),
    import("../services/whatsapp-session"),
    import("../mcp/server"),
    import("../mcp/tools-whatsapp"),
    import("../mcp/tools-write"),
    import("../mcp/audit"),
    import("../mcp/idempotency"),
  ]);
  return { monitor, session, mcpServer, mcpWhatsapp, mcpWrite, mcpAudit, mcpIdem };
}

const WS_ID = "00000000-0000-4000-8000-000000000001";

function makePrincipal(scopes: readonly McpScope[]): McpPrincipal {
  return {
    keyId: "test-key",
    name: "Muse Monitor Test",
    actorLabel: "muse",
    workspaceId: WS_ID,
    userId: "00000000-0000-4000-8000-000000000002",
    userRole: "ceo",
    scopes: new Set(scopes),
  };
}

function makeClient(overrides: Partial<Client> = {}): Client {
  const now = new Date("2026-12-17T13:00:00Z");
  return {
    id: randomUUID(),
    workspaceId: WS_ID,
    name: "Cliente Teste Ltda",
    document: "12345678000199",
    email: "cliente@teste.com.br",
    phone: "5514998364338",
    photoUrl: null,
    photoVersion: 0,
    photoSource: null,
    whatsappOptIn: true,
    whatsappOptInAt: now,
    status: "active",
    notes: null,
    projectId: null,
    responsibleUserId: null,
    indicadoPorClienteId: null,
    cancelledAt: null,
    cancellationReason: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as Client;
}

function makeTransaction(clientId: string, overrides: Partial<FinancialTransaction> = {}): FinancialTransaction {
  const now = new Date("2026-12-17T13:00:00Z");
  return {
    id: randomUUID(),
    workspaceId: WS_ID,
    type: "inflow",
    status: "pending",
    description: "Mensalidade PDV 12/2026",
    amount: 35000,
    notes: null,
    dueDate: new Date("2026-12-17T12:00:00Z"),
    paidAt: null,
    paymentMethod: null,
    receiptUrl: null,
    accountId: null,
    paymentNotes: null,
    originalAmount: null,
    parentTransactionId: null,
    externalId: null,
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
    clientId,
    projectId: null,
    saleId: null,
    saleItemId: null,
    revenueType: "recurring",
    referenceMonth: "2026-12",
    teamMemberId: null,
    deletedAt: null,
    deletedBy: null,
    deletionReason: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as FinancialTransaction;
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

function createHarness(
  monitor: Awaited<ReturnType<typeof loadModules>>["monitor"],
  sessionMod: Awaited<ReturnType<typeof loadModules>>["session"],
) {
  let currentNow = new Date("2026-12-17T14:00:00-03:00");
  const clients = new Map<string, Client>();
  const transactions = new Map<string, FinancialTransaction>();
  const messages: WhatsappMessage[] = [];
  let settings: WhatsappSettings = makeSettings();

  let sessionSnap: import("../services/whatsapp-session").WhatsAppSessionSnapshot = {
    conectado: true,
    numeroConectado: "5514998364338",
    ultimoNumero: "5514998364338",
    estadoSessao: "conectado",
    conectadoDesde: new Date("2026-12-17T08:00:00-03:00"),
    ultimaAtividade: new Date("2026-12-17T13:55:00-03:00"),
    desconectadoDesde: null,
    motivoDesconexao: null,
    codigoDesconexao: null,
    paired: true,
    configured: true,
    reconnecting: false,
    qr: null,
  };

  let providerCalls: Array<{ recipient: string; messageId: string; text: string }> = [];
  let providerHandler: (
    workspaceId: string,
    recipient: string,
    message: any,
    messageId: string,
  ) => Promise<{ waMessageId: string | null; mode: "plain" | "native" | "text_with_code" }> = async (
    _wsId,
    recipient,
    message,
    messageId,
  ) => {
    providerCalls.push({ recipient, messageId, text: message.text });
    sessionSnap.ultimaAtividade = new Date(currentNow.getTime());
    return { waMessageId: `WA_${providerCalls.length}_${messageId.slice(0, 8)}`, mode: "text_with_code" };
  };

  const deps: import("../services/whatsapp-billing-monitor").BillingMonitorDeps = {
    now: () => new Date(currentNow.getTime()),
    async loadTransactionAndClient(wsId, txId) {
      const tx = transactions.get(txId);
      if (!tx || tx.workspaceId !== wsId) return null;
      const client = tx.clientId ? (clients.get(tx.clientId) ?? null) : null;
      return { transaction: tx, client };
    },
    async loadWorkspaceSettings(wsId) {
      return settings.workspaceId === wsId ? settings : null;
    },
    async listAllAutoBillingSettings() {
      return settings.autoBillingEnabled ? [settings] : [];
    },
    async listCandidateTransactionsForDailyRule(wsId, earliestDue, latestDue) {
      const out: Array<{ transaction: FinancialTransaction; client: Client }> = [];
      for (const tx of transactions.values()) {
        if (tx.workspaceId !== wsId || tx.type !== "inflow" || tx.deletedAt) continue;
        if (tx.dueDate < earliestDue || tx.dueDate > latestDue) continue;
        const client = tx.clientId ? clients.get(tx.clientId) : null;
        if (!client) continue;
        out.push({ transaction: tx, client });
      }
      return out;
    },
    async hasActiveBillingDuplicate(wsId, billingDedupeKey) {
      return messages.some(
        (m) =>
          m.workspaceId === wsId &&
          m.billingDedupeKey === billingDedupeKey &&
          (monitor.ACTIVE_BILLING_DB_STATUSES as readonly string[]).includes(m.status),
      );
    },
    async hasAutomaticRuleHandledToday(wsId, billingDedupeKey, expectedReason) {
      return messages.some((m) => {
        if (m.workspaceId !== wsId || m.billingDedupeKey !== billingDedupeKey) return false;
        if (m.origin !== "regua_automatica") return false;
        if (expectedReason === null) {
          return (
            (monitor.ACTIVE_BILLING_DB_STATUSES as readonly string[]).includes(m.status) ||
            m.status === "failed"
          );
        }
        return m.blockReason === expectedReason;
      });
    },
    async insertMessage(record) {
      if (
        record.billingDedupeKey &&
        (monitor.ACTIVE_BILLING_DB_STATUSES as readonly string[]).includes(record.status)
      ) {
        const dup = messages.some(
          (m) =>
            m.workspaceId === record.workspaceId &&
            m.billingDedupeKey === record.billingDedupeKey &&
            (monitor.ACTIVE_BILLING_DB_STATUSES as readonly string[]).includes(m.status),
        );
        if (dup) return { inserted: null, conflict: true };
      }
      const createdAt = record.createdAt ?? new Date(currentNow.getTime());
      const row: WhatsappMessage = {
        id: record.id ?? randomUUID(),
        workspaceId: record.workspaceId,
        transactionId: record.transactionId,
        relatedTransactionIds: record.relatedTransactionIds ?? null,
        clientId: record.clientId,
        demoLeadId: null,
        cadenceStep: null,
        dedupeKey: record.dedupeKey,
        billingDedupeKey: record.billingDedupeKey,
        kind: record.kind,
        templateModel: record.templateModel,
        channel: record.channel,
        origin: record.origin,
        recipient: record.recipient,
        senderPhone: null,
        senderName: record.senderName ?? null,
        direction: record.direction ?? "outbound",
        body: record.body,
        status: record.status,
        blockReason: record.blockReason ?? null,
        isRead: false,
        attempts: record.attempts ?? 0,
        maxAttempts: record.maxAttempts ?? 5,
        nextAttemptAt: record.nextAttemptAt ?? createdAt,
        sentAt: record.sentAt ?? null,
        deliveredAt: record.deliveredAt ?? null,
        readAt: record.readAt ?? null,
        failedAt: record.failedAt ?? null,
        cancelledAt: record.cancelledAt ?? null,
        waMessageId: record.waMessageId ?? null,
        providerErrorCode: record.providerErrorCode ?? null,
        providerErrorMessage: record.providerErrorMessage ?? null,
        lastError: record.lastError ?? null,
        mediaType: null,
        mediaUrl: null,
        mediaMimeType: null,
        mediaFilename: null,
        mediaSize: null,
        mediaDuration: null,
        createdAt,
        updatedAt: record.updatedAt ?? createdAt,
      };
      messages.push(row);
      return { inserted: row, conflict: false };
    },
    async updateMessage(messageId, patch) {
      const idx = messages.findIndex((m) => m.id === messageId);
      if (idx === -1) return null;
      const updated = { ...messages[idx], ...patch } as WhatsappMessage;
      messages[idx] = updated;
      return updated;
    },
    async getMessageById(wsId, messageId) {
      return messages.find((m) => m.workspaceId === wsId && m.id === messageId) ?? null;
    },
    async listMessagesWithMeta(wsId) {
      return messages
        .filter((m) => m.workspaceId === wsId)
        .map((m) => ({
          message: m,
          clientName: m.clientId ? (clients.get(m.clientId)?.name ?? null) : null,
          transactionDescription: m.transactionId ? (transactions.get(m.transactionId)?.description ?? null) : null,
        }));
    },
    async listAllWorkspaceMessages(wsId) {
      return messages.filter((m) => m.workspaceId === wsId);
    },
    async countDailySentMessages(wsId, since) {
      return messages.filter(
        (m) =>
          m.workspaceId === wsId &&
          (monitor.SENT_DB_STATUSES as readonly string[]).includes(m.status) &&
          m.sentAt &&
          m.sentAt >= since,
      ).length;
    },
    async getSessionSnapshot() {
      return { ...sessionSnap };
    },
    async sendViaProvider(wsId, recipient, message, messageId) {
      if (!sessionSnap.conectado) {
        throw new sessionMod.WhatsAppProviderError("WHATSAPP_DISCONNECTED", "WhatsApp não conectado", {
          retryable: sessionSnap.paired && sessionSnap.estadoSessao === "desconectado",
          isDisconnected: true,
        });
      }
      return providerHandler(wsId, recipient, message, messageId);
    },
  };

  return {
    deps,
    clients,
    transactions,
    messages,
    getSettings: () => settings,
    setSettings: (s: Partial<WhatsappSettings>) => {
      settings = { ...settings, ...s };
    },
    setNow: (d: Date) => {
      currentNow = d;
    },
    setSession: (patch: Partial<typeof sessionSnap>) => {
      sessionSnap = { ...sessionSnap, ...patch };
    },
    getProviderCalls: () => providerCalls,
    resetProviderCalls: () => {
      providerCalls = [];
    },
    setProviderHandler: (fn: typeof providerHandler) => {
      providerHandler = fn;
    },
    addInboundMessage: (senderPhone: string, senderName: string, body: string, at: Date) => {
      messages.push({
        id: randomUUID(),
        workspaceId: WS_ID,
        transactionId: null,
        relatedTransactionIds: null,
        clientId: null,
        demoLeadId: null,
        cadenceStep: null,
        dedupeKey: `inbound:${WS_ID}:${randomUUID()}`,
        billingDedupeKey: null,
        kind: "client_reply",
        templateModel: null,
        channel: "whatsapp",
        origin: null,
        recipient: sessionSnap.numeroConectado ?? "Nexus",
        senderPhone,
        senderName,
        direction: "inbound",
        body,
        status: "received",
        blockReason: null,
        isRead: false,
        attempts: 0,
        maxAttempts: 5,
        nextAttemptAt: at,
        sentAt: at,
        deliveredAt: null,
        readAt: null,
        failedAt: null,
        cancelledAt: null,
        waMessageId: `IN_${randomUUID().slice(0, 8)}`,
        providerErrorCode: null,
        providerErrorMessage: null,
        lastError: null,
        mediaType: null,
        mediaUrl: null,
        mediaMimeType: null,
        mediaFilename: null,
        mediaSize: null,
        mediaDuration: null,
        createdAt: at,
        updatedAt: at,
      });
    },
  };
}

// ─── Teste de Aceitação 1 ─────────────────────────────────────────────────────

test("Aceitação 1: cobrança enviada pelo MCP, pela interface e pela régua aparecem no mensagens_listar com a origem certa", async () => {
  const { monitor, session, mcpServer, mcpWhatsapp, mcpWrite, mcpAudit, mcpIdem } = await loadModules();
  const h = createHarness(monitor, session);

  const cliMcp = makeClient({ name: "Cliente MCP", phone: "5514991110001" });
  const cliUi = makeClient({ name: "Cliente UI", phone: "5514991110002" });
  const cliRegua = makeClient({ name: "Cliente Régua", phone: "5514991110003" });
  h.clients.set(cliMcp.id, cliMcp);
  h.clients.set(cliUi.id, cliUi);
  h.clients.set(cliRegua.id, cliRegua);

  const txMcp = makeTransaction(cliMcp.id, { description: "Fatura MCP", dueDate: new Date("2026-12-17T12:00:00Z") });
  const txUi = makeTransaction(cliUi.id, { description: "Fatura UI", dueDate: new Date("2026-12-17T12:00:00Z") });
  const txRegua = makeTransaction(cliRegua.id, { description: "Fatura Régua", dueDate: new Date("2026-12-17T12:00:00Z") });
  h.transactions.set(txMcp.id, txMcp);
  h.transactions.set(txUi.id, txUi);
  h.transactions.set(txRegua.id, txRegua);

  const tools = [
    ...mcpWhatsapp.createWhatsAppMonitoringTools(h.deps),
    mcpWrite.createCobrancaEnviarWhatsAppTool({
      deps: h.deps,
      recordAudit: async () => {},
    }),
  ];
  const principal = makePrincipal(["whatsapp:ler", "financeiro:ler", "cobranca:enviar"]);
  const audit = mcpAudit.createMemoryMcpAuditStore();
  const idem = mcpIdem.createMemoryIdempotencyStore();

  // 1. Via MCP (confirmado=true)
  const mcpSend = await mcpServer.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "cobranca_enviar_whatsapp",
        arguments: { lancamento_id: txMcp.id, confirmado: true, enviar_mensagem_cliente: true, idempotency_key: "acc1-mcp" },
      },
    },
    principal,
    { tools, auditStore: audit.store, idempotencyStore: idem },
  );
  assert.equal((mcpSend?.result as any).isError, false);
  assert.equal((mcpSend?.result as any).structuredContent.origem, "mcp");
  assert.equal((mcpSend?.result as any).structuredContent.status, "enviada");

  // 2. Via Interface (manual_ui)
  const uiSend = await monitor.dispatchBillingMessage(
    {
      workspaceId: WS_ID,
      transactionId: txUi.id,
      origin: "manual_ui",
      kind: "manual_billing",
      processImmediately: true,
    },
    h.deps,
  );
  assert.equal(uiSend.ok, true);
  assert.equal(uiSend.message?.origin, "manual_ui");
  assert.equal(uiSend.message?.status, "sent");

  // 3. Via Régua Automática (regua_automatica) — só dispara txRegua pois txMcp e txUi já foram enviados hoje
  const reguaResults = await monitor.runDailyBillingRule(
    { workspaceId: WS_ID, schedulerMode: true, processImmediately: true },
    h.deps,
  );
  const reguaSent = reguaResults.find((r) => r.message?.transactionId === txRegua.id);
  assert.ok(reguaSent?.ok, "Régua deveria enviar txRegua");
  assert.equal(reguaSent?.message?.origin, "regua_automatica");
  assert.equal(reguaSent?.message?.status, "sent");

  // Consultar via MCP mensagens_listar (leitura livre, sem confirmado)
  const listAll = await mcpServer.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "mensagens_listar", arguments: { status: "enviada" } },
    },
    principal,
    { tools, auditStore: audit.store },
  );
  assert.equal((listAll?.result as any).isError, false);
  const data = (listAll?.result as any).structuredContent;
  assert.equal(data.itens.length, 3);
  const origensByTx = new Map(data.itens.map((i: any) => [i.lancamento_id, i.origem]));
  assert.equal(origensByTx.get(txMcp.id), "mcp");
  assert.equal(origensByTx.get(txUi.id), "manual_ui");
  assert.equal(origensByTx.get(txRegua.id), "regua_automatica");

  // Filtrar cada origem individualmente no mensagens_listar
  for (const [origem, expectedTxId] of [
    ["mcp", txMcp.id],
    ["manual_ui", txUi.id],
    ["regua_automatica", txRegua.id],
  ] as const) {
    const res = await mcpServer.dispatchMcpRequest(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "mensagens_listar", arguments: { origem, status: "enviada" } },
      },
      principal,
      { tools, auditStore: audit.store },
    );
    const items = (res?.result as any).structuredContent.itens;
    assert.equal(items.length, 1, `Esperava 1 mensagem enviada para origem=${origem}`);
    assert.equal(items[0].lancamento_id, expectedTxId);
    assert.equal(items[0].origem, origem);
    assert.ok(items[0].provedor_mensagem_id);
    assert.ok(items[0].enviado_em);
  }
});

// ─── Teste de Aceitação 2 ─────────────────────────────────────────────────────

test("Aceitação 2: tentar enviar a mesma cobrança duas vezes no mesmo dia barra a segunda como duplicada_barrada e não envia", async () => {
  const { monitor, session, mcpServer, mcpWhatsapp, mcpWrite, mcpAudit, mcpIdem } = await loadModules();
  const h = createHarness(monitor, session);

  const client = makeClient({ name: "Loja Duplicada", phone: "5514992220001" });
  const tx = makeTransaction(client.id, { description: "Mensalidade Dezembro", dueDate: new Date("2026-12-17T12:00:00Z") });
  h.clients.set(client.id, client);
  h.transactions.set(tx.id, tx);

  const tools = [
    ...mcpWhatsapp.createWhatsAppMonitoringTools(h.deps),
    mcpWrite.createCobrancaEnviarWhatsAppTool({ deps: h.deps, recordAudit: async () => {} }),
  ];
  const principal = makePrincipal(["whatsapp:ler", "cobranca:enviar"]);
  const audit = mcpAudit.createMemoryMcpAuditStore();
  const idem = mcpIdem.createMemoryIdempotencyStore();

  // 1ª tentativa (MCP) -> enviada
  const first = await mcpServer.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "cobranca_enviar_whatsapp",
        arguments: { lancamento_id: tx.id, confirmado: true, enviar_mensagem_cliente: true, idempotency_key: "dup-1" },
      },
    },
    principal,
    { tools, auditStore: audit.store, idempotencyStore: idem },
  );
  assert.equal((first?.result as any).structuredContent.status, "enviada");
  assert.equal((first?.result as any).structuredContent.enviado, true);
  assert.equal(h.getProviderCalls().length, 1);

  // 2ª tentativa no MESMO dia (nova idempotency_key, mesmo cliente + lançamento + modelo + dia) -> duplicada_barrada
  const second = await mcpServer.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "cobranca_enviar_whatsapp",
        arguments: { lancamento_id: tx.id, confirmado: true, enviar_mensagem_cliente: true, idempotency_key: "dup-2" },
      },
    },
    principal,
    { tools, auditStore: audit.store, idempotencyStore: idem },
  );
  const secPayload = (second?.result as any).structuredContent;
  assert.equal(secPayload.enviado, false);
  assert.equal(secPayload.bloqueada, true);
  assert.equal(secPayload.status, "nao_enviada");
  assert.equal(secPayload.motivo, "duplicada_barrada");
  assert.equal(h.getProviderCalls().length, 1, "Provedor NÃO pode ser chamado na tentativa duplicada");

  // 3ª tentativa vinda da interface (manual_ui) no mesmo dia e modelo -> também duplicada_barrada!
  const thirdUi = await monitor.dispatchBillingMessage(
    { workspaceId: WS_ID, transactionId: tx.id, origin: "manual_ui", processImmediately: true },
    h.deps,
  );
  assert.equal(thirdUi.ok, false);
  assert.equal(thirdUi.reasonCode, "duplicada_barrada");
  assert.equal(h.getProviderCalls().length, 1);

  // Verificar no mensagens_listar
  const listed = await mcpServer.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "mensagens_listar", arguments: { lancamento_id: tx.id } },
    },
    principal,
    { tools, auditStore: audit.store },
  );
  const body = (listed?.result as any).structuredContent;
  assert.equal(body.paginacao.total, 3);
  assert.equal(body.resumo.por_status.enviada, 1);
  assert.equal(body.resumo.por_status.nao_enviada, 2);
  assert.equal(body.resumo.duplicadas_barradas, 2);
  assert.equal(body.resumo.nao_enviadas_por_motivo.duplicada_barrada, 2);
  // Todas compartilham a mesma chave_deduplicacao (cliente + lancamento + modelo + dia)
  const expectedKey = `${client.id}:${tx.id}:billing_due:2026-12-17`;
  for (const item of body.itens) {
    assert.equal(item.chave_deduplicacao, expectedKey);
  }

  // No dia seguinte, o mesmo cliente + lançamento + modelo pode ser enviado novamente
  h.setNow(new Date("2026-12-18T11:00:00-03:00"));
  const nextDay = await monitor.dispatchBillingMessage(
    { workspaceId: WS_ID, transactionId: tx.id, origin: "manual_ui", templateModel: "billing_due", processImmediately: true },
    h.deps,
  );
  assert.equal(nextDay.ok, true);
  assert.equal(h.getProviderCalls().length, 2);
});

// ─── Teste de Aceitação 3 ─────────────────────────────────────────────────────

test("Aceitação 3: desconectar WhatsApp e disparar régua mantém na fila ou nao_enviada com motivo whatsapp_desconectado, nada marcada como enviada, e whatsapp_status detalha queda e fila", async () => {
  const { monitor, session, mcpServer, mcpWhatsapp, mcpAudit } = await loadModules();
  const h = createHarness(monitor, session);

  const clientA = makeClient({ name: "Cliente Desconectado A", phone: "5514993330001" });
  const txA = makeTransaction(clientA.id, { description: "Fatura A", dueDate: new Date("2026-12-17T12:00:00Z") });
  h.clients.set(clientA.id, clientA);
  h.transactions.set(txA.id, txA);

  // Registrar uma mensagem recebida anterior para validar ultima_mensagem_recebida no whatsapp_status
  h.addInboundMessage("5514993330001", "Cliente Desconectado A", "Oi, já vou pagar", new Date("2026-12-17T11:30:00-03:00"));

  const tools = mcpWhatsapp.createWhatsAppMonitoringTools(h.deps);
  const principal = makePrincipal(["whatsapp:ler"]);
  const audit = mcpAudit.createMemoryMcpAuditStore();

  // Cenário 3A: Queda transitória (sessão pareada reconectando) -> fica na fila (na_fila) com motivo whatsapp_desconectado
  const dropTime = new Date("2026-12-17T13:45:00-03:00");
  h.setSession({
    conectado: false,
    paired: true,
    estadoSessao: "desconectado",
    conectadoDesde: null,
    desconectadoDesde: dropTime,
    motivoDesconexao: "Conexão perdida ou tempo esgotado com o WhatsApp (408)",
    codigoDesconexao: "408",
  });

  await monitor.runDailyBillingRule(
    { workspaceId: WS_ID, schedulerMode: false, processImmediately: false, maxAttempts: 2 },
    h.deps,
  );
  assert.equal(h.getProviderCalls().length, 0);

  // Verificar whatsapp_status via MCP
  const statusRes = await mcpServer.dispatchMcpRequest(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whatsapp_status", arguments: {} } },
    principal,
    { tools, auditStore: audit.store },
  );
  assert.equal((statusRes?.result as any).isError, false);
  const statusData = (statusRes?.result as any).structuredContent;
  assert.equal(statusData.conectado, false);
  assert.equal(statusData.estado_sessao, "desconectado");
  assert.ok(statusData.desconectado_desde, "desconectado_desde deve estar preenchido");
  assert.match(statusData.motivo_desconexao, /408/);
  assert.equal(statusData.fila_atual, 1);
  assert.equal(statusData.ultima_mensagem_recebida?.remetente, "5514993330001");

  // Verificar mensagens_listar via MCP: nada marcado como enviada!
  const listQueued = await mcpServer.dispatchMcpRequest(
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "mensagens_listar", arguments: {} } },
    principal,
    { tools, auditStore: audit.store },
  );
  const queuedData = (listQueued?.result as any).structuredContent;
  assert.equal(queuedData.resumo.por_status.enviada, 0);
  assert.equal(queuedData.resumo.por_status.na_fila, 1);
  assert.equal(queuedData.itens[0].status, "na_fila");
  assert.equal(queuedData.itens[0].motivo, "whatsapp_desconectado");

  // Esgotar tentativas de retry enquanto desconectado -> transita para nao_enviada com motivo whatsapp_desconectado
  const queuedMsg = h.messages.find((m) => m.transactionId === txA.id)!;
  const retry1 = await monitor.deliverBillingMessage(queuedMsg, {}, h.deps);
  assert.equal(retry1?.status, "retry");
  assert.equal(retry1?.attempts, 1);
  const retry2 = await monitor.deliverBillingMessage(retry1!, {}, h.deps);
  assert.equal(retry2?.status, "not_sent");
  assert.equal(retry2?.blockReason, "whatsapp_desconectado");
  assert.equal(retry2?.attempts, 2);

  // Cenário 3B: Desconexão definitiva (sessao_expirada / não pareado) -> vai direto para nao_enviada com motivo whatsapp_desconectado
  const clientB = makeClient({ name: "Cliente Desconectado B", phone: "5514993330002" });
  const txB = makeTransaction(clientB.id, { description: "Fatura B", dueDate: new Date("2026-12-17T12:00:00Z") });
  h.clients.set(clientB.id, clientB);
  h.transactions.set(txB.id, txB);

  h.setSession({
    conectado: false,
    paired: false,
    numeroConectado: null,
    estadoSessao: "sessao_expirada",
    desconectadoDesde: new Date("2026-12-17T13:50:00-03:00"),
    motivoDesconexao: "Sessão expirada ou desconectada pelo aparelho (401)",
    codigoDesconexao: "401",
  });

  const resB = await monitor.dispatchBillingMessage(
    { workspaceId: WS_ID, transactionId: txB.id, origin: "regua_automatica", kind: "billing_due", processImmediately: true },
    h.deps,
  );
  assert.equal(resB.ok, false);
  assert.equal(resB.message?.status, "not_sent");
  assert.equal(resB.message?.blockReason, "whatsapp_desconectado");
  assert.equal(h.getProviderCalls().length, 0);

  const statusExpired = await mcpServer.dispatchMcpRequest(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "whatsapp_status", arguments: {} } },
    principal,
    { tools, auditStore: audit.store },
  );
  const expData = (statusExpired?.result as any).structuredContent;
  assert.equal(expData.conectado, false);
  assert.equal(expData.estado_sessao, "sessao_expirada");
  assert.match(expData.motivo_desconexao, /401/);
  assert.equal(expData.fila_atual, 0);
});

// ─── Teste de Aceitação 4 ─────────────────────────────────────────────────────

test("Aceitação 4: número inválido e erro do provedor gravam status erro com código do provedor e tentativas registradas", async () => {
  const { monitor, session, mcpServer, mcpWhatsapp, mcpAudit } = await loadModules();
  const h = createHarness(monitor, session);

  // Caso 4A: Número sintaticamente inválido ("123")
  const cliBadFormat = makeClient({ name: "Cliente Número Curto", phone: "123" });
  const txBadFormat = makeTransaction(cliBadFormat.id, { description: "Fatura Número Curto" });
  h.clients.set(cliBadFormat.id, cliBadFormat);
  h.transactions.set(txBadFormat.id, txBadFormat);

  const resBadFormat = await monitor.dispatchBillingMessage(
    { workspaceId: WS_ID, transactionId: txBadFormat.id, origin: "mcp", processImmediately: true },
    h.deps,
  );
  assert.equal(resBadFormat.ok, false);
  assert.equal(resBadFormat.providerError, true);
  assert.equal(resBadFormat.message?.status, "failed");
  assert.equal(resBadFormat.message?.providerErrorCode, "INVALID_PHONE_NUMBER");
  assert.equal(resBadFormat.message?.attempts, 1);
  assert.ok(resBadFormat.message?.failedAt);

  // Caso 4B: Número formato válido, mas provedor rejeita como não registrado no WhatsApp (NUMBER_NOT_REGISTERED)
  const cliNotReg = makeClient({ name: "Cliente Sem WA", phone: "5514994440001" });
  const txNotReg = makeTransaction(cliNotReg.id, { description: "Fatura Sem WA" });
  h.clients.set(cliNotReg.id, cliNotReg);
  h.transactions.set(txNotReg.id, txNotReg);

  h.setProviderHandler(async () => {
    throw new session.WhatsAppProviderError("NUMBER_NOT_REGISTERED", "Número 5514994440001 não possui conta ativa no WhatsApp", {
      retryable: false,
      statusCode: 404,
    });
  });

  const resNotReg = await monitor.dispatchBillingMessage(
    { workspaceId: WS_ID, transactionId: txNotReg.id, origin: "manual_ui", processImmediately: true },
    h.deps,
  );
  assert.equal(resNotReg.ok, false);
  assert.equal(resNotReg.message?.status, "failed");
  assert.equal(resNotReg.message?.providerErrorCode, "NUMBER_NOT_REGISTERED");
  assert.equal(resNotReg.message?.attempts, 1);

  // Caso 4C: Erro transitório com retry até o limite (maxAttempts = 3)
  const cliTimeout = makeClient({ name: "Cliente Timeout", phone: "5514994440002" });
  const txTimeout = makeTransaction(cliTimeout.id, { description: "Fatura Timeout" });
  h.clients.set(cliTimeout.id, cliTimeout);
  h.transactions.set(txTimeout.id, txTimeout);

  h.setProviderHandler(async () => {
    throw new session.WhatsAppProviderError("PROVIDER_TIMEOUT", "Tempo esgotado (sendMessage)", {
      retryable: true,
      statusCode: 408,
    });
  });

  const firstTry = await monitor.dispatchBillingMessage(
    { workspaceId: WS_ID, transactionId: txTimeout.id, origin: "regua_automatica", maxAttempts: 3, processImmediately: true },
    h.deps,
  );
  assert.equal(firstTry.message?.status, "retry");
  assert.equal(firstTry.message?.attempts, 1);
  assert.equal(firstTry.message?.providerErrorCode, "PROVIDER_TIMEOUT");

  const secondTry = await monitor.deliverBillingMessage(firstTry.message!, {}, h.deps);
  assert.equal(secondTry?.status, "retry");
  assert.equal(secondTry?.attempts, 2);

  const thirdTry = await monitor.deliverBillingMessage(secondTry!, {}, h.deps);
  assert.equal(thirdTry?.status, "failed");
  assert.equal(thirdTry?.attempts, 3);
  assert.equal(thirdTry?.providerErrorCode, "PROVIDER_TIMEOUT");
  assert.ok(thirdTry?.failedAt);

  // Conferir via MCP mensagens_listar (filtro status='erro')
  const tools = mcpWhatsapp.createWhatsAppMonitoringTools(h.deps);
  const principal = makePrincipal(["whatsapp:ler"]);
  const audit = mcpAudit.createMemoryMcpAuditStore();
  const listErr = await mcpServer.dispatchMcpRequest(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mensagens_listar", arguments: { status: "erro" } } },
    principal,
    { tools, auditStore: audit.store },
  );
  const errData = (listErr?.result as any).structuredContent;
  assert.equal(errData.paginacao.total, 3);
  assert.equal(errData.resumo.total_erros, 3);
  assert.equal(errData.resumo.erros_por_motivo.INVALID_PHONE_NUMBER, 1);
  assert.equal(errData.resumo.erros_por_motivo.NUMBER_NOT_REGISTERED, 1);
  assert.equal(errData.resumo.erros_por_motivo.PROVIDER_TIMEOUT, 1);
});

// ─── Teste de Aceitação 5 ─────────────────────────────────────────────────────

test("Aceitação 5: cliente sem autorização, inativo, régua pausada, lançamento liquidado e abonado são barrados e registrados como nao_enviada com motivo correto", async () => {
  const { monitor, session, mcpServer, mcpWhatsapp, mcpWrite, mcpAudit, mcpIdem } = await loadModules();
  const h = createHarness(monitor, session);

  const cliSemOptIn = makeClient({ name: "Sem Opt-in", phone: "5514995550001", whatsappOptIn: false });
  const cliInativo = makeClient({ name: "Cliente Inativo", phone: "5514995550002", status: "inactive" });
  const cliAtivo = makeClient({ name: "Cliente Ativo", phone: "5514995550003", status: "active", whatsappOptIn: true });
  h.clients.set(cliSemOptIn.id, cliSemOptIn);
  h.clients.set(cliInativo.id, cliInativo);
  h.clients.set(cliAtivo.id, cliAtivo);

  const txSemOptIn = makeTransaction(cliSemOptIn.id, { description: "Fatura Sem Opt-in" });
  const txInativo = makeTransaction(cliInativo.id, { description: "Fatura Inativo" });
  const txLiquidado = makeTransaction(cliAtivo.id, { description: "Fatura Liquidada", status: "paid", paidAt: new Date() });
  const txAbonado = makeTransaction(cliAtivo.id, { description: "Fatura Abonada", status: "abonado" as any, abonado: true });
  const txPausado = makeTransaction(cliAtivo.id, { description: "Fatura Pausada", pauseBilling: true });

  for (const tx of [txSemOptIn, txInativo, txLiquidado, txAbonado, txPausado]) {
    h.transactions.set(tx.id, tx);
  }

  const tools = [
    ...mcpWhatsapp.createWhatsAppMonitoringTools(h.deps),
    mcpWrite.createCobrancaEnviarWhatsAppTool({ deps: h.deps, recordAudit: async () => {} }),
  ];
  const principal = makePrincipal(["whatsapp:ler", "financeiro:ler", "cobranca:enviar"]);
  const audit = mcpAudit.createMemoryMcpAuditStore();
  const idem = mcpIdem.createMemoryIdempotencyStore();

  const cases = [
    { tx: txSemOptIn, expectedReason: "cliente_sem_autorizacao", via: "mcp" as const },
    { tx: txInativo, expectedReason: "cliente_inativo", via: "manual_ui" as const },
    { tx: txLiquidado, expectedReason: "lancamento_liquidado", via: "mcp" as const },
    { tx: txAbonado, expectedReason: "lancamento_abonado", via: "regua_automatica" as const },
    { tx: txPausado, expectedReason: "regua_pausada", via: "manual_ui" as const },
  ];

  for (const [idx, c] of cases.entries()) {
    if (c.via === "mcp") {
      const res = await mcpServer.dispatchMcpRequest(
        {
          jsonrpc: "2.0",
          id: idx + 1,
          method: "tools/call",
          params: {
            name: "cobranca_enviar_whatsapp",
            arguments: { lancamento_id: c.tx.id, confirmado: true, enviar_mensagem_cliente: true, idempotency_key: `acc5-${idx}` },
          },
        },
        principal,
        { tools, auditStore: audit.store, idempotencyStore: idem },
      );
      const out = (res?.result as any).structuredContent;
      assert.equal(out.enviado, false);
      assert.equal(out.status, "nao_enviada");
      assert.equal(out.motivo, c.expectedReason);
    } else {
      const res = await monitor.dispatchBillingMessage(
        {
          workspaceId: WS_ID,
          transactionId: c.tx.id,
          origin: c.via,
          kind: c.via === "regua_automatica" ? "billing_due" : "manual_billing",
          processImmediately: true,
        },
        h.deps,
      );
      assert.equal(res.ok, false);
      assert.equal(res.reasonCode, c.expectedReason);
      assert.equal(res.message?.status, "not_sent");
      assert.equal(res.message?.blockReason, c.expectedReason);
    }
  }

  assert.equal(h.getProviderCalls().length, 0, "Nenhuma cobrança barrada pode sair pelo provedor");

  // Conferir todos os motivos no mensagens_listar
  const listed = await mcpServer.dispatchMcpRequest(
    { jsonrpc: "2.0", id: 99, method: "tools/call", params: { name: "mensagens_listar", arguments: {} } },
    principal,
    { tools, auditStore: audit.store },
  );
  const body = (listed?.result as any).structuredContent;
  assert.equal(body.resumo.por_status.nao_enviada, 5);
  assert.equal(body.resumo.nao_enviadas_por_motivo.cliente_sem_autorizacao, 1);
  assert.equal(body.resumo.nao_enviadas_por_motivo.cliente_inativo, 1);
  assert.equal(body.resumo.nao_enviadas_por_motivo.lancamento_liquidado, 1);
  assert.equal(body.resumo.nao_enviadas_por_motivo.lancamento_abonado, 1);
  assert.equal(body.resumo.nao_enviadas_por_motivo.regua_pausada, 1);
});

// ─── Teste de Aceitação 6 ─────────────────────────────────────────────────────

test("Aceitação 6: resumo agregado do mensagens_listar bate exatamente com a lista (enviadas, entregues, lidas, erros, duplicadas e não enviadas) inclusive com paginação e filtros", async () => {
  const { monitor, session, mcpServer, mcpWhatsapp, mcpAudit } = await loadModules();
  const h = createHarness(monitor, session);

  const cli1 = makeClient({ name: "Alfa Tech", phone: "5514996660001" });
  const cli2 = makeClient({ name: "Beta Comércio", phone: "5514996660002" });
  const cliBad = makeClient({ name: "Gama Inválido", phone: "999" });
  const cliNoOpt = makeClient({ name: "Delta Sem OptIn", phone: "5514996660004", whatsappOptIn: false });
  for (const c of [cli1, cli2, cliBad, cliNoOpt]) h.clients.set(c.id, c);

  const tx1 = makeTransaction(cli1.id, { description: "Fatura 1" });
  const tx2 = makeTransaction(cli2.id, { description: "Fatura 2" });
  const tx3 = makeTransaction(cli1.id, { description: "Fatura 3" });
  const txBad = makeTransaction(cliBad.id, { description: "Fatura Inválida" });
  const txNoOpt = makeTransaction(cliNoOpt.id, { description: "Fatura Sem OptIn" });
  for (const t of [tx1, tx2, tx3, txBad, txNoOpt]) h.transactions.set(t.id, t);

  // 1. Enviada (permanece 'enviada')
  const r1 = await monitor.dispatchBillingMessage(
    { workspaceId: WS_ID, transactionId: tx1.id, origin: "mcp", processImmediately: true },
    h.deps,
  );
  assert.equal(r1.message?.status, "sent");

  // 2. Duplicada barrada sobre tx1
  const rDup = await monitor.dispatchBillingMessage(
    { workspaceId: WS_ID, transactionId: tx1.id, origin: "manual_ui", processImmediately: true },
    h.deps,
  );
  assert.equal(rDup.reasonCode, "duplicada_barrada");

  // 3. Enviada e promovida para 'entregue' (delivered)
  const r2 = await monitor.dispatchBillingMessage(
    { workspaceId: WS_ID, transactionId: tx2.id, origin: "regua_automatica", kind: "billing_due", processImmediately: true },
    h.deps,
  );
  await h.deps.updateMessage(r2.message!.id, {
    status: "delivered",
    deliveredAt: new Date("2026-12-17T14:02:00-03:00"),
  });

  // 4. Enviada e promovida para 'lida' (read)
  const r3 = await monitor.dispatchBillingMessage(
    { workspaceId: WS_ID, transactionId: tx3.id, origin: "manual_ui", processImmediately: true },
    h.deps,
  );
  await h.deps.updateMessage(r3.message!.id, {
    status: "read",
    deliveredAt: new Date("2026-12-17T14:03:00-03:00"),
    readAt: new Date("2026-12-17T14:05:00-03:00"),
  });

  // 5. Erro de número inválido
  await monitor.dispatchBillingMessage(
    { workspaceId: WS_ID, transactionId: txBad.id, origin: "mcp", processImmediately: true },
    h.deps,
  );

  // 6. Não enviada (sem autorização)
  await monitor.dispatchBillingMessage(
    { workspaceId: WS_ID, transactionId: txNoOpt.id, origin: "regua_automatica", kind: "billing_due", processImmediately: true },
    h.deps,
  );

  // 7. Mensagem de outro dia (para testar filtro de período)
  h.setNow(new Date("2026-12-10T10:00:00-03:00"));
  const txOld = makeTransaction(cli2.id, { description: "Fatura Antiga", dueDate: new Date("2026-12-10T12:00:00Z") });
  h.transactions.set(txOld.id, txOld);
  await monitor.dispatchBillingMessage(
    { workspaceId: WS_ID, transactionId: txOld.id, origin: "regua_automatica", kind: "billing_due", processImmediately: true },
    h.deps,
  );

  const tools = mcpWhatsapp.createWhatsAppMonitoringTools(h.deps);
  // Testar com chave somente financeiro:ler (deve ter leitura livre sem confirmado!)
  const finReadPrincipal = makePrincipal(["financeiro:ler"]);
  const audit = mcpAudit.createMemoryMcpAuditStore();

  // Filtrar apenas o dia 2026-12-17 com paginação (por_pagina=2)
  const page1 = await mcpServer.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "mensagens_listar",
        arguments: {
          periodo_de: "2026-12-17",
          periodo_ate: "2026-12-17",
          pagina: 1,
          por_pagina: 2,
        },
      },
    },
    finReadPrincipal,
    { tools, auditStore: audit.store },
  );
  assert.equal((page1?.result as any).isError, false);
  const p1 = (page1?.result as any).structuredContent;

  // Paginação padrão: 6 itens em 2026-12-17, página 1 retorna 2 itens, 3 páginas totais
  assert.equal(p1.itens.length, 2);
  assert.deepEqual(p1.paginacao, { pagina: 1, por_pagina: 2, total: 6, paginas: 3 });

  // Resumo agregado reflete TODOS os 6 itens do filtro (e bate exatamente com a lista completa!)
  assert.equal(p1.resumo.total, 6);
  assert.equal(p1.resumo.por_status.enviada, 1);
  assert.equal(p1.resumo.por_status.entregue, 1);
  assert.equal(p1.resumo.por_status.lida, 1);
  assert.equal(p1.resumo.por_status.erro, 1);
  assert.equal(p1.resumo.por_status.nao_enviada, 2);
  assert.equal(p1.resumo.por_status.na_fila, 0);
  assert.equal(p1.resumo.por_status.cancelada, 0);

  const sumByStatus = Object.values(p1.resumo.por_status as Record<string, number>).reduce((a, b) => a + b, 0);
  assert.equal(sumByStatus, p1.resumo.total);

  assert.equal(p1.resumo.total_erros, 1);
  assert.equal(p1.resumo.erros_por_motivo.INVALID_PHONE_NUMBER, 1);
  assert.equal(p1.resumo.duplicadas_barradas, 1);
  assert.equal(p1.resumo.nao_enviadas_por_motivo.duplicada_barrada, 1);
  assert.equal(p1.resumo.nao_enviadas_por_motivo.cliente_sem_autorizacao, 1);
  const sumNotSent = Object.values(p1.resumo.nao_enviadas_por_motivo as Record<string, number>).reduce((a, b) => a + b, 0);
  assert.equal(sumNotSent, p1.resumo.por_status.nao_enviada);

  // Confirmar que a soma de todas as páginas bate com resumo.total e que os registros têm timestamps esperados
  const allOnDay = await mcpServer.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "mensagens_listar",
        arguments: { periodo_de: "2026-12-17", periodo_ate: "2026-12-17", por_pagina: 50 },
      },
    },
    finReadPrincipal,
    { tools, auditStore: audit.store },
  );
  const fullItems = (allOnDay?.result as any).structuredContent.itens as any[];
  assert.equal(fullItems.length, p1.resumo.total);
  assert.equal(fullItems.filter((i) => i.status === "enviada").length, p1.resumo.por_status.enviada);
  assert.equal(fullItems.filter((i) => i.status === "entregue").length, p1.resumo.por_status.entregue);
  assert.equal(fullItems.filter((i) => i.status === "lida").length, p1.resumo.por_status.lida);
  assert.equal(fullItems.filter((i) => i.status === "erro").length, p1.resumo.por_status.erro);
  assert.equal(fullItems.filter((i) => i.status === "nao_enviada").length, p1.resumo.por_status.nao_enviada);
  assert.equal(fullItems.filter((i) => i.motivo === "duplicada_barrada").length, p1.resumo.duplicadas_barradas);

  // Verificar timestamps de entrega e leitura nos itens entregues/lidos
  const deliveredItem = fullItems.find((i) => i.status === "entregue");
  assert.ok(deliveredItem.entregue_em);
  assert.equal(deliveredItem.lido_em, null);
  const readItem = fullItems.find((i) => i.status === "lida");
  assert.ok(readItem.entregue_em);
  assert.ok(readItem.lido_em);
});

// ─── Teste adicional: Catálogo MCP e estados de sessão ────────────────────────

test("Catálogo MCP expõe mensagens_listar e whatsapp_status em leitura livre (sem confirmado) e classifica todos os estados da sessão", async () => {
  const { session, mcpServer } = await loadModules();
  const names = new Map(mcpServer.ALL_MCP_TOOLS.map((t) => [t.name, t]));

  const msgTool = names.get("mensagens_listar");
  const statusTool = names.get("whatsapp_status");
  assert.ok(msgTool, "mensagens_listar deve estar registrada no catálogo MCP");
  assert.ok(statusTool, "whatsapp_status deve estar registrada no catálogo MCP");
  assert.equal(msgTool.isWrite, false, "mensagens_listar deve ser leitura livre");
  assert.equal(statusTool.isWrite, false, "whatsapp_status deve ser leitura livre");
  assert.ok(!("confirmado" in msgTool.inputSchema.properties), "mensagens_listar não exige confirmado");
  assert.ok(!("confirmado" in statusTool.inputSchema.properties), "whatsapp_status não exige confirmado");

  // Verificar classificação de códigos de queda Baileys
  assert.equal(session.classifyDisconnectReason(401).sessionState, "sessao_expirada");
  assert.equal(session.classifyDisconnectReason(500).sessionState, "sessao_expirada");
  assert.equal(session.classifyDisconnectReason(411).sessionState, "sessao_expirada");
  assert.equal(session.classifyDisconnectReason(403).sessionState, "banido");
  assert.equal(session.classifyDisconnectReason(408).sessionState, "desconectado");
  assert.equal(session.classifyDisconnectReason(428).sessionState, "desconectado");
  assert.equal(session.classifyDisconnectReason(440).sessionState, "desconectado");

  // Chave financeira (financeiro:ler) também enxerga mensagens_listar e whatsapp_status via tools/list
  const finOnly = makePrincipal(["financeiro:ler"]);
  const listRes = await mcpServer.dispatchMcpRequest({ jsonrpc: "2.0", id: 50, method: "tools/list" }, finOnly);
  const visible = new Set(((listRes?.result as any).tools ?? []).map((t: any) => t.name));
  assert.ok(visible.has("mensagens_listar"));
  assert.ok(visible.has("whatsapp_status"));
});
