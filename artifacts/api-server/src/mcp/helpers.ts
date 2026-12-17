import { db, projectsTable, clientsTable, usersTable, financialAccountsTable, workspaceMembersTable, columnsTable } from "@workspace/db";
import { and, asc, eq } from "drizzle-orm";
import type { McpPrincipal, McpScope } from "./types";
import {
  FinanceDomainError,
  accountTypeToMcp,
  computeOverdueInfo,
  costTypeToMcp,
  entryKindToMcp,
  formatDateISO,
  formatTimestampSaoPaulo,
  isNonOperationalTransaction,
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

  throw new FinanceDomainError(
    "nao_encontrado",
    `Projeto/produto não encontrado: "${raw}". Use 'produtos_gerenciar' (acao='criar') ou 'projeto_criar' para cadastrar produtos/projetos vinculados à rentabilidade (nota: 'modulos_saas_gerenciar' cadastra apenas módulos de precificação, não projetos/produtos).`,
    {
      disponiveis: projects.map((p) => ({ id: p.id, nome: p.name, slug: normalizeSlug(p.name) })),
    },
  );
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

export async function resolvePartnerId(
  workspaceId: string,
  partnerInput: unknown,
): Promise<{ id: string; name: string; email: string; role: string } | null> {
  if (partnerInput === undefined || partnerInput === null || String(partnerInput).trim() === "") {
    return null;
  }
  const raw = String(partnerInput).trim();
  const members = await db
    .select({
      id: usersTable.id,
      name: usersTable.name,
      email: usersTable.email,
      role: workspaceMembersTable.role,
    })
    .from(workspaceMembersTable)
    .innerJoin(usersTable, eq(workspaceMembersTable.userId, usersTable.id))
    .where(eq(workspaceMembersTable.workspaceId, workspaceId));

  if (UUID_RE.test(raw)) {
    const inWs = members.find((m) => m.id === raw);
    if (inWs) return inWs;
    const [fallbackUser] = await db
      .select({ id: usersTable.id, name: usersTable.name, email: usersTable.email })
      .from(usersTable)
      .where(eq(usersTable.id, raw))
      .limit(1);
    if (fallbackUser) return { ...fallbackUser, role: "member" };
    throw new FinanceDomainError("nao_encontrado", `Sócio/usuário não encontrado: ${raw}. Use 'socios_listar' para consultar os IDs válidos.`, {
      disponiveis: members.map((m) => ({ id: m.id, nome: m.name, email: m.email, papel: m.role })),
    });
  }

  const lower = raw.toLowerCase();
  const byEmail = members.find((m) => m.email.toLowerCase() === lower);
  if (byEmail) return byEmail;

  const slug = normalizeSlug(raw);
  const exact = members.find((m) => normalizeSlug(m.name) === slug);
  if (exact) return exact;

  const partial = members.find((m) => normalizeSlug(m.name).includes(slug) || slug.includes(normalizeSlug(m.name)));
  if (partial) return partial;

  throw new FinanceDomainError(
    "nao_encontrado",
    `Sócio/usuário não encontrado: "${raw}". Use 'socios_listar' para ver os sócios cadastrados.`,
    {
      disponiveis: members.map((m) => ({ id: m.id, nome: m.name, email: m.email, papel: m.role })),
    },
  );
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
    external_id: tx.externalId ?? null,
    tipo: txTypeToMcp(tx.type),
    natureza_lancamento: entryKindToMcp(tx.entryKind),
    fora_da_dre: isNonOperationalTransaction(tx),
    ator: tx.actorLabel ?? null,
    descricao: tx.description,
    ...moneyFields(tx.amount),
    valor_original_centavos: tx.originalAmount ?? null,
    vencimento: formatDateISO(tx.dueDate),
    pago_em: formatTimestampSaoPaulo(tx.paidAt),
    status: txStatusToMcp(tx.status, tx.abonado),
    abonado: Boolean(tx.abonado || tx.status === "abonado"),
    indicacao_id: tx.indicacaoId ?? null,
    motivo_abono: tx.motivoAbono ?? null,
    abonado_em: formatTimestampSaoPaulo(tx.abonadoEm),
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

/**
 * Compact list-view projection for lancamentos_listar (omits null/default optional metadata keys
 * so listing 100 transactions stays compact, fast, and well within client/proxy buffers while
 * retaining every non-empty field; lancamento_obter still returns the full 46-field object).
 */
export function formatTransactionListItemMcp(row: {
  transaction: any;
  categoryName?: string | null;
  clientName?: string | null;
  projectName?: string | null;
  accountName?: string | null;
  partnerName?: string | null;
}, todayISO: string) {
  const tx = row.transaction;
  const overdue = computeOverdueInfo(tx, todayISO);
  const isAbonado = Boolean(tx.abonado || tx.status === "abonado");
  const entryKind = entryKindToMcp(tx.entryKind);
  const nonOperational = isNonOperationalTransaction(tx);

  const item: Record<string, unknown> = {
    id: tx.id,
    tipo: txTypeToMcp(tx.type),
    descricao: tx.description,
    valor: Number((tx.amount / 100).toFixed(2)),
    valor_centavos: tx.amount,
    vencimento: formatDateISO(tx.dueDate),
    status: txStatusToMcp(tx.status, tx.abonado),
  };

  if (overdue.atrasado) {
    item.atrasado = true;
    item.dias_atraso = overdue.dias_atraso;
  }
  if (tx.paidAt) item.pago_em = formatDateISO(tx.paidAt);
  if (tx.paymentMethod) item.forma_pagamento = paymentMethodToMcp(tx.paymentMethod);
  if (tx.accountId && row.accountName) item.conta = row.accountName;
  if (tx.clientId) item.cliente = { id: tx.clientId, nome: row.clientName ?? null };
  if (tx.partnerId) item.socio = row.partnerName ?? tx.partnerId;
  if (tx.supplierName) item.fornecedor = tx.supplierName;
  if (tx.projectId && row.projectName) item.projeto = row.projectName;
  if (tx.categoryId && row.categoryName) item.categoria = row.categoryName;
  if (tx.type === "outflow" && tx.costType) item.tipo_custo_dre = costTypeToMcp(tx.costType);
  if (tx.externalId) item.external_id = tx.externalId;
  if (entryKind !== "operacional" || nonOperational) {
    item.natureza_lancamento = entryKind;
    item.fora_da_dre = nonOperational;
  }
  if (isAbonado) {
    item.abonado = true;
    if (tx.indicacaoId) item.indicacao_id = tx.indicacaoId;
    if (tx.motivoAbono) item.motivo_abono = tx.motivoAbono;
    if (tx.abonadoEm) item.abonado_em = formatDateISO(tx.abonadoEm);
  }
  if (tx.approvalStatus && tx.approvalStatus !== "approved") {
    item.status_alcada = tx.approvalStatus;
    if (tx.rejectionReason) item.motivo_rejeicao = tx.rejectionReason;
  }
  if (tx.saleId) item.contrato_id = tx.saleId;
  if (tx.referenceMonth) item.competencia = tx.referenceMonth;
  if (tx.installmentNumber != null) item.parcela_atual = tx.installmentNumber;
  if (tx.installmentsTotal != null) item.parcela_total = tx.installmentsTotal;
  if (tx.notes) item.observacao = tx.notes;
  if (tx.pauseBilling) item.regua_whatsapp_pausada = true;
  if (tx.isReimbursement) item.reembolso = true;
  if (tx.actorLabel) item.ator = tx.actorLabel;
  if (tx.deletedAt) {
    item.excluido_em = formatDateISO(tx.deletedAt);
    if (tx.deletionReason) item.motivo_exclusao = tx.deletionReason;
  }

  return item;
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

export function assertScope(principal: McpPrincipal, scope: McpScope, actionLabel?: string): void {
  if (!principal.scopes.has(scope)) {
    throw new FinanceDomainError(
      "sem_permissao",
      `Escopo insuficiente${actionLabel ? ` para ${actionLabel}` : ""}. Necessário: ${scope}.`,
      { escopo_necessario: scope, escopos_atuais: Array.from(principal.scopes) },
    );
  }
}

export function requireReason(args: Record<string, unknown>, actionLabel: string): string {
  const motivo = typeof args.motivo === "string" ? args.motivo.trim() : "";
  if (motivo.length < 3) {
    throw new FinanceDomainError(
      "validacao",
      `O campo 'motivo' (mínimo 3 caracteres) é obrigatório para ${actionLabel}.`,
    );
  }
  return motivo;
}

export async function resolveActorUserId(
  workspaceId: string,
  principal: McpPrincipal,
  explicitInput?: unknown,
): Promise<{ userId: string; userName: string; userEmail: string }> {
  const members = await db
    .select({
      id: usersTable.id,
      name: usersTable.name,
      email: usersTable.email,
      role: workspaceMembersTable.role,
    })
    .from(workspaceMembersTable)
    .innerJoin(usersTable, eq(workspaceMembersTable.userId, usersTable.id))
    .where(eq(workspaceMembersTable.workspaceId, workspaceId));

  if (explicitInput !== undefined && explicitInput !== null && String(explicitInput).trim() !== "") {
    const raw: string = String(explicitInput).trim();
    if (UUID_RE.test(raw)) {
      const hit = members.find((m) => m.id === raw);
      if (!hit) throw new FinanceDomainError("nao_encontrado", `Usuário não encontrado no workspace: ${raw}`);
      return { userId: hit.id, userName: hit.name, userEmail: hit.email };
    }
    const lower = raw.toLowerCase();
    const byEmail = members.find((m) => m.email.toLowerCase() === lower);
    if (byEmail) return { userId: byEmail.id, userName: byEmail.name, userEmail: byEmail.email };
    const norm = normalizeSlug(raw);
    const byName = members.find((m) => normalizeSlug(m.name) === norm || normalizeSlug(m.name).includes(norm));
    if (byName) return { userId: byName.id, userName: byName.name, userEmail: byName.email };
    throw new FinanceDomainError("nao_encontrado", `Membro não encontrado: "${raw}".`, {
      disponiveis: members.map((m) => ({ id: m.id, nome: m.name, email: m.email, papel: m.role })),
    });
  }

  if (principal.userId) {
    const hit = members.find((m) => m.id === principal.userId);
    if (hit) return { userId: hit.id, userName: hit.name, userEmail: hit.email };
  }

  const priorityOrder = ["owner", "ceo", "admin", "cto", "cmo", "member"];
  const fallback = [...members].sort(
    (a, b) => (priorityOrder.indexOf(a.role) === -1 ? 99 : priorityOrder.indexOf(a.role)) -
              (priorityOrder.indexOf(b.role) === -1 ? 99 : priorityOrder.indexOf(b.role)),
  )[0];
  if (!fallback) {
    throw new FinanceDomainError("conflito_estado", "Nenhum membro encontrado no workspace para atribuir autoria.");
  }
  return { userId: fallback.id, userName: fallback.name, userEmail: fallback.email };
}

export async function resolveProjectRequired(
  workspaceId: string,
  projetoInput: unknown,
): Promise<{ id: string; name: string; color: string; status: string }> {
  const raw = typeof projetoInput === "string" ? projetoInput.trim() : "";
  if (!raw) throw new FinanceDomainError("validacao", "Informe projeto_id ou nome/slug do projeto.");

  const projects = await db
    .select({ id: projectsTable.id, name: projectsTable.name, color: projectsTable.color, status: projectsTable.status })
    .from(projectsTable)
    .where(eq(projectsTable.workspaceId, workspaceId));

  if (isUuid(raw)) {
    const found = projects.find((p) => p.id === raw);
    if (!found) throw new FinanceDomainError("nao_encontrado", `Projeto não encontrado: ${raw}`);
    return found;
  }
  const slug = normalizeSlug(raw);
  const exact = projects.find((p) => normalizeSlug(p.name) === slug);
  if (exact) return exact;
  const partial = projects.find((p) => normalizeSlug(p.name).includes(slug) || slug.includes(normalizeSlug(p.name)));
  if (partial) return partial;

  throw new FinanceDomainError("nao_encontrado", `Projeto não encontrado: "${raw}".`, {
    disponiveis: projects.map((p) => ({ id: p.id, nome: p.name, slug: normalizeSlug(p.name) })),
  });
}

export async function resolveColumnForProject(
  projectId: string,
  colunaInput?: unknown,
): Promise<{ id: string; title: string; position: number }> {
  const cols = await db
    .select({ id: columnsTable.id, title: columnsTable.title, position: columnsTable.position })
    .from(columnsTable)
    .where(eq(columnsTable.projectId, projectId))
    .orderBy(asc(columnsTable.position));

  if (cols.length === 0) {
    throw new FinanceDomainError("conflito_estado", "Este projeto não possui colunas Kanban cadastradas.");
  }
  if (colunaInput === undefined || colunaInput === null || String(colunaInput).trim() === "") {
    return cols[0];
  }
  const raw = String(colunaInput).trim();
  if (isUuid(raw)) {
    const found = cols.find((c) => c.id === raw);
    if (!found) throw new FinanceDomainError("nao_encontrado", `Coluna Kanban não encontrada neste projeto: ${raw}`);
    return found;
  }
  const slug = normalizeSlug(raw);
  const exact = cols.find((c) => normalizeSlug(c.title) === slug);
  if (exact) return exact;
  const partial = cols.find((c) => normalizeSlug(c.title).includes(slug) || slug.includes(normalizeSlug(c.title)));
  if (partial) return partial;

  throw new FinanceDomainError("nao_encontrado", `Coluna Kanban não encontrada: "${raw}".`, {
    colunas_disponiveis: cols.map((c) => ({ id: c.id, titulo: c.title, posicao: c.position })),
  });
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
