import {
  db,
  clientsTable,
  financialAccountsTable,
  financialCategoriesTable,
  financialTransactionsTable,
  usersTable,
  workspaceMembersTable,
  whatsappContactsTable,
  whatsappMessagesTable,
  whatsappSettingsTable,
  type FinancialTransaction,
  type WhatsappSettings,
} from "@workspace/db";
import { and, eq, gte, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm";
import { logger } from "../lib/logger";
import {
  formatTimestampSaoPaulo,
  isNonBillableClientType,
} from "./finance-format";
import {
  canonicalBrazilianPhone,
  classifyWhatsAppProviderError,
  normalizeWhatsAppPhone,
  phonesMatch,
  restoreWhatsAppSessions,
  sendWhatsAppMessage,
  stopWhatsAppSessions,
  type OutboundMessage,
} from "./whatsapp-session";
import {
  ACTIVE_BILLING_DB_STATUSES,
  SENT_DB_STATUSES,
  deliverBillingMessage,
  dispatchBillingMessage,
  isBillingMessageRow,
  runDailyBillingRule,
  type BillingBlockReason,
  type BillingOrigin,
} from "./whatsapp-billing-monitor";
import {
  composeBilling,
  composeExpensePaid,
  composeExpenseRegistered,
  composeIncomeRegistered,
  composePaymentAlert,
  composeReceipt,
  composeWithdrawal,
  dayDifference,
  dueDay,
  saoPauloNow,
  storedBody,
  type BillingKind,
  type InternalRecipient,
} from "./whatsapp-compose";
import {
  ensureDemoLeadsSchema,
  enqueueDueLeadCadenceMessages,
  onLeadCadenceMessageSent,
  revalidateLeadCadenceMessage,
} from "./lead-cadence";

const MAX_DAILY_MESSAGES_PER_WORKSPACE = 100;
const MAX_ATTEMPTS = 5;

/** Kinds addressed exclusively to internal partners/team — NEVER linked to client chat threads. */
export const INTERNAL_PARTNER_ALERT_KINDS = [
  "withdrawal_alert",
  "payment_alert",
  "expense_registered",
  "expense_paid",
  "income_registered",
] as const;

export type { BillingKind };

async function loadBillingData(workspaceId: string, transactionId: string) {
  const [record] = await db.select({ transaction: financialTransactionsTable, client: clientsTable })
    .from(financialTransactionsTable)
    .leftJoin(clientsTable, eq(financialTransactionsTable.clientId, clientsTable.id))
    .where(and(eq(financialTransactionsTable.workspaceId, workspaceId), eq(financialTransactionsTable.id, transactionId)))
    .limit(1);
  return record ?? null;
}

async function loadSettings(exec: any, workspaceId: string): Promise<WhatsappSettings | undefined> {
  const [settings] = await exec.select().from(whatsappSettingsTable)
    .where(eq(whatsappSettingsTable.workspaceId, workspaceId)).limit(1);
  return settings;
}

type Topic = "withdrawals" | "payments" | "expenses" | "movements";

/**
 * Internal people who should hear about a topic. Reads whatsapp_contacts; the
 * legacy comma-separated list is only used while no contact was registered yet.
 */
export async function internalRecipients(
  exec: any,
  workspaceId: string,
  settings: WhatsappSettings | undefined,
  topic: Topic,
): Promise<InternalRecipient[]> {
  const contacts: (typeof whatsappContactsTable.$inferSelect)[] = await exec.select().from(whatsappContactsTable)
    .where(eq(whatsappContactsTable.workspaceId, workspaceId));

  if (contacts.length === 0) {
    if (settings?.internalAlertPhone) {
      const legacy = settings.internalAlertPhone.split(/[,;\n\r\t]+/)
        .map((value: string) => normalizeWhatsAppPhone(value.trim()))
        .filter((phone: string | null): phone is string => Boolean(phone));
      return Array.from(new Set(legacy)).map((phone) => ({ phone, name: "equipe", nickname: null, userId: null }));
    }
    // Fallback: look up workspace members who are partners / owners / admins with phone numbers
    try {
      const partnerMembers = await exec.select({ name: usersTable.name, phone: usersTable.phone, id: usersTable.id })
        .from(workspaceMembersTable)
        .innerJoin(usersTable, eq(workspaceMembersTable.userId, usersTable.id))
        .where(and(
          eq(workspaceMembersTable.workspaceId, workspaceId),
          inArray(workspaceMembersTable.role, ["owner", "admin", "ceo", "cto"]),
        ));
      return partnerMembers
        .map((m: any) => ({ phone: normalizeWhatsAppPhone(m.phone), name: m.name, nickname: null, userId: m.id }))
        .filter((m: any): m is InternalRecipient => Boolean(m.phone));
    } catch {
      return [];
    }
  }

  const seen = new Set<string>();
  const recipients: InternalRecipient[] = [];
  for (const contact of contacts) {
    if (!contact.active) continue;
    let shouldNotify = false;
    if (topic === "withdrawals") shouldNotify = contact.notifyWithdrawals ?? true;
    else if (topic === "payments") shouldNotify = contact.notifyPayments ?? true;
    else if (topic === "expenses") shouldNotify = contact.notifyExpenses ?? true;
    else if (topic === "movements") shouldNotify = contact.notifyMovements ?? true;
    if (!shouldNotify) continue;

    const phone = normalizeWhatsAppPhone(contact.phone);
    if (!phone || seen.has(phone)) continue;
    seen.add(phone);
    recipients.push({ phone, name: contact.name, nickname: contact.nickname, userId: contact.userId });
  }
  return recipients;
}

export async function enqueueManualBilling(
  workspaceId: string,
  transactionId: string,
  options?: {
    origin?: BillingOrigin;
    templateModel?: string | null;
    customBody?: string | null;
    senderName?: string | null;
    processImmediately?: boolean;
    disconnectPolicy?: "auto" | "queue" | "not_sent";
  },
): Promise<{
  ok: boolean;
  notFound?: boolean;
  blocked?: boolean;
  conflict?: boolean;
  queued?: boolean;
  providerError?: boolean;
  reason?: string;
  reasonCode?: BillingBlockReason;
  errorCode?: string;
  message?: typeof whatsappMessagesTable.$inferSelect;
  created?: boolean;
}> {
  return dispatchBillingMessage({
    workspaceId,
    transactionId,
    origin: options?.origin ?? "manual_ui",
    kind: "manual_billing",
    templateModel: options?.templateModel ?? null,
    customBody: options?.customBody ?? null,
    senderName: options?.senderName ?? null,
    processImmediately: options?.processImmediately ?? true,
    disconnectPolicy: options?.disconnectPolicy ?? "auto",
  });
}

/** Puts a failed, not_sent, cancelled, or skipped message back in the outbox (it is revalidated before sending). */
export async function requeueMessage(workspaceId: string, messageId: string): Promise<{ ok: boolean; reason?: string }> {
  const [message] = await db.select().from(whatsappMessagesTable)
    .where(and(eq(whatsappMessagesTable.id, messageId), eq(whatsappMessagesTable.workspaceId, workspaceId))).limit(1);
  if (!message) return { ok: false, reason: "Mensagem não encontrada" };
  if (!["failed", "skipped", "not_sent", "cancelled"].includes(message.status)) {
    return { ok: false, reason: "Somente mensagens com falha, canceladas ou não enviadas podem ser reenviadas" };
  }
  if (message.billingDedupeKey) {
    const [activeDup] = await db.select({ id: whatsappMessagesTable.id })
      .from(whatsappMessagesTable)
      .where(and(
        eq(whatsappMessagesTable.workspaceId, workspaceId),
        eq(whatsappMessagesTable.billingDedupeKey, message.billingDedupeKey),
        inArray(whatsappMessagesTable.status, [...ACTIVE_BILLING_DB_STATUSES]),
      ))
      .limit(1);
    if (activeDup) {
      return {
        ok: false,
        reason: "Já existe uma mensagem enviada ou na fila com a mesma chave de deduplicação hoje",
      };
    }
  }
  await db.update(whatsappMessagesTable).set({
    status: "queued",
    blockReason: null,
    attempts: 0,
    nextAttemptAt: new Date(),
    providerErrorCode: null,
    providerErrorMessage: null,
    lastError: null,
    failedAt: null,
    cancelledAt: null,
    updatedAt: new Date(),
  }).where(eq(whatsappMessagesTable.id, message.id));
  return { ok: true };
}

// The caller invokes this inside the same financial DB transaction that records
// the paid withdrawal, ensuring the alert row cannot exist without the ledger row.
export async function enqueueWithdrawalAlert(
  tx: any,
  workspaceId: string,
  transaction: FinancialTransaction,
  actorUserId: string | null,
): Promise<void> {
  if (transaction.type !== "outflow" || transaction.costType !== "partner_withdrawal" || transaction.status !== "paid") return;
  const settings = await loadSettings(tx, workspaceId);
  if (!settings?.withdrawalAlertsEnabled) return;
  const recipients = await internalRecipients(tx, workspaceId, settings, "withdrawals");
  if (!recipients.length) return;

  const [partner] = transaction.partnerId
    ? await tx.select({ name: usersTable.name }).from(usersTable).where(eq(usersTable.id, transaction.partnerId)).limit(1)
    : [];
  const [account] = transaction.accountId
    ? await tx.select({ name: financialAccountsTable.name, currentBalance: financialAccountsTable.currentBalance })
      .from(financialAccountsTable)
      .where(and(eq(financialAccountsTable.id, transaction.accountId), eq(financialAccountsTable.workspaceId, workspaceId)))
      .limit(1)
    : [];
  const [actor] = actorUserId
    ? await tx.select({ name: usersTable.name }).from(workspaceMembersTable)
      .innerJoin(usersTable, eq(workspaceMembersTable.userId, usersTable.id))
      .where(and(eq(workspaceMembersTable.workspaceId, workspaceId), eq(workspaceMembersTable.userId, actorUserId)))
      .limit(1)
    : [];

  for (const recipient of recipients) {
    const partnerPhone = canonicalBrazilianPhone(recipient.phone) || recipient.phone;
    const composed = composeWithdrawal(transaction, {
      recipient,
      partnerName: partner?.name ?? null,
      partnerUserId: transaction.partnerId ?? null,
      account: account ?? null,
      actorName: actor?.name ?? null,
    }, settings);
    await tx.insert(whatsappMessagesTable).values({
      workspaceId,
      transactionId: transaction.id,
      clientId: null,
      dedupeKey: `${workspaceId}:withdrawal:${transaction.id}:${partnerPhone}:paid`,
      kind: "withdrawal_alert",
      recipient: partnerPhone,
      body: composed.text,
    }).onConflictDoNothing();
  }
}

/**
 * Called when a client payment is confirmed. Queues the receipt for the client
 * and, when enabled, a "payment received" notice for the internal contacts.
 */
export async function enqueuePaymentReceipt(
  tx: any,
  workspaceId: string,
  transaction: FinancialTransaction,
  options: { sendClientReceipt?: boolean } = {},
): Promise<boolean> {
  if (transaction.type !== "inflow" || transaction.status !== "paid" || !transaction.clientId) return false;
  const [client] = await tx.select().from(clientsTable)
    .where(and(eq(clientsTable.id, transaction.clientId), eq(clientsTable.workspaceId, workspaceId)))
    .limit(1);
  if (!client) return false;
  const settings = await loadSettings(tx, workspaceId);

  if (settings?.paymentAlertsEnabled) {
    const recipients = await internalRecipients(tx, workspaceId, settings, "payments");
    if (recipients.length) {
      const [account] = transaction.accountId
        ? await tx.select({ name: financialAccountsTable.name }).from(financialAccountsTable)
          .where(and(eq(financialAccountsTable.id, transaction.accountId), eq(financialAccountsTable.workspaceId, workspaceId)))
          .limit(1)
        : [];
      for (const recipient of recipients) {
        const composed = composePaymentAlert(transaction, { recipient, clientName: client.name, account: account ?? null }, settings);
        const partnerPhone = canonicalBrazilianPhone(recipient.phone) || recipient.phone;
        // CRITICAL: clientId MUST be null on internal partner alerts so partner messages ("Mestre", etc.)
        // are NEVER grouped into or displayed inside the client's WhatsApp conversation!
        await tx.insert(whatsappMessagesTable).values({
          workspaceId,
          transactionId: transaction.id,
          clientId: null,
          dedupeKey: `${workspaceId}:payalert:${transaction.id}:${partnerPhone}`,
          kind: "payment_alert",
          recipient: partnerPhone,
          body: composed.text,
        }).onConflictDoNothing();
      }
    }
  }

  if (options.sendClientReceipt === false) return false;
  if (settings?.receiptEnabled === false) return false;
  if (client.status !== "active" || !client.whatsappOptIn) return false;
  const recipientRaw = normalizeWhatsAppPhone(client.phone);
  const recipient = recipientRaw ? (canonicalBrazilianPhone(recipientRaw) || recipientRaw) : null;
  if (!recipient) return false;
  await tx.insert(whatsappMessagesTable).values({
    workspaceId,
    transactionId: transaction.id,
    clientId: client.id,
    dedupeKey: `${workspaceId}:receipt:${transaction.id}`,
    kind: "payment_receipt",
    recipient,
    body: composeReceipt(transaction, client, settings).text,
  }).onConflictDoNothing();
  return true;
}

/**
 * Disparado ao registrar ou liquidar qualquer despesa (outflow).
 * Se status === "paid", avisa sobre o pagamento / baixa da despesa.
 * Se status === "pending" e isInitialRegistration === true, avisa sobre a despesa registrada a pagar.
 */
export async function enqueueExpenseAlert(
  tx: any,
  workspaceId: string,
  transaction: FinancialTransaction,
  actorUserId: string | null,
  isInitialRegistration = false,
): Promise<void> {
  if (transaction.type !== "outflow") return;
  const settings = await loadSettings(tx, workspaceId);
  if (settings && settings.expenseAlertsEnabled === false) return;

  const recipients = await internalRecipients(tx, workspaceId, settings, "expenses");
  if (!recipients.length) return;

  const [category] = transaction.categoryId
    ? await tx.select({ name: financialCategoriesTable.name })
        .from(financialCategoriesTable)
        .where(and(eq(financialCategoriesTable.id, transaction.categoryId), eq(financialCategoriesTable.workspaceId, workspaceId)))
        .limit(1)
    : [];

  const [account] = transaction.accountId
    ? await tx.select({ name: financialAccountsTable.name, currentBalance: financialAccountsTable.currentBalance })
        .from(financialAccountsTable)
        .where(and(eq(financialAccountsTable.id, transaction.accountId), eq(financialAccountsTable.workspaceId, workspaceId)))
        .limit(1)
    : [];

  const [actor] = actorUserId
    ? await tx.select({ name: usersTable.name })
        .from(workspaceMembersTable)
        .innerJoin(usersTable, eq(workspaceMembersTable.userId, usersTable.id))
        .where(and(eq(workspaceMembersTable.workspaceId, workspaceId), eq(workspaceMembersTable.userId, actorUserId)))
        .limit(1)
    : [];

  const isPaid = transaction.status === "paid";
  if (!isPaid && !isInitialRegistration) return;

  const kind = isPaid ? "expense_paid" : "expense_registered";

  for (const recipient of recipients) {
    const partnerPhone = canonicalBrazilianPhone(recipient.phone) || recipient.phone;
    const composed = isPaid
      ? composeExpensePaid(transaction, {
          recipient,
          categoryName: category?.name ?? null,
          account: account ?? null,
          actorName: actor?.name ?? null,
        }, settings)
      : composeExpenseRegistered(transaction, {
          recipient,
          categoryName: category?.name ?? null,
          account: account ?? null,
          actorName: actor?.name ?? null,
        }, settings);

    const dedupeKey = isPaid
      ? `${workspaceId}:expense_paid:${transaction.id}:${partnerPhone}`
      : `${workspaceId}:expense_reg:${transaction.id}:${partnerPhone}`;

    await tx.insert(whatsappMessagesTable).values({
      workspaceId,
      transactionId: transaction.id,
      clientId: null,
      dedupeKey,
      kind,
      recipient: partnerPhone,
      body: composed.text,
    }).onConflictDoNothing();
  }
}

/**
 * Disparado em movimentações financeiras gerais (ex: receitas avulsas, entradas registradas ou liquidadas).
 */
export async function enqueueMovementAlert(
  tx: any,
  workspaceId: string,
  transaction: FinancialTransaction,
  actorUserId: string | null,
  action: "registered" | "paid",
): Promise<void> {
  const settings = await loadSettings(tx, workspaceId);
  if (settings && settings.movementAlertsEnabled === false) return;

  const recipients = await internalRecipients(tx, workspaceId, settings, "movements");
  if (!recipients.length) return;

  const [account] = transaction.accountId
    ? await tx.select({ name: financialAccountsTable.name, currentBalance: financialAccountsTable.currentBalance })
        .from(financialAccountsTable)
        .where(and(eq(financialAccountsTable.id, transaction.accountId), eq(financialAccountsTable.workspaceId, workspaceId)))
        .limit(1)
    : [];

  const [actor] = actorUserId
    ? await tx.select({ name: usersTable.name })
        .from(workspaceMembersTable)
        .innerJoin(usersTable, eq(workspaceMembersTable.userId, usersTable.id))
        .where(and(eq(workspaceMembersTable.workspaceId, workspaceId), eq(workspaceMembersTable.userId, actorUserId)))
        .limit(1)
    : [];

  let clientName: string | null = null;
  if (transaction.clientId) {
    const [client] = await tx.select({ name: clientsTable.name }).from(clientsTable)
      .where(and(eq(clientsTable.id, transaction.clientId), eq(clientsTable.workspaceId, workspaceId)))
      .limit(1);
    clientName = client?.name ?? null;
  }

  for (const recipient of recipients) {
    const partnerPhone = canonicalBrazilianPhone(recipient.phone) || recipient.phone;
    if (transaction.type === "inflow") {
      if (action === "registered" && transaction.status === "pending") {
        const composed = composeIncomeRegistered(transaction, {
          recipient,
          clientName,
          account: account ?? null,
          actorName: actor?.name ?? null,
        }, settings);

        // CRITICAL: clientId MUST be null on internal partner alerts!
        await tx.insert(whatsappMessagesTable).values({
          workspaceId,
          transactionId: transaction.id,
          clientId: null,
          dedupeKey: `${workspaceId}:income_reg:${transaction.id}:${partnerPhone}`,
          kind: "income_registered",
          recipient: partnerPhone,
          body: composed.text,
        }).onConflictDoNothing();
      } else if (action === "paid" || transaction.status === "paid") {
        const composed = composePaymentAlert(transaction, {
          recipient,
          clientName: clientName ?? "Receita Avulsa",
          account: account ?? null,
        }, settings);

        // Share the same payalert dedupeKey prefix with enqueuePaymentReceipt so partners never get duplicates
        await tx.insert(whatsappMessagesTable).values({
          workspaceId,
          transactionId: transaction.id,
          clientId: null,
          dedupeKey: `${workspaceId}:payalert:${transaction.id}:${partnerPhone}`,
          kind: "payment_alert",
          recipient: partnerPhone,
          body: composed.text,
        }).onConflictDoNothing();
      }
    }
  }
}

async function enqueueDailyBilling(): Promise<number> {
  const results = await runDailyBillingRule({
    schedulerMode: true,
    processImmediately: false,
  });
  return results.filter((r) => r.queued).length;
}

async function claimNextMessage(): Promise<typeof whatsappMessagesTable.$inferSelect | null> {
  // The row lock allows multiple API replicas to share the same outbox safely.
  const claimed = await db.execute(sql`
    UPDATE whatsapp_messages SET status = 'processing', updated_at = NOW()
    WHERE id = (
      SELECT id FROM whatsapp_messages
      WHERE status IN ('queued', 'retry') AND next_attempt_at <= NOW()
      ORDER BY created_at ASC
      FOR UPDATE SKIP LOCKED LIMIT 1
    ) RETURNING id
  `);
  const id = claimed.rows[0]?.id as string | undefined;
  if (!id) return null;
  const [message] = await db.select().from(whatsappMessagesTable)
    .where(eq(whatsappMessagesTable.id, id)).limit(1);
  return message ?? null;
}

async function markSkipped(messageId: string, reason: string): Promise<void> {
  await db.update(whatsappMessagesTable)
    .set({ status: "skipped", lastError: reason, updatedAt: new Date() })
    .where(eq(whatsappMessagesTable.id, messageId));
}

type Validated = { recipient: string; body: string; message: OutboundMessage } | { skip: string };

function plain(recipient: string, body: string): Validated {
  return { recipient, body, message: { text: body } };
}

async function revalidate(message: typeof whatsappMessagesTable.$inferSelect): Promise<Validated> {
  if (["lead_cadence", "lead_reaccess", "lead_manual_step"].includes(message.kind)) {
    const res = await revalidateLeadCadenceMessage(message);
    if ("skip" in res) return res;
    return plain(res.recipient, res.body);
  }
  if (message.kind === "withdrawal_alert" || message.kind === "payment_alert") {
    const isWithdrawal = message.kind === "withdrawal_alert";
    if (!message.transactionId) return { skip: isWithdrawal ? "Retirada removida" : "Pagamento removido" };
    const settings = await loadSettings(db, message.workspaceId);
    const [transaction] = await db.select().from(financialTransactionsTable)
      .where(and(eq(financialTransactionsTable.id, message.transactionId), eq(financialTransactionsTable.workspaceId, message.workspaceId)))
      .limit(1);
    if (isWithdrawal) {
      if (!settings?.withdrawalAlertsEnabled) {
        return { skip: "Alertas de retirada desativados" };
      }
      const recipients = await internalRecipients(db, message.workspaceId, settings, "withdrawals");
      if (!recipients.some((recipient) => phonesMatch(recipient.phone, message.recipient))) {
        return { skip: "Contato interno removido, inativo ou sem este aviso ativado" };
      }
      if (!transaction || transaction.type !== "outflow" || transaction.status !== "paid" || transaction.costType !== "partner_withdrawal") {
        return { skip: "Retirada não está mais paga" };
      }
      // 5s grace tolerance avoids false skips from Node vs Postgres clock skew inside the same transaction
      if (transaction.updatedAt.getTime() > message.createdAt.getTime() + 5_000) {
        return { skip: "Retirada alterada após o registro do alerta" };
      }
    } else {
      if (!transaction || transaction.type !== "inflow" || transaction.status !== "paid") {
        return { skip: "Pagamento não está mais confirmado" };
      }
      // Accept payment_alert if enabled under paymentAlerts (client payment) OR movementAlerts (receita avulsa / geral)
      const allowedByPayment = Boolean(settings?.paymentAlertsEnabled) &&
        (await internalRecipients(db, message.workspaceId, settings, "payments")).some((r) => phonesMatch(r.phone, message.recipient));
      const allowedByMovement = (!transaction.clientId || message.dedupeKey.includes(":inflow_paid:")) &&
        settings?.movementAlertsEnabled !== false &&
        (await internalRecipients(db, message.workspaceId, settings, "movements")).some((r) => phonesMatch(r.phone, message.recipient));
      if (!allowedByPayment && !allowedByMovement) {
        return { skip: "Alertas de pagamento/movimentação desativados ou contato sem permissão" };
      }
    }
    // Keep the amount, account and balance snapshot captured in the ledger
    // transaction; only revalidate eligibility and current alert destination.
    return plain(message.recipient, message.body);
  }
  if (message.kind === "expense_registered" || message.kind === "expense_paid") {
    if (!message.transactionId) return { skip: "Despesa removida" };
    const settings = await loadSettings(db, message.workspaceId);
    if (settings && settings.expenseAlertsEnabled === false) {
      return { skip: "Alertas de despesas desativados" };
    }
    const recipients = await internalRecipients(db, message.workspaceId, settings, "expenses");
    if (!recipients.some((recipient) => phonesMatch(recipient.phone, message.recipient))) {
      return { skip: "Contato interno removido, inativo ou sem aviso de despesas" };
    }
    const [transaction] = await db.select().from(financialTransactionsTable)
      .where(and(eq(financialTransactionsTable.id, message.transactionId), eq(financialTransactionsTable.workspaceId, message.workspaceId)))
      .limit(1);
    if (!transaction || transaction.type !== "outflow" || transaction.status === "cancelled") {
      return { skip: "Despesa removida ou cancelada" };
    }
    if (message.kind === "expense_paid" && transaction.status !== "paid") {
      return { skip: "Despesa não está mais liquidada" };
    }
    return plain(message.recipient, message.body);
  }
  if (message.kind === "income_registered") {
    if (!message.transactionId) return { skip: "Receita removida" };
    const settings = await loadSettings(db, message.workspaceId);
    if (settings && settings.movementAlertsEnabled === false) {
      return { skip: "Alertas de movimentações desativados" };
    }
    const recipients = await internalRecipients(db, message.workspaceId, settings, "movements");
    if (!recipients.some((recipient) => phonesMatch(recipient.phone, message.recipient))) {
      return { skip: "Contato interno removido, inativo ou sem aviso de movimentações" };
    }
    const [transaction] = await db.select().from(financialTransactionsTable)
      .where(and(eq(financialTransactionsTable.id, message.transactionId), eq(financialTransactionsTable.workspaceId, message.workspaceId)))
      .limit(1);
    if (!transaction || transaction.type !== "inflow" || transaction.status === "cancelled") {
      return { skip: "Receita removida ou cancelada" };
    }
    return plain(message.recipient, message.body);
  }
  if (message.kind === "payment_receipt") {
    if (!message.transactionId || !message.clientId) return { skip: "Pagamento ou cliente removido" };
    const record = await loadBillingData(message.workspaceId, message.transactionId);
    if (!record) return { skip: "Pagamento removido" };
    const { transaction, client } = record;
    if (transaction.type !== "inflow" || transaction.status !== "paid") return { skip: "Pagamento não está mais confirmado" };
    if (!client || client.id !== message.clientId || client.workspaceId !== message.workspaceId ||
      client.status !== "active" || !client.whatsappOptIn) {
      return { skip: "Cliente sem consentimento ativo" };
    }
    const settings = await loadSettings(db, message.workspaceId);
    if (settings?.receiptEnabled === false) return { skip: "Confirmações de pagamento desativadas" };
    const recipient = normalizeWhatsAppPhone(client.phone);
    if (!recipient) return { skip: "Telefone do cliente inválido" };
    const body = composeReceipt(transaction, client, settings).text;
    return plain(recipient, body);
  }
  if (!["billing_before", "billing_due", "billing_overdue", "manual_billing"].includes(message.kind)) {
    return { skip: "Tipo de mensagem desconhecido" };
  }
  if (!message.transactionId || !message.clientId) return { skip: "Parcela ou cliente removido" };
  const record = await loadBillingData(message.workspaceId, message.transactionId);
  if (!record) return { skip: "Parcela removida" };
  const { transaction, client } = record;
  if (transaction.status === "abonado" || transaction.abonado) return { skip: "Mensalidade abonada por indicação" };
  if (transaction.type !== "inflow" || transaction.status !== "pending") return { skip: "Parcela já paga ou cancelada" };
  if (message.kind !== "manual_billing" && transaction.pauseBilling) return { skip: "Régua de cobrança pausada nesta parcela" };
  if (!client || client.id !== message.clientId || client.workspaceId !== message.workspaceId ||
    client.status !== "active" || !client.whatsappOptIn) {
    return { skip: "Cliente sem consentimento ativo" };
  }
  if (isNonBillableClientType(client.clientType)) {
    return { skip: `Cliente classificado como ${client.clientType} (não cobrável)` };
  }
  const recipient = normalizeWhatsAppPhone(client.phone);
  if (!recipient) return { skip: "Telefone do cliente inválido" };
  const settings = await loadSettings(db, message.workspaceId);
  if (message.kind !== "manual_billing") {
    if (!settings?.autoBillingEnabled) return { skip: "Cobrança automática desativada" };
    if (!message.dedupeKey.endsWith(`:${dueDay(transaction.dueDate)}`)) {
      return { skip: "Vencimento alterado após enfileiramento" };
    }
    const delta = dayDifference(dueDay(transaction.dueDate), saoPauloNow().date);
    if ((message.kind === "billing_before" && (settings.daysBeforeDue <= 0 || delta !== settings.daysBeforeDue)) ||
      (message.kind === "billing_due" && (!settings.sendOnDueDate || delta !== 0)) ||
      (message.kind === "billing_overdue" && (settings.daysAfterDue <= 0 || delta !== -settings.daysAfterDue))) {
      return { skip: "Vencimento alterado ou janela de envio encerrada" };
    }
  }
  const composed = composeBilling(message.kind as BillingKind, transaction, client, settings);
  return { recipient, body: storedBody(composed), message: composed };
}

async function deferMessage(
  message: typeof whatsappMessagesTable.$inferSelect,
  error: string,
  delayMs: number,
  countAttempt: boolean,
  providerCode?: string | null,
): Promise<void> {
  const attempts = message.attempts + (countAttempt ? 1 : 0);
  const maxAttempts = message.maxAttempts ?? MAX_ATTEMPTS;
  const now = new Date();
  await db.update(whatsappMessagesTable).set({
    status: attempts >= maxAttempts ? "failed" : "retry",
    attempts,
    nextAttemptAt: new Date(Date.now() + delayMs),
    providerErrorCode: providerCode ?? message.providerErrorCode ?? null,
    providerErrorMessage: error.slice(0, 500),
    failedAt: countAttempt ? now : message.failedAt,
    lastError: error.slice(0, 500),
    updatedAt: now,
  }).where(eq(whatsappMessagesTable.id, message.id));
}

const MAX_BATCH_PER_TICK = 8;
const INTER_MESSAGE_DELAY_MS = 900;

let workerBusy = false;
async function processNextMessage(): Promise<void> {
  if (workerBusy) return;
  workerBusy = true;
  try {
    // Recover claims left by a terminated process. Send calls have a 25s timeout,
    // so anything stuck in "processing" for > 2 minutes is genuinely orphaned.
    await db.update(whatsappMessagesTable)
      .set({ status: "retry", nextAttemptAt: new Date(), updatedAt: new Date() })
      .where(and(eq(whatsappMessagesTable.status, "processing"), lte(whatsappMessagesTable.updatedAt, new Date(Date.now() - 2 * 60_000))));

    for (let processed = 0; processed < MAX_BATCH_PER_TICK; processed++) {
      const message = await claimNextMessage();
      if (!message) break;

      if (isBillingMessageRow(message)) {
        const outcome = await deliverBillingMessage(message, { skipClaimUpdate: true });
        if (outcome?.blockReason === "whatsapp_desconectado") {
          break;
        }
        if (outcome?.status === "sent" && processed + 1 < MAX_BATCH_PER_TICK) {
          await new Promise((r) => setTimeout(r, INTER_MESSAGE_DELAY_MS));
        }
        continue;
      }

      const valid = await revalidate(message);
      if ("skip" in valid) {
        await markSkipped(message.id, valid.skip);
        continue;
      }
      const workspaceSettings = await loadSettings(db, message.workspaceId);
      const dailyLimit = workspaceSettings?.dailyMessageLimit ?? MAX_DAILY_MESSAGES_PER_WORKSPACE;
      const [daily] = await db.select({ total: sql<number>`count(*)::int` })
        .from(whatsappMessagesTable)
        .where(and(
          eq(whatsappMessagesTable.workspaceId, message.workspaceId),
          inArray(whatsappMessagesTable.status, [...SENT_DB_STATUSES]),
          gte(whatsappMessagesTable.sentAt, new Date(Date.now() - 24 * 60 * 60_000)),
        ));
      if ((daily?.total ?? 0) >= dailyLimit) {
        await deferMessage(message, "Limite diário de mensagens atingido", 60 * 60_000, false);
        continue;
      }
      // An inbound PARAR or a payment can arrive while the rate-limit query runs.
      // Refresh consent and transaction state at the last point before send.
      const finalCheck = await revalidate(message);
      if ("skip" in finalCheck) {
        await markSkipped(message.id, finalCheck.skip);
        continue;
      }
      try {
        const outcome = await sendWhatsAppMessage(message.workspaceId, finalCheck.recipient, finalCheck.message, message.id);
        await db.update(whatsappMessagesTable).set({
          recipient: canonicalBrazilianPhone(finalCheck.recipient) || finalCheck.recipient,
          body: finalCheck.body,
          status: "sent",
          attempts: message.attempts + 1,
          sentAt: new Date(),
          waMessageId: outcome.waMessageId,
          providerErrorCode: null,
          providerErrorMessage: null,
          lastError: outcome.fallbackReason ? `Botão de Pix indisponível; enviado como texto (${outcome.fallbackReason})`.slice(0, 500) : null,
          updatedAt: new Date(),
        }).where(eq(whatsappMessagesTable.id, message.id));
        if (["lead_cadence", "lead_reaccess", "lead_manual_step"].includes(message.kind)) {
          await onLeadCadenceMessageSent(message).catch((err) =>
            logger.error({ err, messageId: message.id }, "Failed to advance lead cadence after send"),
          );
        }
        // Small anti-spam spacing between consecutive outbound messages
        if (processed + 1 < MAX_BATCH_PER_TICK) {
          await new Promise((r) => setTimeout(r, INTER_MESSAGE_DELAY_MS));
        }
      } catch (error) {
        const classified = classifyWhatsAppProviderError(error);
        const backoff = classified.isDisconnected ? 60_000 : Math.min(60 * 60_000, 60_000 * 2 ** message.attempts);
        await deferMessage(
          message,
          classified.message,
          backoff,
          !classified.isDisconnected || !classified.retryable,
          classified.code,
        );
        logger.warn(
          { workspaceId: message.workspaceId, messageId: message.id, code: classified.code, reason: classified.message },
          "WhatsApp send deferred",
        );
        if (classified.isDisconnected) break;
      }
    }
  } finally {
    workerBusy = false;
  }
}

let schedulerTimer: ReturnType<typeof setInterval> | null = null;
let workerTimer: ReturnType<typeof setInterval> | null = null;
let sessionWatchdogTimer: ReturnType<typeof setInterval> | null = null;
let schedulerBusy = false;

interface SchedulerRuntimeState {
  startedAt: Date | null;
  lastTickAt: Date | null;
  lastTickOk: boolean | null;
  lastError: string | null;
  totalTicks: number;
  lastEnqueuedBilling: number;
  lastEnqueuedLeads: number;
  lastLoggedDaySP: string | null;
}

const schedulerState: SchedulerRuntimeState = {
  startedAt: null,
  lastTickAt: null,
  lastTickOk: null,
  lastError: null,
  totalTicks: 0,
  lastEnqueuedBilling: 0,
  lastEnqueuedLeads: 0,
  lastLoggedDaySP: null,
};

export function getBillingSchedulerTelemetry() {
  return {
    ativo: Boolean(schedulerTimer),
    worker_ativo: Boolean(workerTimer),
    intervalo_ms: 60_000,
    iniciado_em: formatTimestampSaoPaulo(schedulerState.startedAt),
    ultimo_ciclo_em: formatTimestampSaoPaulo(schedulerState.lastTickAt),
    ultimo_ciclo_ok: schedulerState.lastTickOk,
    ultimo_erro: schedulerState.lastError,
    total_ciclos: schedulerState.totalTicks,
    ultimo_enfileirados_cobranca: schedulerState.lastEnqueuedBilling,
    ultimo_enfileirados_leads: schedulerState.lastEnqueuedLeads,
  };
}

async function scheduleTick(): Promise<void> {
  if (schedulerBusy) return;
  schedulerBusy = true;
  const tickNow = new Date();
  const spDay = saoPauloNow(tickNow).date;
  let enqueuedBilling = 0;
  let enqueuedLeads = 0;
  try {
    try {
      enqueuedBilling = await enqueueDailyBilling();
    } catch (billingErr: any) {
      schedulerState.lastTickAt = tickNow;
      schedulerState.lastTickOk = false;
      schedulerState.lastError = billingErr?.message ?? String(billingErr);
      schedulerState.totalTicks += 1;
      logger.error({ err: billingErr }, "WhatsApp daily billing scheduler tick failed");
    }

    try {
      enqueuedLeads = await enqueueDueLeadCadenceMessages();
    } catch (leadsErr: any) {
      logger.error({ err: leadsErr }, "WhatsApp lead cadence scheduler tick failed");
    }

    schedulerState.lastTickAt = tickNow;
    if (schedulerState.lastError === null || enqueuedBilling >= 0) {
      schedulerState.lastTickOk = true;
      schedulerState.lastError = null;
    }
    schedulerState.totalTicks += 1;
    schedulerState.lastEnqueuedBilling = enqueuedBilling;
    schedulerState.lastEnqueuedLeads = enqueuedLeads;

    if (enqueuedBilling > 0 || enqueuedLeads > 0 || schedulerState.lastLoggedDaySP !== spDay) {
      schedulerState.lastLoggedDaySP = spDay;
      logger.info(
        {
          dateSP: spDay,
          hourSP: saoPauloNow(tickNow).hour,
          enqueuedBilling,
          enqueuedLeads,
          totalTicks: schedulerState.totalTicks,
        },
        "WhatsApp billing scheduler tick completed",
      );
    }

    if (enqueuedBilling > 0 || enqueuedLeads > 0) {
      triggerImmediateWorker();
    }
  } finally {
    schedulerBusy = false;
  }
}

export function triggerImmediateWorker(): void {
  void processNextMessage().catch((error) => logger.error({ err: error }, "WhatsApp immediate outbox worker failed"));
}

export async function startWhatsAppAutomation(): Promise<void> {
  if (schedulerTimer || workerTimer || sessionWatchdogTimer) return;
  await ensureDemoLeadsSchema();
  // One-time repair: detach historical internal partner alerts ("Mestre", etc.) that were
  // mistakenly tagged with a client_id so they never leak into client chat threads.
  await db.update(whatsappMessagesTable)
    .set({ clientId: null })
    .where(and(
      inArray(whatsappMessagesTable.kind, [...INTERNAL_PARTNER_ALERT_KINDS]),
      isNotNull(whatsappMessagesTable.clientId),
    ))
    .catch((err) => logger.warn({ err }, "Historical partner alert clientId cleanup warning"));
  try {
    await restoreWhatsAppSessions();
  } catch (error) {
    logger.warn({ err: error }, "Initial WhatsApp session restore failed; watchdog will retry");
  }
  // Quick follow-up restore after 5s in case DB schema sync was still finishing at boot
  const bootRetry = setTimeout(() => {
    void restoreWhatsAppSessions().catch((error) =>
      logger.warn({ err: error }, "Boot retry WhatsApp session restore failed")
    );
  }, 5_000);
  bootRetry.unref?.();

  schedulerState.startedAt = new Date();
  sessionWatchdogTimer = setInterval(() => {
    void restoreWhatsAppSessions().catch((error) =>
      logger.error({ err: error }, "WhatsApp session watchdog failed")
    );
  }, 15_000);
  schedulerTimer = setInterval(() => {
    void scheduleTick().catch((error) => logger.error({ err: error }, "WhatsApp scheduler failed"));
  }, 60_000);
  workerTimer = setInterval(() => {
    void processNextMessage().catch((error) => logger.error({ err: error }, "WhatsApp outbox worker failed"));
  }, 5_000);
  sessionWatchdogTimer.unref?.();
  schedulerTimer.unref?.();
  workerTimer.unref?.();
  logger.info({ schedulerIntervalMs: 60_000, workerIntervalMs: 5_000 }, "WhatsApp billing scheduler and outbox worker started");
  void scheduleTick().catch((error) => logger.error({ err: error }, "WhatsApp initial scheduler failed"));
  void processNextMessage().catch((error) => logger.error({ err: error }, "WhatsApp initial worker failed"));
}

export async function stopWhatsAppAutomation(): Promise<void> {
  if (sessionWatchdogTimer) clearInterval(sessionWatchdogTimer);
  if (schedulerTimer) clearInterval(schedulerTimer);
  if (workerTimer) clearInterval(workerTimer);
  sessionWatchdogTimer = null;
  schedulerTimer = null;
  workerTimer = null;
  await stopWhatsAppSessions();
}
