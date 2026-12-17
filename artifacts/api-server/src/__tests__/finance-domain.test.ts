import test from "node:test";
import assert from "node:assert/strict";
import {
  FinanceDomainError,
  buildRecurringSaleSchedule,
  calculateMonthlyDre,
  calculateProductProfitability,
  computeOverdueInfo,
  detectFinancialInconsistencies,
  formatDateISO,
  formatTimestampSaoPaulo,
  moneyFields,
  normalizeCostTypeToDb,
  normalizePaymentMethodToDb,
  paginateList,
  parseIsoDateToNoonUtc,
  parseMoneyToCents,
} from "../services/finance-format";

test("dinheiro: moneyFields retorna decimal 2 casas e valor_centavos inteiro sem erro de float", () => {
  assert.deepEqual(moneyFields(30000), { valor: 300, valor_centavos: 30000 });
  assert.deepEqual(moneyFields(216144), { valor: 2161.44, valor_centavos: 216144 });
  assert.equal(parseMoneyToCents({ valor: "2.161,44" }), 216144);
  assert.equal(parseMoneyToCents({ valor: 189.21 }), 18921);
  assert.equal(parseMoneyToCents({ valor_centavos: 10900 }), 10900);
});

test("datas: formatDateISO preserva YYYY-MM-DD sem deriva e formatTimestampSaoPaulo usa fuso America/Sao_Paulo", () => {
  const dt = parseIsoDateToNoonUtc("2026-12-22");
  assert.equal(formatDateISO(dt), "2026-12-22");
  const spTs = formatTimestampSaoPaulo("2026-12-16T21:49:01.000Z");
  assert.ok(spTs?.startsWith("2026-12-16T18:49:01"), `timestamp esperado -03:00, obtido: ${spTs}`);
  assert.ok(spTs?.endsWith("-03:00"));
});

test("enums: receitas SEMPRE recebem costType = null (corrige erro NOT NULL caso RONI)", () => {
  assert.equal(normalizeCostTypeToDb("operacional_fixa", "inflow"), null);
  assert.equal(normalizeCostTypeToDb(undefined, "inflow"), null);
  assert.equal(normalizeCostTypeToDb("marketing", "outflow"), "marketing");
  assert.equal(normalizeCostTypeToDb("cpv", "outflow"), "direct_cogs");
  assert.equal(normalizeCostTypeToDb("pro_labore_dividendos", "outflow"), "partner_withdrawal");
  assert.equal(normalizeCostTypeToDb("impostos_taxas", "outflow"), "tax");
  assert.equal(normalizePaymentMethodToDb("cartao"), "credit_card");
  assert.equal(normalizePaymentMethodToDb("transferencia"), "bank_transfer");
  assert.equal(normalizePaymentMethodToDb("dinheiro"), "cash");
});

test("atraso: computeOverdueInfo separa vencidas, vencendo hoje e liquidadas", () => {
  const today = "2026-12-16";
  const overdue = computeOverdueInfo({ status: "pending", dueDate: "2026-12-10T12:00:00.000Z" }, today);
  assert.equal(overdue.atrasado, true);
  assert.equal(overdue.dias_atraso, 6);
  assert.equal(overdue.computedStatus, "overdue");

  const dueToday = computeOverdueInfo({ status: "pending", dueDate: "2026-12-16T12:00:00.000Z" }, today);
  assert.equal(dueToday.atrasado, false);
  assert.equal(dueToday.computedStatus, "pending");

  const paid = computeOverdueInfo({ status: "paid", dueDate: "2026-11-01T12:00:00.000Z" }, today);
  assert.equal(paid.atrasado, false);
  assert.equal(paid.computedStatus, "paid");
});

test("DRE mensal: subtrai DAS provisionado, marketing, investimentos, CPV e pró-labore no regime de caixa", () => {
  const dre = calculateMonthlyDre({
    year: 2026,
    month: 12,
    taxRatePercent: 600, // 6%
    regime: "caixa",
    projects: [{ id: "p-pdv", name: "PDV", color: "#3B82F6" }],
    transactions: [
      // Receita liquidada em dez/2026: R$ 10.000,00
      { id: "1", type: "inflow", status: "paid", description: "Mensalidades", amount: 1000000, dueDate: "2026-12-10", paidAt: "2026-12-12T15:00:00Z", revenueType: "recurring" },
      // CPV: R$ 1.000,00
      { id: "2", type: "outflow", status: "paid", description: "Cloud", amount: 100000, dueDate: "2026-12-05", paidAt: "2026-12-05T15:00:00Z", costType: "direct_cogs", projectId: "p-pdv" },
      // Fixa: R$ 500,00
      { id: "3", type: "outflow", status: "paid", description: "Hostinger", amount: 50000, dueDate: "2026-12-09", paidAt: "2026-12-09T15:00:00Z", costType: "fixed_operating" },
      // Marketing: R$ 400,00
      { id: "4", type: "outflow", status: "paid", description: "Meta Ads", amount: 40000, dueDate: "2026-12-10", paidAt: "2026-12-10T15:00:00Z", costType: "marketing" },
      // Investimento: R$ 300,00
      { id: "5", type: "outflow", status: "paid", description: "Equipamento", amount: 30000, dueDate: "2026-12-11", paidAt: "2026-12-11T15:00:00Z", costType: "investment" },
      // Pró-labore: R$ 2.000,00
      { id: "6", type: "outflow", status: "paid", description: "Retirada", amount: 200000, dueDate: "2026-12-15", paidAt: "2026-12-15T15:00:00Z", costType: "partner_withdrawal" },
      // Soft-deleted (deve ser ignorado!)
      { id: "7", type: "inflow", status: "paid", description: "Deletada", amount: 999900, dueDate: "2026-12-15", paidAt: "2026-12-15T15:00:00Z", deletedAt: "2026-12-16T10:00:00Z" },
    ],
  });

  // Receita bruta: 10.000; DAS 6%: 600; Receita líquida: 9.400; CPV: 1.000 -> Lucro bruto: 8.400
  // Operacionais (500 + 400 + 300 = 1.200) + Pró-labore (2.000) -> Lucro líquido: 5.200 (520000 centavos)
  assert.equal(dre.grossRevenue, 1000000);
  assert.equal(dre.taxDeductions, 60000);
  assert.equal(dre.netRevenue, 940000);
  assert.equal(dre.grossProfit, 840000);
  assert.equal(dre.marketingExpenses, 40000);
  assert.equal(dre.investments, 30000);
  assert.equal(dre.netProfit, 520000);
});

test("rentabilidade por produto: separa escopo mensal de acumulado e usa fallback de client.projectId", () => {
  const projects = [{ id: "p-shark", name: "SHARK", color: "#8B5CF6" }];
  const clients = [{ id: "c1", projectId: "p-shark", status: "active" }];
  const transactions = [
    { id: "t1", type: "inflow" as const, status: "paid" as const, description: "Nov", amount: 25000, dueDate: "2026-11-10", paidAt: "2026-11-10T15:00:00Z", clientId: "c1", projectId: null },
    { id: "t2", type: "inflow" as const, status: "paid" as const, description: "Dez", amount: 30000, dueDate: "2026-12-10", paidAt: "2026-12-10T15:00:00Z", clientId: "c1", projectId: null },
  ];

  const decOnly = calculateProductProfitability({ transactions, projects, clients, month: 12, year: 2026 });
  assert.equal(decOnly.scope, "monthly");
  assert.equal(decOnly.profitability[0].revenue, 30000);
  assert.equal(decOnly.profitability[0].activeClientsCount, 1);

  const accumulated = calculateProductProfitability({ transactions, projects, clients });
  assert.equal(accumulated.scope, "accumulated");
  assert.equal(accumulated.profitability[0].revenue, 55000);
});

test("venda recorrente gera exatamente duracao_meses mensalidades nas datas certas (com clamp de fim de mês)", () => {
  const schedule = buildRecurringSaleSchedule({
    dataInicio: parseIsoDateToNoonUtc("2026-12-31"),
    diaVencimento: 31,
    duracaoMeses: 6,
    valorMensalidadeCents: 25000,
  });

  assert.equal(schedule.length, 6);
  assert.deepEqual(
    schedule.map((s) => formatDateISO(s.vencimento)),
    ["2026-12-31", "2027-01-31", "2027-02-28", "2027-03-31", "2027-04-30", "2027-05-31"],
  );
  assert.ok(schedule.every((s) => s.valor_centavos === 25000));
});

test("diagnóstico aponta: mensalidades pendentes em sequência, baixa fora de ordem, conta não cadastrada, receita com costType e cliente sem CPF/CNPJ", () => {
  const issues = detectFinancialInconsistencies({
    todayISO: "2026-12-16",
    accounts: [{ id: "acc-mp", name: "Mercado Pago", isActive: true }],
    clients: [{ id: "cli-roni", name: "RONI", document: null, status: "active" }],
    sales: [{ id: "sale-1", clientId: "cli-roni", title: "RONI — PDV", status: "active" }],
    saleItems: [{ id: "item-1", saleId: "sale-1", kind: "subscription", status: "active", label: "Mensalidade" }],
    transactions: [
      // 2 mensalidades vencidas em sequência do cliente RONI + sem conta ("Conta Geral") + receita com fixed_operating
      {
        id: "tx-nov",
        type: "inflow",
        status: "pending",
        description: "RONI 11/2026",
        amount: 30000,
        dueDate: "2026-11-10",
        accountId: null,
        costType: "fixed_operating",
        clientId: "cli-roni",
        saleId: "sale-1",
        saleItemId: "item-1",
      },
      {
        id: "tx-dez",
        type: "inflow",
        status: "pending",
        description: "RONI 12/2026",
        amount: 30000,
        dueDate: "2026-12-10",
        accountId: null,
        costType: null,
        clientId: "cli-roni",
        saleId: "sale-1",
        saleItemId: "item-1",
      },
      // Parcela futura 02/2027 liquidada fora de ordem!
      {
        id: "tx-fev-2027",
        type: "inflow",
        status: "paid",
        description: "RONI 02/2027",
        amount: 30000,
        dueDate: "2027-02-10",
        paidAt: "2026-11-22T15:00:00Z",
        accountId: "acc-mp",
        costType: null,
        clientId: "cli-roni",
        saleId: "sale-1",
        saleItemId: "item-1",
      },
      // Hostinger 48/48 liquidada fora de ordem com 2/48 pendente
      {
        id: "host-2",
        type: "outflow",
        status: "pending",
        description: "Hostinger (2/48)",
        amount: 10900,
        dueDate: "2026-11-09",
        accountId: "acc-mp",
        installmentNumber: 2,
        installmentsTotal: 48,
        installmentGroupId: "grp-host",
      },
      {
        id: "host-48",
        type: "outflow",
        status: "paid",
        description: "Hostinger (48/48)",
        amount: 10900,
        dueDate: "2030-09-09",
        paidAt: "2026-10-09T15:00:00Z",
        accountId: "acc-mp",
        installmentNumber: 48,
        installmentsTotal: 48,
        installmentGroupId: "grp-host",
      },
    ],
  });

  const types = new Set(issues.map((i) => i.tipo));
  assert.ok(types.has("mensalidades_pendentes_em_sequencia"));
  assert.ok(types.has("baixa_fora_de_ordem"));
  assert.ok(types.has("lancamentos_conta_nao_cadastrada"));
  assert.ok(types.has("receitas_com_tipo_custo_despesa"));
  assert.ok(types.has("clientes_sem_documento"));

  const outOfOrder = issues.find((i) => i.tipo === "baixa_fora_de_ordem")!;
  assert.ok(outOfOrder.ids.includes("tx-fev-2027"));
  assert.ok(outOfOrder.ids.includes("host-48"));
});

test("paginação limita por_pagina em 100 e calcula total e páginas corretamente", () => {
  const arr = Array.from({ length: 250 }, (_, i) => i + 1);
  const page = paginateList(arr, 2, 500);
  assert.equal(page.paginacao.por_pagina, 100);
  assert.equal(page.paginacao.total, 250);
  assert.equal(page.paginacao.paginas, 3);
  assert.equal(page.itens.length, 100);
  assert.equal(page.itens[0], 101);
});

test("FinanceDomainError emite formato estruturado exigido pela spec", () => {
  const err = new FinanceDomainError("conflito_estado", "Já liquidado", { id: "abc" });
  assert.deepEqual(err.toStructuredError(), {
    erro: {
      codigo: "conflito_estado",
      mensagem: "Já liquidado",
      detalhes: { id: "abc" },
    },
  });
});
