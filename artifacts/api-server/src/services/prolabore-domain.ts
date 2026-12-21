import { randomUUID } from "node:crypto";
import {
  db,
  financialAccountsTable,
  financialCategoriesTable,
  financialTransactionsTable,
  usersTable,
  workspaceMembersTable,
  type FinancialAccount,
  type FinancialTransaction,
} from "@workspace/db";
import { and, desc, eq, isNull } from "drizzle-orm";
import { recordFinanceAudit, type AuditActor } from "./finance-audit";
import { updateAccountBalance } from "./finance-domain";
import {
  FinanceDomainError,
  formatBRL,
  formatDateISO,
  formatTimestampSaoPaulo,
  isProLaboreTransaction,
  moneyFields,
  normalizePaymentMethodToDb,
  paginateList,
  parseIsoDateToNoonUtc,
  parseMoneyToCents,
  parseMonthParam,
  paymentMethodToMcp,
  txStatusToMcp,
} from "./finance-format";
import { formatAuditActorDisplay } from "./reserve-reconciliation-domain";
import { enqueueWithdrawalAlert, triggerImmediateWorker } from "./whatsapp-automation";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PARTNER_ROLES = new Set(["ceo", "cto", "owner"]);
const FOUNDER_EMAILS = new Set(["tarcisio@teltech.com.br", "lucas@teltech.com.br"]);

export interface PartnerMemberInfo {
  id: string;
  name: string;
  email: string;
  role: string;
}

export interface ProLaboreTransactionRow {
  transaction: FinancialTransaction;
  partnerName: string | null;
  partnerEmail: string | null;
  partnerRole: string | null;
  accountName: string | null;
}

export interface ProLaboreDeps {
  listPartners: (workspaceId: string) => Promise<PartnerMemberInfo[]>;
  listActiveAccounts: (workspaceId: string) => Promise<FinancialAccount[]>;
  findProLaboreCategoryId: (workspaceId: string) => Promise<string | null>;
  insertProLaboreAndDebit: (input: {
    workspaceId: string;
    partner: PartnerMemberInfo;
    account: FinancialAccount;
    categoryId: string | null;
    amountCents: number;
    date: Date;
    competencia: string;
    paymentMethodDb: "pix" | "boleto" | "credit_card" | "bank_transfer" | "cash";
    statusDb: "paid" | "pending";
    description: string;
    notes: string | null;
    silenciarNotificacoes: boolean;
    actor: AuditActor;
    paramsJson: Record<string, unknown>;
  }) => Promise<{ transaction: FinancialTransaction; accountAfter: FinancialAccount }>;
  listProLaboreTransactions: (workspaceId: string) => Promise<ProLaboreTransactionRow[]>;
  now: () => Date;
}

function normalizeToken(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

export function isEligibleProLaborePartner(member: PartnerMemberInfo): boolean {
  const emailLower = member.email.trim().toLowerCase();
  if (emailLower === "spiri@teltech.com.br") return false;
  return FOUNDER_EMAILS.has(emailLower) || PARTNER_ROLES.has(member.role.trim().toLowerCase());
}

/**
 * Resolves a partner strictly for pró-labore (Tarcísio CEO or Lucas CTO / workspace partners).
 * Rejects any unrecognized or non-partner value with a validation error naming `'socio'`.
 */
export function resolveProLaborePartner(
  members: readonly PartnerMemberInfo[],
  rawInput: unknown,
): PartnerMemberInfo {
  const partners = members.filter(isEligibleProLaborePartner);
  const allowedDisplay = partners.map((p) => `${p.name} (${p.role.toUpperCase()})`);

  if (typeof rawInput !== "string" || !rawInput.trim()) {
    throw new FinanceDomainError(
      "validacao",
      "Campo obrigatório 'socio' ausente ou inválido. Informe 'Tarcisio' (CEO) ou 'Lucas' (CTO).",
      { campo: "socio", permitidos: allowedDisplay },
    );
  }

  const raw = rawInput.trim();
  if (UUID_RE.test(raw)) {
    const byId = partners.find((p) => p.id === raw);
    if (byId) return byId;
    throw new FinanceDomainError(
      "validacao",
      `Valor inválido para o campo 'socio': "${raw}" não corresponde a um sócio elegível (Tarcísio CEO ou Lucas CTO).`,
      {
        campo: "socio",
        valor_recebido: raw,
        permitidos: partners.map((p) => ({ id: p.id, nome: p.name, papel: p.role, email: p.email })),
      },
    );
  }

  const lower = raw.toLowerCase();
  const byEmail = partners.find((p) => p.email.trim().toLowerCase() === lower);
  if (byEmail) return byEmail;

  const token = normalizeToken(raw);
  // Direct role match ("ceo", "cto")
  const byRole = partners.find((p) => normalizeToken(p.role) === token);
  if (byRole) return byRole;

  // Exact name match ("tarcisio", "lucas")
  const byExactName = partners.find((p) => normalizeToken(p.name) === token);
  if (byExactName) return byExactName;

  // Combined name + role ("tarcisio_ceo", "lucas_cto", "tarcisio_pereira")
  const byCombined = partners.find((p) => {
    const nameTok = normalizeToken(p.name);
    const roleTok = normalizeToken(p.role);
    const firstTok = nameTok.split("_")[0];
    return (
      token === `${nameTok}_${roleTok}` ||
      token === `${firstTok}_${roleTok}` ||
      (firstTok && token === firstTok) ||
      (nameTok.length >= 4 && (token.startsWith(`${nameTok}_`) || nameTok.startsWith(`${token}_`)))
    );
  });
  if (byCombined) return byCombined;

  throw new FinanceDomainError(
    "validacao",
    `Valor inválido para o campo 'socio': "${raw}". Apenas os sócios ${allowedDisplay.join(" ou ") || "Tarcísio (CEO) ou Lucas (CTO)"} podem registrar pró-labore.`,
    {
      campo: "socio",
      valor_recebido: raw,
      permitidos: partners.map((p) => ({ id: p.id, nome: p.name, papel: p.role, email: p.email })),
    },
  );
}

/**
 * Resolves the outflow bank account strictly by UUID or account name, or uses the primary active account when omitted.
 */
export function resolveProLaboreAccount(
  activeAccounts: readonly FinancialAccount[],
  rawInput: unknown,
): FinancialAccount {
  if (activeAccounts.length === 0) {
    throw new FinanceDomainError(
      "conflito_estado",
      "Nenhuma conta bancária ativa encontrada no workspace para registrar saída de pró-labore.",
      { campo: "conta_id" },
    );
  }

  if (rawInput === undefined || rawInput === null || String(rawInput).trim() === "") {
    return activeAccounts.find((a) => a.isDefault) ?? activeAccounts[0];
  }

  const raw = String(rawInput).trim();
  if (UUID_RE.test(raw)) {
    const byId = activeAccounts.find((a) => a.id === raw);
    if (byId) return byId;
    throw new FinanceDomainError(
      "validacao",
      `Conta de saída inválida no campo 'conta_id': "${raw}" não encontrada ou inativa.`,
      {
        campo: "conta_id",
        valor_recebido: raw,
        disponiveis: activeAccounts.map((a) => ({ id: a.id, nome: a.name, principal: a.isDefault })),
      },
    );
  }

  const slug = normalizeToken(raw);
  const exact = activeAccounts.find((a) => normalizeToken(a.name) === slug);
  if (exact) return exact;
  const partial = activeAccounts.find((a) => normalizeToken(a.name).includes(slug));
  if (partial) return partial;

  throw new FinanceDomainError(
    "validacao",
    `Conta de saída inválida no campo 'conta_id': "${raw}" não encontrada ou inativa.`,
    {
      campo: "conta_id",
      valor_recebido: raw,
      disponiveis: activeAccounts.map((a) => ({ id: a.id, nome: a.name, principal: a.isDefault })),
    },
  );
}

export function createDbProLaboreDeps(): ProLaboreDeps {
  return {
    now: () => new Date(),

    async listPartners(workspaceId) {
      return db
        .select({
          id: usersTable.id,
          name: usersTable.name,
          email: usersTable.email,
          role: workspaceMembersTable.role,
        })
        .from(workspaceMembersTable)
        .innerJoin(usersTable, eq(workspaceMembersTable.userId, usersTable.id))
        .where(eq(workspaceMembersTable.workspaceId, workspaceId));
    },

    async listActiveAccounts(workspaceId) {
      return db
        .select()
        .from(financialAccountsTable)
        .where(and(eq(financialAccountsTable.workspaceId, workspaceId), eq(financialAccountsTable.isActive, true)));
    },

    async findProLaboreCategoryId(workspaceId) {
      const cats = await db
        .select({ id: financialCategoriesTable.id, name: financialCategoriesTable.name })
        .from(financialCategoriesTable)
        .where(eq(financialCategoriesTable.workspaceId, workspaceId));
      const match = cats.find((c) => {
        const tok = normalizeToken(c.name);
        return tok === "pro_labore" || tok === "prolabore" || tok.includes("pro_labore");
      });
      return match?.id ?? null;
    },

    async insertProLaboreAndDebit(input) {
      const actorDisplay = formatAuditActorDisplay(input.actor);
      const result = await db.transaction(async (tx) => {
        const [created] = await tx
          .insert(financialTransactionsTable)
          .values({
            workspaceId: input.workspaceId,
            type: "outflow",
            status: input.statusDb,
            description: input.description,
            amount: input.amountCents,
            notes: input.notes,
            dueDate: input.date,
            paidAt: input.statusDb === "paid" ? input.date : null,
            paymentMethod: input.paymentMethodDb,
            accountId: input.account.id,
            costType: "partner_withdrawal",
            partnerId: input.partner.id,
            approvalStatus: "approved",
            isReimbursement: false,
            isRecurring: false,
            pauseBilling: true,
            categoryId: input.categoryId,
            referenceMonth: input.competencia,
            entryKind: "prolabore",
            excludeFromDre: false,
            actorLabel: actorDisplay,
          })
          .returning();

        let accountAfter = input.account;
        if (input.statusDb === "paid") {
          await updateAccountBalance(tx, input.account.id, -input.amountCents);
          const [refreshed] = await tx
            .select()
            .from(financialAccountsTable)
            .where(eq(financialAccountsTable.id, input.account.id))
            .limit(1);
          if (refreshed) accountAfter = refreshed;
        }

        await recordFinanceAudit(tx, {
          workspaceId: input.workspaceId,
          actor: input.actor,
          action: "prolabore_registered",
          entityType: "transaction",
          entityId: created.id,
          transactionId: created.id,
          paramsJson: input.paramsJson,
          afterJson: {
            id: created.id,
            natureza_lancamento: "pro_labore",
            tipo_custo_dre: "pro_labore_dividendos",
            socio: { id: input.partner.id, nome: input.partner.name, papel: input.partner.role },
            valor_centavos: created.amount,
            data: formatDateISO(created.dueDate),
            competencia: created.referenceMonth,
            conta_id: created.accountId,
            forma_pagamento: paymentMethodToMcp(created.paymentMethod),
            status: txStatusToMcp(created.status, created.abonado),
            registrado_por: actorDisplay,
          },
        });

        if (input.statusDb === "paid" && !input.silenciarNotificacoes) {
          await enqueueWithdrawalAlert(tx, input.workspaceId, created, input.actor.userId ?? null);
        }

        return { transaction: created, accountAfter };
      });

      if (input.statusDb === "paid" && !input.silenciarNotificacoes) {
        triggerImmediateWorker();
      }

      return result;
    },

    async listProLaboreTransactions(workspaceId) {
      const [rows, members] = await Promise.all([
        db
          .select({
            transaction: financialTransactionsTable,
            partnerName: usersTable.name,
            partnerEmail: usersTable.email,
            accountName: financialAccountsTable.name,
          })
          .from(financialTransactionsTable)
          .leftJoin(usersTable, eq(financialTransactionsTable.partnerId, usersTable.id))
          .leftJoin(financialAccountsTable, eq(financialTransactionsTable.accountId, financialAccountsTable.id))
          .where(
            and(
              eq(financialTransactionsTable.workspaceId, workspaceId),
              eq(financialTransactionsTable.type, "outflow"),
              isNull(financialTransactionsTable.deletedAt),
            ),
          )
          .orderBy(desc(financialTransactionsTable.dueDate), desc(financialTransactionsTable.createdAt)),
        db
          .select({
            userId: workspaceMembersTable.userId,
            role: workspaceMembersTable.role,
          })
          .from(workspaceMembersTable)
          .where(eq(workspaceMembersTable.workspaceId, workspaceId)),
      ]);

      const roleByUserId = new Map(members.map((m) => [m.userId, m.role]));
      return rows
        .filter((r) => isProLaboreTransaction(r.transaction))
        .map((r) => ({
          transaction: r.transaction,
          partnerName: r.partnerName ?? null,
          partnerEmail: r.partnerEmail ?? null,
          partnerRole: r.transaction.partnerId ? (roleByUserId.get(r.transaction.partnerId) ?? null) : null,
          accountName: r.accountName ?? null,
        }));
    },
  };
}

export interface PlanProLaboreResult {
  partner: PartnerMemberInfo;
  account: FinancialAccount;
  categoryId: string | null;
  amountCents: number;
  date: Date;
  dateISO: string;
  competencia: string;
  paymentMethodDb: "pix" | "boleto" | "credit_card" | "bank_transfer" | "cash";
  paymentMethodMcp: string;
  statusDb: "paid" | "pending";
  statusMcp: "liquidado" | "pendente";
  description: string;
  notes: string | null;
  silenciarNotificacoes: boolean;
  actorDisplay: string;
}

export async function planProLaboreRegistration(
  workspaceId: string,
  args: Record<string, unknown>,
  actor: AuditActor,
  deps: ProLaboreDeps = createDbProLaboreDeps(),
): Promise<PlanProLaboreResult> {
  const [members, activeAccounts, categoryId] = await Promise.all([
    deps.listPartners(workspaceId),
    deps.listActiveAccounts(workspaceId),
    deps.findProLaboreCategoryId(workspaceId),
  ]);

  const partner = resolveProLaborePartner(members, args.socio);

  let amountCents: number;
  try {
    amountCents = parseMoneyToCents({
      valor: args.valor as number | string | undefined,
      valor_centavos: args.valor_centavos as number | undefined,
      fieldName: "valor",
    });
  } catch (err) {
    if (err instanceof FinanceDomainError) {
      throw new FinanceDomainError(err.codigo, err.message, { ...(err.detalhes ?? {}), campo: args.valor_centavos !== undefined ? "valor_centavos" : "valor" });
    }
    throw err;
  }

  let date: Date;
  try {
    date = parseIsoDateToNoonUtc(args.data, "data");
  } catch (err) {
    if (err instanceof FinanceDomainError) {
      throw new FinanceDomainError(err.codigo, err.message, { ...(err.detalhes ?? {}), campo: "data" });
    }
    throw err;
  }
  const dateISO = formatDateISO(date)!;

  let competencia: string;
  if (args.competencia !== undefined && args.competencia !== null && String(args.competencia).trim() !== "") {
    const rawComp = String(args.competencia).trim();
    if (!/^\d{4}-\d{2}$/.test(rawComp)) {
      throw new FinanceDomainError("validacao", `Campo 'competencia' inválido ("${rawComp}"). Use o formato YYYY-MM.`, {
        campo: "competencia",
        valor_recebido: rawComp,
      });
    }
    const parsedMonth = parseMonthParam(rawComp);
    competencia = parsedMonth.key;
  } else {
    competencia = dateISO.slice(0, 7);
  }

  const account = resolveProLaboreAccount(activeAccounts, args.conta_id);

  let paymentMethodDb: "pix" | "boleto" | "credit_card" | "bank_transfer" | "cash" | null;
  try {
    paymentMethodDb = normalizePaymentMethodToDb(args.forma_pagamento as string | undefined);
  } catch (err) {
    if (err instanceof FinanceDomainError) {
      throw new FinanceDomainError(err.codigo, err.message, { ...(err.detalhes ?? {}), campo: "forma_pagamento" });
    }
    throw err;
  }
  if (!paymentMethodDb) {
    throw new FinanceDomainError("validacao", "Campo obrigatório 'forma_pagamento' ausente ou vazio.", {
      campo: "forma_pagamento",
      permitidos: ["pix", "transferencia", "dinheiro", "boleto", "cartao"],
    });
  }

  const rawStatus = typeof args.status === "string" && args.status.trim() ? args.status.trim().toLowerCase() : "liquidado";
  if (rawStatus !== "liquidado" && rawStatus !== "pendente") {
    throw new FinanceDomainError("validacao", `Valor inválido para o campo 'status': "${rawStatus}". Use 'liquidado' ou 'pendente'.`, {
      campo: "status",
      permitidos: ["liquidado", "pendente"],
    });
  }
  const statusDb: "paid" | "pending" = rawStatus === "pendente" ? "pending" : "paid";

  const description =
    typeof args.descricao === "string" && args.descricao.trim()
      ? args.descricao.trim()
      : `Pró-labore — ${partner.name} (${competencia})`;
  const notes = typeof args.observacao === "string" && args.observacao.trim() ? args.observacao.trim() : null;
  const silenciarNotificacoes = args.silenciar_notificacoes === true;
  const actorDisplay = formatAuditActorDisplay(actor);

  return {
    partner,
    account,
    categoryId,
    amountCents,
    date,
    dateISO,
    competencia,
    paymentMethodDb,
    paymentMethodMcp: paymentMethodToMcp(paymentMethodDb) ?? paymentMethodDb,
    statusDb,
    statusMcp: statusDb === "paid" ? "liquidado" : "pendente",
    description,
    notes,
    silenciarNotificacoes,
    actorDisplay,
  };
}

export function formatProLaboreItem(row: ProLaboreTransactionRow) {
  const tx = row.transaction;
  const refDate = tx.paidAt ?? tx.dueDate;
  const dataISO = formatDateISO(refDate);
  const competencia = tx.referenceMonth ?? dataISO?.slice(0, 7) ?? null;
  return {
    id: tx.id,
    socio: tx.partnerId
      ? {
          id: tx.partnerId,
          nome: row.partnerName ?? null,
          email: row.partnerEmail ?? null,
          papel: row.partnerRole ?? null,
        }
      : null,
    descricao: tx.description,
    ...moneyFields(tx.amount),
    data: dataISO,
    vencimento: formatDateISO(tx.dueDate),
    pago_em: formatTimestampSaoPaulo(tx.paidAt),
    competencia,
    conta: tx.accountId ? { id: tx.accountId, nome: row.accountName ?? null } : null,
    forma_pagamento: paymentMethodToMcp(tx.paymentMethod),
    status: txStatusToMcp(tx.status, tx.abonado),
    natureza_lancamento: "pro_labore" as const,
    tipo_custo_dre: "pro_labore_dividendos" as const,
    separado_despesa_operacional_dre: true,
    observacao: tx.notes ?? null,
    registrado_por: tx.actorLabel ?? null,
    criado_em: formatTimestampSaoPaulo(tx.createdAt),
  };
}

export async function listProLaboreReport(
  workspaceId: string,
  args: Record<string, unknown>,
  deps: ProLaboreDeps = createDbProLaboreDeps(),
) {
  const [members, rows] = await Promise.all([
    deps.listPartners(workspaceId),
    deps.listProLaboreTransactions(workspaceId),
  ]);

  const partners = members.filter(isEligibleProLaborePartner);

  let partnerFilter: PartnerMemberInfo | null = null;
  if (args.socio !== undefined && args.socio !== null && String(args.socio).trim() !== "") {
    partnerFilter = resolveProLaborePartner(members, args.socio);
  }

  let mesFilter: string | "todos";
  if (args.mes !== undefined && args.mes !== null && String(args.mes).trim() !== "") {
    const rawMes = String(args.mes).trim().toLowerCase();
    if (rawMes === "todos") {
      mesFilter = "todos";
    } else {
      try {
        mesFilter = parseMonthParam(rawMes, deps.now()).key;
      } catch (err) {
        if (err instanceof FinanceDomainError) {
          throw new FinanceDomainError(err.codigo, err.message, { ...(err.detalhes ?? {}), campo: "mes" });
        }
        throw err;
      }
    }
  } else {
    mesFilter = parseMonthParam(undefined, deps.now()).key;
  }

  const rawStatus = typeof args.status === "string" && args.status.trim() ? args.status.trim().toLowerCase() : "todos";
  if (!["liquidado", "pendente", "cancelado", "todos"].includes(rawStatus)) {
    throw new FinanceDomainError("validacao", `Valor inválido para o campo 'status': "${rawStatus}".`, {
      campo: "status",
      permitidos: ["liquidado", "pendente", "cancelado", "todos"],
    });
  }

  const getRowMonth = (tx: FinancialTransaction) => {
    if (tx.referenceMonth && /^\d{4}-\d{2}$/.test(tx.referenceMonth)) return tx.referenceMonth;
    const d = tx.status === "paid" && tx.paidAt ? formatDateISO(tx.paidAt) : formatDateISO(tx.dueDate);
    return d?.slice(0, 7) ?? "";
  };

  let filtered = rows;
  if (partnerFilter) {
    filtered = filtered.filter((r) => r.transaction.partnerId === partnerFilter!.id);
  }
  if (mesFilter !== "todos") {
    filtered = filtered.filter((r) => getRowMonth(r.transaction) === mesFilter);
  }
  if (rawStatus !== "todos") {
    const targetDb = rawStatus === "liquidado" ? "paid" : rawStatus === "pendente" ? "pending" : "cancelled";
    filtered = filtered.filter((r) => r.transaction.status === targetDb);
  }

  // Per-partner totals (always include all eligible partners if no partner filter, or the filtered partner)
  const partnerPool = partnerFilter ? [partnerFilter] : partners;
  const partnerTotalsMap = new Map<
    string,
    {
      socio_id: string;
      nome: string;
      email: string;
      papel: string;
      quantidade: number;
      totalCents: number;
      liquidadoCents: number;
      pendenteCents: number;
    }
  >();

  for (const p of partnerPool) {
    partnerTotalsMap.set(p.id, {
      socio_id: p.id,
      nome: p.name,
      email: p.email,
      papel: p.role,
      quantidade: 0,
      totalCents: 0,
      liquidadoCents: 0,
      pendenteCents: 0,
    });
  }

  const monthBuckets = new Map<
    string,
    { totalCents: number; quantidade: number; porSocio: Map<string, { socio_id: string; nome: string; totalCents: number; quantidade: number }> }
  >();

  let totalGeralCents = 0;
  let totalLiquidadoCents = 0;
  let totalPendenteCents = 0;

  for (const row of filtered) {
    const tx = row.transaction;
    if (tx.status === "cancelled") continue;

    totalGeralCents += tx.amount;
    if (tx.status === "paid") totalLiquidadoCents += tx.amount;
    else if (tx.status === "pending") totalPendenteCents += tx.amount;

    const pId = tx.partnerId ?? "sem_socio";
    let pBucket = partnerTotalsMap.get(pId);
    if (!pBucket) {
      pBucket = {
        socio_id: pId,
        nome: row.partnerName ?? "Sócio não identificado",
        email: row.partnerEmail ?? "",
        papel: row.partnerRole ?? "",
        quantidade: 0,
        totalCents: 0,
        liquidadoCents: 0,
        pendenteCents: 0,
      };
      partnerTotalsMap.set(pId, pBucket);
    }
    pBucket.quantidade += 1;
    pBucket.totalCents += tx.amount;
    if (tx.status === "paid") pBucket.liquidadoCents += tx.amount;
    else if (tx.status === "pending") pBucket.pendenteCents += tx.amount;

    const mKey = getRowMonth(tx) || "sem_mes";
    let mBucket = monthBuckets.get(mKey);
    if (!mBucket) {
      mBucket = { totalCents: 0, quantidade: 0, porSocio: new Map() };
      monthBuckets.set(mKey, mBucket);
    }
    mBucket.totalCents += tx.amount;
    mBucket.quantidade += 1;
    const ms = mBucket.porSocio.get(pId) ?? {
      socio_id: pId,
      nome: pBucket.nome,
      totalCents: 0,
      quantidade: 0,
    };
    ms.totalCents += tx.amount;
    ms.quantidade += 1;
    mBucket.porSocio.set(pId, ms);
  }

  const totaisPorSocio = Array.from(partnerTotalsMap.values()).map((b) => ({
    socio_id: b.socio_id,
    nome: b.nome,
    email: b.email,
    papel: b.papel,
    quantidade: b.quantidade,
    total: moneyFields(b.totalCents),
    total_liquidado: moneyFields(b.liquidadoCents),
    total_pendente: moneyFields(b.pendenteCents),
  }));

  const totaisPorMes = Array.from(monthBuckets.entries())
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([mes, b]) => ({
      mes,
      quantidade: b.quantidade,
      total: moneyFields(b.totalCents),
      por_socio: Array.from(b.porSocio.values()).map((ps) => ({
        socio_id: ps.socio_id,
        nome: ps.nome,
        quantidade: ps.quantidade,
        total: moneyFields(ps.totalCents),
      })),
    }));

  const formattedItems = filtered.map(formatProLaboreItem);
  const paged = paginateList(formattedItems, args.pagina as number | undefined, args.por_pagina as number | undefined);

  return {
    mes: mesFilter,
    filtro_socio: partnerFilter
      ? { id: partnerFilter.id, nome: partnerFilter.name, papel: partnerFilter.role }
      : null,
    total_geral: moneyFields(totalGeralCents),
    total_liquidado: moneyFields(totalLiquidadoCents),
    total_pendente: moneyFields(totalPendenteCents),
    totais_por_socio: totaisPorSocio,
    totais_por_mes: totaisPorMes,
    itens: paged.itens,
    paginacao: paged.paginacao,
  };
}

export function buildProLaboreDryRunSummary(plan: PlanProLaboreResult): string {
  return `Registrar pró-labore de ${formatBRL(plan.amountCents)} para ${plan.partner.name} (${plan.partner.role.toUpperCase()}) em ${plan.dateISO} via ${plan.paymentMethodMcp} saindo da conta "${plan.account.name}" (natureza pró-labore, separado de despesas operacionais na DRE).`;
}

export function createMemoryProLaboreDeps(initial: {
  workspaceId: string;
  partners: PartnerMemberInfo[];
  accounts: FinancialAccount[];
  categoryId?: string | null;
  now?: () => Date;
}) {
  const transactions: FinancialTransaction[] = [];
  const auditLogs: Array<{ action: string; actor: AuditActor; entityId: string; afterJson: Record<string, unknown> }> = [];
  const accounts = initial.accounts.map((a) => ({ ...a }));
  const nowFn = initial.now ?? (() => new Date("2026-12-20T15:00:00Z"));

  const deps: ProLaboreDeps = {
    now: nowFn,
    async listPartners() {
      return [...initial.partners];
    },
    async listActiveAccounts() {
      return accounts.filter((a) => a.isActive).map((a) => ({ ...a }));
    },
    async findProLaboreCategoryId() {
      return initial.categoryId ?? null;
    },
    async insertProLaboreAndDebit(input) {
      const now = nowFn();
      const actorDisplay = formatAuditActorDisplay(input.actor);
      const txRow: FinancialTransaction = {
        id: randomUUID(),
        workspaceId: input.workspaceId,
        type: "outflow",
        status: input.statusDb,
        description: input.description,
        amount: input.amountCents,
        notes: input.notes,
        dueDate: input.date,
        paidAt: input.statusDb === "paid" ? input.date : null,
        paymentMethod: input.paymentMethodDb,
        receiptUrl: null,
        accountId: input.account.id,
        paymentNotes: null,
        originalAmount: null,
        parentTransactionId: null,
        externalId: null,
        costType: "partner_withdrawal",
        partnerId: input.partner.id,
        supplierName: null,
        approvalStatus: "approved",
        approvedBy: null,
        approvedAt: null,
        rejectionReason: null,
        isReimbursement: false,
        reimbursementStatus: null,
        isRecurring: false,
        recurringInterval: null,
        installmentNumber: null,
        installmentsTotal: null,
        installmentGroupId: null,
        pauseBilling: true,
        categoryId: input.categoryId,
        clientId: null,
        projectId: null,
        saleId: null,
        saleItemId: null,
        revenueType: null,
        referenceMonth: input.competencia,
        teamMemberId: null,
        abonado: false,
        indicacaoId: null,
        motivoAbono: null,
        abonadoEm: null,
        entryKind: "prolabore",
        excludeFromDre: false,
        actorLabel: actorDisplay,
        deletedAt: null,
        deletedBy: null,
        deletionReason: null,
        createdAt: now,
        updatedAt: now,
      };
      transactions.push(txRow);
      const acc = accounts.find((a) => a.id === input.account.id)!;
      if (input.statusDb === "paid") {
        acc.currentBalance -= input.amountCents;
        acc.updatedAt = now;
      }
      auditLogs.push({
        action: "prolabore_registered",
        actor: input.actor,
        entityId: txRow.id,
        afterJson: {
          id: txRow.id,
          socio: input.partner.name,
          valor_centavos: txRow.amount,
          registrado_por: actorDisplay,
        },
      });
      return { transaction: txRow, accountAfter: { ...acc } };
    },
    async listProLaboreTransactions(workspaceId) {
      return transactions
        .filter((t) => t.workspaceId === workspaceId && !t.deletedAt && isProLaboreTransaction(t))
        .map((t) => {
          const p = initial.partners.find((m) => m.id === t.partnerId);
          const a = accounts.find((acc) => acc.id === t.accountId);
          return {
            transaction: t,
            partnerName: p?.name ?? null,
            partnerEmail: p?.email ?? null,
            partnerRole: p?.role ?? null,
            accountName: a?.name ?? null,
          };
        });
    },
  };

  return { deps, transactions, accounts, auditLogs };
}
