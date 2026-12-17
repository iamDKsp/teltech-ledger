import {
  db,
  columnsTable,
  demoLeadsTable,
  financialAccountsTable,
  financialTransactionsTable,
  meetingsTable,
  projectsTable,
  taskAssigneesTable,
  tasksTable,
  whatsappMessagesTable,
} from "@workspace/db";
import { and, asc, desc, eq, gte, inArray, isNull } from "drizzle-orm";
import {
  computeOverdueInfo,
  formatDateISO,
  formatTimestampSaoPaulo,
  moneyFields,
  todaySaoPauloISO,
} from "../services/finance-format";
import { runFinancialDiagnostics } from "../services/finance-domain";
import { normalizeSlug, resolveActorUserId } from "./helpers";
import type { McpResourceDefinition } from "./types";

export const MCP_RESOURCES: readonly McpResourceDefinition[] = [
  {
    uri: "teltech://resumo-hoje",
    name: "Resumo Executivo de Hoje",
    description: "Snapshot executivo do dia: tarefas pendentes/atrasadas, reuniões próximas, saldo, alertas financeiros, WhatsApp não lidas e leads quentes.",
    mimeType: "application/json",
    requiredScope: "sistema:ler",
    async read(principal) {
      const wsId = principal.workspaceId;
      const todayISO = todaySaoPauloISO();
      const now = new Date();

      const [projects, meetings, accounts, txs, unread] = await Promise.all([
        db.select().from(projectsTable).where(eq(projectsTable.workspaceId, wsId)),
        db.select().from(meetingsTable).where(and(eq(meetingsTable.workspaceId, wsId), gte(meetingsTable.startTime, now))).orderBy(asc(meetingsTable.startTime)).limit(5),
        db.select().from(financialAccountsTable).where(and(eq(financialAccountsTable.workspaceId, wsId), eq(financialAccountsTable.isActive, true))),
        db.select().from(financialTransactionsTable).where(and(eq(financialTransactionsTable.workspaceId, wsId), isNull(financialTransactionsTable.deletedAt))),
        db.select({ id: whatsappMessagesTable.id }).from(whatsappMessagesTable).where(and(eq(whatsappMessagesTable.workspaceId, wsId), eq(whatsappMessagesTable.direction, "inbound"), eq(whatsappMessagesTable.isRead, false))),
      ]);

      const projIds = projects.map((p) => p.id);
      const tasks = projIds.length
        ? await db
            .select({ id: tasksTable.id, title: tasksTable.title, dueDate: tasksTable.dueDate, priority: tasksTable.priority, col: columnsTable.title })
            .from(tasksTable)
            .innerJoin(columnsTable, eq(columnsTable.id, tasksTable.columnId))
            .where(inArray(tasksTable.projectId, projIds))
        : [];
      const pending = tasks.filter((t) => !/conclu|done|finaliz/i.test(t.col || ""));

      let vencidosReceber = 0;
      let vencidosCount = 0;
      for (const tx of txs) {
        if (tx.type === "inflow" && computeOverdueInfo(tx, todayISO).atrasado) {
          vencidosReceber += tx.amount;
          vencidosCount += 1;
        }
      }

      return {
        data: todayISO,
        projetos_ativos: projects.length,
        tarefas_pendentes: pending.length,
        tarefas_atrasadas: pending.filter((t) => t.dueDate && formatDateISO(t.dueDate)! < todayISO).length,
        proximas_reunioes: meetings.map((m) => ({ titulo: m.title, inicio: formatTimestampSaoPaulo(m.startTime) })),
        whatsapp_nao_lidas: unread.length,
        financeiro: principal.scopes.has("financeiro:ler")
          ? {
              saldo_total: moneyFields(accounts.reduce((s, a) => s + a.currentBalance, 0)),
              vencidos_receber: { quantidade: vencidosCount, ...moneyFields(vencidosReceber) },
            }
          : null,
      };
    },
  },

  {
    uri: "teltech://projetos",
    name: "Catálogo de Projetos",
    description: "Lista de todos os projetos/produtos do workspace com IDs, slugs, cores e status.",
    mimeType: "application/json",
    requiredScope: "projetos:ler",
    async read(principal) {
      const projects = await db.select().from(projectsTable).where(eq(projectsTable.workspaceId, principal.workspaceId)).orderBy(asc(projectsTable.name));
      return {
        total: projects.length,
        projetos: projects.map((p) => ({
          id: p.id,
          nome: p.name,
          slug: normalizeSlug(p.name),
          status: p.status,
          cor: p.color,
          favorito: p.isFavorite,
        })),
      };
    },
  },

  {
    uri: "teltech://minhas-tarefas",
    name: "Minhas Tarefas Pendentes",
    description: "Fila priorizada de tarefas pendentes atribuídas ao titular da chave MCP.",
    mimeType: "application/json",
    requiredScope: "projetos:ler",
    async read(principal) {
      const wsId = principal.workspaceId;
      const actor = await resolveActorUserId(wsId, principal);
      const rows = await db
        .select({
          id: tasksTable.id,
          title: tasksTable.title,
          priority: tasksTable.priority,
          dueDate: tasksTable.dueDate,
          col: columnsTable.title,
          proj: projectsTable.name,
        })
        .from(taskAssigneesTable)
        .innerJoin(tasksTable, eq(taskAssigneesTable.taskId, tasksTable.id))
        .innerJoin(columnsTable, eq(tasksTable.columnId, columnsTable.id))
        .innerJoin(projectsTable, eq(tasksTable.projectId, projectsTable.id))
        .where(and(eq(taskAssigneesTable.userId, actor.userId), eq(projectsTable.workspaceId, wsId)))
        .orderBy(asc(tasksTable.dueDate));

      const pending = rows.filter((r) => !/conclu|done|finaliz/i.test(r.col || ""));
      return {
        usuario: { id: actor.userId, nome: actor.userName },
        total_pendentes: pending.length,
        tarefas: pending.map((t) => ({
          id: t.id,
          titulo: t.title,
          projeto: t.proj,
          coluna: t.col,
          prioridade: t.priority,
          prazo: formatDateISO(t.dueDate),
        })),
      };
    },
  },

  {
    uri: "teltech://whatsapp/nao-lidas",
    name: "Mensagens WhatsApp Não Lidas",
    description: "Últimas mensagens recebidas no WhatsApp ainda não lidas aguardando resposta.",
    mimeType: "application/json",
    requiredScope: "whatsapp:ler",
    async read(principal) {
      const msgs = await db
        .select()
        .from(whatsappMessagesTable)
        .where(
          and(
            eq(whatsappMessagesTable.workspaceId, principal.workspaceId),
            eq(whatsappMessagesTable.direction, "inbound"),
            eq(whatsappMessagesTable.isRead, false),
          ),
        )
        .orderBy(desc(whatsappMessagesTable.createdAt))
        .limit(50);

      return {
        total_nao_lidas: msgs.length,
        mensagens: msgs.map((m) => ({
          id: m.id,
          telefone: m.senderPhone ?? m.recipient,
          remetente: m.senderName,
          texto: m.body.slice(0, 300),
          midia: m.mediaType,
          em: formatTimestampSaoPaulo(m.sentAt ?? m.createdAt),
        })),
      };
    },
  },

  {
    uri: "teltech://leads/ativos",
    name: "Leads Demo Ativos e Respondidos",
    description: "Leads em cadência ativa ou que responderam recentemente no funil demo.",
    mimeType: "application/json",
    requiredScope: "leads:ler",
    async read(principal) {
      const leads = await db
        .select()
        .from(demoLeadsTable)
        .where(eq(demoLeadsTable.workspaceId, principal.workspaceId))
        .orderBy(desc(demoLeadsTable.lastAccessAt))
        .limit(50)
        .catch(() => []);

      const hot = leads.filter((l) => l.status === "replied" || l.status === "active_cadence");
      return {
        total: hot.length,
        leads: hot.map((l) => ({
          id: l.id,
          nome: l.name,
          telefone: l.phone,
          origem: l.source,
          status: l.status,
          passo_atual: l.currentStep,
          ultimo_acesso: formatTimestampSaoPaulo(l.lastAccessAt),
        })),
      };
    },
  },

  {
    uri: "teltech://financeiro/alertas",
    name: "Alertas & Inconsistências Financeiras",
    description: "Vencidos a receber/pagar, alçadas pendentes e diagnóstico de inconsistências do Financeiro.",
    mimeType: "application/json",
    requiredScope: "financeiro:ler",
    async read(principal) {
      const diag = await runFinancialDiagnostics(principal.workspaceId);
      return diag as unknown as Record<string, unknown>;
    },
  },
];
