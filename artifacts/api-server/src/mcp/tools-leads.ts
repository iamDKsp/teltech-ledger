import { randomUUID } from "node:crypto";
import { db, demoLeadsTable, leadCadenceStepsTable, whatsappMessagesTable } from "@workspace/db";
import { and, asc, desc, eq, or } from "drizzle-orm";
import { FinanceDomainError, formatTimestampSaoPaulo } from "../services/finance-format";
import {
  buildDefaultCadenceSeeds,
  canonicalLeadPhone,
  ensureCadenceStepsForSource,
  ensureDemoLeadsSchema,
  normalizeLeadPhone,
  renderLeadCadenceBody,
} from "../services/lead-cadence";
import { triggerImmediateWorker } from "../services/whatsapp-automation";
import {
  assertClientMessageDecisionConfirmed,
  loadClientMessagingSettings,
  parseOptionalClientMessageArg,
  resolveClientMessageDecision,
} from "../services/client-messaging-policy";
import { assertScope, buildDryRunResponse, isUuid } from "./helpers";
import type { McpToolDefinition } from "./types";

const CONFIRM_PROPS = {
  confirmado: { type: "boolean", description: "false (padrão) retorna prévia dry_run; true executa.", default: false },
  idempotency_key: { type: "string" },
} as const;

const VALID_LEAD_STATUSES = ["active_cadence", "paused", "replied", "converted", "completed", "discarded"] as const;

export const LEADS_TOOLS: McpToolDefinition[] = [
  // 1. leads_demo_listar
  {
    name: "leads_demo_listar",
    module: "leads",
    description: "Lista leads do funil demo com KPIs por status/origem, contagem de passos de cadência e busca por nome/telefone/e-mail.",
    requiredScope: "leads:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        origem: { type: "string", description: "Slug da origem (ex.: pdv_lojista)." },
        status: { type: "string", enum: ["active_cadence", "paused", "replied", "converted", "opted_out", "completed", "discarded"] },
        busca: { type: "string" },
        limite: { type: "number", default: 50, maximum: 100 },
      },
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      await ensureDemoLeadsSchema();

      const allLeads = await db
        .select()
        .from(demoLeadsTable)
        .where(eq(demoLeadsTable.workspaceId, wsId))
        .orderBy(desc(demoLeadsTable.lastAccessAt));

      const sourceFilter = typeof args.origem === "string" && args.origem.trim() ? args.origem.trim() : null;
      const statusFilter = typeof args.status === "string" && args.status.trim() ? args.status.trim() : null;
      const search = typeof args.busca === "string" ? args.busca.trim().toLowerCase() : "";
      const limit = Math.min(100, Math.max(1, Number(args.limite ?? 50)));

      const filtered = allLeads.filter((l) => {
        if (sourceFilter && l.source !== sourceFilter) return false;
        if (statusFilter && l.status !== statusFilter) return false;
        if (
          search &&
          !l.name.toLowerCase().includes(search) &&
          !l.phone.toLowerCase().includes(search) &&
          !(l.email || "").toLowerCase().includes(search)
        ) {
          return false;
        }
        return true;
      });

      const kpis = {
        total: filtered.length,
        em_cadencia: filtered.filter((l) => l.status === "active_cadence").length,
        responderam: filtered.filter((l) => l.status === "replied").length,
        pausados: filtered.filter((l) => l.status === "paused").length,
        convertidos: filtered.filter((l) => l.status === "converted").length,
        concluidos: filtered.filter((l) => l.status === "completed").length,
        descartados: filtered.filter((l) => l.status === "discarded").length,
      };

      return {
        kpis,
        origens_encontradas: Array.from(new Set(allLeads.map((l) => l.source))),
        leads: filtered.slice(0, limit).map((l) => ({
          id: l.id,
          nome: l.name,
          telefone: l.phone,
          email: l.email,
          origem: l.source,
          origem_label: l.sourceLabel,
          status: l.status,
          motivo_pausa: l.pauseReason,
          acessos: l.accessCount,
          passo_atual: l.currentStep,
          proximo_passo: l.nextStepOrder,
          proximo_envio_em: formatTimestampSaoPaulo(l.nextStepAt),
          mensagens_enviadas: l.sentCount,
          ultimo_acesso_em: formatTimestampSaoPaulo(l.lastAccessAt),
          respondeu_em: formatTimestampSaoPaulo(l.repliedAt),
          notas: l.notes,
        })),
      };
    },
  },

  // 2. lead_demo_obter_mensagens
  {
    name: "lead_demo_obter_mensagens",
    module: "leads",
    description: "Retorna os detalhes de um lead do funil demo e todo o histórico de mensagens trocadas com ele.",
    requiredScope: "leads:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        lead_id: { type: "string", description: "UUID do lead." },
      },
      required: ["lead_id"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      await ensureDemoLeadsSchema();
      if (!isUuid(args.lead_id)) throw new FinanceDomainError("validacao", "lead_id inválido.");

      const [lead] = await db
        .select()
        .from(demoLeadsTable)
        .where(and(eq(demoLeadsTable.id, args.lead_id), eq(demoLeadsTable.workspaceId, wsId)))
        .limit(1);
      if (!lead) throw new FinanceDomainError("nao_encontrado", `Lead não encontrado: ${args.lead_id}`);

      const canonical = canonicalLeadPhone(lead.phone) || lead.phone;
      const msgs = await db
        .select()
        .from(whatsappMessagesTable)
        .where(
          and(
            eq(whatsappMessagesTable.workspaceId, wsId),
            or(
              eq(whatsappMessagesTable.demoLeadId, lead.id),
              eq(whatsappMessagesTable.recipient, canonical),
              eq(whatsappMessagesTable.senderPhone, canonical),
            ),
          ),
        )
        .orderBy(asc(whatsappMessagesTable.createdAt));

      return {
        lead: {
          id: lead.id,
          nome: lead.name,
          telefone: lead.phone,
          email: lead.email,
          origem: lead.source,
          status: lead.status,
          passo_atual: lead.currentStep,
          proximo_passo: lead.nextStepOrder,
          proximo_envio_em: formatTimestampSaoPaulo(lead.nextStepAt),
          notas: lead.notes,
        },
        total_mensagens: msgs.length,
        mensagens: msgs.map((m) => ({
          id: m.id,
          direcao: m.direction,
          tipo: m.kind,
          passo_cadencia: m.cadenceStep,
          status: m.status,
          texto: m.body,
          erro: m.lastError,
          enviado_em: formatTimestampSaoPaulo(m.sentAt ?? m.createdAt),
        })),
      };
    },
  },

  // 3. lead_demo_agir (Tier 1 para atualizar status/notas; Tier 2 para enviar_agora e simular)
  {
    name: "lead_demo_agir",
    module: "leads",
    description:
      "Atua sobre leads do funil demo: atualizar status/notas/pausar cadência (Tier 1 direto), simular entrada de lead (Tier 2) ou disparar imediatamente o próximo passo WhatsApp (Tier 2 + confirmado=true).",
    requiredScope: "leads:escrever",
    isWrite: true,
    requiresConfirmation: false,
    inputSchema: {
      type: "object",
      properties: {
        acao: { type: "string", enum: ["atualizar", "enviar_agora", "simular"] },
        lead_id: { type: "string", description: "UUID do lead (para atualizar / enviar_agora)." },
        status: { type: "string", enum: ["active_cadence", "paused", "replied", "converted", "completed", "discarded"] },
        notas: { type: "string" },
        motivo_pausa: { type: "string" },
        passo_ordem: { type: "number", description: "Opcional: ordem específica do passo para enviar_agora." },
        // Simulação
        origem: { type: "string", default: "pdv_lojista" },
        origem_label: { type: "string", default: "PDV Lojista" },
        nome: { type: "string" },
        telefone: { type: "string" },
        email: { type: "string" },
        enviar_mensagem_cliente: { type: "boolean", description: "Em enviar_agora/simular: true envia/inicia cadência WhatsApp; false cancela envio ou cria lead pausado." },
        ...CONFIRM_PROPS,
      },
      required: ["acao"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      await ensureDemoLeadsSchema();
      const acao = String(args.acao);

      if (acao === "atualizar") {
        if (!isUuid(args.lead_id)) throw new FinanceDomainError("validacao", "lead_id inválido.");
        const [lead] = await db
          .select()
          .from(demoLeadsTable)
          .where(and(eq(demoLeadsTable.id, args.lead_id), eq(demoLeadsTable.workspaceId, wsId)))
          .limit(1);
        if (!lead) throw new FinanceDomainError("nao_encontrado", `Lead não encontrado: ${args.lead_id}`);

        const updates: Record<string, unknown> = { updatedAt: new Date() };
        if (args.status !== undefined) {
          const st = String(args.status);
          if (!(VALID_LEAD_STATUSES as readonly string[]).includes(st)) {
            throw new FinanceDomainError("validacao", `status inválido: ${st}`);
          }
          updates.status = st;
          if (st === "paused") {
            updates.pauseReason = typeof args.motivo_pausa === "string" && args.motivo_pausa.trim() ? args.motivo_pausa.trim() : "pausado_via_mcp";
          } else if (st === "active_cadence") {
            updates.pauseReason = null;
          }
        }
        if (args.notas !== undefined) updates.notes = args.notas ? String(args.notas) : null;
        if (args.motivo_pausa !== undefined) updates.pauseReason = args.motivo_pausa ? String(args.motivo_pausa) : null;

        const [updated] = await db.update(demoLeadsTable).set(updates).where(eq(demoLeadsTable.id, lead.id)).returning();
        return {
          ok: true,
          lead: { id: updated.id, nome: updated.name, status: updated.status, motivo_pausa: updated.pauseReason, notas: updated.notes },
        };
      }

      if (acao === "enviar_agora") {
        if (!isUuid(args.lead_id)) throw new FinanceDomainError("validacao", "lead_id inválido.");
        const [lead] = await db
          .select()
          .from(demoLeadsTable)
          .where(and(eq(demoLeadsTable.id, args.lead_id), eq(demoLeadsTable.workspaceId, wsId)))
          .limit(1);
        if (!lead) throw new FinanceDomainError("nao_encontrado", `Lead não encontrado: ${args.lead_id}`);

        const steps = await ensureCadenceStepsForSource(db, wsId, lead.source, lead.sourceLabel);
        const seqSteps = steps.filter((s) => s.stepKind === "sequence" && s.enabled).sort((a, b) => a.stepOrder - b.stepOrder);
        const desiredOrder = args.passo_ordem ? Number(args.passo_ordem) : (lead.nextStepOrder ?? lead.currentStep + 1);
        const step = seqSteps.find((s) => s.stepOrder === desiredOrder) ?? seqSteps[0];
        if (!step) throw new FinanceDomainError("conflito_estado", `Nenhum passo de cadência ativo encontrado para origem "${lead.source}".`);

        const renderedBody = renderLeadCadenceBody(
          step.bodyTemplate,
          { name: lead.name, sourceLabel: step.productLabel || lead.sourceLabel, accessCount: lead.accessCount },
          { assistantName: "Nexus", companyName: "Teltech" },
        );

        const policySettings = await loadClientMessagingSettings(wsId);
        const explicitSend = parseOptionalClientMessageArg(args.enviar_mensagem_cliente);
        const decision = resolveClientMessageDecision({
          explicitSend,
          wouldSendClientMessage: true,
          confirmBeforeClientMessage: policySettings.confirmBeforeClientMessage,
          recipientName: lead.name,
          recipientPhone: lead.phone,
          messageKindLabel: `passo ${step.stepOrder} ("${step.title}") da cadência`,
          previewText: renderedBody,
        });

        if (!ctx.confirmed) {
          return buildDryRunResponse(
            "lead_demo_agir",
            `Disparar passo ${step.stepOrder} ("${step.title}") no WhatsApp para o lead "${lead.name}" (${lead.phone})`,
            {
              lead_id: lead.id,
              nome: lead.name,
              telefone: lead.phone,
              passo: step.stepOrder,
              titulo_passo: step.title,
              previa_mensagem: renderedBody,
              mensagem_cliente: decision.mcpPreview,
            },
            decision.dryRunAviso ? [decision.dryRunAviso] : [],
          );
        }

        assertClientMessageDecisionConfirmed(decision, "lead_demo_agir");
        if (!decision.shouldSend) {
          return {
            ok: true,
            dry_run: false,
            confirmado: true,
            mensagem_enviada: false,
            enviar_mensagem_cliente: false,
            motivo: "Disparo ao lead desativado (enviar_mensagem_cliente=false).",
          };
        }

        const canonical = canonicalLeadPhone(lead.phone) || lead.phone;
        const [queued] = await db
          .insert(whatsappMessagesTable)
          .values({
            workspaceId: wsId,
            demoLeadId: lead.id,
            cadenceStep: step.stepOrder,
            dedupeKey: `lead-manual:${wsId}:${lead.id}:step${step.stepOrder}:${Date.now()}`,
            kind: "lead_cadence",
            recipient: canonical,
            direction: "outbound",
            body: renderedBody,
            status: "queued",
            isRead: true,
            nextAttemptAt: new Date(),
          })
          .returning();

        triggerImmediateWorker();
        return {
          ok: true,
          dry_run: false,
          confirmado: true,
          enviar_mensagem_cliente: true,
          mensagem_enviada: true,
          mensagem_enfileirada: { id: queued.id, lead: lead.name, telefone: canonical, passo: step.stepOrder, status: queued.status },
        };
      }

      if (acao === "simular") {
        const nome = String(args.nome ?? "").trim();
        const rawPhone = String(args.telefone ?? "").trim();
        if (!nome || !rawPhone) throw new FinanceDomainError("validacao", "Informe 'nome' e 'telefone' para simular lead.");
        const normalized = normalizeLeadPhone(rawPhone);
        if (!normalized) throw new FinanceDomainError("validacao", "Telefone inválido.");
        const source = typeof args.origem === "string" && args.origem.trim() ? args.origem.trim() : "pdv_lojista";
        const sourceLabel = typeof args.origem_label === "string" && args.origem_label.trim() ? args.origem_label.trim() : "PDV Lojista";

        const policySettings = await loadClientMessagingSettings(wsId);
        const explicitSend = parseOptionalClientMessageArg(args.enviar_mensagem_cliente);
        const decision = resolveClientMessageDecision({
          explicitSend,
          wouldSendClientMessage: true,
          confirmBeforeClientMessage: policySettings.confirmBeforeClientMessage,
          recipientName: nome,
          recipientPhone: normalized,
          messageKindLabel: `cadência automática WhatsApp (${sourceLabel})`,
        });

        if (!ctx.confirmed) {
          return buildDryRunResponse(
            "lead_demo_agir",
            `Simular entrada do lead "${nome}" (${normalized}) na origem "${source}"`,
            {
              nome,
              telefone: normalized,
              email: args.email ?? null,
              origem: source,
              origem_label: sourceLabel,
              mensagem_cliente: decision.mcpPreview,
            },
            decision.dryRunAviso ? [decision.dryRunAviso] : [],
          );
        }

        assertClientMessageDecisionConfirmed(decision, "lead_demo_agir");

        await ensureCadenceStepsForSource(db, wsId, source, sourceLabel);
        const startCadence = decision.shouldSend;
        const [created] = await db
          .insert(demoLeadsTable)
          .values({
            workspaceId: wsId,
            source,
            sourceLabel,
            externalId: `sim-mcp-${randomUUID().slice(0, 8)}`,
            name: nome,
            phone: normalized,
            email: typeof args.email === "string" ? args.email.trim() || null : null,
            status: startCadence ? "active_cadence" : "paused",
            pauseReason: startCadence ? null : "Envio automático desativado (enviar_mensagem_cliente=false)",
            currentStep: 0,
            nextStepOrder: 1,
            nextStepAt: startCadence ? new Date(Date.now() + 2 * 60_000) : null,
            notes: typeof args.notas === "string" ? args.notas : "Simulado via MCP",
          })
          .returning();

        return {
          ok: true,
          dry_run: false,
          confirmado: true,
          enviar_mensagem_cliente: startCadence,
          cadencia_iniciada: startCadence,
          lead: { id: created.id, nome: created.name, telefone: created.phone, origem: created.source, status: created.status },
        };
      }

      throw new FinanceDomainError("validacao", `Ação inválida: ${acao}`);
    },
  },

  // 4. leads_cadencia_gerenciar (leitura direta; editar/resetar Tier 2)
  {
    name: "leads_cadencia_gerenciar",
    module: "leads",
    description: "Consulta (leitura), edita ou restaura os passos padrão da régua de cadência automática de uma origem do funil demo (Tier 2 ao alterar).",
    requiredScope: "leads:ler",
    requiredScopesAny: ["leads:ler", "leads:escrever"],
    isWrite: true,
    requiresConfirmation: false,
    inputSchema: {
      type: "object",
      properties: {
        acao: { type: "string", enum: ["obter", "salvar", "restaurar_padrao"] },
        origem: { type: "string", description: "Slug da origem (ex.: pdv_lojista)." },
        produto_label: { type: "string", description: "Nome amigável do produto (ex.: PDV Lojista)." },
        passos: {
          type: "array",
          description: "Lista completa de passos (para salvar).",
          items: {
            type: "object",
            properties: {
              tipo: { type: "string", enum: ["sequence", "reaccess"] },
              ordem: { type: "number" },
              titulo: { type: "string" },
              atraso_minutos: { type: "number" },
              respeitar_horario_comercial: { type: "boolean" },
              hora_inicio: { type: "number" },
              hora_fim: { type: "number" },
              template: { type: "string" },
              ativo: { type: "boolean" },
            },
            required: ["ordem", "titulo", "atraso_minutos", "template"],
          },
        },
        ...CONFIRM_PROPS,
      },
      required: ["acao", "origem"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      await ensureDemoLeadsSchema();
      const acao = String(args.acao);
      const source = String(args.origem ?? "").trim();
      if (!source) throw new FinanceDomainError("validacao", "Informe 'origem'.");
      const label = typeof args.produto_label === "string" && args.produto_label.trim() ? args.produto_label.trim() : source;

      if (acao === "obter") {
        assertScope(ctx.principal, "leads:ler", "consultar cadência de leads");
        const steps = await ensureCadenceStepsForSource(db, wsId, source, label);
        return {
          origem: source,
          total: steps.length,
          passos: steps.map((s) => ({
            id: s.id,
            tipo: s.stepKind,
            ordem: s.stepOrder,
            titulo: s.title,
            atraso_minutos: s.delayMinutes,
            respeitar_horario_comercial: s.respectBusinessHours,
            hora_inicio: s.businessStartHour,
            hora_fim: s.businessEndHour,
            template: s.bodyTemplate,
            ativo: s.enabled,
          })),
        };
      }

      assertScope(ctx.principal, "leads:escrever", "alterar cadência de leads");

      if (acao === "restaurar_padrao") {
        const seeds = buildDefaultCadenceSeeds(source, label);
        if (!ctx.confirmed) {
          return buildDryRunResponse("leads_cadencia_gerenciar", `Restaurar ${seeds.length} passos padrão da cadência "${source}"`, {
            origem: source,
            passos_padrao: seeds.length,
          });
        }
        await db.transaction(async (tx) => {
          await tx.delete(leadCadenceStepsTable).where(and(eq(leadCadenceStepsTable.workspaceId, wsId), eq(leadCadenceStepsTable.source, source)));
          await tx.insert(leadCadenceStepsTable).values(seeds.map((s) => ({ ...s, workspaceId: wsId, source, productLabel: label })));
        });
        return { ok: true, dry_run: false, confirmado: true, origem: source, passos_restaurados: seeds.length };
      }

      if (acao === "salvar") {
        const rawSteps = Array.isArray(args.passos) ? args.passos : [];
        if (rawSteps.length === 0) throw new FinanceDomainError("validacao", "Informe 'passos' com ao menos 1 passo.");
        const normalized = rawSteps.map((s: any, idx: number) => ({
          workspaceId: wsId,
          source,
          productLabel: label,
          stepKind: s.tipo === "reaccess" ? "reaccess" : "sequence",
          stepOrder: Number(s.ordem ?? idx + 1),
          title: String(s.titulo ?? `Passo ${idx + 1}`).trim(),
          delayMinutes: Math.max(0, Math.round(Number(s.atraso_minutos ?? 0))),
          respectBusinessHours: s.respeitar_horario_comercial !== false,
          businessStartHour: Math.min(22, Math.max(0, Math.round(Number(s.hora_inicio ?? 9)))),
          businessEndHour: Math.min(23, Math.max(1, Math.round(Number(s.hora_fim ?? 20)))),
          bodyTemplate: String(s.template ?? "").trim(),
          enabled: s.ativo !== false,
        }));
        if (normalized.some((s) => s.bodyTemplate.length < 5)) {
          throw new FinanceDomainError("validacao", "Todo passo deve ter 'template' com ao menos 5 caracteres.");
        }

        if (!ctx.confirmed) {
          return buildDryRunResponse("leads_cadencia_gerenciar", `Substituir régua de cadência da origem "${source}" por ${normalized.length} passos`, {
            origem: source,
            passos: normalized.map((p) => ({ tipo: p.stepKind, ordem: p.stepOrder, titulo: p.title, atraso_minutos: p.delayMinutes, ativo: p.enabled })),
          });
        }

        await db.transaction(async (tx) => {
          await tx.delete(leadCadenceStepsTable).where(and(eq(leadCadenceStepsTable.workspaceId, wsId), eq(leadCadenceStepsTable.source, source)));
          await tx.insert(leadCadenceStepsTable).values(normalized);
        });
        return { ok: true, dry_run: false, confirmado: true, origem: source, passos_salvos: normalized.length };
      }

      throw new FinanceDomainError("validacao", `Ação inválida: ${acao}`);
    },
  },
];
