import { db, projectsTable, clientsTable, usersTable, financialAccountsTable } from "@workspace/db";
import { and, eq } from "drizzle-orm";
import {
  FinanceDomainError,
  accountTypeToMcp,
  computeOverdueInfo,
  costTypeToMcp,
  formatDateISO,
  formatTimestampSaoPaulo,
  moneyFields,
  paymentMethodToMcp,
  txStatusToMcp,
  txTypeToMcp,
} from "../services/finance-format";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value.trim());
}

export function normalizeSlug(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

export async function resolveProjectId(
  workspaceId: string,
  projetoInput: unknown,
): Promise<{ projectId: string | null; projectName: string | null }> {
  if (projetoInput === undefined || projetoInput === null || projetoInput === "") {
    return { projectId: null, projectName: null };
  }
  const raw = String(projetoInput).trim();
  const slug = normalizeSlug(raw);
  if (slug === "geral" || slug === "geral_teltech") {
    return { projectId: null, projectName: "Geral Teltech" };
  }

  const projects = await db
    .select({ id: projectsTable.id, name: projectsTable.name })
    .from(projectsTable)
    .where(eq(projectsTable.workspaceId, workspaceId));

  if (isUuid(raw)) {
    const found = projects.find((p) => p.id === raw);
    if (!found) throw new FinanceDomainError("nao_encontrado", `Projeto não encontrado: ${raw}`);
    return { projectId: found.id, projectName: found.name };
  }

  const exact = projects.find((p) => normalizeSlug(p.name) === slug);
  if (exact) return { projectId: exact.id, projectName: exact.name };

  const partial = projects.find((p) => normalizeSlug(p.name).includes(slug) || slug.includes(normalizeSlug(p.name)));
  if (partial) return { projectId: partial.id, projectName: partial.name };

  if (slug === "servicos_avulsos") {
    return { projectId: null, projectName: "Serviços Avulsos" };
  }

  throw new FinanceDomainError("nao_encontrado", `Projeto/produto não encontrado: "${raw}".`, {
    disponiveis: projects.map((p) => ({ id: p.id, nome: p.name, slug: normalizeSlug(p.name) })),
  });
}

export async function verifyClientExists(workspaceId: string, clientId: string) {
  if (!isUuid(clientId)) throw new FinanceDomainError("validacao", "cliente_id deve ser um UUID válido.");
  const [client] = await db
    .select()
    .from(clientsTable)
    .where(and(eq(clientsTable.id, clientId), eq(clientsTable.workspaceId, workspaceId)))
    .limit(1);
  if (!client) throw new FinanceDomainError("nao_encontrado", `Cliente não encontrado: ${clientId}`);
  return client;
}

export async function verifyAccountExists(workspaceId: string, accountId: string) {
  if (!isUuid(accountId)) throw new FinanceDomainError("validacao", "conta_id deve ser um UUID válido.");
  const [account] = await db
    .select()
    .from(financialAccountsTable)
    .where(and(eq(financialAccountsTable.id, accountId), eq(financialAccountsTable.workspaceId, workspaceId)))
    .limit(1);
  if (!account || !account.isActive) {
    throw new FinanceDomainError("nao_encontrado", `Conta bancária não encontrada ou inativa: ${accountId}`);
  }
  return account;
}

export async function verifyPartnerExists(partnerId: string) {
  if (!isUuid(partnerId)) throw new FinanceDomainError("validacao", "socio_id deve ser um UUID válido.");
  const [user] = await db
    .select({ id: usersTable.id, name: usersTable.name, email: usersTable.email })
    .from(usersTable)
    .where(eq(usersTable.id, partnerId))
    .limit(1);
  if (!user) throw new FinanceDomainError("nao_encontrado", `Sócio/usuário não encontrado: ${partnerId}`);
  return user;
}

export function formatTransactionMcp(row: {
  transaction: any;
  categoryName?: string | null;
  clientName?: string | null;
  projectName?: string | null;
  accountName?: string | null;
  partnerName?: string | null;
}, todayISO: string) {
  const tx = row.transaction;
  const overdue = computeOverdueInfo(tx, todayISO);
  return {
    id: tx.id,
    tipo: txTypeToMcp(tx.type),
    descricao: tx.description,
    ...moneyFields(tx.amount),
    valor_original_centavos: tx.originalAmount ?? null,
    vencimento: formatDateISO(tx.dueDate),
    pago_em: formatTimestampSaoPaulo(tx.paidAt),
    status: txStatusToMcp(tx.status),
    atrasado: overdue.atrasado,
    dias_atraso: overdue.dias_atraso,
    status_alcada: tx.approvalStatus,
    motivo_rejeicao: tx.rejectionReason ?? null,
    cliente: tx.clientId ? { id: tx.clientId, nome: row.clientName ?? null } : null,
    socio: tx.partnerId ? { id: tx.partnerId, nome: row.partnerName ?? null } : null,
    fornecedor: tx.supplierName ?? null,
    projeto: tx.projectId ? { id: tx.projectId, nome: row.projectName ?? null, slug: row.projectName ? normalizeSlug(row.projectName) : null } : null,
    categoria: tx.categoryId ? { id: tx.categoryId, nome: row.categoryName ?? null } : null,
    tipo_custo_dre: costTypeToMcp(tx.costType),
    conta: tx.accountId ? { id: tx.accountId, nome: row.accountName ?? null } : { id: null, nome: "Conta Geral (não cadastrada)" },
    forma_pagamento: paymentMethodToMcp(tx.paymentMethod),
    comprovante_url: tx.receiptUrl ?? null,
    observacao: tx.notes ?? null,
    observacao_baixa: tx.paymentNotes ?? null,
    recorrente: Boolean(tx.isRecurring),
    intervalo_recorrencia: tx.recurringInterval ?? null,
    parcela_atual: tx.installmentNumber ?? null,
    parcela_total: tx.installmentsTotal ?? null,
    contrato_id: tx.saleId ?? null,
    item_contrato_id: tx.saleItemId ?? null,
    competencia: tx.referenceMonth ?? null,
    regua_whatsapp_pausada: Boolean(tx.pauseBilling),
    reembolso: Boolean(tx.isReimbursement),
    lancamento_pai_id: tx.parentTransactionId ?? null,
    excluido_em: formatTimestampSaoPaulo(tx.deletedAt),
    motivo_exclusao: tx.deletionReason ?? null,
    criado_em: formatTimestampSaoPaulo(tx.createdAt),
    atualizado_em: formatTimestampSaoPaulo(tx.updatedAt),
  };
}

export function formatAccountMcp(acc: {
  id: string;
  name: string;
  type: string;
  color: string;
  initialBalance: number;
  currentBalance: number;
  isDefault: boolean;
  isActive: boolean;
}) {
  return {
    id: acc.id,
    nome: acc.name,
    tipo: accountTypeToMcp(acc.type),
    cor: acc.color,
    principal: Boolean(acc.isDefault),
    ativa: Boolean(acc.isActive),
    saldo: moneyFields(acc.currentBalance),
    saldo_inicial: moneyFields(acc.initialBalance),
  };
}

export function buildDryRunResponse(
  ferramenta: string,
  resumoHumano: string,
  previa: Record<string, unknown>,
  avisos: string[] = [],
) {
  return {
    dry_run: true,
    confirmado: false,
    ferramenta,
    resumo_humano: resumoHumano,
    previa,
    avisos,
    instrucao: "Nenhuma alteração foi gravada. Confirme com o usuário e reenvie esta chamada com confirmado=true e uma idempotency_key única.",
  };
}
