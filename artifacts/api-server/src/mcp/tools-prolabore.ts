import {
  buildProLaboreDryRunSummary,
  createDbProLaboreDeps,
  formatProLaboreItem,
  listProLaboreReport,
  planProLaboreRegistration,
  type ProLaboreDeps,
} from "../services/prolabore-domain";
import { moneyFields } from "../services/finance-format";
import { buildDryRunResponse } from "./helpers";
import type { JsonSchemaProperty, McpToolDefinition } from "./types";

const WRITE_BASE_PROPS: Record<string, JsonSchemaProperty> = {
  confirmado: {
    type: "boolean",
    default: false,
    description: "false (padrão) retorna prévia dry_run sem gravar; true efetiva no banco.",
  },
  idempotency_key: {
    type: "string",
    description: "Chave única para idempotência em retentativas.",
  },
};

export function createProLaboreTools(deps?: ProLaboreDeps): McpToolDefinition[] {
  const resolveDeps = () => deps ?? createDbProLaboreDeps();

  return [
    {
      name: "prolabore_registrar",
      module: "financeiro",
      description:
        "Registra retirada de pró-labore de sócio (Tarcísio CEO ou Lucas CTO) como saída com natureza própria 'pro_labore', separada de despesas operacionais na DRE, com auditoria de quem registrou. Requer confirmado=true.",
      requiredScope: "financeiro:escrever",
      isWrite: true,
      requiresConfirmation: true,
      inputSchema: {
        type: "object",
        properties: {
          ...WRITE_BASE_PROPS,
          socio: {
            type: "string",
            description: "Sócio beneficiário: 'Tarcisio' (CEO) ou 'Lucas' (CTO), papel ('ceo'/'cto'), e-mail ou UUID.",
          },
          valor: {
            type: ["number", "string"],
            description: "Valor do pró-labore em reais (ex.: 3000 ou 3000.00).",
          },
          valor_centavos: {
            type: "integer",
            minimum: 1,
            description: "Alternativa exata em centavos (ex.: 300000).",
          },
          data: {
            type: "string",
            description: "Data do pró-labore no formato YYYY-MM-DD.",
          },
          conta_id: {
            type: "string",
            description: "UUID ou nome da conta bancária de saída (se omitido, usa a conta principal ativa).",
          },
          forma_pagamento: {
            type: "string",
            enum: ["pix", "transferencia", "dinheiro", "boleto", "cartao"],
            description: "Forma de pagamento da retirada.",
          },
          descricao: {
            type: "string",
            description: "Descrição opcional (padrão: 'Pró-labore — <Sócio> (YYYY-MM)').",
          },
          competencia: {
            type: "string",
            description: "Mês de competência YYYY-MM (padrão: mês da data informada).",
          },
          status: {
            type: "string",
            enum: ["liquidado", "pendente"],
            default: "liquidado",
            description: "liquidado (padrão, debita conta na data) ou pendente.",
          },
          observacao: {
            type: "string",
            description: "Observação interna opcional.",
          },
          silenciar_notificacoes: {
            type: "boolean",
            default: false,
            description: "true evita enfileirar alerta WhatsApp de retirada aos sócios.",
          },
        },
        required: ["socio", "data", "forma_pagamento"],
      },
      async execute(args, ctx) {
        const wsId = ctx.principal.workspaceId;
        const activeDeps = resolveDeps();
        const plan = await planProLaboreRegistration(wsId, args, ctx.actor, activeDeps);

        if (!ctx.confirmed) {
          return buildDryRunResponse(
            "prolabore_registrar",
            buildProLaboreDryRunSummary(plan),
            {
              socio: {
                id: plan.partner.id,
                nome: plan.partner.name,
                email: plan.partner.email,
                papel: plan.partner.role,
              },
              valor: moneyFields(plan.amountCents),
              data: plan.dateISO,
              competencia: plan.competencia,
              conta_saida: {
                id: plan.account.id,
                nome: plan.account.name,
                saldo_antes: moneyFields(plan.account.currentBalance),
                saldo_depois_previsto: moneyFields(
                  plan.statusDb === "paid" ? plan.account.currentBalance - plan.amountCents : plan.account.currentBalance,
                ),
              },
              forma_pagamento: plan.paymentMethodMcp,
              status: plan.statusMcp,
              descricao: plan.description,
              observacao: plan.notes,
              natureza_lancamento: "pro_labore",
              tipo_custo_dre: "pro_labore_dividendos",
              separado_despesa_operacional_dre: true,
              registrado_por: plan.actorDisplay,
            },
          );
        }

        const { transaction, accountAfter } = await activeDeps.insertProLaboreAndDebit({
          workspaceId: wsId,
          partner: plan.partner,
          account: plan.account,
          categoryId: plan.categoryId,
          amountCents: plan.amountCents,
          date: plan.date,
          competencia: plan.competencia,
          paymentMethodDb: plan.paymentMethodDb,
          statusDb: plan.statusDb,
          description: plan.description,
          notes: plan.notes,
          silenciarNotificacoes: plan.silenciarNotificacoes,
          actor: ctx.actor,
          paramsJson: args,
        });

        return {
          dry_run: false,
          confirmado: true,
          registrado_por: plan.actorDisplay,
          natureza_lancamento: "pro_labore",
          tipo_custo_dre: "pro_labore_dividendos",
          separado_despesa_operacional_dre: true,
          prolabore: formatProLaboreItem({
            transaction,
            partnerName: plan.partner.name,
            partnerEmail: plan.partner.email,
            partnerRole: plan.partner.role,
            accountName: plan.account.name,
          }),
          conta_saida: {
            id: accountAfter.id,
            nome: accountAfter.name,
            saldo_anterior: moneyFields(plan.account.currentBalance),
            saldo_atual: moneyFields(accountAfter.currentBalance),
          },
        };
      },
    },

    {
      name: "prolabore_listar",
      module: "financeiro",
      description:
        "Lista retiradas de pró-labore filtradas por sócio e/ou mês (YYYY-MM ou 'todos'), retornando o total do mês por sócio e o total geral.",
      requiredScope: "financeiro:ler",
      isWrite: false,
      inputSchema: {
        type: "object",
        properties: {
          socio: {
            type: "string",
            description: "Filtro opcional: 'Tarcisio'/'ceo', 'Lucas'/'cto', e-mail ou UUID do sócio.",
          },
          mes: {
            type: "string",
            description: "Mês YYYY-MM (padrão: mês atual) ou 'todos' para listar todos os meses.",
          },
          status: {
            type: "string",
            enum: ["liquidado", "pendente", "cancelado", "todos"],
            default: "todos",
          },
          pagina: { type: "integer", minimum: 1, default: 1 },
          por_pagina: { type: "integer", minimum: 1, maximum: 100, default: 50 },
        },
      },
      async execute(args, ctx) {
        return listProLaboreReport(ctx.principal.workspaceId, args, resolveDeps());
      },
    },
  ];
}

export const PROLABORE_TOOLS: McpToolDefinition[] = createProLaboreTools();
