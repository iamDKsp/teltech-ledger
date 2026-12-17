# Teltech Ledger — Servidor MCP Completo v2.0 (Super Muse)

O **Teltech Ledger MCP v2.0** expõe **todos os 10 módulos** do sistema através de um único endpoint **Streamable HTTP (JSON-RPC 2.0)** autenticado via Bearer API Key, com **96 ferramentas coesas**, **6 MCP Resources**, **5 MCP Prompts**, **upload seguro de mídia** e **auditoria unificada**.

---

## 1. Endpoints & Autenticação

- **Endpoint principal**:
  - Railway (provisório): `https://web-production-b3715a4e.up.railway.app/api/mcp`
  - Domínio oficial: `https://leadger.teltech.com.br/api/mcp` *(alias `/mcp` também ativo)*
- **Healthcheck**: `GET /api/mcp/health` (retorna versão, contagem de tools/resources/prompts e breakdown por módulo).
- **Filtro opcional de contexto**: adicione `?modulos=financeiro,projetos,tarefas` na URL para reduzir a lista retornada em `tools/list`.
- **Autenticação**: header `Authorization: Bearer ttm_<sua_chave>`.
  - Crie e gerencie chaves em **Configurações → Integrações → Servidor MCP Completo** (com 4 presets de 1 clique e aba **Auditoria da Muse**).

### Configuração JSON pronta para a Muse

```json
{
  "mcpServers": {
    "teltech-ledger": {
      "url": "https://web-production-b3715a4e.up.railway.app/api/mcp",
      "headers": {
        "Authorization": "Bearer ttm_COLE_SEU_TOKEN_AQUI"
      }
    }
  }
}
```

---

## 2. Modelo de Risco & Travas Vermelhas

| Nível | Comportamento | Módulos / Ações |
|---|---|---|
| **Leitura** | Execução imediata | Todas as consultas, busca global, relatórios, board Kanban, inbox WhatsApp, KPIs de leads |
| **Tier 1 (Operacional Direto)** | Grava direto sem precisar de 2 passos (suporta `idempotency_key` opcional e grava auditoria) | Criar/editar/mover tarefa, subtarefas, comentários, likes, anexos, timer, projetos (criar/editar), colunas (criar/renomear/reordenar), tags, mensagens de canal, metas (criar/editar), reuniões (criar/editar/participantes), status/notas de lead, `midia_upload` |
| **Tier 2 (`dry_run` → `confirmado: true`)** | Com `confirmado=false` (padrão) apenas retorna prévia `dry_run`. Só grava/dispara com `confirmado=true` | Todo o **Financeiro**, envios externos (**WhatsApp** texto/mídia/Pix/cobrança, **Push**, disparo imediato de lead), edição de réguas/cadências, criação/edição/remoção de **membros**, configuração de **webhooks** e **todas as exclusões** |
| **Travas Vermelhas (Bloqueado no MCP)** | Nunca exposto via MCP (apenas tela web) | `reset-all` financeiro, criar/revogar chaves MCP (`mcp_api_keys`) e trocar senha de outro usuário |

---

## 3. Escopos & Presets (14 Escopos)

- **Sistema**: `sistema:ler`, `sistema:admin`
- **Financeiro & Comercial**: `financeiro:ler`, `financeiro:escrever`, `clientes:escrever`, `cobranca:enviar` *(100% retrocompatível com v1)*
- **Projetos, Tarefas, Metas & Reuniões**: `projetos:ler`, `projetos:escrever`
- **WhatsApp**: `whatsapp:ler`, `whatsapp:enviar`
- **Funil Demo / Leads**: `leads:ler`, `leads:escrever`
- **Equipe**: `equipe:ler`, `equipe:admin`

**Presets de 1 clique na UI**:
1. **Somente Leitura Total** (6 escopos `*:ler`)
2. **Operação Diária** (12 escopos, sem `sistema:admin` e sem `equipe:admin`)
3. **Super Muse (Total)** (todos os 14 escopos)
4. **Financeiro Only** (os 4 escopos clássicos)

---

## 4. Catálogo Resumido (96 Ferramentas · 6 Resources · 5 Prompts)

- **Financeiro & Comercial (50 tools)**: 42 ferramentas da v1 + `financeiro_categorias_gerenciar`, `financeiro_orcamentos_gerenciar`, `financeiro_configuracoes_gerenciar`, `modulos_saas_gerenciar`, `venda_gerenciar`, `cliente_alterar_status`, `equipe_performance_comissoes`, `colaborador_promover`.
- **Sistema, Busca, Mídia & Integrações (7 tools)**: `painel_executivo`, `sistema_buscar`, `midia_upload`, `auditoria_sistema_listar`, `notificacao_push_enviar`, `webhooks_integracoes_listar`, `webhooks_integracao_gerenciar`.
- **Projetos & Kanban (10 tools)**: `projetos_listar`, `projeto_obter_board`, `projeto_criar`, `projeto_editar`, `projeto_excluir`, `kanban_coluna_gerenciar`, `projeto_tags_gerenciar`, `projeto_mensagens_listar`, `projeto_mensagem_enviar`, `projeto_arquivos_listar`.
- **Tarefas (8 tools)**: `tarefas_listar`, `tarefa_obter`, `tarefa_criar`, `tarefa_editar`, `tarefa_mover`, `tarefa_excluir`, `tarefa_subtarefas_gerenciar`, `tarefa_colaborar`.
- **Metas & Reuniões (6 tools)**: `metas_listar`, `meta_criar`, `meta_editar`, `meta_excluir`, `reunioes_listar`, `reuniao_gerenciar`.
- **WhatsApp & Inbox (11 tools)**: `mensagens_listar`, `whatsapp_status`, `whatsapp_status_e_metricas`, `whatsapp_conversas_listar`, `whatsapp_conversa_mensagens`, `whatsapp_enviar_mensagem`, `whatsapp_enviar_pix`, `whatsapp_conversa_agir`, `whatsapp_contatos_gerenciar`, `whatsapp_templates_e_previa`, `whatsapp_admin_gerenciar`.
- **Funil Demo / Leads (4 tools)**: `leads_demo_listar`, `lead_demo_obter_mensagens`, `lead_demo_agir`, `leads_cadencia_gerenciar`.
- **Equipe / Membros (2 tools)**: `membros_listar`, `membro_gerenciar`.

### MCP Resources (`resources/list` · `resources/read`)
- `teltech://resumo-hoje`
- `teltech://projetos`
- `teltech://minhas-tarefas`
- `teltech://whatsapp/nao-lidas`
- `teltech://leads/ativos`
- `teltech://financeiro/alertas`

### MCP Prompts (`prompts/list` · `prompts/get`)
- `briefing_diario`
- `fechamento_financeiro` (`mes`)
- `cobrar_inadimplentes`
- `status_projetos` (`projeto`)
- `triagem_leads_demo`
