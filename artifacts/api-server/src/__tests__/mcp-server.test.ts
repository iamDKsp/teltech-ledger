import test from "node:test";
import assert from "node:assert/strict";
import { FinanceDomainError } from "../services/finance-format";
import type { McpPrincipal, McpScope, McpToolDefinition } from "../mcp/types";

// Ensure lazy pg.Pool initialization inside @workspace/db does not throw during pure unit tests
process.env.DATABASE_URL ??= "postgresql://unit:test@127.0.0.1:5432/unit_test";

async function loadMcp() {
  const [{ ALL_MCP_TOOLS, dispatchMcpRequest }, { createMemoryIdempotencyStore }, { createMemoryMcpAuditStore }] = await Promise.all([
    import("../mcp/server"),
    import("../mcp/idempotency"),
    import("../mcp/audit"),
  ]);
  return { ALL_MCP_TOOLS, dispatchMcpRequest, createMemoryIdempotencyStore, createMemoryMcpAuditStore };
}

function makePrincipal(scopes: McpScope[]): McpPrincipal {
  return {
    keyId: "test-key",
    name: "Muse Test",
    actorLabel: "muse",
    workspaceId: "00000000-0000-0000-0000-000000000001",
    userId: "00000000-0000-0000-0000-000000000002",
    userRole: "ceo",
    scopes: new Set(scopes),
  };
}

test("catálogo MCP: nenhuma ferramenta apaga fisicamente nem reseta a base, e todas as escritas aceitam confirmado + idempotency_key", async () => {
  const { ALL_MCP_TOOLS } = await loadMcp();
  const names = ALL_MCP_TOOLS.map((t) => t.name);
  assert.ok(names.length >= 42, `esperado >= 42 ferramentas, obtido ${names.length}`);

  // Garantir que nenhuma ferramenta de reset ou hard delete exista
  for (const name of names) {
    assert.ok(!name.includes("reset"), `Ferramenta proibida encontrada: ${name}`);
    assert.ok(!name.includes("truncate"), `Ferramenta proibida encontrada: ${name}`);
    assert.ok(!name.includes("drop"), `Ferramenta proibida encontrada: ${name}`);
  }

  // Verificar presença das ferramentas-chave da especificação
  for (const expected of [
    "financeiro_resumo_mes",
    "lancamentos_listar",
    "lancamento_obter",
    "contas_receber_vencidas",
    "contas_pagar_proximas",
    "clientes_listar",
    "cliente_obter",
    "contratos_listar",
    "contas_bancarias_listar",
    "dre_mes",
    "fluxo_caixa",
    "rentabilidade_produto",
    "socios_resumo",
    "governanca_alcadas_pendentes",
    "equipe_folha",
    "metas_projecao",
    "exportar_csv",
    "auditoria_listar",
    "diagnostico_inconsistencias",
    "lancamento_criar",
    "lancamento_editar",
    "lancamento_baixar",
    "lancamento_reverter_baixa",
    "lancamento_excluir",
    "lancamento_restaurar",
    "cliente_criar",
    "cliente_editar",
    "venda_criar",
    "contrato_configurar",
    "contrato_regenerar_cobrancas",
    "cobranca_enviar_whatsapp",
    "conta_bancaria_criar",
    "conta_bancaria_editar",
    "reserva_ajustar_meta",
    "reembolso_solicitar",
    "alcada_aprovar",
    "alcada_rejeitar",
    "colaborador_criar",
    "colaborador_editar",
    "folha_gerar_lancamentos",
    "precos_configurar",
    "regularizacao_aplicar_lote",
  ]) {
    assert.ok(names.includes(expected), `Ferramenta faltando no catálogo MCP: ${expected}`);
  }

  // Toda ferramenta de escrita Tier 2 (requiresConfirmation !== false) deve declarar confirmado e idempotency_key no schema
  for (const tool of ALL_MCP_TOOLS.filter((t) => t.isWrite && t.requiresConfirmation !== false)) {
    assert.ok("confirmado" in tool.inputSchema.properties, `${tool.name} deve aceitar 'confirmado'`);
    assert.ok("idempotency_key" in tool.inputSchema.properties, `${tool.name} deve aceitar 'idempotency_key'`);
  }
});

test("protocolo MCP: initialize e tools/list respeitam estritamente os escopos da chave Bearer", async () => {
  const { dispatchMcpRequest, createMemoryMcpAuditStore } = await loadMcp();
  const audit = createMemoryMcpAuditStore();
  const readOnly = makePrincipal(["financeiro:ler"]);
  const initRes = await dispatchMcpRequest({ jsonrpc: "2.0", id: 1, method: "initialize" }, readOnly, { auditStore: audit.store });
  assert.ok(initRes && !initRes.error);
  assert.equal((initRes.result as any).serverInfo.name, "teltech-leadger-mcp");
  assert.equal((initRes.result as any).serverInfo.version, "2.0.0");

  const listRes = await dispatchMcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" }, readOnly, { auditStore: audit.store });
  const listedNames: string[] = (listRes?.result as any).tools.map((t: any) => t.name);
  assert.ok(listedNames.includes("financeiro_resumo_mes"));
  assert.ok(listedNames.includes("diagnostico_inconsistencias"));
  assert.ok(!listedNames.includes("lancamento_baixar"), "Chave somente leitura não pode listar lancamento_baixar");

  // Chamada direta a ferramenta de escrita com chave somente leitura -> sem_permissao
  const denied = await dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "lancamento_baixar", arguments: { id: "00000000-0000-0000-0000-000000000099", confirmado: false } },
    },
    readOnly,
    { auditStore: audit.store },
  );
  const structured = (denied?.result as any).structuredContent;
  assert.equal((denied?.result as any).isError, true);
  assert.equal(structured.erro.codigo, "sem_permissao");
  assert.equal(audit.entries.length, 1);
  assert.equal(audit.entries[0].status, "denied");
});

test("contrato de escrita MCP: confirmado=false nunca grava; idempotency_key evita duplicação; conflito_estado em baixa duplicada e reversão com auditoria", async () => {
  const { dispatchMcpRequest, createMemoryIdempotencyStore, createMemoryMcpAuditStore } = await loadMcp();
  const audit = createMemoryMcpAuditStore();
  // In-memory ledger simulation exercising the exact MCP dispatcher + idempotency + state guards
  const ledger = new Map<string, { id: string; status: "pending" | "paid"; amount: number; paidAt: string | null }>([
    ["tx-roni", { id: "tx-roni", status: "pending", amount: 30000, paidAt: null }],
  ]);
  const auditTrail: Array<{ acao: string; id: string; ator: string; motivo?: string }> = [];
  let writeCount = 0;

  const mockTools: McpToolDefinition[] = [
    {
      name: "lancamento_baixar",
      description: "Baixa simulada",
      requiredScope: "financeiro:escrever",
      isWrite: true,
      inputSchema: { type: "object", properties: { id: { type: "string" }, confirmado: { type: "boolean" }, idempotency_key: { type: "string" } }, required: ["id"] },
      async execute(args, ctx) {
        const tx = ledger.get(String(args.id));
        if (!tx) throw new FinanceDomainError("nao_encontrado", "Não encontrado");
        if (tx.status === "paid") throw new FinanceDomainError("conflito_estado", "Lançamento já está liquidado.");
        if (!ctx.confirmed) {
          return { dry_run: true, confirmado: false, previa: { id: tx.id, valor_centavos: tx.amount } };
        }
        writeCount += 1;
        tx.status = "paid";
        tx.paidAt = "2026-12-16T18:00:00-03:00";
        auditTrail.push({ acao: "settled", id: tx.id, ator: ctx.actor.actorLabel ?? "muse" });
        return { dry_run: false, confirmado: true, lancamento: { ...tx } };
      },
    },
    {
      name: "lancamento_reverter_baixa",
      description: "Reversão simulada",
      requiredScope: "financeiro:escrever",
      isWrite: true,
      inputSchema: { type: "object", properties: { id: { type: "string" }, motivo: { type: "string" }, confirmado: { type: "boolean" }, idempotency_key: { type: "string" } }, required: ["id", "motivo"] },
      async execute(args, ctx) {
        const tx = ledger.get(String(args.id));
        if (!tx) throw new FinanceDomainError("nao_encontrado", "Não encontrado");
        if (tx.status !== "paid") throw new FinanceDomainError("conflito_estado", "Não está liquidado.");
        if (!ctx.confirmed) {
          return { dry_run: true, confirmado: false, previa: { id: tx.id, motivo: args.motivo } };
        }
        tx.status = "pending";
        tx.paidAt = null;
        auditTrail.push({ acao: "settlement_reverted", id: tx.id, ator: ctx.actor.actorLabel ?? "muse", motivo: String(args.motivo) });
        return { dry_run: false, confirmado: true, lancamento: { ...tx } };
      },
    },
  ];

  const principal = makePrincipal(["financeiro:ler", "financeiro:escrever"]);
  const store = createMemoryIdempotencyStore();

  // 1. confirmado=false (ou omitido) NUNCA grava
  const dryRes = await dispatchMcpRequest(
    { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "lancamento_baixar", arguments: { id: "tx-roni", confirmado: false, idempotency_key: "idem-1" } } },
    principal,
    { tools: mockTools, idempotencyStore: store, auditStore: audit.store },
  );
  assert.equal((dryRes?.result as any).structuredContent.dry_run, true);
  assert.equal(ledger.get("tx-roni")?.status, "pending");
  assert.equal(writeCount, 0);

  // 2. confirmado=true liquida 1 vez e grava idempotência
  const settled1 = await dispatchMcpRequest(
    { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "lancamento_baixar", arguments: { id: "tx-roni", confirmado: true, idempotency_key: "idem-1" } } },
    principal,
    { tools: mockTools, idempotencyStore: store, auditStore: audit.store },
  );
  assert.equal((settled1?.result as any).isError, false);
  assert.equal(ledger.get("tx-roni")?.status, "paid");
  assert.equal(writeCount, 1);

  // 3. Repetir com a MESMA idempotency_key retorna replay sem executar novamente
  const replay = await dispatchMcpRequest(
    { jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "lancamento_baixar", arguments: { id: "tx-roni", confirmado: true, idempotency_key: "idem-1" } } },
    principal,
    { tools: mockTools, idempotencyStore: store, auditStore: audit.store },
  );
  assert.equal((replay?.result as any).isError, false);
  assert.equal((replay?.result as any).structuredContent.idempotent_replay, true);
  assert.equal(writeCount, 1);

  // 4. Tentar baixar novamente com NOVA idempotency_key retorna conflito_estado sem alterar nada
  const conflict = await dispatchMcpRequest(
    { jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "lancamento_baixar", arguments: { id: "tx-roni", confirmado: true, idempotency_key: "idem-2" } } },
    principal,
    { tools: mockTools, idempotencyStore: store, auditStore: audit.store },
  );
  assert.equal((conflict?.result as any).isError, true);
  assert.equal((conflict?.result as any).structuredContent.erro.codigo, "conflito_estado");
  assert.equal(writeCount, 1);

  // 5. Reverter baixa restaura pendente e aparece na auditoria
  const reverted = await dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: { name: "lancamento_reverter_baixa", arguments: { id: "tx-roni", motivo: "Baixa acidental no mapeamento", confirmado: true, idempotency_key: "idem-rev-1" } },
    },
    principal,
    { tools: mockTools, idempotencyStore: store, auditStore: audit.store },
  );
  assert.equal((reverted?.result as any).isError, false);
  assert.equal(ledger.get("tx-roni")?.status, "pending");
  assert.ok(auditTrail.some((a) => a.acao === "settlement_reverted" && a.id === "tx-roni" && a.ator === "muse"));
});
