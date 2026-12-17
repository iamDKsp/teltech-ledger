import type { AuditActor } from "../services/finance-domain";

export type McpScope =
  // Legacy & Financeiro scopes (100% backward compatible)
  | "financeiro:ler"
  | "financeiro:escrever"
  | "clientes:escrever"
  | "cobranca:enviar"
  // Full-system modular scopes (MCP v2)
  | "sistema:ler"
  | "projetos:ler"
  | "projetos:escrever"
  | "whatsapp:ler"
  | "whatsapp:enviar"
  | "leads:ler"
  | "leads:escrever"
  | "equipe:ler"
  | "equipe:admin"
  | "sistema:admin";

export const ALL_MCP_SCOPES: readonly McpScope[] = [
  "sistema:ler",
  "financeiro:ler",
  "financeiro:escrever",
  "clientes:escrever",
  "cobranca:enviar",
  "projetos:ler",
  "projetos:escrever",
  "whatsapp:ler",
  "whatsapp:enviar",
  "leads:ler",
  "leads:escrever",
  "equipe:ler",
  "equipe:admin",
  "sistema:admin",
] as const;

export const MCP_SCOPE_PRESETS: Record<string, { label: string; description: string; scopes: readonly McpScope[] }> = {
  leitura_total: {
    label: "Somente Leitura Total",
    description: "Consulta todos os 10 módulos sem permissão de alterar nada",
    scopes: ["sistema:ler", "financeiro:ler", "projetos:ler", "whatsapp:ler", "leads:ler", "equipe:ler"],
  },
  operacao_diaria: {
    label: "Operação Diária (Sem Admin)",
    description: "Leitura total + tarefas, projetos, metas, reuniões, leads, financeiro, clientes e WhatsApp (sem exclusões estruturais)",
    scopes: [
      "sistema:ler",
      "financeiro:ler",
      "financeiro:escrever",
      "clientes:escrever",
      "cobranca:enviar",
      "projetos:ler",
      "projetos:escrever",
      "whatsapp:ler",
      "whatsapp:enviar",
      "leads:ler",
      "leads:escrever",
      "equipe:ler",
    ],
  },
  super_muse: {
    label: "Super Muse (Acesso Total)",
    description: "Todos os 14 escopos liberados (mantendo travas vermelhas e dry_run em ações sensíveis)",
    scopes: ALL_MCP_SCOPES,
  },
  financeiro_only: {
    label: "Financeiro Only",
    description: "Apenas os 4 escopos originais do módulo Financeiro",
    scopes: ["financeiro:ler", "financeiro:escrever", "clientes:escrever", "cobranca:enviar"],
  },
};

export type McpModule =
  | "sistema"
  | "financeiro"
  | "projetos"
  | "tarefas"
  | "metas"
  | "reunioes"
  | "whatsapp"
  | "leads"
  | "equipe"
  | "integracoes";

export const ALL_MCP_MODULES: readonly McpModule[] = [
  "sistema",
  "financeiro",
  "projetos",
  "tarefas",
  "metas",
  "reunioes",
  "whatsapp",
  "leads",
  "equipe",
  "integracoes",
] as const;

export interface McpPrincipal {
  keyId: string;
  name: string;
  actorLabel: string;
  workspaceId: string;
  userId: string | null;
  userRole: string | null;
  ownerName?: string | null;
  ownerEmail?: string | null;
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
  /** Logical domain module used for audit logs and optional ?modulos= filtering. Defaults to "financeiro". */
  module?: McpModule;
  requiredScope: McpScope;
  /** Optional alternative scopes: if set, having ANY scope in this list (or requiredScope) grants access to list/call the tool. */
  requiredScopesAny?: readonly McpScope[];
  isWrite: boolean;
  /**
   * When isWrite is true:
   * - true (default): Tier 2 — requires confirmado=true (otherwise dry_run preview).
   * - false: Tier 1 — direct operational write (still audited & supports optional idempotency_key).
   */
  requiresConfirmation?: boolean;
  /** Marks destructive tools for MCP annotations. */
  destructive?: boolean;
  inputSchema: {
    type: "object";
    properties: Record<string, JsonSchemaProperty>;
    required?: string[];
    additionalProperties?: boolean;
  };
  execute: (args: Record<string, unknown>, ctx: McpToolContext) => Promise<Record<string, unknown>>;
}

export interface McpResourceDefinition {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
  requiredScope: McpScope;
  read: (principal: McpPrincipal) => Promise<Record<string, unknown>>;
}

export interface McpPromptArgument {
  name: string;
  description: string;
  required?: boolean;
}

export interface McpPromptDefinition {
  name: string;
  description: string;
  requiredScope?: McpScope;
  arguments?: readonly McpPromptArgument[];
  render: (args: Record<string, string>, principal: McpPrincipal) => {
    description: string;
    messages: Array<{
      role: "user" | "assistant";
      content: { type: "text"; text: string };
    }>;
  };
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

export interface McpAuditEntry {
  workspaceId: string;
  keyId: string;
  actorLabel: string;
  userId: string | null;
  module: McpModule;
  toolName: string;
  riskTier: "read" | "tier1_direct" | "tier2_confirmed";
  confirmed: boolean;
  dryRun: boolean;
  status: "ok" | "error" | "denied";
  errorCode: string | null;
  durationMs: number;
  idempotencyKey: string | null;
  paramsJson: Record<string, unknown> | null;
  resultSummaryJson: Record<string, unknown> | null;
}

export interface McpAuditStore {
  record(entry: McpAuditEntry): Promise<void>;
}
