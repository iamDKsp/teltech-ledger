import {
  db,
  columnsTable,
  projectMessagesTable,
  projectsTable,
  subtasksTable,
  tagsTable,
  taskAssigneesTable,
  taskAttachmentsTable,
  tasksTable,
  taskTagsTable,
  usersTable,
} from "@workspace/db";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { FinanceDomainError, formatDateISO, formatTimestampSaoPaulo } from "../services/finance-format";
import {
  assertScope,
  buildDryRunResponse,
  isUuid,
  normalizeSlug,
  requireReason,
  resolveActorUserId,
  resolveColumnForProject,
  resolveProjectRequired,
} from "./helpers";
import type { McpToolDefinition } from "./types";

const TAG_COLORS = ["purple", "yellow", "gray", "blue", "pink", "red"] as const;
type TagColor = (typeof TAG_COLORS)[number];

function normalizeTagColor(raw: unknown): TagColor {
  const s = String(raw ?? "gray").trim().toLowerCase();
  const map: Record<string, TagColor> = {
    roxo: "purple",
    purple: "purple",
    amarelo: "yellow",
    yellow: "yellow",
    cinza: "gray",
    gray: "gray",
    azul: "blue",
    blue: "blue",
    rosa: "pink",
    pink: "pink",
    vermelho: "red",
    red: "red",
  };
  return map[s] ?? "gray";
}

const CONFIRM_PROPS = {
  confirmado: { type: "boolean", description: "Necessário =true apenas em exclusões ou ações destrutivas.", default: false },
  idempotency_key: { type: "string", description: "Chave opcional de idempotência." },
} as const;

export const PROJECT_TOOLS: McpToolDefinition[] = [
  // 1. projetos_listar
  {
    name: "projetos_listar",
    module: "projetos",
    description: "Lista todos os projetos/produtos do workspace com status, cor, favorito e contagem de colunas e tarefas.",
    requiredScope: "projetos:ler",
    requiredScopesAny: ["projetos:ler", "financeiro:ler", "clientes:escrever"],
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        busca: { type: "string", description: "Filtrar por nome ou status." },
        apenas_favoritos: { type: "boolean", default: false },
      },
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const projects = await db
        .select()
        .from(projectsTable)
        .where(eq(projectsTable.workspaceId, wsId))
        .orderBy(desc(projectsTable.isFavorite), asc(projectsTable.name));

      const projectIds = projects.map((p) => p.id);
      const [cols, tasks] = projectIds.length
        ? await Promise.all([
            db.select({ id: columnsTable.id, projectId: columnsTable.projectId, title: columnsTable.title }).from(columnsTable).where(inArray(columnsTable.projectId, projectIds)),
            db.select({ id: tasksTable.id, projectId: tasksTable.projectId, columnId: tasksTable.columnId }).from(tasksTable).where(inArray(tasksTable.projectId, projectIds)),
          ])
        : [[], []];

      const colMap = new Map(cols.map((c) => [c.id, c.title]));
      const search = typeof args.busca === "string" ? args.busca.trim().toLowerCase() : "";
      const onlyFav = args.apenas_favoritos === true;

      const filtered = projects.filter((p) => {
        if (onlyFav && !p.isFavorite) return false;
        if (search && !p.name.toLowerCase().includes(search) && !p.status.toLowerCase().includes(search)) return false;
        return true;
      });

      return {
        total: filtered.length,
        projetos: filtered.map((p) => {
          const pTasks = tasks.filter((t) => t.projectId === p.id);
          const doneCount = pTasks.filter((t) => /conclu|done|finaliz/i.test(colMap.get(t.columnId) || "")).length;
          return {
            id: p.id,
            nome: p.name,
            slug: normalizeSlug(p.name),
            status: p.status,
            cor: p.color,
            icone: p.icon,
            favorito: p.isFavorite,
            colunas_count: cols.filter((c) => c.projectId === p.id).length,
            tarefas_total: pTasks.length,
            tarefas_concluidas: doneCount,
            tarefas_pendentes: pTasks.length - doneCount,
            criado_em: formatTimestampSaoPaulo(p.createdAt),
          };
        }),
      };
    },
  },

  // 2. projeto_obter_board
  {
    name: "projeto_obter_board",
    module: "projetos",
    description:
      "Retorna o board Kanban completo de um projeto: colunas ordenadas, tarefas com responsáveis/tags/subtarefas, tags disponíveis e estatísticas.",
    requiredScope: "projetos:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        projeto: { type: "string", description: "UUID, nome ou slug do projeto." },
        cliente_id: { type: "string", description: "Filtrar tarefas por cliente_id opcional." },
      },
      required: ["projeto"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const proj = await resolveProjectRequired(wsId, args.projeto);

      const [columns, rawTasks, tags] = await Promise.all([
        db.select().from(columnsTable).where(eq(columnsTable.projectId, proj.id)).orderBy(asc(columnsTable.position)),
        db.select().from(tasksTable).where(eq(tasksTable.projectId, proj.id)).orderBy(asc(tasksTable.position)),
        db.select().from(tagsTable).where(eq(tagsTable.projectId, proj.id)).orderBy(asc(tagsTable.label)),
      ]);

      const tasks = args.cliente_id && isUuid(args.cliente_id) ? rawTasks.filter((t) => t.clientId === args.cliente_id) : rawTasks;
      const taskIds = tasks.map((t) => t.id);

      const [assignees, taskTags, subtasks] = taskIds.length
        ? await Promise.all([
            db
              .select({ taskId: taskAssigneesTable.taskId, id: usersTable.id, name: usersTable.name })
              .from(taskAssigneesTable)
              .innerJoin(usersTable, eq(taskAssigneesTable.userId, usersTable.id))
              .where(inArray(taskAssigneesTable.taskId, taskIds)),
            db
              .select({ taskId: taskTagsTable.taskId, id: tagsTable.id, label: tagsTable.label, color: tagsTable.color })
              .from(taskTagsTable)
              .innerJoin(tagsTable, eq(taskTagsTable.tagId, tagsTable.id))
              .where(inArray(taskTagsTable.taskId, taskIds)),
            db.select().from(subtasksTable).where(inArray(subtasksTable.taskId, taskIds)),
          ])
        : [[], [], []];

      const colStats = columns.map((col) => {
        const colTasks = tasks.filter((t) => t.columnId === col.id);
        return {
          id: col.id,
          titulo: col.title,
          posicao: col.position,
          tarefas_count: colTasks.length,
          tarefas: colTasks.map((t) => {
            const subs = subtasks.filter((s) => s.taskId === t.id);
            return {
              id: t.id,
              titulo: t.title,
              prioridade: t.priority,
              prazo: formatDateISO(t.dueDate),
              horas_estimadas: t.estimatedHours,
              cliente_id: t.clientId,
              posicao: t.position,
              responsaveis: assignees.filter((a) => a.taskId === t.id).map((a) => ({ id: a.id, nome: a.name })),
              tags: taskTags.filter((tg) => tg.taskId === t.id).map((tg) => ({ id: tg.id, nome: tg.label, cor: tg.color })),
              subtarefas_resumo: { total: subs.length, concluidas: subs.filter((s) => s.completed).length },
            };
          }),
        };
      });

      const doneTotal = colStats
        .filter((c) => /conclu|done|finaliz/i.test(c.titulo))
        .reduce((s, c) => s + c.tarefas_count, 0);

      return {
        projeto: { id: proj.id, nome: proj.name, slug: normalizeSlug(proj.name), cor: proj.color, status: proj.status },
        estatisticas: {
          total_tarefas: tasks.length,
          concluidas: doneTotal,
          pendentes: tasks.length - doneTotal,
          progresso_percentual: tasks.length > 0 ? Math.round((doneTotal / tasks.length) * 100) : 0,
        },
        tags: tags.map((t) => ({ id: t.id, nome: t.label, cor: t.color })),
        colunas: colStats,
      };
    },
  },

  // 3. projeto_criar (Tier 1 — execução direta)
  {
    name: "projeto_criar",
    module: "projetos",
    description: "Cria um novo projeto/produto no workspace (com colunas Kanban padrão opcionais). Execução direta (Tier 1).",
    requiredScope: "projetos:escrever",
    requiredScopesAny: ["projetos:escrever", "financeiro:escrever", "clientes:escrever"],
    isWrite: true,
    requiresConfirmation: false,
    inputSchema: {
      type: "object",
      properties: {
        nome: { type: "string", description: "Nome do projeto." },
        cor: { type: "string", description: "Cor hex (padrão #7C5AC2)." },
        icone: { type: "string" },
        status: { type: "string", default: "Em andamento" },
        favorito: { type: "boolean", default: false },
        colunas_iniciais: {
          type: "array",
          description: "Colunas Kanban iniciais (padrão: A Fazer, Em Progresso, Em Revisão, Concluído).",
          items: { type: "string" },
        },
        idempotency_key: { type: "string" },
      },
      required: ["nome"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const nome = String(args.nome ?? "").trim();
      if (nome.length < 2) throw new FinanceDomainError("validacao", "Informe 'nome' do projeto com ao menos 2 caracteres.");
      const actor = await resolveActorUserId(wsId, ctx.principal);

      const defaultCols =
        Array.isArray(args.colunas_iniciais) && args.colunas_iniciais.length > 0
          ? args.colunas_iniciais.map((c) => String(c).trim()).filter(Boolean)
          : ["A Fazer", "Em Progresso", "Em Revisão", "Concluído"];

      const created = await db.transaction(async (tx) => {
        const [proj] = await tx
          .insert(projectsTable)
          .values({
            workspaceId: wsId,
            name: nome,
            color: typeof args.cor === "string" && args.cor.trim() ? args.cor.trim() : "#7C5AC2",
            icon: typeof args.icone === "string" ? args.icone.trim() || null : null,
            status: typeof args.status === "string" && args.status.trim() ? args.status.trim() : "Em andamento",
            isFavorite: args.favorito === true,
            createdBy: actor.userId,
          })
          .returning();

        const cols = await tx
          .insert(columnsTable)
          .values(defaultCols.map((title, idx) => ({ projectId: proj.id, title, position: idx })))
          .returning();

        return { proj, cols };
      });

      return {
        ok: true,
        projeto: {
          id: created.proj.id,
          nome: created.proj.name,
          slug: normalizeSlug(created.proj.name),
          status: created.proj.status,
          cor: created.proj.color,
          favorito: created.proj.isFavorite,
          colunas: created.cols.map((c) => ({ id: c.id, titulo: c.title, posicao: c.position })),
        },
      };
    },
  },

  // 4. projeto_editar (Tier 1 — execução direta)
  {
    name: "projeto_editar",
    module: "projetos",
    description: "Edita nome, cor, ícone, status ou favorito de um projeto existente. Execução direta (Tier 1).",
    requiredScope: "projetos:escrever",
    isWrite: true,
    requiresConfirmation: false,
    inputSchema: {
      type: "object",
      properties: {
        projeto: { type: "string", description: "UUID, nome ou slug do projeto." },
        nome: { type: "string" },
        cor: { type: "string" },
        icone: { type: "string" },
        status: { type: "string" },
        favorito: { type: "boolean" },
        idempotency_key: { type: "string" },
      },
      required: ["projeto"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const proj = await resolveProjectRequired(wsId, args.projeto);
      const updates: Record<string, unknown> = { updatedAt: new Date() };
      if (args.nome !== undefined) updates.name = String(args.nome).trim();
      if (args.cor !== undefined) updates.color = String(args.cor).trim();
      if (args.icone !== undefined) updates.icon = args.icone ? String(args.icone).trim() : null;
      if (args.status !== undefined) updates.status = String(args.status).trim();
      if (args.favorito !== undefined) updates.isFavorite = Boolean(args.favorito);

      const [updated] = await db.update(projectsTable).set(updates).where(eq(projectsTable.id, proj.id)).returning();
      return {
        ok: true,
        projeto: {
          id: updated.id,
          nome: updated.name,
          slug: normalizeSlug(updated.name),
          status: updated.status,
          cor: updated.color,
          favorito: updated.isFavorite,
        },
      };
    },
  },

  // 5. projeto_excluir (Tier 2 — sistema:admin + confirmado=true + motivo)
  {
    name: "projeto_excluir",
    module: "projetos",
    description: "Exclui permanentemente um projeto e suas colunas/tarefas em cascata. Requer sistema:admin, confirmado=true e motivo.",
    requiredScope: "sistema:admin",
    isWrite: true,
    requiresConfirmation: true,
    destructive: true,
    inputSchema: {
      type: "object",
      properties: {
        projeto: { type: "string", description: "UUID, nome ou slug do projeto." },
        motivo: { type: "string", description: "Motivo obrigatório da exclusão." },
        ...CONFIRM_PROPS,
      },
      required: ["projeto", "motivo"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const proj = await resolveProjectRequired(wsId, args.projeto);
      const motivo = requireReason(args, `excluir projeto "${proj.name}"`);

      const [colCount] = await db.select({ c: sql<number>`count(*)::int` }).from(columnsTable).where(eq(columnsTable.projectId, proj.id));
      const [taskCount] = await db.select({ c: sql<number>`count(*)::int` }).from(tasksTable).where(eq(tasksTable.projectId, proj.id));

      if (!ctx.confirmed) {
        return buildDryRunResponse(
          "projeto_excluir",
          `EXCLUIR permanentemente o projeto "${proj.name}" (${colCount?.c ?? 0} colunas e ${taskCount?.c ?? 0} tarefas)`,
          {
            projeto_id: proj.id,
            nome: proj.name,
            colunas_afetadas: colCount?.c ?? 0,
            tarefas_afetadas: taskCount?.c ?? 0,
            motivo,
          },
          ["ATENÇÃO: exclusão em cascata irreversível de colunas, tarefas, subtarefas, comentários e anexos deste projeto."],
        );
      }

      await db.delete(projectsTable).where(and(eq(projectsTable.id, proj.id), eq(projectsTable.workspaceId, wsId)));
      return { ok: true, dry_run: false, confirmado: true, projeto_excluido: { id: proj.id, nome: proj.name, motivo } };
    },
  },

  // 6. kanban_coluna_gerenciar
  {
    name: "kanban_coluna_gerenciar",
    module: "projetos",
    description:
      "Cria, renomeia, reordena (Tier 1 direto) ou exclui (Tier 2 + sistema:admin + confirmado=true + motivo) colunas Kanban de um projeto.",
    requiredScope: "projetos:escrever",
    requiredScopesAny: ["projetos:escrever", "sistema:admin"],
    isWrite: true,
    requiresConfirmation: false,
    inputSchema: {
      type: "object",
      properties: {
        acao: { type: "string", enum: ["criar", "renomear", "reordenar", "excluir"] },
        projeto: { type: "string", description: "UUID, nome ou slug do projeto." },
        coluna: { type: "string", description: "UUID ou título da coluna (para renomear/excluir)." },
        titulo: { type: "string", description: "Novo título da coluna (para criar/renomear)." },
        ordem_ids: { type: "array", items: { type: "string" }, description: "Lista ordenada de UUIDs das colunas (para reordenar)." },
        motivo: { type: "string", description: "Motivo obrigatório ao excluir coluna." },
        ...CONFIRM_PROPS,
      },
      required: ["acao", "projeto"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const proj = await resolveProjectRequired(wsId, args.projeto);
      const acao = String(args.acao);

      if (acao === "criar") {
        assertScope(ctx.principal, "projetos:escrever", "criar coluna Kanban");
        const titulo = String(args.titulo ?? "").trim();
        if (!titulo) throw new FinanceDomainError("validacao", "Informe 'titulo' da coluna.");
        const existing = await db.select({ pos: columnsTable.position }).from(columnsTable).where(eq(columnsTable.projectId, proj.id));
        const nextPos = existing.length ? Math.max(...existing.map((c) => c.pos)) + 1 : 0;
        const [created] = await db.insert(columnsTable).values({ projectId: proj.id, title: titulo, position: nextPos }).returning();
        return { ok: true, coluna: { id: created.id, titulo: created.title, posicao: created.position, projeto: proj.name } };
      }

      if (acao === "renomear") {
        assertScope(ctx.principal, "projetos:escrever", "renomear coluna Kanban");
        const col = await resolveColumnForProject(proj.id, args.coluna);
        const titulo = String(args.titulo ?? "").trim();
        if (!titulo) throw new FinanceDomainError("validacao", "Informe o novo 'titulo'.");
        const [updated] = await db.update(columnsTable).set({ title: titulo }).where(eq(columnsTable.id, col.id)).returning();
        return { ok: true, coluna: { id: updated.id, titulo_anterior: col.title, titulo: updated.title, posicao: updated.position } };
      }

      if (acao === "reordenar") {
        assertScope(ctx.principal, "projetos:escrever", "reordenar colunas Kanban");
        const ids = Array.isArray(args.ordem_ids) ? args.ordem_ids.filter(isUuid) : [];
        if (ids.length === 0) throw new FinanceDomainError("validacao", "Informe 'ordem_ids' com UUIDs válidos das colunas.");
        await db.transaction(async (tx) => {
          for (let i = 0; i < ids.length; i++) {
            await tx.update(columnsTable).set({ position: i }).where(and(eq(columnsTable.id, ids[i]), eq(columnsTable.projectId, proj.id)));
          }
        });
        const updatedCols = await db.select().from(columnsTable).where(eq(columnsTable.projectId, proj.id)).orderBy(asc(columnsTable.position));
        return { ok: true, colunas: updatedCols.map((c) => ({ id: c.id, titulo: c.title, posicao: c.position })) };
      }

      if (acao === "excluir") {
        assertScope(ctx.principal, "sistema:admin", "excluir coluna Kanban");
        const col = await resolveColumnForProject(proj.id, args.coluna);
        const motivo = requireReason(args, `excluir coluna "${col.title}"`);
        const [tCount] = await db.select({ c: sql<number>`count(*)::int` }).from(tasksTable).where(eq(tasksTable.columnId, col.id));

        if (!ctx.confirmed) {
          return buildDryRunResponse(
            "kanban_coluna_gerenciar",
            `Excluir coluna "${col.title}" do projeto "${proj.name}" (${tCount?.c ?? 0} tarefas dentro)`,
            { projeto_id: proj.id, coluna_id: col.id, titulo: col.title, tarefas_removidas: tCount?.c ?? 0, motivo },
            ["Todas as tarefas dentro desta coluna também serão removidas em cascata."],
          );
        }

        await db.delete(columnsTable).where(and(eq(columnsTable.id, col.id), eq(columnsTable.projectId, proj.id)));
        return { ok: true, dry_run: false, confirmado: true, coluna_excluida: { id: col.id, titulo: col.title, motivo } };
      }

      throw new FinanceDomainError("validacao", `Ação inválida: ${acao}`);
    },
  },

  // 7. projeto_tags_gerenciar
  {
    name: "projeto_tags_gerenciar",
    module: "projetos",
    description: "Lista, cria, edita (Tier 1) ou exclui (Tier 2) tags de um projeto.",
    requiredScope: "projetos:ler",
    requiredScopesAny: ["projetos:ler", "projetos:escrever"],
    isWrite: true,
    requiresConfirmation: false,
    inputSchema: {
      type: "object",
      properties: {
        acao: { type: "string", enum: ["listar", "criar", "editar", "excluir"] },
        projeto: { type: "string", description: "UUID, nome ou slug do projeto." },
        tag_id: { type: "string" },
        nome: { type: "string" },
        cor: { type: "string", enum: ["purple", "yellow", "gray", "blue", "pink", "red"] },
        motivo: { type: "string" },
        ...CONFIRM_PROPS,
      },
      required: ["acao", "projeto"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const proj = await resolveProjectRequired(wsId, args.projeto);
      const acao = String(args.acao);

      if (acao === "listar") {
        assertScope(ctx.principal, "projetos:ler", "listar tags do projeto");
        const tags = await db.select().from(tagsTable).where(eq(tagsTable.projectId, proj.id)).orderBy(asc(tagsTable.label));
        return { projeto: proj.name, total: tags.length, tags: tags.map((t) => ({ id: t.id, nome: t.label, cor: t.color })) };
      }

      assertScope(ctx.principal, "projetos:escrever", `${acao} tag`);
      if (acao === "criar") {
        const label = String(args.nome ?? "").trim();
        if (!label) throw new FinanceDomainError("validacao", "Informe 'nome' da tag.");
        const [created] = await db.insert(tagsTable).values({ projectId: proj.id, label, color: normalizeTagColor(args.cor) }).returning();
        return { ok: true, tag: { id: created.id, nome: created.label, cor: created.color } };
      }

      if (!isUuid(args.tag_id)) throw new FinanceDomainError("validacao", "Informe 'tag_id' UUID válido.");
      const [tag] = await db.select().from(tagsTable).where(and(eq(tagsTable.id, args.tag_id), eq(tagsTable.projectId, proj.id))).limit(1);
      if (!tag) throw new FinanceDomainError("nao_encontrado", `Tag não encontrada neste projeto: ${args.tag_id}`);

      if (acao === "editar") {
        const updates: Record<string, unknown> = {};
        if (args.nome !== undefined) updates.label = String(args.nome).trim();
        if (args.cor !== undefined) updates.color = normalizeTagColor(args.cor);
        const [updated] = await db.update(tagsTable).set(updates).where(eq(tagsTable.id, tag.id)).returning();
        return { ok: true, tag: { id: updated.id, nome: updated.label, cor: updated.color } };
      }

      if (acao === "excluir") {
        const motivo = requireReason(args, `excluir tag "${tag.label}"`);
        if (!ctx.confirmed) {
          return buildDryRunResponse("projeto_tags_gerenciar", `Excluir tag "${tag.label}" do projeto "${proj.name}"`, {
            tag_id: tag.id,
            nome: tag.label,
            motivo,
          });
        }
        await db.delete(tagsTable).where(eq(tagsTable.id, tag.id));
        return { ok: true, dry_run: false, confirmado: true, tag_excluida: { id: tag.id, nome: tag.label, motivo } };
      }

      throw new FinanceDomainError("validacao", `Ação inválida: ${acao}`);
    },
  },

  // 8. projeto_mensagens_listar
  {
    name: "projeto_mensagens_listar",
    module: "projetos",
    description: "Lê as mensagens recentes do canal interno de chat de um projeto.",
    requiredScope: "projetos:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        projeto: { type: "string", description: "UUID, nome ou slug do projeto." },
        limite: { type: "number", default: 30, maximum: 100 },
      },
      required: ["projeto"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const proj = await resolveProjectRequired(wsId, args.projeto);
      const limit = Math.min(100, Math.max(1, Number(args.limite ?? 30)));
      const msgs = await db
        .select({
          id: projectMessagesTable.id,
          body: projectMessagesTable.body,
          createdAt: projectMessagesTable.createdAt,
          authorId: usersTable.id,
          authorName: usersTable.name,
        })
        .from(projectMessagesTable)
        .innerJoin(usersTable, eq(projectMessagesTable.userId, usersTable.id))
        .where(eq(projectMessagesTable.projectId, proj.id))
        .orderBy(desc(projectMessagesTable.createdAt))
        .limit(limit);

      return {
        projeto: { id: proj.id, nome: proj.name },
        total: msgs.length,
        mensagens: msgs.reverse().map((m) => ({
          id: m.id,
          autor: { id: m.authorId, nome: m.authorName },
          texto: m.body,
          enviado_em: formatTimestampSaoPaulo(m.createdAt),
        })),
      };
    },
  },

  // 9. projeto_mensagem_enviar (Tier 1 — comunicação interna da equipe)
  {
    name: "projeto_mensagem_enviar",
    module: "projetos",
    description: "Publica uma mensagem no canal interno de chat de um projeto. Execução direta (Tier 1).",
    requiredScope: "projetos:escrever",
    isWrite: true,
    requiresConfirmation: false,
    inputSchema: {
      type: "object",
      properties: {
        projeto: { type: "string", description: "UUID, nome ou slug do projeto." },
        texto: { type: "string", description: "Conteúdo da mensagem." },
        idempotency_key: { type: "string" },
      },
      required: ["projeto", "texto"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const proj = await resolveProjectRequired(wsId, args.projeto);
      const texto = String(args.texto ?? "").trim();
      if (!texto) throw new FinanceDomainError("validacao", "Informe 'texto' da mensagem.");
      const actor = await resolveActorUserId(wsId, ctx.principal);

      const [msg] = await db
        .insert(projectMessagesTable)
        .values({ projectId: proj.id, userId: actor.userId, body: texto })
        .returning();

      return {
        ok: true,
        mensagem: {
          id: msg.id,
          projeto: proj.name,
          autor: actor.userName,
          texto: msg.body,
          enviado_em: formatTimestampSaoPaulo(msg.createdAt),
        },
      };
    },
  },

  // 10. projeto_arquivos_listar
  {
    name: "projeto_arquivos_listar",
    module: "projetos",
    description: "Lista todos os arquivos/anexos enviados nas tarefas de um projeto.",
    requiredScope: "projetos:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        projeto: { type: "string", description: "UUID, nome ou slug do projeto." },
      },
      required: ["projeto"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const proj = await resolveProjectRequired(wsId, args.projeto);
      const rows = await db
        .select({
          id: taskAttachmentsTable.id,
          fileName: taskAttachmentsTable.fileName,
          fileUrl: taskAttachmentsTable.fileUrl,
          fileSize: taskAttachmentsTable.fileSize,
          fileType: taskAttachmentsTable.fileType,
          createdAt: taskAttachmentsTable.createdAt,
          taskId: tasksTable.id,
          taskTitle: tasksTable.title,
          uploaderName: usersTable.name,
        })
        .from(taskAttachmentsTable)
        .innerJoin(tasksTable, eq(taskAttachmentsTable.taskId, tasksTable.id))
        .innerJoin(usersTable, eq(taskAttachmentsTable.userId, usersTable.id))
        .where(eq(tasksTable.projectId, proj.id))
        .orderBy(desc(taskAttachmentsTable.createdAt));

      return {
        projeto: { id: proj.id, nome: proj.name },
        total: rows.length,
        arquivos: rows.map((r) => ({
          id: r.id,
          nome: r.fileName,
          url: r.fileUrl,
          tipo: r.fileType,
          tamanho_bytes: r.fileSize,
          tarefa: { id: r.taskId, titulo: r.taskTitle },
          enviado_por: r.uploaderName,
          criado_em: formatTimestampSaoPaulo(r.createdAt),
        })),
      };
    },
  },
];
