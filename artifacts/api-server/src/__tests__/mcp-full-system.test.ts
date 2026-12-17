import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { FinanceDomainError } from "../services/finance-format";
import { ALL_MCP_MODULES, ALL_MCP_SCOPES, type McpPrincipal, type McpScope, type McpToolDefinition } from "../mcp/types";
import { ingestMcpMedia, resolveAllowedMimeAndExt, validateSafeMediaUrl } from "../mcp/media";

process.env.DATABASE_URL ??= "postgresql://unit:test@127.0.0.1:5432/unit_test";

async function loadMcpV2() {
  const [server, auth, audit, idem, resources, prompts] = await Promise.all([
    import("../mcp/server"),
    import("../mcp/auth"),
    import("../mcp/audit"),
    import("../mcp/idempotency"),
    import("../mcp/resources"),
    import("../mcp/prompts"),
  ]);
  return { ...server, ...auth, ...audit, ...idem, ...resources, ...prompts };
}

function makePrincipal(scopes: readonly McpScope[]): McpPrincipal {
  return {
    keyId: "super-muse-test",
    name: "Super Muse Test",
    actorLabel: "muse",
    workspaceId: "00000000-0000-0000-0000-000000000001",
    userId: "00000000-0000-0000-0000-000000000002",
    userRole: "ceo",
    scopes: new Set(scopes),
  };
}

test("catálogo MCP v2 completo: 96 tools sem duplicatas, cobrindo todos os 10 módulos e respeitando travas vermelhas", async () => {
  const { ALL_MCP_TOOLS, FORBIDDEN_TOOL_NAMES } = await loadMcpV2();
  const names = ALL_MCP_TOOLS.map((t) => t.name);
  const uniqueNames = new Set(names);

  assert.equal(names.length, uniqueNames.size, "Não pode haver nomes de ferramentas MCP duplicados");
  assert.ok(names.length >= 90, `Esperado >= 90 ferramentas no MCP completo, obtido ${names.length}`);

  // Garantir presença de todos os 10 módulos
  const presentModules = new Set(ALL_MCP_TOOLS.map((t) => t.module));
  for (const mod of ALL_MCP_MODULES) {
    assert.ok(presentModules.has(mod), `Módulo "${mod}" não tem ferramentas registradas no catálogo MCP`);
  }

  // Travas vermelhas: NUNCA expor reset, chaves MCP ou troca de senha de terceiros
  for (const name of names) {
    assert.ok(!FORBIDDEN_TOOL_NAMES.has(name), `Ferramenta proibida registrada: ${name}`);
    assert.ok(!name.includes("reset"), `Ferramenta de reset proibida: ${name}`);
    assert.ok(!name.includes("mcp_chave"), `Ferramenta de chave MCP proibida: ${name}`);
    assert.ok(!name.includes("trocar_senha"), `Ferramenta de troca de senha proibida: ${name}`);
  }

  // Verificar ferramentas-chave de todos os novos módulos
  for (const expected of [
    "painel_executivo",
    "sistema_buscar",
    "midia_upload",
    "auditoria_sistema_listar",
    "notificacao_push_enviar",
    "webhooks_integracoes_listar",
    "webhooks_integracao_gerenciar",
    "projetos_listar",
    "projeto_obter_board",
    "projeto_criar",
    "projeto_excluir",
    "kanban_coluna_gerenciar",
    "tarefas_listar",
    "tarefa_criar",
    "tarefa_mover",
    "tarefa_subtarefas_gerenciar",
    "tarefa_colaborar",
    "metas_listar",
    "meta_criar",
    "reunioes_listar",
    "reuniao_gerenciar",
    "whatsapp_status_e_metricas",
    "whatsapp_conversas_listar",
    "whatsapp_enviar_mensagem",
    "whatsapp_enviar_pix",
    "whatsapp_admin_gerenciar",
    "leads_demo_listar",
    "lead_demo_agir",
    "leads_cadencia_gerenciar",
    "membros_listar",
    "membro_gerenciar",
    "financeiro_categorias_gerenciar",
    "financeiro_orcamentos_gerenciar",
    "financeiro_configuracoes_gerenciar",
    "modulos_saas_gerenciar",
    "venda_gerenciar",
    "cliente_alterar_status",
    "equipe_performance_comissoes",
    "colaborador_promover",
  ]) {
    assert.ok(uniqueNames.has(expected), `Ferramenta esperada faltando no catálogo MCP v2: ${expected}`);
  }
});

test("trava vermelha em membro_gerenciar: rejeita qualquer tentativa de alterar senha de membro existente", async () => {
  const { dispatchMcpRequest, createMemoryMcpAuditStore } = await loadMcpV2();
  const audit = createMemoryMcpAuditStore();
  const admin = makePrincipal(ALL_MCP_SCOPES);

  const res = await dispatchMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "membro_gerenciar",
        arguments: {
          acao: "editar",
          membro_id: "00000000-0000-0000-0000-000000000099",
          senha_inicial: "NovaSenha123",
          confirmado: true,
        },
      },
    },
    admin,
    { auditStore: audit.store },
  );

  assert.equal((res?.result as any).isError, true);
  assert.equal((res?.result as any).structuredContent.erro.codigo, "sem_permissao");
  assert.equal(audit.entries.length, 1);
  assert.equal(audit.entries[0].status, "denied");
  // Garantir que a senha enviada foi mascarada na auditoria!
  assert.match(String((audit.entries[0].paramsJson as any).senha_inicial), /^<redacted/);
});

test("Tier 1 (execução direta) vs Tier 2 (dry_run) + filtro ?modulos= + escopo wildcard '*'", async () => {
  const { dispatchMcpRequest, parseModuleFilter, filterValidScopes, createMemoryIdempotencyStore, createMemoryMcpAuditStore } = await loadMcpV2();
  const expanded = filterValidScopes(["*"]);
  assert.equal(expanded.size, ALL_MCP_SCOPES.length);

  const superMuse = makePrincipal(ALL_MCP_SCOPES);
  const onlyProjects = parseModuleFilter("projetos,tarefas");
  const listFiltered = await dispatchMcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" }, superMuse, { moduleFilter: onlyProjects });
  const names: string[] = (listFiltered?.result as any).tools.map((t: any) => t.name);
  assert.ok(names.includes("projeto_criar"));
  assert.ok(names.includes("tarefa_criar"));
  assert.ok(!names.includes("financeiro_resumo_mes"), "Filtro ?modulos=projetos,tarefas não deve listar financeiro");
  assert.ok(!names.includes("whatsapp_enviar_mensagem"), "Filtro ?modulos=projetos,tarefas não deve listar whatsapp");

  // Exercitar Tier 1 direto com idempotência e auditoria
  let directRuns = 0;
  const mockTier1: McpToolDefinition = {
    name: "tarefa_criar",
    module: "tarefas",
    description: "Cria tarefa direta",
    requiredScope: "projetos:escrever",
    isWrite: true,
    requiresConfirmation: false,
    inputSchema: { type: "object", properties: { titulo: { type: "string" }, idempotency_key: { type: "string" } }, required: ["titulo"] },
    async execute(args) {
      directRuns += 1;
      return { ok: true, id: "t-1", titulo: args.titulo };
    },
  };
  const idem = createMemoryIdempotencyStore();
  const audit = createMemoryMcpAuditStore();

  const r1 = await dispatchMcpRequest(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "tarefa_criar", arguments: { titulo: "Revisar Railway", idempotency_key: "k-t1" } } },
    superMuse,
    { tools: [mockTier1], idempotencyStore: idem, auditStore: audit.store },
  );
  assert.equal((r1?.result as any).isError, false);
  assert.equal(directRuns, 1);
  assert.equal(audit.entries[0].riskTier, "tier1_direct");
  assert.equal(audit.entries[0].dryRun, false);

  // Replay idempotente no Tier 1 não executa novamente
  const r2 = await dispatchMcpRequest(
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "tarefa_criar", arguments: { titulo: "Revisar Railway", idempotency_key: "k-t1" } } },
    superMuse,
    { tools: [mockTier1], idempotencyStore: idem, auditStore: audit.store },
  );
  assert.equal((r2?.result as any).structuredContent.idempotent_replay, true);
  assert.equal(directRuns, 1);
});

test("MCP Resources e Prompts respeitam escopos e renderizam corretamente", async () => {
  const { dispatchMcpRequest } = await loadMcpV2();
  const superMuse = makePrincipal(ALL_MCP_SCOPES);
  const finOnly = makePrincipal(["financeiro:ler"]);

  const resListAll = await dispatchMcpRequest({ jsonrpc: "2.0", id: 10, method: "resources/list" }, superMuse);
  assert.equal((resListAll?.result as any).resources.length, 6);

  const resListFin = await dispatchMcpRequest({ jsonrpc: "2.0", id: 11, method: "resources/list" }, finOnly);
  const finUris: string[] = (resListFin?.result as any).resources.map((r: any) => r.uri);
  assert.deepEqual(finUris, ["teltech://financeiro/alertas"]);

  const deniedRead = await dispatchMcpRequest(
    { jsonrpc: "2.0", id: 12, method: "resources/read", params: { uri: "teltech://whatsapp/nao-lidas" } },
    finOnly,
  );
  assert.equal(deniedRead?.error?.code, -32003);

  const promptList = await dispatchMcpRequest({ jsonrpc: "2.0", id: 13, method: "prompts/list" }, superMuse);
  assert.equal((promptList?.result as any).prompts.length, 5);

  const promptGet = await dispatchMcpRequest(
    { jsonrpc: "2.0", id: 14, method: "prompts/get", params: { name: "fechamento_financeiro", arguments: { mes: "2026-12" } } },
    finOnly,
  );
  assert.match((promptGet?.result as any).messages[0].content.text, /2026-12/);
});

test("sanitização de auditoria remove segredos, senhas, tokens e data URLs base64", async () => {
  const { sanitizeAuditValue } = await loadMcpV2();
  const clean = sanitizeAuditValue({
    nome: "Teste",
    secret: "super-secret-hmac-123456789012345678901234567890",
    senha_inicial: "MinhaSenha123",
    midia_base64: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==",
    nested: { apiKey: "ttm_abcdef", normal: 42 },
  }) as any;

  assert.equal(clean.nome, "Teste");
  assert.match(clean.secret, /^<redacted/);
  assert.match(clean.senha_inicial, /^<redacted/);
  assert.match(clean.midia_base64, /^<redacted/);
  assert.match(clean.nested.apiKey, /^<redacted/);
  assert.equal(clean.nested.normal, 42);
});

test("mídia MCP: bloqueia URLs SSRF/HTTP/credenciais e extensões perigosas; permite upload base64 válido", async () => {
  // Bloqueios de URL insegura
  for (const bad of [
    "http://example.com/a.png",
    "https://localhost/a.png",
    "https://api.railway.internal/a.png",
    "https://user:pass@example.com/a.png",
    "https://example.com:8443/a.png",
  ]) {
    assert.throws(() => validateSafeMediaUrl(bad), FinanceDomainError, `Devia bloquear URL: ${bad}`);
  }

  // Bloqueio de extensão/MIME perigoso
  assert.throws(() => resolveAllowedMimeAndExt("text/html", "exploit.html"), FinanceDomainError);
  assert.throws(() => resolveAllowedMimeAndExt("image/svg+xml", "xss.svg"), FinanceDomainError);
  assert.throws(() => resolveAllowedMimeAndExt("application/x-msdownload", "virus.exe"), FinanceDomainError);

  // Upload base64 seguro em diretório temporário
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "teltech-mcp-media-"));
  try {
    const samplePdf = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF").toString("base64");
    const saved = await ingestMcpMedia({
      base64: `data:application/pdf;base64,${samplePdf}`,
      filename: "comprovante_teste.pdf",
      subdir: "receipts",
      uploadRoot: tmpDir,
    });
    assert.equal(saved.mimeType, "application/pdf");
    assert.equal(saved.mediaKind, "document");
    assert.match(saved.fileUrl, /^\/uploads\/receipts\/comprovante_teste-.*\.pdf$/);
    const stat = await fs.stat(saved.absPath);
    assert.ok(stat.size > 10);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("biblioteca dinâmica de API & MCP (/mcp-docs) gera payloads, boas práticas, webhooks HMAC e markdown para todas as 96 tools", async () => {
  const { buildFullMcpDocsPayload } = await import("../mcp/docs");
  const docs = buildFullMcpDocsPayload("https://leadger.teltech.com.br");

  assert.equal(docs.endpoint, "https://leadger.teltech.com.br/api/mcp");
  assert.equal(docs.totals.tools, docs.tools.length);
  assert.ok(docs.totals.tools >= 96, `Esperado >= 96 tools, obtido ${docs.totals.tools}`);
  assert.equal(docs.totals.resources, 6);
  assert.equal(docs.totals.prompts, 5);
  assert.ok(docs.bestPractices.length >= 6);
  assert.ok(docs.webhooks.events.length >= 4);
  assert.match(docs.museSystemPrompt, /confirmado: false/);
  assert.match(docs.markdownExport, /Biblioteca Oficial de API & MCP/);

  // Verificar que ferramentas Tier 2 possuem exemplos dry_run (confirmado=false) e confirmado (confirmado=true + idempotency_key)
  const baixa = docs.tools.find((t) => t.name === "lancamento_baixar");
  assert.ok(baixa);
  assert.equal(baixa.riskTier, "tier2_confirmed");
  assert.equal(baixa.examples.dryRunArgs.confirmado, false);
  assert.equal(baixa.examples.confirmedArgs?.confirmado, true);
  assert.ok(typeof baixa.examples.confirmedArgs?.idempotency_key === "string");
});

test("migração histórica MCP: venda_criar (gerar_cobrancas=false), lancamento_criar (data_pagamento + external_id), lancamentos_listar (external_id) e importacao_lote atômica", async () => {
  const { ALL_MCP_TOOLS } = await loadMcpV2();
  const { buildFullMcpDocsPayload } = await import("../mcp/docs");

  assert.ok(ALL_MCP_TOOLS.length >= 97, `Esperado >= 97 tools (com importacao_lote), obtido ${ALL_MCP_TOOLS.length}`);

  const vendaCriar = ALL_MCP_TOOLS.find((t) => t.name === "venda_criar");
  assert.ok(vendaCriar, "venda_criar deve estar registrada");
  assert.ok(vendaCriar.inputSchema.properties?.gerar_cobrancas, "venda_criar deve aceitar gerar_cobrancas");
  assert.equal(vendaCriar.inputSchema.properties?.gerar_cobrancas.default, true);
  assert.ok(vendaCriar.inputSchema.properties?.gerado_ate, "venda_criar deve aceitar gerado_ate");

  const lancCriar = ALL_MCP_TOOLS.find((t) => t.name === "lancamento_criar");
  assert.ok(lancCriar, "lancamento_criar deve estar registrada");
  for (const field of [
    "data_pagamento",
    "external_id",
    "contrato_id",
    "item_contrato_id",
    "competencia",
    "atualizar_saldo_conta",
    "silenciar_notificacoes",
  ]) {
    assert.ok(lancCriar.inputSchema.properties?.[field], `lancamento_criar deve aceitar ${field}`);
  }

  const lancListar = ALL_MCP_TOOLS.find((t) => t.name === "lancamentos_listar");
  assert.ok(lancListar?.inputSchema.properties?.external_id, "lancamentos_listar deve aceitar filtro external_id");

  const impLote = ALL_MCP_TOOLS.find((t) => t.name === "importacao_lote");
  assert.ok(impLote, "importacao_lote deve estar registrada");
  assert.equal(impLote.module, "financeiro");
  assert.equal(impLote.requiredScope, "financeiro:escrever");
  assert.equal(impLote.isWrite, true);
  assert.notEqual(impLote.requiresConfirmation, false, "importacao_lote deve ser Tier 2 com dry_run obrigatório");
  assert.ok(impLote.inputSchema.properties?.lancamentos, "importacao_lote deve exigir array lancamentos");
  assert.ok(impLote.inputSchema.properties?.atualizar_saldo_conta);
  assert.ok(impLote.inputSchema.properties?.ignorar_duplicados_external_id);
  assert.ok(impLote.inputSchema.properties?.silenciar_notificacoes);

  const docs = buildFullMcpDocsPayload("https://leadger.teltech.com.br");
  assert.ok(docs.totals.tools >= 97);
  const impDoc = docs.tools.find((t) => t.name === "importacao_lote");
  assert.ok(impDoc, "importacao_lote deve aparecer automaticamente na Biblioteca de API");
  assert.equal(impDoc.riskTier, "tier2_confirmed");
  assert.equal(impDoc.examples.dryRunArgs.confirmado, false);
  assert.equal(impDoc.examples.confirmedArgs?.confirmado, true);
});

test("correções Muse: produtos_gerenciar, socios_listar, escopos cruzados, saldo_atual em conta, atualizar_saldo_conta por item e handshake MCP Streamable HTTP", async () => {
  const { ALL_MCP_TOOLS, dispatchMcpRequest, createMcpRouter } = await loadMcpV2();
  const express = (await import("express")).default;
  const http = await import("node:http");

  assert.ok(ALL_MCP_TOOLS.length >= 99, `Esperado >= 99 tools (com produtos_gerenciar e socios_listar), obtido ${ALL_MCP_TOOLS.length}`);

  // Chave somente Financeiro + Clientes DEVE enxergar produtos_gerenciar, socios_listar, projetos_listar e projeto_criar
  const finPrincipal = makePrincipal(["financeiro:ler", "financeiro:escrever", "clientes:escrever"]);
  const listRes = await dispatchMcpRequest({ jsonrpc: "2.0", id: 100, method: "tools/list" }, finPrincipal);
  const visibleNames = new Set(((listRes?.result as any)?.tools ?? []).map((t: any) => t.name));
  for (const name of [
    "produtos_gerenciar",
    "socios_listar",
    "projetos_listar",
    "projeto_criar",
    "importacao_lote",
    "venda_gerenciar",
    "conta_bancaria_editar",
    "lancamento_editar",
  ]) {
    assert.ok(visibleNames.has(name), `Chave financeira deve enxergar a ferramenta "${name}"`);
  }

  // Verificar novos schemas de importacao_lote, conta_bancaria_editar e venda_gerenciar
  const impTool = ALL_MCP_TOOLS.find((t) => t.name === "importacao_lote")!;
  const itemProps = (impTool.inputSchema.properties?.lancamentos as any)?.items?.properties;
  assert.ok(itemProps?.atualizar_saldo_conta, "importacao_lote deve aceitar atualizar_saldo_conta por item");
  assert.deepEqual(itemProps?.conta_id?.type, ["string", "null"], "importacao_lote deve aceitar conta_id null/conta_geral");

  const contaEdit = ALL_MCP_TOOLS.find((t) => t.name === "conta_bancaria_editar")!;
  assert.ok(contaEdit.inputSchema.properties?.saldo_atual, "conta_bancaria_editar deve aceitar saldo_atual");

  const vendaGer = ALL_MCP_TOOLS.find((t) => t.name === "venda_gerenciar")!;
  assert.ok((vendaGer.inputSchema.properties?.acao?.enum ?? []).includes("editar"), "venda_gerenciar deve aceitar acao='editar'");

  // Testar handshake HTTP real (initialize + notifications/initialized + GET SSE 405 + DELETE 204 + Content-Length explícito)
  const testToken = "ttm_unit_handshake_token_1234567890";
  const prevEnv = process.env.MCP_API_KEYS;
  process.env.MCP_API_KEYS = JSON.stringify([
    {
      token: testToken,
      name: "Unit Handshake",
      actorLabel: "muse",
      workspaceId: "00000000-0000-0000-0000-000000000001",
      scopes: ["financeiro:ler"],
    },
  ]);

  const app = express();
  app.use(express.json());
  app.use("/api/mcp", createMcpRouter());
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/api/mcp`;

  try {
    // 1. POST initialize com negociação de protocolVersion
    const initResp = await fetch(baseUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${testToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "muse-test", version: "1.0" } },
      }),
    });
    assert.equal(initResp.status, 200);
    assert.ok(initResp.headers.get("mcp-session-id")?.startsWith("mcp-"), "initialize deve retornar Mcp-Session-Id");
    assert.equal(initResp.headers.get("mcp-protocol-version"), "2025-03-26");
    assert.ok(Number(initResp.headers.get("content-length")) > 20, "Resposta MCP deve incluir Content-Length explícito");
    const initJson = (await initResp.json()) as any;
    assert.equal(initJson.result.protocolVersion, "2025-03-26");
    assert.equal(initJson.result.serverInfo.name, "teltech-leadger-mcp");

    // 2. POST notifications/initialized deve responder 202 imediatamente
    const notifResp = await fetch(baseUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${testToken}`,
        "Content-Type": "application/json",
        "Mcp-Session-Id": initResp.headers.get("mcp-session-id")!,
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    assert.equal(notifResp.status, 202);

    // 3. GET com Accept: text/event-stream deve responder 405 imediatamente (evita trava de 30s em clientes MCP padrão)
    const sseResp = await fetch(baseUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${testToken}`,
        Accept: "text/event-stream",
      },
    });
    assert.equal(sseResp.status, 405);
    assert.match(sseResp.headers.get("allow") ?? "", /POST/);

    // 4. DELETE encerra sessão com 204
    const delResp = await fetch(baseUrl, { method: "DELETE" });
    assert.equal(delResp.status, 204);
  } finally {
    if (prevEnv === undefined) delete process.env.MCP_API_KEYS;
    else process.env.MCP_API_KEYS = prevEnv;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
