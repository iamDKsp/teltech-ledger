# Deploy e Migração para o Railway — Teltech Ledger

Este documento descreve a arquitetura em produção no **Railway** e o roteiro seguro (sem perda de dados) para migrar o banco PostgreSQL, os uploads, as chaves e o domínio `leadger.teltech.com.br` saindo do Portainer.

---

## 1. Arquitetura provisionada no Railway

- **Projeto**: `teltech-ledger` (`e00f3179-52df-4077-9566-71f3485cea3e`)
- **Ambiente**: `production` (`e04f21f4-37da-426c-a96a-ad4ce248132e`)
- **Repositório conectado (auto-deploy na `main`)**: `iamDKsp/teltech-ledger`
- **URL provisória ativa**: `https://web-production-b3715a4e.up.railway.app`

### Serviços

| Serviço | Service ID | Builder / Origem | Rede / Porta | Volume | Healthcheck |
|---|---|---|---|---|---|
| **`Postgres`** | `1dadf5ce-fd13-42d6-ba3e-f89cf38b264f` | `ghcr.io/railwayapp-templates/postgres-ssl:18` | Privada (`postgres.railway.internal:5432`) | `/var/lib/postgresql/data` (`postgres-volume`) | Nativo |
| **`api`** | `315d4e44-699d-430e-879a-f1fe28bf2bd0` | `Dockerfile.api` (`iamDKsp/teltech-ledger@main`) | Privada (`api.railway.internal:5000`) | `/app/public/uploads` (`api-volume`) | `/api/healthz` |
| **`web`** | `ab8c9787-b6ab-4f82-aacc-feee91ebc89c` | `Dockerfile.web` (`iamDKsp/teltech-ledger@main`) | Pública HTTPS → porta `80` (proxy reverso para `api`) | — | `/nginx-health` |

### Como funciona o deploy contínuo
- Qualquer `git push origin main` dispara build automático no Railway.
- **Watch patterns** estão configurados por serviço: alterações apenas no frontend recompilam só o `web`; alterações apenas na API/MCP recompilam só a `api`.
- O Nginx (`Dockerfile.web` + `docker-nginx-entrypoint.sh`) detecta automaticamente o resolver IPv6 interno do Railway (`[fd12::10]`) e encaminha `/api/`, `/api/mcp`, `/mcp` e `/uploads/` para `http://api.railway.internal:5000` sem buffering no MCP.
- O `start.mjs` lê `DATABASE_URL` dinamicamente, sincroniza o schema Drizzle (`push-force`) e a API executa automaticamente `ensureFinanceAndMcpSchema()` + `ensurePushNotificationSchema()` na inicialização.

---

## 2. Variáveis de ambiente críticas antes de migrar

Antes de restaurar o banco do Portainer, copie as variáveis sensíveis **exatas** usadas hoje no seu Portainer para o serviço `api` no Railway (para preservar a sessão criptografada do WhatsApp e webhooks ativos):

```bash
# Substitua pelos valores reais do seu Portainer (Stack -> Environment Variables)
railway variable set \
  WHATSAPP_SESSION_KEY="<VALOR_EXATO_DO_PORTAINER>" \
  JWT_SECRET="<VALOR_EXATO_DO_PORTAINER>" \
  --service api --environment production
```

> Se você também usa `INBOUND_WEBHOOK_INTEGRATIONS` ou `MCP_API_KEYS` no Portainer, copie-os com o mesmo comando.
> **Atenção**: se você não copiar o mesmo `WHATSAPP_SESSION_KEY`, o sistema funcionará normalmente, mas será necessário escanear o QR Code do WhatsApp novamente após a migração.

---

## 3. Migração dos dados do Portainer → Railway (Passo a Passo)

Você pode rodar o script pronto [`scripts/migrate-portainer-to-railway.sh`](../scripts/migrate-portainer-to-railway.sh) no servidor do Portainer **ou** executar os passos manualmente abaixo.

### Passo 3.1 — Gerar backup completo do PostgreSQL no servidor do Portainer

No servidor onde o Portainer/Docker roda:

```bash
mkdir -p ~/teltech-migration && cd ~/teltech-migration

# 1) Dump limpo do banco PostgreSQL (inclui --clean --if-exists para restaurar sem conflitos)
docker exec -t teltech-db pg_dump \
  -U "${POSTGRES_USER:-teltech}" \
  -d "${POSTGRES_DB:-teltech_ledger}" \
  --no-owner --no-acl --clean --if-exists \
  > teltech_backup.sql

# Conferir tamanho do backup
ls -lh teltech_backup.sql
```

### Passo 3.2 — Compactar a pasta de uploads do Portainer

```bash
# 2) Empacotar /app/public/uploads (avatares, anexos, fotos de clientes, mídias WhatsApp)
docker exec teltech-api tar -czf - -C /app/public/uploads . > teltech_uploads.tar.gz
ls -lh teltech_uploads.tar.gz
```

### Passo 3.3 — Restaurar o banco no PostgreSQL do Railway

1. No **Railway Dashboard** → Projeto `teltech-ledger` → serviço **`Postgres`** → **Settings** → **Networking**:
   - Ative temporariamente **Public Networking (TCP Proxy)** (porta `5432`) e copie a variável `DATABASE_PUBLIC_URL` na aba **Variables** do serviço `Postgres`.
2. Restaure o backup a partir da máquina onde está o `teltech_backup.sql`:

```bash
# Usando psql local OU um container temporário postgres:18-alpine (sem precisar instalar psql!)
docker run --rm -i postgres:18-alpine \
  psql "<COLE_AQUI_A_DATABASE_PUBLIC_URL_DO_RAILWAY>" \
  < teltech_backup.sql
```

3. **Reinicie o serviço `api`** para aplicar automaticamente as novas colunas do Financeiro e tabelas do MCP (`ensureFinanceAndMcpSchema`):

```bash
railway restart --service api --environment production --yes
```

4. **Desative o TCP Proxy público do `Postgres`** no painel do Railway (o banco volta a ficar 100% privado na rede interna!).

### Passo 3.4 — Transferir os uploads para o volume do Railway (`api-volume`)

Com a Railway CLI instalada na máquina onde está o `teltech_uploads.tar.gz`:

```bash
# Descompacta direto dentro do volume persistente /app/public/uploads do serviço api
cat teltech_uploads.tar.gz | railway ssh --project e00f3179-52df-4077-9566-71f3485cea3e --environment production --service api -- "tar -xzf - -C /app/public/uploads"
```

### Passo 3.5 — Validar tudo na URL provisória do Railway

Antes de trocar o DNS, acesse:

```
https://web-production-b3715a4e.up.railway.app
```

Confira:
- Login com seu usuário real (`tarcisio@teltech.com.br`) funcionando.
- Financeiro mostrando todos os lançamentos, contas e clientes migrados.
- Imagens/avatares/anexos carregando em `/uploads/...`.
- WhatsApp conectado (ou pareie novamente se trocou a `WHATSAPP_SESSION_KEY`).
- `Configurações → Integrações`: gerar a chave MCP da Muse (`financeiro:ler`).

---

## 4. Virada de domínio (`leadger.teltech.com.br`)

1. No **Railway Dashboard** → `teltech-ledger` → serviço **`web`** → **Settings** → **Networking** → **+ Custom Domain**:
   - Digite: `leadger.teltech.com.br`
   - Porta alvo: `80`
2. O Railway exibirá o registro **CNAME** (e, se aplicável, o **TXT** de verificação de propriedade).
3. No seu provedor de DNS (`teltech.com.br`):
   - Aponte o `CNAME` de `leadger` para o destino fornecido pelo Railway (e adicione o `TXT` se solicitado).
   - Se usar Cloudflare, deixe **Proxy OFF (DNS Only / nuvem cinza)** durante a emissão do certificado SSL (ou SSL modo **Full Strict** após emitido).
4. Assim que o status ficar **Active / SSL Issued** no Railway:
   - Teste `https://leadger.teltech.com.br/api/healthz` (deve retornar `{"status":"ok"}`).
   - Pause/pare a stack antiga no Portainer (evite deixar dois serviços rodando a automação do WhatsApp ao mesmo tempo!).

---

## 5. Checklist pós-virada (Financeiro + Muse MCP)

1. **Estornar RONI (R$ 300,00 de 16/12/2026)**: clique em **Estornar** no Livro Caixa.
2. **Conciliar `"Conta Geral"` → Mercado Pago**: clique no banner do Cockpit ou na aba **Contas Bancárias**.
3. **Conectar a Muse ao MCP**:
   - Endpoint: `https://leadger.teltech.com.br/api/mcp`
   - Crie uma chave em `Configurações → Integrações` inicialmente só com `financeiro:ler`.
   - Rode `diagnostico_inconsistencias` pela Muse para auditar pendências antes de liberar `financeiro:escrever`.
