# Leadger Financeiro — Servidor MCP (Guia Operacional para o Muse)

Este guia descreve como conectar o agente **Muse** (ou qualquer cliente MCP compatível com Streamable HTTP) ao módulo Financeiro do **Teltech Ledger**, seguindo todas as regras de segurança da especificação.

---

## 1. Endpoints

| Finalidade | URL |
| :--- | :--- |
| **Endpoint MCP (Streamable HTTP — JSON-RPC 2.0)** | `https://leadger.teltech.com.br/mcp` *(ou `/api/mcp`)* |
| **Health check MCP** | `GET https://leadger.teltech.com.br/mcp/health` |

- Protocolo: **MCP `2025-03-26`** (JSON-RPC 2.0 sobre HTTPS `POST`).
- Autenticação: cabeçalho obrigatório `Authorization: Bearer <TOKEN_MCP>`.

---

## 2. Geração de Credenciais e Escopos

1. Acesse **Configurações → Integrações → Servidor MCP do Financeiro (Muse / Agentes)**.
2. Crie uma chave (ex.: `Muse — Tarcísio`, ator `muse`) começando **somente com `financeiro:ler`**.
3. Copie o token (`ttm_...`) e armazene no cofre do Muse (nunca no chat).
4. Após validar leituras e diagnósticos, libere progressivamente os demais escopos diretamente nos chips da chave:
   - `financeiro:ler` — 19 ferramentas de leitura, DRE, fluxo de caixa, diagnóstico e auditoria.
   - `financeiro:escrever` — lançamentos, baixa, baixa parcial, reversão, soft delete/restauração, contas, reserva, reembolsos, alçadas, folha, preços e regularização em lote.
   - `clientes:escrever` — cadastro/edição de clientes, nova venda e configuração de contrato.
   - `cobranca:enviar` — envio de cobrança WhatsApp (Baileys + Pix ou link `wa.me` fallback) respeitando `autoriza_whatsapp` e `pauseBilling`.

> Alternativa headless (Portainer/Docker): defina `MCP_API_KEYS` como array JSON na stack do container `api`.

---

## 3. Garantias de Segurança (Não Negociáveis)

1. **Dry-run obrigatório (`confirmado=false` por padrão)**: toda ferramenta de escrita retorna `{ dry_run: true, previa, resumo_humano }` sem gravar nada até que o Muse receba aprovação explícita e reenvie com `confirmado: true`.
2. **Idempotência (`idempotency_key`)**: toda escrita confirmada aceita `idempotency_key`. Reenviar a mesma chave retorna o resultado original (`idempotent_replay: true`) sem duplicar dados; reenviar a mesma chave com parâmetros diferentes retorna `conflito_estado`.
3. **Baixa segura + Reversão**: `lancamento_baixar` exige confirmação, suporta baixa parcial (cria automaticamente saldo restante pendente) e retorna `conflito_estado` se já estiver liquidado. `lancamento_reverter_baixa` exige `motivo`, estorna o saldo bancário e volta para pendente.
4. **Soft delete**: `lancamento_excluir` marca `excluido_em` e estorna saldo; `lancamento_restaurar` desfaz.
5. **Trava absoluta**: `Resetar Base do Zero` e `Resetar Cobranças` **não existem** no MCP.
6. **Auditoria**: toda escrita grava ator (`muse` / usuário), ferramenta, parâmetros e snapshot `antes`/`depois`, consultável por `auditoria_listar` e `lancamento_obter`.
7. **Alçada cruzada**: despesas criadas via MCP acima do limite de auto-aprovação entram em `pending_approval` para aprovação do outro sócio.

---

## 4. Exemplo Rápido (curl / JSON-RPC)

```bash
# 1. Listar ferramentas liberadas para o token
curl -s -X POST https://leadger.teltech.com.br/mcp \
  -H "Authorization: Bearer ttm_SUA_CHAVE_AQUI" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'

# 2. Rodar diagnóstico de inconsistências
curl -s -X POST https://leadger.teltech.com.br/mcp \
  -H "Authorization: Bearer ttm_SUA_CHAVE_AQUI" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"diagnostico_inconsistencias","arguments":{}}}'

# 3. Prévia (dry_run) para reverter a baixa acidental do RONI
curl -s -X POST https://leadger.teltech.com.br/mcp \
  -H "Authorization: Bearer ttm_SUA_CHAVE_AQUI" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"lancamento_reverter_baixa","arguments":{"id":"UUID_DO_LANCAMENTO_RONI","motivo":"Baixa acidental durante mapeamento em 16/12/2026","confirmado":false}}}'
```

---

## 5. Checklist de Regularização Pós-Deploy (Produção)

1. **Caso RONI (R\$ 300,00 — venc. 22/12/2026)**:
   - Pela UI: Livro Caixa → localizar a parcela do RONI → clicar em **Estornar** → informar motivo `"Baixa acidental no mapeamento 16/12/2026"`.
   - Ou pelo Muse: `lancamentos_listar(busca="RONI")` → `lancamento_reverter_baixa(id, motivo, confirmado=true)`.
2. **"Conta Geral" (79 lançamentos sem conta)**:
   - Pela UI: Contas & Conciliação → clicar em **Migrar para Mercado Pago e Recalcular**.
   - Ou pelo Muse: `regularizacao_aplicar_lote` com ação `migrar_conta_geral` e `recalcular_saldo: true`.
3. **Regularização de Novembro/Dezembro e baixas fora de ordem (Hostinger 48/48, mensalidade 02/2027)**:
   - Rodar `diagnostico_inconsistencias` pelo Muse → conferir extrato com Tarcísio/Lucas → aplicar tudo atomicamente via `regularizacao_aplicar_lote`.
