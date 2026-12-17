import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import { Router, type IRouter, type Request, type Response } from "express";
import { FinanceDomainError } from "../services/finance-format";
import { dbMcpAuditStore, summarizeAuditResult } from "./audit";
import { authenticateMcpBearer, hasToolScope } from "./auth";
import { buildFullMcpDocsPayload } from "./docs";
import { dbIdempotencyStore, hashToolRequest } from "./idempotency";
import { MCP_PROMPTS } from "./prompts";
import { MCP_RESOURCES } from "./resources";
import { FINANCE_EXTRA_TOOLS } from "./tools-finance-extra";
import { GOALS_MEETINGS_TOOLS } from "./tools-goals-meetings";
import { LEADS_TOOLS } from "./tools-leads";
import { MEMBERS_TOOLS } from "./tools-members";
import { PROJECT_TOOLS } from "./tools-projects";
import { READ_TOOLS } from "./tools-read";
import { SYSTEM_TOOLS } from "./tools-system";
import { TASK_TOOLS } from "./tools-tasks";
import { WHATSAPP_TOOLS } from "./tools-whatsapp";
import { WRITE_TOOLS } from "./tools-write";
import {
  ALL_MCP_MODULES,
  type IdempotencyStore,
  type McpAuditStore,
  type McpModule,
  type McpPrincipal,
  type McpPromptDefinition,
  type McpResourceDefinition,
  type McpToolContext,
  type McpToolDefinition,
} from "./types";

export const MCP_PROTOCOL_VERSION = "2025-03-26";
export const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);
export const MCP_SERVER_INFO = {
  name: "teltech-leadger-mcp",
  version: "2.0.0",
};

// Explicitly forbidden tools (red lines — NEVER register reset, MCP key management, or other-user password changes!)
export const FORBIDDEN_TOOL_NAMES = new Set([
  "resetar_base",
  "resetar_base_do_zero",
  "resetar_cobrancas",
  "reset_finance",
  "reset_all",
  "mcp_chave_criar",
  "mcp_chave_editar",
  "mcp_chave_revogar",
  "mcp_chaves_gerenciar",
  "membro_trocar_senha",
  "usuario_trocar_senha",
  "alterar_senha_usuario",
]);

const RAW_ALL_TOOLS: readonly McpToolDefinition[] = [
  ...READ_TOOLS,
  ...WRITE_TOOLS,
  ...FINANCE_EXTRA_TOOLS,
  ...SYSTEM_TOOLS,
  ...PROJECT_TOOLS,
  ...TASK_TOOLS,
  ...GOALS_MEETINGS_TOOLS,
  ...WHATSAPP_TOOLS,
  ...LEADS_TOOLS,
  ...MEMBERS_TOOLS,
];

export const ALL_MCP_TOOLS: readonly McpToolDefinition[] = RAW_ALL_TOOLS
  .filter((t) => !FORBIDDEN_TOOL_NAMES.has(t.name))
  .map((t) => ({
    ...t,
    module: t.module ?? "financeiro",
  }));

const TOOL_MAP = new Map<string, McpToolDefinition>(ALL_MCP_TOOLS.map((t) => [t.name, t]));
const RESOURCE_MAP = new Map<string, McpResourceDefinition>(MCP_RESOURCES.map((r) => [r.uri, r]));
const PROMPT_MAP = new Map<string, McpPromptDefinition>(MCP_PROMPTS.map((p) => [p.name, p]));

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface McpDispatcherOptions {
  tools?: readonly McpToolDefinition[];
  resources?: readonly McpResourceDefinition[];
  prompts?: readonly McpPromptDefinition[];
  idempotencyStore?: IdempotencyStore;
  auditStore?: McpAuditStore;
  moduleFilter?: Set<McpModule> | null;
}

export function parseModuleFilter(raw: unknown): Set<McpModule> | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const requested = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s): s is McpModule => (ALL_MCP_MODULES as readonly string[]).includes(s));
  return requested.length > 0 ? new Set(requested) : null;
}

function trimDescription(text: string | undefined, maxLen: number): string | undefined {
  if (!text) return undefined;
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

function compactSchemaProp(prop: any): any {
  if (!prop || typeof prop !== "object") return prop;
  const out: Record<string, unknown> = {};
  if (prop.type !== undefined) out.type = prop.type;
  if (prop.enum !== undefined) out.enum = prop.enum;
  if (prop.required !== undefined) out.required = prop.required;

  if (prop.items) {
    out.items = compactSchemaProp(prop.items);
  }
  if (prop.properties && typeof prop.properties === "object") {
    const nested: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(prop.properties)) {
      nested[k] = compactSchemaProp(v);
    }
    out.properties = nested;
  }
  return out;
}

function compactToolInputSchema(schema: McpToolDefinition["inputSchema"]): Record<string, unknown> {
  const out: Record<string, unknown> = { type: "object" };
  if (schema.properties) {
    const props: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(schema.properties)) {
      props[k] = compactSchemaProp(v);
    }
    out.properties = props;
  }
  if (schema.required && schema.required.length > 0) {
    out.required = schema.required;
  }
  return out;
}

/**
 * Pure JSON-RPC 2.0 MCP message dispatcher (supports Streamable HTTP and direct unit testing).
 */
export async function dispatchMcpRequest(
  rpc: JsonRpcRequest,
  principal: McpPrincipal,
  options: McpDispatcherOptions = {},
): Promise<JsonRpcResponse | null> {
  const id = rpc.id ?? null;
  const tools = options.tools ?? ALL_MCP_TOOLS;
  const resources = options.resources ?? MCP_RESOURCES;
  const prompts = options.prompts ?? MCP_PROMPTS;
  const toolLookup = options.tools ? new Map(options.tools.map((t) => [t.name, t])) : TOOL_MAP;
  const resourceLookup = options.resources ? new Map(options.resources.map((r) => [r.uri, r])) : RESOURCE_MAP;
  const promptLookup = options.prompts ? new Map(options.prompts.map((p) => [p.name, p])) : PROMPT_MAP;
  const idempotencyStore = options.idempotencyStore ?? dbIdempotencyStore;
  const auditStore = options.auditStore ?? dbMcpAuditStore;
  const moduleFilter = options.moduleFilter ?? null;

  if (!rpc || rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string") {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
    };
  }

  // Notifications have no id and require no JSON-RPC response body
  if (rpc.method.startsWith("notifications/")) {
    return null;
  }

  if (rpc.method === "initialize") {
    const requestedVersion =
      rpc.params && typeof rpc.params.protocolVersion === "string" ? rpc.params.protocolVersion.trim() : "";
    const negotiatedVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
      ? requestedVersion
      : MCP_PROTOCOL_VERSION;
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: negotiatedVersion,
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false },
          prompts: { listChanged: false },
        },
        serverInfo: MCP_SERVER_INFO,
        instructions: [
          "Teltech Ledger Full-System MCP v2 (Muse).",
          "- Ações operacionais reversíveis (Tier 1: criar/editar/mover tarefa, subtarefas, comentários, timer, metas, reuniões, notas de lead) executam diretamente.",
          "- Ações financeiras, envios externos (WhatsApp/Push), réguas de automação, membros, webhooks e exclusões (Tier 2) operam em dry_run quando confirmado=false (padrão). Apresente a prévia ao usuário e só envie confirmado=true com idempotency_key após aprovação explícita.",
          "- Travas vermelhas permanentes (bloqueadas no MCP): reset-all financeiro, gestão de chaves MCP e alteração de senha de terceiros.",
        ].join("\n"),
      },
    };
  }

  if (rpc.method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  // ─── Tools ──────────────────────────────────────────────────────────────────
  if (rpc.method === "tools/list") {
    const allAllowed = tools
      .filter((t) => hasToolScope(principal, t))
      .filter((t) => !moduleFilter || moduleFilter.has(t.module ?? "financeiro"))
      .map((t) => {
        const entry: Record<string, unknown> = {
          name: t.name,
          description: trimDescription(t.description, 72) ?? t.name,
          inputSchema: compactToolInputSchema(t.inputSchema),
        };
        if (!t.isWrite) entry.annotations = { readOnlyHint: true };
        else if (t.destructive) entry.annotations = { destructiveHint: true };
        return entry;
      });

    // Optional MCP cursor pagination when requested; returns all tools by default
    const rawCursor = rpc.params && typeof rpc.params.cursor === "string" ? parseInt(rpc.params.cursor, 10) : NaN;
    const rawLimit = rpc.params && typeof rpc.params.limit === "number" ? Math.max(1, Math.min(200, Math.trunc(rpc.params.limit))) : 0;
    if (rawLimit > 0 || Number.isFinite(rawCursor)) {
      const start = Number.isFinite(rawCursor) && rawCursor >= 0 ? rawCursor : 0;
      const size = rawLimit > 0 ? rawLimit : 50;
      const slice = allAllowed.slice(start, start + size);
      const nextCursor = start + size < allAllowed.length ? String(start + size) : undefined;
      return {
        jsonrpc: "2.0",
        id,
        result: nextCursor ? { tools: slice, nextCursor } : { tools: slice },
      };
    }

    return {
      jsonrpc: "2.0",
      id,
      result: { tools: allAllowed },
    };
  }

  if (rpc.method === "tools/call") {
    const startedAt = Date.now();
    const resolvedActorLabel = principal.ownerName || principal.actorLabel;
    const params = (rpc.params ?? {}) as { name?: string; arguments?: Record<string, unknown> };
    const toolName = String(params.name ?? "");
    const rawArgs = (params.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<string, unknown>;

    const tool = toolLookup.get(toolName);
    if (!tool || FORBIDDEN_TOOL_NAMES.has(toolName)) {
      const errObj = new FinanceDomainError("nao_encontrado", `Ferramenta MCP não encontrada: "${toolName}".`).toStructuredError();
      await auditStore.record({
        workspaceId: principal.workspaceId,
        keyId: principal.keyId,
        actorLabel: resolvedActorLabel,
        userId: principal.userId,
        module: "sistema",
        toolName,
        riskTier: "read",
        confirmed: false,
        dryRun: false,
        status: "error",
        errorCode: "nao_encontrado",
        durationMs: Date.now() - startedAt,
        idempotencyKey: null,
        paramsJson: rawArgs,
        resultSummaryJson: errObj,
      });
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: JSON.stringify(errObj, null, 2) }],
          structuredContent: errObj,
        },
      };
    }

    const toolModule: McpModule = tool.module ?? "financeiro";
    const riskTier = !tool.isWrite
      ? "read"
      : tool.requiresConfirmation === false
        ? "tier1_direct"
        : "tier2_confirmed";

    // Scope enforcement
    if (!hasToolScope(principal, tool)) {
      const needed = tool.requiredScopesAny ? tool.requiredScopesAny.join(" ou ") : tool.requiredScope;
      const errObj = new FinanceDomainError(
        "sem_permissao",
        `Escopo insuficiente para executar "${tool.name}". Necessário: ${needed}.`,
        {
          escopo_necessario: needed,
          escopos_atuais: Array.from(principal.scopes),
        },
      ).toStructuredError();
      await auditStore.record({
        workspaceId: principal.workspaceId,
        keyId: principal.keyId,
        actorLabel: resolvedActorLabel,
        userId: principal.userId,
        module: toolModule,
        toolName: tool.name,
        riskTier,
        confirmed: false,
        dryRun: false,
        status: "denied",
        errorCode: "sem_permissao",
        durationMs: Date.now() - startedAt,
        idempotencyKey: null,
        paramsJson: rawArgs,
        resultSummaryJson: errObj,
      });
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: JSON.stringify(errObj, null, 2) }],
          structuredContent: errObj,
        },
      };
    }

    const confirmed = tool.isWrite ? rawArgs.confirmado === true : false;
    const idempotencyKey =
      typeof rawArgs.idempotency_key === "string" && rawArgs.idempotency_key.trim().length > 0
        ? rawArgs.idempotency_key.trim()
        : null;
    const shouldCheckIdempotency =
      tool.isWrite && Boolean(idempotencyKey) && (confirmed || tool.requiresConfirmation === false);

    try {
      let requestHash: string | null = null;
      if (shouldCheckIdempotency && idempotencyKey) {
        requestHash = hashToolRequest(tool.name, rawArgs);
        const cached = await idempotencyStore.get(principal.workspaceId, tool.name, idempotencyKey);
        if (cached) {
          if (cached.requestHash !== requestHash) {
            throw new FinanceDomainError(
              "conflito_estado",
              "idempotency_key já foi utilizada anteriormente com parâmetros diferentes.",
              { ferramenta: tool.name, idempotency_key: idempotencyKey },
            );
          }
          const replayPayload = {
            ...cached.responseJson,
            idempotent_replay: true,
          };
          await auditStore.record({
            workspaceId: principal.workspaceId,
            keyId: principal.keyId,
            actorLabel: resolvedActorLabel,
            userId: principal.userId,
            module: toolModule,
            toolName: tool.name,
            riskTier,
            confirmed,
            dryRun: false,
            status: "ok",
            errorCode: null,
            durationMs: Date.now() - startedAt,
            idempotencyKey,
            paramsJson: rawArgs,
            resultSummaryJson: summarizeAuditResult(replayPayload),
          });
          return {
            jsonrpc: "2.0",
            id,
            result: {
              isError: false,
              content: [{ type: "text", text: JSON.stringify(replayPayload, null, 2) }],
              structuredContent: replayPayload,
            },
          };
        }
      }

      const ctx: McpToolContext = {
        principal,
        actor: {
          actorType: "mcp",
          actorLabel: resolvedActorLabel,
          userId: principal.userId,
          toolName: tool.name,
          idempotencyKey,
        },
        confirmed,
        idempotencyKey,
      };

      const payload = await tool.execute(rawArgs, ctx);
      const isDryRun = payload.dry_run === true;

      if (shouldCheckIdempotency && idempotencyKey && requestHash && !isDryRun) {
        await idempotencyStore.save(principal.workspaceId, tool.name, idempotencyKey, requestHash, payload);
      }

      await auditStore.record({
        workspaceId: principal.workspaceId,
        keyId: principal.keyId,
        actorLabel: resolvedActorLabel,
        userId: principal.userId,
        module: toolModule,
        toolName: tool.name,
        riskTier,
        confirmed,
        dryRun: isDryRun,
        status: "ok",
        errorCode: null,
        durationMs: Date.now() - startedAt,
        idempotencyKey,
        paramsJson: rawArgs,
        resultSummaryJson: summarizeAuditResult(payload),
      });

      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: false,
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
          structuredContent: payload,
        },
      };
    } catch (err) {
      const errCode = err instanceof FinanceDomainError ? err.codigo : "validacao";
      const structured =
        err instanceof FinanceDomainError
          ? err.toStructuredError()
          : {
              erro: {
                codigo: "validacao",
                mensagem: err instanceof Error ? err.message : "Erro interno ao executar ferramenta MCP.",
                detalhes: null,
              },
            };

      await auditStore.record({
        workspaceId: principal.workspaceId,
        keyId: principal.keyId,
        actorLabel: resolvedActorLabel,
        userId: principal.userId,
        module: toolModule,
        toolName: tool.name,
        riskTier,
        confirmed,
        dryRun: false,
        status: errCode === "sem_permissao" ? "denied" : "error",
        errorCode: errCode,
        durationMs: Date.now() - startedAt,
        idempotencyKey,
        paramsJson: rawArgs,
        resultSummaryJson: structured,
      });

      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: JSON.stringify(structured, null, 2) }],
          structuredContent: structured,
        },
      };
    }
  }

  // ─── Resources ──────────────────────────────────────────────────────────────
  if (rpc.method === "resources/list") {
    const allowed = resources
      .filter((r) => principal.scopes.has(r.requiredScope))
      .map((r) => ({
        uri: r.uri,
        name: r.name,
        description: r.description,
        mimeType: r.mimeType,
      }));
    return { jsonrpc: "2.0", id, result: { resources: allowed } };
  }

  if (rpc.method === "resources/read") {
    const uri = String((rpc.params ?? {}).uri ?? "");
    const resource = resourceLookup.get(uri);
    if (!resource) {
      return { jsonrpc: "2.0", id, error: { code: -32002, message: `Resource not found: ${uri}` } };
    }
    if (!principal.scopes.has(resource.requiredScope)) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32003, message: `Escopo insuficiente para ler ${uri}. Necessário: ${resource.requiredScope}.` },
      };
    }
    const data = await resource.read(principal);
    return {
      jsonrpc: "2.0",
      id,
      result: {
        contents: [
          {
            uri: resource.uri,
            mimeType: resource.mimeType,
            text: JSON.stringify(data, null, 2),
          },
        ],
      },
    };
  }

  // ─── Prompts ────────────────────────────────────────────────────────────────
  if (rpc.method === "prompts/list") {
    const allowed = prompts
      .filter((p) => !p.requiredScope || principal.scopes.has(p.requiredScope))
      .map((p) => ({
        name: p.name,
        description: p.description,
        arguments: p.arguments ?? [],
      }));
    return { jsonrpc: "2.0", id, result: { prompts: allowed } };
  }

  if (rpc.method === "prompts/get") {
    const params = (rpc.params ?? {}) as { name?: string; arguments?: Record<string, string> };
    const name = String(params.name ?? "");
    const prompt = promptLookup.get(name);
    if (!prompt) {
      return { jsonrpc: "2.0", id, error: { code: -32602, message: `Prompt not found: ${name}` } };
    }
    if (prompt.requiredScope && !principal.scopes.has(prompt.requiredScope)) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32003, message: `Escopo insuficiente para prompt "${name}". Necessário: ${prompt.requiredScope}.` },
      };
    }
    const rendered = prompt.render(params.arguments ?? {}, principal);
    return { jsonrpc: "2.0", id, result: rendered };
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${rpc.method}` },
  };
}

function sendMcpJson(
  res: Response,
  status: number,
  payload: unknown,
  extraHeaders?: Record<string, string>,
  req?: Request,
): void {
  const rawBuf = Buffer.from(JSON.stringify(payload), "utf8");
  const acceptEncoding = req ? String(req.headers["accept-encoding"] ?? "").toLowerCase() : "";
  const useGzip = acceptEncoding.includes("gzip") && rawBuf.length >= 1024;
  const outBuf = useGzip ? gzipSync(rawBuf, { level: 6 }) : rawBuf;

  res.status(status);
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Vary", "Accept-Encoding");
  if (useGzip) {
    res.setHeader("Content-Encoding", "gzip");
  }
  res.setHeader("Content-Length", String(outBuf.length));
  res.setHeader("Cache-Control", "no-store");
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      res.setHeader(k, v);
    }
  }
  res.end(outBuf);
}

function sendMcpResponse(
  req: Request,
  res: Response,
  payload: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const accept = String(req.headers.accept ?? "").toLowerCase();
  const wantsSseOnly =
    accept.includes("text/event-stream") &&
    !accept.includes("application/json") &&
    !accept.includes("*/*");

  if (wantsSseOnly) {
    const frame = `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
    const buf = Buffer.from(frame, "utf8");
    res.status(200);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Content-Length", String(buf.length));
    res.setHeader("Cache-Control", "no-store");
    if (extraHeaders) {
      for (const [k, v] of Object.entries(extraHeaders)) {
        res.setHeader(k, v);
      }
    }
    res.end(buf);
    return;
  }

  sendMcpJson(res, 200, payload, extraHeaders, req);
}

/**
 * Creates Express router implementing MCP Streamable HTTP (POST /, GET /, DELETE /, GET /health).
 */
export function createMcpRouter(options: McpDispatcherOptions = {}): IRouter {
  const router: IRouter = Router();

  // MCP Streamable HTTP headers + CORS exposure for standard MCP clients
  router.use((req: Request, res: Response, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID",
    );
    res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, MCP-Protocol-Version");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    if (req.method === "OPTIONS") {
      res.status(204).setHeader("Content-Length", "0").end();
      return;
    }
    next();
  });

  router.get("/health", (_req: Request, res: Response) => {
    const tools = options.tools ?? ALL_MCP_TOOLS;
    const byModule: Record<string, number> = {};
    for (const t of tools) {
      const m = t.module ?? "financeiro";
      byModule[m] = (byModule[m] ?? 0) + 1;
    }
    sendMcpJson(res, 200, {
      ok: true,
      server: MCP_SERVER_INFO,
      protocolVersion: MCP_PROTOCOL_VERSION,
      toolsCount: tools.length,
      resourcesCount: (options.resources ?? MCP_RESOURCES).length,
      promptsCount: (options.prompts ?? MCP_PROMPTS).length,
      modules: byModule,
    });
  });

  // Documentação dinâmica para agentes / devs (requer Bearer MCP key)
  router.get("/docs", async (req: Request, res: Response) => {
    try {
      const principal = await authenticateMcpBearer(req.headers.authorization);
      if (!principal) {
        sendMcpJson(res, 401, {
          erro: {
            codigo: "sem_permissao",
            mensagem: "Credencial MCP ausente, inválida ou revogada. Envie Authorization: Bearer <token>.",
            detalhes: null,
          },
        });
        return;
      }
      const proto = (req.headers["x-forwarded-proto"] as string)?.split(",")[0]?.trim() || req.protocol || "https";
      const host = req.get("host") || "leadger.teltech.com.br";
      const payload = buildFullMcpDocsPayload(`${proto}://${host}`);
      if (req.query.format === "markdown" || req.query.format === "md") {
        const buf = Buffer.from(payload.markdownExport, "utf8");
        res.status(200);
        res.setHeader("Content-Type", "text/markdown; charset=utf-8");
        res.setHeader("Content-Length", String(buf.length));
        res.end(buf);
        return;
      }
      sendMcpJson(res, 200, payload);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Erro interno ao gerar documentação MCP";
      sendMcpJson(res, 500, { erro: { codigo: "erro_interno", mensagem: message, detalhes: null } });
    }
  });

  // Streamable HTTP GET:
  // - Standard MCP clients opening a server-to-client SSE stream (Accept: text/event-stream) receive 405 per MCP 2025-03-26 spec
  //   so handshake finishes immediately instead of hanging waiting for server events.
  // - Regular JSON discovery requests return server/scope metadata.
  router.get("/", async (req: Request, res: Response) => {
    try {
      const accept = String(req.headers.accept ?? "").toLowerCase();
      if (accept.includes("text/event-stream") && !accept.includes("application/json")) {
        sendMcpJson(
          res,
          405,
          {
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32000,
              message: "Method Not Allowed: server operates in stateless Streamable HTTP mode (use POST for JSON-RPC requests).",
            },
          },
          { Allow: "POST, DELETE, OPTIONS" },
        );
        return;
      }

      const principal = await authenticateMcpBearer(req.headers.authorization);
      if (!principal) {
        sendMcpJson(res, 401, {
          erro: {
            codigo: "sem_permissao",
            mensagem: "Credencial MCP ausente, inválida ou revogada. Envie Authorization: Bearer <token>.",
            detalhes: null,
          },
        });
        return;
      }

      const moduleFilter = parseModuleFilter(req.query.modulos);
      const tools = (options.tools ?? ALL_MCP_TOOLS)
        .filter((t) => hasToolScope(principal, t))
        .filter((t) => !moduleFilter || moduleFilter.has(t.module ?? "financeiro"));

      sendMcpJson(res, 200, {
        server: MCP_SERVER_INFO,
        protocolVersion: MCP_PROTOCOL_VERSION,
        actor: principal.actorLabel,
        scopes: Array.from(principal.scopes),
        toolsAvailable: tools.length,
        resourcesAvailable: (options.resources ?? MCP_RESOURCES).filter((r) => principal.scopes.has(r.requiredScope)).length,
        promptsAvailable: (options.prompts ?? MCP_PROMPTS).filter((p) => !p.requiredScope || principal.scopes.has(p.requiredScope)).length,
        endpoint: "POST com JSON-RPC 2.0 (initialize, tools/list, tools/call, resources/list, resources/read, prompts/list, prompts/get, ping)",
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Erro interno no endpoint GET /api/mcp";
      sendMcpJson(res, 500, { erro: { codigo: "erro_interno", mensagem: message, detalhes: null } });
    }
  });

  // Streamable HTTP DELETE (session teardown for standard MCP clients)
  router.delete("/", (_req: Request, res: Response) => {
    res.status(204).setHeader("Content-Length", "0").end();
  });

  // Streamable HTTP POST (JSON-RPC 2.0 single or batch)
  router.post("/", async (req: Request, res: Response) => {
    try {
      const principal = await authenticateMcpBearer(req.headers.authorization);
      if (!principal) {
        sendMcpJson(res, 401, {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32001,
            message: "Unauthorized: missing, invalid, or revoked Bearer API key",
          },
        });
        return;
      }

      const moduleFilter = parseModuleFilter(req.query.modulos);
      const callOptions: McpDispatcherOptions = { ...options, moduleFilter };

      const body = req.body;
      if (!body || (typeof body !== "object" && !Array.isArray(body))) {
        sendMcpJson(res, 400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error: expected JSON-RPC 2.0 object or batch array" },
        });
        return;
      }

      const incomingSessionId = typeof req.headers["mcp-session-id"] === "string" ? req.headers["mcp-session-id"].trim() : "";

      if (Array.isArray(body)) {
        const hasInit = body.some((m) => m && typeof m === "object" && (m as JsonRpcRequest).method === "initialize");
        const responses = (
          await Promise.all(body.map((msg) => dispatchMcpRequest(msg as JsonRpcRequest, principal, callOptions)))
        ).filter((r): r is JsonRpcResponse => r !== null);
        if (responses.length === 0) {
          res.status(202).setHeader("Content-Length", "0").end();
          return;
        }
        const headers: Record<string, string> = { "MCP-Protocol-Version": MCP_PROTOCOL_VERSION };
        if (hasInit) headers["Mcp-Session-Id"] = incomingSessionId || `mcp-${randomUUID()}`;
        else if (incomingSessionId) headers["Mcp-Session-Id"] = incomingSessionId;
        sendMcpResponse(req, res, responses, headers);
        return;
      }

      const rpcMsg = body as JsonRpcRequest;
      const response = await dispatchMcpRequest(rpcMsg, principal, callOptions);
      if (response === null) {
        res.status(202).setHeader("Content-Length", "0").end();
        return;
      }

      const negotiatedVersion =
        rpcMsg.method === "initialize" && response.result && typeof (response.result as any).protocolVersion === "string"
          ? String((response.result as any).protocolVersion)
          : MCP_PROTOCOL_VERSION;
      const headers: Record<string, string> = { "MCP-Protocol-Version": negotiatedVersion };
      if (rpcMsg.method === "initialize") {
        headers["Mcp-Session-Id"] = incomingSessionId || `mcp-${randomUUID()}`;
      } else if (incomingSessionId) {
        headers["Mcp-Session-Id"] = incomingSessionId;
      }
      sendMcpResponse(req, res, response, headers);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Internal MCP server error";
      sendMcpJson(res, 500, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32603, message },
      });
    }
  });

  return router;
}
