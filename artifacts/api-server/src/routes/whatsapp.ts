import { Router, type IRouter } from "express";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import multer from "multer";
import {
  db,
  pool,
  clientsTable,
  demoLeadsTable,
  financialAccountsTable,
  financialTransactionsTable,
  usersTable,
  workspaceMembersTable,
  whatsappContactsTable,
  whatsappMessagesTable,
  whatsappSettingsTable,
} from "@workspace/db";
import { and, asc, desc, eq, ilike, inArray, notInArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import { requireAuth, requireRole, requireWorkspace, type AuthenticatedRequest } from "../middlewares/auth";
import {
  INTERNAL_PARTNER_ALERT_KINDS,
  enqueueManualBilling,
  enqueuePaymentReceipt,
  getBillingSchedulerTelemetry,
  requeueMessage,
  triggerImmediateWorker,
} from "../services/whatsapp-automation";
import { ensureDemoLeadsSchema } from "../services/lead-cadence";
import { callName, composeDirectPixMessage, composePreview, composeReceipt, storedBody } from "../services/whatsapp-compose";
import {
  canonicalBrazilianPhone,
  checkWhatsAppNumber,
  classifyWhatsAppProviderError,
  connectWhatsApp,
  disconnectWhatsApp,
  getWhatsAppStatus,
  normalizeWhatsAppPhone,
  normalizeWhatsAppPhoneList,
  phonesMatch,
  sendManualTextMessage,
  sendManualMediaMessage,
  sendWhatsAppMessage,
  waitForWhatsAppConnectInitialState,
} from "../services/whatsapp-session";
import {
  diagnoseBillingRule,
  getDetailedWhatsAppStatus,
  listBillingMessages,
} from "../services/whatsapp-billing-monitor";
import { sendTestMessage, TestSendError } from "../services/whatsapp-test";
import {
  MAX_TEMPLATE_LENGTH,
  TEMPLATE_KINDS,
  TEMPLATE_META,
  isTemplateKind,
  unknownVariables,
  type TemplateKind,
} from "../services/whatsapp-templates";
import {
  detectPixKeyType,
  formatPixKeyDisplay,
  generatePixPayload,
  normalizePixKey,
  PIX_KEY_TYPE_LABEL,
  PIX_KEY_TYPE_WHATSAPP,
  type PixKeyType,
} from "../lib/pix";
import { logger } from "../lib/logger";

const router: IRouter = Router();

const mediaUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 64 * 1024 * 1024 }, // 64MB max
});

// Auto-ensure WhatsApp media & demo cadence columns exist in PostgreSQL using raw pool query
void pool.query(`
  ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS media_type TEXT;
  ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS media_url TEXT;
  ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS media_mime_type TEXT;
  ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS media_filename TEXT;
  ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS media_size INTEGER;
  ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS media_duration INTEGER;
  ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS demo_lead_id UUID;
  ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS cadence_step INTEGER;
  ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS billing_dedupe_key TEXT;
  ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS related_transaction_ids JSONB;
  ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS template_model TEXT;
  ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS channel TEXT NOT NULL DEFAULT 'whatsapp';
  ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS origin TEXT;
  ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS block_reason TEXT;
  ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS max_attempts INTEGER NOT NULL DEFAULT 5;
  ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMP;
  ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS read_at TIMESTAMP;
  ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS failed_at TIMESTAMP;
  ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMP;
  ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS provider_error_code TEXT;
  ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS provider_error_message TEXT;
  ALTER TABLE whatsapp_connections ADD COLUMN IF NOT EXISTS session_state TEXT NOT NULL DEFAULT 'desconectado';
  ALTER TABLE whatsapp_connections ADD COLUMN IF NOT EXISTS connected_phone TEXT;
  ALTER TABLE whatsapp_connections ADD COLUMN IF NOT EXISTS connected_at TIMESTAMP;
  ALTER TABLE whatsapp_connections ADD COLUMN IF NOT EXISTS disconnected_at TIMESTAMP;
  ALTER TABLE whatsapp_connections ADD COLUMN IF NOT EXISTS disconnect_reason TEXT;
  ALTER TABLE whatsapp_connections ADD COLUMN IF NOT EXISTS disconnect_code TEXT;
  ALTER TABLE whatsapp_connections ADD COLUMN IF NOT EXISTS last_activity_at TIMESTAMP;
  ALTER TABLE whatsapp_settings ADD COLUMN IF NOT EXISTS confirm_before_client_message BOOLEAN NOT NULL DEFAULT true;
  ALTER TABLE whatsapp_settings ADD COLUMN IF NOT EXISTS send_on_weekends BOOLEAN NOT NULL DEFAULT true;
  ALTER TABLE whatsapp_settings ADD COLUMN IF NOT EXISTS consolidate_same_day_billing BOOLEAN NOT NULL DEFAULT true;
  CREATE INDEX IF NOT EXISTS idx_whatsapp_messages_media_type ON whatsapp_messages (media_type);
`).catch((err) => logger.warn({ err: err?.message }, "WhatsApp media columns migration check warning"));
const ADMIN_ROLES = ["owner", "admin", "ceo", "cto", "cmo", "member"];
router.use(requireAuth, requireWorkspace, requireRole(ADMIN_ROLES));

const PIX_KEY_TYPES = ["auto", "cpf", "cnpj", "phone", "email", "random"] as const;

const settingsInput = z.object({
  autoBillingEnabled: z.boolean().optional(),
  daysBeforeDue: z.number().int().min(0).max(30).optional(),
  sendOnDueDate: z.boolean().optional(),
  daysAfterDue: z.number().int().min(0).max(30).optional(),
  dailySendHour: z.number().int().min(0).max(23).optional(),
  sendOnWeekends: z.boolean().optional(),
  consolidateSameDayBilling: z.boolean().optional(),
  pixKey: z.string().trim().max(200).nullable().optional(),
  pixKeyType: z.enum(PIX_KEY_TYPES).optional(),
  pixMerchantName: z.string().trim().max(80).nullable().optional(),
  pixMerchantCity: z.string().trim().max(15).nullable().optional(),
  pixDeliveryMode: z.enum(["text", "native"]).optional(),
  withdrawalAlertsEnabled: z.boolean().optional(),
  expenseAlertsEnabled: z.boolean().optional(),
  movementAlertsEnabled: z.boolean().optional(),
  clientMessagePushEnabled: z.boolean().optional(),
  paymentAlertsEnabled: z.boolean().optional(),
  receiptEnabled: z.boolean().optional(),
  confirmBeforeClientMessage: z.boolean().optional(),
  optOutHintEnabled: z.boolean().optional(),
  dailyMessageLimit: z.number().int().min(1).max(500).optional(),
  assistantName: z.string().trim().min(1).max(30).optional(),
  companyName: z.string().trim().min(1).max(40).optional(),
  // null or blank restores the default text for that message.
  templates: z.record(z.string(), z.string().max(MAX_TEMPLATE_LENGTH).nullable()).optional(),
}).strict();

type SettingsRow = typeof whatsappSettingsTable.$inferSelect;

const defaultSettings = {
  autoBillingEnabled: false,
  daysBeforeDue: 3,
  sendOnDueDate: true,
  daysAfterDue: 3,
  dailySendHour: 10,
  sendOnWeekends: true,
  consolidateSameDayBilling: true,
  pixKey: "",
  pixKeyType: "auto" as (typeof PIX_KEY_TYPES)[number],
  pixMerchantName: "",
  pixMerchantCity: "",
  pixDeliveryMode: "native" as "text" | "native",
  withdrawalAlertsEnabled: false,
  expenseAlertsEnabled: true,
  movementAlertsEnabled: true,
  clientMessagePushEnabled: true,
  paymentAlertsEnabled: false,
  receiptEnabled: true,
  confirmBeforeClientMessage: true,
  optOutHintEnabled: true,
  dailyMessageLimit: 100,
  assistantName: "Nexus",
  companyName: "Teltech",
  templates: {} as Record<string, string>,
};

function publicSettings(row?: SettingsRow) {
  const pixKey = row?.pixKey ?? defaultSettings.pixKey;
  const pixKeyType = (row?.pixKeyType ?? defaultSettings.pixKeyType) as (typeof PIX_KEY_TYPES)[number];
  const detected = pixKey ? normalizePixKey(pixKey, pixKeyType) : null;
  return {
    autoBillingEnabled: row?.autoBillingEnabled ?? defaultSettings.autoBillingEnabled,
    daysBeforeDue: row?.daysBeforeDue ?? defaultSettings.daysBeforeDue,
    sendOnDueDate: row?.sendOnDueDate ?? defaultSettings.sendOnDueDate,
    daysAfterDue: row?.daysAfterDue ?? defaultSettings.daysAfterDue,
    dailySendHour: row?.dailySendHour ?? defaultSettings.dailySendHour,
    sendOnWeekends: row?.sendOnWeekends ?? defaultSettings.sendOnWeekends,
    consolidateSameDayBilling: row?.consolidateSameDayBilling ?? defaultSettings.consolidateSameDayBilling,
    pixKey,
    pixKeyType,
    pixMerchantName: row?.pixMerchantName ?? defaultSettings.pixMerchantName,
    pixMerchantCity: row?.pixMerchantCity ?? defaultSettings.pixMerchantCity,
    pixDeliveryMode: (row?.pixDeliveryMode ?? defaultSettings.pixDeliveryMode) as "text" | "native",
    withdrawalAlertsEnabled: row?.withdrawalAlertsEnabled ?? defaultSettings.withdrawalAlertsEnabled,
    expenseAlertsEnabled: row?.expenseAlertsEnabled ?? defaultSettings.expenseAlertsEnabled,
    movementAlertsEnabled: row?.movementAlertsEnabled ?? defaultSettings.movementAlertsEnabled,
    clientMessagePushEnabled: row?.clientMessagePushEnabled ?? defaultSettings.clientMessagePushEnabled,
    paymentAlertsEnabled: row?.paymentAlertsEnabled ?? defaultSettings.paymentAlertsEnabled,
    receiptEnabled: row?.receiptEnabled ?? defaultSettings.receiptEnabled,
    confirmBeforeClientMessage: row?.confirmBeforeClientMessage ?? defaultSettings.confirmBeforeClientMessage,
    optOutHintEnabled: row?.optOutHintEnabled ?? defaultSettings.optOutHintEnabled,
    dailyMessageLimit: row?.dailyMessageLimit ?? defaultSettings.dailyMessageLimit,
    assistantName: row?.assistantName ?? defaultSettings.assistantName,
    companyName: row?.companyName ?? defaultSettings.companyName,
    templates: row?.templates ?? defaultSettings.templates,
    pixKeyResolved: detected ? { type: detected.type, label: PIX_KEY_TYPE_LABEL[detected.type], key: detected.key } : null,
  };
}

function workspaceId(req: unknown): string {
  return (req as AuthenticatedRequest).user.workspaceId!;
}

async function readSettings(wsId: string): Promise<SettingsRow | undefined> {
  const [stored] = await db.select().from(whatsappSettingsTable)
    .where(eq(whatsappSettingsTable.workspaceId, wsId)).limit(1);
  return stored;
}

/**
 * Numbers saved in the old comma-separated field become contacts the first
 * time the contact list is opened, so the user only has to give them a name.
 */
async function migrateLegacyContacts(wsId: string): Promise<void> {
  const existing = await db.select({ id: whatsappContactsTable.id }).from(whatsappContactsTable)
    .where(eq(whatsappContactsTable.workspaceId, wsId)).limit(1);
  if (existing.length) return;
  const settings = await readSettings(wsId);
  const phones = normalizeWhatsAppPhoneList(settings?.internalAlertPhone)?.split(", ") ?? [];
  if (!phones.length) return;
  await db.insert(whatsappContactsTable).values(phones.map((phone) => ({
    workspaceId: wsId,
    name: `Contato interno (final ${phone.slice(-4)})`,
    phone,
    notifyWithdrawals: true,
    notifyPayments: false,
  }))).onConflictDoNothing();
  await db.update(whatsappSettingsTable).set({ internalAlertPhone: null })
    .where(eq(whatsappSettingsTable.workspaceId, wsId));
}

router.get("/status", async (req, res) => {
  try {
    res.json(await getWhatsAppStatus(workspaceId(req)));
  } catch (error) {
    logger.error({ err: error }, "WhatsApp status failed");
    res.status(500).json({ error: "Não foi possível consultar a conexão" });
  }
});

router.post("/connect", async (req, res) => {
  const wsId = workspaceId(req);
  try {
    await connectWhatsApp(wsId, { manual: true });
    await waitForWhatsAppConnectInitialState(wsId, 5_000);
    res.json(await getWhatsAppStatus(wsId));
  } catch (error) {
    logger.error({ err: error, workspaceId: wsId }, "WhatsApp connect failed");
    const message = error instanceof Error ? error.message : "Falha ao conectar WhatsApp";
    res.status(message.includes("WHATSAPP_SESSION_KEY") ? 503 : 500).json({ error: message });
  }
});

router.post("/disconnect", async (req, res) => {
  const wsId = workspaceId(req);
  try {
    const reason =
      typeof req.body?.reason === "string" && req.body.reason.trim()
        ? req.body.reason.trim()
        : "Desconexão manual pela interface";
    await disconnectWhatsApp(wsId, reason);
    res.json(await getWhatsAppStatus(wsId));
  } catch (error) {
    logger.error({ err: error, workspaceId: wsId }, "WhatsApp disconnect failed");
    res.status(500).json({ error: "Não foi possível desconectar o WhatsApp" });
  }
});

router.get("/settings", async (req, res) => {
  const wsId = workspaceId(req);
  try {
    res.json({ settings: publicSettings(await readSettings(wsId)) });
  } catch (error) {
    logger.error({ err: error, workspaceId: wsId }, "WhatsApp settings read failed");
    res.status(500).json({ error: "Não foi possível consultar as configurações" });
  }
});

router.put("/settings", async (req, res) => {
  const wsId = workspaceId(req);
  const parsed = settingsInput.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Configurações inválidas", details: parsed.error.flatten() });
    return;
  }
  try {
    const stored = await readSettings(wsId);
    const current = publicSettings(stored);
    const { templates: templatePatch, ...patch } = parsed.data;

    const templates: Record<string, string> = { ...current.templates };
    for (const [kind, body] of Object.entries(templatePatch ?? {})) {
      if (!isTemplateKind(kind)) {
        res.status(400).json({ error: `Tipo de mensagem desconhecido: ${kind}` });
        return;
      }
      if (!body?.trim()) {
        delete templates[kind];
        continue;
      }
      const unknown = unknownVariables(kind, body);
      if (unknown.length) {
        res.status(400).json({
          error: `Variáveis inválidas em "${TEMPLATE_META[kind].label}": ${unknown.map((name) => `{${name}}`).join(", ")}`,
        });
        return;
      }
      templates[kind] = body;
    }

    const pixKey = (patch.pixKey !== undefined ? patch.pixKey : current.pixKey)?.trim() || null;
    const pixKeyType = patch.pixKeyType ?? current.pixKeyType;
    if (pixKey && !normalizePixKey(pixKey, pixKeyType)) {
      res.status(400).json({
        error: pixKeyType === "auto"
          ? "Não reconhecemos essa chave Pix. Confira o valor ou escolha o tipo da chave."
          : `A chave informada não é um(a) ${PIX_KEY_TYPE_LABEL[pixKeyType]} válido(a).`,
      });
      return;
    }

    const next = {
      autoBillingEnabled: patch.autoBillingEnabled ?? current.autoBillingEnabled,
      daysBeforeDue: patch.daysBeforeDue ?? current.daysBeforeDue,
      sendOnDueDate: patch.sendOnDueDate ?? current.sendOnDueDate,
      daysAfterDue: patch.daysAfterDue ?? current.daysAfterDue,
      dailySendHour: patch.dailySendHour ?? current.dailySendHour,
      sendOnWeekends: patch.sendOnWeekends ?? current.sendOnWeekends,
      consolidateSameDayBilling: patch.consolidateSameDayBilling ?? current.consolidateSameDayBilling,
      pixKey,
      pixKeyType,
      pixMerchantName: (patch.pixMerchantName !== undefined ? patch.pixMerchantName : current.pixMerchantName)?.trim() || null,
      pixMerchantCity: (patch.pixMerchantCity !== undefined ? patch.pixMerchantCity : current.pixMerchantCity)?.trim() || null,
      pixDeliveryMode: patch.pixDeliveryMode ?? current.pixDeliveryMode,
      withdrawalAlertsEnabled: patch.withdrawalAlertsEnabled ?? current.withdrawalAlertsEnabled,
      expenseAlertsEnabled: patch.expenseAlertsEnabled ?? current.expenseAlertsEnabled,
      movementAlertsEnabled: patch.movementAlertsEnabled ?? current.movementAlertsEnabled,
      clientMessagePushEnabled: patch.clientMessagePushEnabled ?? current.clientMessagePushEnabled,
      paymentAlertsEnabled: patch.paymentAlertsEnabled ?? current.paymentAlertsEnabled,
      receiptEnabled: patch.receiptEnabled ?? current.receiptEnabled,
      confirmBeforeClientMessage: patch.confirmBeforeClientMessage ?? current.confirmBeforeClientMessage,
      optOutHintEnabled: patch.optOutHintEnabled ?? current.optOutHintEnabled,
      dailyMessageLimit: patch.dailyMessageLimit ?? current.dailyMessageLimit,
      assistantName: patch.assistantName ?? current.assistantName,
      companyName: patch.companyName ?? current.companyName,
      templates,
    };
    const warnings: string[] = [];
    if (next.autoBillingEnabled && !next.pixKey) {
      warnings.push("Chave Pix não configurada: as cobranças automáticas serão enviadas sem bloco Pix até que uma chave seja cadastrada.");
    }
    if (next.withdrawalAlertsEnabled || next.paymentAlertsEnabled) {
      await migrateLegacyContacts(wsId);
      const contacts = await db.select().from(whatsappContactsTable).where(eq(whatsappContactsTable.workspaceId, wsId));
      const active = contacts.filter((contact) => contact.active);
      if (next.withdrawalAlertsEnabled && !active.some((contact) => contact.notifyWithdrawals)) {
        res.status(400).json({ error: "Cadastre ao menos um sócio ativo que receba avisos de retirada" });
        return;
      }
      if (next.paymentAlertsEnabled && !active.some((contact) => contact.notifyPayments)) {
        res.status(400).json({ error: "Cadastre ao menos um sócio ativo que receba avisos de pagamento" });
        return;
      }
    }
    const [saved] = await db.insert(whatsappSettingsTable)
      .values({ ...next, workspaceId: wsId, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: whatsappSettingsTable.workspaceId,
        set: { ...next, updatedAt: new Date() },
      }).returning();
    res.json({ settings: publicSettings(saved), ...(warnings.length ? { warnings } : {}) });
  } catch (error) {
    logger.error({ err: error, workspaceId: wsId }, "WhatsApp settings update failed");
    res.status(500).json({ error: "Não foi possível salvar as configurações" });
  }
});

// ─── Message templates ────────────────────────────────────────────────────────

router.get("/templates", (_req, res) => {
  res.json({
    templates: TEMPLATE_KINDS.map((kind) => {
      const meta = TEMPLATE_META[kind];
      return {
        kind,
        label: meta.label,
        description: meta.description,
        audience: meta.audience,
        supportsPix: meta.supportsPix,
        variables: meta.variables,
        defaultBody: meta.defaultBody,
      };
    }),
  });
});

const previewInput = z.object({
  kind: z.string().refine(isTemplateKind, "Tipo de mensagem desconhecido"),
  template: z.string().max(MAX_TEMPLATE_LENGTH).nullable().optional(),
  // Unsaved edits from the settings screen, so the preview matches what is on screen.
  overrides: z.object({
    assistantName: z.string().trim().max(30).optional(),
    companyName: z.string().trim().max(40).optional(),
    pixKey: z.string().trim().max(200).nullable().optional(),
    pixKeyType: z.enum(PIX_KEY_TYPES).optional(),
    pixMerchantName: z.string().trim().max(80).nullable().optional(),
    pixMerchantCity: z.string().trim().max(15).nullable().optional(),
    pixDeliveryMode: z.enum(["text", "native"]).optional(),
    optOutHintEnabled: z.boolean().optional(),
  }).optional(),
}).strict();

router.post("/preview", async (req, res) => {
  const wsId = workspaceId(req);
  const parsed = previewInput.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Prévia inválida" });
    return;
  }
  try {
    const kind = parsed.data.kind as TemplateKind;
    const stored = await readSettings(wsId);
    const overrides = parsed.data.overrides ?? {};
    const settings = {
      ...(stored ?? {}),
      ...Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined && value !== "")),
    } as Partial<SettingsRow>;
    if (overrides.pixKey === "" || overrides.pixKey === null) settings.pixKey = null;
    const template = parsed.data.template ?? undefined;
    const unknown = template ? unknownVariables(kind, template) : [];
    const preview = composePreview(kind, settings, { templateOverride: template });
    res.json({
      text: preview.text,
      fallbackText: preview.fallbackText ?? null,
      footer: preview.footer ?? null,
      pix: preview.pix
        ? {
            mode: preview.pixMode,
            key: preview.pix.key,
            formattedKey: formatPixKeyDisplay(preview.pix.key, preview.pix.keyType),
            keyType: preview.pix.keyType,
            code: preview.pix.code,
            merchantName: preview.pix.merchantName,
            amountCents: preview.pix.amountCents,
          }
        : null,
      unknownVariables: unknown,
    });
  } catch (error) {
    logger.error({ err: error, workspaceId: wsId }, "WhatsApp preview failed");
    res.status(500).json({ error: "Não foi possível gerar a prévia" });
  }
});

// ─── Internal contacts (partners) ─────────────────────────────────────────────

const contactInput = z.object({
  name: z.string().trim().min(2, "Informe o nome").max(80),
  nickname: z.string().trim().max(40).nullable().optional(),
  roleLabel: z.string().trim().max(40).nullable().optional(),
  phone: z.string().trim().min(8, "Informe o WhatsApp").max(30),
  userId: z.string().uuid().nullable().optional(),
  active: z.boolean().optional(),
  notifyWithdrawals: z.boolean().optional(),
  notifyPayments: z.boolean().optional(),
  notifyExpenses: z.boolean().optional(),
  notifyMovements: z.boolean().optional(),
}).strict();

function publicContact(row: typeof whatsappContactsTable.$inferSelect) {
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    nickname: row.nickname,
    roleLabel: row.roleLabel,
    phone: row.phone,
    callName: callName(row),
    active: row.active,
    notifyWithdrawals: row.notifyWithdrawals,
    notifyPayments: row.notifyPayments,
    notifyExpenses: row.notifyExpenses,
    notifyMovements: row.notifyMovements,
  };
}

async function validateMember(wsId: string, userId: string | null | undefined): Promise<boolean> {
  if (!userId) return true;
  const [member] = await db.select({ id: workspaceMembersTable.id }).from(workspaceMembersTable)
    .where(and(eq(workspaceMembersTable.workspaceId, wsId), eq(workspaceMembersTable.userId, userId))).limit(1);
  return Boolean(member);
}

router.get("/members", async (req, res) => {
  const wsId = workspaceId(req);
  try {
    const rows = await db.select({ id: usersTable.id, name: usersTable.name, phone: usersTable.phone, role: workspaceMembersTable.role })
      .from(workspaceMembersTable)
      .innerJoin(usersTable, eq(workspaceMembersTable.userId, usersTable.id))
      .where(eq(workspaceMembersTable.workspaceId, wsId))
      .orderBy(asc(usersTable.name));
    res.json({ members: rows });
  } catch (error) {
    logger.error({ err: error, workspaceId: wsId }, "WhatsApp members read failed");
    res.status(500).json({ error: "Não foi possível consultar os membros" });
  }
});

router.get("/contacts", async (req, res) => {
  const wsId = workspaceId(req);
  try {
    await migrateLegacyContacts(wsId);
    const rows = await db.select().from(whatsappContactsTable)
      .where(eq(whatsappContactsTable.workspaceId, wsId)).orderBy(asc(whatsappContactsTable.createdAt));
    res.json({ contacts: rows.map(publicContact) });
  } catch (error) {
    logger.error({ err: error, workspaceId: wsId }, "WhatsApp contacts read failed");
    res.status(500).json({ error: "Não foi possível consultar os contatos" });
  }
});

router.post("/contacts", async (req, res) => {
  const wsId = workspaceId(req);
  const parsed = contactInput.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Contato inválido" });
    return;
  }
  const phone = normalizeWhatsAppPhone(parsed.data.phone);
  if (!phone) {
    res.status(400).json({ error: "WhatsApp inválido. Use DDD + número, ex: 14 99836-4338" });
    return;
  }
  try {
    if (!(await validateMember(wsId, parsed.data.userId))) {
      res.status(400).json({ error: "Usuário não pertence a este workspace" });
      return;
    }
    const [created] = await db.insert(whatsappContactsTable).values({
      workspaceId: wsId,
      userId: parsed.data.userId ?? null,
      name: parsed.data.name,
      nickname: parsed.data.nickname?.trim() || null,
      roleLabel: parsed.data.roleLabel?.trim() || null,
      phone,
      active: parsed.data.active ?? true,
      notifyWithdrawals: parsed.data.notifyWithdrawals ?? true,
      notifyPayments: parsed.data.notifyPayments ?? false,
      notifyExpenses: parsed.data.notifyExpenses ?? true,
      notifyMovements: parsed.data.notifyMovements ?? true,
    }).onConflictDoNothing().returning();
    if (!created) {
      res.status(409).json({ error: "Já existe um contato com este número" });
      return;
    }
    res.status(201).json({ contact: publicContact(created) });
  } catch (error) {
    logger.error({ err: error, workspaceId: wsId }, "WhatsApp contact create failed");
    res.status(500).json({ error: "Não foi possível salvar o contato" });
  }
});

router.put("/contacts/:id", async (req, res) => {
  const wsId = workspaceId(req);
  const id = z.string().uuid().safeParse(req.params.id);
  const parsed = contactInput.partial().strict().safeParse(req.body);
  if (!id.success || !parsed.success) {
    res.status(400).json({ error: parsed.success ? "Contato inválido" : (parsed.error.issues[0]?.message ?? "Contato inválido") });
    return;
  }
  const data = parsed.data;
  let phone: string | undefined;
  if (data.phone !== undefined) {
    const normalized = normalizeWhatsAppPhone(data.phone);
    if (!normalized) {
      res.status(400).json({ error: "WhatsApp inválido. Use DDD + número, ex: 14 99836-4338" });
      return;
    }
    phone = normalized;
  }
  try {
    if (!(await validateMember(wsId, data.userId))) {
      res.status(400).json({ error: "Usuário não pertence a este workspace" });
      return;
    }
    const [updated] = await db.update(whatsappContactsTable).set({
      ...(data.name !== undefined ? { name: data.name } : {}),
      ...(data.nickname !== undefined ? { nickname: data.nickname?.trim() || null } : {}),
      ...(data.roleLabel !== undefined ? { roleLabel: data.roleLabel?.trim() || null } : {}),
      ...(phone !== undefined ? { phone } : {}),
      ...(data.userId !== undefined ? { userId: data.userId } : {}),
      ...(data.active !== undefined ? { active: data.active } : {}),
      ...(data.notifyWithdrawals !== undefined ? { notifyWithdrawals: data.notifyWithdrawals } : {}),
      ...(data.notifyPayments !== undefined ? { notifyPayments: data.notifyPayments } : {}),
      ...(data.notifyExpenses !== undefined ? { notifyExpenses: data.notifyExpenses } : {}),
      ...(data.notifyMovements !== undefined ? { notifyMovements: data.notifyMovements } : {}),
      updatedAt: new Date(),
    }).where(and(eq(whatsappContactsTable.id, id.data), eq(whatsappContactsTable.workspaceId, wsId))).returning();
    if (!updated) {
      res.status(404).json({ error: "Contato não encontrado" });
      return;
    }
    res.json({ contact: publicContact(updated) });
  } catch (error) {
    const duplicate = (error as { code?: string } | undefined)?.code === "23505";
    if (!duplicate) logger.error({ err: error, workspaceId: wsId }, "WhatsApp contact update failed");
    res.status(duplicate ? 409 : 500).json({ error: duplicate ? "Já existe um contato com este número" : "Não foi possível salvar o contato" });
  }
});

router.delete("/contacts/:id", async (req, res) => {
  const wsId = workspaceId(req);
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: "Contato inválido" });
    return;
  }
  try {
    const [removed] = await db.delete(whatsappContactsTable)
      .where(and(eq(whatsappContactsTable.id, id.data), eq(whatsappContactsTable.workspaceId, wsId))).returning({ id: whatsappContactsTable.id });
    if (!removed) {
      res.status(404).json({ error: "Contato não encontrado" });
      return;
    }
    res.json({ ok: true });
  } catch (error) {
    logger.error({ err: error, workspaceId: wsId }, "WhatsApp contact delete failed");
    res.status(500).json({ error: "Não foi possível remover o contato" });
  }
});

// ─── Tests ────────────────────────────────────────────────────────────────────

router.post("/check-number", async (req, res) => {
  const wsId = workspaceId(req);
  const parsed = z.object({ phone: z.string().trim().min(8).max(30) }).strict().safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Informe o número" });
    return;
  }
  try {
    const result = await checkWhatsAppNumber(wsId, parsed.data.phone);
    res.json({ phone: result.phone, exists: result.exists });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Falha ao verificar o número";
    const known = message === "WhatsApp não conectado" || message === "Telefone de destino inválido";
    if (!known) logger.error({ err: error, workspaceId: wsId }, "WhatsApp number check failed");
    res.status(message === "WhatsApp não conectado" ? 409 : known ? 400 : 500).json({ error: known ? message : "Não foi possível verificar o número" });
  }
});

const testInput = z.object({
  kind: z.enum(["connection", "pix_button", ...TEMPLATE_KINDS] as [string, ...string[]]),
  target: z.enum(["self", "contact", "custom"]),
  contactId: z.string().uuid().optional(),
  phone: z.string().trim().max(30).optional(),
  overrides: z.object({
    pixKey: z.string().trim().max(200).nullable().optional(),
    pixKeyType: z.enum(PIX_KEY_TYPES).optional(),
    pixMerchantName: z.string().trim().max(80).nullable().optional(),
    companyName: z.string().trim().max(40).optional(),
  }).optional(),
}).strict();

router.post("/test", async (req, res) => {
  const wsId = workspaceId(req);
  const parsed = testInput.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Teste inválido" });
    return;
  }
  const { kind, target, contactId, phone, overrides } = parsed.data;
  try {
    let destination: string | null | undefined;
    let recipientName: string | undefined;
    if (target === "self") {
      destination = (await getWhatsAppStatus(wsId)).phone;
      if (!destination) {
        res.status(409).json({ error: "WhatsApp não conectado" });
        return;
      }
    } else if (target === "contact") {
      const [contact] = contactId
        ? await db.select().from(whatsappContactsTable)
          .where(and(eq(whatsappContactsTable.id, contactId), eq(whatsappContactsTable.workspaceId, wsId))).limit(1)
        : [];
      if (!contact) {
        res.status(404).json({ error: "Contato não encontrado" });
        return;
      }
      destination = contact.phone;
      recipientName = callName(contact);
    } else {
      destination = phone;
    }
    if (!destination) {
      res.status(400).json({ error: "Informe o número de destino" });
      return;
    }
    const result = await sendTestMessage(wsId, {
      kind: kind as Parameters<typeof sendTestMessage>[1]["kind"],
      phone: destination,
      recipientName,
      overrides,
    });
    res.json(result);
  } catch (error) {
    if (error instanceof TestSendError) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    logger.error({ err: error, workspaceId: wsId }, "WhatsApp test send failed");
    res.status(500).json({ error: "Não foi possível enviar o teste" });
  }
});

// ─── History ──────────────────────────────────────────────────────────────────

router.get("/messages", async (req, res) => {
  const wsId = workspaceId(req);
  const limit = Math.min(100, Math.max(1, Number.parseInt(String(req.query.limit ?? "50"), 10) || 50));
  try {
    const hasMonitorFilters = Boolean(
      req.query.status ||
        req.query.origin ||
        req.query.origem ||
        req.query.clientId ||
        req.query.cliente_id ||
        req.query.transactionId ||
        req.query.lancamento_id ||
        req.query.model ||
        req.query.modelo ||
        req.query.de ||
        req.query.ate ||
        req.query.periodo_de ||
        req.query.periodo_ate,
    );
    if (hasMonitorFilters) {
      const monitored = await listBillingMessages(wsId, {
        periodo_de: (req.query.periodo_de ?? req.query.de) as string | undefined,
        periodo_ate: (req.query.periodo_ate ?? req.query.ate) as string | undefined,
        status: req.query.status as string | undefined,
        cliente_id: (req.query.cliente_id ?? req.query.clientId) as string | undefined,
        lancamento_id: (req.query.lancamento_id ?? req.query.transactionId) as string | undefined,
        origem: (req.query.origem ?? req.query.origin) as string | undefined,
        modelo: (req.query.modelo ?? req.query.model) as string | undefined,
        motivo: req.query.motivo as string | undefined,
        pagina: (req.query.pagina ?? req.query.page) as string | undefined,
        por_pagina: (req.query.por_pagina ?? req.query.perPage ?? String(limit)) as string,
      });
      res.json(monitored);
      return;
    }

    const rows = await db.select({ message: whatsappMessagesTable, clientName: clientsTable.name })
      .from(whatsappMessagesTable)
      .leftJoin(clientsTable, eq(whatsappMessagesTable.clientId, clientsTable.id))
      .where(eq(whatsappMessagesTable.workspaceId, wsId))
      .orderBy(desc(whatsappMessagesTable.createdAt))
      .limit(limit);
    const contacts = await db.select({ phone: whatsappContactsTable.phone, name: whatsappContactsTable.name })
      .from(whatsappContactsTable).where(eq(whatsappContactsTable.workspaceId, wsId));
    const internalKindSet = new Set<string>(INTERNAL_PARTNER_ALERT_KINDS);
    const findPartnerName = (recipient: string) =>
      contacts.find((c) => phonesMatch(c.phone, recipient))?.name ?? null;
    res.json({
      messages: rows.map(({ message, clientName }) => ({
        ...message,
        clientName: internalKindSet.has(message.kind)
          ? (findPartnerName(message.recipient) ?? "Sócio")
          : (clientName ?? findPartnerName(message.recipient) ?? null),
      })),
    });
  } catch (error) {
    logger.error({ err: error, workspaceId: wsId }, "WhatsApp message history failed");
    res.status(500).json({ error: "Não foi possível consultar as mensagens" });
  }
});

router.get("/status/detailed", async (req, res) => {
  const wsId = workspaceId(req);
  try {
    res.json(await getDetailedWhatsAppStatus(wsId));
  } catch (error) {
    logger.error({ err: error, workspaceId: wsId }, "WhatsApp detailed status failed");
    res.status(500).json({ error: "Não foi possível consultar o status detalhado do WhatsApp" });
  }
});

router.get("/billing-diagnostics", async (req, res) => {
  const wsId = workspaceId(req);
  try {
    const diag = await diagnoseBillingRule(wsId);
    res.json({
      ...diag,
      agendador: getBillingSchedulerTelemetry(),
    });
  } catch (error) {
    logger.error({ err: error, workspaceId: wsId }, "WhatsApp billing diagnostics failed");
    res.status(500).json({ error: "Não foi possível consultar o diagnóstico da régua automática" });
  }
});

router.post("/messages/:id/retry", async (req, res) => {
  const wsId = workspaceId(req);
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: "Mensagem inválida" });
    return;
  }
  try {
    const result = await requeueMessage(wsId, id.data);
    if (!result.ok) {
      res.status(result.reason === "Mensagem não encontrada" ? 404 : 409).json({ error: result.reason });
      return;
    }
    triggerImmediateWorker();
    res.json({ ok: true });
  } catch (error) {
    logger.error({ err: error, workspaceId: wsId }, "WhatsApp message retry failed");
    res.status(500).json({ error: "Não foi possível reenviar a mensagem" });
  }
});

router.post("/messages/manual-billing", async (req, res) => {
  const wsId = workspaceId(req);
  const parsed = z.object({
    transactionId: z.string().uuid(),
    templateModel: z.string().trim().max(80).optional(),
  }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "transactionId inválido" });
    return;
  }
  try {
    const result = await enqueueManualBilling(wsId, parsed.data.transactionId, {
      origin: "manual_ui",
      templateModel: parsed.data.templateModel ?? null,
    });
    if (!result.ok) {
      const httpStatus = result.notFound
        ? 404
        : result.conflict || result.reasonCode === "duplicada_barrada" || result.reasonCode === "whatsapp_desconectado"
          ? 409
          : 422;
      res.status(httpStatus).json({
        error: result.reason,
        reasonCode: result.reasonCode ?? null,
        errorCode: result.errorCode ?? null,
        message: result.message ?? null,
      });
      return;
    }
    res.status(result.created ? 202 : 200).json({
      message: result.message,
      created: result.created,
      queued: Boolean(result.queued),
      reasonCode: result.reasonCode ?? null,
    });
  } catch (error) {
    logger.error({ err: error, workspaceId: wsId }, "WhatsApp manual billing enqueue failed");
    res.status(500).json({ error: "Não foi possível enfileirar a cobrança" });
  }
});

// Exposed for the settings screen: tells which key type was detected while typing and generates a valid BR Code preview.
router.post("/pix/detect", (req, res) => {
  const parsed = z.object({
    key: z.string().max(200),
    keyType: z.enum(PIX_KEY_TYPES).optional(),
    merchantName: z.string().max(80).optional(),
    merchantCity: z.string().max(25).optional(),
    amountCents: z.number().int().min(0).optional(),
  }).strict().safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Chave inválida" });
    return;
  }
  const type = detectPixKeyType(parsed.data.key);
  const resolved = normalizePixKey(parsed.data.key, (parsed.data.keyType ?? "auto") as PixKeyType | "auto");
  const finalType = resolved?.type ?? type;
  const code = resolved
    ? generatePixPayload({
        pixKey: resolved.key,
        pixKeyType: resolved.type,
        merchantName: parsed.data.merchantName || undefined,
        merchantCity: parsed.data.merchantCity || undefined,
        amountCents: parsed.data.amountCents,
      })
    : null;
  res.json({
    type: finalType,
    label: finalType ? PIX_KEY_TYPE_LABEL[finalType] : null,
    whatsappKeyType: resolved ? PIX_KEY_TYPE_WHATSAPP[resolved.type] : null,
    normalizedKey: resolved?.key ?? null,
    formattedKey: resolved ? formatPixKeyDisplay(resolved.key, resolved.type) : null,
    code,
  });
});

// ─── Monitoring & Cobranças Chat Module ───────────────────────────────────────

router.get("/monitoring/stats", async (req, res) => {
  const wsId = workspaceId(req);
  try {
    const status = await getWhatsAppStatus(wsId);
    const messages = await db.select({
      id: whatsappMessagesTable.id,
      direction: whatsappMessagesTable.direction,
      clientId: whatsappMessagesTable.clientId,
      recipient: whatsappMessagesTable.recipient,
      senderPhone: whatsappMessagesTable.senderPhone,
    }).from(whatsappMessagesTable).where(eq(whatsappMessagesTable.workspaceId, wsId));

    const totalSent = messages.filter(m => m.direction === "outbound").length;
    const totalReceived = messages.filter(m => m.direction === "inbound").length;

    const uniqueClientsOrPhones = new Set<string>();
    const repliedClientsOrPhones = new Set<string>();

    for (const m of messages) {
      const key = m.clientId ?? m.recipient ?? m.senderPhone ?? "unknown";
      uniqueClientsOrPhones.add(key);
      if (m.direction === "inbound") {
        repliedClientsOrPhones.add(key);
      }
    }

    const totalConversations = uniqueClientsOrPhones.size;
    const responseRate = totalConversations > 0
      ? Math.round((repliedClientsOrPhones.size / totalConversations) * 100)
      : 0;

    const now = new Date();
    const pendingTransactions = await db.select({
      id: financialTransactionsTable.id,
      amount: financialTransactionsTable.amount,
      dueDate: financialTransactionsTable.dueDate,
    }).from(financialTransactionsTable)
      .where(and(
        eq(financialTransactionsTable.workspaceId, wsId),
        eq(financialTransactionsTable.type, "inflow"),
        eq(financialTransactionsTable.status, "pending")
      ));

    const overdueList = pendingTransactions.filter(t => new Date(t.dueDate) < now);
    const totalOverdueCents = overdueList.reduce((acc, t) => acc + (t.amount || 0), 0);
    const totalPendingCents = pendingTransactions.reduce((acc, t) => acc + (t.amount || 0), 0);

    res.json({
      status,
      totalConversations,
      totalSent,
      totalReceived,
      responseRate,
      overdueCount: overdueList.length,
      totalOverdueCents,
      totalPendingCents,
    });
  } catch (error) {
    logger.error({ err: error, workspaceId: wsId }, "WhatsApp monitoring stats failed");
    res.status(500).json({ error: "Falha ao obter estatísticas de monitoramento" });
  }
});

function formatPhoneDisplayServer(raw: string): string {
  if (!raw) return "";
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 13 && digits.startsWith("55")) {
    return `+55 (${digits.slice(2, 4)}) ${digits.slice(4, 9)}-${digits.slice(9)}`;
  }
  if (digits.length === 12 && digits.startsWith("55")) {
    return `+55 (${digits.slice(2, 4)}) ${digits.slice(4, 8)}-${digits.slice(8)}`;
  }
  if (digits.length === 11) {
    return `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`;
  }
  if (digits.length === 10) {
    return `(${digits.slice(0, 2)}) ${digits.slice(2, 6)}-${digits.slice(6)}`;
  }
  return raw;
}

router.get("/monitoring/conversations", async (req, res) => {
  const wsId = workspaceId(req);
  const search = typeof req.query.search === "string" ? req.query.search.trim().toLowerCase() : "";
  const filter = typeof req.query.filter === "string" ? req.query.filter : "all"; // 'all' | 'partners' | 'clients' | 'replied' | 'waiting' | 'overdue'

  try {
    // Clean up any historical duplicate messages in the DB that share waMessageId
    try {
      await db.execute(sql`
        DELETE FROM whatsapp_messages a USING whatsapp_messages b
        WHERE a.id > b.id
          AND a.workspace_id = ${wsId}
          AND b.workspace_id = ${wsId}
          AND a.wa_message_id IS NOT NULL
          AND a.wa_message_id = b.wa_message_id;
      `);
    } catch {
      // best-effort cleanup
    }

    // 1. Fetch Clients, Internal Partners/Contacts, Workspace Members, and Demo Leads
    const [allClients, allContacts, allMembers, allDemoLeads] = await Promise.all([
      db.select().from(clientsTable).where(eq(clientsTable.workspaceId, wsId)),
      db.select().from(whatsappContactsTable).where(eq(whatsappContactsTable.workspaceId, wsId)),
      db.select({
        id: usersTable.id,
        name: usersTable.name,
        email: usersTable.email,
        phone: usersTable.phone,
        avatarUrl: usersTable.avatarUrl,
        role: workspaceMembersTable.role,
      })
      .from(usersTable)
      .innerJoin(workspaceMembersTable, eq(usersTable.id, workspaceMembersTable.userId))
      .where(eq(workspaceMembersTable.workspaceId, wsId)),
      ensureDemoLeadsSchema()
        .then(() => db.select().from(demoLeadsTable).where(eq(demoLeadsTable.workspaceId, wsId)))
        .catch(() => [] as (typeof demoLeadsTable.$inferSelect)[]),
    ]);

    const clientMap = new Map(allClients.map(c => [c.id, c]));
    const contactMap = new Map(allContacts.map(c => [c.id, c]));
    const memberMap = new Map(allMembers.map(m => [m.id, m]));
    const demoLeadMap = new Map(allDemoLeads.map(l => [l.id, l]));

    // Phone matcher helper across partners, team members, and clients
    const resolveContactByPhone = (rawPhone: string | null | undefined) => {
      if (!rawPhone) return null;
      // 1. Partner contacts (WhatsApp settings "Sócios & avisos")
      const matchedContact = allContacts.find(c => phonesMatch(c.phone, rawPhone));
      if (matchedContact) {
        return {
          type: "partner" as const,
          id: matchedContact.id,
          name: matchedContact.name,
          nickname: matchedContact.nickname,
          roleLabel: matchedContact.roleLabel || "Sócio",
          phone: matchedContact.phone,
          isPartner: true,
          userId: matchedContact.userId,
          partnerId: matchedContact.id,
        };
      }
      // 2. Workspace members (Sócios / fundadores cadastrados no sistema)
      const matchedMember = allMembers.find(m => phonesMatch(m.phone, rawPhone));
      if (matchedMember) {
        const isFounder = matchedMember.role === "owner" || matchedMember.email === "tarcisio@teltech.com.br" || matchedMember.email === "lucas@teltech.com.br";
        return {
          type: "partner" as const,
          id: matchedMember.id,
          name: matchedMember.name,
          nickname: matchedMember.name.split(" ")[0],
          roleLabel: isFounder ? "Sócio Co-Founder" : "Membro / Equipe",
          phone: matchedMember.phone || rawPhone,
          isPartner: true,
          userId: matchedMember.id,
          partnerId: matchedMember.id,
        };
      }
      // 3. Clients
      const matchedClient = allClients.find(c => phonesMatch(c.phone, rawPhone));
      if (matchedClient) {
        return {
          type: "client" as const,
          id: matchedClient.id,
          name: matchedClient.name,
          nickname: null,
          roleLabel: "Cliente",
          phone: matchedClient.phone,
          isPartner: false,
          client: matchedClient,
        };
      }
      // 4. Demo Leads
      const matchedLead = allDemoLeads.find(l => phonesMatch(l.phone, rawPhone));
      if (matchedLead) {
        return {
          type: "lead" as const,
          id: matchedLead.id,
          name: matchedLead.name,
          nickname: null,
          roleLabel: `Lead Demo • ${matchedLead.sourceLabel || "PDV Lojista"}`,
          phone: matchedLead.phone,
          isPartner: false,
          lead: matchedLead,
        };
      }
      return null;
    };

    const sessionStatus = await getWhatsAppStatus(wsId);
    const selfPhoneCanon = sessionStatus.phone ? (canonicalBrazilianPhone(sessionStatus.phone) || normalizeWhatsAppPhone(sessionStatus.phone)) : null;

    // Deduplicate messages in memory before grouping
    let rawMessages: any[] = [];
    try {
      rawMessages = await db.select().from(whatsappMessagesTable)
        .where(eq(whatsappMessagesTable.workspaceId, wsId))
        .orderBy(desc(whatsappMessagesTable.createdAt));
    } catch (queryErr: any) {
      logger.warn({ queryErr: queryErr?.message }, "Full whatsappMessagesTable query failed, ensuring columns and retrying");
      try {
        await pool.query(`
          ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS media_type TEXT;
          ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS media_url TEXT;
          ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS media_mime_type TEXT;
          ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS media_filename TEXT;
          ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS media_size INTEGER;
          ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS media_duration INTEGER;
          ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS demo_lead_id UUID;
          ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS cadence_step INTEGER;
        `);
        rawMessages = await db.select().from(whatsappMessagesTable)
          .where(eq(whatsappMessagesTable.workspaceId, wsId))
          .orderBy(desc(whatsappMessagesTable.createdAt));
      } catch (retryErr) {
        logger.error({ retryErr }, "Fallback to query without media columns");
        rawMessages = await db.select({
          id: whatsappMessagesTable.id,
          workspaceId: whatsappMessagesTable.workspaceId,
          clientId: whatsappMessagesTable.clientId,
          transactionId: whatsappMessagesTable.transactionId,
          recipient: whatsappMessagesTable.recipient,
          senderPhone: whatsappMessagesTable.senderPhone,
          senderName: whatsappMessagesTable.senderName,
          body: whatsappMessagesTable.body,
          kind: whatsappMessagesTable.kind,
          direction: whatsappMessagesTable.direction,
          status: whatsappMessagesTable.status,
          dedupeKey: whatsappMessagesTable.dedupeKey,
          waMessageId: whatsappMessagesTable.waMessageId,
          isRead: whatsappMessagesTable.isRead,
          sentAt: whatsappMessagesTable.sentAt,
          createdAt: whatsappMessagesTable.createdAt,
        }).from(whatsappMessagesTable)
          .where(eq(whatsappMessagesTable.workspaceId, wsId))
          .orderBy(desc(whatsappMessagesTable.createdAt));
      }
    }

    const seenMsgKeys = new Set<string>();
    const allMessages: typeof rawMessages = [];
    for (const msg of rawMessages) {
      const waKey = msg.waMessageId ? `wa:${msg.waMessageId}` : null;
      const dedupePrefix = msg.dedupeKey.startsWith("manual:") ? msg.dedupeKey.replace("manual:", "outbound:") : msg.dedupeKey;
      const bodySecKey = `${msg.direction}:${msg.recipient}:${msg.senderPhone}:${msg.body}:${Math.floor(new Date(msg.sentAt || msg.createdAt).getTime() / 1000)}`;
      if (waKey && seenMsgKeys.has(waKey)) continue;
      if (seenMsgKeys.has(dedupePrefix)) continue;
      if (seenMsgKeys.has(bodySecKey)) continue;
      if (waKey) seenMsgKeys.add(waKey);
      seenMsgKeys.add(dedupePrefix);
      seenMsgKeys.add(bodySecKey);
      allMessages.push(msg);
    }

    const allTransactions = await db.select().from(financialTransactionsTable)
      .where(and(
        eq(financialTransactionsTable.workspaceId, wsId),
        eq(financialTransactionsTable.type, "inflow"),
        eq(financialTransactionsTable.status, "pending")
      ));

    const internalAlertKindSet = new Set<string>(INTERNAL_PARTNER_ALERT_KINDS);
    const conversationGroups = new Map<string, typeof allMessages>();

    for (const msg of allMessages) {
      const rawTargetPhone = msg.direction === "inbound" ? msg.senderPhone : msg.recipient;
      const targetPhoneNorm = normalizeWhatsAppPhone(rawTargetPhone);
      const targetPhoneCanon = canonicalBrazilianPhone(rawTargetPhone) || targetPhoneNorm;
      const isInternalPartnerAlert = internalAlertKindSet.has(msg.kind);

      // Exclude internal test messages to self if there is no client or partner associated
      if (selfPhoneCanon && targetPhoneCanon === selfPhoneCanon && !msg.clientId && !isInternalPartnerAlert) {
        continue;
      }

      let key: string;
      // Internal partner alerts ("Mestre", etc.) MUST ALWAYS group by partner phone, NEVER by msg.clientId!
      if (!isInternalPartnerAlert && msg.clientId && clientMap.has(msg.clientId)) {
        key = `client:${msg.clientId}`;
      } else if (!isInternalPartnerAlert && msg.demoLeadId && demoLeadMap.has(msg.demoLeadId)) {
        const contactInfo = resolveContactByPhone(rawTargetPhone);
        key = contactInfo?.type === "client" ? `client:${contactInfo.id}` : `lead:${msg.demoLeadId}`;
      } else {
        const contactInfo = resolveContactByPhone(rawTargetPhone);
        if (contactInfo) {
          key = `${contactInfo.type}:${contactInfo.id}`;
        } else if (targetPhoneCanon) {
          key = `phone:${targetPhoneCanon}`;
        } else {
          key = `msg:${msg.id}`;
        }
      }

      const list = conversationGroups.get(key) ?? [];
      list.push(msg);
      conversationGroups.set(key, list);
    }

    // Include clients with open transactions or if searching
    for (const client of allClients) {
      const key = `client:${client.id}`;
      const hasPendingTxs = allTransactions.some(t => t.clientId === client.id);
      if (!conversationGroups.has(key)) {
        if (hasPendingTxs || search) {
          conversationGroups.set(key, []);
        }
      }
    }

    // Include demo leads when searching (e.g. deep-linking via ?phone= from Funil Demo)
    if (search) {
      for (const lead of allDemoLeads) {
        const key = `lead:${lead.id}`;
        if (!conversationGroups.has(key)) {
          conversationGroups.set(key, []);
        }
      }
    }

    // Include registered partners in the list so they are always visible/accessible
    for (const contact of allContacts) {
      const key = `partner:${contact.id}`;
      if (!conversationGroups.has(key)) {
        conversationGroups.set(key, []);
      }
    }

    const now = new Date();
    const resultList: any[] = [];

    for (const [key, msgs] of conversationGroups.entries()) {
      let client: typeof allClients[0] | null = null;
      let demoLead: typeof allDemoLeads[0] | null = null;
      let partnerContact: typeof allContacts[0] | null = null;
      let memberUser: typeof allMembers[0] | null = null;
      let targetPhone: string = "";
      let isPartner = false;

      if (key.startsWith("client:")) {
        const cId = key.replace("client:", "");
        client = clientMap.get(cId) ?? null;
        targetPhone = client?.phone ? (canonicalBrazilianPhone(client.phone) || normalizeWhatsAppPhone(client.phone) || client.phone) : "";
      } else if (key.startsWith("lead:")) {
        const lId = key.replace("lead:", "");
        demoLead = demoLeadMap.get(lId) ?? null;
        targetPhone = demoLead?.phone ? (canonicalBrazilianPhone(demoLead.phone) || normalizeWhatsAppPhone(demoLead.phone) || demoLead.phone) : "";
      } else if (key.startsWith("partner:")) {
        const pId = key.replace("partner:", "");
        partnerContact = contactMap.get(pId) ?? null;
        if (!partnerContact) {
          memberUser = memberMap.get(pId) ?? null;
        }
        isPartner = true;
        const pPhone = partnerContact?.phone || memberUser?.phone || "";
        targetPhone = pPhone ? (canonicalBrazilianPhone(pPhone) || normalizeWhatsAppPhone(pPhone) || pPhone) : "";
      } else if (key.startsWith("phone:")) {
        targetPhone = key.replace("phone:", "");
        const resolved = resolveContactByPhone(targetPhone);
        if (resolved?.type === "partner") {
          isPartner = true;
          partnerContact = contactMap.get(resolved.id) ?? null;
          if (!partnerContact) memberUser = memberMap.get(resolved.id) ?? null;
        } else if (resolved?.type === "client") {
          client = clientMap.get(resolved.id) ?? null;
        } else if (resolved?.type === "lead") {
          demoLead = demoLeadMap.get(resolved.id) ?? null;
        }
      }

      const lastMessage = msgs[0] ?? null;
      const inboundCount = msgs.filter(m => m.direction === "inbound").length;
      const outboundCount = msgs.filter(m => m.direction === "outbound").length;
      const unreadCount = msgs.filter(m => m.direction === "inbound" && !m.isRead).length;
      const hasReplied = inboundCount > 0;

      // Determine display name without ever falsely using "Operador (Celular)" as the client/contact name
      let displayName: string;
      let roleLabel: string;

      if (isPartner) {
        displayName = partnerContact?.name || memberUser?.name || "Sócio";
        roleLabel = partnerContact?.roleLabel || (memberUser?.role === "owner" ? "Sócio Fundador" : "Sócio Co-Founder");
      } else if (client) {
        displayName = client.name;
        roleLabel = "Cliente";
      } else if (demoLead) {
        displayName = demoLead.name;
        roleLabel = `Lead Demo • ${demoLead.sourceLabel || "PDV Lojista"}`;
      } else {
        // Unknown contact: only use lastMessage.senderName if INBOUND (sent by client) and NOT Operator or Nexus
        if (
          lastMessage?.direction === "inbound" &&
          lastMessage?.senderName &&
          lastMessage.senderName !== "Nexus" &&
          lastMessage.senderName !== "Cliente" &&
          !lastMessage.senderName.toLowerCase().includes("operador")
        ) {
          displayName = lastMessage.senderName;
        } else if (targetPhone) {
          displayName = formatPhoneDisplayServer(targetPhone);
        } else {
          displayName = "Contato";
        }
        roleLabel = "Contato";
      }

      const clientTransactions = client
        ? allTransactions.filter(t => t.clientId === client.id)
        : [];
      const overdueTransactions = clientTransactions.filter(t => new Date(t.dueDate) < now);
      const totalPendingCents = clientTransactions.reduce((acc, t) => acc + (t.amount || 0), 0);
      const totalOverdueCents = overdueTransactions.reduce((acc, t) => acc + (t.amount || 0), 0);

      const sortedTxs = [...clientTransactions].sort((a, b) => new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime());
      const nextDueDate = sortedTxs[0]?.dueDate ? sortedTxs[0].dueDate.toISOString() : null;

      const conversationItem = {
        id: client?.id ?? partnerContact?.id ?? memberUser?.id ?? targetPhone,
        clientId: client?.id ?? null,
        partnerId: partnerContact?.id ?? memberUser?.id ?? null,
        contactType: isPartner ? ("partner" as const) : (client ? ("client" as const) : ("unknown" as const)),
        clientName: displayName,
        nickname: partnerContact?.nickname ?? (isPartner && displayName ? displayName.split(" ")[0] : null),
        roleLabel,
        isPartner,
        photoUrl: client?.photoUrl ?? memberUser?.avatarUrl ?? null,
        phone: targetPhone || client?.phone || partnerContact?.phone || memberUser?.phone || lastMessage?.recipient || lastMessage?.senderPhone || "",
        document: client?.document ?? null,
        optIn: isPartner ? true : (client?.whatsappOptIn ?? false),
        lastMessage: lastMessage ? {
          id: lastMessage.id,
          body: lastMessage.body,
          sentAt: lastMessage.sentAt ?? lastMessage.createdAt,
          direction: lastMessage.direction,
          kind: lastMessage.kind,
          status: lastMessage.status,
          senderName: lastMessage.senderName,
          mediaType: lastMessage.mediaType,
          mediaUrl: lastMessage.mediaUrl,
          mediaFilename: lastMessage.mediaFilename,
          mediaDuration: lastMessage.mediaDuration,
        } : null,
        totalMessages: msgs.length,
        inboundCount,
        outboundCount,
        unreadCount,
        hasReplied,
        financialInfo: {
          pendingCount: isPartner ? 0 : clientTransactions.length,
          overdueCount: isPartner ? 0 : overdueTransactions.length,
          totalPendingCents: isPartner ? 0 : totalPendingCents,
          totalOverdueCents: isPartner ? 0 : totalOverdueCents,
          nextDueDate: isPartner ? null : nextDueDate,
          status: isPartner ? ("partner" as const) : (overdueTransactions.length > 0 ? ("overdue" as const) : (clientTransactions.length > 0 ? ("pending" as const) : ("paid_up" as const))),
        },
      };

      if (search) {
        const matchName = conversationItem.clientName.toLowerCase().includes(search);
        const matchPhone = conversationItem.phone.toLowerCase().includes(search);
        const matchDoc = conversationItem.document?.toLowerCase().includes(search) ?? false;
        const matchMsg = lastMessage?.body.toLowerCase().includes(search) ?? false;
        if (!matchName && !matchPhone && !matchDoc && !matchMsg) {
          continue;
        }
      }

      if (filter === "partners" && !isPartner) continue;
      if (filter === "clients" && isPartner) continue;
      if (filter === "replied" && !hasReplied) continue;
      if (filter === "waiting" && (hasReplied || msgs.length === 0)) continue;
      if (filter === "overdue" && overdueTransactions.length === 0) continue;

      resultList.push(conversationItem);
    }

    resultList.sort((a, b) => {
      const timeA = a.lastMessage?.sentAt ? new Date(a.lastMessage.sentAt).getTime() : 0;
      const timeB = b.lastMessage?.sentAt ? new Date(b.lastMessage.sentAt).getTime() : 0;
      if (timeA !== timeB) return timeB - timeA;
      if (a.financialInfo.overdueCount !== b.financialInfo.overdueCount) {
        return b.financialInfo.overdueCount - a.financialInfo.overdueCount;
      }
      return a.clientName.localeCompare(b.clientName);
    });

    res.json({ conversations: resultList });
  } catch (error) {
    logger.error({ err: error, workspaceId: wsId }, "WhatsApp monitoring conversations failed");
    res.status(500).json({ error: "Falha ao listar conversas de monitoramento" });
  }
});

router.get("/monitoring/conversations/:target/messages", async (req, res) => {
  const wsId = workspaceId(req);
  const target = req.params.target;

  try {
    const cleanTarget = target.startsWith("client:") ? target.replace("client:", "")
      : target.startsWith("partner:") ? target.replace("partner:", "")
      : target.startsWith("phone:") ? target.replace("phone:", "")
      : target;

    const isUuid = z.string().uuid().safeParse(cleanTarget).success;
    let client: any = null;
    let partner: any = null;
    let phone = normalizeWhatsAppPhone(cleanTarget);
    const targetCanon = canonicalBrazilianPhone(cleanTarget);

      const [allClients, allContacts, allMembers, allDemoLeads] = await Promise.all([
      db.select().from(clientsTable).where(eq(clientsTable.workspaceId, wsId)),
      db.select().from(whatsappContactsTable).where(eq(whatsappContactsTable.workspaceId, wsId)),
      db.select({
        id: usersTable.id,
        name: usersTable.name,
        email: usersTable.email,
        phone: usersTable.phone,
        role: workspaceMembersTable.role,
      })
      .from(usersTable)
      .innerJoin(workspaceMembersTable, eq(usersTable.id, workspaceMembersTable.userId))
      .where(eq(workspaceMembersTable.workspaceId, wsId)),
      ensureDemoLeadsSchema()
        .then(() => db.select().from(demoLeadsTable).where(eq(demoLeadsTable.workspaceId, wsId)))
        .catch(() => [] as (typeof demoLeadsTable.$inferSelect)[]),
    ]);

    let demoLead: (typeof demoLeadsTable.$inferSelect) | null = null;

    if (isUuid) {
      client = allClients.find(c => c.id === cleanTarget) ?? null;
      if (!client) {
        demoLead = allDemoLeads.find(l => l.id === cleanTarget) ?? null;
      }
      if (!client && !demoLead) {
        const foundContact = allContacts.find(c => c.id === cleanTarget);
        if (foundContact) {
          partner = {
            id: foundContact.id,
            name: foundContact.name,
            nickname: foundContact.nickname,
            roleLabel: foundContact.roleLabel || "Sócio",
            phone: foundContact.phone,
            userId: foundContact.userId,
            isPartner: true,
          };
        } else {
          const foundMember = allMembers.find(m => m.id === cleanTarget);
          if (foundMember) {
            partner = {
              id: foundMember.id,
              name: foundMember.name,
              nickname: foundMember.name.split(" ")[0],
              roleLabel: foundMember.role === "owner" ? "Sócio Fundador" : "Sócio Co-Founder",
              phone: foundMember.phone,
              userId: foundMember.id,
              email: foundMember.email,
              isPartner: true,
            };
          }
        }
      }
    }

    if (!client && !partner) {
      // Try matching by phone
      const foundContact = allContacts.find(c => phonesMatch(c.phone, cleanTarget));
      if (foundContact) {
        partner = {
          id: foundContact.id,
          name: foundContact.name,
          nickname: foundContact.nickname,
          roleLabel: foundContact.roleLabel || "Sócio",
          phone: foundContact.phone,
          userId: foundContact.userId,
          isPartner: true,
        };
      } else {
        const foundMember = allMembers.find(m => phonesMatch(m.phone, cleanTarget));
        if (foundMember) {
          partner = {
            id: foundMember.id,
            name: foundMember.name,
            nickname: foundMember.name.split(" ")[0],
            roleLabel: foundMember.role === "owner" ? "Sócio Fundador" : "Sócio Co-Founder",
            phone: foundMember.phone,
            userId: foundMember.id,
            email: foundMember.email,
            isPartner: true,
          };
        } else {
          client = allClients.find(c => phonesMatch(c.phone, cleanTarget)) ?? null;
          if (!client) {
            demoLead = allDemoLeads.find(l => phonesMatch(l.phone, cleanTarget)) ?? null;
          }
        }
      }
    }

    const contactPhone = partner?.phone || client?.phone || demoLead?.phone || cleanTarget;
    if (contactPhone) {
      phone = normalizeWhatsAppPhone(contactPhone);
    }

    const phoneSet = new Set<string>();
    if (phone) phoneSet.add(phone);
    if (targetCanon) phoneSet.add(targetCanon);
    if (contactPhone) {
      const cNorm = normalizeWhatsAppPhone(contactPhone);
      const cCanon = canonicalBrazilianPhone(contactPhone);
      if (cNorm) phoneSet.add(cNorm);
      if (cCanon) phoneSet.add(cCanon);
      if (cCanon && cCanon.startsWith("55") && cCanon.length === 13) {
        phoneSet.add(`55${cCanon.slice(2, 4)}${cCanon.slice(5)}`);
      }
    }

    const internalAlertKinds = [...INTERNAL_PARTNER_ALERT_KINDS];
    const phoneList = Array.from(phoneSet);
    const conditions = [];
    if (client) {
      // NEVER pull internal partner alerts ("Mestre", etc.) into a client's chat via clientId!
      conditions.push(and(
        eq(whatsappMessagesTable.clientId, client.id),
        notInArray(whatsappMessagesTable.kind, internalAlertKinds),
      ));
    }
    if (demoLead) {
      conditions.push(eq(whatsappMessagesTable.demoLeadId, demoLead.id));
    }
    // Scope phone conditions strictly by direction so senderPhone === session.phone NEVER pulls
    // outbound messages addressed to OTHER clients into this conversation!
    if (phoneList.length > 0) {
      if (partner) {
        conditions.push(and(
          eq(whatsappMessagesTable.direction, "outbound"),
          inArray(whatsappMessagesTable.recipient, phoneList),
        ));
        conditions.push(and(
          eq(whatsappMessagesTable.direction, "inbound"),
          inArray(whatsappMessagesTable.senderPhone, phoneList),
        ));
      } else {
        conditions.push(and(
          eq(whatsappMessagesTable.direction, "outbound"),
          inArray(whatsappMessagesTable.recipient, phoneList),
          notInArray(whatsappMessagesTable.kind, internalAlertKinds),
        ));
        conditions.push(and(
          eq(whatsappMessagesTable.direction, "inbound"),
          inArray(whatsappMessagesTable.senderPhone, phoneList),
        ));
      }
    }

    if (conditions.length === 0) {
      res.json({ messages: [], client: null, partner: null, openTransactions: [], allTransactions: [] });
      return;
    }

    let messages: any[] = [];
    try {
      messages = await db.select({
        message: whatsappMessagesTable,
        txAmount: financialTransactionsTable.amount,
        txDueDate: financialTransactionsTable.dueDate,
        txDescription: financialTransactionsTable.description,
        txStatus: financialTransactionsTable.status,
      }).from(whatsappMessagesTable)
        .leftJoin(financialTransactionsTable, eq(whatsappMessagesTable.transactionId, financialTransactionsTable.id))
        .where(and(
          eq(whatsappMessagesTable.workspaceId, wsId),
          or(...conditions)
        ))
        .orderBy(asc(whatsappMessagesTable.createdAt));
    } catch (queryErr: any) {
      logger.warn({ queryErr: queryErr?.message }, "Failed to query messages with full table, ensuring columns");
      try {
        await pool.query(`
          ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS media_type TEXT;
          ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS media_url TEXT;
          ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS media_mime_type TEXT;
          ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS media_filename TEXT;
          ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS media_size INTEGER;
          ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS media_duration INTEGER;
          ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS demo_lead_id UUID;
          ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS cadence_step INTEGER;
        `);
        messages = await db.select({
          message: whatsappMessagesTable,
          txAmount: financialTransactionsTable.amount,
          txDueDate: financialTransactionsTable.dueDate,
          txDescription: financialTransactionsTable.description,
          txStatus: financialTransactionsTable.status,
        }).from(whatsappMessagesTable)
          .leftJoin(financialTransactionsTable, eq(whatsappMessagesTable.transactionId, financialTransactionsTable.id))
          .where(and(
            eq(whatsappMessagesTable.workspaceId, wsId),
            or(...conditions)
          ))
          .orderBy(asc(whatsappMessagesTable.createdAt));
      } catch (retryErr) {
        logger.error({ retryErr }, "Fallback for messages query without full table select");
        const fallbackMsgs = await db.select({
          id: whatsappMessagesTable.id,
          workspaceId: whatsappMessagesTable.workspaceId,
          clientId: whatsappMessagesTable.clientId,
          transactionId: whatsappMessagesTable.transactionId,
          recipient: whatsappMessagesTable.recipient,
          senderPhone: whatsappMessagesTable.senderPhone,
          senderName: whatsappMessagesTable.senderName,
          body: whatsappMessagesTable.body,
          kind: whatsappMessagesTable.kind,
          direction: whatsappMessagesTable.direction,
          status: whatsappMessagesTable.status,
          dedupeKey: whatsappMessagesTable.dedupeKey,
          waMessageId: whatsappMessagesTable.waMessageId,
          isRead: whatsappMessagesTable.isRead,
          sentAt: whatsappMessagesTable.sentAt,
          createdAt: whatsappMessagesTable.createdAt,
          txAmount: financialTransactionsTable.amount,
          txDueDate: financialTransactionsTable.dueDate,
          txDescription: financialTransactionsTable.description,
          txStatus: financialTransactionsTable.status,
        }).from(whatsappMessagesTable)
          .leftJoin(financialTransactionsTable, eq(whatsappMessagesTable.transactionId, financialTransactionsTable.id))
          .where(and(
            eq(whatsappMessagesTable.workspaceId, wsId),
            or(...conditions)
          ))
          .orderBy(asc(whatsappMessagesTable.createdAt));

        messages = fallbackMsgs.map(row => ({
          message: {
            id: row.id,
            workspaceId: row.workspaceId,
            clientId: row.clientId,
            transactionId: row.transactionId,
            recipient: row.recipient,
            senderPhone: row.senderPhone,
            senderName: row.senderName,
            body: row.body,
            kind: row.kind,
            direction: row.direction,
            status: row.status,
            dedupeKey: row.dedupeKey,
            waMessageId: row.waMessageId,
            isRead: row.isRead,
            sentAt: row.sentAt,
            createdAt: row.createdAt,
            mediaType: null,
            mediaUrl: null,
            mediaMimeType: null,
            mediaFilename: null,
            mediaSize: null,
            mediaDuration: null,
          },
          txAmount: row.txAmount,
          txDueDate: row.txDueDate,
          txDescription: row.txDescription,
          txStatus: row.txStatus,
        }));
      }
    }

    const unreadIds = messages
      .filter(({ message }) => message.direction === "inbound" && !message.isRead)
      .map(({ message }) => message.id);

    if (unreadIds.length > 0) {
      void db.update(whatsappMessagesTable)
        .set({ isRead: true, updatedAt: new Date() })
        .where(and(eq(whatsappMessagesTable.workspaceId, wsId), inArray(whatsappMessagesTable.id, unreadIds)))
        .catch(err => logger.warn({ err }, "Failed to mark messages as read"));
    }

    let allTransactions: any[] = [];
    if (client) {
      allTransactions = await db.select().from(financialTransactionsTable)
        .where(and(
          eq(financialTransactionsTable.workspaceId, wsId),
          eq(financialTransactionsTable.clientId, client.id),
          eq(financialTransactionsTable.type, "inflow")
        ))
        .orderBy(asc(financialTransactionsTable.dueDate));
    } else if (partner) {
      const pUserId = partner.userId || partner.id;
      allTransactions = await db.select().from(financialTransactionsTable)
        .where(and(
          eq(financialTransactionsTable.workspaceId, wsId),
          or(
            eq(financialTransactionsTable.partnerId, pUserId),
            ilike(financialTransactionsTable.description, `%${partner.name}%`)
          )
        ))
        .orderBy(desc(financialTransactionsTable.dueDate));
    }

    const openTransactions = allTransactions.filter(t => t.status === "pending");

    // Deduplicate messages by waMessageId / timestamp to avoid duplicate bubbles
    const seenMsg = new Set<string>();
    const deduplicatedMessages = messages
      .filter(({ message }) => {
        const k = message.waMessageId ? `wa:${message.waMessageId}` : (message.id ? `id:${message.id}` : `${message.direction}:${message.body}:${message.sentAt}`);
        if (seenMsg.has(k)) return false;
        seenMsg.add(k);
        return true;
      })
      .map(({ message, txAmount, txDueDate, txDescription, txStatus }) => ({
        ...message,
        transaction: message.transactionId ? {
          id: message.transactionId,
          amount: txAmount,
          dueDate: txDueDate,
          description: txDescription,
          status: txStatus,
        } : null,
      }));

    res.json({
      client,
      partner,
      isPartner: Boolean(partner),
      contactType: partner ? "partner" : (client ? "client" : "unknown"),
      phone: targetCanon || phone || contactPhone || "",
      messages: deduplicatedMessages,
      openTransactions,
      allTransactions,
    });
  } catch (error) {
    logger.error({ err: error, workspaceId: wsId, target }, "WhatsApp monitoring messages failed");
    res.status(500).json({ error: "Falha ao carregar mensagens da conversa" });
  }
});

async function resolveTargetDestination(wsId: string, target: string): Promise<{ clientId: string | null; destinationPhone: string | null }> {
  const cleanTarget = target.startsWith("client:") ? target.replace("client:", "")
    : target.startsWith("partner:") ? target.replace("partner:", "")
    : target.startsWith("phone:") ? target.replace("phone:", "")
    : target;

  const isUuid = z.string().uuid().safeParse(cleanTarget).success;
  let clientId: string | null = null;
  let destinationPhone: string | null = null;

  if (isUuid) {
    const [client] = await db.select().from(clientsTable)
      .where(and(eq(clientsTable.id, cleanTarget), eq(clientsTable.workspaceId, wsId))).limit(1);
    if (client) {
      clientId = client.id;
      destinationPhone = canonicalBrazilianPhone(client.phone) || normalizeWhatsAppPhone(client.phone);
    } else {
      const [contact] = await db.select().from(whatsappContactsTable)
        .where(and(eq(whatsappContactsTable.id, cleanTarget), eq(whatsappContactsTable.workspaceId, wsId))).limit(1);
      if (contact) {
        destinationPhone = canonicalBrazilianPhone(contact.phone) || normalizeWhatsAppPhone(contact.phone);
      } else {
        const [member] = await db.select().from(usersTable)
          .where(eq(usersTable.id, cleanTarget)).limit(1);
        if (member?.phone) {
          destinationPhone = canonicalBrazilianPhone(member.phone) || normalizeWhatsAppPhone(member.phone);
        }
      }
    }
  } else {
    destinationPhone = canonicalBrazilianPhone(cleanTarget) || normalizeWhatsAppPhone(cleanTarget);
    if (destinationPhone) {
      const allClients = await db.select().from(clientsTable).where(eq(clientsTable.workspaceId, wsId));
      const matched = allClients.find(c => phonesMatch(c.phone, destinationPhone));
      if (matched) {
        clientId = matched.id;
      }
    }
  }

  return { clientId, destinationPhone };
}

router.post("/monitoring/conversations/:target/messages", async (req, res) => {
  const wsId = workspaceId(req);
  const target = req.params.target;
  const parsed = z.object({
    text: z.string().trim().min(1).max(4000),
    transactionId: z.string().uuid().optional().nullable(),
  }).safeParse(req.body);

  if (!parsed.success) {
    res.status(400).json({ error: "Texto da mensagem é obrigatório" });
    return;
  }

  try {
    const { clientId, destinationPhone } = await resolveTargetDestination(wsId, target);

    if (!destinationPhone) {
      res.status(400).json({ error: "Número de telefone de destino inválido ou contato sem telefone cadastrado" });
      return;
    }

    const settings = await readSettings(wsId);
    const senderName = "Operador (Celular)";

    const created = await sendManualTextMessage(wsId, destinationPhone, parsed.data.text, {
      clientId,
      transactionId: parsed.data.transactionId ?? null,
      senderName,
    });

    res.status(201).json({ message: created });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Falha ao enviar mensagem";
    const status = message === "WhatsApp não conectado" ? 409 : 500;
    if (status === 500) logger.error({ err: error, workspaceId: wsId }, "Send manual WhatsApp message failed");
    res.status(status).json({ error: message });
  }
});

router.post("/monitoring/conversations/:target/send-media", mediaUpload.single("file"), async (req, res) => {
  const wsId = workspaceId(req);
  const target = String(req.params.target);
  const file = req.file;

  if (!file) {
    res.status(400).json({ error: "Arquivo de mídia não informado" });
    return;
  }

  const caption = typeof req.body.caption === "string" ? req.body.caption.trim() : undefined;
  const transactionId = typeof req.body.transactionId === "string" && z.string().uuid().safeParse(req.body.transactionId).success
    ? req.body.transactionId
    : null;

  try {
    const { clientId, destinationPhone } = await resolveTargetDestination(wsId, target);

    if (!destinationPhone) {
      res.status(400).json({ error: "Número de telefone de destino inválido ou contato sem telefone cadastrado" });
      return;
    }

    let mediaType: "image" | "audio" | "video" | "document" = "document";
    if (file.mimetype.startsWith("image/")) {
      mediaType = "image";
    } else if (file.mimetype.startsWith("audio/")) {
      mediaType = "audio";
    } else if (file.mimetype.startsWith("video/")) {
      mediaType = "video";
    }

    const senderName = "Operador (Celular)";

    const created = await sendManualMediaMessage(wsId, destinationPhone, {
      buffer: file.buffer,
      mimetype: file.mimetype,
      filename: file.originalname,
      caption,
      mediaType,
    }, {
      clientId,
      transactionId,
      senderName,
    });

    res.status(201).json({ ok: true, message: created });
  } catch (error: any) {
    const message = error instanceof Error ? error.message : "Falha ao enviar arquivo pelo WhatsApp";
    const status = message === "WhatsApp não conectado" ? 409 : 500;
    if (status === 500) logger.error({ err: error, workspaceId: wsId, target }, "Send WhatsApp media message failed");
    res.status(status).json({ error: message });
  }
});

router.get("/monitoring/media/:messageId", async (req, res) => {
  const wsId = workspaceId(req);
  const messageId = String(req.params.messageId);

  try {
    const [msg] = await db.select().from(whatsappMessagesTable)
      .where(and(eq(whatsappMessagesTable.workspaceId, wsId), eq(whatsappMessagesTable.id, messageId)))
      .limit(1);

    if (!msg || !msg.mediaUrl) {
      res.status(404).json({ error: "Mídia não encontrada para esta mensagem" });
      return;
    }

    const relPath = msg.mediaUrl.replace(/^\/uploads\//, "");
    const absPath = path.join(process.cwd(), "public", "uploads", relPath);

    try {
      await fs.access(absPath);
      if (msg.mediaMimeType) {
        res.setHeader("Content-Type", msg.mediaMimeType);
      }
      res.sendFile(absPath);
    } catch {
      res.status(404).json({ error: "Arquivo de mídia não encontrado no disco" });
    }
  } catch (error) {
    logger.error({ err: error, workspaceId: wsId, messageId }, "Serve WhatsApp media failed");
    res.status(500).json({ error: "Falha ao carregar mídia" });
  }
});

router.post("/monitoring/conversations/:target/send-pix", async (req, res) => {
  const wsId = workspaceId(req);
  const target = String(req.params.target);
  const parsed = z.object({
    transactionId: z.string().uuid().optional().nullable(),
    amountCents: z.number().int().min(0).optional(),
  }).safeParse(req.body);

  if (!parsed.success) {
    res.status(400).json({ error: "Parâmetros inválidos para envio de Pix" });
    return;
  }

  try {
    if (parsed.data.transactionId) {
      const result = await enqueueManualBilling(wsId, parsed.data.transactionId, { origin: "manual_ui" });
      if (!result.ok) {
        const httpStatus = result.notFound
          ? 404
          : result.conflict || result.reasonCode === "duplicada_barrada" || result.reasonCode === "whatsapp_desconectado"
            ? 409
            : 422;
        res.status(httpStatus).json({
          error: result.reason,
          reasonCode: result.reasonCode ?? null,
          errorCode: result.errorCode ?? null,
          message: result.message ?? null,
        });
        return;
      }
      res.json({ ok: true, message: result.message, created: result.created });
      return;
    }

    const { clientId, destinationPhone } = await resolveTargetDestination(wsId, target);
    if (!destinationPhone) {
      res.status(400).json({ error: "Número de telefone de destino inválido ou contato sem telefone cadastrado" });
      return;
    }

    const settings = await readSettings(wsId);
    const composed = composeDirectPixMessage(settings, { amountCents: parsed.data.amountCents });
    if (!composed) {
      res.status(422).json({ error: "Configure a chave Pix nas configurações antes de enviar o Pix" });
      return;
    }

    const messageId = randomUUID();
    const body = storedBody(composed);
    try {
      const outcome = await sendWhatsAppMessage(wsId, destinationPhone, composed, messageId);
      const [created] = await db.insert(whatsappMessagesTable).values({
        id: messageId,
        workspaceId: wsId,
        clientId,
        transactionId: null,
        dedupeKey: `outbound:${wsId}:${outcome.waMessageId ?? messageId}`,
        kind: "manual_billing",
        templateModel: "direct_pix",
        channel: "whatsapp",
        origin: "manual_ui",
        recipient: destinationPhone,
        senderName: settings?.assistantName?.trim() || "Nexus",
        direction: "outbound",
        body,
        status: "sent",
        attempts: 1,
        isRead: true,
        sentAt: new Date(),
        waMessageId: outcome.waMessageId,
      }).onConflictDoNothing().returning();

      res.json({ ok: true, message: created, pixCode: composed.pix?.code ?? null });
    } catch (sendErr) {
      const classified = classifyWhatsAppProviderError(sendErr);
      const now = new Date();
      await db.insert(whatsappMessagesTable).values({
        id: messageId,
        workspaceId: wsId,
        clientId,
        transactionId: null,
        dedupeKey: `outbound_err:${wsId}:${messageId}`,
        kind: "manual_billing",
        templateModel: "direct_pix",
        channel: "whatsapp",
        origin: "manual_ui",
        recipient: destinationPhone,
        senderName: settings?.assistantName?.trim() || "Nexus",
        direction: "outbound",
        body,
        status: classified.isDisconnected ? "not_sent" : "failed",
        blockReason: classified.isDisconnected ? "whatsapp_desconectado" : null,
        attempts: 1,
        failedAt: now,
        providerErrorCode: classified.code,
        providerErrorMessage: classified.message,
        lastError: classified.message,
      }).onConflictDoNothing();
      res.status(classified.isDisconnected ? 409 : 500).json({
        error: classified.message,
        errorCode: classified.code,
      });
    }
  } catch (error) {
    logger.error({ err: error, workspaceId: wsId }, "Monitoring send Pix failed");
    const msg = error instanceof Error ? error.message : "Falha ao enviar Pix para o cliente";
    res.status(msg === "WhatsApp não conectado" ? 409 : 500).json({ error: msg });
  }
});

router.post("/monitoring/conversations/:target/mark-paid", async (req, res) => {
  const wsId = workspaceId(req);
  const parsed = z.object({
    transactionId: z.string().uuid(),
    sendReceipt: z.boolean().optional(),
    sendClientMessage: z.boolean().optional(),
  }).safeParse(req.body);

  if (!parsed.success) {
    res.status(400).json({ error: "transactionId é obrigatório" });
    return;
  }

  try {
    const { transactionId, sendReceipt, sendClientMessage } = parsed.data;
    const effectiveSendReceipt = sendClientMessage ?? sendReceipt ?? true;
    const [tx] = await db.select().from(financialTransactionsTable)
      .where(and(eq(financialTransactionsTable.id, transactionId), eq(financialTransactionsTable.workspaceId, wsId))).limit(1);

    if (!tx) {
      res.status(404).json({ error: "Transação não encontrada" });
      return;
    }

    if (tx.status === "paid") {
      res.json({ ok: true, alreadyPaid: true, transaction: tx });
      return;
    }

    let clientMessageQueued = false;
    const updatedTx = await db.transaction(async (trx) => {
      const [paidRow] = await trx.update(financialTransactionsTable)
        .set({
          status: "paid",
          paidAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(
          eq(financialTransactionsTable.id, transactionId),
          eq(financialTransactionsTable.workspaceId, wsId),
          eq(financialTransactionsTable.status, "pending"),
        ))
        .returning();

      if (!paidRow) return null;

      if (paidRow.accountId) {
        const delta = paidRow.type === "inflow" ? paidRow.amount : -paidRow.amount;
        await trx.update(financialAccountsTable)
          .set({
            currentBalance: sql`${financialAccountsTable.currentBalance} + ${delta}`,
            updatedAt: new Date(),
          })
          .where(and(eq(financialAccountsTable.id, paidRow.accountId), eq(financialAccountsTable.workspaceId, wsId)));
      }

      if (paidRow.clientId) {
        clientMessageQueued = await enqueuePaymentReceipt(trx, wsId, paidRow, {
          sendClientReceipt: effectiveSendReceipt,
        });
      }

      return paidRow;
    });

    if (!updatedTx) {
      res.json({ ok: true, alreadyPaid: true, transaction: tx, clientMessageQueued: false });
      return;
    }

    triggerImmediateWorker();
    res.json({ ok: true, transaction: updatedTx, clientMessageQueued });
  } catch (error) {
    logger.error({ err: error, workspaceId: wsId }, "Failed to mark transaction as paid from monitoring");
    res.status(500).json({ error: "Falha ao registrar quitação da fatura" });
  }
});

router.post("/monitoring/conversations/:target/toggle-optin", async (req, res) => {
  const wsId = workspaceId(req);
  const target = req.params.target;
  const parsed = z.object({
    optIn: z.boolean(),
  }).safeParse(req.body);

  if (!parsed.success) {
    res.status(400).json({ error: "optIn é obrigatório" });
    return;
  }

  try {
    const isUuid = z.string().uuid().safeParse(target).success;
    let clientId: string | null = null;

    if (isUuid) {
      clientId = target;
    } else {
      const allClients = await db.select().from(clientsTable).where(eq(clientsTable.workspaceId, wsId));
      const found = allClients.find(c => phonesMatch(c.phone, target));
      if (found) clientId = found.id;
    }

    if (!clientId) {
      res.status(404).json({ error: "Cliente não encontrado para alterar opt-in" });
      return;
    }

    const [updated] = await db.update(clientsTable)
      .set({
        whatsappOptIn: parsed.data.optIn,
        whatsappOptInAt: parsed.data.optIn ? new Date() : null,
        updatedAt: new Date(),
      })
      .where(and(eq(clientsTable.id, clientId), eq(clientsTable.workspaceId, wsId)))
      .returning();

    res.json({ ok: true, client: updated });
  } catch (error) {
    logger.error({ err: error, workspaceId: wsId }, "Failed to toggle WhatsApp opt-in");
    res.status(500).json({ error: "Falha ao atualizar consentimento" });
  }
});

router.post("/monitoring/reconnect", async (req, res) => {
  const wsId = workspaceId(req);
  try {
    await connectWhatsApp(wsId, { manual: true });
    await waitForWhatsAppConnectInitialState(wsId, 5_000);
    const status = await getWhatsAppStatus(wsId);
    res.json({ ok: true, status });
  } catch (error) {
    logger.error({ err: error, workspaceId: wsId }, "Failed to reconnect WhatsApp from monitoring");
    res.status(500).json({ error: "Falha ao iniciar reconexão do WhatsApp" });
  }
});

export default router;
