import { db, goalsTable, meetingParticipantsTable, meetingsTable, usersTable } from "@workspace/db";
import { and, asc, eq, gte, inArray, lte } from "drizzle-orm";
import { FinanceDomainError, formatDateISO, formatTimestampSaoPaulo, parseIsoDateToNoonUtc } from "../services/finance-format";
import {
  buildDryRunResponse,
  isUuid,
  requireReason,
  resolveActorUserId,
  resolveProjectRequired,
} from "./helpers";
import type { McpToolDefinition } from "./types";

const CONFIRM_PROPS = {
  confirmado: { type: "boolean", description: "Necessário =true em exclusões/cancelamentos.", default: false },
  idempotency_key: { type: "string" },
} as const;

export const GOALS_MEETINGS_TOOLS: McpToolDefinition[] = [
  // 1. metas_listar
  {
    name: "metas_listar",
    module: "metas",
    description: "Lista objetivos (OKRs) e seus resultados-chave (key results) com percentual de progresso.",
    requiredScope: "projetos:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["active", "completed", "cancelled", "todas"], default: "todas" },
      },
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const all = await db.select().from(goalsTable).where(eq(goalsTable.workspaceId, wsId)).orderBy(asc(goalsTable.createdAt));
      const statusFilter = typeof args.status === "string" && args.status !== "todas" ? args.status : null;
      const filtered = statusFilter ? all.filter((g) => g.status === statusFilter) : all;

      const objectives = filtered.filter((g) => g.type === "objective" && !g.parentId);
      const krs = filtered.filter((g) => g.type === "key_result" || Boolean(g.parentId));

      const fmt = (g: (typeof all)[number]) => {
        const target = g.targetValue ?? 100;
        const current = g.currentValue ?? 0;
        const pct = target > 0 ? Math.min(100, Math.round((current / target) * 100)) : 0;
        return {
          id: g.id,
          titulo: g.title,
          descricao: g.description,
          tipo: g.type,
          status: g.status,
          valor_atual: current,
          valor_meta: target,
          unidade: g.unit ?? "%",
          progresso_percentual: pct,
          inicio: formatDateISO(g.startDate),
          fim: formatDateISO(g.endDate),
        };
      };

      return {
        total_objetivos: objectives.length,
        total_key_results: krs.length,
        objetivos: objectives.map((o) => ({
          ...fmt(o),
          key_results: krs.filter((kr) => kr.parentId === o.id).map(fmt),
        })),
      };
    },
  },

  // 2. meta_criar (Tier 1)
  {
    name: "meta_criar",
    module: "metas",
    description: "Cria um novo objetivo (OKR) ou key result vinculado a um objetivo pai. Execução direta (Tier 1).",
    requiredScope: "projetos:escrever",
    isWrite: true,
    requiresConfirmation: false,
    inputSchema: {
      type: "object",
      properties: {
        titulo: { type: "string" },
        descricao: { type: "string" },
        tipo: { type: "string", enum: ["objective", "key_result"] },
        objetivo_pai_id: { type: "string", description: "UUID do objetivo pai (para criar um key result)." },
        valor_meta: { type: "number", default: 100 },
        valor_atual: { type: "number", default: 0 },
        unidade: { type: "string", default: "%" },
        inicio: { type: "string", description: "YYYY-MM-DD" },
        fim: { type: "string", description: "YYYY-MM-DD" },
        idempotency_key: { type: "string" },
      },
      required: ["titulo"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const titulo = String(args.titulo ?? "").trim();
      if (!titulo) throw new FinanceDomainError("validacao", "Informe 'titulo' da meta.");
      const actor = await resolveActorUserId(wsId, ctx.principal);

      let parentId: string | null = null;
      if (args.objetivo_pai_id) {
        if (!isUuid(args.objetivo_pai_id)) throw new FinanceDomainError("validacao", "objetivo_pai_id inválido.");
        const [p] = await db.select({ id: goalsTable.id }).from(goalsTable).where(and(eq(goalsTable.id, args.objetivo_pai_id), eq(goalsTable.workspaceId, wsId))).limit(1);
        if (!p) throw new FinanceDomainError("nao_encontrado", "Objetivo pai não encontrado no workspace.");
        parentId = p.id;
      }

      const [created] = await db
        .insert(goalsTable)
        .values({
          workspaceId: wsId,
          ownerId: actor.userId,
          title: titulo,
          description: typeof args.descricao === "string" ? args.descricao : null,
          type: typeof args.tipo === "string" ? args.tipo : parentId ? "key_result" : "objective",
          parentId,
          targetValue: args.valor_meta !== undefined ? Math.round(Number(args.valor_meta)) : 100,
          currentValue: args.valor_atual !== undefined ? Math.round(Number(args.valor_atual)) : 0,
          unit: typeof args.unidade === "string" && args.unidade.trim() ? args.unidade.trim() : "%",
          startDate: args.inicio ? parseIsoDateToNoonUtc(String(args.inicio), "inicio") : null,
          endDate: args.fim ? parseIsoDateToNoonUtc(String(args.fim), "fim") : null,
          status: "active",
        })
        .returning();

      return {
        ok: true,
        meta: {
          id: created.id,
          titulo: created.title,
          tipo: created.type,
          valor_atual: created.currentValue,
          valor_meta: created.targetValue,
          unidade: created.unit,
          status: created.status,
        },
      };
    },
  },

  // 3. meta_editar (Tier 1)
  {
    name: "meta_editar",
    module: "metas",
    description: "Atualiza progresso (valor_atual), meta, status, datas ou descrição de um objetivo ou key result. Execução direta (Tier 1).",
    requiredScope: "projetos:escrever",
    isWrite: true,
    requiresConfirmation: false,
    inputSchema: {
      type: "object",
      properties: {
        meta_id: { type: "string" },
        titulo: { type: "string" },
        descricao: { type: "string" },
        valor_atual: { type: "number" },
        valor_meta: { type: "number" },
        unidade: { type: "string" },
        status: { type: "string", enum: ["active", "completed", "cancelled"] },
        inicio: { type: ["string", "null"] },
        fim: { type: ["string", "null"] },
        idempotency_key: { type: "string" },
      },
      required: ["meta_id"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      if (!isUuid(args.meta_id)) throw new FinanceDomainError("validacao", "meta_id inválido.");
      const updates: Record<string, unknown> = { updatedAt: new Date() };
      if (args.titulo !== undefined) updates.title = String(args.titulo).trim();
      if (args.descricao !== undefined) updates.description = args.descricao ? String(args.descricao) : null;
      if (args.valor_atual !== undefined) updates.currentValue = Math.round(Number(args.valor_atual));
      if (args.valor_meta !== undefined) updates.targetValue = Math.round(Number(args.valor_meta));
      if (args.unidade !== undefined) updates.unit = String(args.unidade);
      if (args.status !== undefined) updates.status = String(args.status);
      if (args.inicio !== undefined) updates.startDate = args.inicio ? parseIsoDateToNoonUtc(String(args.inicio), "inicio") : null;
      if (args.fim !== undefined) updates.endDate = args.fim ? parseIsoDateToNoonUtc(String(args.fim), "fim") : null;

      const [updated] = await db
        .update(goalsTable)
        .set(updates)
        .where(and(eq(goalsTable.id, args.meta_id), eq(goalsTable.workspaceId, wsId)))
        .returning();
      if (!updated) throw new FinanceDomainError("nao_encontrado", `Meta não encontrada: ${args.meta_id}`);
      return {
        ok: true,
        meta: { id: updated.id, titulo: updated.title, valor_atual: updated.currentValue, valor_meta: updated.targetValue, status: updated.status },
      };
    },
  },

  // 4. meta_excluir (Tier 2)
  {
    name: "meta_excluir",
    module: "metas",
    description: "Exclui uma meta (e seus key results filhos, se for um objetivo). Requer confirmado=true e motivo.",
    requiredScope: "projetos:escrever",
    isWrite: true,
    requiresConfirmation: true,
    destructive: true,
    inputSchema: {
      type: "object",
      properties: {
        meta_id: { type: "string" },
        motivo: { type: "string" },
        ...CONFIRM_PROPS,
      },
      required: ["meta_id", "motivo"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      if (!isUuid(args.meta_id)) throw new FinanceDomainError("validacao", "meta_id inválido.");
      const [goal] = await db.select().from(goalsTable).where(and(eq(goalsTable.id, args.meta_id), eq(goalsTable.workspaceId, wsId))).limit(1);
      if (!goal) throw new FinanceDomainError("nao_encontrado", `Meta não encontrada: ${args.meta_id}`);
      const motivo = requireReason(args, `excluir meta "${goal.title}"`);
      const children = await db.select({ id: goalsTable.id, title: goalsTable.title }).from(goalsTable).where(and(eq(goalsTable.parentId, goal.id), eq(goalsTable.workspaceId, wsId)));

      if (!ctx.confirmed) {
        return buildDryRunResponse("meta_excluir", `Excluir meta "${goal.title}" (${children.length} key results filhos)`, {
          meta_id: goal.id,
          titulo: goal.title,
          key_results_filhos: children.map((c) => c.title),
          motivo,
        });
      }

      await db.delete(goalsTable).where(and(eq(goalsTable.parentId, goal.id), eq(goalsTable.workspaceId, wsId)));
      await db.delete(goalsTable).where(and(eq(goalsTable.id, goal.id), eq(goalsTable.workspaceId, wsId)));
      return { ok: true, dry_run: false, confirmado: true, meta_excluida: { id: goal.id, titulo: goal.title, motivo } };
    },
  },

  // 5. reunioes_listar
  {
    name: "reunioes_listar",
    module: "reunioes",
    description: "Lista reuniões agendadas do workspace com participantes, horário em America/Sao_Paulo e filtro por intervalo de datas.",
    requiredScope: "projetos:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        de: { type: "string", description: "Data inicial YYYY-MM-DD ou ISO." },
        ate: { type: "string", description: "Data final YYYY-MM-DD ou ISO." },
        apenas_futuras: { type: "boolean", default: false },
      },
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const conds = [eq(meetingsTable.workspaceId, wsId)];
      if (args.apenas_futuras === true) conds.push(gte(meetingsTable.startTime, new Date()));
      if (typeof args.de === "string" && args.de.trim()) conds.push(gte(meetingsTable.startTime, new Date(args.de.trim())));
      if (typeof args.ate === "string" && args.ate.trim()) conds.push(lte(meetingsTable.startTime, new Date(args.ate.trim())));

      const meetings = await db.select().from(meetingsTable).where(and(...conds)).orderBy(asc(meetingsTable.startTime));
      const ids = meetings.map((m) => m.id);
      const participants = ids.length
        ? await db
            .select({ meetingId: meetingParticipantsTable.meetingId, id: usersTable.id, name: usersTable.name, email: usersTable.email })
            .from(meetingParticipantsTable)
            .innerJoin(usersTable, eq(meetingParticipantsTable.userId, usersTable.id))
            .where(inArray(meetingParticipantsTable.meetingId, ids))
        : [];

      return {
        total: meetings.length,
        reunioes: meetings.map((m) => ({
          id: m.id,
          titulo: m.title,
          descricao: m.description,
          local: m.location,
          cor: m.color,
          projeto_id: m.projectId,
          inicio: formatTimestampSaoPaulo(m.startTime),
          fim: formatTimestampSaoPaulo(m.endTime),
          participantes: participants.filter((p) => p.meetingId === m.id).map((p) => ({ id: p.id, nome: p.name, email: p.email })),
        })),
      };
    },
  },

  // 6. reuniao_gerenciar (Tier 1 criar/editar/participantes; Tier 2 cancelar/excluir)
  {
    name: "reuniao_gerenciar",
    module: "reunioes",
    description:
      "Agenda, edita/reagenda, adiciona ou remove participantes (Tier 1 direto) ou cancela/exclui (Tier 2 + confirmado=true) uma reunião.",
    requiredScope: "projetos:escrever",
    isWrite: true,
    requiresConfirmation: false,
    inputSchema: {
      type: "object",
      properties: {
        acao: { type: "string", enum: ["criar", "editar", "adicionar_participante", "remover_participante", "cancelar"] },
        reuniao_id: { type: "string" },
        titulo: { type: "string" },
        descricao: { type: "string" },
        inicio: { type: "string", description: "Data/hora ISO-8601 (ex.: 2026-12-18T10:00:00-03:00)." },
        fim: { type: "string", description: "Data/hora ISO-8601 (ex.: 2026-12-18T11:00:00-03:00)." },
        local: { type: "string", description: "Link Meet/Zoom ou sala física." },
        cor: { type: "string", default: "purple" },
        projeto: { type: "string", description: "Projeto opcional vinculado." },
        participantes: { type: "array", items: { type: "string" }, description: "UUIDs, e-mails ou nomes dos participantes." },
        participante: { type: "string", description: "UUID, e-mail ou nome do participante (para adicionar/remover)." },
        motivo: { type: "string" },
        ...CONFIRM_PROPS,
      },
      required: ["acao"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const acao = String(args.acao);
      const actor = await resolveActorUserId(wsId, ctx.principal);

      if (acao === "criar") {
        const titulo = String(args.titulo ?? "").trim();
        if (!titulo) throw new FinanceDomainError("validacao", "Informe 'titulo' da reunião.");
        if (!args.inicio || !args.fim) throw new FinanceDomainError("validacao", "Informe 'inicio' e 'fim' em formato ISO-8601.");
        const startTime = new Date(String(args.inicio));
        const endTime = new Date(String(args.fim));
        if (Number.isNaN(startTime.getTime()) || Number.isNaN(endTime.getTime()) || endTime <= startTime) {
          throw new FinanceDomainError("validacao", "Datas 'inicio' e 'fim' inválidas (fim deve ser posterior ao início).");
        }
        const proj = args.projeto ? await resolveProjectRequired(wsId, args.projeto) : null;

        const participantIds = new Set<string>([actor.userId]);
        if (Array.isArray(args.participantes)) {
          for (const p of args.participantes) {
            const m = await resolveActorUserId(wsId, ctx.principal, p);
            participantIds.add(m.userId);
          }
        }

        const [meeting] = await db
          .insert(meetingsTable)
          .values({
            workspaceId: wsId,
            projectId: proj?.id ?? null,
            title: titulo,
            description: typeof args.descricao === "string" ? args.descricao : null,
            location: typeof args.local === "string" ? args.local : null,
            startTime,
            endTime,
            color: typeof args.cor === "string" && args.cor.trim() ? args.cor.trim() : "purple",
            createdBy: actor.userId,
          })
          .returning();

        await db.insert(meetingParticipantsTable).values(Array.from(participantIds).map((userId) => ({ meetingId: meeting.id, userId })));

        return {
          ok: true,
          reuniao: {
            id: meeting.id,
            titulo: meeting.title,
            inicio: formatTimestampSaoPaulo(meeting.startTime),
            fim: formatTimestampSaoPaulo(meeting.endTime),
            local: meeting.location,
            participantes_count: participantIds.size,
          },
        };
      }

      if (!isUuid(args.reuniao_id)) throw new FinanceDomainError("validacao", "Informe 'reuniao_id' UUID válido.");
      const [meeting] = await db
        .select()
        .from(meetingsTable)
        .where(and(eq(meetingsTable.id, args.reuniao_id), eq(meetingsTable.workspaceId, wsId)))
        .limit(1);
      if (!meeting) throw new FinanceDomainError("nao_encontrado", `Reunião não encontrada: ${args.reuniao_id}`);

      if (acao === "editar") {
        const updates: Record<string, unknown> = { updatedAt: new Date() };
        if (args.titulo !== undefined) updates.title = String(args.titulo).trim();
        if (args.descricao !== undefined) updates.description = args.descricao ? String(args.descricao) : null;
        if (args.local !== undefined) updates.location = args.local ? String(args.local) : null;
        if (args.cor !== undefined) updates.color = String(args.cor);
        if (args.inicio !== undefined) updates.startTime = new Date(String(args.inicio));
        if (args.fim !== undefined) updates.endTime = new Date(String(args.fim));
        const [updated] = await db.update(meetingsTable).set(updates).where(eq(meetingsTable.id, meeting.id)).returning();
        return {
          ok: true,
          reuniao: { id: updated.id, titulo: updated.title, inicio: formatTimestampSaoPaulo(updated.startTime), fim: formatTimestampSaoPaulo(updated.endTime), local: updated.location },
        };
      }

      if (acao === "adicionar_participante" || acao === "remover_participante") {
        const member = await resolveActorUserId(wsId, ctx.principal, args.participante);
        if (acao === "adicionar_participante") {
          const exists = await db
            .select({ id: meetingParticipantsTable.id })
            .from(meetingParticipantsTable)
            .where(and(eq(meetingParticipantsTable.meetingId, meeting.id), eq(meetingParticipantsTable.userId, member.userId)))
            .limit(1);
          if (exists.length === 0) {
            await db.insert(meetingParticipantsTable).values({ meetingId: meeting.id, userId: member.userId });
          }
          return { ok: true, reuniao_id: meeting.id, participante_adicionado: { id: member.userId, nome: member.userName } };
        }
        await db.delete(meetingParticipantsTable).where(and(eq(meetingParticipantsTable.meetingId, meeting.id), eq(meetingParticipantsTable.userId, member.userId)));
        return { ok: true, reuniao_id: meeting.id, participante_removido: { id: member.userId, nome: member.userName } };
      }

      if (acao === "cancelar") {
        const motivo = requireReason(args, `cancelar reunião "${meeting.title}"`);
        if (!ctx.confirmed) {
          return buildDryRunResponse("reuniao_gerenciar", `Cancelar/excluir reunião "${meeting.title}" (${formatTimestampSaoPaulo(meeting.startTime)})`, {
            reuniao_id: meeting.id,
            titulo: meeting.title,
            inicio: formatTimestampSaoPaulo(meeting.startTime),
            motivo,
          });
        }
        await db.delete(meetingParticipantsTable).where(eq(meetingParticipantsTable.meetingId, meeting.id));
        await db.delete(meetingsTable).where(eq(meetingsTable.id, meeting.id));
        return { ok: true, dry_run: false, confirmado: true, reuniao_cancelada: { id: meeting.id, titulo: meeting.title, motivo } };
      }

      throw new FinanceDomainError("validacao", `Ação inválida: ${acao}`);
    },
  },
];
