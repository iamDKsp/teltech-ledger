import {
  db,
  clientsTable,
  clientSalesTable,
  columnsTable,
  demoLeadsTable,
  financialAccountsTable,
  financialAuditLogsTable,
  financialTransactionsTable,
  goalsTable,
  inboundWebhookEntitiesTable,
  inboundWebhookEventsTable,
  meetingsTable,
  projectsTable,
  saleItemsTable,
  tasksTable,
  usersTable,
  whatsappMessagesTable,
  workspaceMembersTable,
} from "@workspace/db";
import { and, asc, desc, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import {
  FinanceDomainError,
  computeOverdueInfo,
  formatDateISO,
  formatTimestampSaoPaulo,
  moneyFields,
  todaySaoPauloISO,
} from "../services/finance-format";
import { sendPushNotificationToWorkspace } from "../services/push-notification";
import { loadActiveWebhookIntegrations, upsertDbWebhookIntegration } from "../services/webhook-config-store";
import { summarizeDemoLeadsForIntegration } from "../services/lead-cadence";
import { listMcpAuditLogs } from "./audit";
import { buildDryRunResponse, isUuid, resolveActorUserId, resolveProjectRequired } from "./helpers";
import { ingestMcpMedia } from "./media";
import type { McpToolDefinition } from "./types";

const CONFIRM_PROPS = {
  confirmado: { type: "boolean", description: "false (padrão) retorna prévia dry_run; true executa.", default: false },
  idempotency_key: { type: "string", description: "Chave única para idempotência." },
} as const;

export const SYSTEM_TOOLS: McpToolDefinition[] = [
  // 1. painel_executivo
  {
    name: "painel_executivo",
    module: "sistema",
    description:
      "Visão executiva consolidada de toda a empresa hoje: tarefas vencidas/hoje, reuniões próximas, metas ativas, projetos, WhatsApp não lidas, leads quentes e snapshot do caixa.",
    requiredScope: "sistema:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        dias_reunioes: { type: "number", description: "Janela futura de reuniões em dias (padrão: 7).", default: 7 },
      },
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const todayISO = todaySaoPauloISO();
      const now = new Date();
      const diasReunioes = Math.min(30, Math.max(1, Number(args.dias_reunioes ?? 7)));

      const [projects, members, goals, meetings, accounts, txs, unreadMsgs, leads] = await Promise.all([
        db.select().from(projectsTable).where(eq(projectsTable.workspaceId, wsId)),
        db
          .select({ id: usersTable.id, name: usersTable.name, role: workspaceMembersTable.role })
          .from(workspaceMembersTable)
          .innerJoin(usersTable, eq(workspaceMembersTable.userId, usersTable.id))
          .where(eq(workspaceMembersTable.workspaceId, wsId)),
        db.select().from(goalsTable).where(and(eq(goalsTable.workspaceId, wsId), eq(goalsTable.status, "active"))),
        db
          .select()
          .from(meetingsTable)
          .where(and(eq(meetingsTable.workspaceId, wsId), gte(meetingsTable.startTime, now)))
          .orderBy(asc(meetingsTable.startTime))
          .limit(10),
        db
          .select()
          .from(financialAccountsTable)
          .where(and(eq(financialAccountsTable.workspaceId, wsId), eq(financialAccountsTable.isActive, true))),
        db
          .select()
          .from(financialTransactionsTable)
          .where(and(eq(financialTransactionsTable.workspaceId, wsId), isNull(financialTransactionsTable.deletedAt))),
        db
          .select({ id: whatsappMessagesTable.id, senderPhone: whatsappMessagesTable.senderPhone })
          .from(whatsappMessagesTable)
          .where(and(eq(whatsappMessagesTable.workspaceId, wsId), eq(whatsappMessagesTable.direction, "inbound"), eq(whatsappMessagesTable.isRead, false))),
        db
          .select()
          .from(demoLeadsTable)
          .where(eq(demoLeadsTable.workspaceId, wsId))
          .orderBy(desc(demoLeadsTable.lastAccessAt))
          .limit(50)
          .catch(() => []),
      ]);

      const projectIds = projects.map((p) => p.id);
      const tasks = projectIds.length
        ? await db
            .select({
              id: tasksTable.id,
              title: tasksTable.title,
              priority: tasksTable.priority,
              dueDate: tasksTable.dueDate,
              projectId: tasksTable.projectId,
              columnTitle: columnsTable.title,
            })
            .from(tasksTable)
            .innerJoin(columnsTable, eq(columnsTable.id, tasksTable.columnId))
            .where(inArray(tasksTable.projectId, projectIds))
        : [];

      const isDoneCol = (title: string) => /conclu|done|finaliz/i.test(title || "");
      const pendingTasks = tasks.filter((t) => !isDoneCol(t.columnTitle));
      const overdueTasks = pendingTasks.filter((t) => t.dueDate && formatDateISO(t.dueDate)! < todayISO);
      const todayTasks = pendingTasks.filter((t) => t.dueDate && formatDateISO(t.dueDate) === todayISO);

      const saldoTotal = accounts.reduce((s, a) => s + a.currentBalance, 0);
      let vencidosReceber = 0;
      let vencidosReceberCount = 0;
      let vencidosPagar = 0;
      let vencidosPagarCount = 0;
      let alcadasPendentes = 0;
      for (const tx of txs) {
        if (tx.approvalStatus === "pending_approval") alcadasPendentes += 1;
        const ov = computeOverdueInfo(tx, todayISO);
        if (ov.atrasado) {
          if (tx.type === "inflow") {
            vencidosReceber += tx.amount;
            vencidosReceberCount += 1;
          } else {
            vencidosPagar += tx.amount;
            vencidosPagarCount += 1;
          }
        }
      }

      const cutoffMeet = new Date(now.getTime() + diasReunioes * 86400_000);
      const upcomingMeetings = meetings.filter((m) => m.startTime <= cutoffMeet);

      return {
        data_referencia: todayISO,
        workspace: {
          projetos_ativos: projects.length,
          membros: members.length,
        },
        tarefas: {
          pendentes_total: pendingTasks.length,
          atrasadas: overdueTasks.length,
          para_hoje: todayTasks.length,
          urgentes: pendingTasks.filter((t) => t.priority === "urgent" || t.priority === "high").length,
          lista_foco: [...overdueTasks, ...todayTasks].slice(0, 10).map((t) => ({
            id: t.id,
            titulo: t.title,
            prioridade: t.priority,
            prazo: formatDateISO(t.dueDate),
            coluna: t.columnTitle,
            projeto: projects.find((p) => p.id === t.projectId)?.name ?? null,
          })),
        },
        reunioes_proximas: upcomingMeetings.map((m) => ({
          id: m.id,
          titulo: m.title,
          inicio: formatTimestampSaoPaulo(m.startTime),
          fim: formatTimestampSaoPaulo(m.endTime),
          local: m.location,
        })),
        metas_ativas: {
          total: goals.length,
          objetivos: goals.filter((g) => g.type === "objective").length,
          key_results: goals.filter((g) => g.type === "key_result").length,
        },
        financeiro: ctx.principal.scopes.has("financeiro:ler")
          ? {
              saldo_contas: moneyFields(saldoTotal),
              contas_receber_vencidas: { quantidade: vencidosReceberCount, ...moneyFields(vencidosReceber) },
              contas_pagar_vencidas: { quantidade: vencidosPagarCount, ...moneyFields(vencidosPagar) },
              alcadas_pendentes: alcadasPendentes,
            }
          : { restrito: "Requer escopo financeiro:ler" },
        whatsapp: ctx.principal.scopes.has("whatsapp:ler")
          ? {
              mensagens_nao_lidas: unreadMsgs.length,
              conversas_nao_lidas: new Set(unreadMsgs.map((m) => m.senderPhone).filter(Boolean)).size,
            }
          : { restrito: "Requer escopo whatsapp:ler" },
        leads_demo: ctx.principal.scopes.has("leads:ler")
          ? {
              total_recentes: leads.length,
              em_cadencia: leads.filter((l) => l.status === "active_cadence").length,
              responderam: leads.filter((l) => l.status === "replied").length,
              convertidos: leads.filter((l) => l.status === "converted").length,
            }
          : { restrito: "Requer escopo leads:ler" },
      };
    },
  },

  // 2. sistema_buscar
  {
    name: "sistema_buscar",
    module: "sistema",
    description:
      "Busca global unificada em todo o sistema (projetos, tarefas, clientes, lançamentos financeiros, leads demo, reuniões, metas e membros) respeitando os escopos da chave.",
    requiredScope: "sistema:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        termo: { type: "string", description: "Texto a buscar (mínimo 2 caracteres)." },
        limite_por_tipo: { type: "number", description: "Máximo de resultados por entidade (padrão: 8, máx: 20).", default: 8 },
      },
      required: ["termo"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const termo = String(args.termo ?? "").trim().toLowerCase();
      if (termo.length < 2) throw new FinanceDomainError("validacao", "Informe 'termo' com ao menos 2 caracteres.");
      const lim = Math.min(20, Math.max(1, Number(args.limite_por_tipo ?? 8)));
      const matches = (v: unknown) => typeof v === "string" && v.toLowerCase().includes(termo);

      const results: Record<string, unknown[]> = {};

      if (ctx.principal.scopes.has("projetos:ler")) {
        const projects = await db.select().from(projectsTable).where(eq(projectsTable.workspaceId, wsId));
        results.projetos = projects
          .filter((p) => matches(p.name) || matches(p.status))
          .slice(0, lim)
          .map((p) => ({ id: p.id, nome: p.name, status: p.status, cor: p.color }));

        const projIds = projects.map((p) => p.id);
        if (projIds.length) {
          const tasks = await db.select().from(tasksTable).where(inArray(tasksTable.projectId, projIds));
          results.tarefas = tasks
            .filter((t) => matches(t.title) || matches(t.description))
            .slice(0, lim)
            .map((t) => ({ id: t.id, titulo: t.title, projeto_id: t.projectId, prioridade: t.priority, prazo: formatDateISO(t.dueDate) }));
        }

        const goals = await db.select().from(goalsTable).where(eq(goalsTable.workspaceId, wsId));
        results.metas = goals
          .filter((g) => matches(g.title) || matches(g.description))
          .slice(0, lim)
          .map((g) => ({ id: g.id, titulo: g.title, tipo: g.type, status: g.status }));

        const meetings = await db.select().from(meetingsTable).where(eq(meetingsTable.workspaceId, wsId));
        results.reunioes = meetings
          .filter((m) => matches(m.title) || matches(m.description) || matches(m.location))
          .slice(0, lim)
          .map((m) => ({ id: m.id, titulo: m.title, inicio: formatTimestampSaoPaulo(m.startTime) }));
      }

      if (ctx.principal.scopes.has("financeiro:ler")) {
        const clients = await db.select().from(clientsTable).where(eq(clientsTable.workspaceId, wsId));
        results.clientes = clients
          .filter((c) => matches(c.name) || matches(c.email) || matches(c.phone) || matches(c.document))
          .slice(0, lim)
          .map((c) => ({ id: c.id, nome: c.name, documento: c.document, telefone: c.phone, status: c.status }));

        const txs = await db
          .select()
          .from(financialTransactionsTable)
          .where(and(eq(financialTransactionsTable.workspaceId, wsId), isNull(financialTransactionsTable.deletedAt)))
          .orderBy(desc(financialTransactionsTable.dueDate))
          .limit(300);
        results.lancamentos = txs
          .filter((t) => matches(t.description) || matches(t.supplierName) || matches(t.notes))
          .slice(0, lim)
          .map((t) => ({ id: t.id, descricao: t.description, tipo: t.type, status: t.status, ...moneyFields(t.amount), vencimento: formatDateISO(t.dueDate) }));
      }

      if (ctx.principal.scopes.has("leads:ler")) {
        const leads = await db.select().from(demoLeadsTable).where(eq(demoLeadsTable.workspaceId, wsId)).catch(() => []);
        results.leads_demo = leads
          .filter((l) => matches(l.name) || matches(l.phone) || matches(l.email) || matches(l.source) || matches(l.notes))
          .slice(0, lim)
          .map((l) => ({ id: l.id, nome: l.name, telefone: l.phone, origem: l.source, status: l.status }));
      }

      if (ctx.principal.scopes.has("equipe:ler")) {
        const members = await db
          .select({ id: usersTable.id, name: usersTable.name, email: usersTable.email, role: workspaceMembersTable.role })
          .from(workspaceMembersTable)
          .innerJoin(usersTable, eq(workspaceMembersTable.userId, usersTable.id))
          .where(eq(workspaceMembersTable.workspaceId, wsId));
        results.membros = members
          .filter((m) => matches(m.name) || matches(m.email) || matches(m.role))
          .slice(0, lim);
      }

      const totalEncontrado = Object.values(results).reduce((s, arr) => s + arr.length, 0);
      return { termo, total_encontrado: totalEncontrado, resultados: results };
    },
  },

  // 3. midia_upload (Tier 1 — salva arquivo no volume persistente com SSRF guard)
  {
    name: "midia_upload",
    module: "sistema",
    description:
      "Faz upload seguro de imagem, PDF, áudio ou documento (por URL HTTPS com proteção SSRF ou base64 até 10 MB) para o volume persistente /uploads, retornando a URL para usar em tarefas, comprovantes ou WhatsApp.",
    requiredScope: "projetos:escrever",
    requiredScopesAny: ["projetos:escrever", "financeiro:escrever", "whatsapp:enviar", "sistema:admin"],
    isWrite: true,
    requiresConfirmation: false,
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL HTTPS pública do arquivo para baixar e armazenar." },
        base64: { type: "string", description: "Conteúdo em base64 (aceita data URL)." },
        nome_arquivo: { type: "string", description: "Nome sugerido com extensão (ex.: comprovante.pdf)." },
        mime_type: { type: "string", description: "MIME type (ex.: image/png, application/pdf, audio/ogg)." },
        pasta: { type: "string", enum: ["mcp", "receipts", "attachments", "whatsapp"], default: "mcp" },
        idempotency_key: { type: "string" },
      },
    },
    async execute(args) {
      const saved = await ingestMcpMedia({
        url: typeof args.url === "string" ? args.url : null,
        base64: typeof args.base64 === "string" ? args.base64 : null,
        filename: typeof args.nome_arquivo === "string" ? args.nome_arquivo : null,
        mimeType: typeof args.mime_type === "string" ? args.mime_type : null,
        subdir: typeof args.pasta === "string" ? args.pasta : "mcp",
      });
      return {
        ok: true,
        arquivo: {
          url: saved.fileUrl,
          nome: saved.fileName,
          mime_type: saved.mimeType,
          tipo_midia: saved.mediaKind,
          tamanho_bytes: saved.sizeBytes,
        },
      };
    },
  },

  // 4. auditoria_sistema_listar
  {
    name: "auditoria_sistema_listar",
    module: "sistema",
    description: "Consulta a trilha de auditoria unificada de TODAS as ações executadas via MCP em todos os módulos do sistema.",
    requiredScope: "sistema:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        modulo: { type: "string", description: "Filtrar por módulo (sistema, financeiro, projetos, tarefas, metas, reunioes, whatsapp, leads, equipe, integracoes)." },
        ferramenta: { type: "string", description: "Filtrar por nome exato da ferramenta." },
        ator: { type: "string", description: "Filtrar por ator (ex.: muse)." },
        status: { type: "string", enum: ["ok", "error", "denied"] },
        pagina: { type: "number", default: 1 },
        por_pagina: { type: "number", default: 25 },
      },
    },
    async execute(args, ctx) {
      return listMcpAuditLogs(ctx.principal.workspaceId, {
        module: typeof args.modulo === "string" ? args.modulo.trim() || null : null,
        toolName: typeof args.ferramenta === "string" ? args.ferramenta.trim() || null : null,
        actorLabel: typeof args.ator === "string" ? args.ator.trim() || null : null,
        status: typeof args.status === "string" ? args.status.trim() || null : null,
        pagina: args.pagina,
        por_pagina: args.por_pagina,
      });
    },
  },

  // 5. notificacao_push_enviar (Tier 2 — notificação externa no celular)
  {
    name: "notificacao_push_enviar",
    module: "integracoes",
    description: "Dispara uma notificação Web Push para os dispositivos PWA inscritos no workspace (ex.: alertas urgentes no celular dos sócios).",
    requiredScope: "sistema:admin",
    isWrite: true,
    requiresConfirmation: true,
    inputSchema: {
      type: "object",
      properties: {
        titulo: { type: "string", description: "Título da notificação push." },
        mensagem: { type: "string", description: "Corpo da notificação push." },
        rota: { type: "string", description: "Rota aberta ao tocar (ex.: /financeiro, /monitoramento, /funil-demo).", default: "/" },
        tag: { type: "string", description: "Tag de agrupamento (opcional)." },
        ...CONFIRM_PROPS,
      },
      required: ["titulo", "mensagem"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const titulo = String(args.titulo ?? "").trim();
      const mensagem = String(args.mensagem ?? "").trim();
      if (!titulo || !mensagem) throw new FinanceDomainError("validacao", "Informe 'titulo' e 'mensagem'.");
      const rota = typeof args.rota === "string" && args.rota.startsWith("/") ? args.rota : "/";
      const tag = typeof args.tag === "string" && args.tag.trim() ? args.tag.trim() : "muse-alert";

      if (!ctx.confirmed) {
        return buildDryRunResponse("notificacao_push_enviar", `Enviar push "${titulo}" para os dispositivos inscritos no workspace`, {
          titulo,
          mensagem,
          rota,
          tag,
        });
      }

      const result = await sendPushNotificationToWorkspace(wsId, {
        title: titulo,
        body: mensagem,
        icon: "/apple-touch-icon.png",
        badge: "/favicon-32x32.png",
        tag,
        data: { url: rota },
      });

      return { ok: true, dry_run: false, confirmado: true, enviados: result.sent, falhas: result.failed };
    },
  },

  // 6. webhooks_integracoes_listar
  {
    name: "webhooks_integracoes_listar",
    module: "integracoes",
    description: "Lista todas as integrações de webhooks de entrada configuradas no workspace, último evento processado, revisão e resumo de leads por origem.",
    requiredScope: "sistema:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        incluir_resumo_leads: { type: "boolean", default: true },
      },
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const configs = (await loadActiveWebhookIntegrations()).filter((i) => i.workspaceId === wsId);
      const [revRow] = await db
        .select({ revision: sql<number>`count(*)::int` })
        .from(inboundWebhookEventsTable)
        .where(eq(inboundWebhookEventsTable.workspaceId, wsId));

      const integracoes = [];
      for (const config of configs) {
        const [lastEvent] = await db
          .select({
            eventId: inboundWebhookEventsTable.eventId,
            eventType: inboundWebhookEventsTable.eventType,
            processedAt: inboundWebhookEventsTable.processedAt,
            outcome: sql<string>`${inboundWebhookEventsTable.result}->>'outcome'`,
          })
          .from(inboundWebhookEventsTable)
          .where(and(eq(inboundWebhookEventsTable.workspaceId, wsId), eq(inboundWebhookEventsTable.source, config.source)))
          .orderBy(desc(inboundWebhookEventsTable.id))
          .limit(1);

        let resumoLeads = null;
        if (args.incluir_resumo_leads !== false) {
          resumoLeads = await summarizeDemoLeadsForIntegration(config).catch(() => null);
        }

        integracoes.push({
          source: config.source,
          nome: config.name,
          endpoint: `/api/webhooks/inbound/${config.source}`,
          projeto_id: config.projectId,
          conta_id: config.accountId,
          ultimo_evento: lastEvent
            ? {
                event_id: lastEvent.eventId,
                tipo: lastEvent.eventType,
                resultado: lastEvent.outcome,
                processado_em: formatTimestampSaoPaulo(lastEvent.processedAt),
              }
            : null,
          resumo_leads: resumoLeads,
        });
      }

      return { revisao_eventos: revRow?.revision ?? 0, total: integracoes.length, integracoes };
    },
  },

  // 7. webhooks_integracao_gerenciar (Tier 2)
  {
    name: "webhooks_integracao_gerenciar",
    module: "integracoes",
    description:
      "Configura/atualiza uma integração de webhook de entrada (source, nome, secret, projeto e conta) ou vincula manualmente um ID externo a um cliente/assinatura existente.",
    requiredScope: "sistema:admin",
    isWrite: true,
    requiresConfirmation: true,
    inputSchema: {
      type: "object",
      properties: {
        acao: { type: "string", enum: ["configurar", "vincular_cliente"], description: "Operação desejada." },
        source: { type: "string", description: "Slug da origem (ex.: pdv_lojista)." },
        nome: { type: "string", description: "Nome amigável da integração (para configurar)." },
        secret: { type: "string", description: "Segredo HMAC com mínimo 32 caracteres (para configurar)." },
        projeto: { type: "string", description: "UUID ou nome/slug do projeto vinculado." },
        conta_id: { type: "string", description: "UUID opcional da conta bancária." },
        cliente_id: { type: "string", description: "UUID do cliente interno (para vincular_cliente)." },
        client_external_id: { type: "string", description: "ID externo do cliente no sistema de origem." },
        sale_item_id: { type: "string", description: "UUID opcional do item de mensalidade." },
        base_external_id: { type: "string", description: "ID externo opcional da base/assinatura." },
        ...CONFIRM_PROPS,
      },
      required: ["acao", "source"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const acao = String(args.acao);
      const source = String(args.source ?? "").trim();
      if (!source) throw new FinanceDomainError("validacao", "Informe 'source'.");

      if (acao === "configurar") {
        const nome = String(args.nome ?? "").trim();
        const secret = String(args.secret ?? "").trim();
        if (!nome) throw new FinanceDomainError("validacao", "Informe 'nome' da integração.");
        if (secret.length < 32) throw new FinanceDomainError("validacao", "O 'secret' HMAC deve ter no mínimo 32 caracteres.");
        const proj = args.projeto ? await resolveProjectRequired(wsId, args.projeto) : null;
        const accountId = args.conta_id ? (isUuid(args.conta_id) ? args.conta_id : (() => { throw new FinanceDomainError("validacao", "conta_id inválido."); })()) : null;

        if (!ctx.confirmed) {
          return buildDryRunResponse("webhooks_integracao_gerenciar", `Salvar integração de webhook "${source}" (${nome})`, {
            source,
            nome,
            projeto: proj ? { id: proj.id, nome: proj.name } : null,
            conta_id: accountId,
            secret: `<redacted len=${secret.length}>`,
          });
        }

        const actor = await resolveActorUserId(wsId, ctx.principal);
        const saved = await upsertDbWebhookIntegration({
          workspaceId: wsId,
          userId: actor.userId,
          source,
          name: nome,
          secret,
          projectId: proj?.id ?? null,
          accountId,
        });
        return { ok: true, dry_run: false, confirmado: true, integracao: saved };
      }

      if (acao === "vincular_cliente") {
        if (!isUuid(args.cliente_id)) throw new FinanceDomainError("validacao", "cliente_id inválido.");
        const clientExternalId = String(args.client_external_id ?? "").trim();
        if (!clientExternalId) throw new FinanceDomainError("validacao", "Informe 'client_external_id'.");
        const baseExternalId = typeof args.base_external_id === "string" && args.base_external_id.trim() ? args.base_external_id.trim() : null;
        const saleItemId = typeof args.sale_item_id === "string" && args.sale_item_id.trim() ? args.sale_item_id.trim() : null;
        if (Boolean(baseExternalId) !== Boolean(saleItemId)) {
          throw new FinanceDomainError("validacao", "Informe 'base_external_id' e 'sale_item_id' juntos.");
        }
        const config = (await loadActiveWebhookIntegrations()).find((c) => c.source === source && c.workspaceId === wsId);
        if (!config) throw new FinanceDomainError("nao_encontrado", `Integração "${source}" não encontrada neste workspace.`);

        if (!ctx.confirmed) {
          return buildDryRunResponse("webhooks_integracao_gerenciar", `Vincular cliente externo "${clientExternalId}" na integração "${source}"`, {
            source,
            cliente_id: args.cliente_id,
            client_external_id: clientExternalId,
            sale_item_id: saleItemId,
            base_external_id: baseExternalId,
          });
        }

        const actor = await resolveActorUserId(wsId, ctx.principal);
        await db.transaction(async (tx) => {
          const [client] = await tx
            .select({ id: clientsTable.id })
            .from(clientsTable)
            .where(and(eq(clientsTable.workspaceId, wsId), eq(clientsTable.id, String(args.cliente_id))))
            .limit(1);
          if (!client) throw new FinanceDomainError("nao_encontrado", "Cliente não encontrado no workspace.");

          const upsertLink = async (kind: string, extId: string, internalId: string, parentExtId: string | null) => {
            const [existing] = await tx
              .select()
              .from(inboundWebhookEntitiesTable)
              .where(
                and(
                  eq(inboundWebhookEntitiesTable.workspaceId, wsId),
                  eq(inboundWebhookEntitiesTable.source, config.source),
                  eq(inboundWebhookEntitiesTable.kind, kind),
                  eq(inboundWebhookEntitiesTable.externalId, extId),
                ),
              )
              .limit(1);
            if (existing) {
              if (existing.internalId !== internalId || existing.parentExternalId !== parentExtId) {
                throw new FinanceDomainError("conflito_estado", `ID externo "${extId}" já está vinculado a outro registro.`);
              }
              return;
            }
            await tx.insert(inboundWebhookEntitiesTable).values({
              workspaceId: wsId,
              source: config.source,
              kind,
              externalId: extId,
              internalId,
              parentExternalId: parentExtId,
              version: 0,
              payloadHash: "",
            });
          };

          await upsertLink("client", clientExternalId, client.id, null);
          if (saleItemId && baseExternalId) {
            if (!isUuid(saleItemId)) throw new FinanceDomainError("validacao", "sale_item_id inválido.");
            const [row] = await tx
              .select({ item: saleItemsTable, sale: clientSalesTable })
              .from(saleItemsTable)
              .innerJoin(clientSalesTable, eq(saleItemsTable.saleId, clientSalesTable.id))
              .where(
                and(
                  eq(saleItemsTable.id, saleItemId),
                  eq(saleItemsTable.workspaceId, wsId),
                  eq(clientSalesTable.clientId, client.id),
                ),
              )
              .limit(1);
            if (!row) throw new FinanceDomainError("nao_encontrado", "Item de mensalidade não pertence a este cliente.");
            await upsertLink("base", baseExternalId, row.item.id, clientExternalId);
            await tx.update(saleItemsTable).set({ billingSource: "external", updatedAt: new Date() }).where(eq(saleItemsTable.id, row.item.id));
          }
          await tx.insert(financialAuditLogsTable).values({
            workspaceId: wsId,
            userId: actor.userId,
            actorType: "mcp",
            actorLabel: ctx.principal.actorLabel,
            toolName: "webhooks_integracao_gerenciar",
            entityType: "webhook_link",
            action: "webhook_manual_link",
            details: JSON.stringify({ source, clientExternalId, cliente_id: args.cliente_id, saleItemId, baseExternalId }),
          });
        });

        return { ok: true, dry_run: false, confirmado: true, mensagem: "Vínculo salvo com sucesso." };
      }

      throw new FinanceDomainError("validacao", `Ação inválida: ${acao}`);
    },
  },
];
