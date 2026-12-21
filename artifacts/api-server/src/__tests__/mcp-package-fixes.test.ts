import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Client, FinancialAccount, FinancialTransaction, WhatsappMessage, WhatsappSettings } from "@workspace/db";
import type { McpPrincipal } from "../mcp/types";
import { ALL_MCP_SCOPES } from "../mcp/types";

process.env.DATABASE_URL ??= "postgresql://unit:unit@127.0.0.1:5432/unit_test";

const WS_ID = "00000000-0000-4000-8000-000000000001";
const TARCISIO_ID = "11111111-1111-4111-8111-111111111111";
const LUCAS_ID = "22222222-2222-4222-8222-222222222222";
const ACCOUNT_MP_ID = "33333333-3333-4333-8333-333333333333";

async function loadModules() {
  const [
    mcpServer,
    mcpAudit,
    mcpIdem,
    prolaboreDomain,
    prolaboreTools,
    txUpdateDomain,
    writeTools,
    formatMod,
    monitor,
    compose,
    sessionMod,
    whatsappTools,
  ] = await Promise.all([
    import("../mcp/server"),
    import("../mcp/audit"),
    import("../mcp/idempotency"),
    import("../services/prolabore-domain"),
    import("../mcp/tools-prolabore"),
    import("../services/transaction-update-domain"),
    import("../mcp/tools-write"),
    import("../services/finance-format"),
    import("../services/whatsapp-billing-monitor"),
    import("../services/whatsapp-compose"),
    import("../services/whatsapp-session"),
    import("../mcp/tools-whatsapp"),
  ]);
  return {
    mcpServer,
    mcpAudit,
    mcpIdem,
    prolaboreDomain,
    prolaboreTools,
    txUpdateDomain,
    writeTools,
    formatMod,
    monitor,
    compose,
    sessionMod,
    whatsappTools,
  };
}

function makePrincipal(actorName = "Tarcísio", userId = TARCISIO_ID, role = "ceo"): McpPrincipal {
  return {
    keyId: "key-pkg-fixes",
    name: `Muse — ${actorName}`,
    actorLabel: actorName,
    ownerName: actorName,
    ownerEmail: `${actorName.toLowerCase()}@teltech.com.br`,
    workspaceId: WS_ID,
    userId,
    userRole: role,
    scopes: new Set(ALL_MCP_SCOPES),
  };
}

function makeAccount(overrides: Partial<FinancialAccount> = {}): FinancialAccount {
  const now = new Date("2026-12-20T12:00:00Z");
  return {
    id: ACCOUNT_MP_ID,
    workspaceId: WS_ID,
    name: "Mercado Pago",
    type: "pagamentos_pix",
    color: "#7C5AC2",
    initialBalance: 1_000_000,
    currentBalance: 1_000_000, // R$ 10.000,00
    isDefault: true,
    isActive: true,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeClient(overrides: Partial<Client> = {}): Client {
  const now = new Date("2026-12-19T12:00:00Z");
  return {
    id: randomUUID(),
    workspaceId: WS_ID,
    name: "Fernando (FH Soluções)",
    document: "12345678000199",
    email: "fernando@fhsolucoes.com.br",
    phone: "5514998364338",
    photoUrl: null,
    photoVersion: 0,
    photoSource: null,
    whatsappOptIn: true,
    whatsappOptInAt: now,
    status: "active",
    clientType: "normal",
    convertedToNormalAt: null,
    notes: null,
    projectId: null,
    responsibleUserId: null,
    indicadoPorClienteId: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeTransaction(overrides: Partial<FinancialTransaction> = {}): FinancialTransaction {
  const now = new Date("2026-12-19T12:00:00Z");
  return {
    id: randomUUID(),
    workspaceId: WS_ID,
    type: "inflow",
    status: "pending",
    description: "Mensalidade PDV 12/2026",
    amount: 30_000, // R$ 300,00
    notes: null,
    dueDate: new Date("2026-12-19T12:00:00Z"),
    paidAt: null,
    paymentMethod: null,
    receiptUrl: null,
    accountId: ACCOUNT_MP_ID,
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
    categoryId: null,
    clientId: null,
    projectId: null,
    saleId: null,
    saleItemId: null,
    revenueType: "recurring",
    referenceMonth: "2026-12",
    teamMemberId: null,
    abonado: false,
    indicacaoId: null,
    motivoAbono: null,
    abonadoEm: null,
    entryKind: "operational",
    excludeFromDre: false,
    actorLabel: null,
    deletedAt: null,
    deletedBy: null,
    deletionReason: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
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
    pixKey: "financeiro@teltech.com.br",
    internalAlertPhone: null,
    withdrawalAlertsEnabled: false,
    expenseAlertsEnabled: true,
    movementAlertsEnabled: true,
    clientMessagePushEnabled: true,
    vapidPublicKey: null,
    vapidPrivateKey: null,
    pixKeyType: "email",
    pixMerchantName: "Teltech Tecnologia Ltda",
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
    updatedAt: new Date("2026-12-19T12:00:00Z"),
    ...overrides,
  };
}

function makeWhatsAppMessage(overrides: Partial<WhatsappMessage> = {}): WhatsappMessage {
  const now = new Date("2026-12-19T13:15:00Z");
  return {
    id: randomUUID(),
    workspaceId: WS_ID,
    transactionId: null,
    relatedTransactionIds: null,
    clientId: null,
    demoLeadId: null,
    cadenceStep: null,
    dedupeKey: `dedupe:${randomUUID()}`,
    billingDedupeKey: null,
    kind: "billing_due",
    templateModel: "billing_due",
    channel: "whatsapp",
    origin: "regua_automatica",
    recipient: "5514998364338",
    senderPhone: null,
    senderName: "Nexus",
    direction: "outbound",
    body: "Cobrança",
    status: "queued",
    blockReason: null,
    isRead: false,
    attempts: 0,
    maxAttempts: 5,
    nextAttemptAt: now,
    sentAt: null,
    deliveredAt: null,
    readAt: null,
    failedAt: null,
    cancelledAt: null,
    waMessageId: null,
    providerErrorCode: null,
    providerErrorMessage: null,
    lastError: null,
    mediaType: null,
    mediaUrl: null,
    mediaMimeType: null,
    mediaFilename: null,
    mediaSize: null,
    mediaDuration: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

// ─── ITEM 1: PRÓ-LABORE (prolabore_registrar & prolabore_listar) ──────────────

test("Item 1: prolabore_registrar e prolabore_listar registram pró-labore dos dois sócios, separam da despesa operacional na DRE, auditam ator e validam campos estritamente", async () => {
  const { mcpServer, mcpAudit, mcpIdem, prolaboreDomain, prolaboreTools, formatMod } = await loadModules();

  // Confirmar registro no catálogo global MCP
  assert.ok(mcpServer.ALL_MCP_TOOLS.some((t) => t.name === "prolabore_registrar"));
  assert.ok(mcpServer.ALL_MCP_TOOLS.some((t) => t.name === "prolabore_listar"));

  const mem = prolaboreDomain.createMemoryProLaboreDeps({
    workspaceId: WS_ID,
    partners: [
      { id: TARCISIO_ID, name: "Tarcísio", email: "tarcisio@teltech.com.br", role: "ceo" },
      { id: LUCAS_ID, name: "Lucas", email: "lucas@teltech.com.br", role: "cto" },
    ],
    accounts: [makeAccount()],
    categoryId: "44444444-4444-4444-8444-444444444444",
    now: () => new Date("2026-12-20T15:00:00Z"),
  });

  const tools = prolaboreTools.createProLaboreTools(mem.deps);
  const principal = makePrincipal("Tarcísio", TARCISIO_ID, "ceo");
  const audit = mcpAudit.createMemoryMcpAuditStore();
  const idem = mcpIdem.createMemoryIdempotencyStore();

  // 1) Dry run não grava nada
  const dry = await mcpServer.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "prolabore_registrar",
        arguments: {
          socio: "Tarcisio",
          valor: 3500,
          data: "2026-12-05",
          conta_id: "Mercado Pago",
          forma_pagamento: "pix",
          confirmado: false,
        },
      },
    },
    principal,
    { tools, auditStore: audit.store, idempotencyStore: idem },
  );
  assert.equal((dry?.result as any).isError, false);
  assert.equal((dry?.result as any).structuredContent.dry_run, true);
  assert.equal(mem.transactions.length, 0);

  // 2) Registrar pró-labore de Tarcísio (CEO) — R$ 3.500,00
  const regTarcisio = await mcpServer.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "prolabore_registrar",
        arguments: {
          socio: "Tarcisio CEO",
          valor: 3500,
          data: "2026-12-05",
          conta_id: ACCOUNT_MP_ID,
          forma_pagamento: "pix",
          observacao: "Pró-labore dezembro CEO",
          confirmado: true,
          idempotency_key: "pl-tarcisio-2026-12",
        },
      },
    },
    principal,
    { tools, auditStore: audit.store, idempotencyStore: idem },
  );
  assert.equal((regTarcisio?.result as any).isError, false);
  const tPayload = (regTarcisio?.result as any).structuredContent;
  assert.equal(tPayload.natureza_lancamento, "pro_labore");
  assert.equal(tPayload.tipo_custo_dre, "pro_labore_dividendos");
  assert.equal(tPayload.separado_despesa_operacional_dre, true);
  assert.equal(tPayload.prolabore.socio.id, TARCISIO_ID);
  assert.equal(tPayload.prolabore.valor_centavos, 350_000);
  assert.match(tPayload.registrado_por, /Tarcísio/);

  // 3) Registrar dois pró-labores de Lucas (CTO) — R$ 3.000,00 + R$ 500,00 = R$ 3.500,00
  const regLucas1 = await mcpServer.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "prolabore_registrar",
        arguments: {
          socio: "Lucas CTO",
          valor: 3000,
          data: "2026-12-05",
          conta_id: "Mercado Pago",
          forma_pagamento: "transferencia",
          confirmado: true,
          idempotency_key: "pl-lucas-1-2026-12",
        },
      },
    },
    principal,
    { tools, auditStore: audit.store, idempotencyStore: idem },
  );
  assert.equal((regLucas1?.result as any).isError, false);

  const regLucas2 = await mcpServer.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "prolabore_registrar",
        arguments: {
          socio: "cto",
          valor_centavos: 50_000,
          data: "2026-12-15",
          forma_pagamento: "pix",
          confirmado: true,
          idempotency_key: "pl-lucas-2-2026-12",
        },
      },
    },
    principal,
    { tools, auditStore: audit.store, idempotencyStore: idem },
  );
  assert.equal((regLucas2?.result as any).isError, false);

  // Conferir saldo debitado na conta (10.000 - 3.500 - 3.000 - 500 = 3.000)
  assert.equal(mem.accounts[0].currentBalance, 300_000);
  assert.equal(mem.auditLogs.length, 3);
  assert.equal(mem.auditLogs[0].action, "prolabore_registered");

  // Conferir separação contábil na DRE (0 em despesas operacionais, 7.000 em partnerWithdrawals)
  const receitaMes = makeTransaction({
    type: "inflow",
    status: "paid",
    amount: 2_000_000, // R$ 20.000,00
    dueDate: new Date("2026-12-10T12:00:00Z"),
    paidAt: new Date("2026-12-10T15:00:00Z"),
  });
  const despesaOp = makeTransaction({
    type: "outflow",
    status: "paid",
    description: "Servidor Railway",
    amount: 40_000, // R$ 400,00
    costType: "fixed_operating",
    entryKind: "operational",
    dueDate: new Date("2026-12-10T12:00:00Z"),
    paidAt: new Date("2026-12-10T15:00:00Z"),
  });
  const dre = formatMod.calculateMonthlyDre({
    transactions: [receitaMes, despesaOp, ...mem.transactions],
    projects: [],
    year: 2026,
    month: 12,
    taxRatePercent: 600,
    regime: "caixa",
  });
  assert.equal(dre.fixedExpenses, 40_000, "Pró-labore não pode entrar em despesas operacionais fixas");
  assert.equal(dre.totalOperatingExpenses, 40_000, "Pró-labore não pode entrar no total de despesas operacionais");
  assert.equal(dre.partnerWithdrawals, 700_000, "Pró-labore dos dois sócios (R$ 7.000) deve aparecer em linha própria na DRE");

  // 4) prolabore_listar conferindo totais do mês por sócio
  const listed = await mcpServer.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "prolabore_listar", arguments: { mes: "2026-12" } },
    },
    principal,
    { tools, auditStore: audit.store },
  );
  assert.equal((listed?.result as any).isError, false);
  const listData = (listed?.result as any).structuredContent;
  assert.equal(listData.mes, "2026-12");
  assert.equal(listData.total_geral.valor_centavos, 700_000);
  assert.equal(listData.total_liquidado.valor_centavos, 700_000);
  assert.equal(listData.itens.length, 3);

  const byPartner = new Map<string, any>(listData.totais_por_socio.map((s: any) => [s.socio_id, s]));
  assert.equal(byPartner.get(TARCISIO_ID).total.valor_centavos, 350_000);
  assert.equal(byPartner.get(TARCISIO_ID).quantidade, 1);
  assert.equal(byPartner.get(LUCAS_ID).total.valor_centavos, 350_000);
  assert.equal(byPartner.get(LUCAS_ID).quantidade, 2);

  // Filtrar prolabore_listar por sócio específico
  const listedLucas = await mcpServer.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "prolabore_listar", arguments: { socio: "Lucas", mes: "2026-12" } },
    },
    principal,
    { tools, auditStore: audit.store },
  );
  assert.equal((listedLucas?.result as any).isError, false);
  assert.equal((listedLucas?.result as any).structuredContent.itens.length, 2);
  assert.equal((listedLucas?.result as any).structuredContent.total_geral.valor_centavos, 350_000);

  // 5) Validação estrita: campo desconhecido e valor inválido nomeiam exatamente o campo
  const unknownField = await mcpServer.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "prolabore_registrar",
        arguments: {
          socio: "Tarcisio",
          valor: 1000,
          data: "2026-12-20",
          forma_pagamento: "pix",
          conta_saida: "Mercado Pago", // campo desconhecido!
        },
      },
    },
    principal,
    { tools, auditStore: audit.store },
  );
  assert.equal((unknownField?.result as any).isError, true);
  assert.equal((unknownField?.result as any).structuredContent.erro.detalhes.campo, "conta_saida");
  assert.match((unknownField?.result as any).structuredContent.erro.mensagem, /conta_saida/);

  const badPartner = await mcpServer.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: {
        name: "prolabore_registrar",
        arguments: {
          socio: "Fulano Inexistente",
          valor: 1000,
          data: "2026-12-20",
          forma_pagamento: "pix",
        },
      },
    },
    principal,
    { tools, auditStore: audit.store },
  );
  assert.equal((badPartner?.result as any).isError, true);
  assert.equal((badPartner?.result as any).structuredContent.erro.detalhes.campo, "socio");
  assert.match((badPartner?.result as any).structuredContent.erro.mensagem, /socio/);

  const badPayment = await mcpServer.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: {
        name: "prolabore_registrar",
        arguments: {
          socio: "Lucas",
          valor: 1000,
          data: "2026-12-20",
          forma_pagamento: "cheque",
        },
      },
    },
    principal,
    { tools, auditStore: audit.store },
  );
  assert.equal((badPayment?.result as any).isError, true);
  assert.equal((badPayment?.result as any).structuredContent.erro.detalhes.campo, "forma_pagamento");
  assert.match((badPayment?.result as any).structuredContent.erro.mensagem, /forma_pagamento/);
});

// ─── ITEM 2: lancamento_atualizar ─────────────────────────────────────────────

test("Item 2: lancamento_atualizar move vencimento mantendo ID/cliente/contrato e cancelando fila; bloqueia liquidado/abonado/cancelado; bloqueia valor/vencimento com WhatsApp enviado mas permite descrição/observação; rejeita campo desconhecido", async () => {
  const { mcpServer, mcpAudit, mcpIdem, txUpdateDomain, writeTools } = await loadModules();

  assert.ok(mcpServer.ALL_MCP_TOOLS.some((t) => t.name === "lancamento_atualizar"));

  const clientId = "55555555-5555-4555-8555-555555555555";
  const saleId = "66666666-6666-4666-8666-666666666666";
  const saleItemId = "77777777-7777-4777-8777-777777777777";

  const txPendingQueued = makeTransaction({
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
    status: "pending",
    description: "Mensalidade Fernando 12/2026",
    amount: 30_000,
    dueDate: new Date("2026-12-19T12:00:00Z"),
    clientId,
    saleId,
    saleItemId,
  });
  const txPaid = makeTransaction({
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2",
    status: "paid",
    paidAt: new Date("2026-12-15T12:00:00Z"),
    description: "Fatura já paga",
    amount: 30_000,
    clientId,
  });
  const txAbonado = makeTransaction({
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3",
    status: "abonado",
    abonado: true,
    description: "Mensalidade abonada",
    amount: 30_000,
    clientId,
  });
  const txCancelled = makeTransaction({
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4",
    status: "cancelled",
    description: "Fatura cancelada",
    amount: 30_000,
    clientId,
  });
  const txSentWa = makeTransaction({
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5",
    status: "pending",
    description: "Personalite Fernando",
    amount: 150_000,
    dueDate: new Date("2026-12-19T12:00:00Z"),
    clientId,
  });

  const queuedMsg = makeWhatsAppMessage({
    id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1",
    transactionId: txPendingQueued.id,
    clientId,
    status: "queued",
    kind: "billing_due",
    origin: "regua_automatica",
  });
  const sentMsg = makeWhatsAppMessage({
    id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2",
    transactionId: txSentWa.id,
    clientId,
    status: "delivered",
    kind: "manual_billing",
    origin: "mcp",
    sentAt: new Date("2026-12-19T13:17:50Z"),
    deliveredAt: new Date("2026-12-19T13:17:55Z"),
  });

  const mem = txUpdateDomain.createMemoryTransactionUpdateDeps({
    transactions: [txPendingQueued, txPaid, txAbonado, txCancelled, txSentWa],
    messages: [queuedMsg, sentMsg],
    accounts: [{ id: ACCOUNT_MP_ID, name: "Mercado Pago" }],
  });

  const tools = [writeTools.createLancamentoAtualizarTool(mem.deps)];
  const principal = makePrincipal("Tarcísio", TARCISIO_ID, "ceo");
  const audit = mcpAudit.createMemoryMcpAuditStore();
  const idem = mcpIdem.createMemoryIdempotencyStore();

  // 1) Mover vencimento de lançamento pendente mantendo ID, cliente e contrato + cancelando fila não enviada
  const moveRes = await mcpServer.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "lancamento_atualizar",
        arguments: {
          id: txPendingQueued.id,
          vencimento: "2026-12-26",
          observacao: "Prorrogado a pedido do cliente",
          confirmado: true,
          idempotency_key: "upd-move-due-1",
        },
      },
    },
    principal,
    { tools, auditStore: audit.store, idempotencyStore: idem },
  );
  assert.equal((moveRes?.result as any).isError, false);
  const moveData = (moveRes?.result as any).structuredContent;
  assert.equal(moveData.lancamento.id, txPendingQueued.id, "ID deve ser preservado");
  assert.equal(moveData.lancamento.cliente.id, clientId, "Cliente deve ser preservado");
  assert.equal(moveData.lancamento.contrato_id, saleId, "Contrato deve ser preservado");
  assert.equal(moveData.lancamento.item_contrato_id, saleItemId, "Item do contrato deve ser preservado");
  assert.equal(moveData.lancamento.vencimento, "2026-12-26");
  assert.equal(moveData.impacta_saldo_caixa, false);
  assert.equal(moveData.impacta_dre_realizado, false);
  assert.deepEqual(moveData.mensagens_fila_canceladas, [queuedMsg.id]);
  assert.equal(mem.messages.find((m) => m.id === queuedMsg.id)?.status, "cancelled");
  assert.equal(moveData.mudancas.length, 2);
  assert.deepEqual(moveData.mudancas.find((c: any) => c.campo === "vencimento"), {
    campo: "vencimento",
    antes: "2026-12-19",
    depois: "2026-12-26",
  });
  assert.equal(mem.auditLogs.length, 1);
  assert.equal(mem.auditLogs[0].actor.actorLabel, "Tarcísio");
  assert.equal((mem.auditLogs[0].beforeJson as any).campos.vencimento, "2026-12-19");
  assert.equal((mem.auditLogs[0].afterJson as any).campos.vencimento, "2026-12-26");

  // 2) Atualizar liquidado, abonado e cancelado -> erro com status_atual sem alterar nada
  for (const [tx, expectedStatus] of [
    [txPaid, "liquidado"],
    [txAbonado, "abonado"],
    [txCancelled, "cancelado"],
  ] as const) {
    const res = await mcpServer.dispatchMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "lancamento_atualizar",
          arguments: { id: tx.id, vencimento: "2026-12-30", confirmado: true },
        },
      },
      principal,
      { tools, auditStore: audit.store },
    );
    assert.equal((res?.result as any).isError, true);
    const err = (res?.result as any).structuredContent.erro;
    assert.equal(err.codigo, "conflito_estado");
    assert.equal(err.detalhes.status_atual, expectedStatus);
    assert.match(err.mensagem, new RegExp(expectedStatus));
  }

  // 3) Com cobrança WhatsApp enviada: bloqueia valor e vencimento, permite descrição e observação
  const blockedVal = await mcpServer.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "lancamento_atualizar",
        arguments: { id: txSentWa.id, valor: 1600, confirmado: true },
      },
    },
    principal,
    { tools, auditStore: audit.store },
  );
  assert.equal((blockedVal?.result as any).isError, true);
  assert.equal((blockedVal?.result as any).structuredContent.erro.codigo, "conflito_estado");
  assert.match((blockedVal?.result as any).structuredContent.erro.mensagem, /WhatsApp enviada/i);
  assert.deepEqual((blockedVal?.result as any).structuredContent.erro.detalhes.campos_bloqueados, ["valor"]);

  const blockedDue = await mcpServer.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "lancamento_atualizar",
        arguments: { id: txSentWa.id, vencimento: "2026-12-27", confirmado: true },
      },
    },
    principal,
    { tools, auditStore: audit.store },
  );
  assert.equal((blockedDue?.result as any).isError, true);
  assert.deepEqual((blockedDue?.result as any).structuredContent.erro.detalhes.campos_bloqueados, ["vencimento"]);

  const allowedDesc = await mcpServer.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "lancamento_atualizar",
        arguments: {
          id: txSentWa.id,
          descricao: "Personalite Fernando — Implementação Final",
          observacao: "Cobrança enviada manualmente em 19/12",
          confirmado: true,
          idempotency_key: "upd-desc-after-wa",
        },
      },
    },
    principal,
    { tools, auditStore: audit.store, idempotencyStore: idem },
  );
  assert.equal((allowedDesc?.result as any).isError, false);
  assert.equal((allowedDesc?.result as any).structuredContent.lancamento.descricao, "Personalite Fernando — Implementação Final");
  assert.equal((allowedDesc?.result as any).structuredContent.lancamento.valor_centavos, 150_000);

  // 4) Campo desconhecido -> erro estrito nomeando o campo
  const unknownRes = await mcpServer.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "lancamento_atualizar",
        arguments: {
          id: txPendingQueued.id,
          data_vencimento_errada: "2026-12-30",
        },
      },
    },
    principal,
    { tools, auditStore: audit.store },
  );
  assert.equal((unknownRes?.result as any).isError, true);
  assert.equal((unknownRes?.result as any).structuredContent.erro.codigo, "validacao");
  assert.equal((unknownRes?.result as any).structuredContent.erro.detalhes.campo, "data_vencimento_errada");
  assert.match((unknownRes?.result as any).structuredContent.erro.mensagem, /data_vencimento_errada/);
});

// ─── ITEM 3 & ITEM 4: RÉGUA AUTOMÁTICA (SÁBADO, AVULSO, CONSOLIDAÇÃO) + PIX ──

test("Item 3: Régua automática cobre avulso (Personalite) + mensalidade no sábado, consolida 2 lançamentos do mesmo cliente em 1 mensagem com Pix total, diagnostica auto_billing_enabled=false e valida próximo vencimento", async () => {
  const { monitor, sessionMod } = await loadModules();

  const fernando = makeClient({ name: "Fernando (FH Soluções)", phone: "5514998364338", whatsappOptIn: true });
  const txPersonalite = makeTransaction({
    id: "cccccccc-cccc-4ccc-8ccc-ccccccccccc1",
    clientId: fernando.id,
    description: "Personalite — Implementação (2/2)",
    amount: 150_000, // R$ 1.500,00
    dueDate: new Date("2026-12-19T12:00:00Z"), // Sábado 19/12/2026
    saleId: null,
    revenueType: "one_time",
    isRecurring: false,
  });
  const txMensalidade = makeTransaction({
    id: "cccccccc-cccc-4ccc-8ccc-ccccccccccc2",
    clientId: fernando.id,
    description: "Mensalidade PDV 12/2026",
    amount: 30_000, // R$ 300,00
    dueDate: new Date("2026-12-19T12:00:00Z"), // Sábado 19/12/2026
    saleId: "66666666-6666-4666-8666-666666666666",
    revenueType: "recurring",
    isRecurring: true,
  });
  const txProximoVencimento = makeTransaction({
    id: "cccccccc-cccc-4ccc-8ccc-ccccccccccc3",
    clientId: fernando.id,
    description: "Mensalidade PDV 01/2027",
    amount: 30_000,
    dueDate: new Date("2026-12-25T12:00:00Z"),
    revenueType: "recurring",
    isRecurring: true,
  });
  const txConciliacaoNaoOp = makeTransaction({
    id: "cccccccc-cccc-4ccc-8ccc-ccccccccccc4",
    clientId: fernando.id,
    description: "Ajuste de conciliação",
    amount: 5_000,
    dueDate: new Date("2026-12-19T12:00:00Z"),
    entryKind: "reconciliation_adjustment",
    excludeFromDre: true,
  });

  // Sábado 19/12/2026 às 10:11 BRT (13:11 UTC)
  let currentNow = new Date("2026-12-19T13:11:00Z");
  let settings = makeSettings({
    autoBillingEnabled: false,
    pixKey: null,
    pixMerchantName: null,
    dailySendHour: 10,
    sendOnDueDate: true,
    sendOnWeekends: true,
    consolidateSameDayBilling: true,
  });
  const messages: WhatsappMessage[] = [];
  const providerSent: Array<{ recipient: string; text: string; pixCode?: string }> = [];
  const txs = [txPersonalite, txMensalidade, txProximoVencimento, txConciliacaoNaoOp];

  const deps: import("../services/whatsapp-billing-monitor").BillingMonitorDeps = {
    now: () => new Date(currentNow.getTime()),
    async loadTransactionAndClient(wsId, txId) {
      const t = txs.find((x) => x.id === txId && x.workspaceId === wsId);
      return t ? { transaction: t, client: fernando } : null;
    },
    async loadWorkspaceSettings(wsId) {
      return settings.workspaceId === wsId ? settings : null;
    },
    async listAllAutoBillingSettings() {
      return settings.autoBillingEnabled ? [settings] : [];
    },
    async listCandidateTransactionsForDailyRule(wsId, earliestDue, latestDue) {
      return txs
        .filter((t) => t.workspaceId === wsId && t.type === "inflow" && !t.deletedAt && t.dueDate >= earliestDue && t.dueDate <= latestDue)
        .map((t) => ({ transaction: t, client: fernando }));
    },
    async hasActiveBillingDuplicate(wsId, key) {
      return messages.some(
        (m) => m.workspaceId === wsId && m.billingDedupeKey === key && (monitor.ACTIVE_BILLING_DB_STATUSES as readonly string[]).includes(m.status),
      );
    },
    async hasAutomaticRuleHandledToday(wsId, key, expectedReason) {
      return messages.some((m) => {
        if (m.workspaceId !== wsId || m.billingDedupeKey !== key || m.origin !== "regua_automatica") return false;
        if (expectedReason === null) {
          return (monitor.ACTIVE_BILLING_DB_STATUSES as readonly string[]).includes(m.status) || m.status === "failed";
        }
        return m.blockReason === expectedReason;
      });
    },
    async insertMessage(record) {
      const row = makeWhatsAppMessage({
        id: record.id ?? randomUUID(),
        workspaceId: record.workspaceId,
        transactionId: record.transactionId,
        relatedTransactionIds: record.relatedTransactionIds ?? null,
        clientId: record.clientId,
        dedupeKey: record.dedupeKey,
        billingDedupeKey: record.billingDedupeKey,
        kind: record.kind,
        templateModel: record.templateModel,
        channel: record.channel,
        origin: record.origin,
        recipient: record.recipient,
        senderName: record.senderName ?? null,
        direction: record.direction ?? "outbound",
        body: record.body,
        status: record.status,
        blockReason: record.blockReason ?? null,
        attempts: record.attempts ?? 0,
        maxAttempts: record.maxAttempts ?? 5,
        nextAttemptAt: record.nextAttemptAt ?? currentNow,
        createdAt: record.createdAt ?? currentNow,
        updatedAt: record.updatedAt ?? currentNow,
      });
      messages.push(row);
      return { inserted: row, conflict: false };
    },
    async updateMessage(id, patch) {
      const idx = messages.findIndex((m) => m.id === id);
      if (idx === -1) return null;
      messages[idx] = { ...messages[idx], ...patch };
      return messages[idx];
    },
    async getMessageById(wsId, id) {
      return messages.find((m) => m.workspaceId === wsId && m.id === id) ?? null;
    },
    async listMessagesWithMeta(wsId) {
      return messages
        .filter((m) => m.workspaceId === wsId)
        .map((m) => ({
          message: m,
          clientName: fernando.name,
          transactionDescription: txs.find((t) => t.id === m.transactionId)?.description ?? null,
        }));
    },
    async listAllWorkspaceMessages(wsId) {
      return messages.filter((m) => m.workspaceId === wsId);
    },
    async countDailySentMessages(wsId, since) {
      return messages.filter((m) => m.workspaceId === wsId && m.sentAt && m.sentAt >= since).length;
    },
    async getSessionSnapshot() {
      return {
        conectado: true,
        numeroConectado: "5514998942507",
        ultimoNumero: "5514998942507",
        estadoSessao: "conectado",
        conectadoDesde: new Date("2026-12-19T10:56:38Z"),
        ultimaAtividade: currentNow,
        desconectadoDesde: null,
        motivoDesconexao: null,
        codigoDesconexao: null,
        paired: true,
        configured: true,
        reconnecting: false,
        qr: null,
      };
    },
    async sendViaProvider(_wsId, recipient, outbound, msgId) {
      providerSent.push({ recipient, text: outbound.text, pixCode: outbound.pix?.code });
      return { waMessageId: `WA_${msgId.slice(0, 8)}`, mode: outbound.pix ? "text_with_code" : "plain" };
    },
  };

  // A) Reproduz exatamente a falha de produção: auto_billing_enabled=false -> 0 mensagens, diagnóstico aponta causa raiz
  const offResults = await monitor.runDailyBillingRule({ schedulerMode: true, processImmediately: true }, deps);
  assert.equal(offResults.length, 0);
  assert.equal(messages.length, 0);
  const diagOff = await monitor.diagnoseBillingRule(WS_ID, deps);
  assert.equal(diagOff.configuracao.cobranca_automatica_ativa, false);
  assert.equal(diagOff.configuracao.cobre_lancamentos_avulsos, true);
  assert.equal(diagOff.dia_semana, "Sat");
  assert.equal(diagOff.fim_de_semana, true);
  assert.ok(diagOff.alertas.some((a) => /DESATIVADA/i.test(a)));
  assert.ok(diagOff.alertas.some((a) => /Chave Pix não configurada/i.test(a)));
  assert.ok(diagOff.proximos_vencimentos.some((p) => p.lancamento_id === txProximoVencimento.id && p.proximos_gatilhos.some((g) => g.data_disparo === "2026-12-22")));

  // B) Com sendOnWeekends=false no sábado -> não dispara no sábado
  settings = makeSettings({
    autoBillingEnabled: true,
    sendOnWeekends: false,
    consolidateSameDayBilling: true,
  });
  const weekendBlocked = await monitor.runDailyBillingRule({ schedulerMode: true, processImmediately: true }, deps);
  assert.equal(weekendBlocked.length, 0, "Quando enviar_fins_de_semana=false, sábado é pulado");

  // C) Com régua habilitada + sábado habilitado + consolidação ativa + Pix configurado ->
  //    dispara 1 mensagem consolidada cobrindo Personalite (R$ 1.500 avulso) + Mensalidade (R$ 300) = R$ 1.800,00 (e ignora ajuste de conciliação!)
  settings = makeSettings({
    autoBillingEnabled: true,
    sendOnWeekends: true,
    consolidateSameDayBilling: true,
    pixKey: "financeiro@teltech.com.br",
    pixKeyType: "email",
    pixMerchantName: "Teltech Tecnologia Ltda",
    pixDeliveryMode: "text",
  });
  const satResults = await monitor.runDailyBillingRule({ schedulerMode: true, processImmediately: true }, deps);
  assert.equal(satResults.length, 1, "Dois lançamentos do mesmo cliente no mesmo dia consolidam em 1 mensagem");
  assert.equal(satResults[0].ok, true);
  assert.equal(providerSent.length, 1);
  assert.deepEqual(satResults[0].message?.relatedTransactionIds?.sort(), [txPersonalite.id, txMensalidade.id].sort());

  const consolidatedText = providerSent[0].text;
  assert.match(consolidatedText, /Personalite — Implementação \(2\/2\)/);
  assert.match(consolidatedText, /Mensalidade PDV 12\/2026/);
  assert.match(consolidatedText, /1\.800,00/);
  assert.match(consolidatedText, /19\/12\/2026/);
  assert.match(consolidatedText, /financeiro@teltech\.com\.br/);
  assert.match(consolidatedText, /Teltech Tecnologia Ltda/);
  assert.match(consolidatedText, /comprovante/i);
  assert.ok(providerSent[0].pixCode?.includes("54071800.00"), "Pix Copia e Cola consolidado deve carregar o valor total R$ 1.800,00");

  // D) Novo tick da régua no mesmo dia -> 0 duplicatas!
  const secondTick = await monitor.runDailyBillingRule({ schedulerMode: true, processImmediately: true }, deps);
  assert.equal(secondTick.length, 0);
  assert.equal(providerSent.length, 1);

  // E) Tentativa manual em um dos lançamentos já consolidados hoje -> barrada como duplicada_barrada!
  const dupManual = await monitor.dispatchBillingMessage(
    { workspaceId: WS_ID, transactionId: txMensalidade.id, origin: "mcp", processImmediately: true },
    deps,
  );
  assert.equal(dupManual.ok, false);
  assert.equal(dupManual.reasonCode, "duplicada_barrada");
  assert.equal(providerSent.length, 1);

  // F) Fernando paga as 2 faturas de 19/12 via Pix -> no próximo vencimento real (22/12 às 10:05 BRT -> D-3 de 25/12),
  //    as pagas não disparam D+3 e o próximo vencimento dispara normalmente com chave Pix + recebedor
  txPersonalite.status = "paid";
  txPersonalite.paidAt = new Date("2026-12-19T14:00:00Z");
  txMensalidade.status = "paid";
  txMensalidade.paidAt = new Date("2026-12-19T14:00:00Z");
  currentNow = new Date("2026-12-22T13:05:00Z");
  const nextDueRes = await monitor.runDailyBillingRule({ schedulerMode: true, processImmediately: true }, deps);
  const sentOnNextDue = nextDueRes.filter((r) => r.ok);
  const blockedPaidOnNextDue = nextDueRes.filter((r) => r.blocked && r.reasonCode === "lancamento_liquidado");
  assert.equal(sentOnNextDue.length, 1);
  assert.equal(blockedPaidOnNextDue.length, 2, "Os 2 lançamentos pagos de 19/12 não disparam D+3 (bloqueados como lancamento_liquidado)");
  assert.equal(sentOnNextDue[0].message?.kind, "billing_before");
  assert.equal(sentOnNextDue[0].message?.transactionId, txProximoVencimento.id);
  assert.equal(providerSent.length, 2);
  assert.match(providerSent[1].text, /25\/12\/2026/);
  assert.match(providerSent[1].text, /financeiro@teltech\.com\.br/);
  assert.match(providerSent[1].text, /Teltech Tecnologia Ltda/);

  void sessionMod;
});

test("Item 4: Template de cobrança com chave Pix + recebedor configuráveis (mesmo texto na régua automática e envio manual) e fallback limpo sem chave configurada", async () => {
  const { compose } = await loadModules();

  const fernando = makeClient({ name: "Fernando Henrique" });
  const tx = makeTransaction({
    id: "dddddddd-dddd-4ddd-8ddd-ddddddddddd1",
    clientId: fernando.id,
    description: "Personalite — Implementação (2/2)",
    amount: 150_000, // R$ 1.500,00
    dueDate: new Date("2026-12-19T12:00:00Z"),
  });
  const now = new Date("2026-12-19T13:11:00Z"); // 10:11 BRT (Bom dia)

  // 1) COM chave Pix e nome do recebedor configurados (sem hardcode)
  const withPixSettings = makeSettings({
    pixKey: "financeiro@teltech.com.br",
    pixKeyType: "email",
    pixMerchantName: "Teltech Tecnologia Ltda",
    pixDeliveryMode: "text",
    optOutHintEnabled: true,
  });

  const autoComposed = compose.composeBilling("billing_due", tx, fernando, withPixSettings, now);
  const manualComposed = compose.composeBilling("manual_billing", tx, fernando, withPixSettings, now);

  // Mesmo template na régua automática e no envio manual
  assert.equal(autoComposed.templateKind, manualComposed.templateKind);
  assert.equal(autoComposed.text, manualComposed.text, "Régua automática e envio manual devem gerar exatamente o mesmo texto");
  assert.equal(compose.storedBody(autoComposed), compose.storedBody(manualComposed));

  const finalTextWithPix = compose.storedBody(autoComposed);
  assert.match(finalTextWithPix, /Bom dia, Fernando!/);
  assert.match(finalTextWithPix, /Personalite — Implementação \(2\/2\)/);
  assert.match(finalTextWithPix, /R\$\s*1\.500,00/);
  assert.match(finalTextWithPix, /19\/12\/2026/);
  assert.match(finalTextWithPix, /🔑 \*Chave Pix\* \(E-mail\): financeiro@teltech\.com\.br/);
  assert.match(finalTextWithPix, /👤 \*Recebedor\*: Teltech Tecnologia Ltda/);
  assert.match(finalTextWithPix, /envie o comprovante por aqui/i);
  assert.match(finalTextWithPix, /Pix Copia e Cola:\n000201/);

  // 2) SEM chave Pix configurada -> sai exatamente como hoje (sem bloco Pix)
  const withoutPixSettings = makeSettings({
    pixKey: null,
    pixMerchantName: null,
    optOutHintEnabled: true,
  });
  const autoNoPix = compose.composeBilling("billing_due", tx, fernando, withoutPixSettings, now);
  const manualNoPix = compose.composeBilling("manual_billing", tx, fernando, withoutPixSettings, now);
  assert.equal(autoNoPix.text, manualNoPix.text);
  assert.equal(autoNoPix.pix, undefined);
  assert.match(autoNoPix.text, /R\$\s*1\.500,00/);
  assert.match(autoNoPix.text, /19\/12\/2026/);
  assert.match(autoNoPix.text, /envie o comprovante por aqui/i);
  assert.doesNotMatch(autoNoPix.text, /Chave Pix|Recebedor|Pix Copia e Cola|\{pix\}/);
});

test("Catálogo MCP atualizado: 114 tools registradas (111 anteriores + prolabore_registrar, prolabore_listar, lancamento_atualizar) e tools/list < 50KB", async () => {
  const { mcpServer } = await loadModules();
  assert.equal(mcpServer.ALL_MCP_TOOLS.length, 114);
  const names = new Set(mcpServer.ALL_MCP_TOOLS.map((t) => t.name));
  assert.equal(names.size, 114, "Não deve haver nomes de tools duplicados");
  assert.ok(names.has("prolabore_registrar"));
  assert.ok(names.has("prolabore_listar"));
  assert.ok(names.has("lancamento_atualizar"));

  const res = await mcpServer.dispatchMcpRequest(
    { jsonrpc: "2.0", id: 99, method: "tools/list", params: {} },
    makePrincipal(),
  );
  const rawBytes = Buffer.byteLength(JSON.stringify(res), "utf8");
  assert.ok(rawBytes < 50_000, `tools/list (${rawBytes} bytes) deve permanecer abaixo de 50KB`);
});
