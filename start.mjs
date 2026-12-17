// start.mjs - Teltech Ledger API Startup Script
// Works seamlessly on Railway (private IPv6 DATABASE_URL), Docker Compose, and Portainer.
// Uses Node.js directly to avoid Windows CRLF / shell script issues.

import net from 'node:net';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';

const MAX_RETRIES = 30;
const RETRY_DELAY_MS = 2000;

function resolveDbEndpoint() {
  const rawUrl = process.env.DATABASE_URL?.trim();
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      const host = parsed.hostname.replace(/^\[|\]$/g, '');
      const port = parsed.port ? Number(parsed.port) : 5432;
      if (host && Number.isFinite(port) && port > 0) {
        return { host, port, rawUrl };
      }
    } catch (err) {
      console.warn('=== [Teltech API] Aviso: não foi possível interpretar DATABASE_URL, usando fallback db:5432 ===', err?.message);
    }
  }
  return { host: 'db', port: 5432, rawUrl: rawUrl || '' };
}

async function waitForPostgres(host, port) {
  console.log(`=== [Teltech API] Aguardando PostgreSQL em ${host}:${port} ===`);
  for (let i = 0; i < MAX_RETRIES; i++) {
    const connected = await new Promise((resolve) => {
      const socket = net.connect({ host, port });
      socket.setTimeout(3000);
      socket.on('connect', () => { socket.destroy(); resolve(true); });
      socket.on('error', () => { socket.destroy(); resolve(false); });
      socket.on('timeout', () => { socket.destroy(); resolve(false); });
    });

    if (connected) {
      console.log(`PostgreSQL pronto em ${host}:${port}!`);
      return;
    }

    console.log(`Aguardando PostgreSQL em ${host}:${port} (${i + 1}/${MAX_RETRIES})...`);
    await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
  }
  console.error(`Tempo limite esgotado esperando o PostgreSQL em ${host}:${port}.`);
  process.exit(1);
}

async function hasBaseSchema(rawUrl) {
  if (!rawUrl) return true;
  try {
    const requireFromDb = createRequire(new URL('./lib/db/package.json', import.meta.url));
    const { Client } = requireFromDb('pg');
    const client = new Client({ connectionString: rawUrl, connectionTimeoutMillis: 5000 });
    await client.connect();
    try {
      const res = await client.query("SELECT to_regclass('public.users') AS tbl");
      return Boolean(res.rows?.[0]?.tbl);
    } finally {
      await client.end().catch(() => {});
    }
  } catch (err) {
    console.warn('=== [Teltech API] Não foi possível checar schema inicial via pg; prosseguindo normalmente ===', err?.message);
    return true;
  }
}

function runSchemaSync({ blocking = false } = {}) {
  if (process.env.SKIP_DB_PUSH === 'true') {
    console.log('=== [Teltech API] Sincronização de schema ignorada (SKIP_DB_PUSH=true) ===');
    return Promise.resolve();
  }

  const mode = blocking ? 'bloqueante (banco novo)' : 'em background';
  console.log(`=== [Teltech API] Sincronizando schema do banco ${mode} (Drizzle) ===`);
  const scriptName = process.env.FORCE_DB_PUSH === 'false' ? 'push' : 'push-force';
  const timeoutMs = blocking ? 90000 : 45000;

  return new Promise((resolve) => {
    const child = spawn('pnpm', ['--filter', '@workspace/db', 'run', scriptName], {
      stdio: ['ignore', 'inherit', 'inherit'],
      shell: true,
    });

    const killTimer = setTimeout(() => {
      console.warn(`=== [Teltech API] Timeout na sincronização do Drizzle (${timeoutMs / 1000}s). Continuando execução normal. ===`);
      child.kill('SIGTERM');
      resolve();
    }, timeoutMs);

    child.on('exit', (code) => {
      clearTimeout(killTimer);
      if (code === 0) {
        console.log('=== [Teltech API] Schema sincronizado com sucesso ===');
      } else {
        console.warn(`=== [Teltech API] Sincronização Drizzle finalizou com código ${code} (auto-migração SQL ativa) ===`);
      }
      resolve();
    });

    child.on('error', (err) => {
      clearTimeout(killTimer);
      console.warn('=== [Teltech API] Erro ao executar Drizzle push ===', err?.message);
      resolve();
    });
  });
}

const { host, port, rawUrl } = resolveDbEndpoint();
await waitForPostgres(host, port);

const baseExists = await hasBaseSchema(rawUrl);
if (!baseExists) {
  // Fresh database (e.g. first deploy on Railway): create base tables BEFORE starting server + seed
  await runSchemaSync({ blocking: true });
}

console.log('=== [Teltech API] Iniciando servidor Teltech Ledger ===');
await import('./artifacts/api-server/dist/index.mjs');

if (baseExists) {
  // Existing database: run Drizzle sync asynchronously so /api/healthz responds immediately,
  // then re-apply idempotent partial unique indexes & SQL schema upgrades.
  void runSchemaSync({ blocking: false }).then(async () => {
    if (typeof globalThis.__teltechPostSchemaSync === 'function') {
      try {
        await globalThis.__teltechPostSchemaSync();
      } catch (err) {
        console.warn('=== [Teltech API] Pós-sync de índices/upgrades falhou:', err?.message);
      }
    }
  });
}
