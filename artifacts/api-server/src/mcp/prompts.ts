import type { McpPromptDefinition } from "./types";

export const MCP_PROMPTS: readonly McpPromptDefinition[] = [
  {
    name: "briefing_diario",
    description: "Rotina matinal executiva completa da Teltech: agenda de reuniões, tarefas urgentes/atrasadas, caixa do dia, inbox WhatsApp e leads quentes.",
    requiredScope: "sistema:ler",
    arguments: [],
    render(_args, principal) {
      return {
        description: "Briefing executivo diário da Teltech Ledger",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                `Monte o briefing executivo de hoje para a Teltech (ator ${principal.actorLabel}).`,
                "1. Chame `painel_executivo` (e, se tiver permissão, `whatsapp_conversas_listar(apenas_nao_lidas=true)` e `leads_demo_listar(status='replied')`).",
                "2. Organize a resposta em 5 blocos objetivos: Agenda Hoje, Tarefas Urgentes/Atrasadas, Caixa & Inadimplência, WhatsApp Aguardando Resposta e Leads Quentes.",
                "3. Feche sugerindo as 3 ações mais importantes para executar primeiro (sem executar ações Tier 2 sem aprovação).",
              ].join("\n"),
            },
          },
        ],
      };
    },
  },

  {
    name: "fechamento_financeiro",
    description: "Auditoria e fechamento financeiro mensal: diagnóstico de inconsistências, DRE, fluxo de caixa, alçadas pendentes e resumo de sócios.",
    requiredScope: "financeiro:ler",
    arguments: [
      { name: "mes", description: "Mês de competência YYYY-MM (padrão: mês atual).", required: false },
    ],
    render(args) {
      const mes = args.mes ? ` do mês ${args.mes}` : " do mês atual";
      return {
        description: `Fechamento financeiro${mes}`,
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                `Execute o fechamento financeiro${mes}:`,
                "1. Chame `diagnostico_inconsistencias`, `financeiro_resumo_mes`, `dre_mes`, `governanca_alcadas_pendentes` e `socios_resumo`.",
                "2. Liste primeiro quaisquer inconsistências ou alçadas pendentes que impeçam um fechamento limpo.",
                "3. Apresente o resumo de Receita, Despesas, DAS, Lucro Líquido e Saldo em Contas em formato claro.",
                "4. Se houver correções necessárias, proponha um plano em modo `dry_run` antes de gravar qualquer alteração.",
              ].join("\n"),
            },
          },
        ],
      };
    },
  },

  {
    name: "cobrar_inadimplentes",
    description: "Levanta contas a receber vencidas, analisa histórico no WhatsApp e prepara prévias de cobrança antes de enviar.",
    requiredScope: "financeiro:ler",
    arguments: [],
    render() {
      return {
        description: "Revisão e prévia de cobrança de inadimplentes",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                "Faça a triagem de inadimplentes hoje:",
                "1. Chame `contas_receber_vencidas` e verifique os clientes com parcelas em atraso.",
                "2. Se tiver `whatsapp:ler`, verifique as conversas recentes desses clientes para evitar cobrar quem já enviou comprovante.",
                "3. Para os elegíveis, gere apenas a PRÉVIA (`confirmado=false`) com `cobranca_enviar_whatsapp` e pergunte explicitamente ao usuário se deseja enviar a mensagem (`enviar_mensagem_cliente=true|false`) antes de confirmar.",
              ].join("\n"),
            },
          },
        ],
      };
    },
  },

  {
    name: "status_projetos",
    description: "Panorama de entregas dos projetos no Kanban, gargalos por coluna e tarefas atrasadas por responsável.",
    requiredScope: "projetos:ler",
    arguments: [
      { name: "projeto", description: "Nome/slug ou UUID de um projeto específico (opcional).", required: false },
    ],
    render(args) {
      const alvo = args.projeto ? ` do projeto "${args.projeto}"` : " de todos os projetos ativos";
      return {
        description: `Status Kanban${alvo}`,
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                `Gere o relatório de status${alvo}:`,
                args.projeto
                  ? `1. Chame \`projeto_obter_board(projeto="${args.projeto}")\` e \`tarefas_listar(projeto="${args.projeto}", apenas_atrasadas=true)\`.`
                  : "1. Chame `projetos_listar` e `tarefas_listar(apenas_pendentes=true)`.",
                "2. Destaque gargalos (colunas acumuladas), tarefas atrasadas por responsável e progresso percentual.",
                "3. Sugira redistribuições ou próximas tarefas prioritárias.",
              ].join("\n"),
            },
          },
        ],
      };
    },
  },

  {
    name: "triagem_leads_demo",
    description: "Analisa leads do funil demo que responderam ou acessaram múltiplas vezes e propõe ações comerciais.",
    requiredScope: "leads:ler",
    arguments: [],
    render() {
      return {
        description: "Triagem comercial dos leads do funil demo",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                "Faça a triagem dos leads do funil demo:",
                "1. Chame `leads_demo_listar` priorizando leads com status `replied` ou com `acessos >= 2`.",
                "2. Para os leads que responderam, chame `lead_demo_obter_mensagens` para ler a conversa.",
                "3. Sugira respostas personalizadas no WhatsApp (apenas em prévia `confirmado=false` até aprovação) e atualizações de status/notas.",
              ].join("\n"),
            },
          },
        ],
      };
    },
  },
];
