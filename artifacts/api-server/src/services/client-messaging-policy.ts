import { db, pool, whatsappSettingsTable, type Client, type WhatsappSettings } from "@workspace/db";
import { eq } from "drizzle-orm";
import { logger } from "../lib/logger";
import { FinanceDomainError } from "./finance-format";
import { canonicalBrazilianPhone, normalizeWhatsAppPhone } from "./whatsapp-session";

export interface ClientMessagingWorkspaceSettings {
  confirmBeforeClientMessage: boolean;
  receiptEnabled: boolean;
  assistantName: string;
  companyName: string;
  templates: Record<string, string>;
}

const DEFAULT_CLIENT_MESSAGING_SETTINGS: ClientMessagingWorkspaceSettings = {
  confirmBeforeClientMessage: true,
  receiptEnabled: true,
  assistantName: "Nexus",
  companyName: "Teltech",
  templates: {},
};

let ensureSchemaPromise: Promise<void> | null = null;

/**
 * Ensures the confirm_before_client_message column exists in PostgreSQL
 * on existing deployments that have not yet run a Drizzle schema push.
 */
export function ensureClientMessagingSchema(): Promise<void> {
  if (!ensureSchemaPromise) {
    ensureSchemaPromise = pool
      .query(`
        ALTER TABLE whatsapp_settings
        ADD COLUMN IF NOT EXISTS confirm_before_client_message BOOLEAN NOT NULL DEFAULT true;
      `)
      .then(() => undefined)
      .catch((err) => {
        ensureSchemaPromise = null;
        logger.warn({ err: err?.message }, "confirm_before_client_message column check warning");
      });
  }
  return ensureSchemaPromise;
}

/**
 * Loads the workspace client-messaging policy settings with safe defaults.
 */
export async function loadClientMessagingSettings(
  workspaceId: string,
  exec: any = db,
): Promise<ClientMessagingWorkspaceSettings> {
  await ensureClientMessagingSchema();
  try {
    const [row] = await exec
      .select()
      .from(whatsappSettingsTable)
      .where(eq(whatsappSettingsTable.workspaceId, workspaceId))
      .limit(1);
    if (!row) return { ...DEFAULT_CLIENT_MESSAGING_SETTINGS };
    return {
      confirmBeforeClientMessage: row.confirmBeforeClientMessage ?? true,
      receiptEnabled: row.receiptEnabled ?? true,
      assistantName: row.assistantName ?? "Nexus",
      companyName: row.companyName ?? "Teltech",
      templates: (row.templates as Record<string, string> | null) ?? {},
    };
  } catch (err: any) {
    logger.warn({ err: err?.message, workspaceId }, "Fallback to default client messaging settings");
    return { ...DEFAULT_CLIENT_MESSAGING_SETTINGS };
  }
}

export interface ReceiptEligibilityResult {
  eligible: boolean;
  reason: string | null;
  recipientPhone: string | null;
}

/**
 * Pure check matching whatsapp-automation.ts enqueuePaymentReceipt rules so UI, REST and MCP
 * all agree on whether a payment confirmation message would actually be sent to the client.
 */
export function evaluateClientReceiptEligibility(
  client: Pick<Client, "name" | "phone" | "status" | "whatsappOptIn"> | null | undefined,
  settings: Pick<WhatsappSettings, "receiptEnabled"> | Pick<ClientMessagingWorkspaceSettings, "receiptEnabled"> | null | undefined,
): ReceiptEligibilityResult {
  if (!client) {
    return { eligible: false, reason: "Lançamento sem cliente vinculado", recipientPhone: null };
  }
  const normalized = normalizeWhatsAppPhone(client.phone);
  const canonical = normalized ? canonicalBrazilianPhone(normalized) || normalized : null;

  if (settings?.receiptEnabled === false) {
    return {
      eligible: false,
      reason: "Confirmação de pagamento ao cliente está desativada nas configurações do WhatsApp",
      recipientPhone: canonical,
    };
  }
  if (client.status !== "active") {
    return {
      eligible: false,
      reason: "Cliente inativo — nenhuma mensagem será enviada",
      recipientPhone: canonical,
    };
  }
  if (!client.whatsappOptIn) {
    return {
      eligible: false,
      reason: "Cliente sem autorização (opt-in) de WhatsApp",
      recipientPhone: canonical,
    };
  }
  if (!canonical) {
    return {
      eligible: false,
      reason: "Cliente sem número de WhatsApp válido cadastrado",
      recipientPhone: null,
    };
  }
  return { eligible: true, reason: null, recipientPhone: canonical };
}

export interface ClientMessageDecisionInput {
  /** Explicit per-action flag: true = send, false = do NOT send, undefined = omitted */
  explicitSend?: boolean;
  /** Optional legacy silence flag (e.g. silenciar_notificacoes=true) */
  silenced?: boolean;
  /** Whether executing this action would actually send or schedule a WhatsApp message to a client/lead */
  wouldSendClientMessage: boolean;
  /** Workspace global policy: true = require explicit decision before sending */
  confirmBeforeClientMessage: boolean;
  /** Default when confirmBeforeClientMessage=false and explicitSend is omitted */
  defaultWhenUnconfirmed?: boolean;
  /** Recipient display name (client or lead) */
  recipientName?: string | null;
  /** Recipient phone (canonical or formatted) */
  recipientPhone?: string | null;
  /** Human-readable label of the message (e.g., "recibo de pagamento", "cobrança Pix") */
  messageKindLabel: string;
  /** Optional text preview of the message */
  previewText?: string | null;
  /** Optional explanation when wouldSendClientMessage is false */
  notEligibleReason?: string | null;
}

export interface ClientMessageMcpPreview {
  perguntar_antes_enviar_cliente: boolean;
  exige_decisao_envio_cliente: boolean;
  enviar_mensagem_cliente: boolean | null;
  enviara_mensagem_cliente: boolean;
  destinatario: { nome: string | null; telefone: string | null } | null;
  tipo_mensagem: string;
  previa_texto: string | null;
  motivo_nao_envio: string | null;
  pergunta_ao_usuario: string | null;
}

export interface ClientMessageDecisionResult {
  shouldSend: boolean;
  decisionProvided: boolean;
  missingRequiredDecision: boolean;
  mcpPreview: ClientMessageMcpPreview;
  dryRunAviso: string | null;
}

/**
 * Pure decision engine shared by MCP tools and REST endpoints.
 * Enforces explicit Enable/Disable confirmation whenever `confirmBeforeClientMessage` is enabled.
 */
export function resolveClientMessageDecision(
  input: ClientMessageDecisionInput,
): ClientMessageDecisionResult {
  const {
    explicitSend,
    silenced = false,
    wouldSendClientMessage,
    confirmBeforeClientMessage,
    defaultWhenUnconfirmed = true,
    recipientName = null,
    recipientPhone = null,
    messageKindLabel,
    previewText = null,
    notEligibleReason = null,
  } = input;

  if (explicitSend === true && silenced === true) {
    throw new FinanceDomainError(
      "validacao",
      "Parâmetros conflitantes: não é possível informar enviar_mensagem_cliente=true junto com silenciar_notificacoes=true.",
      { campos: ["enviar_mensagem_cliente", "silenciar_notificacoes"] },
    );
  }

  const recipientLabel = recipientName
    ? `${recipientName}${recipientPhone ? ` (${recipientPhone})` : ""}`
    : recipientPhone || "cliente";

  if (silenced) {
    return {
      shouldSend: false,
      decisionProvided: true,
      missingRequiredDecision: false,
      mcpPreview: {
        perguntar_antes_enviar_cliente: confirmBeforeClientMessage,
        exige_decisao_envio_cliente: false,
        enviar_mensagem_cliente: false,
        enviara_mensagem_cliente: false,
        destinatario: recipientName || recipientPhone ? { nome: recipientName, telefone: recipientPhone } : null,
        tipo_mensagem: messageKindLabel,
        previa_texto: null,
        motivo_nao_envio: "Notificações silenciadas nesta operação",
        pergunta_ao_usuario: null,
      },
      dryRunAviso: null,
    };
  }

  if (!wouldSendClientMessage) {
    const resolvedFlag = explicitSend !== undefined ? explicitSend : false;
    return {
      shouldSend: false,
      decisionProvided: explicitSend !== undefined,
      missingRequiredDecision: false,
      mcpPreview: {
        perguntar_antes_enviar_cliente: confirmBeforeClientMessage,
        exige_decisao_envio_cliente: false,
        enviar_mensagem_cliente: resolvedFlag,
        enviara_mensagem_cliente: false,
        destinatario: recipientName || recipientPhone ? { nome: recipientName, telefone: recipientPhone } : null,
        tipo_mensagem: messageKindLabel,
        previa_texto: null,
        motivo_nao_envio: notEligibleReason ?? "Nenhuma mensagem ao cliente será disparada por esta ação",
        pergunta_ao_usuario: null,
      },
      dryRunAviso: null,
    };
  }

  const decisionProvided = explicitSend !== undefined;
  const missingRequiredDecision = confirmBeforeClientMessage && !decisionProvided;
  const shouldSend = decisionProvided ? explicitSend : defaultWhenUnconfirmed;

  const question = `Deseja enviar ${messageKindLabel} no WhatsApp para ${recipientLabel}? Informe enviar_mensagem_cliente=true (ativar envio) ou enviar_mensagem_cliente=false (não enviar).`;

  let dryRunAviso: string | null = null;
  if (missingRequiredDecision) {
    dryRunAviso = `PERGUNTE AO USUÁRIO ANTES DE CONFIRMAR: ${question}`;
  } else if (explicitSend === false) {
    dryRunAviso = `Envio de ${messageKindLabel} para ${recipientLabel} DESATIVADO (enviar_mensagem_cliente=false). Nenhuma mensagem será enviada ao cliente.`;
  } else if (explicitSend === true) {
    dryRunAviso = `Envio de ${messageKindLabel} para ${recipientLabel} ATIVADO (enviar_mensagem_cliente=true).`;
  }

  return {
    shouldSend,
    decisionProvided,
    missingRequiredDecision,
    mcpPreview: {
      perguntar_antes_enviar_cliente: confirmBeforeClientMessage,
      exige_decisao_envio_cliente: confirmBeforeClientMessage,
      enviar_mensagem_cliente: decisionProvided ? explicitSend : null,
      enviara_mensagem_cliente: missingRequiredDecision ? false : shouldSend,
      destinatario: recipientName || recipientPhone ? { nome: recipientName, telefone: recipientPhone } : null,
      tipo_mensagem: messageKindLabel,
      previa_texto: previewText,
      motivo_nao_envio: explicitSend === false ? "Desativado explicitamente (enviar_mensagem_cliente=false)" : null,
      pergunta_ao_usuario: missingRequiredDecision || confirmBeforeClientMessage ? question : null,
    },
    dryRunAviso,
  };
}

/**
 * Guards MCP execution when `confirmado=true`: refuses to execute silently if
 * `confirmBeforeClientMessage` is enabled and the caller did not explicitly pass
 * `enviar_mensagem_cliente` (`true` or `false`).
 */
export function assertClientMessageDecisionConfirmed(
  decision: ClientMessageDecisionResult,
  toolName: string,
): void {
  if (!decision.missingRequiredDecision) return;
  const question =
    decision.mcpPreview.pergunta_ao_usuario ??
    "Deseja enviar mensagem no WhatsApp para o cliente? Informe enviar_mensagem_cliente=true ou enviar_mensagem_cliente=false.";
  throw new FinanceDomainError(
    "validacao",
    `Confirmação de envio ao cliente obrigatória em '${toolName}': ${question}`,
    {
      ferramenta: toolName,
      campo: "enviar_mensagem_cliente",
      perguntar_antes_enviar_cliente: true,
      opcoes_permitidas: [true, false],
      tipo_mensagem: decision.mcpPreview.tipo_mensagem,
      destinatario: decision.mcpPreview.destinatario,
      pergunta_ao_usuario: question,
    },
  );
}

/**
 * Parses an optional explicit boolean from MCP arguments.
 */
export function parseOptionalClientMessageArg(
  value: unknown,
  fieldName = "enviar_mensagem_cliente",
): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "boolean") return value;
  throw new FinanceDomainError(
    "validacao",
    `Campo '${fieldName}' deve ser booleano (true para enviar mensagem ao cliente, false para não enviar).`,
    { campo: fieldName, tipo_esperado: "boolean" },
  );
}

/**
 * Parses REST request body flags for controlling client WhatsApp messages.
 * Supports `sendClientMessage` (canonical) and legacy/localized aliases
 * (`sendReceipt`, `enviarMensagemCliente`, `enviar_mensagem_cliente`).
 */
export function parseRestClientMessageFlag(body: Record<string, unknown> | null | undefined): boolean | undefined {
  if (!body || typeof body !== "object") return undefined;
  const candidates: Array<[string, unknown]> = [
    ["sendClientMessage", body.sendClientMessage],
    ["sendReceipt", body.sendReceipt],
    ["enviarMensagemCliente", body.enviarMensagemCliente],
    ["enviar_mensagem_cliente", body.enviar_mensagem_cliente],
  ];

  let resolved: boolean | undefined;
  let resolvedKey: string | null = null;

  for (const [key, val] of candidates) {
    if (val === undefined || val === null) continue;
    if (typeof val !== "boolean") {
      throw new FinanceDomainError("validacao", `Campo '${key}' deve ser booleano (true ou false).`, {
        campo: key,
      });
    }
    if (resolved !== undefined && resolved !== val) {
      throw new FinanceDomainError(
        "validacao",
        `Campos '${resolvedKey}' e '${key}' possuem valores conflitantes.`,
        { campos: [resolvedKey, key] },
      );
    }
    resolved = val;
    resolvedKey = key;
  }

  return resolved;
}
