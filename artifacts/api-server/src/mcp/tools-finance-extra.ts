import {
  db,
  clientsTable,
  clientSalesTable,
  columnsTable,
  financialApprovalRulesTable,
  financialBudgetsTable,
  financialCategoriesTable,
  financialSettingsTable,
  financialTransactionsTable,
  projectsTable,
  saasModulesTable,
  saleItemsTable,
  saleModulesTable,
  teamCommissionsTable,
  teamMembersTable,
  whatsappMessagesTable,
} from "@workspace/db";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import {
  FinanceDomainError,
  formatDateISO,
  formatTimestampSaoPaulo,
  isAbonadoTransaction,
  moneyFields,
  parseIsoDateToNoonUtc,
  parseMoneyToCents,
  parseMonthParam,
  todaySaoPauloISO,
} from "../services/finance-format";
import { recordFinanceAudit } from "../services/finance-domain";
import { cancelClientInTx, cancelReferralsOnSaleCancelledInTx } from "../services/referrals-domain";
import { syncAllSubscriptions } from "../services/sales-billing";
import { assertScope, buildDryRunResponse, isUuid, normalizeSlug, requireReason, resolveActorUserId, resolveProjectId } from "./helpers";
import type { McpToolDefinition } from "./types";

const CONFIRM_PROPS = {
  confirmado: { type: "boolean", description: "false (padrão) retorna prévia dry_run; true grava no banco.", default: false },
  idempotency_key: { type: "string", description: "Chave única para evitar duplicação em retries." },
} as const;

export const FINANCE_EXTRA_TOOLS: McpToolDefinition[] = [
  // 1. financeiro_categorias_gerenciar
  {
    name: "financeiro_categorias_gerenciar",
    module: "financeiro",
    description: "Lista, cria ou exclui categorias financeiras (receita, despesa ou ambas).",
    requiredScope: "financeiro:ler",
    requiredScopesAny: ["financeiro:ler", "financeiro:escrever"],
    isWrite: true,
    requiresConfirmation: false,
    inputSchema: {
      type: "object",
      properties: {
        acao: { type: "string", enum: ["listar", "criar", "excluir"], description: "Operação desejada." },
        id: { type: "string", description: "UUID da categoria (para excluir)." },
        nome: { type: "string", description: "Nome da categoria (para criar)." },
        tipo: { type: "string", enum: ["receita", "despesa", "ambas", "inflow", "outflow", "both"], description: "Tipo da categoria." },
        cor: { type: "string", description: "Cor hex (ex.: #7C5AC2)." },
        motivo: { type: "string", description: "Motivo da exclusão." },
        ...CONFIRM_PROPS,
      },
      required: ["acao"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const acao = String(args.acao);

      if (acao === "listar") {
        assertScope(ctx.principal, "financeiro:ler", "listar categorias financeiras");
        const rows = await db
          .select()
          .from(financialCategoriesTable)
          .where(eq(financialCategoriesTable.workspaceId, wsId))
          .orderBy(asc(financialCategoriesTable.name));
        return {
          total: rows.length,
          categorias: rows.map((c) => ({
            id: c.id,
            nome: c.name,
            tipo: c.type === "inflow" ? "receita" : c.type === "outflow" ? "despesa" : "ambas",
            cor: c.color,
            padrao: c.isDefault,
          })),
        };
      }

      assertScope(ctx.principal, "financeiro:escrever", `${acao} categoria financeira`);

      if (acao === "criar") {
        const nome = String(args.nome ?? "").trim();
        if (nome.length < 2) throw new FinanceDomainError("validacao", "Informe 'nome' com ao menos 2 caracteres.");
        const rawType = String(args.tipo ?? "outflow").toLowerCase();
        const type: "inflow" | "outflow" | "both" =
          rawType === "receita" || rawType === "inflow"
            ? "inflow"
            : rawType === "ambas" || rawType === "both"
              ? "both"
              : "outflow";
        const color = typeof args.cor === "string" && args.cor.trim() ? args.cor.trim() : "#7C5AC2";

        if (!ctx.confirmed) {
          return buildDryRunResponse("financeiro_categorias_gerenciar", `Criar categoria "${nome}" (${type})`, {
            nome,
            tipo: type,
            cor: color,
          });
        }

        const [created] = await db
          .insert(financialCategoriesTable)
          .values({ workspaceId: wsId, name: nome, type, color, isDefault: false })
          .returning();
        await recordFinanceAudit(db, {
          workspaceId: wsId,
          actor: ctx.actor,
          entityType: "category",
          entityId: created.id,
          action: "created",
          afterJson: created as unknown as Record<string, unknown>,
        });
        return { ok: true, dry_run: false, confirmado: true, categoria: { id: created.id, nome: created.name, tipo: created.type, cor: created.color } };
      }

      if (acao === "excluir") {
        if (!isUuid(args.id)) throw new FinanceDomainError("validacao", "Informe 'id' UUID válido da categoria.");
        const motivo = requireReason(args, "excluir categoria financeira");
        const [cat] = await db
          .select()
          .from(financialCategoriesTable)
          .where(and(eq(financialCategoriesTable.id, args.id), eq(financialCategoriesTable.workspaceId, wsId)))
          .limit(1);
        if (!cat) throw new FinanceDomainError("nao_encontrado", `Categoria não encontrada: ${args.id}`);

        if (!ctx.confirmed) {
          return buildDryRunResponse("financeiro_categorias_gerenciar", `Excluir categoria "${cat.name}"`, {
            id: cat.id,
            nome: cat.name,
            motivo,
          });
        }

        await db.delete(financialCategoriesTable).where(and(eq(financialCategoriesTable.id, cat.id), eq(financialCategoriesTable.workspaceId, wsId)));
        await recordFinanceAudit(db, {
          workspaceId: wsId,
          actor: ctx.actor,
          entityType: "category",
          entityId: cat.id,
          action: "deleted",
          beforeJson: cat as unknown as Record<string, unknown>,
          paramsJson: { motivo },
        });
        return { ok: true, dry_run: false, confirmado: true, excluida: { id: cat.id, nome: cat.name, motivo } };
      }

      throw new FinanceDomainError("validacao", `Ação inválida: ${acao}`);
    },
  },

  // 2. financeiro_orcamentos_gerenciar
  {
    name: "financeiro_orcamentos_gerenciar",
    module: "financeiro",
    description: "Lista ou define orçamentos departamentais (teto mensal de gastos por departamento/categoria).",
    requiredScope: "financeiro:ler",
    requiredScopesAny: ["financeiro:ler", "financeiro:escrever"],
    isWrite: true,
    requiresConfirmation: false,
    inputSchema: {
      type: "object",
      properties: {
        acao: { type: "string", enum: ["listar", "definir"], description: "Operação desejada." },
        mes: { type: "string", description: "Mês YYYY-MM (padrão: mês atual)." },
        departamento: { type: "string", description: "Departamento (ex.: tech, marketing, operations, general)." },
        categoria_id: { type: "string", description: "UUID opcional da categoria." },
        valor: { type: ["number", "string"], description: "Teto mensal em reais (para definir)." },
        ...CONFIRM_PROPS,
      },
      required: ["acao"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const acao = String(args.acao);
      const { year, month, key: ym } = parseMonthParam(typeof args.mes === "string" ? args.mes : undefined);

      if (acao === "listar") {
        assertScope(ctx.principal, "financeiro:ler", "listar orçamentos");
        const rows = await db
          .select()
          .from(financialBudgetsTable)
          .where(and(eq(financialBudgetsTable.workspaceId, wsId), eq(financialBudgetsTable.month, month), eq(financialBudgetsTable.year, year)));
        return {
          mes: ym,
          total: rows.length,
          orcamentos: rows.map((b) => ({
            id: b.id,
            departamento: b.department,
            categoria_id: b.categoryId,
            mes: ym,
            teto: moneyFields(b.amount),
          })),
        };
      }

      assertScope(ctx.principal, "financeiro:escrever", "definir orçamento");
      const departamento = String(args.departamento ?? "").trim();
      if (!departamento) throw new FinanceDomainError("validacao", "Informe 'departamento'.");
      const amount = parseMoneyToCents({ valor: args.valor as any, fieldName: "valor" });
      const categoryId = args.categoria_id ? (isUuid(args.categoria_id) ? args.categoria_id : (() => { throw new FinanceDomainError("validacao", "categoria_id inválido."); })()) : null;

      if (!ctx.confirmed) {
        return buildDryRunResponse("financeiro_orcamentos_gerenciar", `Definir orçamento de ${departamento} em ${ym}`, {
          departamento,
          categoria_id: categoryId,
          mes: ym,
          teto: moneyFields(amount),
        });
      }

      const [existing] = await db
        .select()
        .from(financialBudgetsTable)
        .where(
          and(
            eq(financialBudgetsTable.workspaceId, wsId),
            eq(financialBudgetsTable.department, departamento),
            eq(financialBudgetsTable.month, month),
            eq(financialBudgetsTable.year, year),
            categoryId ? eq(financialBudgetsTable.categoryId, categoryId) : isNull(financialBudgetsTable.categoryId),
          ),
        )
        .limit(1);

      const saved = existing
        ? (await db.update(financialBudgetsTable).set({ amount, updatedAt: new Date() }).where(eq(financialBudgetsTable.id, existing.id)).returning())[0]
        : (await db.insert(financialBudgetsTable).values({ workspaceId: wsId, department: departamento, categoryId, month, year, amount }).returning())[0];

      await recordFinanceAudit(db, {
        workspaceId: wsId,
        actor: ctx.actor,
        entityType: "budget",
        entityId: saved.id,
        action: existing ? "updated" : "created",
        beforeJson: (existing as unknown as Record<string, unknown>) ?? null,
        afterJson: saved as unknown as Record<string, unknown>,
      });

      return {
        ok: true,
        dry_run: false,
        confirmado: true,
        orcamento: { id: saved.id, departamento: saved.department, categoria_id: saved.categoryId, mes: ym, teto: moneyFields(saved.amount) },
      };
    },
  },

  // 3. financeiro_configuracoes_gerenciar
  {
    name: "financeiro_configuracoes_gerenciar",
    module: "financeiro",
    description: "Lê ou atualiza configurações globais do Financeiro: alíquota DAS (%), meta da reserva de emergência e alçadas de aprovação automática/CEO.",
    requiredScope: "financeiro:ler",
    requiredScopesAny: ["financeiro:ler", "financeiro:escrever"],
    isWrite: true,
    requiresConfirmation: false,
    inputSchema: {
      type: "object",
      properties: {
        acao: { type: "string", enum: ["obter", "atualizar"], description: "Operação desejada." },
        aliquota_das_percentual: { type: "number", description: "Alíquota DAS em percentual (ex.: 6.0 para 6%)." },
        reserva_emergencia_meta: { type: ["number", "string"], description: "Meta de reserva de emergência em reais." },
        alcada_auto_aprovacao: { type: ["number", "string"], description: "Valor máximo de aprovação automática em reais." },
        alcada_ceo: { type: ["number", "string"], description: "Valor mínimo que exige alçada CEO em reais." },
        ...CONFIRM_PROPS,
      },
      required: ["acao"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const acao = String(args.acao);

      const [settings] = await db.select().from(financialSettingsTable).where(eq(financialSettingsTable.workspaceId, wsId)).limit(1);
      const [rules] = await db.select().from(financialApprovalRulesTable).where(eq(financialApprovalRulesTable.workspaceId, wsId)).limit(1);

      const currentView = {
        aliquota_das_percentual: Number((((settings?.taxRatePercent ?? 600) / 100)).toFixed(2)),
        reserva_emergencia_meta: moneyFields(settings?.emergencyReserveTarget ?? 5000000),
        alcada_auto_aprovacao: moneyFields(rules?.maxAutoApprovalAmount ?? 50000),
        alcada_ceo: moneyFields(rules?.ceoThresholdAmount ?? 300000),
      };

      if (acao === "obter") {
        assertScope(ctx.principal, "financeiro:ler", "consultar configurações financeiras");
        return { configuracoes: currentView };
      }

      assertScope(ctx.principal, "financeiro:escrever", "atualizar configurações financeiras");
      const nextTaxBp = args.aliquota_das_percentual !== undefined ? Math.round(Number(args.aliquota_das_percentual) * 100) : (settings?.taxRatePercent ?? 600);
      if (!Number.isFinite(nextTaxBp) || nextTaxBp < 0 || nextTaxBp > 5000) {
        throw new FinanceDomainError("validacao", "aliquota_das_percentual deve estar entre 0 e 50%.");
      }
      const nextReserve = args.reserva_emergencia_meta !== undefined ? parseMoneyToCents({ valor: args.reserva_emergencia_meta as any, fieldName: "reserva_emergencia_meta", allowZero: true }) : (settings?.emergencyReserveTarget ?? 5000000);
      const nextAuto = args.alcada_auto_aprovacao !== undefined ? parseMoneyToCents({ valor: args.alcada_auto_aprovacao as any, fieldName: "alcada_auto_aprovacao", allowZero: true }) : (rules?.maxAutoApprovalAmount ?? 50000);
      const nextCeo = args.alcada_ceo !== undefined ? parseMoneyToCents({ valor: args.alcada_ceo as any, fieldName: "alcada_ceo", allowZero: true }) : (rules?.ceoThresholdAmount ?? 300000);

      const nextView = {
        aliquota_das_percentual: Number((nextTaxBp / 100).toFixed(2)),
        reserva_emergencia_meta: moneyFields(nextReserve),
        alcada_auto_aprovacao: moneyFields(nextAuto),
        alcada_ceo: moneyFields(nextCeo),
      };

      if (!ctx.confirmed) {
        return buildDryRunResponse("financeiro_configuracoes_gerenciar", "Atualizar configurações globais e alçadas do Financeiro", {
          antes: currentView,
          depois: nextView,
        });
      }

      if (settings) {
        await db.update(financialSettingsTable).set({ taxRatePercent: nextTaxBp, emergencyReserveTarget: nextReserve, updatedAt: new Date() }).where(eq(financialSettingsTable.id, settings.id));
      } else {
        await db.insert(financialSettingsTable).values({ workspaceId: wsId, taxRatePercent: nextTaxBp, emergencyReserveTarget: nextReserve });
      }
      if (rules) {
        await db.update(financialApprovalRulesTable).set({ maxAutoApprovalAmount: nextAuto, ceoThresholdAmount: nextCeo, updatedAt: new Date() }).where(eq(financialApprovalRulesTable.id, rules.id));
      } else {
        await db.insert(financialApprovalRulesTable).values({ workspaceId: wsId, maxAutoApprovalAmount: nextAuto, ceoThresholdAmount: nextCeo });
      }

      await recordFinanceAudit(db, {
        workspaceId: wsId,
        actor: ctx.actor,
        entityType: "settings",
        action: "updated",
        beforeJson: currentView,
        afterJson: nextView,
      });

      return { ok: true, dry_run: false, confirmado: true, configuracoes: nextView };
    },
  },

  // 4. modulos_saas_gerenciar
  {
    name: "modulos_saas_gerenciar",
    module: "financeiro",
    description:
      "Lista, cria ou edita módulos SaaS de precificação modular (tabela saas_modules, usados dentro de assinaturas). Para produtos/projetos vinculados a clientes, contratos, lançamentos e rentabilidade por produto (PDV, SHARK, etc.), use produtos_gerenciar.",
    requiredScope: "financeiro:ler",
    requiredScopesAny: ["financeiro:ler", "financeiro:escrever"],
    isWrite: true,
    requiresConfirmation: false,
    inputSchema: {
      type: "object",
      properties: {
        acao: { type: "string", enum: ["listar", "criar", "editar"], description: "Operação desejada." },
        id: { type: "string", description: "UUID do módulo (para editar)." },
        nome: { type: "string" },
        descricao: { type: "string" },
        preco_padrao: { type: ["number", "string"], description: "Preço mensal padrão em reais." },
        ativo: { type: "boolean" },
        ...CONFIRM_PROPS,
      },
      required: ["acao"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const acao = String(args.acao);

      if (acao === "listar") {
        assertScope(ctx.principal, "financeiro:ler", "listar módulos SaaS");
        const rows = await db.select().from(saasModulesTable).where(eq(saasModulesTable.workspaceId, wsId)).orderBy(asc(saasModulesTable.name));
        return {
          total: rows.length,
          modulos: rows.map((m) => ({
            id: m.id,
            nome: m.name,
            descricao: m.description,
            preco_padrao: moneyFields(m.defaultPrice),
            ativo: m.isActive,
          })),
        };
      }

      assertScope(ctx.principal, "financeiro:escrever", `${acao} módulo SaaS`);
      if (acao === "criar") {
        const nome = String(args.nome ?? "").trim();
        if (nome.length < 2) throw new FinanceDomainError("validacao", "Informe 'nome' do módulo.");
        const defaultPrice = args.preco_padrao !== undefined ? parseMoneyToCents({ valor: args.preco_padrao as any, fieldName: "preco_padrao", allowZero: true }) : 0;
        const description = typeof args.descricao === "string" ? args.descricao.trim() : null;

        if (!ctx.confirmed) {
          return buildDryRunResponse("modulos_saas_gerenciar", `Criar módulo SaaS "${nome}"`, {
            nome,
            descricao: description,
            preco_padrao: moneyFields(defaultPrice),
          });
        }
        const [created] = await db.insert(saasModulesTable).values({ workspaceId: wsId, name: nome, description, defaultPrice, isActive: true }).returning();
        return { ok: true, dry_run: false, confirmado: true, modulo: { id: created.id, nome: created.name, descricao: created.description, preco_padrao: moneyFields(created.defaultPrice), ativo: created.isActive } };
      }

      if (acao === "editar") {
        if (!isUuid(args.id)) throw new FinanceDomainError("validacao", "Informe 'id' UUID válido do módulo.");
        const [mod] = await db.select().from(saasModulesTable).where(and(eq(saasModulesTable.id, args.id), eq(saasModulesTable.workspaceId, wsId))).limit(1);
        if (!mod) throw new FinanceDomainError("nao_encontrado", `Módulo SaaS não encontrado: ${args.id}`);

        const updates: Record<string, unknown> = { updatedAt: new Date() };
        if (args.nome !== undefined) updates.name = String(args.nome).trim();
        if (args.descricao !== undefined) updates.description = args.descricao ? String(args.descricao).trim() : null;
        if (args.preco_padrao !== undefined) updates.defaultPrice = parseMoneyToCents({ valor: args.preco_padrao as any, fieldName: "preco_padrao", allowZero: true });
        if (args.ativo !== undefined) updates.isActive = Boolean(args.ativo);

        if (!ctx.confirmed) {
          return buildDryRunResponse("modulos_saas_gerenciar", `Editar módulo SaaS "${mod.name}"`, { id: mod.id, alteracoes: updates });
        }
        const [updated] = await db.update(saasModulesTable).set(updates).where(eq(saasModulesTable.id, mod.id)).returning();
        return { ok: true, dry_run: false, confirmado: true, modulo: { id: updated.id, nome: updated.name, descricao: updated.description, preco_padrao: moneyFields(updated.defaultPrice), ativo: updated.isActive } };
      }

      throw new FinanceDomainError("validacao", `Ação inválida: ${acao}`);
    },
  },

  // 5. venda_gerenciar
  {
    name: "venda_gerenciar",
    module: "financeiro",
    description:
      "Gerencia uma venda/contrato existente: editar produto/projeto, vendedor, título ou observações (acao='editar'), alterar status (ativa/pausada/cancelada/concluída), iniciar mensalidade aguardando entrega ou alterar módulos contratados.",
    requiredScope: "financeiro:escrever",
    isWrite: true,
    requiresConfirmation: true,
    inputSchema: {
      type: "object",
      properties: {
        acao: { type: "string", enum: ["editar", "alterar_status", "iniciar_item", "atualizar_modulos"], description: "Operação sobre a venda." },
        venda_id: { type: "string", description: "UUID da venda (para editar ou alterar_status)." },
        item_id: { type: "string", description: "UUID do sale_item de mensalidade (para iniciar_item ou atualizar_modulos)." },
        produto: { type: "string", description: "UUID, nome ou slug do produto/projeto (para acao='editar')." },
        responsavel_id: { type: "string", description: "UUID do vendedor (team_members.id) para acao='editar'." },
        titulo: { type: "string", description: "Novo título do contrato (para acao='editar')." },
        observacoes: { type: "string", description: "Novas observações do contrato (para acao='editar')." },
        status: { type: "string", enum: ["active", "paused", "cancelled", "completed"], description: "Novo status da venda." },
        data_inicio: { type: "string", description: "Data YYYY-MM-DD do início da cobrança (iniciar_item / vigência de módulos)." },
        modulos: {
          type: "array",
          description: "Nova lista de módulos contratados [{ modulo_id, preco }].",
          items: {
            type: "object",
            properties: {
              modulo_id: { type: "string" },
              preco: { type: ["number", "string"] },
            },
            required: ["modulo_id", "preco"],
          },
        },
        motivo: { type: "string" },
        ...CONFIRM_PROPS,
      },
      required: ["acao"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const acao = String(args.acao);

      if (acao === "editar") {
        if (!isUuid(args.venda_id)) throw new FinanceDomainError("validacao", "Informe 'venda_id' UUID válido.");
        const [sale] = await db.select().from(clientSalesTable).where(and(eq(clientSalesTable.id, args.venda_id), eq(clientSalesTable.workspaceId, wsId))).limit(1);
        if (!sale) throw new FinanceDomainError("nao_encontrado", `Venda não encontrada: ${args.venda_id}`);

        const updates: Record<string, unknown> = { updatedAt: new Date() };
        const diff: Record<string, { antes: unknown; depois: unknown }> = {};

        if (args.produto !== undefined) {
          const { projectId, projectName } = await resolveProjectId(wsId, args.produto);
          updates.projectId = projectId;
          diff.produto = { antes: sale.projectId, depois: { id: projectId, nome: projectName } };
        }
        if (args.responsavel_id !== undefined) {
          if (args.responsavel_id && !isUuid(args.responsavel_id)) {
            throw new FinanceDomainError("validacao", "responsavel_id deve ser UUID válido ou null.");
          }
          updates.sellerId = args.responsavel_id || null;
          diff.responsavel_id = { antes: sale.sellerId, depois: updates.sellerId };
        }
        if (args.titulo !== undefined) {
          const t = String(args.titulo).trim();
          if (!t) throw new FinanceDomainError("validacao", "titulo não pode ficar vazio.");
          updates.title = t;
          diff.titulo = { antes: sale.title, depois: t };
        }
        if (args.observacoes !== undefined) {
          updates.notes = args.observacoes ? String(args.observacoes).trim() : null;
          diff.observacoes = { antes: sale.notes, depois: updates.notes };
        }

        if (Object.keys(diff).length === 0) {
          throw new FinanceDomainError("validacao", "Informe ao menos um campo para editar (produto, responsavel_id, titulo, observacoes).");
        }

        if (!ctx.confirmed) {
          return buildDryRunResponse("venda_gerenciar", `Editar contrato "${sale.title}" (${Object.keys(diff).length} campo(s))`, {
            venda_id: sale.id,
            alteracoes: diff,
          });
        }

        const [updated] = await db.update(clientSalesTable).set(updates).where(eq(clientSalesTable.id, sale.id)).returning();
        await recordFinanceAudit(db, {
          workspaceId: wsId,
          actor: ctx.actor,
          entityType: "sale",
          entityId: sale.id,
          action: "updated",
          beforeJson: sale as unknown as Record<string, unknown>,
          afterJson: updated as unknown as Record<string, unknown>,
        });
        return { ok: true, dry_run: false, confirmado: true, venda: updated, alteracoes: diff };
      }

      if (acao === "alterar_status") {
        if (!isUuid(args.venda_id)) throw new FinanceDomainError("validacao", "Informe 'venda_id' UUID válido.");
        const nextStatus = String(args.status ?? "");
        if (!["active", "paused", "cancelled", "completed"].includes(nextStatus)) {
          throw new FinanceDomainError("validacao", "status deve ser active, paused, cancelled ou completed.");
        }
        const [sale] = await db.select().from(clientSalesTable).where(and(eq(clientSalesTable.id, args.venda_id), eq(clientSalesTable.workspaceId, wsId))).limit(1);
        if (!sale) throw new FinanceDomainError("nao_encontrado", `Venda não encontrada: ${args.venda_id}`);

        if (!ctx.confirmed) {
          return buildDryRunResponse("venda_gerenciar", `Alterar status da venda "${sale.title}" de ${sale.status} para ${nextStatus}`, {
            venda_id: sale.id,
            titulo: sale.title,
            status_atual: sale.status,
            status_novo: nextStatus,
            motivo: args.motivo ?? null,
          });
        }

        let cancelledReferralsCount = 0;
        await db.transaction(async (tx) => {
          await tx.update(clientSalesTable).set({ status: nextStatus, updatedAt: new Date() }).where(eq(clientSalesTable.id, sale.id));
          await tx.update(saleItemsTable).set({ status: nextStatus, updatedAt: new Date() }).where(eq(saleItemsTable.saleId, sale.id));
          if (nextStatus === "cancelled") {
            await tx
              .update(financialTransactionsTable)
              .set({ status: "cancelled", pauseBilling: true, updatedAt: new Date() })
              .where(and(eq(financialTransactionsTable.saleId, sale.id), eq(financialTransactionsTable.status, "pending"), isNull(financialTransactionsTable.deletedAt)));
            cancelledReferralsCount = await cancelReferralsOnSaleCancelledInTx(tx, {
              workspaceId: wsId,
              saleId: sale.id,
              clientId: sale.clientId,
              reason: typeof args.motivo === "string" ? args.motivo.trim() : null,
              actor: ctx.actor,
            });
          }
        });
        await recordFinanceAudit(db, {
          workspaceId: wsId,
          actor: ctx.actor,
          entityType: "sale",
          entityId: sale.id,
          action: "status_updated",
          beforeJson: { status: sale.status },
          afterJson: { status: nextStatus, cancelledReferralsCount },
        });
        return {
          ok: true,
          dry_run: false,
          confirmado: true,
          venda_id: sale.id,
          status: nextStatus,
          indicacoes_canceladas: cancelledReferralsCount,
        };
      }

      if (acao === "iniciar_item") {
        if (!isUuid(args.item_id)) throw new FinanceDomainError("validacao", "Informe 'item_id' UUID válido.");
        const [item] = await db.select().from(saleItemsTable).where(and(eq(saleItemsTable.id, args.item_id), eq(saleItemsTable.workspaceId, wsId))).limit(1);
        if (!item) throw new FinanceDomainError("nao_encontrado", `Item de venda não encontrado: ${args.item_id}`);
        const startDate = args.data_inicio ? parseIsoDateToNoonUtc(String(args.data_inicio), "data_inicio") : new Date();

        if (!ctx.confirmed) {
          return buildDryRunResponse("venda_gerenciar", `Iniciar cobrança recorrente do item "${item.label}" a partir de ${formatDateISO(startDate)}`, {
            item_id: item.id,
            rotulo: item.label,
            status_atual: item.status,
            data_inicio: formatDateISO(startDate),
          });
        }

        await db.update(saleItemsTable).set({ status: "active", startDate, updatedAt: new Date() }).where(eq(saleItemsTable.id, item.id));
        const generated = await syncAllSubscriptions(wsId);
        await recordFinanceAudit(db, {
          workspaceId: wsId,
          actor: ctx.actor,
          entityType: "sale_item",
          entityId: item.id,
          action: "started",
          afterJson: { startDate: formatDateISO(startDate), generated },
        });
        return { ok: true, dry_run: false, confirmado: true, item_id: item.id, data_inicio: formatDateISO(startDate), cobrancas_geradas: generated };
      }

      if (acao === "atualizar_modulos") {
        if (!isUuid(args.item_id)) throw new FinanceDomainError("validacao", "Informe 'item_id' UUID válido.");
        const [item] = await db.select().from(saleItemsTable).where(and(eq(saleItemsTable.id, args.item_id), eq(saleItemsTable.workspaceId, wsId))).limit(1);
        if (!item) throw new FinanceDomainError("nao_encontrado", `Item de venda não encontrado: ${args.item_id}`);
        const modInputs = Array.isArray(args.modulos) ? args.modulos : [];
        if (modInputs.length === 0) throw new FinanceDomainError("validacao", "Informe ao menos 1 módulo em 'modulos'.");

        const normalized = modInputs.map((m: any) => {
          if (!isUuid(m?.modulo_id)) throw new FinanceDomainError("validacao", "modulo_id inválido em 'modulos'.");
          return { moduleId: m.modulo_id, price: parseMoneyToCents({ valor: m.preco, fieldName: "preco", allowZero: true }) };
        });
        const effectiveDate = args.data_inicio ? parseIsoDateToNoonUtc(String(args.data_inicio), "data_inicio") : new Date();
        const totalNovo = normalized.reduce((s, m) => s + m.price, 0);

        if (!ctx.confirmed) {
          return buildDryRunResponse("venda_gerenciar", `Atualizar módulos do item "${item.label}" (novo total mensal)`, {
            item_id: item.id,
            vigencia: formatDateISO(effectiveDate),
            modulos: normalized.map((m) => ({ modulo_id: m.moduleId, preco: moneyFields(m.price) })),
            total_mensal_novo: moneyFields(totalNovo),
          });
        }

        await db.transaction(async (tx) => {
          await tx
            .update(saleModulesTable)
            .set({ endDate: effectiveDate })
            .where(and(eq(saleModulesTable.saleItemId, item.id), isNull(saleModulesTable.endDate)));
          await tx.insert(saleModulesTable).values(
            normalized.map((m) => ({
              workspaceId: wsId,
              saleItemId: item.id,
              moduleId: m.moduleId,
              price: m.price,
              startDate: effectiveDate,
            })),
          );
          await tx.update(saleItemsTable).set({ fixedAmount: totalNovo, updatedAt: new Date() }).where(eq(saleItemsTable.id, item.id));
        });
        return { ok: true, dry_run: false, confirmado: true, item_id: item.id, total_mensal_novo: moneyFields(totalNovo) };
      }

      throw new FinanceDomainError("validacao", `Ação inválida: ${acao}`);
    },
  },

  // 6. cliente_alterar_status
  {
    name: "cliente_alterar_status",
    module: "financeiro",
    description:
      "Cancela/desativa ou reativa cliente. Cancelar inativa o cliente, cancela contratos e futuros pendentes, pausa WhatsApp e remove do MRR (vencidos só com cancelar_vencidos=true). Reativar não ressuscita cancelados.",
    requiredScope: "clientes:escrever",
    isWrite: true,
    requiresConfirmation: true,
    inputSchema: {
      type: "object",
      properties: {
        cliente_id: { type: "string", description: "UUID do cliente." },
        acao: { type: "string", enum: ["cancelar", "desativar", "reativar"], description: "Operação desejada." },
        cancelar_vencidos: {
          type: "boolean",
          default: false,
          description: "false (padrão) preserva lançamentos já vencidos (com WhatsApp pausado); true cancela também os vencidos.",
        },
        motivo: { type: "string", description: "Motivo da alteração de status." },
        ...CONFIRM_PROPS,
      },
      required: ["cliente_id", "acao"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      if (!isUuid(args.cliente_id)) throw new FinanceDomainError("validacao", "cliente_id inválido.");
      const acao = String(args.acao);
      if (acao !== "desativar" && acao !== "cancelar" && acao !== "reativar") {
        throw new FinanceDomainError("validacao", "acao deve ser cancelar, desativar ou reativar.");
      }
      const isCancel = acao === "desativar" || acao === "cancelar";
      const motivo = isCancel ? requireReason(args, "cancelar/desativar cliente") : (typeof args.motivo === "string" ? args.motivo.trim() : null);

      const [client] = await db.select().from(clientsTable).where(and(eq(clientsTable.id, args.cliente_id), eq(clientsTable.workspaceId, wsId))).limit(1);
      if (!client) throw new FinanceDomainError("nao_encontrado", `Cliente não encontrado: ${args.cliente_id}`);
      const nextStatus = isCancel ? "inactive" : "active";
      const cancelOverdue = args.cancelar_vencidos === true;
      const todayISO = todaySaoPauloISO();

      if (!ctx.confirmed) {
        if (isCancel) {
          const [sales, txs] = await Promise.all([
            db.select().from(clientSalesTable).where(and(eq(clientSalesTable.workspaceId, wsId), eq(clientSalesTable.clientId, client.id))),
            db
              .select()
              .from(financialTransactionsTable)
              .where(
                and(
                  eq(financialTransactionsTable.workspaceId, wsId),
                  eq(financialTransactionsTable.clientId, client.id),
                  eq(financialTransactionsTable.type, "inflow"),
                  isNull(financialTransactionsTable.deletedAt),
                ),
              ),
          ]);
          const activeSales = sales.filter((s) => s.status !== "cancelled");
          const futurePending = txs.filter((t) => t.status === "pending" && !isAbonadoTransaction(t) && (formatDateISO(t.dueDate) ?? "") >= todayISO);
          const overduePending = txs.filter((t) => t.status === "pending" && !isAbonadoTransaction(t) && (formatDateISO(t.dueDate) ?? "") < todayISO);

          return buildDryRunResponse(
            "cliente_alterar_status",
            `Cancelar/desativar cliente "${client.name}" (${activeSales.length} contrato(s), ${futurePending.length} futuro(s)${cancelOverdue ? `, ${overduePending.length} vencido(s)` : ""})`,
            {
              cliente_id: client.id,
              nome: client.name,
              status_atual: client.status,
              status_novo: "inactive",
              cancelar_vencidos: cancelOverdue,
              contratos_a_cancelar: activeSales.length,
              lancamentos_futuros_a_cancelar: futurePending.length,
              lancamentos_vencidos_a_cancelar: cancelOverdue ? overduePending.length : 0,
              lancamentos_vencidos_preservados: cancelOverdue ? 0 : overduePending.length,
              regua_whatsapp_pausada: true,
              motivo,
            },
            [
              "Ao cancelar/desativar o cliente, serão cancelados automaticamente seus contratos ativos (derrubando MRR), lançamentos futuros pendentes, fila WhatsApp e créditos de abono não usados. Lançamentos vencidos só são cancelados com cancelar_vencidos=true.",
            ],
          );
        }

        return buildDryRunResponse(
          "cliente_alterar_status",
          `Reativar cliente "${client.name}" (lançamentos cancelados não são ressuscitados)`,
          {
            cliente_id: client.id,
            nome: client.name,
            status_atual: client.status,
            status_novo: "active",
            ressuscita_lancamentos_cancelados: false,
            motivo,
          },
        );
      }

      if (nextStatus === "inactive") {
        const cancelResult = await db.transaction((tx) =>
          cancelClientInTx(tx, {
            workspaceId: wsId,
            clientId: client.id,
            reason: motivo,
            actor: ctx.actor,
            cancelOverdue,
            referenceDateISO: todayISO,
          }),
        );
        return {
          ok: true,
          dry_run: false,
          confirmado: true,
          cliente: { id: cancelResult.client.id, nome: cancelResult.client.name, status: cancelResult.client.status, autoriza_whatsapp: false },
          cancelamento: {
            vendas_canceladas: cancelResult.cancelledSalesCount,
            contratos_cancelados: cancelResult.cancelledContractsCount,
            lancamentos_futuros_cancelados: cancelResult.cancelledFutureTransactionsCount,
            lancamentos_vencidos_cancelados: cancelResult.cancelledOverdueTransactionsCount,
            lancamentos_vencidos_preservados: cancelResult.preservedOverdueTransactionsCount,
            creditos_abono_cancelados: cancelResult.cancelledReferrerCreditsCount,
            indicacoes_como_indicado_canceladas: cancelResult.cancelledReferredIndicationsCount,
            regua_whatsapp_pausada: true,
          },
        };
      }

      await db.update(clientsTable).set({ status: nextStatus, updatedAt: new Date() }).where(eq(clientsTable.id, client.id));
      await recordFinanceAudit(db, {
        workspaceId: wsId,
        actor: ctx.actor,
        entityType: "client",
        entityId: client.id,
        action: "reactivated",
        beforeJson: { status: client.status },
        afterJson: { status: nextStatus, motivo, ressuscita_lancamentos_cancelados: false },
      });
      return {
        ok: true,
        dry_run: false,
        confirmado: true,
        cliente: { id: client.id, nome: client.name, status: nextStatus },
        ressuscita_lancamentos_cancelados: false,
      };
    },
  },

  // 7. equipe_performance_comissoes
  {
    name: "equipe_performance_comissoes",
    module: "financeiro",
    description: "Consulta performance comercial da equipe, metas de novos clientes, níveis de carreira e comissões detalhadas do mês.",
    requiredScope: "financeiro:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        mes: { type: "string", description: "Mês YYYY-MM (padrão: mês atual)." },
        colaborador_id: { type: "string", description: "UUID opcional do colaborador." },
      },
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const { key: ym } = parseMonthParam(typeof args.mes === "string" ? args.mes : undefined);

      const members = await db
        .select()
        .from(teamMembersTable)
        .where(eq(teamMembersTable.workspaceId, wsId))
        .orderBy(asc(teamMembersTable.name));

      const commConds = [eq(teamCommissionsTable.workspaceId, wsId), eq(teamCommissionsTable.referenceMonth, ym)];
      if (args.colaborador_id) {
        if (!isUuid(args.colaborador_id)) throw new FinanceDomainError("validacao", "colaborador_id inválido.");
        commConds.push(eq(teamCommissionsTable.memberId, args.colaborador_id));
      }
      const commissions = await db
        .select()
        .from(teamCommissionsTable)
        .where(and(...commConds))
        .orderBy(desc(teamCommissionsTable.createdAt));

      const memberMap = new Map(members.map((m) => [m.id, m]));
      const totalComissoes = commissions.reduce((s, c) => s + c.amount, 0);

      return {
        mes: ym,
        resumo: {
          colaboradores_ativos: members.filter((m) => m.status === "active").length,
          total_comissoes_mes: moneyFields(totalComissoes),
          quantidade_comissoes: commissions.length,
        },
        colaboradores: members.map((m) => {
          const ownComms = commissions.filter((c) => c.memberId === m.id);
          return {
            id: m.id,
            nome: m.name,
            cargo: m.roleTitle,
            papel: m.role,
            nivel_carreira: m.careerLevel,
            meses_meta_consecutivos: m.consecutiveTargetMonths,
            meta_clientes: m.targetClients,
            bonus_meta: moneyFields(m.targetBonus),
            salario_base: moneyFields(m.baseSalary),
            comissoes_mes: moneyFields(ownComms.reduce((s, c) => s + c.amount, 0)),
            status: m.status,
          };
        }),
        comissoes: commissions.map((c) => ({
          id: c.id,
          colaborador: memberMap.get(c.memberId)?.name ?? c.memberId,
          tipo: c.type,
          valor: moneyFields(c.amount),
          status: c.status,
          pago_em: formatTimestampSaoPaulo(c.paidAt),
          observacao: c.notes,
        })),
      };
    },
  },

  // 8. colaborador_promover
  {
    name: "colaborador_promover",
    module: "financeiro",
    description: "Promove o nível de carreira de um colaborador (e opcionalmente atualiza cargo e salário base).",
    requiredScope: "financeiro:escrever",
    isWrite: true,
    requiresConfirmation: true,
    inputSchema: {
      type: "object",
      properties: {
        colaborador_id: { type: "string", description: "UUID do colaborador." },
        novo_nivel: { type: "number", description: "Novo nível de carreira (padrão: nível atual + 1)." },
        novo_cargo: { type: "string", description: "Novo título de cargo (opcional)." },
        novo_salario_base: { type: ["number", "string"], description: "Novo salário base em reais (opcional)." },
        ...CONFIRM_PROPS,
      },
      required: ["colaborador_id"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      if (!isUuid(args.colaborador_id)) throw new FinanceDomainError("validacao", "colaborador_id inválido.");
      const [member] = await db
        .select()
        .from(teamMembersTable)
        .where(and(eq(teamMembersTable.id, args.colaborador_id), eq(teamMembersTable.workspaceId, wsId)))
        .limit(1);
      if (!member) throw new FinanceDomainError("nao_encontrado", `Colaborador não encontrado: ${args.colaborador_id}`);

      const nextLevel = args.novo_nivel !== undefined ? Math.max(1, Math.round(Number(args.novo_nivel))) : member.careerLevel + 1;
      const nextRoleTitle = typeof args.novo_cargo === "string" && args.novo_cargo.trim() ? args.novo_cargo.trim() : member.roleTitle;
      const nextSalary = args.novo_salario_base !== undefined ? parseMoneyToCents({ valor: args.novo_salario_base as any, fieldName: "novo_salario_base", allowZero: true }) : member.baseSalary;

      if (!ctx.confirmed) {
        return buildDryRunResponse("colaborador_promover", `Promover "${member.name}" do nível ${member.careerLevel} para ${nextLevel}`, {
          colaborador_id: member.id,
          nome: member.name,
          antes: { nivel: member.careerLevel, cargo: member.roleTitle, salario_base: moneyFields(member.baseSalary) },
          depois: { nivel: nextLevel, cargo: nextRoleTitle, salario_base: moneyFields(nextSalary) },
        });
      }

      const [updated] = await db
        .update(teamMembersTable)
        .set({ careerLevel: nextLevel, roleTitle: nextRoleTitle, baseSalary: nextSalary, updatedAt: new Date() })
        .where(eq(teamMembersTable.id, member.id))
        .returning();

      await recordFinanceAudit(db, {
        workspaceId: wsId,
        actor: ctx.actor,
        entityType: "team_member",
        entityId: member.id,
        action: "promoted",
        beforeJson: { careerLevel: member.careerLevel, roleTitle: member.roleTitle, baseSalary: member.baseSalary },
        afterJson: { careerLevel: updated.careerLevel, roleTitle: updated.roleTitle, baseSalary: updated.baseSalary },
      });

      return {
        ok: true,
        dry_run: false,
        confirmado: true,
        colaborador: { id: updated.id, nome: updated.name, nivel_carreira: updated.careerLevel, cargo: updated.roleTitle, salario_base: moneyFields(updated.baseSalary) },
      };
    },
  },

  // 9. produtos_gerenciar (Projects/Products em projectsTable — acessível com escopos financeiros)
  {
    name: "produtos_gerenciar",
    module: "financeiro",
    description:
      "Lista, cria ou edita produtos/projetos da empresa (tabela projects — ex.: PDV, SHARK, LEADGER) usados para vincular clientes, contratos, lançamentos e calcular rentabilidade por produto.",
    requiredScope: "financeiro:ler",
    requiredScopesAny: ["financeiro:ler", "financeiro:escrever", "clientes:escrever", "projetos:ler", "projetos:escrever"],
    isWrite: true,
    requiresConfirmation: false,
    inputSchema: {
      type: "object",
      properties: {
        acao: { type: "string", enum: ["listar", "criar", "editar"], description: "Operação desejada." },
        id: { type: "string", description: "UUID, nome ou slug do produto/projeto (para editar)." },
        nome: { type: "string", description: "Nome do produto/projeto (ex.: PDV, SHARK, Site Institucional)." },
        cor: { type: "string", description: "Cor hex (padrão #7C5AC2)." },
        status: { type: "string", description: "Status do projeto (padrão 'Em andamento')." },
        ...CONFIRM_PROPS,
      },
      required: ["acao"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const acao = String(args.acao);

      if (acao === "listar") {
        const rows = await db
          .select()
          .from(projectsTable)
          .where(eq(projectsTable.workspaceId, wsId))
          .orderBy(asc(projectsTable.name));
        return {
          total: rows.length,
          produtos: rows.map((p) => ({
            id: p.id,
            nome: p.name,
            slug: normalizeSlug(p.name),
            cor: p.color,
            status: p.status,
            criado_em: formatTimestampSaoPaulo(p.createdAt),
          })),
        };
      }

      const canWrite =
        ctx.principal.scopes.has("financeiro:escrever") ||
        ctx.principal.scopes.has("clientes:escrever") ||
        ctx.principal.scopes.has("projetos:escrever");
      if (!canWrite) {
        throw new FinanceDomainError(
          "sem_permissao",
          "Escopo insuficiente para criar/editar produtos. Necessário: financeiro:escrever, clientes:escrever ou projetos:escrever.",
        );
      }

      if (acao === "criar") {
        const nome = String(args.nome ?? "").trim();
        if (nome.length < 2) throw new FinanceDomainError("validacao", "Informe 'nome' do produto/projeto com ao menos 2 caracteres.");

        // Evitar duplicata por slug
        const existing = await db.select().from(projectsTable).where(eq(projectsTable.workspaceId, wsId));
        const slug = normalizeSlug(nome);
        const dup = existing.find((p) => normalizeSlug(p.name) === slug);
        if (dup) {
          return {
            ok: true,
            ja_existia: true,
            produto: { id: dup.id, nome: dup.name, slug: normalizeSlug(dup.name), cor: dup.color, status: dup.status },
          };
        }

        const actor = await resolveActorUserId(wsId, ctx.principal);
        const color = typeof args.cor === "string" && args.cor.trim() ? args.cor.trim() : "#7C5AC2";
        const status = typeof args.status === "string" && args.status.trim() ? args.status.trim() : "Em andamento";

        const created = await db.transaction(async (tx) => {
          const [proj] = await tx
            .insert(projectsTable)
            .values({
              workspaceId: wsId,
              name: nome,
              color,
              status,
              isFavorite: false,
              createdBy: actor.userId,
            })
            .returning();

          await tx
            .insert(columnsTable)
            .values(["A Fazer", "Em Progresso", "Em Revisão", "Concluído"].map((title, idx) => ({ projectId: proj.id, title, position: idx })));

          await recordFinanceAudit(tx, {
            workspaceId: wsId,
            actor: ctx.actor,
            entityType: "project",
            entityId: proj.id,
            action: "created",
            afterJson: { id: proj.id, name: proj.name, color: proj.color, status: proj.status },
          });
          return proj;
        });

        return {
          ok: true,
          ja_existia: false,
          produto: { id: created.id, nome: created.name, slug: normalizeSlug(created.name), cor: created.color, status: created.status },
        };
      }

      if (acao === "editar") {
        const target = args.id ?? args.nome;
        const resolved = await resolveProjectId(wsId, target);
        if (!resolved.projectId) {
          throw new FinanceDomainError("validacao", "Informe 'id' UUID, nome ou slug válido de um produto existente.");
        }
        const updates: Record<string, unknown> = { updatedAt: new Date() };
        if (args.nome !== undefined && String(args.nome).trim().length >= 2) updates.name = String(args.nome).trim();
        if (typeof args.cor === "string" && args.cor.trim()) updates.color = args.cor.trim();
        if (typeof args.status === "string" && args.status.trim()) updates.status = args.status.trim();

        const [updated] = await db
          .update(projectsTable)
          .set(updates)
          .where(and(eq(projectsTable.id, resolved.projectId), eq(projectsTable.workspaceId, wsId)))
          .returning();

        return {
          ok: true,
          produto: { id: updated.id, nome: updated.name, slug: normalizeSlug(updated.name), cor: updated.color, status: updated.status },
        };
      }

      throw new FinanceDomainError("validacao", `Ação inválida: ${acao}`);
    },
  },
];
