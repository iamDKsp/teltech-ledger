import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { gunzipSync } from "node:zlib";
import express from "express";
import type { McpPrincipal, McpToolDefinition } from "../mcp/types";
import { ALL_MCP_SCOPES } from "../mcp/types";

process.env.DATABASE_URL ??= "postgres://unit:unit@127.0.0.1:5432/unit_test";

async function loadModules() {
  const [serverMod, referralsMod, formatMod, readMod, helpersMod, waMod, auditMod, idemMod] = await Promise.all([
    import("../mcp/server"),
    import("../services/referrals-domain"),
    import("../services/finance-format"),
    import("../mcp/tools-read"),
    import("../mcp/helpers"),
    import("../services/whatsapp-billing-monitor"),
    import("../mcp/audit"),
    import("../mcp/idempotency"),
  ]);
  return { serverMod, referralsMod, formatMod, readMod, helpersMod, waMod, auditMod, idemMod };
}

function makePrincipal(scopes = ALL_MCP_SCOPES): McpPrincipal {
  return {
    keyId: "key-tarcisio-prod-fix",
    workspaceId: "00000000-0000-4000-8000-000000000001",
    userId: "11111111-1111-4111-8111-111111111111",
    userRole: "ceo",
    ownerName: "Tarcísio",
    ownerEmail: "tarcisio@teltech.com.br",
    actorLabel: "Tarcísio",
    scopes: new Set(scopes),
  };
}

function httpPostRaw(
  port: number,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; rawBody: Buffer }> {
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(payload.length),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            rawBody: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

// ─── 1. ABONO MANUAL COM EXCEÇÃO (CASO TERROT -> FERNANDO) ───────────────────

test("Aceitação 1: abono manual exige excecao_aprovada para mensalidade atual/excluída/antecipada, tira de DRE/MRR/inadimplência/régua e bloqueia 2º abono", async () => {
  const { serverMod, referralsMod, formatMod, waMod } = await loadModules();

  // Confirmar tools registradas no catálogo MCP
  const lancAbonar = serverMod.ALL_MCP_TOOLS.find((t) => t.name === "lancamento_abonar");
  const indAbonar = serverMod.ALL_MCP_TOOLS.find((t) => t.name === "indicacao_aplicar_abono");
  assert.ok(lancAbonar, "lancamento_abonar deve existir no catálogo MCP");
  assert.ok(indAbonar, "indicacao_aplicar_abono deve existir no catálogo MCP");
  assert.equal(lancAbonar.isWrite, true);
  assert.equal(indAbonar.isWrite, true);
  for (const field of ["lancamento_id", "motivo", "indicacao_id", "excecao_aprovada", "restaurar_se_excluido", "confirmado", "idempotency_key"]) {
    assert.ok(lancAbonar.inputSchema.properties?.[field], `lancamento_abonar deve aceitar ${field}`);
    assert.ok(indAbonar.inputSchema.properties?.[field], `indicacao_aplicar_abono deve aceitar ${field}`);
  }

  const terrotId = "3bc846d5-00ae-4555-b683-697e69e0ab0c";
  const fernandoId = "c340da3a-a833-4178-900d-121d29d8f3d3";
  const indicacaoId = "e03fb44d-f1b5-4f3c-b945-f870dd549b63";
  const decTxId = "e1179178-c948-4e40-a30b-759d581a481b";

  const deletedDecTx = {
    id: decTxId,
    type: "inflow",
    status: "pending",
    abonado: false,
    dueDate: new Date("2026-12-04T12:00:00Z"),
    clientId: terrotId,
    deletedAt: new Date("2026-12-17T21:35:40Z"),
    deletionReason: "Mensalidade abonada por indicação de Fernando (FH Soluções)",
    indicacaoId: null,
    motivoAbono: null,
  };

  const waitingIndicacao = {
    id: indicacaoId,
    status: "aguardando_primeiro_pagamento",
    clienteIndicadorId: terrotId,
    clienteIndicadoId: fernandoId,
    lancamentoAbonadoId: null,
    abonoAplicadoEm: null,
    motivoCancelamento: null,
  };

  // Sem restaurar_se_excluido deve bloquear claramente
  assert.throws(
    () =>
      referralsMod.evaluateManualAbonoEligibility({
        transaction: deletedDecTx,
        indicacao: waitingIndicacao,
        motivo: "Abono combinado em dez/2026 por indicação do Fernando",
        excecaoAprovada: true,
        restaurarSeExcluido: false,
        referenceDateISO: "2026-12-17",
      }),
    (err: any) => err?.codigo === "conflito_estado" && /restaurar_se_excluido/i.test(err.message),
  );

  // Sem excecao_aprovada deve bloquear nomeando excecao_aprovada
  assert.throws(
    () =>
      referralsMod.evaluateManualAbonoEligibility({
        transaction: { ...deletedDecTx, deletedAt: null },
        indicacao: waitingIndicacao,
        motivo: "Abono combinado em dez/2026 por indicação do Fernando",
        excecaoAprovada: false,
        restaurarSeExcluido: false,
        referenceDateISO: "2026-12-17",
      }),
    (err: any) =>
      err?.codigo === "conflito_estado" &&
      /excecao_aprovada/i.test(err.message) &&
      err?.detalhes?.motivos_excecao?.includes("mensalidade_atual_ou_vencida") &&
      err?.detalhes?.motivos_excecao?.includes("antes_do_primeiro_pagamento_indicado"),
  );

  // Com excecao_aprovada=true + restaurar_se_excluido=true deve aprovar com os 3 motivos de exceção auditáveis
  const ok = referralsMod.evaluateManualAbonoEligibility({
    transaction: deletedDecTx,
    indicacao: waitingIndicacao,
    motivo: "Mensalidade 12/2026 abonada por indicação de Fernando (FH Soluções), exceção aprovada por Tarcísio",
    excecaoAprovada: true,
    restaurarSeExcluido: true,
    referenceDateISO: "2026-12-17",
  });
  assert.equal(ok.exigeExcecao, true);
  assert.equal(ok.restaurandoExcluido, true);
  assert.deepEqual(ok.motivosExcecao.sort(), [
    "antes_do_primeiro_pagamento_indicado",
    "mensalidade_atual_ou_vencida",
    "restauracao_lancamento_excluido",
  ]);

  // Indicação já marcada como abono_aplicado NUNCA permite segundo abono
  assert.throws(
    () =>
      referralsMod.evaluateManualAbonoEligibility({
        transaction: {
          id: "d1281650-968e-4a97-8114-dc8cf36a9674",
          type: "inflow",
          status: "pending",
          abonado: false,
          dueDate: new Date("2027-01-04T12:00:00Z"),
          clientId: terrotId,
          deletedAt: null,
        },
        indicacao: {
          ...waitingIndicacao,
          status: "abono_aplicado",
          lancamentoAbonadoId: decTxId,
          abonoAplicadoEm: new Date("2026-12-17T22:00:00Z"),
        },
        motivo: "Tentativa indevida de segundo abono",
        excecaoAprovada: true,
        referenceDateISO: "2026-12-17",
      }),
    (err: any) => err?.codigo === "conflito_estado" && /segundo abono/i.test(err.message),
  );

  // Lançamento abonado fica fora de DRE, inadimplência, previsão e régua WhatsApp
  const abonadoTx = {
    id: decTxId,
    type: "inflow",
    status: "abonado",
    abonado: true,
    amount: 30000,
    dueDate: new Date("2026-12-04T12:00:00Z"),
    paidAt: null,
    deletedAt: null,
    clientId: terrotId,
    isRecurring: true,
    revenueType: "recurring",
    indicacaoId,
    motivoAbono: "Abono por indicação de Fernando (FH Soluções)",
    pauseBilling: true,
  };

  const dre = formatMod.calculateMonthlyDre({
    transactions: [abonadoTx],
    projects: [],
    year: 2026,
    month: 12,
    taxRatePercent: 600,
    regime: "caixa",
  });
  assert.equal(dre.grossRevenue, 0, "Mensalidade abonada não entra na receita/DRE");

  const forecast = formatMod.calculateReceivablesForecast({
    transactions: [abonadoTx],
    periodStartISO: "2026-12-01",
    periodEndISO: "2026-12-31",
    todayISO: "2026-12-17",
  });
  assert.equal(forecast.inadimplenciaCents, 0, "Mensalidade abonada não entra na inadimplência");
  assert.equal(forecast.previsaoMesCents, 0, "Mensalidade abonada não entra na previsão de recebimentos");
  assert.equal(forecast.abonadoMesCents, 30000);

  const overdueInfo = formatMod.computeOverdueInfo(abonadoTx, "2026-12-17");
  assert.equal(overdueInfo.atrasado, false);
  assert.equal(overdueInfo.computedStatus, "abonado");

  const wsId = "00000000-0000-4000-8000-000000000001";
  const waCheck = waMod.evaluateBillingEligibility({
    transaction: {
      type: "inflow",
      status: "abonado",
      abonado: true,
      amount: 30000,
      pauseBilling: true,
      deletedAt: null,
    },
    client: {
      status: "active",
      clientType: "normal",
      whatsappOptIn: true,
      workspaceId: wsId,
    },
    workspaceId: wsId,
    settings: { autoBillingEnabled: true },
    origin: "mcp",
    hasActiveDuplicate: false,
  });
  assert.equal(waCheck.allowed, false);
  assert.equal(waCheck.reason, "lancamento_abonado");
});

// ─── 2. LANCAMENTO_CRIAR JÁ LIQUIDADO + VALIDAÇÃO ESTRITA DE CAMPOS ──────────

test("Aceitação 2 & 3: lancamento_criar aceita status='liquidado' + data_pagamento + forma_pagamento e rejeita campos desconhecidos ou inválidos nomeando o campo", async () => {
  const { serverMod, formatMod, auditMod } = await loadModules();
  const principal = makePrincipal();
  const audit = auditMod.createMemoryMcpAuditStore();

  const lancCriar = serverMod.ALL_MCP_TOOLS.find((t) => t.name === "lancamento_criar");
  assert.ok(lancCriar);
  assert.ok(lancCriar.inputSchema.properties?.status, "lancamento_criar deve aceitar 'status'");
  assert.ok(lancCriar.inputSchema.properties?.status_inicial, "lancamento_criar deve aceitar 'status_inicial'");
  assert.ok(lancCriar.inputSchema.properties?.data_pagamento, "lancamento_criar deve aceitar 'data_pagamento'");
  assert.ok(lancCriar.inputSchema.properties?.forma_pagamento, "lancamento_criar deve aceitar 'forma_pagamento'");
  assert.ok(lancCriar.inputSchema.properties?.produto, "lancamento_criar deve aceitar 'produto'");

  // Schema validator aceita lancamento_criar com status="liquidado", data_pagamento passada e forma_pagamento
  assert.doesNotThrow(() => {
    serverMod.validateToolArguments(lancCriar, {
      tipo: "entrada",
      descricao: "Personalite 1/2",
      valor: 1500,
      vencimento: "2026-10-15",
      status: "liquidado",
      data_pagamento: "2026-10-15",
      forma_pagamento: "pix",
      produto: "SHARK",
      confirmado: false,
    });
  });

  // Lançamento liquidado com data passada não aparece em vencimentos/atraso
  const paidPast = {
    id: "tx-paid-past",
    type: "inflow",
    status: "paid",
    abonado: false,
    amount: 150000,
    dueDate: new Date("2026-10-15T12:00:00Z"),
    paidAt: new Date("2026-10-15T12:00:00Z"),
    deletedAt: null,
  };
  assert.equal(formatMod.computeOverdueInfo(paidPast, "2026-12-17").atrasado, false);
  const fc = formatMod.calculateReceivablesForecast({
    transactions: [paidPast],
    periodStartISO: "2026-12-01",
    periodEndISO: "2026-12-31",
    todayISO: "2026-12-17",
  });
  assert.equal(fc.inadimplenciaCents, 0);
  assert.equal(fc.previsaoMesCents, 0);

  // Conflito entre status e status_inicial -> erro explícito nomeando o campo
  const conflictRes = await serverMod.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "lancamento_criar",
        arguments: {
          tipo: "entrada",
          descricao: "Teste conflito",
          valor: 100,
          vencimento: "2026-10-15",
          status: "liquidado",
          status_inicial: "pendente",
          confirmado: false,
        },
      },
    },
    principal,
    { auditStore: audit.store },
  );
  assert.equal((conflictRes?.result as any).isError, true);
  assert.equal((conflictRes?.result as any).structuredContent.erro.codigo, "validacao");
  assert.match((conflictRes?.result as any).structuredContent.erro.mensagem, /status/);

  // data_pagamento com status="pendente" -> erro explícito nomeando data_pagamento
  const badPaidDateRes = await serverMod.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "lancamento_criar",
        arguments: {
          tipo: "entrada",
          descricao: "Teste pendente com data_pagamento",
          valor: 100,
          vencimento: "2026-10-15",
          status: "pendente",
          data_pagamento: "2026-10-15",
          confirmado: false,
        },
      },
    },
    principal,
    { auditStore: audit.store },
  );
  assert.equal((badPaidDateRes?.result as any).isError, true);
  assert.equal((badPaidDateRes?.result as any).structuredContent.erro.codigo, "validacao");
  assert.match((badPaidDateRes?.result as any).structuredContent.erro.mensagem, /data_pagamento/);

  // Campo desconhecido 'categoria' em lancamento_criar -> erro nomeando 'categoria' e sugerindo 'categoria_id'
  const unknownField1 = await serverMod.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: {
        name: "lancamento_criar",
        arguments: {
          tipo: "entrada",
          descricao: "Teste",
          valor: 100,
          vencimento: "2026-12-17",
          categoria: "setup",
        },
      },
    },
    principal,
    { auditStore: audit.store },
  );
  assert.equal((unknownField1?.result as any).isError, true);
  const err1 = (unknownField1?.result as any).structuredContent.erro;
  assert.equal(err1.codigo, "validacao");
  assert.match(err1.mensagem, /categoria/);
  assert.equal(err1.detalhes.campo, "categoria");
  assert.equal(err1.detalhes.sugestao, "categoria_id");

  // Campo desconhecido 'abonado' em lancamento_editar -> NUNCA ignorar silenciosamente
  const unknownField2 = await serverMod.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: {
        name: "lancamento_editar",
        arguments: {
          id: "e1179178-c948-4e40-a30b-759d581a481b",
          abonado: true,
        },
      },
    },
    principal,
    { auditStore: audit.store },
  );
  assert.equal((unknownField2?.result as any).isError, true);
  assert.equal((unknownField2?.result as any).structuredContent.erro.detalhes.campo, "abonado");
  assert.match((unknownField2?.result as any).structuredContent.erro.mensagem, /abonado/);

  // Campo desconhecido em tool de leitura (financeiro_resumo_mes)
  const unknownRead = await serverMod.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: {
        name: "financeiro_resumo_mes",
        arguments: { mes_invalido: "2026-12" },
      },
    },
    principal,
    { auditStore: audit.store },
  );
  assert.equal((unknownRead?.result as any).isError, true);
  assert.equal((unknownRead?.result as any).structuredContent.erro.detalhes.campo, "mes_invalido");

  // Enum inválido e tipo inválido nomeiam exatamente o campo
  const badEnum = await serverMod.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 15,
      method: "tools/call",
      params: {
        name: "lancamento_criar",
        arguments: {
          tipo: "receita_invalida",
          descricao: "Teste",
          vencimento: "2026-12-17",
        },
      },
    },
    principal,
    { auditStore: audit.store },
  );
  assert.equal((badEnum?.result as any).isError, true);
  assert.equal((badEnum?.result as any).structuredContent.erro.detalhes.campo, "tipo");
  assert.match((badEnum?.result as any).structuredContent.erro.mensagem, /tipo/);

  const badType = await serverMod.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 16,
      method: "tools/call",
      params: {
        name: "lancamentos_listar",
        arguments: { por_pagina: "cem" },
      },
    },
    principal,
    { auditStore: audit.store },
  );
  assert.equal((badType?.result as any).isError, true);
  assert.equal((badType?.result as any).structuredContent.erro.detalhes.campo, "por_pagina");

  // Campo desconhecido dentro de array aninhado (regularizacao_aplicar_lote)
  const badNested = await serverMod.dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 17,
      method: "tools/call",
      params: {
        name: "regularizacao_aplicar_lote",
        arguments: {
          acoes: [
            {
              acao: "baixar",
              lancamento_id: "e1179178-c948-4e40-a30b-759d581a481b",
              campo_fantasma: 123,
            },
          ],
        },
      },
    },
    principal,
    { auditStore: audit.store },
  );
  assert.equal((badNested?.result as any).isError, true);
  assert.equal((badNested?.result as any).structuredContent.erro.detalhes.campo, "acoes[0].campo_fantasma");
});

// ─── 3. CONTAS_LISTAR E CONTA_OBTER BATENDO COM FINANCEIRO_RESUMO_MES ────────

test("Aceitação 4: contas_listar e conta_obter existem no MCP e batem exatamente com financeiro_resumo_mes", async () => {
  const { serverMod, readMod, formatMod } = await loadModules();

  const contasListar = serverMod.ALL_MCP_TOOLS.find((t) => t.name === "contas_listar");
  const contaObter = serverMod.ALL_MCP_TOOLS.find((t) => t.name === "conta_obter");
  assert.ok(contasListar, "contas_listar deve existir no catálogo MCP");
  assert.ok(contaObter, "conta_obter deve existir no catálogo MCP");
  assert.equal(contasListar.isWrite, false);
  assert.equal(contaObter.isWrite, false);
  assert.ok(contaObter.inputSchema.properties?.id);
  assert.ok(contaObter.inputSchema.properties?.nome);

  // Cenário real de produção: Mercado Pago R$ 907,63 com reserva R$ 907,63 / meta R$ 10.000,00
  const mpAccount = {
    id: "a0d6f325-17bb-4a93-8156-ec62b291dda1",
    name: "Mercado Pago",
    type: "pagamentos_pix",
    color: "#7C5AC2",
    initialBalance: 0,
    currentBalance: 90763,
    isDefault: true,
    isActive: true,
  };
  const settings = {
    emergencyReserveTarget: 1000000,
    emergencyReserveCurrent: 90763,
    emergencyReserveAccountId: mpAccount.id,
    emergencyReserveConfigured: true,
  };

  const listing = readMod.buildAccountsListingSnapshot({
    allAccounts: [mpAccount],
    settings,
    transactions: [],
  });
  const resumoReserve = formatMod.calculateReserveSummary({
    totalCashCents: mpAccount.currentBalance,
    reserveTargetCents: settings.emergencyReserveTarget,
    reserveCurrentCents: settings.emergencyReserveCurrent,
    configured: settings.emergencyReserveConfigured,
    linkedAccount: { id: mpAccount.id, nome: mpAccount.name },
  });

  assert.equal(listing.contas.length, 1);
  assert.equal(listing.contas[0].nome, "Mercado Pago");
  assert.equal(listing.contas[0].status, "ativa");
  assert.equal(listing.contas[0].saldo.valor_centavos, resumoReserve.saldo_total.valor_centavos);
  assert.equal(listing.contas[0].saldo_livre.valor_centavos, resumoReserve.saldo_livre.valor_centavos);
  assert.equal(listing.contas[0].saldo_livre.valor_centavos, 0);
  assert.equal(listing.contas[0].reserva_vinculada.vinculada, true);
  assert.equal(listing.contas[0].reserva_vinculada.valor_em_reserva.valor_centavos, 90763);
  assert.equal(listing.resumo.saldo_total.valor_centavos, resumoReserve.saldo_total.valor_centavos);
  assert.equal(listing.resumo.saldo_livre.valor_centavos, resumoReserve.saldo_livre.valor_centavos);
  assert.equal(listing.resumo.valor_em_reserva.valor_centavos, resumoReserve.valor_em_reserva.valor_centavos);
});

// ─── 4. ANTI-TRUNCAMENTO HTTP: 100 LANÇAMENTOS, RENTABILIDADE, GZIP, LIMIT ───

test("Aceitação 5: HTTP MCP entrega 100 lançamentos e rentabilidade_produto íntegros (sem duplicar structuredContent, Content-Length exato, gzip e erro explícito acima do limite)", async () => {
  const { serverMod, helpersMod, formatMod, auditMod, idemMod } = await loadModules();
  const audit = auditMod.createMemoryMcpAuditStore();
  const idem = idemMod.createMemoryIdempotencyStore();

  const token = "ttm_prod_fix_http_integrity_123456";
  const prevEnv = process.env.MCP_API_KEYS;
  process.env.MCP_API_KEYS = JSON.stringify([
    {
      token,
      name: "Muse — Tarcísio",
      ownerName: "Tarcísio",
      userId: "11111111-1111-4111-8111-111111111111",
      userRole: "ceo",
      workspaceId: "00000000-0000-4000-8000-000000000001",
      scopes: ["*"],
    },
  ]);

  // Construir 100 lançamentos realistas formatados com o formatTransactionListItemMcp real
  const sample100Txs = Array.from({ length: 100 }, (_, i) =>
    helpersMod.formatTransactionListItemMcp(
      {
        transaction: {
          id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
          type: i % 4 === 0 ? "outflow" : "inflow",
          entryKind: "operational",
          excludeFromDre: false,
          description: `Cliente ${i + 1} — Mensalidade ${String((i % 12) + 1).padStart(2, "0")}/2026`,
          amount: 14000 + (i % 5) * 3000,
          dueDate: new Date(`2026-${String((i % 12) + 1).padStart(2, "0")}-10T12:00:00Z`),
          paidAt: i % 2 === 0 ? new Date(`2026-${String((i % 12) + 1).padStart(2, "0")}-10T15:00:00Z`) : null,
          status: i % 2 === 0 ? "paid" : "pending",
          abonado: false,
          accountId: "a0d6f325-17bb-4a93-8156-ec62b291dda1",
          paymentMethod: i % 2 === 0 ? "pix" : null,
          clientId: i % 4 === 0 ? null : `10000000-0000-4000-8000-${String((i % 15) + 1).padStart(12, "0")}`,
          projectId: "20000000-0000-4000-8000-000000000001",
          costType: i % 4 === 0 ? "fixed_operating" : null,
          approvalStatus: "approved",
          pauseBilling: false,
          isReimbursement: false,
          isRecurring: i % 4 !== 0,
        },
        accountName: "Mercado Pago",
        clientName: i % 4 === 0 ? null : `Cliente Loja ${i + 1}`,
        projectName: i % 3 === 0 ? "SHARK" : "PDV",
      },
      "2026-12-17",
    ),
  );

  const mock100Tool: McpToolDefinition = {
    name: "lancamentos_listar",
    module: "financeiro",
    description: "Mock 100 lancamentos",
    requiredScope: "financeiro:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: { por_pagina: { type: "integer", minimum: 1, maximum: 100 } },
    },
    async execute() {
      return {
        itens: sample100Txs,
        paginacao: { pagina: 1, por_pagina: 100, total: 151, paginas: 2 },
        totais_filtro: {
          entradas: formatMod.moneyFields(1500000),
          saidas: formatMod.moneyFields(450000),
          saldo: formatMod.moneyFields(1050000),
        },
      };
    },
  };

  const mockHugeTool: McpToolDefinition = {
    name: "payload_gigante_probe",
    module: "financeiro",
    description: "Gera resposta acima do teto seguro",
    requiredScope: "financeiro:ler",
    isWrite: false,
    inputSchema: { type: "object", properties: {} },
    async execute() {
      return { blob: "X".repeat(80_000) };
    },
  };

  const app = express();
  app.use(express.json());
  app.use(
    "/api/mcp",
    serverMod.createMcpRouter({
      tools: [mock100Tool, mockHugeTool, ...serverMod.ALL_MCP_TOOLS.filter((t) => t.name !== "lancamentos_listar")],
      auditStore: audit.store,
      idempotencyStore: idem,
      maxResponseBytes: 64 * 1024,
    }),
  );

  const srv = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const port = (srv.address() as any).port as number;

  try {
    // 1) 100 lançamentos SEM gzip
    const resRaw = await httpPostRaw(
      port,
      "/api/mcp",
      { jsonrpc: "2.0", id: 101, method: "tools/call", params: { name: "lancamentos_listar", arguments: { por_pagina: 100 } } },
      { Authorization: `Bearer ${token}`, "Accept-Encoding": "identity" },
    );
    assert.equal(resRaw.status, 200);
    assert.equal(Number(resRaw.headers["content-length"]), resRaw.rawBody.length, "Content-Length deve bater exatamente com bytes entregues");
    assert.equal(resRaw.headers["content-encoding"], undefined);
    assert.ok(resRaw.rawBody.length < 50_000, `100 lançamentos compactados devem ficar abaixo de 50KB (atual: ${resRaw.rawBody.length} bytes)`);

    const rpcRaw = JSON.parse(resRaw.rawBody.toString("utf8"));
    assert.equal(rpcRaw.result.isError, false);
    assert.equal(rpcRaw.result.structuredContent, undefined, "HTTP não deve duplicar structuredContent junto com content[0].text");
    assert.ok(!rpcRaw.result.content[0].text.includes("\n  "), "content[0].text deve ser JSON compacto sem indentação pretty-print");
    const parsed100 = JSON.parse(rpcRaw.result.content[0].text);
    assert.equal(parsed100.itens.length, 100, "Todos os 100 lançamentos devem chegar íntegros");
    assert.equal(parsed100.itens[99].id, "00000000-0000-4000-8000-000000000100");

    // 2) 100 lançamentos COM gzip
    const resGz = await httpPostRaw(
      port,
      "/api/mcp",
      { jsonrpc: "2.0", id: 102, method: "tools/call", params: { name: "lancamentos_listar", arguments: { por_pagina: 100 } } },
      { Authorization: `Bearer ${token}`, "Accept-Encoding": "gzip" },
    );
    assert.equal(resGz.status, 200);
    assert.equal(resGz.headers["content-encoding"], "gzip");
    assert.equal(Number(resGz.headers["content-length"]), resGz.rawBody.length, "Content-Length gzip deve bater com bytes comprimidos");
    assert.ok(resGz.rawBody.length < 10_000, `100 lançamentos gzip devem ficar abaixo de 10KB (atual: ${resGz.rawBody.length} bytes)`);
    const decodedGz = JSON.parse(gunzipSync(resGz.rawBody).toString("utf8"));
    assert.equal(JSON.parse(decodedGz.result.content[0].text).itens.length, 100);

    // 3) Resposta acima do limite nunca trunca silenciosamente — retorna erro explícito íntegro
    const resHuge = await httpPostRaw(
      port,
      "/api/mcp",
      { jsonrpc: "2.0", id: 103, method: "tools/call", params: { name: "payload_gigante_probe", arguments: {} } },
      { Authorization: `Bearer ${token}`, "Accept-Encoding": "identity" },
    );
    assert.equal(resHuge.status, 200);
    assert.equal(Number(resHuge.headers["content-length"]), resHuge.rawBody.length);
    const parsedHuge = JSON.parse(resHuge.rawBody.toString("utf8"));
    assert.equal(parsedHuge.result.isError, true);
    const hugeErr = JSON.parse(parsedHuge.result.content[0].text);
    assert.equal(hugeErr.erro.codigo, "resposta_muito_grande");
    assert.ok(hugeErr.erro.detalhes.tamanho_bytes > 64 * 1024);

    // 4) tools/list completo com TODAS as 111+ tools continua abaixo de 50KB bruto e < 12KB gzip
    const resTools = await httpPostRaw(
      port,
      "/api/mcp",
      { jsonrpc: "2.0", id: 104, method: "tools/list", params: {} },
      { Authorization: `Bearer ${token}`, "Accept-Encoding": "identity" },
    );
    assert.equal(resTools.status, 200);
    assert.equal(Number(resTools.headers["content-length"]), resTools.rawBody.length);
    const toolsRpc = JSON.parse(resTools.rawBody.toString("utf8"));
    const toolNames: string[] = toolsRpc.result.tools.map((t: any) => t.name);
    assert.ok(toolNames.includes("lancamento_abonar"));
    assert.ok(toolNames.includes("indicacao_aplicar_abono"));
    assert.ok(toolNames.includes("contas_listar"));
    assert.ok(toolNames.includes("conta_obter"));
    assert.ok(resTools.rawBody.length < 50_000, `tools/list (${toolNames.length} tools) deve ser < 50KB bruto (atual: ${resTools.rawBody.length})`);
  } finally {
    if (prevEnv === undefined) delete process.env.MCP_API_KEYS;
    else process.env.MCP_API_KEYS = prevEnv;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});
