import { ALL_MCP_TOOLS, FORBIDDEN_TOOL_NAMES, MCP_PROTOCOL_VERSION, MCP_SERVER_INFO } from "./server";
import { MCP_PROMPTS } from "./prompts";
import { MCP_RESOURCES } from "./resources";
import { ALL_MCP_MODULES, ALL_MCP_SCOPES, MCP_SCOPE_PRESETS, type JsonSchemaProperty, type McpToolDefinition } from "./types";

function sampleValueForProp(name: string, prop: JsonSchemaProperty): unknown {
  if (prop.default !== undefined) return prop.default;
  if (Array.isArray(prop.enum) && prop.enum.length > 0) return prop.enum[0];

  const lower = name.toLowerCase();
  const primaryType = Array.isArray(prop.type) ? prop.type[0] : prop.type;

  if (primaryType === "boolean") return lower === "confirmado" ? false : true;
  if (primaryType === "number" || primaryType === "integer") {
    if (lower.includes("mes") || lower === "dia" || lower.includes("billing")) return 10;
    if (lower.includes("pagina") && !lower.includes("por")) return 1;
    if (lower.includes("por_pagina") || lower.includes("limite")) return 25;
    if (lower.includes("valor") || lower.includes("preco") || lower.includes("salario")) return 350.0;
    if (lower.includes("aliquota")) return 6.0;
    if (lower.includes("duracao") || lower.includes("parcela")) return 6;
    return 1;
  }
  if (primaryType === "array") {
    if (prop.items) return [sampleValueForProp(`${name}_item`, prop.items)];
    return [];
  }
  if (primaryType === "object") {
    const obj: Record<string, unknown> = {};
    if (prop.properties) {
      for (const [k, v] of Object.entries(prop.properties)) {
        obj[k] = sampleValueForProp(k, v);
      }
    }
    return obj;
  }

  // Realistic Portuguese string samples
  if (lower === "mes" || lower === "competencia" || lower === "gerado_ate") return "2026-12";
  if (lower === "external_id") return "legado-tx-0001";
  if (lower.includes("data") || lower === "prazo" || lower === "vencimento" || lower === "de" || lower === "ate") {
    return lower.includes("inicio") || lower.includes("fim") ? "2026-12-18T10:00:00-03:00" : "2026-12-20";
  }
  if (lower === "idempotency_key") return "muse-20261217-001";
  if (lower.endsWith("_id") || lower === "id") return "00000000-0000-4000-8000-000000000001";
  if (lower.includes("telefone")) return "5514999999999";
  if (lower.includes("email")) return "contato@cliente.com.br";
  if (lower.includes("url")) return "https://exemplo.com.br/documento.pdf";
  if (lower.includes("motivo")) return "Ajuste operacional solicitado pelo sócio";
  if (lower.includes("projeto")) return "pdv_lojista";
  if (lower.includes("coluna")) return "Em Progresso";
  if (lower.includes("titulo")) return "Revisar integração Railway";
  if (lower.includes("descricao")) return "Descrição detalhada da operação";
  if (lower.includes("nome")) return "Cliente Exemplo Ltda";
  if (lower.includes("termo") || lower.includes("busca")) return "Teltech";
  if (lower.includes("texto") || lower.includes("mensagem")) return "Olá! Tudo bem? Segue a atualização combinada.";
  if (lower.includes("origem") || lower === "source") return "pdv_lojista";
  if (lower.includes("cor")) return "#7C5AC2";
  return "exemplo";
}

export function buildExampleArgsForTool(tool: McpToolDefinition, mode: "dry_run" | "confirmed" = "dry_run"): Record<string, unknown> {
  const props = tool.inputSchema.properties ?? {};
  const requiredSet = new Set(tool.inputSchema.required ?? []);
  const out: Record<string, unknown> = {};

  for (const [key, schema] of Object.entries(props)) {
    if (key === "confirmado" || key === "idempotency_key") continue;
    // Always include required fields + first few informative optional fields
    if (requiredSet.has(key) || Object.keys(out).length < 4) {
      out[key] = sampleValueForProp(key, schema);
    }
  }

  const isTier2 = tool.isWrite && tool.requiresConfirmation !== false;
  if ("confirmado" in props && (isTier2 || mode === "confirmed")) {
    out.confirmado = mode === "confirmed";
  }
  if ("idempotency_key" in props && (mode === "confirmed" || (tool.isWrite && !isTier2))) {
    out.idempotency_key = `${tool.name}-20261217-001`;
  }
  return out;
}

export const WEBHOOK_HMAC_DOCS = {
  endpoint_pattern: "/api/webhooks/inbound/:source",
  algorithm: "HMAC-SHA256",
  signature_formula: "hex(hmac_sha256(secret, `${timestamp}.${source}.${rawBody}`))",
  headers: [
    { name: "Content-Type", required: true, example: "application/json", desc: "Corpo UTF-8 exato usado na assinatura HMAC." },
    { name: "X-Teltech-Timestamp", required: true, example: "1797525600", desc: "Unix timestamp em segundos (tolerância de replay de ±5 minutos)." },
    { name: "X-Teltech-Signature", required: true, example: "sha256=<hex>", desc: "Assinatura HMAC-SHA256 calculada sobre `${timestamp}.${source}.${rawBody}`." },
    { name: "X-Teltech-Event-Id", required: true, example: "evt_20261217_0001", desc: "ID único do evento para idempotência garantida no banco." },
  ],
  events: [
    {
      event: "demo.lead_accessed",
      title: "Lead acessou demonstração (Funil Demo + Cadência WhatsApp)",
      description: "Registra ou atualiza lead no /funil-demo e inicia a régua provocativa automática no WhatsApp.",
      payload: {
        eventId: "evt_demo_001",
        eventType: "demo.lead_accessed",
        version: 1,
        occurredAt: "2026-12-17T13:30:00-03:00",
        data: {
          externalId: "lead-4821",
          name: "João Silva",
          phone: "5514998887766",
          email: "joao@lojaexemplo.com.br",
        },
      },
    },
    {
      event: "client.upserted",
      title: "Cadastro / atualização de cliente comercial",
      description: "Cria ou atualiza cliente no Financeiro mantendo vínculo externo sem duplicação (suporta foto segura em HTTPS).",
      payload: {
        eventId: "evt_cli_001",
        eventType: "client.upserted",
        version: 1,
        data: {
          externalId: "cli-901",
          name: "Loja Exemplo Ltda",
          document: "12345678000199",
          email: "financeiro@lojaexemplo.com.br",
          phone: "5514998887766",
          whatsappOptIn: true,
        },
      },
    },
    {
      event: "invoice.created",
      title: "Fatura / cobrança gerada no sistema externo",
      description: "Insere lançamento pendente na conta configurada da integração vinculando cliente e assinatura.",
      payload: {
        eventId: "evt_inv_001",
        eventType: "invoice.created",
        version: 1,
        data: {
          externalId: "inv-2026-12-901",
          clientExternalId: "cli-901",
          baseExternalId: "base-901",
          description: "Mensalidade PDV Lojista — 12/2026",
          amountCents: 29900,
          dueDate: "2026-12-25",
          referenceMonth: "2026-12",
        },
      },
    },
    {
      event: "invoice.paid",
      title: "Confirmação de pagamento de fatura externa",
      description: "Liquida a fatura automaticamente, credita o saldo da conta bancária e registra auditoria.",
      payload: {
        eventId: "evt_pay_001",
        eventType: "invoice.paid",
        version: 2,
        data: {
          externalId: "inv-2026-12-901",
          paidAt: "2026-12-20T14:15:00-03:00",
          amountCents: 29900,
          paymentMethod: "pix",
        },
      },
    },
  ],
};

export const MCP_BEST_PRACTICES = [
  {
    id: "two_step_tier2",
    title: "1. Fluxo obrigatório em 2 passos para ações Tier 2",
    badge: "Crítico",
    summary:
      "Toda operação financeira, envio externo (WhatsApp/Push), alteração de automação, gestão de membros, webhooks e exclusões opera em modo dry_run quando confirmado=false (padrão).",
    rules: [
      "Passo 1: chame a ferramenta com confirmado=false (ou omitido). O servidor NÃO grava nada e devolve previa + resumo_humano.",
      "Passo 2: apresente a prévia ao usuário. Somente após aprovação explícita, reenvie com confirmado=true e uma idempotency_key única.",
      "Ações Tier 1 (criar/editar/mover tarefa, subtarefas, comentários, timer, metas, reuniões, notas de lead) executam diretamente sem precisar de 2 passos.",
    ],
  },
  {
    id: "idempotency",
    title: "2. Idempotência obrigatória em escritas e retries",
    badge: "Segurança",
    summary:
      "Passe sempre um idempotency_key determinístico (ex.: baixa-roni-2026-12-17) em chamadas de escrita (Tier 1 e Tier 2).",
    rules: [
      "Se a rede cair e a Muse repetir exatamente a mesma chamada com a mesma idempotency_key, o servidor devolve a resposta salva com idempotent_replay=true sem duplicar lançamentos, tarefas ou mensagens.",
      "Reutilizar a mesma idempotency_key com parâmetros diferentes retorna erro estruturado conflito_estado.",
    ],
  },
  {
    id: "context_filter",
    title: "3. Otimização de contexto com ?modulos= e escopos",
    badge: "Performance",
    summary:
      "O catálogo completo reúne ferramentas organizadas em 10 módulos. Você pode reduzir o consumo de tokens filtrando por escopo da chave ou via querystring.",
    rules: [
      "Use /api/mcp para carregar todas as ferramentas liberadas nos escopos da chave.",
      "Use /api/mcp?modulos=financeiro,whatsapp ou /api/mcp?modulos=projetos,tarefas para agentes especializados.",
      "Comece com o preset 'Somente Leitura Total' e promova para 'Operação Diária' ou 'Super Muse' com 1 clique em Configurações → Integrações.",
    ],
  },
  {
    id: "formats",
    title: "4. Dinheiro, Datas e Paginação padronizados",
    badge: "Contrato",
    summary: "Evite erros de ponto flutuante e deriva de fuso horário seguindo o formato canônico do servidor.",
    rules: [
      "Valores monetários sempre retornam valor (decimal 2 casas, ex.: 300) e valor_centavos (inteiro exato, ex.: 30000). Em escritas, aceita valor em reais (300 ou '300,00') ou valor_centavos.",
      "Datas civis usam ISO YYYY-MM-DD (ex.: 2026-12-20). Timestamps sempre usam America/Sao_Paulo (-03:00).",
      "Listagens são paginadas com pagina (padrão 1) e por_pagina (máximo rígido de 100 itens por chamada).",
    ],
  },
  {
    id: "red_lines",
    title: "5. Travas vermelhas permanentes (bloqueadas no MCP)",
    badge: "Governança",
    summary: "Mesmo com o preset Super Muse (14 escopos), 3 ações críticas permanecem restritas exclusivamente à interface web.",
    rules: [
      "Reset total da base financeira (/api/finance/reset-all) nunca existe no MCP.",
      "Criar, editar ou revogar chaves MCP (mcp_api_keys) só é permitido pela tela web para impedir auto-escalada de privilégios.",
      "Trocar a senha de um usuário existente via membro_gerenciar é recusado com erro sem_permissao.",
    ],
  },
  {
    id: "media_ssrf",
    title: "6. Envio seguro de mídia e anexos (URL ou Base64)",
    badge: "Mídia",
    summary: "Use midia_upload (ou passe midia_url / midia_base64 direto em tarefa_colaborar e whatsapp_enviar_mensagem).",
    rules: [
      "Tamanho máximo de 10 MB; extensões permitidas: JPG, PNG, WEBP, GIF, PDF, OGG, MP3, M4A, WAV, CSV, TXT, XLS/XLSX e DOC/DOCX.",
      "URLs exigem HTTPS padrão (porta 443), sem redirecionamentos e passam por proteção SSRF (IPs locais/privados bloqueados).",
      "Os arquivos ficam persistidos no volume /app/public/uploads e são servidos em /uploads/....",
    ],
  },
  {
    id: "historical_migration",
    title: "7. Migração histórica sem duplicidade (contratos + importacao_lote)",
    badge: "Migração",
    summary:
      "Ao importar clientes, contratos e lançamentos legados, evite gerar mensalidades duplicadas e preserve datas de pagamento antigas.",
    rules: [
      "Cadastre produtos/projetos (PDV, SHARK etc.) via produtos_gerenciar (acao='criar') e consulte UUIDs dos sócios via socios_listar antes de importar.",
      "Crie contratos históricos via venda_criar com gerar_cobrancas=false (e opcionalmente gerado_ate='YYYY-MM') para gravar apenas o contrato/itens sem criar cobranças duplicadas.",
      "Use importacao_lote (até 200 lançamentos por lote, transação ACID única com prévia dry_run) com status='liquidado', data_pagamento antiga, external_id único, conta_id='conta_geral'/null ou atualizar_saldo_conta=false por item para histórico legado que não deve inflar o saldo bancário atual.",
      "O servidor dedupe automaticamente por (workspace_id, external_id), silencia alertas/recibos de WhatsApp e projeta o impacto exato no saldo de cada conta antes da confirmação.",
    ],
  },
  {
    id: "client_message_confirmation",
    title: "8. Confirmação explícita antes de enviar mensagem ao cliente (Enable/Disable)",
    badge: "WhatsApp",
    summary:
      "Quando perguntar_antes_enviar_cliente=true (padrão global em Configurações → WhatsApp e whatsapp_admin_gerenciar), toda ação que envia WhatsApp ao cliente exige enviar_mensagem_cliente=true ou false.",
    rules: [
      "Aplica-se a baixas (lancamento_baixar, whatsapp_conversa_agir, regularizacao_aplicar_lote), lançamentos já liquidados (lancamento_criar), cobranças (cobranca_enviar_whatsapp), envios diretos (whatsapp_enviar_mensagem, whatsapp_enviar_pix) e cadência de leads (lead_demo_agir).",
      "No dry_run (confirmado=false), o servidor retorna o bloco mensagem_cliente com a prévia do texto e a pergunta ao usuário.",
      "Ao confirmar (confirmado=true), informe enviar_mensagem_cliente=true para disparar a mensagem ou enviar_mensagem_cliente=false para executar a ação sem enviar mensagem ao cliente (ou cancelar envios diretos).",
      "Para ligar/desligar globalmente a exigência via MCP, use whatsapp_admin_gerenciar(acao='atualizar_configuracoes', perguntar_antes_enviar_cliente=true|false).",
    ],
  },
];

export const MCP_ERROR_CODES = [
  { codigo: "validacao", http: 400, quando: "Parâmetro obrigatório ausente, UUID inválido, data malformada, arquivo/URL não permitido." },
  { codigo: "nao_encontrado", http: 404, quando: "ID, projeto, cliente, tarefa, lançamento ou ferramenta inexistente no workspace." },
  { codigo: "conflito_estado", http: 409, quando: "Baixa duplicada, estorno de pendente, idempotency_key reutilizada com parâmetros diferentes, timer já parado." },
  { codigo: "sem_permissao", http: 403, quando: "Chave Bearer sem o escopo necessário ou tentativa de violar uma trava vermelha." },
];

export function buildFullMcpDocsPayload(baseOrigin = "https://leadger.teltech.com.br") {
  const cleanOrigin = baseOrigin.replace(/\/$/, "");
  const mcpEndpoint = `${cleanOrigin}/api/mcp`;

  const tools = ALL_MCP_TOOLS.map((t) => {
    const riskTier = !t.isWrite
      ? "read"
      : t.requiresConfirmation === false
        ? "tier1_direct"
        : "tier2_confirmed";
    const requiredSet = new Set(t.inputSchema.required ?? []);
    const parameters = Object.entries(t.inputSchema.properties ?? {}).map(([name, schema]) => ({
      name,
      type: Array.isArray(schema.type) ? schema.type.join(" | ") : (schema.type ?? "any"),
      required: requiredSet.has(name),
      enum: schema.enum ?? null,
      default: schema.default ?? null,
      description: schema.description ?? "",
    }));

    const dryRunArgs = buildExampleArgsForTool(t, "dry_run");
    const confirmedArgs = t.isWrite ? buildExampleArgsForTool(t, "confirmed") : null;

    return {
      name: t.name,
      module: t.module ?? "financeiro",
      description: t.description,
      requiredScope: t.requiredScope,
      requiredScopesAny: t.requiredScopesAny ?? [t.requiredScope],
      isWrite: t.isWrite,
      riskTier,
      destructive: Boolean(t.destructive),
      parameters,
      examples: {
        dryRunArgs,
        confirmedArgs,
        rpcDryRun: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: t.name, arguments: dryRunArgs },
        },
        rpcConfirmed: confirmedArgs
          ? {
              jsonrpc: "2.0",
              id: 2,
              method: "tools/call",
              params: { name: t.name, arguments: confirmedArgs },
            }
          : null,
      },
    };
  });

  const resources = MCP_RESOURCES.map((r) => ({
    uri: r.uri,
    name: r.name,
    description: r.description,
    mimeType: r.mimeType,
    requiredScope: r.requiredScope,
    rpcRead: {
      jsonrpc: "2.0",
      id: 1,
      method: "resources/read",
      params: { uri: r.uri },
    },
  }));

  const prompts = MCP_PROMPTS.map((p) => {
    const sampleArgs: Record<string, string> = {};
    for (const a of p.arguments ?? []) {
      sampleArgs[a.name] = a.name === "mes" ? "2026-12" : "pdv_lojista";
    }
    return {
      name: p.name,
      description: p.description,
      requiredScope: p.requiredScope ?? "sistema:ler",
      arguments: p.arguments ?? [],
      rpcGet: {
        jsonrpc: "2.0",
        id: 1,
        method: "prompts/get",
        params: { name: p.name, arguments: sampleArgs },
      },
    };
  });

  const moduleCounts: Record<string, number> = {};
  for (const t of tools) {
    moduleCounts[t.module] = (moduleCounts[t.module] ?? 0) + 1;
  }

  return {
    server: MCP_SERVER_INFO,
    protocolVersion: MCP_PROTOCOL_VERSION,
    endpoint: mcpEndpoint,
    aliasEndpoint: `${cleanOrigin}/mcp`,
    healthEndpoint: `${cleanOrigin}/api/mcp/health`,
    modules: ALL_MCP_MODULES,
    moduleCounts,
    scopes: ALL_MCP_SCOPES,
    presets: MCP_SCOPE_PRESETS,
    forbiddenRedLines: Array.from(FORBIDDEN_TOOL_NAMES),
    errorCodes: MCP_ERROR_CODES,
    bestPractices: MCP_BEST_PRACTICES,
    webhooks: WEBHOOK_HMAC_DOCS,
    totals: {
      tools: tools.length,
      readTools: tools.filter((t) => !t.isWrite).length,
      tier1WriteTools: tools.filter((t) => t.riskTier === "tier1_direct").length,
      tier2WriteTools: tools.filter((t) => t.riskTier === "tier2_confirmed").length,
      resources: resources.length,
      prompts: prompts.length,
    },
    tools,
    resources,
    prompts,
    museSystemPrompt: buildMuseSystemPrompt(mcpEndpoint),
    markdownExport: buildMarkdownReference(mcpEndpoint, tools, resources, prompts),
  };
}

export function buildMuseSystemPrompt(mcpEndpoint: string): string {
  return [
    "# Instruções Operacionais — Muse × Teltech Ledger MCP v2.0",
    "",
    `Você está conectada ao servidor MCP oficial do **Teltech Ledger** em \`${mcpEndpoint}\`.`,
    "",
    "## Regras Obrigatórias de Operação",
    "1. **Comece lendo antes de agir**: use `painel_executivo`, `sistema_buscar` ou os MCP Resources (`teltech://resumo-hoje`, `teltech://projetos`, `teltech://whatsapp/nao-lidas`) para obter IDs reais — nunca invente UUIDs.",
    "2. **Ações Tier 1 (execução direta)**: criar/editar/mover tarefas no Kanban, subtarefas, comentários, cronômetro, metas, reuniões e notas/status de lead podem ser executadas diretamente quando o usuário pedir.",
    "3. **Ações Tier 2 (SEMPRE em 2 passos)**: Financeiro, envios de WhatsApp/Pix/Push, edição de réguas/cadências, membros, webhooks e QUALQUER exclusão DEVEM ser chamados primeiro com `confirmado: false`. Mostre a prévia (`resumo_humano` + valores/destinatários) ao usuário e só envie `confirmado: true` + `idempotency_key` única após aprovação explícita.",
    "4. **Travas vermelhas**: nunca tente resetar base, criar/revogar chaves MCP nem alterar senha de terceiros — oriente o usuário a fazer pela interface web.",
    "5. **Dinheiro e datas**: informe valores em reais (`R$`) com clareza; datas no padrão `YYYY-MM-DD` e fuso `America/Sao_Paulo`.",
    "6. **Auditoria**: todas as suas chamadas ficam registradas em Configurações → Integrações → Auditoria da Muse.",
  ].join("\n");
}

function buildMarkdownReference(
  mcpEndpoint: string,
  tools: Array<{ name: string; module: string; riskTier: string; requiredScope: string; description: string }>,
  resources: Array<{ uri: string; requiredScope: string; description: string }>,
  prompts: Array<{ name: string; requiredScope: string; description: string }>,
): string {
  const lines: string[] = [
    `# Biblioteca Oficial de API & MCP — Teltech Ledger (${MCP_SERVER_INFO.version})`,
    "",
    `- **Endpoint MCP (Streamable HTTP JSON-RPC 2.0)**: \`${mcpEndpoint}\``,
    `- **Autenticação**: \`Authorization: Bearer ttm_<sua_chave>\``,
    `- **Total**: ${tools.length} ferramentas · ${resources.length} Resources · ${prompts.length} Prompts`,
    "",
    "## Boas Práticas",
    ...MCP_BEST_PRACTICES.flatMap((bp) => [`### ${bp.title}`, bp.summary, ...bp.rules.map((r) => `- ${r}`), ""]),
    "## Ferramentas por Módulo",
  ];

  for (const mod of ALL_MCP_MODULES) {
    const modTools = tools.filter((t) => t.module === mod);
    if (modTools.length === 0) continue;
    lines.push(`### Módulo: \`${mod}\` (${modTools.length} tools)`, "");
    for (const t of modTools) {
      const badge = t.riskTier === "read" ? "LEITURA" : t.riskTier === "tier1_direct" ? "TIER 1 DIRETO" : "TIER 2 DRY_RUN";
      lines.push(`- **\`${t.name}\`** [${badge} · escopo \`${t.requiredScope}\`]: ${t.description}`);
    }
    lines.push("");
  }

  lines.push("## MCP Resources", ...resources.map((r) => `- \`${r.uri}\` (\`${r.requiredScope}\`) — ${r.description}`), "");
  lines.push("## MCP Prompts", ...prompts.map((p) => `- \`${p.name}\` (\`${p.requiredScope}\`) — ${p.description}`), "");
  return lines.join("\n");
}
