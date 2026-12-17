import { Router, type IRouter, type Request, type Response } from "express";
import { FinanceDomainError } from "../services/finance-format";
import { authenticateMcpBearer } from "./auth";
import { dbIdempotencyStore, hashToolRequest } from "./idempotency";
import { READ_TOOLS } from "./tools-read";
import { WRITE_TOOLS } from "./tools-write";
import type { IdempotencyStore, McpPrincipal, McpToolContext, McpToolDefinition } from "./types";

export const MCP_PROTOCOL_VERSION = "2025-03-26";
export const MCP_SERVER_INFO = {
  name: "teltech-leadger-financeiro-mcp",
  version: "1.0.0",
};

// Explicitly forbidden tools (never register reset or physical delete!)
const FORBIDDEN_TOOL_NAMES = new Set([
  "resetar_base",
  "resetar_base_do_zero",
  "resetar_cobrancas",
  "reset_finance",
]);

export const ALL_MCP_TOOLS: readonly McpToolDefinition[] = [...READ_TOOLS, ...WRITE_TOOLS].filter(
  (t) => !FORBIDDEN_TOOL_NAMES.has(t.name),
);

const TOOL_MAP = new Map<string, McpToolDefinition>(ALL_MCP_TOOLS.map((t) => [t.name, t]));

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
  idempotencyStore?: IdempotencyStore;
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
  const toolLookup = options.tools ? new Map(options.tools.map((t) => [t.name, t])) : TOOL_MAP;
  const idempotencyStore = options.idempotencyStore ?? dbIdempotencyStore;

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
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: MCP_SERVER_INFO,
        instructions:
          "Leadger Financeiro MCP. Ferramentas de escrita SEMPRE operam em modo dry_run quando confirmado=false (padrão). Apresente a prévia ao usuário e só envie confirmado=true com idempotency_key após aprovação explícita.",
      },
    };
  }

  if (rpc.method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (rpc.method === "tools/list") {
    const allowedTools = tools
      .filter((t) => principal.scopes.has(t.requiredScope))
      .map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
        annotations: {
          readOnlyHint: !t.isWrite,
          destructiveHint: false,
          idempotentHint: true,
        },
      }));
    return {
      jsonrpc: "2.0",
      id,
      result: { tools: allowedTools },
    };
  }

  if (rpc.method === "tools/call") {
    const params = (rpc.params ?? {}) as { name?: string; arguments?: Record<string, unknown> };
    const toolName = String(params.name ?? "");
    const rawArgs = (params.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<string, unknown>;

    const tool = toolLookup.get(toolName);
    if (!tool) {
      const errObj = new FinanceDomainError("nao_encontrado", `Ferramenta MCP não encontrada: "${toolName}".`).toStructuredError();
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

    // Scope enforcement
    if (!principal.scopes.has(tool.requiredScope)) {
      const errObj = new FinanceDomainError(
        "sem_permissao",
        `Escopo insuficiente para executar "${tool.name}". Necessário: ${tool.requiredScope}.`,
        {
          escopo_necessario: tool.requiredScope,
          escopos_atuais: Array.from(principal.scopes),
        },
      ).toStructuredError();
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

    try {
      // Idempotency replay check (only on confirmed writes!)
      let requestHash: string | null = null;
      if (tool.isWrite && confirmed && idempotencyKey) {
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
          actorLabel: principal.actorLabel,
          userId: principal.userId,
          toolName: tool.name,
          idempotencyKey,
        },
        confirmed,
        idempotencyKey,
      };

      const payload = await tool.execute(rawArgs, ctx);

      // Save idempotency response after confirmed write succeeds (and wasn't dry_run)
      if (tool.isWrite && confirmed && idempotencyKey && requestHash && payload.dry_run !== true) {
        await idempotencyStore.save(principal.workspaceId, tool.name, idempotencyKey, requestHash, payload);
      }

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

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${rpc.method}` },
  };
}

/**
 * Creates Express router implementing MCP Streamable HTTP (POST / & GET /health).
 */
export function createMcpRouter(options: McpDispatcherOptions = {}): IRouter {
  const router: IRouter = Router();

  router.get("/health", (_req: Request, res: Response) => {
    res.json({
      ok: true,
      server: MCP_SERVER_INFO,
      protocolVersion: MCP_PROTOCOL_VERSION,
      toolsCount: (options.tools ?? ALL_MCP_TOOLS).length,
    });
  });

  // Streamable HTTP GET (optional SSE / endpoint discovery)
  router.get("/", async (req: Request, res: Response) => {
    const principal = await authenticateMcpBearer(req.headers.authorization);
    if (!principal) {
      res.status(401).json({
        erro: {
          codigo: "sem_permissao",
          mensagem: "Credencial MCP ausente, inválida ou revogada. Envie Authorization: Bearer <token>.",
          detalhes: null,
        },
      });
      return;
    }

    res.json({
      server: MCP_SERVER_INFO,
      protocolVersion: MCP_PROTOCOL_VERSION,
      actor: principal.actorLabel,
      scopes: Array.from(principal.scopes),
      endpoint: "POST com JSON-RPC 2.0 (initialize, tools/list, tools/call, ping)",
    });
  });

  // Streamable HTTP POST (JSON-RPC 2.0 single or batch)
  router.post("/", async (req: Request, res: Response) => {
    const principal = await authenticateMcpBearer(req.headers.authorization);
    if (!principal) {
      res.status(401).json({
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32001,
          message: "Unauthorized: missing, invalid, or revoked Bearer API key",
        },
      });
      return;
    }

    const body = req.body;
    if (Array.isArray(body)) {
      const responses = (
        await Promise.all(body.map((msg) => dispatchMcpRequest(msg as JsonRpcRequest, principal, options)))
      ).filter((r): r is JsonRpcResponse => r !== null);
      if (responses.length === 0) {
        res.status(202).end();
        return;
      }
      res.json(responses);
      return;
    }

    const response = await dispatchMcpRequest(body as JsonRpcRequest, principal, options);
    if (response === null) {
      res.status(202).end();
      return;
    }
    res.json(response);
  });

  return router;
}
