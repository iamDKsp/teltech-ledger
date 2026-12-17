import {
  db,
  activityLogsTable,
  columnsTable,
  commentLikesTable,
  commentsTable,
  projectsTable,
  subtasksTable,
  tagsTable,
  taskAssigneesTable,
  taskAttachmentsTable,
  tasksTable,
  taskTagsTable,
  taskTimersTable,
  usersTable,
} from "@workspace/db";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import {
  FinanceDomainError,
  formatDateISO,
  formatTimestampSaoPaulo,
  parseIsoDateToNoonUtc,
  parsePagination,
  todaySaoPauloISO,
} from "../services/finance-format";
import {
  buildDryRunResponse,
  isUuid,
  requireReason,
  resolveActorUserId,
  resolveColumnForProject,
  resolveProjectRequired,
  verifyClientExists,
} from "./helpers";
import { ingestMcpMedia } from "./media";
import type { McpToolDefinition } from "./types";

type TaskPriority = "low" | "normal" | "high" | "urgent";

function normalizePriority(raw: unknown): TaskPriority {
  const s = String(raw ?? "normal").trim().toLowerCase();
  const map: Record<string, TaskPriority> = {
    low: "low",
    baixa: "low",
    normal: "normal",
    media: "normal",
    média: "normal",
    high: "high",
    alta: "high",
    urgent: "urgent",
    urgente: "urgent",
  };
  return map[s] ?? "normal";
}

async function getWorkspaceTask(workspaceId: string, taskId: unknown) {
  if (!isUuid(taskId)) throw new FinanceDomainError("validacao", "tarefa_id deve ser um UUID válido.");
  const [row] = await db
    .select({
      task: tasksTable,
      projectName: projectsTable.name,
      projectWorkspaceId: projectsTable.workspaceId,
      columnTitle: columnsTable.title,
    })
    .from(tasksTable)
    .innerJoin(projectsTable, eq(tasksTable.projectId, projectsTable.id))
    .innerJoin(columnsTable, eq(tasksTable.columnId, columnsTable.id))
    .where(and(eq(tasksTable.id, taskId), eq(projectsTable.workspaceId, workspaceId)))
    .limit(1);
  if (!row) throw new FinanceDomainError("nao_encontrado", `Tarefa não encontrada neste workspace: ${taskId}`);
  return row;
}

const CONFIRM_PROPS = {
  confirmado: { type: "boolean", description: "Necessário =true em exclusões.", default: false },
  idempotency_key: { type: "string" },
} as const;

export const TASK_TOOLS: McpToolDefinition[] = [
  // 1. tarefas_listar
  {
    name: "tarefas_listar",
    module: "tarefas",
    description:
      "Lista tarefas (minhas tarefas ou de todo o workspace) com filtros por projeto, usuário, cliente, prioridade, coluna, atrasadas e busca.",
    requiredScope: "projetos:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        escopo: { type: "string", enum: ["workspace", "minhas"], default: "workspace" },
        usuario: { type: "string", description: "UUID, e-mail ou nome do membro para filtrar responsáveis." },
        projeto: { type: "string", description: "UUID, nome ou slug do projeto." },
        cliente_id: { type: "string" },
        prioridade: { type: "string", enum: ["low", "normal", "high", "urgent", "baixa", "media", "alta", "urgente"] },
        coluna: { type: "string", description: "Filtrar por título parcial da coluna (ex.: Progresso, Fazer, Concluído)." },
        apenas_pendentes: { type: "boolean", default: false },
        apenas_atrasadas: { type: "boolean", default: false },
        busca: { type: "string" },
        pagina: { type: "number", default: 1 },
        por_pagina: { type: "number", default: 30 },
      },
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const todayISO = todaySaoPauloISO();
      const { page, perPage, offset } = parsePagination(args.pagina, args.por_pagina);

      let projectFilterId: string | null = null;
      if (args.projeto) {
        const proj = await resolveProjectRequired(wsId, args.projeto);
        projectFilterId = proj.id;
      }

      let targetUserId: string | null = null;
      if (args.usuario || args.escopo === "minhas") {
        const resolved = await resolveActorUserId(wsId, ctx.principal, args.usuario);
        targetUserId = resolved.userId;
      }

      const projects = await db.select().from(projectsTable).where(eq(projectsTable.workspaceId, wsId));
      const allowedProjIds = projectFilterId ? [projectFilterId] : projects.map((p) => p.id);
      if (allowedProjIds.length === 0) {
        return { paginacao: { pagina: page, por_pagina: perPage, total: 0, total_paginas: 1 }, tarefas: [] };
      }

      const rows = await db
        .select({
          task: tasksTable,
          columnTitle: columnsTable.title,
          projectName: projectsTable.name,
        })
        .from(tasksTable)
        .innerJoin(columnsTable, eq(tasksTable.columnId, columnsTable.id))
        .innerJoin(projectsTable, eq(tasksTable.projectId, projectsTable.id))
        .where(inArray(tasksTable.projectId, allowedProjIds))
        .orderBy(asc(tasksTable.dueDate), desc(tasksTable.updatedAt));

      const taskIds = rows.map((r) => r.task.id);
      const assignees = taskIds.length
        ? await db
            .select({ taskId: taskAssigneesTable.taskId, id: usersTable.id, name: usersTable.name })
            .from(taskAssigneesTable)
            .innerJoin(usersTable, eq(taskAssigneesTable.userId, usersTable.id))
            .where(inArray(taskAssigneesTable.taskId, taskIds))
        : [];

      const prioFilter = args.prioridade ? normalizePriority(args.prioridade) : null;
      const colFilter = typeof args.coluna === "string" ? args.coluna.trim().toLowerCase() : "";
      const search = typeof args.busca === "string" ? args.busca.trim().toLowerCase() : "";
      const isDoneCol = (t: string) => /conclu|done|finaliz/i.test(t || "");

      const filtered = rows.filter((r) => {
        if (targetUserId && !assignees.some((a) => a.taskId === r.task.id && a.id === targetUserId)) return false;
        if (args.cliente_id && isUuid(args.cliente_id) && r.task.clientId !== args.cliente_id) return false;
        if (prioFilter && r.task.priority !== prioFilter) return false;
        if (colFilter && !r.columnTitle.toLowerCase().includes(colFilter)) return false;
        if (args.apenas_pendentes === true && isDoneCol(r.columnTitle)) return false;
        if (args.apenas_atrasadas === true) {
          const due = formatDateISO(r.task.dueDate);
          if (isDoneCol(r.columnTitle) || !due || due >= todayISO) return false;
        }
        if (search && !r.task.title.toLowerCase().includes(search) && !(r.task.description || "").toLowerCase().includes(search)) return false;
        return true;
      });

      const slice = filtered.slice(offset, offset + perPage);
      return {
        paginacao: {
          pagina: page,
          por_pagina: perPage,
          total: filtered.length,
          total_paginas: Math.max(1, Math.ceil(filtered.length / perPage)),
        },
        tarefas: slice.map((r) => ({
          id: r.task.id,
          titulo: r.task.title,
          projeto: { id: r.task.projectId, nome: r.projectName },
          coluna: { id: r.task.columnId, titulo: r.columnTitle },
          prioridade: r.task.priority,
          prazo: formatDateISO(r.task.dueDate),
          atrasada: !isDoneCol(r.columnTitle) && Boolean(r.task.dueDate && formatDateISO(r.task.dueDate)! < todayISO),
          cliente_id: r.task.clientId,
          responsaveis: assignees.filter((a) => a.taskId === r.task.id).map((a) => ({ id: a.id, nome: a.name })),
          atualizado_em: formatTimestampSaoPaulo(r.task.updatedAt),
        })),
      };
    },
  },

  // 2. tarefa_obter
  {
    name: "tarefa_obter",
    module: "tarefas",
    description: "Retorna todos os detalhes de uma tarefa: descrição, subtarefas, comentários, anexos, responsáveis, tags, cronômetro e histórico de atividades.",
    requiredScope: "projetos:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        tarefa_id: { type: "string", description: "UUID da tarefa." },
      },
      required: ["tarefa_id"],
    },
    async execute(args, ctx) {
      const { task, projectName, columnTitle } = await getWorkspaceTask(ctx.principal.workspaceId, args.tarefa_id);

      const [assignees, tags, subtasks, comments, attachments, timers, activities] = await Promise.all([
        db
          .select({ id: usersTable.id, name: usersTable.name, email: usersTable.email })
          .from(taskAssigneesTable)
          .innerJoin(usersTable, eq(taskAssigneesTable.userId, usersTable.id))
          .where(eq(taskAssigneesTable.taskId, task.id)),
        db
          .select({ id: tagsTable.id, label: tagsTable.label, color: tagsTable.color })
          .from(taskTagsTable)
          .innerJoin(tagsTable, eq(taskTagsTable.tagId, tagsTable.id))
          .where(eq(taskTagsTable.taskId, task.id)),
        db.select().from(subtasksTable).where(eq(subtasksTable.taskId, task.id)).orderBy(asc(subtasksTable.position)),
        db
          .select({
            id: commentsTable.id,
            body: commentsTable.body,
            attachmentUrl: commentsTable.attachmentUrl,
            createdAt: commentsTable.createdAt,
            authorId: usersTable.id,
            authorName: usersTable.name,
          })
          .from(commentsTable)
          .innerJoin(usersTable, eq(commentsTable.userId, usersTable.id))
          .where(eq(commentsTable.taskId, task.id))
          .orderBy(asc(commentsTable.createdAt)),
        db.select().from(taskAttachmentsTable).where(eq(taskAttachmentsTable.taskId, task.id)).orderBy(desc(taskAttachmentsTable.createdAt)),
        db.select().from(taskTimersTable).where(eq(taskTimersTable.taskId, task.id)).orderBy(desc(taskTimersTable.startedAt)),
        db
          .select({
            id: activityLogsTable.id,
            action: activityLogsTable.action,
            metadata: activityLogsTable.metadata,
            createdAt: activityLogsTable.createdAt,
            userName: usersTable.name,
          })
          .from(activityLogsTable)
          .leftJoin(usersTable, eq(activityLogsTable.userId, usersTable.id))
          .where(eq(activityLogsTable.taskId, task.id))
          .orderBy(desc(activityLogsTable.createdAt))
          .limit(30),
      ]);

      const totalTrackedSec = timers.reduce((s, tm) => {
        if (tm.durationSeconds) return s + tm.durationSeconds;
        if (!tm.stoppedAt) return s + Math.max(0, Math.floor((Date.now() - tm.startedAt.getTime()) / 1000));
        return s;
      }, 0);

      return {
        tarefa: {
          id: task.id,
          titulo: task.title,
          descricao: task.description,
          projeto: { id: task.projectId, nome: projectName },
          coluna: { id: task.columnId, titulo: columnTitle },
          prioridade: task.priority,
          prazo: formatDateISO(task.dueDate),
          horas_estimadas: task.estimatedHours,
          cliente_id: task.clientId,
          capa_url: task.coverImageUrl,
          responsaveis: assignees,
          tags: tags.map((t) => ({ id: t.id, nome: t.label, cor: t.color })),
          subtarefas: subtasks.map((s) => ({ id: s.id, titulo: s.title, concluida: s.completed, posicao: s.position })),
          comentarios: comments.map((c) => ({
            id: c.id,
            autor: { id: c.authorId, nome: c.authorName },
            texto: c.body,
            anexo_url: c.attachmentUrl,
            criado_em: formatTimestampSaoPaulo(c.createdAt),
          })),
          anexos: attachments.map((a) => ({
            id: a.id,
            nome: a.fileName,
            url: a.fileUrl,
            tipo: a.fileType,
            tamanho_bytes: a.fileSize,
          })),
          cronometro: {
            ativo: timers.some((tm) => !tm.stoppedAt),
            total_segundos: totalTrackedSec,
            total_minutos: Math.round(totalTrackedSec / 60),
          },
          atividades: activities.map((act) => ({
            id: act.id,
            acao: act.action,
            usuario: act.userName,
            detalhes: act.metadata,
            em: formatTimestampSaoPaulo(act.createdAt),
          })),
          criado_em: formatTimestampSaoPaulo(task.createdAt),
          atualizado_em: formatTimestampSaoPaulo(task.updatedAt),
        },
      };
    },
  },

  // 3. tarefa_criar (Tier 1 — execução direta)
  {
    name: "tarefa_criar",
    module: "tarefas",
    description:
      "Cria uma tarefa no Kanban de um projeto, podendo já definir coluna, prioridade, prazo, responsáveis, tags, cliente e subtarefas iniciais. Execução direta (Tier 1).",
    requiredScope: "projetos:escrever",
    isWrite: true,
    requiresConfirmation: false,
    inputSchema: {
      type: "object",
      properties: {
        projeto: { type: "string", description: "UUID, nome ou slug do projeto." },
        coluna: { type: "string", description: "UUID ou título da coluna (padrão: primeira coluna do projeto)." },
        titulo: { type: "string" },
        descricao: { type: "string" },
        prioridade: { type: "string", enum: ["low", "normal", "high", "urgent", "baixa", "media", "alta", "urgente"], default: "normal" },
        prazo: { type: "string", description: "Data YYYY-MM-DD." },
        horas_estimadas: { type: "number" },
        cliente_id: { type: "string" },
        responsaveis: { type: "array", items: { type: "string" }, description: "Lista de UUIDs, e-mails ou nomes dos responsáveis." },
        tag_ids: { type: "array", items: { type: "string" } },
        subtarefas: { type: "array", items: { type: "string" }, description: "Lista de títulos de subtarefas iniciais." },
        idempotency_key: { type: "string" },
      },
      required: ["projeto", "titulo"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const proj = await resolveProjectRequired(wsId, args.projeto);
      const col = await resolveColumnForProject(proj.id, args.coluna);
      const titulo = String(args.titulo ?? "").trim();
      if (!titulo) throw new FinanceDomainError("validacao", "Informe 'titulo' da tarefa.");

      const actor = await resolveActorUserId(wsId, ctx.principal);
      if (args.cliente_id) await verifyClientExists(wsId, String(args.cliente_id));
      const dueDate = args.prazo ? parseIsoDateToNoonUtc(String(args.prazo), "prazo") : null;
      const priority = normalizePriority(args.prioridade);

      const resolvedAssigneeIds: string[] = [];
      if (Array.isArray(args.responsaveis)) {
        for (const r of args.responsaveis) {
          const m = await resolveActorUserId(wsId, ctx.principal, r);
          if (!resolvedAssigneeIds.includes(m.userId)) resolvedAssigneeIds.push(m.userId);
        }
      }

      const created = await db.transaction(async (tx) => {
        const existingInCol = await tx.select({ pos: tasksTable.position }).from(tasksTable).where(eq(tasksTable.columnId, col.id));
        const nextPos = existingInCol.length ? Math.max(...existingInCol.map((x) => x.pos)) + 1 : 0;

        const [task] = await tx
          .insert(tasksTable)
          .values({
            projectId: proj.id,
            columnId: col.id,
            clientId: args.cliente_id ? String(args.cliente_id) : null,
            title: titulo,
            description: typeof args.descricao === "string" ? args.descricao : null,
            priority,
            dueDate,
            estimatedHours: args.horas_estimadas !== undefined ? Math.max(0, Math.round(Number(args.horas_estimadas))) : null,
            position: nextPos,
            createdBy: actor.userId,
          })
          .returning();

        if (resolvedAssigneeIds.length) {
          await tx.insert(taskAssigneesTable).values(resolvedAssigneeIds.map((userId) => ({ taskId: task.id, userId })));
        }
        if (Array.isArray(args.tag_ids) && args.tag_ids.length) {
          const validTags = args.tag_ids.filter(isUuid);
          if (validTags.length) {
            await tx.insert(taskTagsTable).values(validTags.map((tagId) => ({ taskId: task.id, tagId })));
          }
        }
        const subTitles = Array.isArray(args.subtarefas) ? args.subtarefas.map((s) => String(s).trim()).filter(Boolean) : [];
        if (subTitles.length) {
          await tx.insert(subtasksTable).values(subTitles.map((title, idx) => ({ taskId: task.id, title, completed: false, position: idx })));
        }
        await tx.insert(activityLogsTable).values({
          taskId: task.id,
          userId: actor.userId,
          action: "created",
          metadata: JSON.stringify({ via: `mcp:${ctx.principal.actorLabel}`, column: col.title }),
        });

        return task;
      });

      return {
        ok: true,
        tarefa: {
          id: created.id,
          titulo: created.title,
          projeto: { id: proj.id, nome: proj.name },
          coluna: { id: col.id, titulo: col.title },
          prioridade: created.priority,
          prazo: formatDateISO(created.dueDate),
          responsaveis_ids: resolvedAssigneeIds,
        },
      };
    },
  },

  // 4. tarefa_editar (Tier 1 — execução direta)
  {
    name: "tarefa_editar",
    module: "tarefas",
    description:
      "Edita campos de uma tarefa (título, descrição, prioridade, prazo, horas, cliente) e adiciona/remove responsáveis ou tags. Execução direta (Tier 1).",
    requiredScope: "projetos:escrever",
    isWrite: true,
    requiresConfirmation: false,
    inputSchema: {
      type: "object",
      properties: {
        tarefa_id: { type: "string" },
        titulo: { type: "string" },
        descricao: { type: "string" },
        prioridade: { type: "string", enum: ["low", "normal", "high", "urgent", "baixa", "media", "alta", "urgente"] },
        prazo: { type: ["string", "null"], description: "YYYY-MM-DD ou null para remover prazo." },
        horas_estimadas: { type: ["number", "null"] },
        cliente_id: { type: ["string", "null"] },
        responsaveis_adicionar: { type: "array", items: { type: "string" } },
        responsaveis_remover: { type: "array", items: { type: "string" } },
        tags_adicionar: { type: "array", items: { type: "string" } },
        tags_remover: { type: "array", items: { type: "string" } },
        idempotency_key: { type: "string" },
      },
      required: ["tarefa_id"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const { task } = await getWorkspaceTask(wsId, args.tarefa_id);
      const actor = await resolveActorUserId(wsId, ctx.principal);

      const updates: Record<string, unknown> = { updatedAt: new Date() };
      if (args.titulo !== undefined) updates.title = String(args.titulo).trim();
      if (args.descricao !== undefined) updates.description = args.descricao === null ? null : String(args.descricao);
      if (args.prioridade !== undefined) updates.priority = normalizePriority(args.prioridade);
      if (args.prazo !== undefined) updates.dueDate = args.prazo ? parseIsoDateToNoonUtc(String(args.prazo), "prazo") : null;
      if (args.horas_estimadas !== undefined) updates.estimatedHours = args.horas_estimadas === null ? null : Math.round(Number(args.horas_estimadas));
      if (args.cliente_id !== undefined) {
        if (args.cliente_id) await verifyClientExists(wsId, String(args.cliente_id));
        updates.clientId = args.cliente_id || null;
      }

      const [updated] = await db.update(tasksTable).set(updates).where(eq(tasksTable.id, task.id)).returning();

      if (Array.isArray(args.responsaveis_adicionar)) {
        for (const r of args.responsaveis_adicionar) {
          const m = await resolveActorUserId(wsId, ctx.principal, r);
          const exists = await db
            .select({ id: taskAssigneesTable.id })
            .from(taskAssigneesTable)
            .where(and(eq(taskAssigneesTable.taskId, task.id), eq(taskAssigneesTable.userId, m.userId)))
            .limit(1);
          if (exists.length === 0) {
            await db.insert(taskAssigneesTable).values({ taskId: task.id, userId: m.userId });
          }
        }
      }
      if (Array.isArray(args.responsaveis_remover)) {
        for (const r of args.responsaveis_remover) {
          const m = await resolveActorUserId(wsId, ctx.principal, r);
          await db.delete(taskAssigneesTable).where(and(eq(taskAssigneesTable.taskId, task.id), eq(taskAssigneesTable.userId, m.userId)));
        }
      }
      if (Array.isArray(args.tags_adicionar)) {
        for (const tid of args.tags_adicionar.filter(isUuid)) {
          const exists = await db.select({ id: taskTagsTable.id }).from(taskTagsTable).where(and(eq(taskTagsTable.taskId, task.id), eq(taskTagsTable.tagId, tid))).limit(1);
          if (exists.length === 0) await db.insert(taskTagsTable).values({ taskId: task.id, tagId: tid });
        }
      }
      if (Array.isArray(args.tags_remover)) {
        for (const tid of args.tags_remover.filter(isUuid)) {
          await db.delete(taskTagsTable).where(and(eq(taskTagsTable.taskId, task.id), eq(taskTagsTable.tagId, tid)));
        }
      }

      await db.insert(activityLogsTable).values({
        taskId: task.id,
        userId: actor.userId,
        action: "updated",
        metadata: JSON.stringify({ via: `mcp:${ctx.principal.actorLabel}`, campos: Object.keys(updates) }),
      });

      return {
        ok: true,
        tarefa: {
          id: updated.id,
          titulo: updated.title,
          prioridade: updated.priority,
          prazo: formatDateISO(updated.dueDate),
          atualizado_em: formatTimestampSaoPaulo(updated.updatedAt),
        },
      };
    },
  },

  // 5. tarefa_mover (Tier 1 — execução direta)
  {
    name: "tarefa_mover",
    module: "tarefas",
    description: "Move uma tarefa para outra coluna Kanban do projeto (por UUID ou nome da coluna, ex.: 'Em Progresso', 'Concluído'). Execução direta (Tier 1).",
    requiredScope: "projetos:escrever",
    isWrite: true,
    requiresConfirmation: false,
    inputSchema: {
      type: "object",
      properties: {
        tarefa_id: { type: "string" },
        coluna_destino: { type: "string", description: "UUID ou nome/título da coluna destino." },
        posicao: { type: "number", description: "Posição opcional na coluna destino." },
        idempotency_key: { type: "string" },
      },
      required: ["tarefa_id", "coluna_destino"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const { task, columnTitle } = await getWorkspaceTask(wsId, args.tarefa_id);
      const destCol = await resolveColumnForProject(task.projectId, args.coluna_destino);
      const actor = await resolveActorUserId(wsId, ctx.principal);

      const pos = args.posicao !== undefined ? Math.max(0, Math.round(Number(args.posicao))) : task.position;
      await db.update(tasksTable).set({ columnId: destCol.id, position: pos, updatedAt: new Date() }).where(eq(tasksTable.id, task.id));
      await db.insert(activityLogsTable).values({
        taskId: task.id,
        userId: actor.userId,
        action: "moved_to",
        metadata: JSON.stringify({ from: columnTitle, to: destCol.title, via: `mcp:${ctx.principal.actorLabel}` }),
      });

      return {
        ok: true,
        tarefa_id: task.id,
        titulo: task.title,
        coluna_anterior: columnTitle,
        coluna_nova: destCol.title,
      };
    },
  },

  // 6. tarefa_excluir (Tier 2 — confirmado=true + motivo)
  {
    name: "tarefa_excluir",
    module: "tarefas",
    description: "Exclui uma tarefa e suas subtarefas/comentários/anexos. Requer confirmado=true e motivo.",
    requiredScope: "projetos:escrever",
    isWrite: true,
    requiresConfirmation: true,
    destructive: true,
    inputSchema: {
      type: "object",
      properties: {
        tarefa_id: { type: "string" },
        motivo: { type: "string" },
        ...CONFIRM_PROPS,
      },
      required: ["tarefa_id", "motivo"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const { task, projectName, columnTitle } = await getWorkspaceTask(wsId, args.tarefa_id);
      const motivo = requireReason(args, `excluir tarefa "${task.title}"`);

      if (!ctx.confirmed) {
        return buildDryRunResponse("tarefa_excluir", `Excluir tarefa "${task.title}" do projeto "${projectName}" (${columnTitle})`, {
          tarefa_id: task.id,
          titulo: task.title,
          projeto: projectName,
          coluna: columnTitle,
          motivo,
        });
      }

      await db.delete(tasksTable).where(eq(tasksTable.id, task.id));
      return { ok: true, dry_run: false, confirmado: true, tarefa_excluida: { id: task.id, titulo: task.title, motivo } };
    },
  },

  // 7. tarefa_subtarefas_gerenciar (Tier 1 criar/atualizar; Tier 2 excluir)
  {
    name: "tarefa_subtarefas_gerenciar",
    module: "tarefas",
    description: "Cria (uma ou várias), marca/desmarca/renomeia (Tier 1 direto) ou exclui (Tier 2) subtarefas de uma tarefa.",
    requiredScope: "projetos:escrever",
    isWrite: true,
    requiresConfirmation: false,
    inputSchema: {
      type: "object",
      properties: {
        acao: { type: "string", enum: ["criar", "atualizar", "excluir"] },
        tarefa_id: { type: "string" },
        subtarefa_id: { type: "string" },
        titulo: { type: "string" },
        titulos: { type: "array", items: { type: "string" }, description: "Lista de títulos para criar várias subtarefas de uma vez." },
        concluida: { type: "boolean" },
        motivo: { type: "string" },
        ...CONFIRM_PROPS,
      },
      required: ["acao", "tarefa_id"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const { task } = await getWorkspaceTask(wsId, args.tarefa_id);
      const acao = String(args.acao);

      if (acao === "criar") {
        const titles = [
          ...(typeof args.titulo === "string" && args.titulo.trim() ? [args.titulo.trim()] : []),
          ...(Array.isArray(args.titulos) ? args.titulos.map((t) => String(t).trim()).filter(Boolean) : []),
        ];
        if (titles.length === 0) throw new FinanceDomainError("validacao", "Informe 'titulo' ou 'titulos'.");
        const existing = await db.select({ pos: subtasksTable.position }).from(subtasksTable).where(eq(subtasksTable.taskId, task.id));
        const basePos = existing.length ? Math.max(...existing.map((s) => s.pos)) + 1 : 0;
        const created = await db
          .insert(subtasksTable)
          .values(titles.map((title, idx) => ({ taskId: task.id, title, completed: false, position: basePos + idx })))
          .returning();
        return { ok: true, subtarefas: created.map((s) => ({ id: s.id, titulo: s.title, concluida: s.completed })) };
      }

      if (!isUuid(args.subtarefa_id)) throw new FinanceDomainError("validacao", "Informe 'subtarefa_id' UUID válido.");
      const [sub] = await db
        .select()
        .from(subtasksTable)
        .where(and(eq(subtasksTable.id, args.subtarefa_id), eq(subtasksTable.taskId, task.id)))
        .limit(1);
      if (!sub) throw new FinanceDomainError("nao_encontrado", `Subtarefa não encontrada nesta tarefa: ${args.subtarefa_id}`);

      if (acao === "atualizar") {
        const updates: Record<string, unknown> = {};
        if (args.titulo !== undefined) updates.title = String(args.titulo).trim();
        if (args.concluida !== undefined) updates.completed = Boolean(args.concluida);
        const [updated] = await db.update(subtasksTable).set(updates).where(eq(subtasksTable.id, sub.id)).returning();
        return { ok: true, subtarefa: { id: updated.id, titulo: updated.title, concluida: updated.completed } };
      }

      if (acao === "excluir") {
        const motivo = requireReason(args, `excluir subtarefa "${sub.title}"`);
        if (!ctx.confirmed) {
          return buildDryRunResponse("tarefa_subtarefas_gerenciar", `Excluir subtarefa "${sub.title}"`, {
            tarefa_id: task.id,
            subtarefa_id: sub.id,
            titulo: sub.title,
            motivo,
          });
        }
        await db.delete(subtasksTable).where(eq(subtasksTable.id, sub.id));
        return { ok: true, dry_run: false, confirmado: true, subtarefa_excluida: { id: sub.id, titulo: sub.title } };
      }

      throw new FinanceDomainError("validacao", `Ação inválida: ${acao}`);
    },
  },

  // 8. tarefa_colaborar (comentários, likes, anexos, cronômetro)
  {
    name: "tarefa_colaborar",
    module: "tarefas",
    description:
      "Ações colaborativas numa tarefa: comentar, curtir comentário, excluir comentário (Tier 2), anexar arquivo (URL/base64 ou /uploads/...) e iniciar/parar/consultar cronômetro (timer).",
    requiredScope: "projetos:escrever",
    isWrite: true,
    requiresConfirmation: false,
    inputSchema: {
      type: "object",
      properties: {
        acao: { type: "string", enum: ["comentar", "excluir_comentario", "curtir_comentario", "anexar_arquivo", "timer_iniciar", "timer_parar", "timer_status"] },
        tarefa_id: { type: "string" },
        texto: { type: "string", description: "Texto do comentário." },
        comentario_id: { type: "string" },
        arquivo_url: { type: "string", description: "URL HTTPS segura ou caminho /uploads/..." },
        arquivo_base64: { type: "string", description: "Arquivo em base64 (até 10 MB)." },
        nome_arquivo: { type: "string" },
        mime_type: { type: "string" },
        motivo: { type: "string" },
        ...CONFIRM_PROPS,
      },
      required: ["acao", "tarefa_id"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const { task } = await getWorkspaceTask(wsId, args.tarefa_id);
      const actor = await resolveActorUserId(wsId, ctx.principal);
      const acao = String(args.acao);

      if (acao === "comentar") {
        const body = String(args.texto ?? "").trim();
        if (!body) throw new FinanceDomainError("validacao", "Informe 'texto' do comentário.");
        const [comment] = await db
          .insert(commentsTable)
          .values({ taskId: task.id, userId: actor.userId, body, attachmentUrl: typeof args.arquivo_url === "string" ? args.arquivo_url : null })
          .returning();
        await db.insert(activityLogsTable).values({
          taskId: task.id,
          userId: actor.userId,
          action: "added_comment",
          metadata: JSON.stringify({ via: `mcp:${ctx.principal.actorLabel}` }),
        });
        return { ok: true, comentario: { id: comment.id, autor: actor.userName, texto: comment.body, criado_em: formatTimestampSaoPaulo(comment.createdAt) } };
      }

      if (acao === "excluir_comentario") {
        if (!isUuid(args.comentario_id)) throw new FinanceDomainError("validacao", "Informe 'comentario_id' UUID válido.");
        const motivo = requireReason(args, "excluir comentário");
        const [comment] = await db.select().from(commentsTable).where(and(eq(commentsTable.id, args.comentario_id), eq(commentsTable.taskId, task.id))).limit(1);
        if (!comment) throw new FinanceDomainError("nao_encontrado", "Comentário não encontrado nesta tarefa.");
        if (!ctx.confirmed) {
          return buildDryRunResponse("tarefa_colaborar", `Excluir comentário na tarefa "${task.title}"`, {
            comentario_id: comment.id,
            trecho: comment.body.slice(0, 120),
            motivo,
          });
        }
        await db.delete(commentsTable).where(eq(commentsTable.id, comment.id));
        return { ok: true, dry_run: false, confirmado: true, comentario_excluido_id: comment.id };
      }

      if (acao === "curtir_comentario") {
        if (!isUuid(args.comentario_id)) throw new FinanceDomainError("validacao", "Informe 'comentario_id' UUID válido.");
        const [existing] = await db
          .select()
          .from(commentLikesTable)
          .where(and(eq(commentLikesTable.commentId, args.comentario_id), eq(commentLikesTable.userId, actor.userId)))
          .limit(1);
        if (existing) {
          await db.delete(commentLikesTable).where(eq(commentLikesTable.id, existing.id));
          return { ok: true, curtido: false, comentario_id: args.comentario_id };
        }
        await db.insert(commentLikesTable).values({ commentId: args.comentario_id, userId: actor.userId, isLike: true });
        return { ok: true, curtido: true, comentario_id: args.comentario_id };
      }

      if (acao === "anexar_arquivo") {
        const saved = await ingestMcpMedia({
          url: typeof args.arquivo_url === "string" ? args.arquivo_url : null,
          base64: typeof args.arquivo_base64 === "string" ? args.arquivo_base64 : null,
          filename: typeof args.nome_arquivo === "string" ? args.nome_arquivo : null,
          mimeType: typeof args.mime_type === "string" ? args.mime_type : null,
          subdir: "attachments",
        });
        const [att] = await db
          .insert(taskAttachmentsTable)
          .values({
            taskId: task.id,
            userId: actor.userId,
            fileName: saved.fileName,
            fileUrl: saved.fileUrl,
            fileSize: saved.sizeBytes,
            fileType: saved.mimeType,
          })
          .returning();
        return { ok: true, anexo: { id: att.id, nome: att.fileName, url: att.fileUrl, tipo: att.fileType, tamanho_bytes: att.fileSize } };
      }

      if (acao === "timer_iniciar") {
        const [running] = await db
          .select()
          .from(taskTimersTable)
          .where(and(eq(taskTimersTable.taskId, task.id), eq(taskTimersTable.userId, actor.userId), isNull(taskTimersTable.stoppedAt)))
          .limit(1);
        if (running) {
          return { ok: true, ja_ativo: true, iniciado_em: formatTimestampSaoPaulo(running.startedAt) };
        }
        const [started] = await db.insert(taskTimersTable).values({ taskId: task.id, userId: actor.userId, startedAt: new Date() }).returning();
        return { ok: true, ativo: true, timer_id: started.id, iniciado_em: formatTimestampSaoPaulo(started.startedAt) };
      }

      if (acao === "timer_parar") {
        const [running] = await db
          .select()
          .from(taskTimersTable)
          .where(and(eq(taskTimersTable.taskId, task.id), eq(taskTimersTable.userId, actor.userId), isNull(taskTimersTable.stoppedAt)))
          .limit(1);
        if (!running) {
          throw new FinanceDomainError("conflito_estado", "Não há cronômetro em execução nesta tarefa para o usuário atual.");
        }
        const stoppedAt = new Date();
        const durationSeconds = Math.max(1, Math.floor((stoppedAt.getTime() - running.startedAt.getTime()) / 1000));
        await db.update(taskTimersTable).set({ stoppedAt, durationSeconds }).where(eq(taskTimersTable.id, running.id));
        return { ok: true, ativo: false, duracao_segundos: durationSeconds, duracao_minutos: Math.round(durationSeconds / 60) };
      }

      if (acao === "timer_status") {
        const timers = await db.select().from(taskTimersTable).where(eq(taskTimersTable.taskId, task.id));
        const active = timers.find((t) => !t.stoppedAt) ?? null;
        const totalSec = timers.reduce(
          (s, t) => s + (t.durationSeconds ?? Math.max(0, Math.floor((Date.now() - t.startedAt.getTime()) / 1000))),
          0,
        );
        return {
          ativo: Boolean(active),
          iniciado_em: active ? formatTimestampSaoPaulo(active.startedAt) : null,
          total_segundos: totalSec,
          total_minutos: Math.round(totalSec / 60),
          sessoes: timers.length,
        };
      }

      throw new FinanceDomainError("validacao", `Ação inválida: ${acao}`);
    },
  },
];
