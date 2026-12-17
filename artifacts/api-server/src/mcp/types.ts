import type { AuditActor } from "../services/finance-domain";

export type McpScope =
  | "financeiro:ler"
  | "financeiro:escrever"
  | "clientes:escrever"
  | "cobranca:enviar";

export const ALL_MCP_SCOPES: readonly McpScope[] = [
  "financeiro:ler",
  "financeiro:escrever",
  "clientes:escrever",
  "cobranca:enviar",
] as const;

export interface McpPrincipal {
  keyId: string;
  name: string;
  actorLabel: string;
  workspaceId: string;
  userId: string | null;
  userRole: string | null;
  scopes: Set<McpScope>;
}

export interface McpToolContext {
  principal: McpPrincipal;
  actor: AuditActor;
  confirmed: boolean;
  idempotencyKey: string | null;
}

export interface JsonSchemaProperty {
  type?: string | string[];
  description?: string;
  enum?: readonly (string | number | boolean)[];
  items?: JsonSchemaProperty;
  properties?: Record<string, JsonSchemaProperty>;
  required?: string[];
  default?: unknown;
  minimum?: number;
  maximum?: number;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  requiredScope: McpScope;
  isWrite: boolean;
  inputSchema: {
    type: "object";
    properties: Record<string, JsonSchemaProperty>;
    required?: string[];
    additionalProperties?: boolean;
  };
  execute: (args: Record<string, unknown>, ctx: McpToolContext) => Promise<Record<string, unknown>>;
}

export interface IdempotencyStore {
  get(workspaceId: string, toolName: string, idempotencyKey: string): Promise<{
    requestHash: string;
    responseJson: Record<string, unknown>;
  } | null>;
  save(
    workspaceId: string,
    toolName: string,
    idempotencyKey: string,
    requestHash: string,
    responseJson: Record<string, unknown>,
  ): Promise<void>;
}
