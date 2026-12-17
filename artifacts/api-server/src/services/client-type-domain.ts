import {
  db,
  clientsTable,
  clientSalesTable,
  saleItemsTable,
  financialTransactionsTable,
  whatsappMessagesTable,
  type Client,
  type SaleItem,
} from "@workspace/db";
import { and, eq, gte, inArray, isNull, lt } from "drizzle-orm";
import {
  formatDateISO,
  isNonBillableClientType,
  todaySaoPauloISO,
  type ClientType,
} from "./finance-format";
import { firstOccurrenceOfDay, parseDay } from "./sales-schedule";
import { generateSubscriptionCharges } from "./sales-billing";

type Executor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Pure helper: computes the first post-conversion monthly due date strictly on or after
 * `conversionDate` — guaranteeing ZERO retroactive billing for the beta/courtesy period.
 */
export function resolvePostConversionStartDate(conversionDate: Date, billingDay: number): Date {
  const safeDay = Math.max(1, Math.min(31, Math.trunc(billingDay || 1)));
  return firstOccurrenceOfDay(conversionDate, safeDay, true);
}

/**
 * Pure transition planner (unit-testable, DB-free) that validates and describes
 * the exact side effects of changing `clientType`.
 */
export function planClientTypeTransition(input: {
  previousType: ClientType;
  nextType: ClientType;
  conversionDateISO?: string | null;
  todayISO?: string;
}): {
  changed: boolean;
  direction: "none" | "to_non_billable" | "to_normal" | "between_non_billable";
  effectiveConversionDateISO: string | null;
  shouldCancelFuturePending: boolean;
  shouldMarkContractsNonBillable: boolean;
  shouldReEnableContractsAndGenerateFromConversion: boolean;
  shouldPauseWhatsApp: boolean;
} {
  const todayISO = input.todayISO ?? todaySaoPauloISO();
  if (input.previousType === input.nextType) {
    return {
      changed: false,
      direction: "none",
      effectiveConversionDateISO: null,
      shouldCancelFuturePending: false,
      shouldMarkContractsNonBillable: false,
      shouldReEnableContractsAndGenerateFromConversion: false,
      shouldPauseWhatsApp: false,
    };
  }

  const prevNonBillable = isNonBillableClientType(input.previousType);
  const nextNonBillable = isNonBillableClientType(input.nextType);

  if (!prevNonBillable && nextNonBillable) {
    return {
      changed: true,
      direction: "to_non_billable",
      effectiveConversionDateISO: null,
      shouldCancelFuturePending: true,
      shouldMarkContractsNonBillable: true,
      shouldReEnableContractsAndGenerateFromConversion: false,
      shouldPauseWhatsApp: true,
    };
  }

  if (prevNonBillable && !nextNonBillable) {
    const convISO = input.conversionDateISO && /^\d{4}-\d{2}-\d{2}$/.test(input.conversionDateISO)
      ? input.conversionDateISO
      : todayISO;
    return {
      changed: true,
      direction: "to_normal",
      effectiveConversionDateISO: convISO,
      shouldCancelFuturePending: false,
      shouldMarkContractsNonBillable: false,
      shouldReEnableContractsAndGenerateFromConversion: true,
      shouldPauseWhatsApp: false,
    };
  }

  return {
    changed: true,
    direction: "between_non_billable",
    effectiveConversionDateISO: null,
    shouldCancelFuturePending: true,
    shouldMarkContractsNonBillable: true,
    shouldReEnableContractsAndGenerateFromConversion: false,
    shouldPauseWhatsApp: true,
  };
}

export interface ClientTypeTransitionResult {
  client: Client;
  previousType: ClientType;
  newType: ClientType;
  direction: "none" | "to_non_billable" | "to_normal" | "between_non_billable";
  convertedToNormalAt: string | null;
  nonBillableContractsCount: number;
  reEnabledContractsCount: number;
  cancelledFutureTransactionsCount: number;
  cancelledFutureTransactionIds: string[];
  pausedOverdueTransactionsCount: number;
  preservedPaidTransactionsCount: number;
  pausedWhatsAppMessagesCount: number;
  generatedChargesCount: number;
  firstGeneratedDueDate: string | null;
}

/**
 * Applies a `clientType` transition atomically inside an existing Drizzle transaction:
 *
 * - `normal -> beta_tester / cortesia / interno / teste`:
 *   - Client stays active (keeps full product access);
 *   - Contracts (`client_sales` & `sale_items`) stay as non-billable historical references (`isBillable = false`);
 *   - Future pending charges (`dueDate >= today`) are cancelled (`status = 'cancelled'`, `pauseBilling = true`);
 *   - Any remaining overdue pending charges have `pauseBilling = true` (excluded from overdue/WhatsApp);
 *   - Historical paid transactions are 100% preserved untouched;
 *   - Queued outbound WhatsApp billing messages are cancelled as `not_sent` (`cliente_beta_tester`).
 *
 * - `beta_tester / cortesia / interno / teste -> normal`:
 *   - Records `convertedToNormalAt` (`data_conversao`, default today);
 *   - Re-enables active reference contracts (`isBillable = true`);
 *   - Sets `startDate = resolvePostConversionStartDate(conversionDate, billingDay)` and generates
 *     recurring monthly charges strictly from `conversionDate` forward (ZERO retroactive billing).
 */
export async function applyClientTypeTransitionInTx(
  tx: Executor,
  input: {
    workspaceId: string;
    client: Client;
    nextType: ClientType;
    conversionDateISO?: string | null;
    generateChargesOnConvertToNormal?: boolean;
    reason?: string | null;
    todayISO?: string;
  },
): Promise<ClientTypeTransitionResult> {
  const previousType = (input.client.clientType ?? "normal") as ClientType;
  const todayISO = input.todayISO ?? todaySaoPauloISO();
  const plan = planClientTypeTransition({
    previousType,
    nextType: input.nextType,
    conversionDateISO: input.conversionDateISO,
    todayISO,
  });

  const now = new Date();
  const todayStart = new Date(`${todayISO}T00:00:00.000-03:00`);

  if (!plan.changed) {
    return {
      client: input.client,
      previousType,
      newType: input.nextType,
      direction: "none",
      convertedToNormalAt: formatDateISO(input.client.convertedToNormalAt),
      nonBillableContractsCount: 0,
      reEnabledContractsCount: 0,
      cancelledFutureTransactionsCount: 0,
      cancelledFutureTransactionIds: [],
      pausedOverdueTransactionsCount: 0,
      preservedPaidTransactionsCount: 0,
      pausedWhatsAppMessagesCount: 0,
      generatedChargesCount: 0,
      firstGeneratedDueDate: null,
    };
  }

  // Count historical paid inflows to report preservation clearly
  const paidRows = await tx
    .select({ id: financialTransactionsTable.id })
    .from(financialTransactionsTable)
    .where(
      and(
        eq(financialTransactionsTable.workspaceId, input.workspaceId),
        eq(financialTransactionsTable.clientId, input.client.id),
        eq(financialTransactionsTable.type, "inflow"),
        eq(financialTransactionsTable.status, "paid"),
        isNull(financialTransactionsTable.deletedAt),
      ),
    );

  if (plan.direction === "to_non_billable" || plan.direction === "between_non_billable") {
    const [updatedClient] = await tx
      .update(clientsTable)
      .set({
        clientType: input.nextType,
        updatedAt: now,
      })
      .where(and(eq(clientsTable.id, input.client.id), eq(clientsTable.workspaceId, input.workspaceId)))
      .returning();

    // Mark active/paused sales & sale items as non-billable historical references (keep active so product reference stays)
    const updatedSales = await tx
      .update(clientSalesTable)
      .set({ isBillable: false, updatedAt: now })
      .where(
        and(
          eq(clientSalesTable.workspaceId, input.workspaceId),
          eq(clientSalesTable.clientId, input.client.id),
        ),
      )
      .returning({ id: clientSalesTable.id });

    const saleIds = updatedSales.map((s) => s.id);
    if (saleIds.length > 0) {
      await tx
        .update(saleItemsTable)
        .set({ isBillable: false, updatedAt: now })
        .where(and(eq(saleItemsTable.workspaceId, input.workspaceId), inArray(saleItemsTable.saleId, saleIds)));
    }

    // Cancel all future pending inflows (dueDate >= todayStart) while preserving paid history
    const cancelledFuture = await tx
      .update(financialTransactionsTable)
      .set({
        status: "cancelled",
        pauseBilling: true,
        updatedAt: now,
      })
      .where(
        and(
          eq(financialTransactionsTable.workspaceId, input.workspaceId),
          eq(financialTransactionsTable.clientId, input.client.id),
          eq(financialTransactionsTable.type, "inflow"),
          eq(financialTransactionsTable.status, "pending"),
          gte(financialTransactionsTable.dueDate, todayStart),
          isNull(financialTransactionsTable.deletedAt),
        ),
      )
      .returning({ id: financialTransactionsTable.id });

    // Pause WhatsApp billing on any older pending inflows (never charged or counted as overdue)
    const pausedOverdue = await tx
      .update(financialTransactionsTable)
      .set({
        pauseBilling: true,
        updatedAt: now,
      })
      .where(
        and(
          eq(financialTransactionsTable.workspaceId, input.workspaceId),
          eq(financialTransactionsTable.clientId, input.client.id),
          eq(financialTransactionsTable.type, "inflow"),
          eq(financialTransactionsTable.status, "pending"),
          lt(financialTransactionsTable.dueDate, todayStart),
          isNull(financialTransactionsTable.deletedAt),
        ),
      )
      .returning({ id: financialTransactionsTable.id });

    // Cancel queued outbound WhatsApp billing messages
    const blockReason = input.nextType === "beta_tester" ? "cliente_beta_tester" : "cliente_beta_tester";
    const blockDetail =
      input.nextType === "beta_tester"
        ? "Cliente classificado como beta_tester — cobranças WhatsApp bloqueadas"
        : `Cliente classificado como ${input.nextType} (não cobrável) — cobranças WhatsApp bloqueadas`;

    const pausedMessages = await tx
      .update(whatsappMessagesTable)
      .set({
        status: "not_sent",
        blockReason,
        lastError: blockDetail,
        cancelledAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(whatsappMessagesTable.workspaceId, input.workspaceId),
          eq(whatsappMessagesTable.clientId, input.client.id),
          eq(whatsappMessagesTable.direction, "outbound"),
          inArray(whatsappMessagesTable.kind, ["billing_before", "billing_due", "billing_overdue", "manual_billing"]),
          inArray(whatsappMessagesTable.status, ["queued", "retry", "processing"]),
        ),
      )
      .returning({ id: whatsappMessagesTable.id });

    return {
      client: updatedClient,
      previousType,
      newType: input.nextType,
      direction: plan.direction,
      convertedToNormalAt: formatDateISO(updatedClient.convertedToNormalAt),
      nonBillableContractsCount: saleIds.length,
      reEnabledContractsCount: 0,
      cancelledFutureTransactionsCount: cancelledFuture.length,
      cancelledFutureTransactionIds: cancelledFuture.map((t) => t.id),
      pausedOverdueTransactionsCount: pausedOverdue.length,
      preservedPaidTransactionsCount: paidRows.length,
      pausedWhatsAppMessagesCount: pausedMessages.length,
      generatedChargesCount: 0,
      firstGeneratedDueDate: null,
    };
  }

  // Case: non-billable (beta_tester / cortesia / interno / teste) -> normal
  const conversionDate = parseDay(plan.effectiveConversionDateISO!) ?? parseDay(todayISO)!;

  const [updatedClient] = await tx
    .update(clientsTable)
    .set({
      clientType: "normal",
      convertedToNormalAt: conversionDate,
      updatedAt: now,
    })
    .where(and(eq(clientsTable.id, input.client.id), eq(clientsTable.workspaceId, input.workspaceId)))
    .returning();

  // Re-enable active sales & subscription items as billable starting STRICTLY from conversionDate forward
  const activeSales = await tx
    .select()
    .from(clientSalesTable)
    .where(
      and(
        eq(clientSalesTable.workspaceId, input.workspaceId),
        eq(clientSalesTable.clientId, input.client.id),
        eq(clientSalesTable.status, "active"),
      ),
    );

  let reEnabledContractsCount = 0;
  let generatedChargesCount = 0;
  let firstGeneratedDueDate: string | null = null;

  for (const sale of activeSales) {
    if (!sale.isBillable) {
      await tx
        .update(clientSalesTable)
        .set({ isBillable: true, updatedAt: now })
        .where(eq(clientSalesTable.id, sale.id));
      reEnabledContractsCount += 1;
    }

    const items = await tx
      .select()
      .from(saleItemsTable)
      .where(
        and(
          eq(saleItemsTable.workspaceId, input.workspaceId),
          eq(saleItemsTable.saleId, sale.id),
          eq(saleItemsTable.status, "active"),
        ),
      );

    for (const item of items) {
      if (item.kind !== "subscription") {
        if (!item.isBillable) {
          await tx
            .update(saleItemsTable)
            .set({ isBillable: true, updatedAt: now })
            .where(eq(saleItemsTable.id, item.id));
        }
        continue;
      }

      const nextStartDate = resolvePostConversionStartDate(conversionDate, item.billingDay);
      const effectiveStart =
        item.startDate && new Date(item.startDate).getTime() > nextStartDate.getTime()
          ? new Date(item.startDate)
          : nextStartDate;

      const [updatedItem] = await tx
        .update(saleItemsTable)
        .set({
          isBillable: true,
          startDate: effectiveStart,
          generatedThrough: null,
          updatedAt: now,
        })
        .where(eq(saleItemsTable.id, item.id))
        .returning();

      if (
        input.generateChargesOnConvertToNormal !== false &&
        updatedItem.billingSource === "ledger" &&
        updatedClient.status === "active"
      ) {
        const created = await generateSubscriptionCharges(
          tx,
          updatedItem as SaleItem,
          {
            workspaceId: input.workspaceId,
            saleId: sale.id,
            clientId: updatedClient.id,
            clientName: updatedClient.name,
            projectId: sale.projectId ?? updatedClient.projectId ?? null,
          },
          conversionDate,
        );
        generatedChargesCount += created;
        if (created > 0) {
          const iso = formatDateISO(effectiveStart);
          if (iso && (!firstGeneratedDueDate || iso < firstGeneratedDueDate)) {
            firstGeneratedDueDate = iso;
          }
        }
      }
    }
  }

  return {
    client: updatedClient,
    previousType,
    newType: "normal",
    direction: "to_normal",
    convertedToNormalAt: formatDateISO(updatedClient.convertedToNormalAt),
    nonBillableContractsCount: 0,
    reEnabledContractsCount,
    cancelledFutureTransactionsCount: 0,
    cancelledFutureTransactionIds: [],
    pausedOverdueTransactionsCount: 0,
    preservedPaidTransactionsCount: paidRows.length,
    pausedWhatsAppMessagesCount: 0,
    generatedChargesCount,
    firstGeneratedDueDate,
  };
}
