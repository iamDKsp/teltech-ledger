import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import makeWASocket, {
  DEFAULT_CONNECTION_CONFIG,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  generateMessageIDV2,
  generateWAMessageFromContent,
  proto,
  type WASocket,
  type WAVersion,
  downloadMediaMessage,
  downloadContentFromMessage,
} from "@whiskeysockets/baileys";
import { db, clientsTable, demoLeadsTable, financialTransactionsTable, whatsappConnectionsTable, whatsappMessagesTable, whatsappContactsTable, usersTable, workspaceMembersTable } from "@workspace/db";
import { and, desc, eq, gte, inArray, isNotNull, or, sql } from "drizzle-orm";
import pino from "pino";
import QRCode from "qrcode";
import { logger } from "../lib/logger";
import { buildNativePixButtonPayload } from "../lib/pix";
import {
  clearWhatsAppAuth,
  extractPhoneFromCreds,
  isCredsPaired,
  isWhatsAppEncryptionConfigured,
  readStoredWhatsAppCredsInfo,
  useEncryptedDbAuthState,
} from "./whatsapp-auth";
import { sendPushNotificationToWorkspace } from "./push-notification";
import { ensureDemoLeadsSchema, pauseLeadCadenceOnInteraction } from "./lead-cadence";

export type WhatsAppSessionState =
  | "conectado"
  | "desconectado"
  | "aguardando_qr"
  | "sessao_expirada"
  | "restrito"
  | "banido";

export class WhatsAppProviderError extends Error {
  public readonly code: string;
  public readonly retryable: boolean;
  public readonly statusCode?: number;
  public readonly isDisconnected: boolean;

  constructor(
    code: string,
    message: string,
    options?: { retryable?: boolean; statusCode?: number; isDisconnected?: boolean },
  ) {
    super(message);
    this.name = "WhatsAppProviderError";
    this.code = code;
    this.retryable = options?.retryable ?? true;
    this.statusCode = options?.statusCode;
    this.isDisconnected = options?.isDisconnected ?? false;
  }
}

export function classifyWhatsAppProviderError(error: unknown): {
  code: string;
  message: string;
  retryable: boolean;
  isDisconnected: boolean;
} {
  if (error instanceof WhatsAppProviderError) {
    return {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      isDisconnected: error.isDisconnected,
    };
  }
  const errObj = error as {
    code?: string | number;
    message?: string;
    output?: { statusCode?: number; payload?: { error?: string; message?: string } };
    data?: number | string;
  } | undefined;
  const rawMessage = error instanceof Error ? error.message : String(error ?? "Falha desconhecida no provedor WhatsApp");
  const statusCode = errObj?.output?.statusCode ?? (typeof errObj?.data === "number" ? errObj.data : undefined);
  const lower = rawMessage.toLowerCase();

  if (lower.includes("telefone de destino inválido") || lower.includes("jid-malformed") || lower.includes("invalid phone") || statusCode === 400) {
    return { code: statusCode === 400 ? "WA_400_INVALID_RECIPIENT" : "INVALID_PHONE_NUMBER", message: rawMessage, retryable: false, isDisconnected: false };
  }
  if (lower.includes("não possui conta") || lower.includes("not registered") || lower.includes("item-not-found") || statusCode === 404) {
    return { code: "NUMBER_NOT_REGISTERED", message: rawMessage, retryable: false, isDisconnected: false };
  }
  if (statusCode === DisconnectReason.loggedOut || lower.includes("sessão expirada") || lower.includes("logged out")) {
    return { code: "WHATSAPP_SESSION_EXPIRED", message: rawMessage, retryable: false, isDisconnected: true };
  }
  if (statusCode === DisconnectReason.forbidden || lower.includes("banid") || lower.includes("restrit") || lower.includes("forbidden")) {
    return { code: "WHATSAPP_RESTRICTED", message: rawMessage, retryable: false, isDisconnected: true };
  }
  if (
    rawMessage === "WhatsApp não conectado" ||
    lower.includes("whatsapp não conectado") ||
    lower.includes("whatsapp desconectado") ||
    statusCode === DisconnectReason.connectionClosed ||
    statusCode === DisconnectReason.connectionReplaced ||
    statusCode === DisconnectReason.connectionLost
  ) {
    return { code: "WHATSAPP_DISCONNECTED", message: rawMessage, retryable: true, isDisconnected: true };
  }
  if (lower.includes("tempo esgotado") || lower.includes("timed out") || lower.includes("timeout") || statusCode === 408) {
    return { code: "PROVIDER_TIMEOUT", message: rawMessage, retryable: true, isDisconnected: false };
  }
  if (statusCode === 429 || lower.includes("rate-overlimit") || lower.includes("rate limit")) {
    return { code: "PROVIDER_RATE_LIMITED", message: rawMessage, retryable: true, isDisconnected: false };
  }
  if (statusCode && statusCode >= 500) {
    return { code: `WA_${statusCode}`, message: rawMessage, retryable: true, isDisconnected: false };
  }
  if (errObj?.code !== undefined && errObj?.code !== null && String(errObj.code).trim()) {
    return { code: String(errObj.code).trim().toUpperCase(), message: rawMessage, retryable: true, isDisconnected: false };
  }
  return { code: "PROVIDER_ERROR", message: rawMessage, retryable: true, isDisconnected: false };
}

type SessionStatus = "connecting" | "qr" | "connected" | "disconnected" | "logged_out" | "restricted" | "banned" | "error";
type Session = {
  socket: WASocket;
  status: SessionStatus;
  sessionState: WhatsAppSessionState;
  qr: string | null;
  phone: string | null;
  connectedAt: number | null;
  disconnectedAt: number | null;
  disconnectReason: string | null;
  disconnectCode: string | null;
  lastActivityAt: number | null;
  lastError: string | null;
  reconnectAttempt: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  connectTimeoutTimer: ReturnType<typeof setTimeout> | null;
  stopped: boolean;
  revoked: boolean;
  isPaired: boolean;
  flushCreds: () => Promise<void>;
  revokeCreds: () => Promise<void>;
};

/**
 * Only flush in-memory Baileys credentials back to PostgreSQL when the session
 * is paired and has NOT been revoked (`401`/`403`/`500`/`411` or manual logout).
 * Flushing a revoked session resurrects expired credentials in the database and
 * traps subsequent manual "Conectar" attempts in a 401 loop without a QR Code.
 */
export function shouldFlushSessionCreds(session: {
  status: SessionStatus;
  sessionState: WhatsAppSessionState;
  revoked?: boolean;
  isPaired?: boolean;
}): boolean {
  if (session.revoked) return false;
  if (session.status === "logged_out" || session.status === "banned") return false;
  if (session.sessionState === "sessao_expirada" || session.sessionState === "banido") return false;
  if (!session.isPaired) return false;
  return true;
}

type CachedTelemetry = {
  sessionState: WhatsAppSessionState;
  phone: string | null;
  connectedAt: Date | null;
  disconnectedAt: Date | null;
  disconnectReason: string | null;
  disconnectCode: string | null;
  lastActivityAt: Date | null;
};

const sessions = new Map<string, Session>();
const sessionTelemetry = new Map<string, CachedTelemetry>();
const connecting = new Map<string, Promise<void>>();
const finalizing = new Map<string, Promise<void>>();
const baileysLogger = pino({ level: "error" });
const systemSentMessageIds = new Set<string>();

export type WaVersionSource = "wa_web" | "baileys_repo" | "bundled_default";

export interface ResolvedWaVersion {
  version: WAVersion;
  source: WaVersionSource;
  fetchedAt: number;
}

const WA_VERSION_CACHE_TTL_MS = 6 * 60 * 60_000; // 6 hours
const WA_VERSION_FETCH_TIMEOUT_MS = 8_000;
let cachedWaVersion: ResolvedWaVersion | null = null;

function isValidWaVersion(value: unknown): value is WAVersion {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    value.every((part) => typeof part === "number" && Number.isFinite(part) && part >= 0)
  );
}

export function invalidateCachedWhatsAppVersion(): void {
  cachedWaVersion = null;
}

export async function resolveWhatsAppVersion(options?: {
  forceRefresh?: boolean;
  now?: () => number;
  fetchWaWeb?: () => Promise<{ version: WAVersion; isLatest: boolean; error?: unknown }>;
  fetchBaileys?: () => Promise<{ version: WAVersion; isLatest: boolean; error?: unknown }>;
  defaultVersion?: WAVersion;
}): Promise<ResolvedWaVersion> {
  const nowFn = options?.now ?? Date.now;
  const currentNow = nowFn();
  const useDefaultFetchers = !options?.fetchWaWeb && !options?.fetchBaileys && !options?.defaultVersion;

  if (
    useDefaultFetchers &&
    !options?.forceRefresh &&
    cachedWaVersion &&
    currentNow - cachedWaVersion.fetchedAt < WA_VERSION_CACHE_TTL_MS
  ) {
    return cachedWaVersion;
  }

  const fetchWaWeb = options?.fetchWaWeb ?? (() => fetchLatestWaWebVersion());
  const fetchBaileys = options?.fetchBaileys ?? (() => fetchLatestBaileysVersion());
  const defaultVersion = options?.defaultVersion ?? DEFAULT_CONNECTION_CONFIG.version;

  try {
    const waWebResult = await withTimeout(fetchWaWeb(), WA_VERSION_FETCH_TIMEOUT_MS, "fetchLatestWaWebVersion");
    if (waWebResult?.isLatest && isValidWaVersion(waWebResult.version)) {
      const resolved: ResolvedWaVersion = {
        version: [...waWebResult.version] as WAVersion,
        source: "wa_web",
        fetchedAt: nowFn(),
      };
      if (useDefaultFetchers) cachedWaVersion = resolved;
      return resolved;
    }
    logger.warn(
      { err: waWebResult?.error },
      "fetchLatestWaWebVersion did not return latest version; trying Baileys repo fallback",
    );
  } catch (err) {
    logger.warn({ err }, "fetchLatestWaWebVersion failed; trying Baileys repo fallback");
  }

  try {
    const baileysResult = await withTimeout(fetchBaileys(), WA_VERSION_FETCH_TIMEOUT_MS, "fetchLatestBaileysVersion");
    if (baileysResult?.isLatest && isValidWaVersion(baileysResult.version)) {
      const resolved: ResolvedWaVersion = {
        version: [...baileysResult.version] as WAVersion,
        source: "baileys_repo",
        fetchedAt: nowFn(),
      };
      if (useDefaultFetchers) cachedWaVersion = resolved;
      return resolved;
    }
    logger.warn(
      { err: baileysResult?.error },
      "fetchLatestBaileysVersion did not return latest version; using bundled default",
    );
  } catch (err) {
    logger.warn({ err }, "fetchLatestBaileysVersion failed; using bundled default");
  }

  return {
    version: [...defaultVersion] as WAVersion,
    source: "bundled_default",
    fetchedAt: nowFn(),
  };
}

function updateMemoryTelemetry(workspaceId: string, patch: Partial<CachedTelemetry>): CachedTelemetry {
  const prev = sessionTelemetry.get(workspaceId) ?? {
    sessionState: "desconectado" as WhatsAppSessionState,
    phone: null,
    connectedAt: null,
    disconnectedAt: null,
    disconnectReason: null,
    disconnectCode: null,
    lastActivityAt: null,
  };
  const next: CachedTelemetry = { ...prev, ...patch };
  sessionTelemetry.set(workspaceId, next);
  return next;
}

async function persistConnectionTelemetry(
  workspaceId: string,
  patch: Partial<CachedTelemetry>,
): Promise<void> {
  const merged = updateMemoryTelemetry(workspaceId, patch);
  try {
    await db
      .insert(whatsappConnectionsTable)
      .values({
        workspaceId,
        sessionState: merged.sessionState,
        connectedPhone: merged.phone,
        connectedAt: merged.connectedAt,
        disconnectedAt: merged.disconnectedAt,
        disconnectReason: merged.disconnectReason,
        disconnectCode: merged.disconnectCode,
        lastActivityAt: merged.lastActivityAt,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: whatsappConnectionsTable.workspaceId,
        set: {
          sessionState: merged.sessionState,
          connectedPhone: merged.phone,
          connectedAt: merged.connectedAt,
          disconnectedAt: merged.disconnectedAt,
          disconnectReason: merged.disconnectReason,
          disconnectCode: merged.disconnectCode,
          lastActivityAt: merged.lastActivityAt,
          updatedAt: new Date(),
        },
      });
  } catch (err) {
    logger.warn({ err, workspaceId }, "Could not persist WhatsApp connection telemetry");
  }
}

function touchSessionActivity(workspaceId: string, session?: Session | null, at = new Date()): void {
  if (session) {
    session.lastActivityAt = at.getTime();
  }
  updateMemoryTelemetry(workspaceId, { lastActivityAt: at });
  void db
    .update(whatsappConnectionsTable)
    .set({ lastActivityAt: at, updatedAt: at })
    .where(eq(whatsappConnectionsTable.workspaceId, workspaceId))
    .catch(() => undefined);
}

export function classifyDisconnectReason(
  reasonCode: number | undefined,
  rawError?: unknown,
): {
  sessionState: WhatsAppSessionState;
  internalStatus: SessionStatus;
  reasonText: string;
  code: string;
  isRevoked: boolean;
} {
  if (reasonCode === DisconnectReason.forbidden) {
    return {
      sessionState: "banido",
      internalStatus: "banned",
      reasonText: "Conta WhatsApp banida ou restringida pelo provedor (403)",
      code: String(reasonCode),
      isRevoked: true,
    };
  }
  if (reasonCode === DisconnectReason.loggedOut) {
    return {
      sessionState: "sessao_expirada",
      internalStatus: "logged_out",
      reasonText: "Sessão expirada ou desconectada pelo aparelho (401)",
      code: String(reasonCode),
      isRevoked: true,
    };
  }
  if (reasonCode === DisconnectReason.badSession) {
    return {
      sessionState: "sessao_expirada",
      internalStatus: "logged_out",
      reasonText: "Sessão WhatsApp inválida ou expirada; necessário novo pareamento (500)",
      code: String(reasonCode),
      isRevoked: true,
    };
  }
  if (reasonCode === DisconnectReason.multideviceMismatch) {
    return {
      sessionState: "sessao_expirada",
      internalStatus: "logged_out",
      reasonText: "Incompatibilidade de dispositivos vinculados; necessário novo pareamento (411)",
      code: String(reasonCode),
      isRevoked: true,
    };
  }
  if (reasonCode === DisconnectReason.connectionReplaced) {
    return {
      sessionState: "desconectado",
      internalStatus: "disconnected",
      reasonText: "Sessão substituída por outra conexão ativa (440)",
      code: String(reasonCode),
      isRevoked: false,
    };
  }
  if (reasonCode === DisconnectReason.connectionLost || reasonCode === DisconnectReason.timedOut) {
    return {
      sessionState: "desconectado",
      internalStatus: "disconnected",
      reasonText: "Conexão perdida ou tempo esgotado com o WhatsApp (408)",
      code: String(reasonCode),
      isRevoked: false,
    };
  }
  if (reasonCode === DisconnectReason.connectionClosed) {
    return {
      sessionState: "desconectado",
      internalStatus: "disconnected",
      reasonText: "Conexão encerrada pelo servidor WhatsApp (428)",
      code: String(reasonCode),
      isRevoked: false,
    };
  }
  if (reasonCode === DisconnectReason.unavailableService) {
    return {
      sessionState: "desconectado",
      internalStatus: "disconnected",
      reasonText: "Serviço do WhatsApp temporariamente indisponível (503)",
      code: String(reasonCode),
      isRevoked: false,
    };
  }
  if (reasonCode === DisconnectReason.restartRequired) {
    return {
      sessionState: "desconectado",
      internalStatus: "disconnected",
      reasonText: "Reinício de sessão solicitado pelo WhatsApp (515)",
      code: String(reasonCode),
      isRevoked: false,
    };
  }
  if (reasonCode === 405) {
    return {
      sessionState: "desconectado",
      internalStatus: "disconnected",
      reasonText: "Conexão recusada pelo WhatsApp (405) — versão do cliente ou sessão rejeitada",
      code: "405",
      isRevoked: false,
    };
  }
  const fallbackMsg = rawError instanceof Error && rawError.message ? rawError.message : "Conexão com o WhatsApp interrompida";
  return {
    sessionState: "desconectado",
    internalStatus: "disconnected",
    reasonText: reasonCode ? `${fallbackMsg} (${reasonCode})` : fallbackMsg,
    code: reasonCode ? String(reasonCode) : "connection_closed",
    isRevoked: false,
  };
}

function rememberSystemSentId(id: string | null | undefined): void {
  if (!id) return;
  systemSentMessageIds.add(id);
  if (systemSentMessageIds.size > 2000) {
    const oldest = systemSentMessageIds.values().next().value;
    if (oldest) systemSentMessageIds.delete(oldest);
  }
}

/** Returns a normalized E.164 number without +. Brazilian local numbers get 55. */
export function normalizeWhatsAppPhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const beforeAt = raw.split("@")[0].split(":")[0];
  const trimmed = beforeAt.trim();
  if (!/^\+?[\d\s().-]+$/.test(trimmed)) return null;
  let digits = trimmed.replace(/\D/g, "");
  if (!trimmed.startsWith("+") && (digits.length === 10 || digits.length === 11)) {
    digits = `55${digits}`;
  }
  if (digits.length < 10 || digits.length > 15 || digits.startsWith("0")) return null;
  return digits;
}

/**
 * Canonical Brazilian phone representation:
 * Handles 8-digit vs 9-digit Brazilian mobile numbers.
 * E.g., '551497603870' (12 digits) and '5514997603870' (13 digits)
 * both resolve canonically to '5514997603870'.
 */
export function canonicalBrazilianPhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const normalized = normalizeWhatsAppPhone(raw);
  if (!normalized) return null;

  if (normalized.startsWith("55") && normalized.length === 12) {
    const ddd = normalized.slice(2, 4);
    const localNumber = normalized.slice(4);
    // If local number starts with 6, 7, 8, or 9, it's a mobile missing the 9 digit
    if (/^[6-9]/.test(localNumber)) {
      return `55${ddd}9${localNumber}`;
    }
  }
  return normalized;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Tempo esgotado (${label})`)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * Checks whether two phone numbers refer to the exact same WhatsApp contact,
 * factoring in Brazilian 9th digit variations and country codes.
 * Rejects short/malformed numbers so partial strings never falsely match.
 */
export function phonesMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const canA = canonicalBrazilianPhone(a);
  const canB = canonicalBrazilianPhone(b);
  if (canA && canB) {
    if (canA === canB) return true;
    // Two valid normalized E.164 numbers that differ canonically are different phones
    return false;
  }

  const normA = normalizeWhatsAppPhone(a);
  const normB = normalizeWhatsAppPhone(b);
  if (normA && normB) return normA === normB;

  const digA = a.replace(/\D/g, "");
  const digB = b.replace(/\D/g, "");
  // Only allow exact or country-code-stripped suffix match on full phone lengths (>= 10 digits)
  if (digA.length >= 10 && digB.length >= 10) {
    if (digA === digB) return true;
    if (digA.length >= 12 && digA.startsWith("55") && digA.slice(2) === digB) return true;
    if (digB.length >= 12 && digB.startsWith("55") && digB.slice(2) === digA) return true;
  }
  return false;
}

/**
 * Resolves the destination JID by consulting WhatsApp servers through onWhatsApp.
 * Checks the exact number and automatically tests the 8-digit / 9-digit variation for Brazil.
 * If WhatsApp explicitly confirms the number is not registered, throws a structured non-retryable provider error.
 */
export async function resolveDestinationJid(session: Session, phone: string): Promise<string> {
  const normalized = normalizeWhatsAppPhone(phone);
  if (!normalized) {
    throw new WhatsAppProviderError("INVALID_PHONE_NUMBER", "Telefone de destino inválido", {
      retryable: false,
      statusCode: 400,
    });
  }

  let confirmedNotRegistered = false;
  try {
    const firstLookup = await withTimeout(session.socket.onWhatsApp(normalized), 8_000, "onWhatsApp");
    const result = firstLookup?.[0];
    if (result?.exists && result.jid) {
      return result.jid;
    }
    if (Array.isArray(firstLookup)) {
      confirmedNotRegistered = true;
    }

    // If Brazilian 13 digits (with 9), try 12 digits (without 9)
    if (normalized.startsWith("55") && normalized.length === 13) {
      const without9 = `55${normalized.slice(2, 4)}${normalized.slice(5)}`;
      const altLookup = await withTimeout(session.socket.onWhatsApp(without9), 8_000, "onWhatsApp");
      const alt = altLookup?.[0];
      if (alt?.exists && alt.jid) {
        return alt.jid;
      }
      if (!Array.isArray(altLookup)) confirmedNotRegistered = false;
    }

    // If Brazilian 12 digits (without 9), try 13 digits (with 9)
    if (normalized.startsWith("55") && normalized.length === 12) {
      const with9 = `55${normalized.slice(2, 4)}9${normalized.slice(4)}`;
      const altLookup = await withTimeout(session.socket.onWhatsApp(with9), 8_000, "onWhatsApp");
      const alt = altLookup?.[0];
      if (alt?.exists && alt.jid) {
        return alt.jid;
      }
      if (!Array.isArray(altLookup)) confirmedNotRegistered = false;
    }
  } catch (err) {
    logger.warn({ err, phone: normalized }, "Falha ao verificar onWhatsApp; usando JID padrão");
    return `${normalized}@s.whatsapp.net`;
  }

  if (confirmedNotRegistered) {
    throw new WhatsAppProviderError(
      "NUMBER_NOT_REGISTERED",
      `Número ${normalized} não possui conta ativa no WhatsApp`,
      { retryable: false, statusCode: 404 },
    );
  }

  return `${normalized}@s.whatsapp.net`;
}

/** Parses and normalizes a list of phone numbers separated by comma, semicolon, space or line break */
export function normalizeWhatsAppPhoneList(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const parts = raw.split(/[,;\n\r\t]+/).map(p => p.trim()).filter(Boolean);
  const normalized = parts.map(p => normalizeWhatsAppPhone(p)).filter((p): p is string => Boolean(p));
  const unique = Array.from(new Set(normalized));
  return unique.length > 0 ? unique.join(", ") : null;
}

function isStopMessage(text: string): boolean {
  const command = text.trim().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[.!?]+$/g, "").toUpperCase();
  return ["PARAR", "SAIR", "STOP", "CANCELAR"].includes(command);
}

async function processOptOut(workspaceId: string, messages: any[]): Promise<void> {
  for (const item of messages) {
    if (item.key?.fromMe) continue;
    const jid: string | undefined = item.key?.remoteJidAlt?.endsWith("@s.whatsapp.net")
      ? item.key.remoteJidAlt
      : item.key?.remoteJid;
    if (!jid?.endsWith("@s.whatsapp.net")) continue;
    const text = item.message?.conversation ?? item.message?.extendedTextMessage?.text;
    if (typeof text !== "string" || !isStopMessage(text)) continue;
    const sender = normalizeWhatsAppPhone(jid.split("@")[0]);
    if (!sender) continue;
    await pauseLeadCadenceOnInteraction(workspaceId, sender, "opt_out").catch(() => undefined);
    const clients = await db.select({ id: clientsTable.id, phone: clientsTable.phone })
      .from(clientsTable)
      .where(and(eq(clientsTable.workspaceId, workspaceId), eq(clientsTable.whatsappOptIn, true)));
    const ids = clients.filter((client) => phonesMatch(client.phone, sender)).map((client) => client.id);
    if (!ids.length) continue;
    await db.transaction(async (tx) => {
      await tx.update(clientsTable)
        .set({ whatsappOptIn: false, whatsappOptInAt: null, updatedAt: new Date() })
        .where(and(eq(clientsTable.workspaceId, workspaceId), inArray(clientsTable.id, ids)));
      await tx.update(whatsappMessagesTable)
        .set({
          status: "cancelled",
          blockReason: "cliente_sem_autorizacao",
          cancelledAt: new Date(),
          lastError: "Cliente solicitou parar mensagens",
          updatedAt: new Date(),
        })
        .where(and(eq(whatsappMessagesTable.workspaceId, workspaceId), inArray(whatsappMessagesTable.clientId, ids),
          inArray(whatsappMessagesTable.status, ["queued", "retry"])));
    });
    logger.info({ workspaceId, clients: ids.length }, "WhatsApp opt-out recorded");
  }
}

export function unwrapMessage(msg: any): any {
  if (!msg) return msg;
  if (msg.ephemeralMessage?.message) return unwrapMessage(msg.ephemeralMessage.message);
  if (msg.viewOnceMessage?.message) return unwrapMessage(msg.viewOnceMessage.message);
  if (msg.viewOnceMessageV2?.message) return unwrapMessage(msg.viewOnceMessageV2.message);
  if (msg.viewOnceMessageV2Extension?.message) return unwrapMessage(msg.viewOnceMessageV2Extension.message);
  if (msg.documentWithCaptionMessage?.message) return unwrapMessage(msg.documentWithCaptionMessage.message);
  return msg;
}

export function extractMessageMediaInfo(rawMessage: any): {
  type: "image" | "audio" | "video" | "document" | null;
  mimetype: string | null;
  filename: string | null;
  caption: string | null;
  seconds: number | null;
  fileLength: number | null;
} {
  if (!rawMessage) return { type: null, mimetype: null, filename: null, caption: null, seconds: null, fileLength: null };
  const message = unwrapMessage(rawMessage);
  if (!message) return { type: null, mimetype: null, filename: null, caption: null, seconds: null, fileLength: null };

  if (message.imageMessage) {
    return {
      type: "image",
      mimetype: message.imageMessage.mimetype || "image/jpeg",
      filename: null,
      caption: message.imageMessage.caption?.trim() || null,
      seconds: null,
      fileLength: message.imageMessage.fileLength ? Number(message.imageMessage.fileLength) : null,
    };
  }
  if (message.audioMessage) {
    return {
      type: "audio",
      mimetype: message.audioMessage.mimetype || "audio/ogg; codecs=opus",
      filename: null,
      caption: null,
      seconds: message.audioMessage.seconds ? Number(message.audioMessage.seconds) : null,
      fileLength: message.audioMessage.fileLength ? Number(message.audioMessage.fileLength) : null,
    };
  }
  if (message.videoMessage) {
    return {
      type: "video",
      mimetype: message.videoMessage.mimetype || "video/mp4",
      filename: null,
      caption: message.videoMessage.caption?.trim() || null,
      seconds: message.videoMessage.seconds ? Number(message.videoMessage.seconds) : null,
      fileLength: message.videoMessage.fileLength ? Number(message.videoMessage.fileLength) : null,
    };
  }
  if (message.documentMessage) {
    const fn = message.documentMessage.fileName || "documento";
    return {
      type: "document",
      mimetype: message.documentMessage.mimetype || "application/octet-stream",
      filename: fn,
      caption: message.documentMessage.caption?.trim() || null,
      seconds: null,
      fileLength: message.documentMessage.fileLength ? Number(message.documentMessage.fileLength) : null,
    };
  }
  return { type: null, mimetype: null, filename: null, caption: null, seconds: null, fileLength: null };
}

export function extractMessageText(rawMessage: any): string | null {
  if (!rawMessage) return null;
  const message = unwrapMessage(rawMessage);
  if (!message) return null;

  if (typeof message.conversation === "string" && message.conversation.trim()) {
    return message.conversation.trim();
  }
  if (typeof message.extendedTextMessage?.text === "string" && message.extendedTextMessage.text.trim()) {
    return message.extendedTextMessage.text.trim();
  }
  if (typeof message.interactiveMessage?.body?.text === "string" && message.interactiveMessage.body.text.trim()) {
    return message.interactiveMessage.body.text.trim();
  }
  if (typeof message.buttonsResponseMessage?.selectedDisplayText === "string") {
    return message.buttonsResponseMessage.selectedDisplayText.trim();
  }
  if (typeof message.templateButtonReplyMessage?.selectedDisplayText === "string") {
    return message.templateButtonReplyMessage.selectedDisplayText.trim();
  }
  if (typeof message.listResponseMessage?.title === "string") {
    return message.listResponseMessage.title.trim();
  }
  if (typeof message.imageMessage?.caption === "string" && message.imageMessage.caption.trim()) {
    return `[Imagem]: ${message.imageMessage.caption.trim()}`;
  }
  if (message.imageMessage) {
    return "[Imagem / Foto]";
  }
  if (typeof message.documentMessage?.caption === "string" && message.documentMessage.caption.trim()) {
    const fn = message.documentMessage.fileName || "Documento";
    return `[Documento: ${fn}] ${message.documentMessage.caption.trim()}`;
  }
  if (message.documentMessage) {
    const filename = message.documentMessage.fileName || "Documento";
    return `[Documento: ${filename}]`;
  }
  if (message.audioMessage) {
    const sec = message.audioMessage.seconds ? ` (${message.audioMessage.seconds}s)` : "";
    return `[Mensagem de Áudio${sec}]`;
  }
  if (message.videoMessage) {
    const caption = message.videoMessage.caption ? `: ${message.videoMessage.caption.trim()}` : "";
    return `[Vídeo${caption}]`;
  }
  if (message.stickerMessage) {
    return "[Figurinha]";
  }
  if (message.contactMessage) {
    return "[Contato]";
  }
  if (message.locationMessage) {
    return "[Localização]";
  }
  return null;
}

export async function downloadAndStoreMedia(
  workspaceId: string,
  session: Session,
  item: any,
  mediaInfo: ReturnType<typeof extractMessageMediaInfo>
): Promise<{
  mediaUrl: string | null;
  mediaType: string | null;
  mediaMimeType: string | null;
  mediaFilename: string | null;
  mediaSize: number | null;
  mediaDuration: number | null;
}> {
  if (!mediaInfo.type) {
    return {
      mediaUrl: null,
      mediaType: null,
      mediaMimeType: null,
      mediaFilename: null,
      mediaSize: null,
      mediaDuration: null,
    };
  }

  const message = unwrapMessage(item.message);
  let ext = "bin";
  if (mediaInfo.type === "image") {
    ext = mediaInfo.mimetype?.includes("png") ? "png" : (mediaInfo.mimetype?.includes("webp") ? "webp" : "jpg");
  } else if (mediaInfo.type === "audio") {
    ext = mediaInfo.mimetype?.includes("mp4") ? "m4a" : "ogg";
  } else if (mediaInfo.type === "video") {
    ext = "mp4";
  } else if (mediaInfo.type === "document") {
    if (mediaInfo.filename && mediaInfo.filename.includes(".")) {
      ext = mediaInfo.filename.split(".").pop() || "bin";
    } else if (mediaInfo.mimetype?.includes("pdf")) {
      ext = "pdf";
    }
  }

  const waId = item.key?.id || randomUUID();
  const safeFilename = mediaInfo.filename || `${mediaInfo.type}_${waId.slice(0, 8)}.${ext}`;
  const diskFilename = `${waId}.${ext}`;
  const uploadDir = path.join(process.cwd(), "public", "uploads", "whatsapp-media", workspaceId);
  const diskPath = path.join(uploadDir, diskFilename);

  let buffer: Buffer | null = null;

  try {
    await fs.mkdir(uploadDir, { recursive: true });

    // Try downloading via Baileys downloadMediaMessage
    try {
      buffer = (await downloadMediaMessage(
        item,
        "buffer",
        {},
        {
          logger: baileysLogger,
          reuploadRequest: session.socket.updateMediaMessage,
        }
      )) as Buffer;
    } catch {
      // Fallback via downloadContentFromMessage
      const mediaMsg = message?.imageMessage || message?.audioMessage || message?.videoMessage || message?.documentMessage;
      if (mediaMsg) {
        const stream = await downloadContentFromMessage(mediaMsg, mediaInfo.type as any);
        const chunks: Buffer[] = [];
        for await (const chunk of stream) chunks.push(chunk);
        buffer = Buffer.concat(chunks);
      }
    }

    if (buffer && buffer.length > 0) {
      await fs.writeFile(diskPath, buffer);
      return {
        mediaUrl: `/uploads/whatsapp-media/${workspaceId}/${diskFilename}`,
        mediaType: mediaInfo.type,
        mediaMimeType: mediaInfo.mimetype,
        mediaFilename: safeFilename,
        mediaSize: buffer.length,
        mediaDuration: mediaInfo.seconds,
      };
    }
  } catch (err) {
    logger.warn({ err, workspaceId, waId }, "Could not download WhatsApp media buffer");
  }

  return {
    mediaUrl: null,
    mediaType: mediaInfo.type,
    mediaMimeType: mediaInfo.mimetype,
    mediaFilename: safeFilename,
    mediaSize: mediaInfo.fileLength,
    mediaDuration: mediaInfo.seconds,
  };
}

/**
 * Extracts a real phone-based JID (`@s.whatsapp.net`) from a Baileys v7 message key.
 * In Baileys v7, `remoteJidAlt` can be an opaque `@lid` when `remoteJid` is already `@s.whatsapp.net`,
 * so we ALWAYS prefer `@s.whatsapp.net` candidates first and only fall back to LID->PN mapping.
 */
async function resolveCounterpartyPhoneJid(session: Session, key: any): Promise<string | null> {
  const candidates = [
    key?.remoteJid,
    key?.remoteJidAlt,
    key?.participantPn,
    key?.participant,
  ].filter((v): v is string => typeof v === "string" && v.length > 0);

  if (candidates.length === 0) return null;

  // Ignore groups, status broadcasts, and WhatsApp channels/newsletters
  if (
    candidates.some(
      (j) => j.endsWith("@g.us") || j.includes("status@broadcast") || j.endsWith("@newsletter"),
    )
  ) {
    return null;
  }

  // 1. Prefer an explicit phone JID (@s.whatsapp.net or @c.us)
  const pnJid = candidates.find((j) => j.endsWith("@s.whatsapp.net") || j.endsWith("@c.us"));
  if (pnJid) return pnJid;

  // 2. If only a @lid JID was provided, resolve via Baileys v7 signalRepository.lidMapping
  const lidJid = candidates.find((j) => j.endsWith("@lid"));
  if (lidJid) {
    try {
      const lidMapping = (session.socket as any)?.signalRepository?.lidMapping;
      if (typeof lidMapping?.getPNForLID === "function") {
        const mapped = await lidMapping.getPNForLID(lidJid);
        if (typeof mapped === "string" && mapped.length > 0) {
          return mapped.includes("@") ? mapped : `${mapped}@s.whatsapp.net`;
        }
      }
    } catch {
      // ignore mapping error
    }
    // Never treat an unresolved opaque @lid as a phone number!
    return null;
  }

  return null;
}

async function processIncomingMessages(
  workspaceId: string,
  session: Session,
  messages: any[],
  upsertType: string = "notify",
): Promise<void> {
  for (const item of messages) {
    // Resolve real phone JID (never confuse Baileys v7 @lid with a phone number)
    const rawJid = await resolveCounterpartyPhoneJid(session, item.key);
    if (!rawJid) continue;

    const jidClean = rawJid.split("@")[0].split(":")[0];
    const normalizedSender = normalizeWhatsAppPhone(jidClean);
    const canonicalSender = canonicalBrazilianPhone(jidClean) || normalizedSender;
    if (!normalizedSender && !canonicalSender) continue;

    const text = extractMessageText(item.message);
    if (!text) continue;

    const isFromMe = Boolean(item.key?.fromMe);
    const waId: string | null = item.key?.id ?? null;

    // If outbound, rigorously check if already recorded by sendWhatsAppMessage / sendManualTextMessage to prevent duplicates
    if (isFromMe) {
      if (waId && systemSentMessageIds.has(waId)) {
        continue;
      }
      try {
        if (waId) {
          const [existingById] = await db.select({ id: whatsappMessagesTable.id })
            .from(whatsappMessagesTable)
            .where(and(
              eq(whatsappMessagesTable.workspaceId, workspaceId),
              or(
                eq(whatsappMessagesTable.waMessageId, waId),
                eq(whatsappMessagesTable.dedupeKey, `outbound:${workspaceId}:${waId}`),
                eq(whatsappMessagesTable.dedupeKey, `manual:${workspaceId}:${waId}`),
              ),
            ))
            .limit(1);

          if (existingById) {
            continue;
          }
        }

        // Also check recent outbound messages to this same phone (handles Pix BTTN/C0DE sub-messages & reconnect echoes)
        const recentWindow = new Date(Date.now() - 3 * 60_000);
        const recentOutbound = await db.select({
          id: whatsappMessagesTable.id,
          recipient: whatsappMessagesTable.recipient,
          body: whatsappMessagesTable.body,
          waMessageId: whatsappMessagesTable.waMessageId,
        })
          .from(whatsappMessagesTable)
          .where(and(
            eq(whatsappMessagesTable.workspaceId, workspaceId),
            eq(whatsappMessagesTable.direction, "outbound"),
            gte(whatsappMessagesTable.createdAt, recentWindow),
          ));

        const trimmedText = text.trim();
        const isPixBrCode = /^000201/.test(trimmedText);
        const isSubMessageId = Boolean(waId && (waId.endsWith("BTTN") || waId.endsWith("C0DE")));
        const idPrefix = waId && isSubMessageId ? waId.slice(0, 28) : null;

        const alreadyRecorded = recentOutbound.some((row) => {
          if (!phonesMatch(row.recipient, canonicalSender || normalizedSender || jidClean)) return false;
          if (idPrefix && row.waMessageId && row.waMessageId.startsWith(idPrefix)) return true;
          const rowBody = row.body.trim();
          if (rowBody === trimmedText) return true;
          if (isPixBrCode && rowBody.includes(trimmedText)) return true;
          // Outbound interactive Pix card echo ("💰 *Valor*: ...")
          if (trimmedText.includes("🔑 *Chave (") && rowBody.includes("Pix Copia e Cola")) return true;
          return false;
        });

        if (alreadyRecorded) {
          if (waId) rememberSystemSentId(waId);
          continue;
        }
      } catch (err) {
        logger.warn({ err, workspaceId, waId }, "Error checking existing message deduplication");
      }
    }

    try {
      const [clients, contacts, members, demoLeads] = await Promise.all([
        db.select({
          id: clientsTable.id,
          name: clientsTable.name,
          phone: clientsTable.phone,
          photoUrl: clientsTable.photoUrl,
        }).from(clientsTable).where(eq(clientsTable.workspaceId, workspaceId)),
        db.select({
          id: whatsappContactsTable.id,
          name: whatsappContactsTable.name,
          nickname: whatsappContactsTable.nickname,
          roleLabel: whatsappContactsTable.roleLabel,
          phone: whatsappContactsTable.phone,
          userId: whatsappContactsTable.userId,
        }).from(whatsappContactsTable).where(eq(whatsappContactsTable.workspaceId, workspaceId)),
        db.select({
          id: usersTable.id,
          name: usersTable.name,
          phone: usersTable.phone,
          avatarUrl: usersTable.avatarUrl,
          role: workspaceMembersTable.role,
        }).from(usersTable)
          .innerJoin(workspaceMembersTable, eq(usersTable.id, workspaceMembersTable.userId))
          .where(eq(workspaceMembersTable.workspaceId, workspaceId)),
        ensureDemoLeadsSchema()
          .then(() =>
            db.select({
              id: demoLeadsTable.id,
              name: demoLeadsTable.name,
              phone: demoLeadsTable.phone,
              sourceLabel: demoLeadsTable.sourceLabel,
            }).from(demoLeadsTable).where(eq(demoLeadsTable.workspaceId, workspaceId)),
          )
          .catch(() => [] as Array<{ id: string; name: string; phone: string; sourceLabel: string }>),
      ]);

      const matchingContact = contacts.find(
        (c) => phonesMatch(c.phone, jidClean) || phonesMatch(c.phone, canonicalSender) || phonesMatch(c.phone, normalizedSender)
      );

      const matchingMember = !matchingContact ? members.find(
        (m) => phonesMatch(m.phone, jidClean) || phonesMatch(m.phone, canonicalSender) || phonesMatch(m.phone, normalizedSender)
      ) : null;

      const matchingClient = (!matchingContact && !matchingMember) ? clients.find(
        (c) => phonesMatch(c.phone, jidClean) || phonesMatch(c.phone, canonicalSender) || phonesMatch(c.phone, normalizedSender)
      ) : null;

      const matchingLead = (!matchingContact && !matchingMember && !matchingClient) ? demoLeads.find(
        (l) => phonesMatch(l.phone, jidClean) || phonesMatch(l.phone, canonicalSender) || phonesMatch(l.phone, normalizedSender)
      ) : null;

      const isPartner = Boolean(matchingContact || matchingMember);
      const partnerName = matchingContact?.name || matchingMember?.name || null;

      let transactionId: string | null = null;
      if (matchingClient) {
        const [latestTx] = await db.select({ id: financialTransactionsTable.id })
          .from(financialTransactionsTable)
          .where(and(eq(financialTransactionsTable.workspaceId, workspaceId), eq(financialTransactionsTable.clientId, matchingClient.id)))
          .orderBy(desc(financialTransactionsTable.dueDate))
          .limit(1);
        transactionId = latestTx?.id ?? null;
      } else if (matchingContact?.userId || matchingMember?.id) {
        const partnerUserId = matchingContact?.userId || matchingMember?.id;
        if (partnerUserId) {
          const [latestTx] = await db.select({ id: financialTransactionsTable.id })
            .from(financialTransactionsTable)
            .where(and(eq(financialTransactionsTable.workspaceId, workspaceId), eq(financialTransactionsTable.partnerId, partnerUserId)))
            .orderBy(desc(financialTransactionsTable.dueDate))
            .limit(1);
          transactionId = latestTx?.id ?? null;
        }
      }

      const dedupeKey = `${isFromMe ? "outbound" : "inbound"}:${workspaceId}:${item.key?.id || `${jidClean}_${Date.now()}`}`;
      const sentAt = item.messageTimestamp
        ? new Date(Number(item.messageTimestamp) * 1000)
        : new Date();

      const mediaInfo = extractMessageMediaInfo(item.message);
      const mediaResult = await downloadAndStoreMedia(workspaceId, session, item, mediaInfo);

      if (isFromMe) {
        // Record outbound messages sent from physical mobile phone
        await db.insert(whatsappMessagesTable).values({
          workspaceId,
          clientId: matchingClient?.id ?? null,
          demoLeadId: matchingLead?.id ?? null,
          transactionId,
          dedupeKey,
          kind: "manual_chat",
          recipient: canonicalSender || normalizedSender || jidClean,
          senderPhone: session.phone ?? null,
          senderName: "Operador (Celular)",
          direction: "outbound",
          body: text,
          mediaType: mediaResult.mediaType,
          mediaUrl: mediaResult.mediaUrl,
          mediaMimeType: mediaResult.mediaMimeType,
          mediaFilename: mediaResult.mediaFilename,
          mediaSize: mediaResult.mediaSize,
          mediaDuration: mediaResult.mediaDuration,
          status: "sent",
          isRead: true,
          sentAt,
          waMessageId: item.key?.id ?? null,
        }).onConflictDoNothing();
        void pauseLeadCadenceOnInteraction(
          workspaceId,
          canonicalSender || normalizedSender || jidClean,
          "operator_manual_chat",
        ).catch(() => undefined);
      } else {
        // Record inbound messages from client, demo lead, or partner
        const resolvedSenderName = partnerName ?? matchingClient?.name ?? matchingLead?.name ?? item.pushName ?? (isPartner ? "Sócio" : "Cliente");
        await db.insert(whatsappMessagesTable).values({
          workspaceId,
          clientId: matchingClient?.id ?? null,
          demoLeadId: matchingLead?.id ?? null,
          transactionId,
          dedupeKey,
          kind: isPartner ? "partner_reply" : "client_reply",
          recipient: session.phone ?? "Nexus",
          senderPhone: canonicalSender || normalizedSender || jidClean,
          senderName: resolvedSenderName,
          direction: "inbound",
          body: text,
          mediaType: mediaResult.mediaType,
          mediaUrl: mediaResult.mediaUrl,
          mediaMimeType: mediaResult.mediaMimeType,
          mediaFilename: mediaResult.mediaFilename,
          mediaSize: mediaResult.mediaSize,
          mediaDuration: mediaResult.mediaDuration,
          status: "received",
          isRead: false,
          sentAt,
          waMessageId: item.key?.id ?? null,
        }).onConflictDoNothing();
        void pauseLeadCadenceOnInteraction(
          workspaceId,
          canonicalSender || normalizedSender || jidClean,
          "lead_replied",
        ).catch(() => undefined);

        logger.info({
          workspaceId,
          sender: canonicalSender || jidClean,
          contactName: resolvedSenderName,
          isPartner,
          mediaType: mediaResult.mediaType,
          body: text.slice(0, 50),
        }, "WhatsApp incoming message recorded");

        const cleanSender = canonicalSender || normalizedSender || jidClean;
        let previewText = text?.trim() || "";
        if (!previewText && mediaResult.mediaType) {
          const mediaNames: Record<string, string> = {
            audio: "Mensagem de áudio",
            image: "Foto enviada",
            video: "Vídeo enviado",
            document: mediaResult.mediaFilename ? `Documento: ${mediaResult.mediaFilename}` : "Documento / PDF",
          };
          previewText = mediaNames[mediaResult.mediaType] || "Arquivo de mídia recebido";
        }
        if (previewText.length > 120) {
          previewText = previewText.slice(0, 117) + "...";
        }

        // Selecionar foto do contato/cliente caso cadastrado, ou fallback para ícone do sistema
        const contactPhoto = matchingClient?.photoUrl || matchingMember?.avatarUrl || "/apple-touch-icon.png";

        // Enviar notificação push imediata apenas para mensagens novas em tempo real (não histórico/reconexão)
        const isFreshMessage = Math.abs(Date.now() - sentAt.getTime()) < 10 * 60_000;
        if (upsertType === "notify" && isFreshMessage) {
          void sendPushNotificationToWorkspace(workspaceId, {
            title: resolvedSenderName,
            body: previewText,
            icon: contactPhoto,
            badge: "/favicon-32x32.png",
            tag: `wa-${cleanSender}`,
            data: {
              url: `/monitoramento?phone=${encodeURIComponent(cleanSender)}`,
              senderPhone: cleanSender,
              senderName: resolvedSenderName,
              isPartner,
              type: "whatsapp_incoming",
            },
          }).catch((pushErr) => {
            logger.warn({ pushErr, workspaceId }, "Falha ao disparar push notification de mensagem recebida");
          });
        }
      }
    } catch (err) {
      logger.error({ err, workspaceId, jidClean }, "Failed to persist WhatsApp message from messages.upsert");
    }
  }
}

function disconnectedReason(error: unknown): number | undefined {
  return (error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
}

function scheduleReconnect(
  workspaceId: string,
  session: Session,
  immediate = false,
  minDelayMs = 0,
  options?: { forceVersionRefresh?: boolean },
): void {
  if (session.stopped || sessions.get(workspaceId) !== session) return;
  if (session.reconnectTimer) {
    clearTimeout(session.reconnectTimer);
    session.reconnectTimer = null;
  }
  const baseDelay = immediate
    ? 500
    : Math.min(30_000, 1_500 * 2 ** Math.min(session.reconnectAttempt, 4));
  const delay = Math.max(baseDelay, minDelayMs);
  session.reconnectAttempt += 1;
  session.reconnectTimer = setTimeout(() => {
    session.reconnectTimer = null;
    if (sessions.get(workspaceId) !== session || session.stopped) return;
    void connectWhatsApp(workspaceId, { forceVersionRefresh: options?.forceVersionRefresh }).catch((error) => {
      logger.error({ err: error, workspaceId }, "WhatsApp reconnect failed; scheduling retry");
      if (sessions.get(workspaceId) === session && !session.stopped) {
        scheduleReconnect(workspaceId, session, false);
      }
    });
  }, delay);
  session.reconnectTimer.unref?.();
}

export interface ConnectWhatsAppOptions {
  manual?: boolean;
  forceVersionRefresh?: boolean;
}

async function createSocket(workspaceId: string, options: ConnectWhatsAppOptions = {}): Promise<void> {
  await finalizing.get(workspaceId)?.catch(() => undefined);
  if (!isWhatsAppEncryptionConfigured()) throw new Error("WHATSAPP_SESSION_KEY não configurada ou inválida");
  const existing = sessions.get(workspaceId);
  if (existing && !existing.stopped) {
    if (existing.status === "connected") return;
    if (existing.status === "qr" && existing.qr) return;
    if (!options.manual && ["connecting", "qr"].includes(existing.status)) return;
  }

  const previousAttempt = options.manual ? 0 : (existing?.reconnectAttempt ?? 0);
  const existingWasRevoked = Boolean(
    existing &&
      (existing.revoked ||
        existing.status === "logged_out" ||
        existing.status === "banned" ||
        existing.sessionState === "sessao_expirada" ||
        existing.sessionState === "banido"),
  );
  const previousPhone = existingWasRevoked ? null : (existing?.phone ?? null);

  if (existing) {
    existing.stopped = true;
    if (existing.reconnectTimer) {
      clearTimeout(existing.reconnectTimer);
      existing.reconnectTimer = null;
    }
    if (existing.connectTimeoutTimer) {
      clearTimeout(existing.connectTimeoutTimer);
      existing.connectTimeoutTimer = null;
    }
    await existing.socket.end(undefined).catch(() => undefined);
    if (shouldFlushSessionCreds(existing)) {
      await existing.flushCreds().catch(() => undefined);
    } else {
      await existing.revokeCreds().catch(() => undefined);
    }
  }

  const [{ state, saveCreds, revokeCreds }, resolvedVersion] = await Promise.all([
    useEncryptedDbAuthState(workspaceId),
    resolveWhatsAppVersion({ forceRefresh: options.forceVersionRefresh }),
  ]);
  const initialPaired = isCredsPaired(state.creds);
  const initialPhone = extractPhoneFromCreds(state.creds) ?? previousPhone;
  logger.info(
    {
      workspaceId,
      waVersion: resolvedVersion.version.join("."),
      versionSource: resolvedVersion.source,
      paired: initialPaired,
      manual: Boolean(options.manual),
    },
    "Starting WhatsApp Baileys socket",
  );
  const socket = makeWASocket({
    version: resolvedVersion.version,
    auth: state,
    logger: baileysLogger,
    browser: ["Teltech Ledger", "Chrome", "1.0.0"],
    markOnlineOnConnect: false,
    syncFullHistory: false,
    connectTimeoutMs: 25_000,
  });
  const session: Session = {
    socket,
    status: "connecting",
    sessionState: "desconectado",
    qr: null,
    phone: initialPhone,
    connectedAt: null,
    disconnectedAt: options.manual ? null : (existing?.disconnectedAt ?? null),
    disconnectReason: options.manual ? null : (existing?.disconnectReason ?? null),
    disconnectCode: options.manual ? null : (existing?.disconnectCode ?? null),
    lastActivityAt: existing?.lastActivityAt ?? null,
    lastError: null,
    reconnectAttempt: previousAttempt,
    reconnectTimer: null,
    connectTimeoutTimer: null,
    stopped: false,
    revoked: false,
    isPaired: initialPaired,
    flushCreds: saveCreds,
    revokeCreds,
  };
  sessions.set(workspaceId, session);

  // Watchdog: if the socket stays stuck in "connecting" for > 40s, force a clean reconnect
  session.connectTimeoutTimer = setTimeout(() => {
    session.connectTimeoutTimer = null;
    if (sessions.get(workspaceId) !== session || session.stopped) return;
    if (session.status === "connecting") {
      logger.warn({ workspaceId }, "WhatsApp connection handshake timed out; forcing reconnect");
      const now = new Date();
      session.status = "disconnected";
      session.sessionState = "desconectado";
      session.disconnectedAt = session.disconnectedAt ?? now.getTime();
      session.disconnectReason = "Tempo esgotado no handshake de conexão com o WhatsApp";
      session.disconnectCode = "handshake_timeout";
      session.lastError = session.disconnectReason;
      void persistConnectionTelemetry(workspaceId, {
        sessionState: "desconectado",
        connectedAt: null,
        disconnectedAt: new Date(session.disconnectedAt),
        disconnectReason: session.disconnectReason,
        disconnectCode: session.disconnectCode,
      });
      void socket.end(undefined).catch(() => undefined);
      if (isCredsPaired(state.creds) || session.reconnectAttempt < 1) {
        scheduleReconnect(workspaceId, session, false, 0, { forceVersionRefresh: true });
      } else {
        session.stopped = true;
      }
    }
  }, 40_000);
  session.connectTimeoutTimer.unref?.();

  socket.ev.on("creds.update", (update) => {
    if (update && typeof update === "object") {
      Object.assign(state.creds, update);
    }
    const updatedPhone = extractPhoneFromCreds(state.creds);
    if (updatedPhone) {
      session.phone = updatedPhone;
    }
    if (session.revoked || session.status === "logged_out" || session.status === "banned") return;
    if (isCredsPaired(state.creds)) {
      session.isPaired = true;
    }
    void saveCreds().catch((error) => {
      session.lastError = "Falha ao persistir sessão";
      logger.error({ err: error, workspaceId }, "WhatsApp credentials persistence failed");
    });
  });

  socket.ev.on("messages.upsert", ({ messages, type }) => {
    if (sessions.get(workspaceId) !== session || session.stopped) return;
    touchSessionActivity(workspaceId, session);
    void processOptOut(workspaceId, messages).catch((error) => {
      logger.error({ err: error, workspaceId }, "WhatsApp opt-out processing failed");
    });
    void processIncomingMessages(workspaceId, session, messages, type ?? "notify").catch((error) => {
      logger.error({ err: error, workspaceId }, "WhatsApp incoming message processing failed");
    });
  });

  socket.ev.on("messages.update", (updates) => {
    if (sessions.get(workspaceId) !== session || session.stopped) return;
    touchSessionActivity(workspaceId, session);
    void processMessageStatusUpdates(workspaceId, updates).catch((error) => {
      logger.error({ err: error, workspaceId }, "WhatsApp message status update processing failed");
    });
  });

  socket.ev.on("message-receipt.update", (receipts) => {
    if (sessions.get(workspaceId) !== session || session.stopped) return;
    touchSessionActivity(workspaceId, session);
    void processMessageReceiptUpdates(workspaceId, receipts).catch((error) => {
      logger.error({ err: error, workspaceId }, "WhatsApp message receipt update processing failed");
    });
  });

  socket.ev.on("connection.update", (update) => {
    if (sessions.get(workspaceId) !== session || session.stopped) return;
    if (update.reachoutTimeLock?.isActive) {
      const now = new Date();
      const enforcement = update.reachoutTimeLock.enforcementType ?? "RESTRICTED";
      session.status = "restricted";
      session.sessionState = "restrito";
      session.connectedAt = null;
      session.disconnectedAt = session.disconnectedAt ?? now.getTime();
      session.disconnectReason = `Conta WhatsApp temporariamente restrita pelo provedor (${enforcement})`;
      session.disconnectCode = String(enforcement);
      session.lastError = session.disconnectReason;
      void persistConnectionTelemetry(workspaceId, {
        sessionState: "restrito",
        phone: session.phone,
        connectedAt: null,
        disconnectedAt: new Date(session.disconnectedAt),
        disconnectReason: session.disconnectReason,
        disconnectCode: session.disconnectCode,
        lastActivityAt: now,
      });
      logger.warn({ workspaceId, enforcement }, "WhatsApp reachout timelock active (restricted)");
    }
    if (update.qr) {
      if (session.connectTimeoutTimer) {
        clearTimeout(session.connectTimeoutTimer);
        session.connectTimeoutTimer = null;
      }
      const now = new Date();
      session.status = "qr";
      session.sessionState = "aguardando_qr";
      session.lastError = null;
      session.disconnectedAt = session.disconnectedAt ?? now.getTime();
      session.disconnectReason = "Aguardando leitura do QR Code para pareamento";
      session.disconnectCode = "awaiting_qr";
      void persistConnectionTelemetry(workspaceId, {
        sessionState: "aguardando_qr",
        connectedAt: null,
        disconnectedAt: new Date(session.disconnectedAt),
        disconnectReason: session.disconnectReason,
        disconnectCode: session.disconnectCode,
      });
      const qr = update.qr;
      void QRCode.toDataURL(qr, { margin: 1, width: 320 }).then((dataUrl) => {
        if (sessions.get(workspaceId) === session && session.status === "qr") session.qr = dataUrl;
      }).catch((error) => {
        session.lastError = "Falha ao gerar QR";
        logger.error({ err: error, workspaceId }, "WhatsApp QR rendering failed");
      });
    }
    if (update.isNewLogin) {
      session.qr = null;
      session.status = "connecting";
      const pairedPhone = extractPhoneFromCreds(state.creds);
      if (pairedPhone) session.phone = pairedPhone;
    }
    if (update.connection === "open") {
      if (session.connectTimeoutTimer) {
        clearTimeout(session.connectTimeoutTimer);
        session.connectTimeoutTimer = null;
      }
      const now = new Date();
      session.status = "connected";
      session.sessionState = "conectado";
      session.isPaired = true;
      session.qr = null;
      session.phone =
        socket.user?.id?.split(":")[0]?.split("@")[0] ??
        extractPhoneFromCreds(state.creds) ??
        session.phone;
      session.connectedAt = now.getTime();
      session.disconnectedAt = null;
      session.disconnectReason = null;
      session.disconnectCode = null;
      session.lastActivityAt = now.getTime();
      session.lastError = null;
      session.reconnectAttempt = 0;
      void saveCreds().catch((error) => {
        logger.error({ err: error, workspaceId }, "WhatsApp credentials save on open failed");
      });
      void persistConnectionTelemetry(workspaceId, {
        sessionState: "conectado",
        phone: session.phone,
        connectedAt: now,
        disconnectedAt: null,
        disconnectReason: null,
        disconnectCode: null,
        lastActivityAt: now,
      });
      logger.info({ workspaceId, phone: session.phone }, "WhatsApp connected");
    } else if (update.connection === "close") {
      if (session.connectTimeoutTimer) {
        clearTimeout(session.connectTimeoutTimer);
        session.connectTimeoutTimer = null;
      }
      const now = new Date();
      const wasAwaitingQr = session.status === "qr";
      session.qr = null;
      session.connectedAt = null;
      const rawError = update.lastDisconnect?.error;
      const reason = disconnectedReason(rawError);
      const isPaired = isCredsPaired(state.creds);
      if (reason === 405) {
        invalidateCachedWhatsAppVersion();
      }
      const classified = classifyDisconnectReason(reason, rawError);
      if (wasAwaitingQr && !isPaired && reason === DisconnectReason.timedOut) {
        classified.reasonText = "QR Code expirado; clique em Conectar para gerar um novo código (408)";
      }
      session.status = classified.internalStatus;
      session.sessionState = classified.sessionState;
      session.disconnectedAt = session.disconnectedAt ?? now.getTime();
      session.disconnectReason = classified.reasonText;
      session.disconnectCode = classified.code;
      session.lastError = classified.reasonText;

      if (classified.isRevoked) {
        session.stopped = true;
        session.revoked = true;
        session.isPaired = false;
        const disconnectedDate = new Date(session.disconnectedAt);
        updateMemoryTelemetry(workspaceId, {
          sessionState: classified.sessionState,
          phone: session.phone,
          connectedAt: null,
          disconnectedAt: disconnectedDate,
          disconnectReason: classified.reasonText,
          disconnectCode: classified.code,
        });
        const cleanup = (async () => {
          await session.revokeCreds().catch(() => undefined);
          await clearWhatsAppAuth(workspaceId, {
            sessionState: classified.sessionState,
            disconnectedAt: disconnectedDate,
            disconnectReason: classified.reasonText,
            disconnectCode: classified.code,
          });
        })();
        finalizing.set(workspaceId, cleanup);
        void cleanup.catch((error) => {
          logger.error({ err: error, workspaceId }, "WhatsApp revoked session cleanup failed");
        }).finally(() => {
          if (finalizing.get(workspaceId) === cleanup) finalizing.delete(workspaceId);
        });
      } else {
        void persistConnectionTelemetry(workspaceId, {
          sessionState: classified.sessionState,
          phone: session.phone,
          connectedAt: null,
          disconnectedAt: new Date(session.disconnectedAt),
          disconnectReason: classified.reasonText,
          disconnectCode: classified.code,
        });
        const isReplaced = reason === DisconnectReason.connectionReplaced;
        const immediate = reason === DisconnectReason.restartRequired;
        if (immediate) {
          scheduleReconnect(workspaceId, session, true, 0);
        } else if (isPaired) {
          scheduleReconnect(workspaceId, session, false, isReplaced ? 25_000 : 0, {
            forceVersionRefresh: reason === 405,
          });
        } else if (reason === 405 && session.reconnectAttempt < 2) {
          // Force a live version refresh and retry briefly when an unpaired handshake gets 405.
          scheduleReconnect(workspaceId, session, false, 0, { forceVersionRefresh: true });
        } else if (reason !== DisconnectReason.timedOut && session.reconnectAttempt < 2) {
          scheduleReconnect(workspaceId, session, false, 0);
        } else {
          // Unpaired QR pairing timed out or exhausted retries; stop looping in the background.
          session.stopped = true;
        }
      }
      logger.warn(
        {
          workspaceId,
          reason,
          errMessage: rawError instanceof Error ? rawError.message : undefined,
          state: classified.sessionState,
          paired: isPaired,
          waVersion: resolvedVersion.version.join("."),
        },
        "WhatsApp disconnected",
      );
    }
  });
}

/**
 * Processes Baileys `messages.update` events (delivery ACK, read ACK, error)
 * and transitions outbound messages in `whatsapp_messages` forward monotonically.
 */
export async function processMessageStatusUpdates(workspaceId: string, updates: any[]): Promise<void> {
  for (const item of updates ?? []) {
    const waId: string | undefined = item?.key?.id;
    if (!waId || item?.key?.fromMe === false) continue;
    const st = item?.update?.status;
    if (typeof st !== "number") continue;
    const now = new Date();
    if (st === proto.WebMessageInfo.Status.READ || st === proto.WebMessageInfo.Status.PLAYED) {
      await db
        .update(whatsappMessagesTable)
        .set({
          status: "read",
          isRead: true,
          deliveredAt: sql`COALESCE(${whatsappMessagesTable.deliveredAt}, ${now})`,
          readAt: sql`COALESCE(${whatsappMessagesTable.readAt}, ${now})`,
          updatedAt: now,
        })
        .where(
          and(
            eq(whatsappMessagesTable.workspaceId, workspaceId),
            eq(whatsappMessagesTable.waMessageId, waId),
            eq(whatsappMessagesTable.direction, "outbound"),
            inArray(whatsappMessagesTable.status, ["processing", "sent", "delivered"]),
          ),
        );
    } else if (st === proto.WebMessageInfo.Status.DELIVERY_ACK) {
      await db
        .update(whatsappMessagesTable)
        .set({
          status: "delivered",
          deliveredAt: sql`COALESCE(${whatsappMessagesTable.deliveredAt}, ${now})`,
          updatedAt: now,
        })
        .where(
          and(
            eq(whatsappMessagesTable.workspaceId, workspaceId),
            eq(whatsappMessagesTable.waMessageId, waId),
            eq(whatsappMessagesTable.direction, "outbound"),
            inArray(whatsappMessagesTable.status, ["processing", "sent"]),
          ),
        );
    } else if (st === proto.WebMessageInfo.Status.ERROR) {
      await db
        .update(whatsappMessagesTable)
        .set({
          status: "failed",
          providerErrorCode: "WA_DELIVERY_ERROR",
          providerErrorMessage: "WhatsApp reportou erro de entrega para a mensagem",
          lastError: "WhatsApp reportou erro de entrega para a mensagem",
          failedAt: sql`COALESCE(${whatsappMessagesTable.failedAt}, ${now})`,
          updatedAt: now,
        })
        .where(
          and(
            eq(whatsappMessagesTable.workspaceId, workspaceId),
            eq(whatsappMessagesTable.waMessageId, waId),
            eq(whatsappMessagesTable.direction, "outbound"),
            inArray(whatsappMessagesTable.status, ["processing", "sent"]),
          ),
        );
    }
  }
}

export async function processMessageReceiptUpdates(workspaceId: string, receipts: any[]): Promise<void> {
  for (const item of receipts ?? []) {
    const waId: string | undefined = item?.key?.id;
    const receipt = item?.receipt;
    if (!waId || !receipt) continue;
    const now = new Date();
    const readTs = receipt.readTimestamp ?? receipt.playedTimestamp;
    const receiptTs = receipt.receiptTimestamp;
    if (readTs) {
      const readDate = new Date(Number(readTs) * 1000);
      const validReadDate = Number.isNaN(readDate.getTime()) ? now : readDate;
      await db
        .update(whatsappMessagesTable)
        .set({
          status: "read",
          isRead: true,
          deliveredAt: sql`COALESCE(${whatsappMessagesTable.deliveredAt}, ${validReadDate})`,
          readAt: sql`COALESCE(${whatsappMessagesTable.readAt}, ${validReadDate})`,
          updatedAt: now,
        })
        .where(
          and(
            eq(whatsappMessagesTable.workspaceId, workspaceId),
            eq(whatsappMessagesTable.waMessageId, waId),
            eq(whatsappMessagesTable.direction, "outbound"),
            inArray(whatsappMessagesTable.status, ["processing", "sent", "delivered"]),
          ),
        );
    } else if (receiptTs) {
      const deliveredDate = new Date(Number(receiptTs) * 1000);
      const validDeliveredDate = Number.isNaN(deliveredDate.getTime()) ? now : deliveredDate;
      await db
        .update(whatsappMessagesTable)
        .set({
          status: "delivered",
          deliveredAt: sql`COALESCE(${whatsappMessagesTable.deliveredAt}, ${validDeliveredDate})`,
          updatedAt: now,
        })
        .where(
          and(
            eq(whatsappMessagesTable.workspaceId, workspaceId),
            eq(whatsappMessagesTable.waMessageId, waId),
            eq(whatsappMessagesTable.direction, "outbound"),
            inArray(whatsappMessagesTable.status, ["processing", "sent"]),
          ),
        );
    }
  }
}

export function connectWhatsApp(workspaceId: string, options: ConnectWhatsAppOptions = {}): Promise<void> {
  const inFlight = connecting.get(workspaceId);
  if (inFlight) return inFlight;
  const promise = createSocket(workspaceId, options).finally(() => {
    if (connecting.get(workspaceId) === promise) connecting.delete(workspaceId);
  });
  connecting.set(workspaceId, promise);
  return promise;
}

/**
 * Waits briefly after initiating a connection so manual "Conectar" calls can return
 * an already-rendered QR Data URL (or connected/error state) on the very first response.
 */
export async function waitForWhatsAppConnectInitialState(
  workspaceId: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const session = sessions.get(workspaceId);
    if (session?.status === "connected") return;
    if (session?.status === "qr" && session.qr) return;
    if (session?.stopped && !connecting.has(workspaceId)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export async function disconnectWhatsApp(
  workspaceId: string,
  reason = "Desconexão manual solicitada pelo operador",
): Promise<void> {
  await connecting.get(workspaceId)?.catch(() => undefined);
  await finalizing.get(workspaceId)?.catch(() => undefined);
  const now = new Date();
  const session = sessions.get(workspaceId);
  const lastPhone = session?.phone ?? sessionTelemetry.get(workspaceId)?.phone ?? null;
  if (session) {
    session.stopped = true;
    session.revoked = true;
    session.isPaired = false;
    session.status = "disconnected";
    session.sessionState = "desconectado";
    session.connectedAt = null;
    session.disconnectedAt = now.getTime();
    session.disconnectReason = reason;
    session.disconnectCode = "manual_disconnect";
    if (session.reconnectTimer) clearTimeout(session.reconnectTimer);
    if (session.connectTimeoutTimer) clearTimeout(session.connectTimeoutTimer);
    sessions.delete(workspaceId);
    try {
      await Promise.race([
        session.socket.logout(),
        new Promise<void>((resolve) => setTimeout(resolve, 3000)),
      ]);
    } catch (error) {
      logger.warn({ err: error, workspaceId }, "WhatsApp logout request failed");
    }
    await session.socket.end(undefined).catch(() => undefined);
    await session.revokeCreds().catch((error) => {
      logger.error({ err: error, workspaceId }, "WhatsApp credential revoke drain failed");
    });
  }
  updateMemoryTelemetry(workspaceId, {
    sessionState: "desconectado",
    phone: lastPhone,
    connectedAt: null,
    disconnectedAt: now,
    disconnectReason: reason,
    disconnectCode: "manual_disconnect",
    lastActivityAt: now,
  });
  await clearWhatsAppAuth(workspaceId, {
    sessionState: "desconectado",
    disconnectedAt: now,
    disconnectReason: reason,
    disconnectCode: "manual_disconnect",
  });
}

export interface WhatsAppSessionSnapshot {
  conectado: boolean;
  numeroConectado: string | null;
  ultimoNumero: string | null;
  estadoSessao: WhatsAppSessionState;
  conectadoDesde: Date | null;
  ultimaAtividade: Date | null;
  desconectadoDesde: Date | null;
  motivoDesconexao: string | null;
  codigoDesconexao: string | null;
  paired: boolean;
  configured: boolean;
  reconnecting: boolean;
  qr: string | null;
}

export async function getWhatsAppSessionSnapshot(
  workspaceId: string,
  options: { autoConnect?: boolean } = {},
): Promise<WhatsAppSessionSnapshot> {
  const configured = isWhatsAppEncryptionConfigured();
  const stored = await readStoredWhatsAppCredsInfo(workspaceId);
  let persisted: typeof whatsappConnectionsTable.$inferSelect | null = null;
  try {
    const [row] = await db
      .select()
      .from(whatsappConnectionsTable)
      .where(eq(whatsappConnectionsTable.workspaceId, workspaceId))
      .limit(1);
    persisted = row ?? null;
  } catch {
    persisted = null;
  }

  let session = sessions.get(workspaceId);
  const mem = sessionTelemetry.get(workspaceId);

  const isActivelyConnectingOrConnected =
    session && !session.stopped && ["connecting", "qr", "connected"].includes(session.status);
  const hasScheduledReconnect = Boolean(session && !session.stopped && session.reconnectTimer);
  const isBlockedSession =
    session?.status === "logged_out" || session?.status === "banned" || session?.status === "restricted";

  if (
    options.autoConnect !== false &&
    configured &&
    stored.paired &&
    !isActivelyConnectingOrConnected &&
    !hasScheduledReconnect &&
    !isBlockedSession
  ) {
    if (!connecting.has(workspaceId) && !finalizing.has(workspaceId)) {
      void connectWhatsApp(workspaceId).catch((error) => {
        logger.error({ err: error, workspaceId }, "WhatsApp auto-connect from status check failed");
      });
    }
    session = sessions.get(workspaceId);
  }

  const connected = session?.status === "connected" && session.sessionState === "conectado";
  const reconnecting = Boolean(
    !connected &&
      configured &&
      stored.paired &&
      (session?.status === "connecting" || connecting.has(workspaceId) || session?.reconnectTimer != null),
  );

  let estadoSessao: WhatsAppSessionState;
  if (connected) {
    estadoSessao = "conectado";
  } else if (session && !session.stopped && session.status === "qr") {
    estadoSessao = "aguardando_qr";
  } else if (session?.sessionState && session.sessionState !== "conectado" && session.sessionState !== "aguardando_qr") {
    estadoSessao = session.sessionState;
  } else if (mem?.sessionState && mem.sessionState !== "conectado" && mem.sessionState !== "aguardando_qr") {
    estadoSessao = mem.sessionState;
  } else if (
    persisted?.sessionState &&
    ["desconectado", "sessao_expirada", "restrito", "banido"].includes(persisted.sessionState)
  ) {
    estadoSessao = persisted.sessionState as WhatsAppSessionState;
  } else {
    estadoSessao = "desconectado";
  }

  const lastKnownPhone = session?.phone ?? stored.phone ?? mem?.phone ?? persisted?.connectedPhone ?? null;
  const connectedAt = connected
    ? (session?.connectedAt ? new Date(session.connectedAt) : mem?.connectedAt ?? persisted?.connectedAt ?? null)
    : null;
  const disconnectedAt = connected
    ? null
    : (session?.disconnectedAt
        ? new Date(session.disconnectedAt)
        : mem?.disconnectedAt ?? persisted?.disconnectedAt ?? null);
  const disconnectReason = connected
    ? null
    : (session?.disconnectReason ??
        session?.lastError ??
        mem?.disconnectReason ??
        persisted?.disconnectReason ??
        (!stored.paired ? "Sessão WhatsApp não conectada" : "Sessão desconectada"));
  const disconnectCode = connected
    ? null
    : (session?.disconnectCode ?? mem?.disconnectCode ?? persisted?.disconnectCode ?? null);

  const activityCandidates = [
    session?.lastActivityAt ? new Date(session.lastActivityAt) : null,
    mem?.lastActivityAt ?? null,
    persisted?.lastActivityAt ?? null,
    connectedAt,
  ].filter((d): d is Date => Boolean(d));
  const ultimaAtividade =
    activityCandidates.length > 0
      ? new Date(Math.max(...activityCandidates.map((d) => d.getTime())))
      : null;

  return {
    conectado: connected,
    numeroConectado: connected ? lastKnownPhone : stored.paired ? lastKnownPhone : null,
    ultimoNumero: lastKnownPhone,
    estadoSessao,
    conectadoDesde: connectedAt,
    ultimaAtividade,
    desconectadoDesde: disconnectedAt,
    motivoDesconexao: disconnectReason,
    codigoDesconexao: disconnectCode,
    paired: stored.paired,
    configured,
    reconnecting,
    qr: session?.qr ?? null,
  };
}

export function resolveEffectiveConnectionStatus(params: {
  connected: boolean;
  sessionState: WhatsAppSessionState;
  reconnecting: boolean;
  configured: boolean;
  activeSessionStatus?: SessionStatus | null;
  activeSessionStopped?: boolean;
  isConnectingInFlight?: boolean;
}): "connecting" | "qr" | "connected" | "disconnected" {
  if (params.connected) return "connected";
  if (params.sessionState === "aguardando_qr" || (!params.activeSessionStopped && params.activeSessionStatus === "qr")) {
    return "qr";
  }
  const activePairingHandshake = Boolean(
    params.configured &&
      ((!params.activeSessionStopped && params.activeSessionStatus === "connecting") || params.isConnectingInFlight),
  );
  if (params.reconnecting || activePairingHandshake) return "connecting";
  return "disconnected";
}

export async function getWhatsAppStatus(workspaceId: string): Promise<{
  status: "connecting" | "qr" | "connected" | "disconnected";
  connected: boolean;
  configured: boolean;
  paired: boolean;
  qr: string | null;
  phone: string | null;
  connectedAt: string | null;
  lastError: string | null;
  sessionState: WhatsAppSessionState;
  disconnectedAt: string | null;
  disconnectReason: string | null;
  lastActivityAt: string | null;
}> {
  const snap = await getWhatsAppSessionSnapshot(workspaceId, { autoConnect: true });
  const activeSession = sessions.get(workspaceId);
  const effectiveStatus = resolveEffectiveConnectionStatus({
    connected: snap.conectado,
    sessionState: snap.estadoSessao,
    reconnecting: snap.reconnecting,
    configured: snap.configured,
    activeSessionStatus: activeSession?.status ?? null,
    activeSessionStopped: activeSession?.stopped ?? false,
    isConnectingInFlight: connecting.has(workspaceId),
  });

  return {
    status: effectiveStatus,
    connected: snap.conectado,
    configured: snap.configured,
    paired: snap.paired,
    qr: snap.qr,
    phone: snap.numeroConectado ?? snap.ultimoNumero,
    connectedAt: snap.conectadoDesde ? snap.conectadoDesde.toISOString() : null,
    lastError:
      snap.conectado || effectiveStatus === "qr" || effectiveStatus === "connecting"
        ? null
        : snap.motivoDesconexao,
    sessionState: snap.estadoSessao,
    disconnectedAt: snap.desconectadoDesde ? snap.desconectadoDesde.toISOString() : null,
    disconnectReason: snap.motivoDesconexao,
    lastActivityAt: snap.ultimaAtividade ? snap.ultimaAtividade.toISOString() : null,
  };
}

function connectedSession(workspaceId: string): Session {
  const session = sessions.get(workspaceId);
  if (!session || session.status !== "connected") {
    const state = session?.sessionState ?? sessionTelemetry.get(workspaceId)?.sessionState ?? "desconectado";
    if (state === "sessao_expirada") {
      throw new WhatsAppProviderError(
        "WHATSAPP_SESSION_EXPIRED",
        session?.disconnectReason ?? "Sessão WhatsApp expirada; necessário novo pareamento",
        { retryable: false, isDisconnected: true },
      );
    }
    if (state === "restrito" || state === "banido") {
      throw new WhatsAppProviderError(
        "WHATSAPP_RESTRICTED",
        session?.disconnectReason ?? "Conta WhatsApp restrita ou banida",
        { retryable: false, isDisconnected: true },
      );
    }
    throw new WhatsAppProviderError("WHATSAPP_DISCONNECTED", "WhatsApp não conectado", {
      retryable: true,
      isDisconnected: true,
    });
  }
  return session;
}

async function ensureConnectedSession(workspaceId: string, timeoutMs = 12_000): Promise<Session> {
  const current = sessions.get(workspaceId);
  if (current?.status === "connected" && current.sessionState === "conectado") return current;

  if (current?.status === "logged_out" || current?.status === "banned" || current?.status === "restricted") {
    return connectedSession(workspaceId);
  }

  const stored = await readStoredWhatsAppCredsInfo(workspaceId);
  if (!stored.paired && current?.status !== "connecting") {
    throw new WhatsAppProviderError("WHATSAPP_DISCONNECTED", "WhatsApp não conectado", {
      retryable: false,
      isDisconnected: true,
    });
  }

  if (!connecting.has(workspaceId) && current?.status !== "connecting") {
    void connectWhatsApp(workspaceId).catch((err) => {
      logger.warn({ err, workspaceId }, "WhatsApp on-demand auto-connect failed");
    });
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const s = sessions.get(workspaceId);
    if (s?.status === "connected" && s.sessionState === "conectado") return s;
    if (s?.status === "logged_out" || s?.status === "qr" || s?.status === "banned" || s?.status === "restricted") break;
    await new Promise((r) => setTimeout(r, 250));
  }

  return connectedSession(workspaceId);
}

function stableMessageId(messageId: string): string {
  return messageId.replace(/-/g, "").toUpperCase();
}

export async function sendWhatsAppText(workspaceId: string, recipient: string, body: string, messageId: string): Promise<string | null> {
  const session = await ensureConnectedSession(workspaceId);
  const phone = normalizeWhatsAppPhone(recipient);
  if (!phone) {
    throw new WhatsAppProviderError("INVALID_PHONE_NUMBER", "Telefone de destino inválido", {
      retryable: false,
      statusCode: 400,
    });
  }
  const target = await resolveDestinationJid(session, phone);
  const id = stableMessageId(messageId);
  rememberSystemSentId(id);
  const result = await withTimeout(
    session.socket.sendMessage(target, { text: body }, { messageId: id }),
    25_000,
    "sendMessage",
  );
  rememberSystemSentId(result?.key?.id);
  touchSessionActivity(workspaceId, session);
  return result?.key?.id ?? null;
}

/** Confirma se o número tem WhatsApp e devolve o JID real (trata o 9º dígito brasileiro). */
export async function checkWhatsAppNumber(workspaceId: string, recipient: string): Promise<{
  phone: string;
  exists: boolean;
  jid: string | null;
}> {
  const session = await ensureConnectedSession(workspaceId);
  const phone = normalizeWhatsAppPhone(recipient);
  if (!phone) throw new Error("Telefone de destino inválido");
  const [result] = (await withTimeout(session.socket.onWhatsApp(phone), 10_000, "onWhatsApp")) ?? [];
  if (result?.exists && result.jid) {
    return { phone, exists: true, jid: result.jid };
  }
  if (phone.startsWith("55") && phone.length === 13) {
    const without9 = `55${phone.slice(2, 4)}${phone.slice(5)}`;
    const [alt] = (await withTimeout(session.socket.onWhatsApp(without9), 10_000, "onWhatsApp").catch(() => [])) ?? [];
    if (alt?.exists && alt.jid) return { phone, exists: true, jid: alt.jid };
  }
  if (phone.startsWith("55") && phone.length === 12) {
    const with9 = `55${phone.slice(2, 4)}9${phone.slice(4)}`;
    const [alt] = (await withTimeout(session.socket.onWhatsApp(with9), 10_000, "onWhatsApp").catch(() => [])) ?? [];
    if (alt?.exists && alt.jid) return { phone, exists: true, jid: alt.jid };
  }
  return { phone, exists: false, jid: null };
}

export interface PixAttachment {
  /** Pix Copia e Cola (BR Code). */
  code: string;
  /** Chave no formato aceito pelo BR Code (celular com +55). */
  key: string;
  /** CPF | CNPJ | EMAIL | PHONE | EVP */
  keyType: string;
  merchantName: string;
  amountCents: number;
  reference: string;
  description: string;
}

export interface OutboundMessage {
  text: string;
  footer?: string;
  /** Texto usado quando o botão nativo falha ou o modo é "texto". */
  fallbackText?: string;
  pix?: PixAttachment;
  pixMode?: "native" | "text";
}

export interface SendOutcome {
  waMessageId: string | null;
  /** plain = só texto; native = botão de Pix; text_with_code = texto + código Copia e Cola. */
  mode: "plain" | "native" | "text_with_code";
  fallbackReason?: string;
}

function withFooter(text: string, footer?: string): string {
  return footer ? `${text}\n\n_${footer}_` : text;
}

async function sendNativePix(
  session: Session,
  jid: string,
  pix: Pick<PixAttachment, "key" | "keyType" | "merchantName">,
): Promise<string | null> {
  const payload = buildNativePixButtonPayload({
    key: pix.key,
    keyType: pix.keyType,
    merchantName: pix.merchantName,
  });

  const userJid = (session.socket as { authState?: { creds?: { me?: { id?: string } } } })?.authState?.creds?.me?.id || session.socket.user?.id;
  if (!userJid) throw new Error("Sessão sem usuário");

  const generatedId = generateMessageIDV2(userJid);
  const fullMsg = generateWAMessageFromContent(
    jid,
    {
      messageContextInfo: {
        deviceListMetadata: {},
        deviceListMetadataVersion: 2,
        messageSecret: randomBytes(32),
      },
      interactiveMessage: payload.interactiveMessage,
    },
    {
      userJid,
      messageId: generatedId,
      timestamp: new Date(),
    },
  );

  const relayId = fullMsg.key.id ?? generatedId;
  rememberSystemSentId(relayId);

  logger.info(
    {
      jid,
      keyType: payload.keyType,
      msgId: relayId,
      ref: payload.referenceId,
    },
    "Sending native WhatsApp Pix button",
  );

  await withTimeout(
    session.socket.relayMessage(jid, fullMsg.message!, {
      messageId: relayId,
      additionalNodes: payload.additionalNodes,
    }),
    20_000,
    "relayNativePix",
  );
  rememberSystemSentId(relayId);
  return relayId;
}

/**
 * Envia exclusivamente o cartão nativo "Copiar chave Pix" do WhatsApp
 * (`payment_info` / `pix_static_code` com `ORDER_WITHOUT_AMOUNT`, sem `flow_type: "NATIVE"`).
 */
export async function sendWhatsAppPixButton(
  workspaceId: string,
  recipient: string,
  pix: Pick<PixAttachment, "key" | "keyType" | "merchantName">,
  jid?: string | null,
): Promise<string | null> {
  const session = await ensureConnectedSession(workspaceId);
  const phone = normalizeWhatsAppPhone(recipient);
  if (!phone) {
    throw new WhatsAppProviderError("INVALID_PHONE_NUMBER", "Telefone de destino inválido", {
      retryable: false,
      statusCode: 400,
    });
  }
  const target = jid ?? (await resolveDestinationJid(session, phone));
  const relayId = await sendNativePix(session, target, pix);
  touchSessionActivity(workspaceId, session);
  return relayId;
}

/**
 * Envia uma mensagem completa. Com Pix:
 *  - envia o texto principal da cobrança (com a chave Pix);
 *  - quando pixMode === "native", aguarda 600ms e envia o botão nativo "Copiar chave Pix" do WhatsApp;
 *    se o botão nativo falhar, faz fallback automático para o código Pix Copia e Cola;
 *  - quando pixMode === "text", envia a mensagem limpa com o código Pix Copia e Cola logo em seguida.
 * Após o envio confirmado do texto principal, falhas nos anexos Pix secundários NÃO
 * relançam erro para evitar reenvio duplicado da cobrança inteira.
 */
export async function sendWhatsAppMessage(
  workspaceId: string,
  recipient: string,
  message: OutboundMessage,
  messageId: string,
  jid?: string | null,
): Promise<SendOutcome> {
  const session = await ensureConnectedSession(workspaceId);
  const phone = normalizeWhatsAppPhone(recipient);
  if (!phone) {
    throw new WhatsAppProviderError("INVALID_PHONE_NUMBER", "Telefone de destino inválido", {
      retryable: false,
      statusCode: 400,
    });
  }
  const target = jid ?? (await resolveDestinationJid(session, phone));
  const id = stableMessageId(messageId);

  const text = withFooter(message.text, message.footer);
  rememberSystemSentId(id);
  const sent = await withTimeout(
    session.socket.sendMessage(target, { text }, { messageId: id }),
    25_000,
    "sendMessage",
  );
  const primaryWaId = sent?.key?.id ?? id;
  rememberSystemSentId(primaryWaId);
  touchSessionActivity(workspaceId, session);

  if (!message.pix) {
    return { waMessageId: primaryWaId, mode: "plain" };
  }

  let fallbackReason: string | undefined;
  let nativeSent = false;
  if (message.pix.key && message.pixMode === "native") {
    try {
      await new Promise((resolve) => setTimeout(resolve, 600));
      const relayId = await sendNativePix(session, target, message.pix);
      rememberSystemSentId(relayId);
      touchSessionActivity(workspaceId, session);
      nativeSent = true;
    } catch (error) {
      fallbackReason = error instanceof Error ? error.message : "Falha no botão de Pix";
      logger.warn({ workspaceId, reason: fallbackReason }, "WhatsApp native Pix button failed; falling back to Copia e Cola code");
    }
  }

  if (!nativeSent && message.pix.code) {
    try {
      if (message.pixMode !== "native") {
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
      const codeId = `${id.slice(0, 28)}C0DE`;
      rememberSystemSentId(codeId);
      const codeSent = await withTimeout(
        session.socket.sendMessage(target, { text: message.pix.code }, { messageId: codeId }),
        20_000,
        "sendPixCode",
      );
      rememberSystemSentId(codeSent?.key?.id);
    } catch (error) {
      const codeErr = error instanceof Error ? error.message : "Falha no código Pix Copia e Cola";
      fallbackReason = fallbackReason ? `${fallbackReason}; ${codeErr}` : codeErr;
      logger.warn({ workspaceId, reason: codeErr }, "WhatsApp Copia e Cola follow-up failed after primary message sent");
    }
  }

  return {
    waMessageId: primaryWaId,
    mode: nativeSent ? "native" : "text_with_code",
    fallbackReason,
  };
}

export async function restoreWhatsAppSessions(): Promise<void> {
  if (!isWhatsAppEncryptionConfigured()) {
    logger.warn("WHATSAPP_SESSION_KEY missing; WhatsApp integration disabled");
    return;
  }
  const rows = await db.select({ workspaceId: whatsappConnectionsTable.workspaceId })
    .from(whatsappConnectionsTable)
    .where(isNotNull(whatsappConnectionsTable.credsCiphertext));
  for (const row of rows) {
    const existing = sessions.get(row.workspaceId);
    const isActive = existing && !existing.stopped && ["connecting", "qr", "connected"].includes(existing.status);
    const hasScheduledReconnect = Boolean(existing && !existing.stopped && existing.reconnectTimer);
    if (isActive || hasScheduledReconnect || connecting.has(row.workspaceId) || finalizing.has(row.workspaceId)) {
      continue;
    }
    const stored = await readStoredWhatsAppCredsInfo(row.workspaceId);
    if (!stored.paired) continue;
    void connectWhatsApp(row.workspaceId).catch((error) => {
      logger.error({ err: error, workspaceId: row.workspaceId }, "WhatsApp session restore failed");
    });
  }
}

export async function stopWhatsAppSessions(): Promise<void> {
  const pending: Promise<unknown>[] = [];
  for (const session of sessions.values()) {
    session.stopped = true;
    if (session.reconnectTimer) clearTimeout(session.reconnectTimer);
    if (session.connectTimeoutTimer) clearTimeout(session.connectTimeoutTimer);
    pending.push(
      session.socket
        .end(undefined)
        .catch(() => undefined)
        .then(() =>
          shouldFlushSessionCreds(session)
            ? session.flushCreds().catch(() => undefined)
            : session.revokeCreds().catch(() => undefined),
        ),
    );
  }
  sessions.clear();
  await Promise.all(pending);
}

export async function sendManualTextMessage(
  workspaceId: string,
  recipient: string,
  text: string,
  options?: { clientId?: string | null; transactionId?: string | null; senderName?: string }
): Promise<typeof whatsappMessagesTable.$inferSelect> {
  const session = await ensureConnectedSession(workspaceId);
  const phone = normalizeWhatsAppPhone(recipient);
  if (!phone) throw new Error("Telefone de destino inválido");
  const canonicalRecipient = canonicalBrazilianPhone(phone) || phone;

  const messageId = randomUUID();
  const id = stableMessageId(messageId);
  const target = await resolveDestinationJid(session, phone);

  rememberSystemSentId(id);
  const sent = await withTimeout(
    session.socket.sendMessage(target, { text }, { messageId: id }),
    25_000,
    "sendManualText",
  );
  const waMessageId = sent?.key?.id ?? id;
  rememberSystemSentId(waMessageId);
  touchSessionActivity(workspaceId, session);

  const dedupeKey = `outbound:${workspaceId}:${waMessageId}`;

  const [created] = await db.insert(whatsappMessagesTable).values({
    id: messageId,
    workspaceId,
    clientId: options?.clientId ?? null,
    transactionId: options?.transactionId ?? null,
    dedupeKey,
    kind: "manual_chat",
    channel: "whatsapp",
    recipient: canonicalRecipient,
    senderPhone: session.phone ?? null,
    senderName: options?.senderName ?? "Nexus",
    direction: "outbound",
    body: text,
    status: "sent",
    attempts: 1,
    isRead: true,
    sentAt: new Date(),
    waMessageId,
  }).onConflictDoNothing().returning();

  void pauseLeadCadenceOnInteraction(workspaceId, phone, "operator_manual_chat").catch(() => undefined);

  if (!created) {
    const [existing] = await db.select().from(whatsappMessagesTable)
      .where(and(eq(whatsappMessagesTable.workspaceId, workspaceId), eq(whatsappMessagesTable.waMessageId, waMessageId)))
      .limit(1);
    if (existing) return existing;
  }

  return created;
}

export async function sendManualMediaMessage(
  workspaceId: string,
  recipient: string,
  media: {
    buffer: Buffer;
    mimetype: string;
    filename?: string;
    caption?: string;
    mediaType: "image" | "audio" | "video" | "document";
  },
  options?: { clientId?: string | null; transactionId?: string | null; senderName?: string }
): Promise<typeof whatsappMessagesTable.$inferSelect> {
  const session = await ensureConnectedSession(workspaceId);
  const phone = normalizeWhatsAppPhone(recipient);
  if (!phone) throw new Error("Telefone de destino inválido");

  const messageId = randomUUID();
  const id = stableMessageId(messageId);
  const target = await resolveDestinationJid(session, phone);

  // Save to public/uploads/whatsapp-media/${workspaceId}
  const uploadDir = path.join(process.cwd(), "public", "uploads", "whatsapp-media", workspaceId);
  await fs.mkdir(uploadDir, { recursive: true });

  let ext = "bin";
  if (media.mediaType === "image") {
    ext = media.mimetype.includes("png") ? "png" : (media.mimetype.includes("webp") ? "webp" : "jpg");
  } else if (media.mediaType === "audio") {
    ext = media.mimetype.includes("mp4") ? "m4a" : "ogg";
  } else if (media.mediaType === "video") {
    ext = "mp4";
  } else if (media.mediaType === "document") {
    if (media.filename && media.filename.includes(".")) {
      ext = media.filename.split(".").pop() || "bin";
    } else if (media.mimetype.includes("pdf")) {
      ext = "pdf";
    }
  }

  const diskFilename = `${id}.${ext}`;
  const diskPath = path.join(uploadDir, diskFilename);
  await fs.writeFile(diskPath, media.buffer);
  const mediaUrl = `/uploads/whatsapp-media/${workspaceId}/${diskFilename}`;

  let sent: any;
  rememberSystemSentId(id);
  if (media.mediaType === "image") {
    sent = await withTimeout(
      session.socket.sendMessage(target, {
        image: media.buffer,
        caption: media.caption || undefined,
        mimetype: media.mimetype,
      }, { messageId: id }),
      35_000,
      "sendManualImage",
    );
  } else if (media.mediaType === "audio") {
    sent = await withTimeout(
      session.socket.sendMessage(target, {
        audio: media.buffer,
        mimetype: media.mimetype || "audio/mp4",
        ptt: true,
      }, { messageId: id }),
      35_000,
      "sendManualAudio",
    );
  } else if (media.mediaType === "video") {
    sent = await withTimeout(
      session.socket.sendMessage(target, {
        video: media.buffer,
        caption: media.caption || undefined,
        mimetype: media.mimetype || "video/mp4",
      }, { messageId: id }),
      45_000,
      "sendManualVideo",
    );
  } else {
    sent = await withTimeout(
      session.socket.sendMessage(target, {
        document: media.buffer,
        mimetype: media.mimetype,
        fileName: media.filename || "documento.pdf",
        caption: media.caption || undefined,
      }, { messageId: id }),
      35_000,
      "sendManualDocument",
    );
  }

  const waMessageId = sent?.key?.id ?? id;
  rememberSystemSentId(waMessageId);
  touchSessionActivity(workspaceId, session);
  const dedupeKey = `outbound:${workspaceId}:${waMessageId}`;

  let body = media.caption || "";
  if (!body) {
    if (media.mediaType === "image") body = "[Imagem / Foto]";
    else if (media.mediaType === "audio") body = "[Mensagem de Áudio]";
    else if (media.mediaType === "video") body = "[Vídeo]";
    else body = `[Documento: ${media.filename || "arquivo"}]`;
  }

  const [created] = await db.insert(whatsappMessagesTable).values({
    id: messageId,
    workspaceId,
    clientId: options?.clientId ?? null,
    transactionId: options?.transactionId ?? null,
    dedupeKey,
    kind: "manual_chat",
    channel: "whatsapp",
    recipient: canonicalBrazilianPhone(phone) || phone,
    senderPhone: session.phone ?? null,
    senderName: options?.senderName ?? "Operador (Celular)",
    direction: "outbound",
    body,
    mediaType: media.mediaType,
    mediaUrl,
    mediaMimeType: media.mimetype,
    mediaFilename: media.filename || diskFilename,
    mediaSize: media.buffer.length,
    status: "sent",
    attempts: 1,
    isRead: true,
    sentAt: new Date(),
    waMessageId,
  }).onConflictDoNothing().returning();

  void pauseLeadCadenceOnInteraction(workspaceId, phone, "operator_manual_chat").catch(() => undefined);

  if (!created) {
    const [existing] = await db.select().from(whatsappMessagesTable)
      .where(and(eq(whatsappMessagesTable.workspaceId, workspaceId), eq(whatsappMessagesTable.waMessageId, waMessageId)))
      .limit(1);
    if (existing) return existing;
  }

  return created!;
}

