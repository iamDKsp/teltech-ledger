// Pure, database-free business rules for client referrals (Indicações de Clientes) & monthly fee abonos.
// Shared between the DB service (referrals-domain.ts) and deterministic unit/acceptance tests.

import { formatDateISO, isAbonadoTransaction } from "./finance-format";

export const INDICACAO_STATUSES = [
  "aguardando_primeiro_pagamento",
  "abono_gerado",
  "abono_aplicado",
  "cancelada",
] as const;

export type IndicacaoStatus = (typeof INDICACAO_STATUSES)[number];

export interface ReferralTxLike {
  id: string;
  type: "inflow" | "outflow";
  status: string;
  abonado?: boolean | null;
  amount: number;
  dueDate: Date | string;
  paidAt?: Date | string | null;
  clientId?: string | null;
  saleId?: string | null;
  saleItemId?: string | null;
  revenueType?: string | null;
  isRecurring?: boolean | null;
  referenceMonth?: string | null;
  deletedAt?: Date | string | null;
}

/**
 * Returns true if the transaction represents a recurring subscription monthly fee (mensalidade),
 * and NOT a one-time setup/project entry.
 */
export function isRecurringMonthlyTransaction(
  tx: Pick<ReferralTxLike, "type" | "revenueType" | "isRecurring" | "deletedAt">,
  saleItemKind?: string | null,
): boolean {
  if (tx.deletedAt) return false;
  if (tx.type !== "inflow") return false;
  if (tx.revenueType === "one_time") return false;
  if (saleItemKind === "project") return false;
  return tx.revenueType === "recurring" || tx.isRecurring === true || saleItemKind === "subscription";
}

/**
 * Rule 3: The referral abono is triggered ONLY by the referred client's first actually PAID
 * recurring monthly fee (amount > 0, not abonado/free conversion month, not setup/one-time,
 * and fully settled with no open partial remainder).
 */
export function isQualifyingPaidFirstMonthlyFee(
  tx: ReferralTxLike,
  options: { saleItemKind?: string | null; hasPendingRemainderChild?: boolean } = {},
): boolean {
  if (!isRecurringMonthlyTransaction(tx, options.saleItemKind)) return false;
  if (tx.status !== "paid") return false;
  if (isAbonadoTransaction(tx)) return false;
  if (!Number.isFinite(tx.amount) || tx.amount <= 0) return false;
  if (options.hasPendingRemainderChild) return false;
  return true;
}

function txMonthKey(tx: Pick<ReferralTxLike, "referenceMonth" | "dueDate">): string {
  if (tx.referenceMonth && /^\d{4}-\d{2}$/.test(tx.referenceMonth)) {
    return tx.referenceMonth;
  }
  const iso = formatDateISO(tx.dueDate);
  return iso ? iso.slice(0, 7) : "";
}

/**
 * Rule 4: Locates the referrer's NEXT eligible pending monthly fee — strictly AFTER
 * the referrer's current monthly fee (never an overdue charge and never the current
 * cycle's monthly fee that is about to fall due).
 *
 * Returns `null` if no eligible future monthly fee has been generated yet (credit stays
 * stored as `abono_gerado` and will be applied automatically once generated).
 */
export function selectNextEligibleMonthlyChargeForAbono<T extends ReferralTxLike>(
  referrerTransactions: T[],
  referenceDateISO: string,
  saleItemKindsById?: ReadonlyMap<string, string>,
): T | null {
  const refMonth = referenceDateISO.slice(0, 7);

  // Only consider non-deleted, non-cancelled recurring monthly inflows of the referrer
  const recurring = referrerTransactions
    .filter((t) => {
      if (t.deletedAt || t.status === "cancelled") return false;
      const kind = t.saleItemId ? saleItemKindsById?.get(t.saleItemId) ?? null : null;
      return isRecurringMonthlyTransaction(t, kind);
    })
    .sort((a, b) => {
      const da = formatDateISO(a.dueDate) ?? "";
      const db = formatDateISO(b.dueDate) ?? "";
      return da.localeCompare(db);
    });

  if (recurring.length === 0) return null;

  // Determine the referrer's current monthly cycle anchor:
  // 1. If the referrer has ANY recurring charge in the current calendar month (paid, overdue, due today, or due later this month),
  //    that cycle (`refMonth`) is their current monthly fee. Eligible charges must be strictly AFTER `refMonth` and strictly AFTER `referenceDateISO`.
  const currentMonthCharges = recurring.filter((t) => txMonthKey(t) === refMonth);

  let anchorMonth: string;
  let anchorDueISO: string;

  if (currentMonthCharges.length > 0) {
    anchorMonth = refMonth;
    const latestCurrentDue = formatDateISO(currentMonthCharges[currentMonthCharges.length - 1].dueDate) ?? referenceDateISO;
    anchorDueISO = latestCurrentDue > referenceDateISO ? latestCurrentDue : referenceDateISO;
  } else {
    // 2. No charge in `refMonth`: exclude all past/today charges (due <= refDate).
    //    If the earliest strictly-future recurring charge is still pending, it is the referrer's
    //    current upcoming monthly fee ("mensalidade atual que está para vencer"), so skip it.
    const strictlyFuture = recurring.filter((t) => {
      const due = formatDateISO(t.dueDate);
      return Boolean(due && due > referenceDateISO);
    });
    if (strictlyFuture.length === 0) return null;

    const firstFuture = strictlyFuture[0];
    anchorMonth = txMonthKey(firstFuture);
    anchorDueISO = formatDateISO(firstFuture.dueDate) ?? referenceDateISO;
  }

  // Pick the first PENDING (non-abonado) recurring monthly fee strictly after the current cycle anchor
  const candidate = recurring.find((t) => {
    if (t.status !== "pending" || isAbonadoTransaction(t)) return false;
    const due = formatDateISO(t.dueDate);
    const month = txMonthKey(t);
    if (!due) return false;
    return due > referenceDateISO && due > anchorDueISO && month > anchorMonth;
  });

  return candidate ?? null;
}

/**
 * An applied abono is considered already consumed once its abonado transaction's
 * due date has strictly passed (`dueDate < referenceDateISO`).
 * If the abono is still stored as credit (`abono_gerado`, no tx) or attached to a
 * future/today monthly fee (`dueDate >= referenceDateISO`), it has NOT been consumed yet.
 */
export function isAbonoConsumed(
  abonadoTx: Pick<ReferralTxLike, "dueDate" | "deletedAt" | "status"> | null | undefined,
  referenceDateISO: string,
): boolean {
  if (!abonadoTx || abonadoTx.deletedAt || abonadoTx.status === "cancelled") {
    return false;
  }
  const due = formatDateISO(abonadoTx.dueDate);
  if (!due) return false;
  return due < referenceDateISO;
}

/**
 * Formats the mandatory audit/registration reason on an abonado monthly fee:
 * identifies which referred client generated the abono and when they paid.
 */
export function buildAbonoReason(input: {
  referredClientName: string;
  paidAtISO: string;
}): string {
  const [y, m, d] = input.paidAtISO.slice(0, 10).split("-");
  const paidBR = y && m && d ? `${d}/${m}/${y}` : input.paidAtISO;
  return `Abono por indicação do cliente ${input.referredClientName} — 1ª mensalidade paga em ${paidBR} (${input.paidAtISO.slice(0, 10)})`;
}

/**
 * Resolves the effective reference calendar date (YYYY-MM-DD) for evaluating
 * which monthly fee of the referrer is the "current" vs "next" one:
 * uses max(todayISO, paidAtISO) so real-time/retroactive settlements never abonate
 * today's current/overdue bill, and future-dated test schedules advance cleanly.
 */
export function resolveReferralReferenceDateISO(todayISO: string, paidAtISO?: string | null): string {
  if (paidAtISO && paidAtISO > todayISO) {
    return paidAtISO;
  }
  return todayISO;
}
