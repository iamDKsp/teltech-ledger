import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  calculateActiveMrr,
  calculateMonthlyDre,
  calculateProductProfitability,
  calculateReceivablesForecast,
  computeOverdueInfo,
  detectFinancialInconsistencies,
  isAbonadoTransaction,
  normalizeTxStatusToDb,
  txStatusToMcp,
  type TxForCalculation,
} from "../services/finance-format";
import {
  INDICACAO_STATUSES,
  buildAbonoReason,
  isAbonoConsumed,
  isQualifyingPaidFirstMonthlyFee,
  isRecurringMonthlyTransaction,
  resolveReferralReferenceDateISO,
  selectNextEligibleMonthlyChargeForAbono,
  type ReferralTxLike,
} from "../services/referrals-logic";
import { ALL_MCP_SCOPES, type McpPrincipal, type McpScope, type McpToolDefinition } from "../mcp/types";

process.env.DATABASE_URL ??= "postgresql://unit:test@127.0.0.1:5432/unit_test";

async function loadMcpModules() {
  const [server, docs, idempotency, audit, billingMonitor] = await Promise.all([
    import("../mcp/server"),
    import("../mcp/docs"),
    import("../mcp/idempotency"),
    import("../mcp/audit"),
    import("../services/whatsapp-billing-monitor"),
  ]);
  return { ...server, ...docs, ...idempotency, ...audit, ...billingMonitor };
}

function makePrincipal(scopes: readonly McpScope[]): McpPrincipal {
  return {
    keyId: "ref-test-key",
    name: "Referrals Test",
    actorLabel: "referrals-test",
    workspaceId: "00000000-0000-4000-8000-000000000001",
    userId: "00000000-0000-4000-8000-000000000002",
    userRole: "ceo",
    scopes: new Set(scopes),
  };
}

// ─── In-Memory State Machine Harness for End-to-End Acceptance Verification ──
// Mirrors the exact rules in referrals-domain.ts using the real pure rules from
// referrals-logic.ts, finance-format.ts and whatsapp-billing-monitor.ts.

interface SimClient {
  id: string;
  name: string;
  status: "active" | "inactive";
  whatsappOptIn: boolean;
  indicadoPorClienteId: string | null;
}

interface SimSale {
  id: string;
  clientId: string;
  status: "active" | "cancelled";
  monthlyAmountCents: number;
}

interface SimTx extends ReferralTxLike, TxForCalculation {
  id: string;
  clientId: string;
  saleId: string | null;
  saleItemId: string | null;
  type: "inflow" | "outflow";
  status: "pending" | "paid" | "cancelled" | "abonado";
  abonado: boolean;
  indicacaoId: string | null;
  motivoAbono: string | null;
  abonadoEm: string | null;
  pauseBilling: boolean;
  description: string;
  amount: number;
  dueDate: string;
  paidAt: string | null;
  revenueType: "recurring" | "one_time" | null;
  isRecurring: boolean;
  referenceMonth: string | null;
  deletedAt: Date | null;
}

interface SimIndicacao {
  id: string;
  clienteIndicadorId: string;
  clienteIndicadoId: string;
  vendaIndicadoId: string | null;
  status: (typeof INDICACAO_STATUSES)[number];
  valorAbonoCentavos: number | null;
  lancamentoPrimeiroPagamentoId: string | null;
  lancamentoAbonadoId: string | null;
  primeiroPagamentoEm: string | null;
  abonoAplicadoEm: string | null;
  motivoCancelamento: string | null;
}

class ReferralLedgerHarness {
  readonly workspaceId = "ws-test-1";
  clients = new Map<string, SimClient>();
  sales = new Map<string, SimSale>();
  transactions = new Map<string, SimTx>();
  indicacoes = new Map<string, SimIndicacao>();
  auditLog: Array<{ action: string; entityId: string }> = [];

  addClient(input: { id: string; name: string; indicadoPorClienteId?: string | null; whatsappOptIn?: boolean }): SimClient {
    const c: SimClient = {
      id: input.id,
      name: input.name,
      status: "active",
      whatsappOptIn: input.whatsappOptIn ?? true,
      indicadoPorClienteId: input.indicadoPorClienteId ?? null,
    };
    this.clients.set(c.id, c);
    if (c.indicadoPorClienteId) {
      this.registerReferral(c.indicadoPorClienteId, c.id, null);
    }
    return c;
  }

  registerReferral(indicadorId: string, indicadoId: string, vendaId: string | null): SimIndicacao {
    assert.notEqual(indicadorId, indicadoId);
    const existing = Array.from(this.indicacoes.values()).find(
      (i) => i.clienteIndicadoId === indicadoId && i.status !== "cancelada",
    );
    if (existing) {
      if (existing.clienteIndicadorId === indicadorId && vendaId && !existing.vendaIndicadoId) {
        existing.vendaIndicadoId = vendaId;
        return existing;
      }
      throw new Error("duplicate_referral");
    }
    const ind: SimIndicacao = {
      id: `ind-${this.indicacoes.size + 1}`,
      clienteIndicadorId: indicadorId,
      clienteIndicadoId: indicadoId,
      vendaIndicadoId: vendaId,
      status: "aguardando_primeiro_pagamento",
      valorAbonoCentavos: null,
      lancamentoPrimeiroPagamentoId: null,
      lancamentoAbonadoId: null,
      primeiroPagamentoEm: null,
      abonoAplicadoEm: null,
      motivoCancelamento: null,
    };
    this.indicacoes.set(ind.id, ind);
    const cli = this.clients.get(indicadoId);
    if (cli) cli.indicadoPorClienteId = indicadorId;
    this.auditLog.push({ action: "indicacao_registrada", entityId: ind.id });
    return ind;
  }

  addRecurringSale(input: {
    id: string;
    clientId: string;
    monthlyAmountCents: number;
    dueDates: string[];
    firstMonthFree?: boolean;
    indicadoPorClienteId?: string | null;
  }): SimTx[] {
    const sale: SimSale = {
      id: input.id,
      clientId: input.clientId,
      status: "active",
      monthlyAmountCents: input.monthlyAmountCents,
    };
    this.sales.set(sale.id, sale);
    if (input.indicadoPorClienteId) {
      this.registerReferral(input.indicadoPorClienteId, input.clientId, sale.id);
    }
    const client = this.clients.get(input.clientId)!;
    const created: SimTx[] = [];
    input.dueDates.forEach((due, idx) => {
      const isFree = Boolean(input.firstMonthFree && idx === 0);
      const tx: SimTx = {
        id: `${sale.id}-m${idx + 1}`,
        clientId: input.clientId,
        saleId: sale.id,
        saleItemId: `${sale.id}-sub`,
        type: "inflow",
        status: isFree ? "abonado" : "pending",
        abonado: isFree,
        indicacaoId: null,
        motivoAbono: isFree ? "Primeiro mês grátis (cortesia de conversão)" : null,
        abonadoEm: isFree ? `${due}T12:00:00Z` : null,
        pauseBilling: isFree,
        description: `${client.name} — Mensalidade ${due.slice(5, 7)}/${due.slice(0, 4)}${isFree ? " (1º mês grátis)" : ""}`,
        amount: input.monthlyAmountCents,
        dueDate: due,
        paidAt: null,
        revenueType: "recurring",
        isRecurring: true,
        referenceMonth: due.slice(0, 7),
        deletedAt: null,
      };
      this.transactions.set(tx.id, tx);
      created.push(tx);
    });
    return created;
  }

  addFutureMonthlyCharge(clientId: string, saleId: string, dueDate: string, amount: number, refDateISO: string): SimTx {
    const client = this.clients.get(clientId)!;
    const tx: SimTx = {
      id: `${saleId}-extra-${dueDate}`,
      clientId,
      saleId,
      saleItemId: `${saleId}-sub`,
      type: "inflow",
      status: "pending",
      abonado: false,
      indicacaoId: null,
      motivoAbono: null,
      abonadoEm: null,
      pauseBilling: false,
      description: `${client.name} — Mensalidade ${dueDate.slice(5, 7)}/${dueDate.slice(0, 4)}`,
      amount,
      dueDate,
      paidAt: null,
      revenueType: "recurring",
      isRecurring: true,
      referenceMonth: dueDate.slice(0, 7),
      deletedAt: null,
    };
    this.transactions.set(tx.id, tx);
    this.applyPendingCreditsForReferrer(clientId, refDateISO);
    return tx;
  }

  private getClientMonthlyAmount(clientId: string): number {
    return Array.from(this.sales.values())
      .filter((s) => s.clientId === clientId && s.status === "active")
      .reduce((sum, s) => sum + s.monthlyAmountCents, 0);
  }

  private tryApplyCredit(ind: SimIndicacao, refDateISO: string): SimTx | null {
    if (ind.status !== "abono_gerado") return null;
    const referrer = this.clients.get(ind.clienteIndicadorId);
    const referred = this.clients.get(ind.clienteIndicadoId);
    if (!referrer || referrer.status !== "active") return null;
    const referrerTxs = Array.from(this.transactions.values()).filter(
      (t) => t.clientId === referrer.id && t.type === "inflow" && !t.deletedAt,
    );
    const target = selectNextEligibleMonthlyChargeForAbono(referrerTxs, refDateISO);
    if (!target) return null;

    const tx = this.transactions.get(target.id)!;
    const paidISO = (ind.primeiroPagamentoEm ?? refDateISO).slice(0, 10);
    tx.status = "abonado";
    tx.abonado = true;
    tx.indicacaoId = ind.id;
    tx.motivoAbono = buildAbonoReason({ referredClientName: referred?.name ?? "Indicado", paidAtISO: paidISO });
    tx.abonadoEm = `${refDateISO}T12:00:00Z`;
    tx.pauseBilling = true;

    ind.status = "abono_aplicado";
    ind.lancamentoAbonadoId = tx.id;
    ind.abonoAplicadoEm = `${refDateISO}T12:00:00Z`;
    if (!ind.valorAbonoCentavos || ind.valorAbonoCentavos <= 0) {
      ind.valorAbonoCentavos = tx.amount;
    }
    this.auditLog.push({ action: "abono_aplicado", entityId: ind.id });
    return tx;
  }

  applyPendingCreditsForReferrer(referrerId: string, refDateISO: string): SimTx[] {
    const applied: SimTx[] = [];
    for (const ind of this.indicacoes.values()) {
      if (ind.clienteIndicadorId === referrerId && ind.status === "abono_gerado") {
        const res = this.tryApplyCredit(ind, refDateISO);
        if (res) applied.push(res);
      }
    }
    return applied;
  }

  settle(txId: string, paidAtISO: string, todayISO = paidAtISO): { tx: SimTx; abonadoTx: SimTx | null; indicacao: SimIndicacao | null } {
    const tx = this.transactions.get(txId)!;
    if (isAbonadoTransaction(tx)) {
      throw new Error("cannot_settle_abonado");
    }
    if (tx.status === "paid") throw new Error("already_paid");
    tx.status = "paid";
    tx.paidAt = `${paidAtISO}T15:00:00Z`;

    if (!isQualifyingPaidFirstMonthlyFee(tx)) {
      return { tx, abonadoTx: null, indicacao: null };
    }

    const waiting = Array.from(this.indicacoes.values()).find(
      (i) => i.clienteIndicadoId === tx.clientId && i.status === "aguardando_primeiro_pagamento",
    );
    if (!waiting) return { tx, abonadoTx: null, indicacao: null };

    const referrer = this.clients.get(waiting.clienteIndicadorId);
    if (!referrer || referrer.status !== "active") {
      waiting.status = "cancelada";
      waiting.motivoCancelamento = "Cliente indicador cancelou/inativou antes da geração do abono";
      return { tx, abonadoTx: null, indicacao: waiting };
    }

    const refDateISO = resolveReferralReferenceDateISO(todayISO, paidAtISO);
    waiting.status = "abono_gerado";
    waiting.valorAbonoCentavos = this.getClientMonthlyAmount(referrer.id);
    waiting.primeiroPagamentoEm = tx.paidAt;
    waiting.lancamentoPrimeiroPagamentoId = tx.id;
    this.auditLog.push({ action: "abono_gerado", entityId: waiting.id });

    const abonadoTx = this.tryApplyCredit(waiting, refDateISO);
    return { tx, abonadoTx, indicacao: waiting };
  }

  revertSettlement(txId: string, refDateISO: string): { undone: boolean; indicacao: SimIndicacao | null } {
    const tx = this.transactions.get(txId)!;
    assert.equal(tx.status, "paid");
    tx.status = "pending";
    tx.paidAt = null;

    const ind = Array.from(this.indicacoes.values()).find(
      (i) => i.lancamentoPrimeiroPagamentoId === tx.id && (i.status === "abono_gerado" || i.status === "abono_aplicado"),
    );
    if (!ind) return { undone: false, indicacao: null };

    if (ind.status === "abono_aplicado" && ind.lancamentoAbonadoId) {
      const abonadoTx = this.transactions.get(ind.lancamentoAbonadoId) ?? null;
      if (isAbonoConsumed(abonadoTx, refDateISO)) {
        return { undone: false, indicacao: ind };
      }
      if (abonadoTx) {
        abonadoTx.status = "pending";
        abonadoTx.abonado = false;
        abonadoTx.indicacaoId = null;
        abonadoTx.motivoAbono = null;
        abonadoTx.abonadoEm = null;
        abonadoTx.pauseBilling = false;
      }
    }

    ind.status = "aguardando_primeiro_pagamento";
    ind.valorAbonoCentavos = null;
    ind.lancamentoAbonadoId = null;
    ind.abonoAplicadoEm = null;
    ind.primeiroPagamentoEm = null;
    ind.lancamentoPrimeiroPagamentoId = null;
    this.auditLog.push({ action: "abono_desfeito_reversao_pagamento", entityId: ind.id });
    return { undone: true, indicacao: ind };
  }

  cancelClient(clientId: string, refDateISO: string, reason = "Cancelamento solicitado") {
    const client = this.clients.get(clientId)!;
    client.status = "inactive";
    client.whatsappOptIn = false;

    for (const sale of this.sales.values()) {
      if (sale.clientId === clientId && sale.status !== "cancelled") {
        sale.status = "cancelled";
      }
    }

    let cancelledFutureCount = 0;
    for (const tx of this.transactions.values()) {
      if (tx.clientId === clientId && tx.type === "inflow" && tx.status === "pending" && !tx.abonado && tx.dueDate >= refDateISO) {
        tx.status = "cancelled";
        tx.pauseBilling = true;
        cancelledFutureCount += 1;
      }
    }

    let cancelledCredits = 0;
    for (const ind of this.indicacoes.values()) {
      if (ind.clienteIndicadorId === clientId && ind.status !== "cancelada") {
        if (ind.status === "aguardando_primeiro_pagamento" || ind.status === "abono_gerado") {
          ind.status = "cancelada";
          ind.motivoCancelamento = `Cliente indicador cancelou antes de usar o abono (${reason})`;
          cancelledCredits += 1;
        } else if (ind.status === "abono_aplicado" && ind.lancamentoAbonadoId) {
          const abonadoTx = this.transactions.get(ind.lancamentoAbonadoId) ?? null;
          if (!isAbonoConsumed(abonadoTx, refDateISO)) {
            if (abonadoTx) {
              abonadoTx.status = "cancelled";
              abonadoTx.abonado = false;
              abonadoTx.motivoAbono = null;
              abonadoTx.abonadoEm = null;
              abonadoTx.pauseBilling = true;
              cancelledFutureCount += 1;
            }
            ind.status = "cancelada";
            ind.motivoCancelamento = `Cliente indicador cancelou antes de usar o abono (${reason})`;
            cancelledCredits += 1;
          }
        }
      }
    }

    let cancelledReferred = 0;
    for (const ind of this.indicacoes.values()) {
      if (ind.clienteIndicadoId === clientId && ind.status === "aguardando_primeiro_pagamento") {
        ind.status = "cancelada";
        ind.motivoCancelamento = `Cliente indicado cancelou antes de pagar a primeira mensalidade (${reason})`;
        cancelledReferred += 1;
      }
    }

    return { cancelledFutureCount, cancelledCredits, cancelledReferred };
  }

  activeMrrCents(periodKey = "2026-12"): number {
    const clients = Array.from(this.clients.values()).map((c) => ({ id: c.id, status: c.status }));
    const sales = Array.from(this.sales.values()).map((s) => ({ id: s.id, clientId: s.clientId, status: s.status }));
    const subItems = Array.from(this.sales.values()).map((s) => ({
      id: `${s.id}-sub`,
      saleId: s.id,
      kind: "subscription",
      status: s.status,
      fixedAmount: s.monthlyAmountCents,
      billingSource: "ledger",
    }));
    const res = calculateActiveMrr({
      clients,
      sales,
      saleItems: subItems,
      saleModules: [],
      transactions: Array.from(this.transactions.values()),
      periodKey,
    });
    return res.mrrCents;
  }
}

// ─── Acceptance Tests 1 through 7 ─────────────────────────────────────────────

test("Aceitação 1 & 2: A indica B com 1º mês grátis -> zero abono no mês grátis; quando B paga a 1ª mensalidade real, a PRÓXIMA mensalidade de A (nunca a atual ou atrasada) é abonada, fora da régua WhatsApp e fora da inadimplência", async () => {
  const { evaluateBillingEligibility } = await loadMcpModules();
  const h = new ReferralLedgerHarness();
  const clientA = h.addClient({ id: "cli-A", name: "Cliente A" });
  const aTxs = h.addRecurringSale({
    id: "sale-A",
    clientId: clientA.id,
    monthlyAmountCents: 50000, // R$ 500,00
    dueDates: ["2026-10-10", "2026-11-10", "2026-12-10", "2027-01-10"],
  });
  // A tem outubro atrasada (pendente vencida) e novembro como mensalidade atual a vencer em 2026-11-10
  // Hoje = 2026-11-05
  const clientB = h.addClient({ id: "cli-B", name: "Cliente B", indicadoPorClienteId: clientA.id });
  const bTxs = h.addRecurringSale({
    id: "sale-B",
    clientId: clientB.id,
    monthlyAmountCents: 30000, // R$ 300,00
    dueDates: ["2026-11-05", "2026-12-05", "2027-01-05"],
    firstMonthFree: true,
  });

  // 1) Primeiro mês grátis de B NÃO gera abono e NÃO pode ser baixado como receita
  const bFreeMonth = bTxs[0];
  assert.equal(bFreeMonth.status, "abonado");
  assert.equal(bFreeMonth.abonado, true);
  assert.equal(bFreeMonth.pauseBilling, true);
  assert.equal(isQualifyingPaidFirstMonthlyFee(bFreeMonth), false);
  assert.throws(() => h.settle(bFreeMonth.id, "2026-11-05"), /cannot_settle_abonado/);

  const ind = Array.from(h.indicacoes.values())[0];
  assert.equal(ind.status, "aguardando_primeiro_pagamento");
  assert.equal(ind.valorAbonoCentavos, null);
  assert.equal(aTxs.filter((t) => t.abonado).length, 0);

  // 2) B paga a 1ª mensalidade real (dezembro/2026) em 2026-12-05 (hoje = 2026-12-05)
  // Em 2026-12-05:
  //   - A 2026-10-10 = atrasada (NÃO pode abonar)
  //   - A 2026-11-10 = atrasada (NÃO pode abonar)
  //   - A 2026-12-10 = mensalidade atual do mês 2026-12 que está para vencer (NÃO pode abonar!)
  //   - A 2027-01-10 = PRÓXIMA mensalidade de A -> DEVE ser abonada!
  const outcome = h.settle(bTxs[1].id, "2026-12-05", "2026-12-05");
  assert.equal(outcome.indicacao?.status, "abono_aplicado");
  assert.equal(outcome.indicacao?.valorAbonoCentavos, 50000, "Valor do abono deve ser a mensalidade de A (R$ 500,00)");
  assert.equal(outcome.abonadoTx?.id, aTxs[3].id, "Deve abonar 2027-01-10 (próxima mensalidade), nunca 2026-12-10 (atual) nem atrasadas");

  // Confirmar que atrasadas e atual de A permaneceram pendentes
  assert.equal(aTxs[0].status, "pending");
  assert.equal(aTxs[1].status, "pending");
  assert.equal(aTxs[2].status, "pending");

  // Confirmar status, motivo, fora da régua WhatsApp e fora da inadimplência
  const abonadoTx = aTxs[3];
  assert.equal(abonadoTx.status, "abonado");
  assert.equal(abonadoTx.abonado, true);
  assert.equal(abonadoTx.indicacaoId, ind.id);
  assert.equal(abonadoTx.pauseBilling, true);
  assert.ok(abonadoTx.motivoAbono?.includes("Cliente B"), "Motivo deve citar qual cliente gerou a indicação");
  assert.ok(abonadoTx.motivoAbono?.includes("05/12/2026"), "Motivo deve citar quando o indicado pagou");

  // Mesmo após passar a data de vencimento (ex.: 2027-02-01), abonado NUNCA é inadimplente
  const overdueAfterDue = computeOverdueInfo(abonadoTx, "2027-02-01");
  assert.equal(overdueAfterDue.atrasado, false);
  assert.equal(overdueAfterDue.dias_atraso, 0);
  assert.equal(overdueAfterDue.computedStatus, "abonado");

  // Régua WhatsApp bloqueia lançamento abonado
  const waAuto = evaluateBillingEligibility({
    transaction: abonadoTx,
    client: { status: clientA.status, whatsappOptIn: clientA.whatsappOptIn, workspaceId: h.workspaceId },
    workspaceId: h.workspaceId,
    settings: { autoBillingEnabled: true },
    origin: "regua_automatica",
    hasActiveDuplicate: false,
  });
  assert.equal(waAuto.allowed, false);
  if (!waAuto.allowed) assert.equal(waAuto.reason, "lancamento_abonado");
});

test("Aceitação 3: B paga normalmente desde o início -> abono nasce no 1º pagamento e cai na próxima mensalidade de A (e setup pontual não dispara abono)", () => {
  const h = new ReferralLedgerHarness();
  const clientA = h.addClient({ id: "cli-A", name: "Indicador A" });
  const aTxs = h.addRecurringSale({
    id: "sale-A",
    clientId: clientA.id,
    monthlyAmountCents: 40000, // R$ 400
    dueDates: ["2026-12-15", "2027-01-15", "2027-02-15"],
  });

  const clientB = h.addClient({ id: "cli-B", name: "Indicado B", indicadoPorClienteId: clientA.id });
  // Setup pontual de B NÃO deve disparar abono
  const setupTx: SimTx = {
    id: "sale-B-setup",
    clientId: clientB.id,
    saleId: "sale-B",
    saleItemId: "sale-B-entry",
    type: "inflow",
    status: "pending",
    abonado: false,
    indicacaoId: null,
    motivoAbono: null,
    abonadoEm: null,
    pauseBilling: false,
    description: "Indicado B — Setup / Entrada",
    amount: 100000,
    dueDate: "2026-12-02",
    paidAt: null,
    revenueType: "one_time",
    isRecurring: false,
    referenceMonth: null,
    deletedAt: null,
  };
  h.transactions.set(setupTx.id, setupTx);

  const bTxs = h.addRecurringSale({
    id: "sale-B",
    clientId: clientB.id,
    monthlyAmountCents: 25000,
    dueDates: ["2026-12-05", "2027-01-05"],
    firstMonthFree: false,
  });

  // Pagar setup não gera abono
  const setupRes = h.settle(setupTx.id, "2026-12-02", "2026-12-02");
  assert.equal(setupRes.indicacao, null);
  assert.equal(Array.from(h.indicacoes.values())[0].status, "aguardando_primeiro_pagamento");

  // B paga a 1ª mensalidade (2026-12-05) -> nasce abono e cai na próxima mensalidade de A (2027-01-15), não em 2026-12-15!
  const firstMonthRes = h.settle(bTxs[0].id, "2026-12-05", "2026-12-05");
  assert.equal(firstMonthRes.indicacao?.status, "abono_aplicado");
  assert.equal(firstMonthRes.indicacao?.valorAbonoCentavos, 40000);
  assert.equal(firstMonthRes.abonadoTx?.id, aTxs[1].id);
  assert.equal(aTxs[0].status, "pending");
  assert.equal(aTxs[1].status, "abonado");

  // B paga a 2ª mensalidade -> NUNCA gera segundo abono (uma só por indicação!)
  const secondMonthRes = h.settle(bTxs[1].id, "2027-01-05", "2027-01-05");
  assert.equal(secondMonthRes.indicacao, null);
  assert.equal(aTxs[2].status, "pending");
});

test("Aceitação 4: Idempotência — reverter baixa do 1º pagamento de B desfaz abono não consumido; baixar de novo gera um único abono; abono já consumido não é desfeito nem duplicado", () => {
  const h = new ReferralLedgerHarness();
  const clientA = h.addClient({ id: "cli-A", name: "Indicador A" });
  const aTxs = h.addRecurringSale({
    id: "sale-A",
    clientId: clientA.id,
    monthlyAmountCents: 35000,
    dueDates: ["2026-12-10", "2027-01-10", "2027-02-10"],
  });
  const clientB = h.addClient({ id: "cli-B", name: "Indicado B", indicadoPorClienteId: clientA.id });
  const bTxs = h.addRecurringSale({
    id: "sale-B",
    clientId: clientB.id,
    monthlyAmountCents: 20000,
    dueDates: ["2026-12-05"],
  });

  // 1) Baixa 1ª mensalidade de B em 2026-12-05 -> abona 2027-01-10 de A
  const firstSettle = h.settle(bTxs[0].id, "2026-12-05", "2026-12-05");
  assert.equal(firstSettle.abonadoTx?.id, aTxs[1].id);
  assert.equal(aTxs[1].status, "abonado");

  // 2) Reverter baixa em 2026-12-08 (antes de 2027-01-10, ou seja, abono NÃO consumido)
  const rev = h.revertSettlement(bTxs[0].id, "2026-12-08");
  assert.equal(rev.undone, true);
  assert.equal(rev.indicacao?.status, "aguardando_primeiro_pagamento");
  assert.equal(rev.indicacao?.lancamentoAbonadoId, null);
  assert.equal(aTxs[1].status, "pending");
  assert.equal(aTxs[1].abonado, false);
  assert.equal(aTxs[1].pauseBilling, false);
  assert.equal(aTxs[1].motivoAbono, null);

  // 3) Baixar de novo em 2026-12-09 -> gera UM ÚNICO abono (não gera dois!)
  const secondSettle = h.settle(bTxs[0].id, "2026-12-09", "2026-12-09");
  assert.equal(secondSettle.indicacao?.status, "abono_aplicado");
  assert.equal(secondSettle.abonadoTx?.id, aTxs[1].id);
  assert.equal(aTxs.filter((t) => t.abonado).length, 1, "Deve existir exatamente 1 mensalidade abonada");
  assert.equal(aTxs[2].status, "pending");

  // 4) Se reverter DEPOIS que o mês abonado já foi consumido (ex.: 2027-01-20 > 2027-01-10),
  // o abono consumido não é desfeito e baixar B de novo não gera segundo abono
  const lateRev = h.revertSettlement(bTxs[0].id, "2027-01-20");
  assert.equal(lateRev.undone, false);
  assert.equal(lateRev.indicacao?.status, "abono_aplicado");
  assert.equal(aTxs[1].status, "abonado");

  const reSettleAfterConsumed = h.settle(bTxs[0].id, "2027-01-21", "2027-01-21");
  assert.equal(reSettleAfterConsumed.indicacao, null, "Não deve gerar segundo abono após consumo");
  assert.equal(aTxs.filter((t) => t.abonado).length, 1);
  assert.equal(aTxs[2].status, "pending");
});

test("Aceitação 5: A cancela antes de usar o abono -> crédito cancelado (sem gerar valor a pagar), lançamentos futuros de A cancelados, MRR cai", () => {
  // Caso 5a: Crédito guardado (abono_gerado) aguardando próxima mensalidade ainda não gerada
  const h1 = new ReferralLedgerHarness();
  const a1 = h1.addClient({ id: "cli-A1", name: "A1" });
  h1.addRecurringSale({ id: "sale-A1", clientId: a1.id, monthlyAmountCents: 60000, dueDates: ["2026-12-10"] });
  const b1 = h1.addClient({ id: "cli-B1", name: "B1", indicadoPorClienteId: a1.id });
  const b1Txs = h1.addRecurringSale({ id: "sale-B1", clientId: b1.id, monthlyAmountCents: 30000, dueDates: ["2026-12-05"] });

  assert.equal(h1.activeMrrCents(), 90000); // A1 (600) + B1 (300)

  // B1 paga em 2026-12-05, mas A1 só tem a mensalidade atual (2026-12-10) -> crédito guardado como abono_gerado
  const out1 = h1.settle(b1Txs[0].id, "2026-12-05", "2026-12-05");
  assert.equal(out1.indicacao?.status, "abono_gerado");
  assert.equal(out1.abonadoTx, null);

  // A1 cancela em 2026-12-06 antes de usar o crédito
  const cancel1 = h1.cancelClient(a1.id, "2026-12-06", "Churn");
  assert.equal(cancel1.cancelledCredits, 1);
  assert.equal(cancel1.cancelledFutureCount, 1); // 2026-12-10 cancelado
  assert.equal(Array.from(h1.indicacoes.values())[0].status, "cancelada");
  assert.equal(h1.activeMrrCents(), 30000, "MRR deve cair de R$ 900 para R$ 300");
  // Nenhum lançamento de saída (valor a pagar) foi criado
  assert.equal(Array.from(h1.transactions.values()).filter((t) => t.type === "outflow").length, 0);

  // Caso 5b: Abono já aplicado em mensalidade futura (2027-01-10) e A cancela em 2026-12-15
  const h2 = new ReferralLedgerHarness();
  const a2 = h2.addClient({ id: "cli-A2", name: "A2" });
  const a2Txs = h2.addRecurringSale({
    id: "sale-A2",
    clientId: a2.id,
    monthlyAmountCents: 50000,
    dueDates: ["2026-12-10", "2027-01-10", "2027-02-10"],
  });
  const b2 = h2.addClient({ id: "cli-B2", name: "B2", indicadoPorClienteId: a2.id });
  const b2Txs = h2.addRecurringSale({ id: "sale-B2", clientId: b2.id, monthlyAmountCents: 25000, dueDates: ["2026-12-05"] });

  h2.settle(b2Txs[0].id, "2026-12-05", "2026-12-05");
  assert.equal(a2Txs[1].status, "abonado");
  assert.equal(h2.activeMrrCents(), 75000);

  const cancel2 = h2.cancelClient(a2.id, "2026-12-15", "Encerramento");
  assert.equal(cancel2.cancelledCredits, 1);
  assert.equal(cancel2.cancelledFutureCount, 2); // 2027-01-10 (abonado futuro) + 2027-02-10 (pendente futuro)
  assert.equal(a2Txs[1].status, "cancelled");
  assert.equal(a2Txs[2].status, "cancelled");
  assert.equal(Array.from(h2.indicacoes.values())[0].status, "cancelada");
  assert.equal(h2.activeMrrCents(), 25000, "MRR deve cair para apenas B2");
  assert.equal(Array.from(h2.transactions.values()).filter((t) => t.type === "outflow").length, 0);
});

test("Aceitação 6: B cancela antes de pagar a primeira mensalidade -> nenhum abono é gerado e indicação é cancelada", () => {
  const h = new ReferralLedgerHarness();
  const a = h.addClient({ id: "cli-A", name: "A" });
  const aTxs = h.addRecurringSale({
    id: "sale-A",
    clientId: a.id,
    monthlyAmountCents: 40000,
    dueDates: ["2026-12-10", "2027-01-10"],
  });
  const b = h.addClient({ id: "cli-B", name: "B", indicadoPorClienteId: a.id });
  const bTxs = h.addRecurringSale({
    id: "sale-B",
    clientId: b.id,
    monthlyAmountCents: 30000,
    dueDates: ["2026-12-10", "2027-01-10"],
    firstMonthFree: true,
  });

  // B cancela durante o mês grátis (antes de pagar qualquer mensalidade real)
  const cancelRes = h.cancelClient(b.id, "2026-12-20", "Desistiu no mês grátis");
  assert.equal(cancelRes.cancelledReferred, 1);
  assert.equal(bTxs[1].status, "cancelled");
  assert.equal(Array.from(h.indicacoes.values())[0].status, "cancelada");
  assert.equal(Array.from(h.indicacoes.values())[0].valorAbonoCentavos, null);
  assert.equal(aTxs.filter((t) => t.abonado).length, 0, "A não recebe nenhum abono");
  assert.equal(h.activeMrrCents(), 40000, "MRR cai removendo B");
});

test("Aceitação 7: DRE, MRR, rentabilidade, diagnóstico e previsão NÃO contam mensalidade abonada como receita nem como atraso", () => {
  const todayISO = "2027-01-20";
  const projects = [{ id: "p-pdv", name: "PDV", color: "#3B82F6" }];
  const clients = [
    { id: "cli-A", projectId: "p-pdv", status: "active", name: "Cliente A", document: "111" },
    { id: "cli-B", projectId: "p-pdv", status: "active", name: "Cliente B", document: "222" },
  ];

  const txs: TxForCalculation[] = [
    // Receita paga real de B em jan/2027: R$ 300,00
    {
      id: "tx-b-paid",
      type: "inflow",
      status: "paid",
      abonado: false,
      description: "Cliente B — Mensalidade 01/2027",
      amount: 30000,
      dueDate: "2027-01-05",
      paidAt: "2027-01-05T15:00:00Z",
      clientId: "cli-B",
      projectId: "p-pdv",
      revenueType: "recurring",
      referenceMonth: "2027-01",
    },
    // Mensalidade ABONADA de A em jan/2027 (vencimento já passado em 2027-01-10!): R$ 500,00
    // NÃO deve contar como receita na DRE (caixa OU competência), NÃO deve contar como atraso, NÃO deve contar como previsão!
    {
      id: "tx-a-abonado",
      type: "inflow",
      status: "abonado",
      abonado: true,
      description: "Cliente A — Mensalidade 01/2027",
      amount: 50000,
      dueDate: "2027-01-10",
      paidAt: null,
      clientId: "cli-A",
      projectId: "p-pdv",
      revenueType: "recurring",
      referenceMonth: "2027-01",
    },
    // Mensalidade futura pendente de A em fev/2027: R$ 500,00 (entra na previsão)
    {
      id: "tx-a-future",
      type: "inflow",
      status: "pending",
      abonado: false,
      description: "Cliente A — Mensalidade 02/2027",
      amount: 50000,
      dueDate: "2027-02-10",
      paidAt: null,
      clientId: "cli-A",
      projectId: "p-pdv",
      revenueType: "recurring",
      referenceMonth: "2027-02",
    },
  ];

  // DRE Caixa
  const dreCaixa = calculateMonthlyDre({ year: 2027, month: 1, taxRatePercent: 600, regime: "caixa", transactions: txs, projects });
  assert.equal(dreCaixa.grossRevenue, 30000, "DRE caixa deve contar apenas R$ 300,00 (ignora abonado)");
  assert.equal(dreCaixa.recurringRevenue, 30000);

  // DRE Competência
  const dreComp = calculateMonthlyDre({ year: 2027, month: 1, taxRatePercent: 600, regime: "competencia", transactions: txs, projects });
  assert.equal(dreComp.grossRevenue, 30000, "DRE competência deve ignorar abonado");

  // Rentabilidade por produto
  const prof = calculateProductProfitability({ transactions: txs, projects, clients, month: 1, year: 2027 });
  assert.equal(prof.profitability[0].revenue, 30000);

  // Previsão de recebimentos e inadimplência
  const forecastJan = calculateReceivablesForecast({
    transactions: txs,
    periodStartISO: "2027-01-01",
    periodEndISO: "2027-01-31",
    todayISO,
  });
  assert.equal(forecastJan.inadimplenciaCents, 0, "Abonado vencido NÃO é inadimplência");
  assert.equal(forecastJan.inadimplenciaCount, 0);
  assert.equal(forecastJan.previsaoMesCents, 0, "Abonado NÃO entra na previsão do mês");
  assert.equal(forecastJan.abonadoMesCents, 50000);
  assert.equal(forecastJan.abonadoMesCount, 1);
  assert.equal(forecastJan.contratadoFuturoCents, 50000, "Previsão futura inclui apenas a pendente futura de fev/2027");

  // MRR ativo do mês 2027-01: A tem mensalidade abonada em jan/2027, portanto o MRR líquido do mês conta apenas B (R$ 300)
  // enquanto o MRR contratado bruto é R$ 800 e o abonado do mês é R$ 500
  const mrrJan = calculateActiveMrr({
    clients: [
      { id: "cli-A", status: "active" },
      { id: "cli-B", status: "active" },
    ],
    sales: [
      { id: "sA", clientId: "cli-A", status: "active" },
      { id: "sB", clientId: "cli-B", status: "active" },
    ],
    saleItems: [
      { id: "siA", saleId: "sA", kind: "subscription", status: "active", fixedAmount: 50000 },
      { id: "siB", saleId: "sB", kind: "subscription", status: "active", fixedAmount: 30000 },
    ],
    saleModules: [],
    transactions: txs.map((t) => ({ ...t, saleItemId: t.clientId === "cli-A" ? "siA" : "siB", isRecurring: true })),
    periodKey: "2027-01",
  });
  assert.equal(mrrJan.mrrCents, 30000, "MRR em jan/2027 não conta a mensalidade abonada de A");
  assert.equal(mrrJan.abonadoMonthCents, 50000);
  assert.equal(mrrJan.grossContractedMrrCents, 80000);

  // Em fev/2027 (sem abono), MRR volta a R$ 800; se A cancelar (inactive), MRR cai para R$ 300 imediatamente
  const mrrFev = calculateActiveMrr({
    clients: [
      { id: "cli-A", status: "active" },
      { id: "cli-B", status: "active" },
    ],
    sales: [
      { id: "sA", clientId: "cli-A", status: "active" },
      { id: "sB", clientId: "cli-B", status: "active" },
    ],
    saleItems: [
      { id: "siA", saleId: "sA", kind: "subscription", status: "active", fixedAmount: 50000 },
      { id: "siB", saleId: "sB", kind: "subscription", status: "active", fixedAmount: 30000 },
    ],
    saleModules: [],
    transactions: txs.map((t) => ({ ...t, saleItemId: t.clientId === "cli-A" ? "siA" : "siB", isRecurring: true })),
    periodKey: "2027-02",
  });
  assert.equal(mrrFev.mrrCents, 80000);

  const mrrAposChurnA = calculateActiveMrr({
    clients: [
      { id: "cli-A", status: "inactive" },
      { id: "cli-B", status: "active" },
    ],
    sales: [
      { id: "sA", clientId: "cli-A", status: "cancelled" },
      { id: "sB", clientId: "cli-B", status: "active" },
    ],
    saleItems: [
      { id: "siA", saleId: "sA", kind: "subscription", status: "cancelled", fixedAmount: 50000 },
      { id: "siB", saleId: "sB", kind: "subscription", status: "active", fixedAmount: 30000 },
    ],
    saleModules: [],
    transactions: txs,
    periodKey: "2027-02",
  });
  assert.equal(mrrAposChurnA.mrrCents, 30000);

  // Diagnóstico de inconsistências não trata abonado como atrasado ou fora de ordem
  const issues = detectFinancialInconsistencies({
    todayISO,
    accounts: [{ id: "acc-1", name: "Inter", isActive: true }],
    clients,
    sales: [{ id: "sA", clientId: "cli-A", title: "A — PDV", status: "active" }],
    saleItems: [{ id: "siA", saleId: "sA", kind: "subscription", status: "active", label: "Mensalidade" }],
    transactions: txs.map((t) => ({ ...t, accountId: "acc-1" })),
  });
  assert.equal(issues.filter((i) => i.ids.includes("tx-a-abonado")).length, 0);
});

// ─── Extra Edge Cases for Referral Rules ──────────────────────────────────────

test("Edge cases: crédito abono_gerado guardado e aplicado automaticamente quando próxima mensalidade for gerada; status helpers", () => {
  const h = new ReferralLedgerHarness();
  const a = h.addClient({ id: "cli-A", name: "Indicador A" });
  h.addRecurringSale({
    id: "sale-A",
    clientId: a.id,
    monthlyAmountCents: 45000,
    dueDates: ["2026-12-10"], // Próxima mensalidade (jan/2027) ainda não foi gerada!
  });
  const b = h.addClient({ id: "cli-B", name: "Indicado B", indicadoPorClienteId: a.id });
  const bTxs = h.addRecurringSale({
    id: "sale-B",
    clientId: b.id,
    monthlyAmountCents: 20000,
    dueDates: ["2026-12-05"],
  });

  // B paga -> não existe mensalidade futura de A ainda -> fica guardado como abono_gerado
  const settleRes = h.settle(bTxs[0].id, "2026-12-05", "2026-12-05");
  assert.equal(settleRes.indicacao?.status, "abono_gerado");
  assert.equal(settleRes.indicacao?.valorAbonoCentavos, 45000);
  assert.equal(settleRes.abonadoTx, null);

  // Quando a mensalidade de jan/2027 de A é gerada, o crédito é aplicado automaticamente!
  const janTx = h.addFutureMonthlyCharge(a.id, "sale-A", "2027-01-10", 45000, "2026-12-20");
  assert.equal(janTx.status, "abonado");
  assert.equal(janTx.abonado, true);
  assert.equal(janTx.pauseBilling, true);
  assert.equal(Array.from(h.indicacoes.values())[0].status, "abono_aplicado");
  assert.equal(Array.from(h.indicacoes.values())[0].lancamentoAbonadoId, janTx.id);

  // Status mappers
  assert.equal(normalizeTxStatusToDb("abonado"), "abonado");
  assert.equal(txStatusToMcp("abonado", true), "abonado");
  assert.equal(txStatusToMcp("pending", true), "abonado");
  assert.equal(isAbonadoTransaction({ status: "abonado", abonado: false }), true);
  assert.equal(isAbonadoTransaction({ status: "pending", abonado: true }), true);
  assert.equal(isAbonadoTransaction({ status: "pending", abonado: false }), false);
  assert.equal(isRecurringMonthlyTransaction({ type: "inflow", revenueType: "one_time", isRecurring: false }), false);
  assert.equal(isRecurringMonthlyTransaction({ type: "inflow", revenueType: "recurring", isRecurring: true }), true);
});

test("Edge case: indicador sem cobrança no mês corrente pula a 1ª mensalidade futura (atual a vencer) e abona a seguinte", () => {
  // Referência: 2026-12-05. Indicador não tem cobrança em dez/2026; próxima a vencer é jan/2027 (atual) e fev/2027 (próxima após a atual)
  const chosen = selectNextEligibleMonthlyChargeForAbono(
    [
      {
        id: "t-jan",
        type: "inflow",
        status: "pending",
        abonado: false,
        dueDate: "2027-01-05",
        referenceMonth: "2027-01",
        revenueType: "recurring",
        isRecurring: true,
        amount: 30000,
      },
      {
        id: "t-fev",
        type: "inflow",
        status: "pending",
        abonado: false,
        dueDate: "2027-02-05",
        referenceMonth: "2027-02",
        revenueType: "recurring",
        isRecurring: true,
        amount: 30000,
      },
    ],
    "2026-12-05",
  );
  assert.equal(chosen?.id, "t-fev");
});

// ─── MCP Tools, Schemas, Dry-Run, Idempotency & Docs Verification ─────────────

test("MCP: catálogo expõe indicacoes_listar, indicacao_registrar, indicado_por_cliente_id em cliente_criar/venda_criar e status 'abonado'", async () => {
  const { ALL_MCP_TOOLS, buildFullMcpDocsPayload } = await loadMcpModules();
  const byName = new Map(ALL_MCP_TOOLS.map((t) => [t.name, t]));

  // 1. indicacoes_listar
  const listar = byName.get("indicacoes_listar");
  assert.ok(listar, "Tool indicacoes_listar deve existir no catálogo MCP");
  assert.equal(listar.isWrite, false);
  assert.equal(listar.requiredScope, "financeiro:ler");
  const listarProps = listar.inputSchema.properties ?? {};
  assert.ok("status" in listarProps);
  assert.ok("indicador_id" in listarProps);
  assert.ok("indicado_id" in listarProps);
  assert.ok("indicador" in listarProps);
  assert.ok("indicado" in listarProps);

  // 2. indicacao_registrar
  const registrar = byName.get("indicacao_registrar");
  assert.ok(registrar, "Tool indicacao_registrar deve existir no catálogo MCP");
  assert.equal(registrar.isWrite, true);
  assert.equal(registrar.requiresConfirmation, true);
  assert.equal(registrar.requiredScope, "clientes:escrever");
  const regProps = registrar.inputSchema.properties ?? {};
  assert.ok("cliente_indicador_id" in regProps);
  assert.ok("cliente_indicado_id" in regProps);
  assert.ok("venda_indicado_id" in regProps);
  assert.ok("confirmado" in regProps);
  assert.ok("idempotency_key" in regProps);
  assert.deepEqual(registrar.inputSchema.required, ["cliente_indicador_id", "cliente_indicado_id"]);

  // 3. cliente_criar aceita indicado_por_cliente_id opcional
  const cliCriar = byName.get("cliente_criar");
  assert.ok(cliCriar);
  assert.ok("indicado_por_cliente_id" in (cliCriar.inputSchema.properties ?? {}));
  assert.ok(!(cliCriar.inputSchema.required ?? []).includes("indicado_por_cliente_id"));

  // 4. venda_criar aceita indicado_por_cliente_id (raiz e novo_cliente) e primeiro_mes_gratis
  const vendaCriar = byName.get("venda_criar");
  assert.ok(vendaCriar);
  const vcProps = vendaCriar.inputSchema.properties ?? {};
  assert.ok("indicado_por_cliente_id" in vcProps);
  assert.ok("primeiro_mes_gratis" in vcProps);
  assert.ok("indicado_por_cliente_id" in (vcProps.novo_cliente?.properties ?? {}));

  // 5. cliente_obter e lancamentos_listar com status abonado
  const cliObter = byName.get("cliente_obter");
  assert.ok(cliObter);
  assert.match(cliObter.description.toLowerCase(), /indica/);

  const lancListar = byName.get("lancamentos_listar");
  assert.ok(lancListar);
  assert.ok((lancListar.inputSchema.properties?.status?.enum ?? []).includes("abonado"));

  // 6. /mcp-docs payload inclui as novas tools automaticamente
  const docs = buildFullMcpDocsPayload("http://localhost:8080");
  const docToolNames = new Set(docs.tools.map((t: any) => t.name));
  assert.ok(docToolNames.has("indicacoes_listar"));
  assert.ok(docToolNames.has("indicacao_registrar"));
});

test("MCP dispatcher: indicacao_registrar valida auto-indicação, exige escopo, e suporta dry_run + confirmado + idempotency_key + auditoria", async () => {
  const { dispatchMcpRequest, createMemoryIdempotencyStore, createMemoryMcpAuditStore } = await loadMcpModules();

  // 1) Sem escopo de escrita deve negar
  const readOnly = makePrincipal(["financeiro:ler"]);
  const audit1 = createMemoryMcpAuditStore();
  const denied = await dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "indicacao_registrar",
        arguments: {
          cliente_indicador_id: "00000000-0000-4000-8000-000000000010",
          cliente_indicado_id: "00000000-0000-4000-8000-000000000020",
        },
      },
    },
    readOnly,
    { auditStore: audit1.store },
  );
  assert.equal((denied?.result as any).isError, true);
  assert.equal((denied?.result as any).structuredContent.erro.codigo, "sem_permissao");

  // 2) Auto-indicação na tool real deve falhar com erro de validação antes de consultar o banco
  const writer = makePrincipal(ALL_MCP_SCOPES);
  const selfRef = await dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "indicacao_registrar",
        arguments: {
          cliente_indicador_id: "00000000-0000-4000-8000-000000000010",
          cliente_indicado_id: "00000000-0000-4000-8000-000000000010",
        },
      },
    },
    writer,
    { auditStore: audit1.store },
  );
  assert.equal((selfRef?.result as any).isError, true);
  assert.equal((selfRef?.result as any).structuredContent.erro.codigo, "validacao");
  assert.match((selfRef?.result as any).structuredContent.erro.mensagem, /a si mesmo/i);

  // 3) Fluxo Tier 2 completo (dry_run -> confirmado=true com idempotency_key -> replay idempotente -> conflito com payload diferente)
  let writes = 0;
  const mockIndicacaoRegistrar: McpToolDefinition = {
    name: "indicacao_registrar",
    module: "financeiro",
    description: "Mock indicacao_registrar para teste de dry_run e idempotência",
    requiredScope: "clientes:escrever",
    isWrite: true,
    requiresConfirmation: true,
    inputSchema: {
      type: "object",
      properties: {
        cliente_indicador_id: { type: "string" },
        cliente_indicado_id: { type: "string" },
        confirmado: { type: "boolean", default: false },
        idempotency_key: { type: "string" },
      },
      required: ["cliente_indicador_id", "cliente_indicado_id"],
    },
    async execute(args, ctx) {
      if (!ctx.confirmed) {
        return { dry_run: true, confirmado: false, preview: { indicador: args.cliente_indicador_id, indicado: args.cliente_indicado_id } };
      }
      writes += 1;
      return { dry_run: false, confirmado: true, indicacao: { id: `ind-${writes}`, status: "aguardando_primeiro_pagamento" } };
    },
  };

  const idem = createMemoryIdempotencyStore();
  const audit2 = createMemoryMcpAuditStore();
  const opts = { tools: [mockIndicacaoRegistrar], idempotencyStore: idem, auditStore: audit2.store };

  // Dry run
  const dry = await dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "indicacao_registrar",
        arguments: { cliente_indicador_id: "cli-a", cliente_indicado_id: "cli-b" },
      },
    },
    writer,
    opts,
  );
  assert.equal((dry?.result as any).structuredContent.dry_run, true);
  assert.equal(writes, 0);

  // Confirmed #1
  const exec1 = await dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "indicacao_registrar",
        arguments: { cliente_indicador_id: "cli-a", cliente_indicado_id: "cli-b", confirmado: true, idempotency_key: "ind-key-1" },
      },
    },
    writer,
    opts,
  );
  assert.equal((exec1?.result as any).structuredContent.confirmado, true);
  assert.equal(writes, 1);

  // Replay with same idempotency_key
  const exec2 = await dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "indicacao_registrar",
        arguments: { cliente_indicador_id: "cli-a", cliente_indicado_id: "cli-b", confirmado: true, idempotency_key: "ind-key-1" },
      },
    },
    writer,
    opts,
  );
  assert.equal(writes, 1, "Idempotency replay não pode gravar duas vezes");
  assert.equal((exec2?.result as any).structuredContent.idempotent_replay, true);

  // Different payload with same idempotency_key -> conflict
  const conflict = await dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "indicacao_registrar",
        arguments: { cliente_indicador_id: "cli-a", cliente_indicado_id: "cli-c", confirmado: true, idempotency_key: "ind-key-1" },
      },
    },
    writer,
    opts,
  );
  assert.equal((conflict?.result as any).isError, true);
  assert.equal((conflict?.result as any).structuredContent.erro.codigo, "conflito_estado");
  assert.equal(audit2.entries.length, 4);
});

// ─── Optional PostgreSQL End-to-End Acceptance Suite ──────────────────────────
// Runs against a dedicated test database when REFERRALS_TEST_DATABASE_URL is set.

const referralsTestDbUrl = process.env.REFERRALS_TEST_DATABASE_URL;

test("PostgreSQL E2E: todos os 7 cenários de aceitação de indicação + MCP real", { skip: !referralsTestDbUrl }, async () => {
  assert.match(new URL(referralsTestDbUrl!).pathname, /^\/([a-z0-9_]+_)?(referrals|webhook)_test$/i);
  process.env.DATABASE_URL = referralsTestDbUrl;

  const {
    db,
    usersTable,
    workspacesTable,
    workspaceMembersTable,
    projectsTable,
    financialAccountsTable,
    clientsTable,
    financialTransactionsTable,
    indicacoesTable,
  } = await import("@workspace/db");
  const { eq } = await import("drizzle-orm");
  const { ensureFinanceAndMcpSchema } = await import("../services/finance-schema");
  const { settleTransaction, revertTransactionSettlement } = await import("../services/finance-domain");
  const { cancelClient } = await import("../services/referrals-domain");
  const { dispatchMcpRequest } = await import("../mcp/server");

  await ensureFinanceAndMcpSchema();

  const userId = randomUUID();
  const workspaceId = randomUUID();
  const projectId = randomUUID();
  const accountId = randomUUID();
  const principal: McpPrincipal = {
    keyId: "pg-e2e-key",
    name: "PG E2E",
    actorLabel: "pg-e2e",
    workspaceId,
    userId,
    userRole: "ceo",
    scopes: new Set(ALL_MCP_SCOPES),
  };

  try {
    await db.insert(usersTable).values({ id: userId, name: "CEO Test", email: `${userId}@test.local`, passwordHash: "x" });
    await db.insert(workspacesTable).values({ id: workspaceId, name: "WS Ref", slug: `ws-ref-${workspaceId}`, ownerId: userId });
    await db.insert(workspaceMembersTable).values({ workspaceId, userId, role: "owner" });
    await db.insert(projectsTable).values({ id: projectId, workspaceId, name: "PDV", createdBy: userId });
    await db.insert(financialAccountsTable).values({ id: accountId, workspaceId, name: "Conta Principal", isDefault: true });

    // Create Client A with 3 monthly charges via MCP venda_criar
    const resA = await dispatchMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "venda_criar",
          arguments: {
            confirmado: true,
            idempotency_key: "pg-venda-a",
            novo_cliente: { nome: "Cliente A", whatsapp: "5511999990001", autoriza_whatsapp: true },
            produto: projectId,
            tipo_venda: "recorrente_mensal",
            valor_mensalidade: 500,
            dia_vencimento: 15,
            data_inicio: "2026-12-15",
            duracao_meses: 3,
          },
        },
      },
      principal,
    );
    const dataA = (resA?.result as any).structuredContent;
    assert.equal(dataA.confirmado, true);
    const clientAId = dataA.cliente_id;
    const txAIds = dataA.lancamentos.map((l: any) => l.id);

    // Create Client B referred by A with 1st month free via MCP venda_criar
    const resB = await dispatchMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "venda_criar",
          arguments: {
            confirmado: true,
            idempotency_key: "pg-venda-b",
            novo_cliente: { nome: "Cliente B", indicado_por_cliente_id: clientAId },
            produto: projectId,
            tipo_venda: "recorrente_mensal",
            valor_mensalidade: 300,
            dia_vencimento: 10,
            data_inicio: "2026-12-10",
            duracao_meses: 3,
            primeiro_mes_gratis: true,
          },
        },
      },
      principal,
    );
    const dataB = (resB?.result as any).structuredContent;
    assert.equal(dataB.indicacao.status, "aguardando_primeiro_pagamento");
    assert.equal(dataB.lancamentos[0].status, "abonado");
    assert.equal(dataB.lancamentos[1].status, "pendente");

    // Settle B's first real paid monthly fee (index 1, due 2027-01-10)
    const settleB = await settleTransaction({
      workspaceId,
      transactionId: dataB.lancamentos[1].id,
      paidAt: "2027-01-10",
      accountId,
      actor: { actorType: "ui", actorLabel: "test", userId },
    });
    assert.equal(settleB.referralOutcome?.indicacao.status, "abono_aplicado");
    assert.equal(settleB.referralOutcome?.abonadoTransaction?.id, txAIds[2]);

    // Revert B's payment -> undoes abono
    await revertTransactionSettlement({
      workspaceId,
      transactionId: dataB.lancamentos[1].id,
      reason: "Estorno teste",
      actor: { actorType: "ui", actorLabel: "test", userId },
    });
    const [indAfterRev] = await db.select().from(indicacoesTable).where(eq(indicacoesTable.id, dataB.indicacao.id));
    assert.equal(indAfterRev.status, "aguardando_primeiro_pagamento");

    // Cancel Client A
    const cancelA = await cancelClient({
      workspaceId,
      clientId: clientAId,
      reason: "Teste churn",
      actor: { actorType: "ui", actorLabel: "test", userId },
      referenceDateISO: "2026-12-01",
    });
    assert.equal(cancelA.client.status, "inactive");
    assert.ok(cancelA.cancelledFutureTransactionsCount >= 3);
    assert.ok(cancelA.cancelledReferrerCreditsCount >= 1);

    // Check indicacoes_listar via MCP
    const listed = await dispatchMcpRequest(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "indicacoes_listar", arguments: { indicador_id: clientAId } } },
      principal,
    );
    assert.equal((listed?.result as any).structuredContent.itens.length, 1);
    assert.equal((listed?.result as any).structuredContent.itens[0].status, "cancelada");

    // Check cliente_obter via MCP
    const cliObter = await dispatchMcpRequest(
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "cliente_obter", arguments: { id: clientAId } } },
      principal,
    );
    assert.ok((cliObter?.result as any).structuredContent.indicacoes);
    assert.equal((cliObter?.result as any).structuredContent.indicacoes.clientes_indicados.length, 1);
  } finally {
    await db.delete(indicacoesTable).where(eq(indicacoesTable.workspaceId, workspaceId)).catch(() => {});
    await db.delete(financialTransactionsTable).where(eq(financialTransactionsTable.workspaceId, workspaceId)).catch(() => {});
    await db.delete(clientsTable).where(eq(clientsTable.workspaceId, workspaceId)).catch(() => {});
    await db.delete(workspacesTable).where(eq(workspacesTable.id, workspaceId)).catch(() => {});
    await db.delete(usersTable).where(eq(usersTable.id, userId)).catch(() => {});
  }
});
