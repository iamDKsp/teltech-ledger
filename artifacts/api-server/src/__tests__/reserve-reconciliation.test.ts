import test from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import {
  calculateActiveMrr,
  calculateMonthlyDre,
  calculateProductProfitability,
  calculateReceivablesForecast,
  calculateReserveSummary,
  isNonOperationalTransaction,
  type TxForCalculation,
} from "../services/finance-format";
import { ALL_MCP_SCOPES, type McpPrincipal } from "../mcp/types";

process.env.DATABASE_URL ??= "postgresql://unit:test@127.0.0.1:5432/unit_test";

async function loadModules() {
  const [server, helpers, reserveDomain] = await Promise.all([
    import("../mcp/server"),
    import("../mcp/helpers"),
    import("../services/reserve-reconciliation-domain"),
  ]);
  return { ...server, ...helpers, ...reserveDomain };
}

test("Aceitação 1: Configurar meta de R$ 10.000 com valor atual de R$ 907,63 mostra 9,08% da meta, R$ 9.092,37 faltando e não conta a reserva duas vezes", () => {
  const summary = calculateReserveSummary({
    totalCashCents: 90763,
    reserveTargetCents: 1_000_000,
    reserveCurrentCents: 90763,
    configured: true,
    linkedAccount: { id: "acc-mp", nome: "Mercado Pago" },
  });

  assert.equal(summary.configurada, true);
  assert.equal(summary.meta.valor, 10000);
  assert.equal(summary.meta.valor_centavos, 1_000_000);
  assert.equal(summary.valor_atual.valor, 907.63);
  assert.equal(summary.valor_atual.valor_centavos, 90763);
  assert.equal(summary.percentual, 9.08, "907,63 / 10.000,00 deve ser exatamente 9,08%");
  assert.equal(summary.faltando.valor, 9092.37, "Deve faltar exatamente R$ 9.092,37");
  assert.equal(summary.faltando.valor_centavos, 909237);
  assert.equal(summary.abaixo_meta, true);
  assert.equal(summary.atingida, false);
  // Sem contar reserva duas vezes: saldo_total = saldo_livre + valor_em_reserva
  assert.equal(summary.saldo_total.valor_centavos, 90763);
  assert.equal(summary.valor_em_reserva.valor_centavos, 90763);
  assert.equal(summary.saldo_livre.valor_centavos, 0);
  assert.equal(summary.saldo_livre.valor_centavos + summary.valor_em_reserva.valor_centavos, summary.saldo_total.valor_centavos);
});

test("Aceitação 2: Guardar R$ 100 na reserva reduz saldo livre em R$ 100, sobe reserva em R$ 100 e NÃO muda DRE, MRR nem resultado do mês", async () => {
  const { computeReserveMovementPlan, normalizeReserveDirection } = await loadModules();

  const totalCashCents = 150_000; // R$ 1.500,00 em caixa total
  const initialReserveCents = 90763; // R$ 907,63 na reserva -> saldo livre R$ 592,37

  assert.equal(normalizeReserveDirection("guardar"), "deposit");
  assert.equal(normalizeReserveDirection("retirar"), "withdraw");

  const depositPlan = computeReserveMovementPlan({
    direction: "deposit",
    amountCents: 10_000, // R$ 100,00
    currentReserveCents: initialReserveCents,
    totalCashCents,
  });

  assert.equal(depositPlan.freeBalanceBeforeCents, 59_237);
  assert.equal(depositPlan.freeBalanceAfterCents, 49_237, "Saldo livre cai exatamente R$ 100,00");
  assert.equal(depositPlan.reserveBeforeCents, 90_763);
  assert.equal(depositPlan.reserveAfterCents, 100_763, "Reserva sobe exatamente R$ 100,00");
  assert.equal(depositPlan.totalCashCents, 150_000, "Saldo total permanece inalterado");
  assert.equal(depositPlan.warning, null);

  // Retirar R$ 50 volta para saldo livre sem virar receita; retirar mais que a reserva falha
  const withdrawPlan = computeReserveMovementPlan({
    direction: "withdraw",
    amountCents: 5_000,
    currentReserveCents: depositPlan.reserveAfterCents,
    totalCashCents,
  });
  assert.equal(withdrawPlan.reserveAfterCents, 95_763);
  assert.equal(withdrawPlan.freeBalanceAfterCents, 54_237);

  assert.throws(
    () =>
      computeReserveMovementPlan({
        direction: "withdraw",
        amountCents: 200_000,
        currentReserveCents: depositPlan.reserveAfterCents,
        totalCashCents,
      }),
    /Saldo insuficiente na reserva/i,
  );

  // Verificar que DRE e MRR são 100% idênticos antes e depois de lançamentos de transferência de reserva
  const projects = [{ id: "p-pdv", name: "PDV", color: "#8B5CF6" }];
  const operationalTxs: TxForCalculation[] = [
    {
      id: "tx-op-1",
      type: "inflow",
      status: "paid",
      description: "Mensalidade Cliente A",
      amount: 100_000,
      dueDate: "2026-12-10",
      paidAt: "2026-12-10T14:00:00Z",
      projectId: "p-pdv",
      revenueType: "recurring",
      isRecurring: true,
      referenceMonth: "2026-12",
    },
    {
      id: "tx-op-2",
      type: "outflow",
      status: "paid",
      description: "Servidor Railway",
      amount: 20_000,
      dueDate: "2026-12-12",
      paidAt: "2026-12-12T14:00:00Z",
      costType: "fixed_operating",
    },
  ];

  const reserveTransferTxs: TxForCalculation[] = [
    {
      id: "tx-res-dep",
      type: "outflow",
      status: "paid",
      description: "Transferência interna — Guardar na reserva de emergência",
      amount: 10_000,
      dueDate: "2026-12-17",
      paidAt: "2026-12-17T15:00:00Z",
      costType: null,
      entryKind: "reserve_transfer",
      excludeFromDre: true,
    },
    {
      id: "tx-res-wd",
      type: "inflow",
      status: "paid",
      description: "Transferência interna — Retirar da reserva de emergência",
      amount: 5_000,
      dueDate: "2026-12-17",
      paidAt: "2026-12-17T16:00:00Z",
      costType: null,
      entryKind: "reserve_transfer",
      excludeFromDre: true,
    },
  ];

  const dreBefore = calculateMonthlyDre({ transactions: operationalTxs, projects, year: 2026, month: 12, taxRatePercent: 600 });
  const dreAfter = calculateMonthlyDre({
    transactions: [...operationalTxs, ...reserveTransferTxs],
    projects,
    year: 2026,
    month: 12,
    taxRatePercent: 600,
  });
  assert.deepEqual(dreAfter, dreBefore, "Movimentação de reserva NUNCA pode alterar a DRE ou resultado do mês");

  const mrrBefore = calculateActiveMrr({ clients: [], sales: [], saleItems: [], transactions: operationalTxs, periodKey: "2026-12" });
  const mrrAfter = calculateActiveMrr({
    clients: [],
    sales: [],
    saleItems: [],
    transactions: [...operationalTxs, ...reserveTransferTxs],
    periodKey: "2026-12",
  });
  assert.equal(mrrAfter.mrrCents, mrrBefore.mrrCents, "Movimentação de reserva NUNCA pode alterar o MRR");
});

test("Aceitação 3: Ajustar conta Mercado Pago de R$ 1.948,80 para R$ 907,63 registra diferença de -R$ 1.041,17 como ajuste de conciliação fora da DRE com ator e motivo", async () => {
  const { computeReconciliationPlan, formatSignedBRL, formatTransactionMcp, parseSignedMoneyToCents } = await loadModules();

  const saldoSistema = 194_880; // R$ 1.948,80
  const saldoReal = parseSignedMoneyToCents({ valor: 907.63, fieldName: "saldo_real" });
  assert.equal(saldoReal, 90_763);

  const plan = computeReconciliationPlan({
    accountBalanceCents: saldoSistema,
    realBalanceCents: saldoReal,
  });

  assert.equal(plan.precisaAjuste, true);
  assert.equal(plan.saldoAnteriorCents, 194_880);
  assert.equal(plan.saldoRealCents, 90_763);
  assert.equal(plan.diferencaCents, -104_117, "Diferença deve ser exatamente -R$ 1.041,17 (-104117 centavos)");
  assert.equal(plan.valorAbsolutoCents, 104_117);
  assert.equal(plan.tipoLancamento, "outflow");
  assert.match(formatSignedBRL(plan.diferencaCents), /-R\$\s*1\.041,17/);

  // Simular lançamento de ajuste de conciliação no extrato
  const adjustmentTx: any = {
    id: "tx-adj-mp",
    type: plan.tipoLancamento,
    status: "paid",
    description: "Ajuste de conciliação — Mercado Pago",
    amount: plan.valorAbsolutoCents,
    dueDate: new Date("2026-12-17T12:00:00Z"),
    paidAt: new Date("2026-12-17T12:00:00Z"),
    accountId: "acc-mp",
    costType: null,
    entryKind: "reconciliation_adjustment",
    excludeFromDre: true,
    actorLabel: "Tarcísio (via Muse)",
    notes: "Conciliação pós-importação histórica (saldo real no extrato Mercado Pago)",
    paymentNotes: "Ajuste de conciliação (fora da DRE): sistema R$ 1.948,80 → real R$ 907,63 (diferença -R$ 1.041,17)",
    approvalStatus: "approved",
    createdAt: new Date("2026-12-17T16:25:00Z"),
    updatedAt: new Date("2026-12-17T16:25:00Z"),
  };

  assert.equal(isNonOperationalTransaction(adjustmentTx), true);

  // Extrato MCP mostra claramente natureza, fora_da_dre, ator e motivo
  const formatted = formatTransactionMcp({ transaction: adjustmentTx, accountName: "Mercado Pago" }, "2026-12-17");
  assert.equal(formatted.natureza_lancamento, "ajuste_conciliacao");
  assert.equal(formatted.fora_da_dre, true);
  assert.equal(formatted.ator, "Tarcísio (via Muse)");
  assert.equal(formatted.observacao, "Conciliação pós-importação histórica (saldo real no extrato Mercado Pago)");
  assert.equal(formatted.valor, 1041.17);

  // DRE, rentabilidade e previsão ignoram completamente o ajuste de conciliação
  const projects = [{ id: "p-pdv", name: "PDV", color: "#8B5CF6" }];
  const baseTxs: TxForCalculation[] = [
    {
      id: "tx-real-rev",
      type: "inflow",
      status: "paid",
      description: "Receita PDV",
      amount: 50_000,
      dueDate: "2026-12-10",
      paidAt: "2026-12-10T12:00:00Z",
      projectId: "p-pdv",
      revenueType: "recurring",
      isRecurring: true,
    },
  ];
  const dreWithoutAdj = calculateMonthlyDre({ transactions: baseTxs, projects, year: 2026, month: 12, taxRatePercent: 600 });
  const dreWithAdj = calculateMonthlyDre({
    transactions: [...baseTxs, adjustmentTx],
    projects,
    year: 2026,
    month: 12,
    taxRatePercent: 600,
  });
  assert.deepEqual(dreWithAdj, dreWithoutAdj, "Ajuste de conciliação NUNCA pode entrar na DRE");

  const profWithAdj = calculateProductProfitability({
    transactions: [...baseTxs, adjustmentTx],
    projects,
    clients: [{ id: "c1", projectId: "p-pdv", status: "active" }],
    month: 12,
    year: 2026,
  });
  assert.equal(profWithAdj.profitability[0].revenue, 50_000);
  assert.equal(profWithAdj.profitability[0].cogs, 0);

  const forecastWithAdj = calculateReceivablesForecast({
    transactions: [...baseTxs, adjustmentTx],
    periodStartISO: "2026-12-01",
    periodEndISO: "2026-12-31",
    todayISO: "2026-12-17",
  });
  assert.equal(forecastWithAdj.inadimplenciaCents, 0);
});

test("Aceitação 4: Catálogo MCP expõe as 4 novas tools, valida motivo obrigatório em conta_ajustar_saldo e mantém tools/list abaixo de 50KB bruto", async () => {
  const { ALL_MCP_TOOLS, dispatchMcpRequest } = await loadModules();
  const byName = new Map(ALL_MCP_TOOLS.map((t) => [t.name, t]));

  const rObter = byName.get("reserva_obter");
  const rConfig = byName.get("reserva_configurar");
  const rMov = byName.get("reserva_movimentar");
  const cAjust = byName.get("conta_ajustar_saldo");

  assert.ok(rObter && !rObter.isWrite && rObter.requiredScope === "financeiro:ler");
  assert.ok(rConfig && rConfig.isWrite && rConfig.requiredScope === "financeiro:escrever");
  assert.ok(rMov && rMov.isWrite && rMov.requiredScope === "financeiro:escrever");
  assert.ok(cAjust && cAjust.isWrite && cAjust.requiredScope === "financeiro:escrever");

  assert.ok(rConfig.inputSchema.properties?.meta_centavos);
  assert.ok(rConfig.inputSchema.properties?.conta_id);
  assert.ok(rConfig.inputSchema.properties?.valor_atual_centavos);
  assert.ok(rConfig.inputSchema.properties?.confirmado);
  assert.ok(rConfig.inputSchema.properties?.idempotency_key);

  assert.deepEqual(rMov.inputSchema.properties?.tipo?.enum, ["guardar", "retirar"]);
  assert.ok(rMov.inputSchema.properties?.data);
  assert.ok(rMov.inputSchema.properties?.observacao);

  assert.deepEqual(cAjust.inputSchema.required, ["conta_id", "motivo"]);
  assert.ok(cAjust.inputSchema.properties?.saldo_real);
  assert.ok(cAjust.inputSchema.properties?.saldo_real_centavos);

  // Motivo obrigatório é validado antes de qualquer escrita
  const principal: McpPrincipal = {
    keyId: "key-tarcisio",
    name: "Muse Tarcísio",
    actorLabel: "Tarcísio",
    ownerName: "Tarcísio",
    ownerEmail: "tarcisio@teltech.com.br",
    workspaceId: "00000000-0000-4000-8000-000000000001",
    userId: "00000000-0000-4000-8000-000000000002",
    userRole: "ceo",
    scopes: new Set(ALL_MCP_SCOPES),
  };

  const missingReason = await dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 99,
      method: "tools/call",
      params: {
        name: "conta_ajustar_saldo",
        arguments: { conta_id: "Mercado Pago", saldo_real: 907.63, motivo: "" },
      },
    },
    principal,
  );
  assert.equal((missingReason?.result as any)?.isError, true);
  assert.equal((missingReason?.result as any)?.structuredContent?.erro?.codigo, "validacao");

  // tools/list com todas as 107 tools deve permanecer < 50KB bruto e < 12KB gzip
  const listRes = await dispatchMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, principal);
  const toolsList = (listRes?.result as any)?.tools ?? [];
  assert.ok(toolsList.length >= 107, `Esperava >= 107 tools, obteve ${toolsList.length}`);
  const rawJson = JSON.stringify(listRes);
  const rawBytes = Buffer.byteLength(rawJson, "utf8");
  const gzipBytes = gzipSync(Buffer.from(rawJson, "utf8")).length;
  assert.ok(rawBytes < 50_000, `tools/list raw (${rawBytes} bytes) excedeu 50KB!`);
  assert.ok(gzipBytes < 12_000, `tools/list gzip (${gzipBytes} bytes) excedeu 12KB!`);
});
