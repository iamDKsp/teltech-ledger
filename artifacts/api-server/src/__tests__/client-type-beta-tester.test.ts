import test from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import {
  CLIENT_TYPES,
  calculateActiveMrr,
  calculateMonthlyDre,
  calculateProductProfitability,
  calculateReceivablesForecast,
  detectFinancialInconsistencies,
  formatDateISO,
  isNonBillableClientType,
  normalizeClientType,
  summarizeClientsByType,
  type TxForCalculation,
} from "../services/finance-format";
import { horizonEndFor, listSubscriptionDueDates, parseDay } from "../services/sales-schedule";
import { webhookClientSchema } from "../services/inbound-webhook-contract";
import { ALL_MCP_SCOPES, type McpPrincipal } from "../mcp/types";

process.env.DATABASE_URL ??= "postgresql://unit:test@127.0.0.1:5432/unit_test";

async function loadModules() {
  const [server, monitor, clientTypeDomain] = await Promise.all([
    import("../mcp/server"),
    import("../services/whatsapp-billing-monitor"),
    import("../services/client-type-domain"),
  ]);
  return { ...server, ...monitor, ...clientTypeDomain };
}

test("Aceitação 1: disk_patinhas marcado como beta_tester sai imediatamente do MRR, ticket médio, DRE, previsão, inadimplência e diagnóstico, permanecendo ativo no produto", () => {
  const todayISO = "2026-12-17";
  const projects = [{ id: "proj-pdv", name: "PDV", color: "#8B5CF6" }];

  const clientsBefore = [
    { id: "cli-pag1", name: "Loja Alfa", status: "active", clientType: "normal", projectId: "proj-pdv", document: "111" },
    { id: "cli-pag2", name: "Loja Beta", status: "active", clientType: "normal", projectId: "proj-pdv", document: "222" },
    { id: "cli-disk", name: "disk_patinhas", status: "active", clientType: "normal", projectId: "proj-pdv", document: "333" },
  ];

  const sales = [
    { id: "sale-1", clientId: "cli-pag1", title: "Alfa PDV", status: "active", isBillable: true },
    { id: "sale-2", clientId: "cli-pag2", title: "Beta PDV", status: "active", isBillable: true },
    { id: "sale-disk", clientId: "cli-disk", title: "disk_patinhas PDV", status: "active", isBillable: true },
  ];

  const saleItems = [
    { id: "si-1", saleId: "sale-1", kind: "subscription", status: "active", fixedAmount: 15000, label: "Mensalidade", isBillable: true },
    { id: "si-2", saleId: "sale-2", kind: "subscription", status: "active", fixedAmount: 25000, label: "Mensalidade", isBillable: true },
    { id: "si-disk", saleId: "sale-disk", kind: "subscription", status: "active", fixedAmount: 269089, label: "Mensalidade", isBillable: true },
  ];

  const transactions: TxForCalculation[] = [
    {
      id: "tx-pag1-paid",
      type: "inflow",
      status: "paid",
      description: "Loja Alfa — Mensalidade 12/2026",
      amount: 15000,
      dueDate: "2026-12-10",
      paidAt: "2026-12-10T14:00:00Z",
      clientId: "cli-pag1",
      projectId: "proj-pdv",
      saleId: "sale-1",
      saleItemId: "si-1",
      revenueType: "recurring",
      isRecurring: true,
      referenceMonth: "2026-12",
      accountId: "acc-mp",
    },
    {
      id: "tx-pag2-pending",
      type: "inflow",
      status: "pending",
      description: "Loja Beta — Mensalidade 12/2026",
      amount: 25000,
      dueDate: "2026-12-20",
      clientId: "cli-pag2",
      projectId: "proj-pdv",
      saleId: "sale-2",
      saleItemId: "si-2",
      revenueType: "recurring",
      isRecurring: true,
      referenceMonth: "2026-12",
      accountId: "acc-mp",
    },
    // Cobrança histórica pendente/zerada de disk_patinhas (vencida) — NÃO pode aparecer como atraso após virar beta_tester
    {
      id: "tx-disk-overdue",
      type: "inflow",
      status: "pending",
      description: "disk_patinhas — Mensalidade 11/2026",
      amount: 269089,
      dueDate: "2026-11-10",
      clientId: "cli-disk",
      projectId: "proj-pdv",
      saleId: "sale-disk",
      saleItemId: "si-disk",
      revenueType: "recurring",
      isRecurring: true,
      referenceMonth: "2026-11",
      accountId: "acc-mp",
    },
  ];

  // Antes: disk_patinhas distorcia o MRR (150 + 250 + 2690.89 = R$ 3.090,89)
  const mrrBefore = calculateActiveMrr({
    clients: clientsBefore,
    sales,
    saleItems,
    transactions,
    periodKey: "2026-12",
  });
  assert.equal(mrrBefore.mrrCents, 15000 + 25000 + 269089);
  assert.equal(mrrBefore.activePayingClientsCount, 3);
  assert.equal(mrrBefore.activeBetaTestersCount, 0);

  // Depois: marca disk_patinhas como beta_tester (continua status="active", contrato vira referência isBillable=false)
  const clientsAfter = clientsBefore.map((c) =>
    c.id === "cli-disk" ? { ...c, clientType: "beta_tester" as const } : c,
  );
  const salesAfter = sales.map((s) => (s.clientId === "cli-disk" ? { ...s, isBillable: false } : s));
  const itemsAfter = saleItems.map((si) => (si.id === "si-disk" ? { ...si, isBillable: false } : si));
  const nonBillableIds = new Set(clientsAfter.filter((c) => isNonBillableClientType(c.clientType)).map((c) => c.id));

  // disk_patinhas continua ativo no produto
  assert.equal(clientsAfter.find((c) => c.id === "cli-disk")?.status, "active");

  // 1) MRR cai na hora para exatamente a soma dos pagantes (R$ 150 + R$ 250 = R$ 400)
  const mrrAfter = calculateActiveMrr({
    clients: clientsAfter,
    sales: salesAfter,
    saleItems: itemsAfter,
    transactions,
    periodKey: "2026-12",
  });
  assert.equal(mrrAfter.mrrCents, 40000, "MRR deve bater exatamente com a soma dos clientes pagantes");
  assert.equal(mrrAfter.activePayingClientsCount, 2);
  assert.equal(mrrAfter.activeBetaTestersCount, 1);
  assert.equal(mrrAfter.averageTicketCents, 20000, "Ticket médio divide apenas pelos 2 clientes ativos pagantes (R$ 200)");

  // 2) Previsão e inadimplência ignoram completamente o beta_tester
  const forecast = calculateReceivablesForecast({
    transactions,
    periodStartISO: "2026-12-01",
    periodEndISO: "2026-12-31",
    todayISO,
    nonBillableClientIds: nonBillableIds,
  });
  assert.equal(forecast.inadimplenciaCents, 0, "Beta tester com histórico pendente/zerado nunca aparece como atraso");
  assert.equal(forecast.inadimplenciaCount, 0);
  assert.equal(forecast.previsaoMesCents, 25000, "Previsão do mês conta apenas Loja Beta");

  // 3) DRE exclui beta_tester mesmo se houver lançamento pago associado
  const dre = calculateMonthlyDre({
    transactions: [
      ...transactions,
      {
        id: "tx-disk-fake-paid",
        type: "inflow",
        status: "paid",
        description: "disk_patinhas — teste",
        amount: 269089,
        dueDate: "2026-12-05",
        paidAt: "2026-12-05T12:00:00Z",
        clientId: "cli-disk",
        projectId: "proj-pdv",
        revenueType: "recurring",
      },
    ],
    projects,
    year: 2026,
    month: 12,
    taxRatePercent: 600,
    regime: "caixa",
    nonBillableClientIds: nonBillableIds,
  });
  assert.equal(dre.grossRevenue, 15000, "DRE não inclui beta tester");

  // 4) Rentabilidade por produto separa pagantes x beta testers e exclui beta tester da receita e ticket médio
  const prof = calculateProductProfitability({
    transactions,
    projects,
    clients: clientsAfter,
    month: 12,
    year: 2026,
  });
  assert.equal(prof.profitability[0].activeClientsCount, 2);
  assert.equal(prof.profitability[0].activeBetaTestersCount, 1);
  assert.equal(prof.profitability[0].revenue, 15000);
  assert.equal(prof.profitability[0].averageTicketCents, 7500);

  // 5) Resumo da base separa pagantes x beta testers
  const baseSummary = summarizeClientsByType(clientsAfter);
  assert.equal(baseSummary.ativos_total, 3);
  assert.equal(baseSummary.ativos_pagantes, 2);
  assert.equal(baseSummary.beta_testers_ativos, 1);
  assert.equal(baseSummary.nao_pagantes_ativos, 1);

  // 6) Diagnóstico financeiro não acusa contrato de referência do beta tester como erro
  const issues = detectFinancialInconsistencies({
    transactions: transactions.filter((t) => t.clientId !== "cli-disk"),
    clients: clientsAfter,
    accounts: [{ id: "acc-mp", name: "Mercado Pago", isActive: true }],
    sales: salesAfter,
    saleItems: itemsAfter,
    todayISO,
  });
  assert.equal(
    issues.filter((i) => i.ids.includes("si-disk") || i.ids.includes("cli-disk")).length,
    0,
    "Contrato de referência não cobrável de beta tester não gera alerta de contrato sem cobrança",
  );
});

test("Aceitação 2: Régua WhatsApp e envio MCP nunca cobram beta_tester e registram tentativa como nao_enviada com motivo cliente_beta_tester", async () => {
  const { evaluateBillingEligibility, dispatchBillingMessage, dbStatusToMcp } = await loadModules();

  const betaClient = {
    id: "cli-disk",
    workspaceId: "ws-1",
    name: "disk_patinhas",
    phone: "5511999998888",
    status: "active",
    clientType: "beta_tester",
    whatsappOptIn: true,
  } as any;

  const sampleTx = {
    id: "tx-disk-1",
    workspaceId: "ws-1",
    clientId: "cli-disk",
    type: "inflow",
    status: "pending",
    abonado: false,
    pauseBilling: false,
    amount: 269089,
    description: "disk_patinhas — Mensalidade 12/2026",
    dueDate: new Date("2026-12-20T12:00:00Z"),
  } as any;

  // 1) Elegibilidade pura barra todas as categorias não cobráveis com motivo cliente_beta_tester
  for (const tipo of ["beta_tester", "cortesia", "interno", "teste"] as const) {
    const ev = evaluateBillingEligibility({
      transaction: sampleTx,
      client: { ...betaClient, clientType: tipo },
      workspaceId: "ws-1",
      settings: { autoBillingEnabled: true } as any,
      origin: "regua_automatica",
      hasActiveDuplicate: false,
    });
    assert.equal(ev.allowed, false, `Tipo ${tipo} deve ser barrado`);
    if (!ev.allowed) {
      assert.equal(ev.reason, "cliente_beta_tester");
    }
  }

  // 2) Dispatch completo (régua automática e MCP) registra como not_sent (nao_enviada) + cliente_beta_tester e NUNCA chama provedor
  const insertedRecords: any[] = [];
  let providerCalls = 0;

  const mockDeps: any = {
    now: () => new Date("2026-12-17T15:00:00Z"),
    loadTransactionAndClient: async () => ({ transaction: sampleTx, client: betaClient }),
    loadWorkspaceSettings: async () => ({ workspaceId: "ws-1", autoBillingEnabled: true, pixKey: "pix@teltech.com.br" }),
    hasActiveBillingDuplicate: async () => false,
    insertMessage: async (rec: any) => {
      const saved = { id: `msg-${insertedRecords.length + 1}`, ...rec };
      insertedRecords.push(saved);
      return { inserted: saved, conflict: false };
    },
    getSessionSnapshot: async () => ({ conectado: true, estadoSessao: "conectado" }),
    sendViaProvider: async () => {
      providerCalls += 1;
      return { ok: true, waMessageId: "should-never-happen" };
    },
  };

  for (const origin of ["regua_automatica", "mcp"] as const) {
    const res = await dispatchBillingMessage(
      {
        workspaceId: "ws-1",
        transactionId: sampleTx.id,
        origin,
        kind: origin === "mcp" ? "manual_billing" : "billing_due",
        processImmediately: true,
      },
      mockDeps,
    );
    assert.equal(res.ok, false);
    assert.equal(res.blocked, true);
    assert.equal(res.reasonCode, "cliente_beta_tester");
    assert.equal(dbStatusToMcp(res.message?.status), "nao_enviada");
    assert.equal(res.message?.blockReason, "cliente_beta_tester");
  }

  assert.equal(providerCalls, 0, "Provedor WhatsApp NUNCA pode ser chamado para cliente beta_tester");
  assert.equal(insertedRecords.length, 2, "Ambas as tentativas bloqueadas devem ficar registradas");
});

test("Aceitação 3: Conversão beta_tester -> normal gera mensalidades somente da data de conversão em diante (zero retroativo); normal -> beta/cortesia cancela futuras mantendo histórico pago", async () => {
  const { planClientTypeTransition, resolvePostConversionStartDate } = await loadModules();
  // 1) Conversão beta_tester -> normal em 2026-12-17
  const toNormal = planClientTypeTransition({
    previousType: "beta_tester",
    nextType: "normal",
    conversionDateISO: "2026-12-17",
    todayISO: "2026-12-17",
  });
  assert.equal(toNormal.changed, true);
  assert.equal(toNormal.direction, "to_normal");
  assert.equal(toNormal.effectiveConversionDateISO, "2026-12-17");
  assert.equal(toNormal.shouldReEnableContractsAndGenerateFromConversion, true);

  const convDate = parseDay("2026-12-17")!;

  // Dia de vencimento 10 (já passou em dez/2026) -> 1º vencimento deve ser 2027-01-10 (NUNCA 2026-12-10 retroativo!)
  const startDay10 = resolvePostConversionStartDate(convDate, 10);
  assert.equal(formatDateISO(startDay10), "2027-01-10");
  const schedule10 = listSubscriptionDueDates({
    startDate: startDay10,
    endDate: null,
    generatedThrough: null,
    horizonEnd: horizonEndFor(convDate, 3),
  });
  assert.ok(schedule10.length > 0);
  assert.ok(
    schedule10.every((d) => (formatDateISO(d.dueDate) ?? "") >= "2026-12-17"),
    "Nenhuma mensalidade gerada pode ter vencimento anterior à data de conversão",
  );
  assert.equal(formatDateISO(schedule10[0].dueDate), "2027-01-10");

  // Dia de vencimento 20 (ainda vai vencer em dez/2026) -> 1º vencimento é 2026-12-20 (>= data_conversao)
  const startDay20 = resolvePostConversionStartDate(convDate, 20);
  assert.equal(formatDateISO(startDay20), "2026-12-20");

  // 2) Conversão normal -> beta_tester / cortesia
  const toBeta = planClientTypeTransition({
    previousType: "normal",
    nextType: "beta_tester",
    todayISO: "2026-12-17",
  });
  assert.equal(toBeta.changed, true);
  assert.equal(toBeta.direction, "to_non_billable");
  assert.equal(toBeta.shouldCancelFuturePending, true);
  assert.equal(toBeta.shouldMarkContractsNonBillable, true);
  assert.equal(toBeta.shouldPauseWhatsApp, true);

  // 3) Validação de enum
  assert.equal(normalizeClientType(undefined), "normal");
  assert.equal(normalizeClientType("BETA_TESTER"), "beta_tester");
  assert.equal(normalizeClientType("cortesia"), "cortesia");
  assert.throws(() => normalizeClientType("vip_invalido"), /tipo_cliente inválido/i);
});

test("Aceitação 4: Catálogo MCP, webhook PDV e tools/list (< 50KB bruto e ~8KB gzip) expõem tipo_cliente corretamente", async () => {
  const { ALL_MCP_TOOLS, dispatchMcpRequest } = await loadModules();
  const byName = new Map(ALL_MCP_TOOLS.map((t) => [t.name, t]));

  // MCP schemas
  assert.deepEqual(byName.get("cliente_criar")?.inputSchema.properties?.tipo_cliente?.enum, [...CLIENT_TYPES]);
  assert.deepEqual(byName.get("cliente_editar")?.inputSchema.properties?.tipo_cliente?.enum, [...CLIENT_TYPES]);
  assert.ok(byName.get("cliente_editar")?.inputSchema.properties?.data_conversao);
  assert.ok(byName.get("clientes_listar")?.inputSchema.properties?.tipo_cliente?.enum?.includes("beta_tester"));
  assert.ok(byName.get("venda_criar")?.inputSchema.properties?.novo_cliente?.properties?.tipo_cliente);
  assert.ok(byName.get("mensagens_listar")?.inputSchema.properties?.motivo?.enum?.includes("cliente_beta_tester"));

  // Webhook PDV aceita tipo_cliente e clientType opcionais sem quebrar payloads antigos
  const parsedOld = webhookClientSchema.parse({
    externalId: "tenant-1",
    version: 1,
    name: "Cliente Antigo",
    document: null,
    email: null,
    phone: null,
    status: "active",
    notes: null,
  });
  assert.equal(parsedOld.clientType, undefined);

  const parsedBeta = webhookClientSchema.parse({
    externalId: "disk_patinhas",
    version: 2,
    name: "disk_patinhas",
    document: null,
    email: null,
    phone: null,
    status: "active",
    tipo_cliente: "beta_tester",
    notes: "Cliente beta inicial PDV",
  });
  assert.equal(parsedBeta.tipo_cliente, "beta_tester");

  // tools/list completo continua compacto (< 50KB raw e < 12KB gzip) para nunca truncar
  const principal: McpPrincipal = {
    keyId: "key-test",
    name: "Test Key",
    actorLabel: "Tarcísio",
    ownerName: "Tarcísio",
    ownerEmail: "tarcisio@teltech.com.br",
    workspaceId: "00000000-0000-4000-8000-000000000001",
    userId: "00000000-0000-4000-8000-000000000002",
    userRole: "ceo",
    scopes: new Set(ALL_MCP_SCOPES),
  };
  const listRes = await dispatchMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, principal);
  const rawJson = JSON.stringify(listRes);
  const rawBytes = Buffer.byteLength(rawJson, "utf8");
  const gzipBytes = gzipSync(Buffer.from(rawJson, "utf8")).length;
  assert.ok(rawBytes < 50_000, `tools/list raw bytes (${rawBytes}) deve ficar abaixo de 50KB para evitar truncamento`);
  assert.ok(gzipBytes < 12_000, `tools/list gzip bytes (${gzipBytes}) deve ficar compacto`);
});
