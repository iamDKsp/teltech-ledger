import { db, usersTable, workspaceMembersTable } from "@workspace/db";
import { and, asc, eq } from "drizzle-orm";
import { hashPassword } from "../lib/auth";
import { FinanceDomainError, formatTimestampSaoPaulo } from "../services/finance-format";
import { buildDryRunResponse, isUuid, requireReason } from "./helpers";
import type { McpToolDefinition } from "./types";

const VALID_ROLES = ["owner", "admin", "member", "viewer", "ceo", "cto", "cmo"] as const;
type WorkspaceRole = (typeof VALID_ROLES)[number];

const CONFIRM_PROPS = {
  confirmado: { type: "boolean", description: "false (padrão) retorna prévia dry_run; true executa.", default: false },
  idempotency_key: { type: "string" },
} as const;

export const MEMBERS_TOOLS: McpToolDefinition[] = [
  // 1. membros_listar
  {
    name: "membros_listar",
    module: "equipe",
    description: "Lista todos os usuários/membros do workspace com papel, e-mail, telefone e avatar.",
    requiredScope: "equipe:ler",
    isWrite: false,
    inputSchema: {
      type: "object",
      properties: {
        busca: { type: "string" },
      },
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const rows = await db
        .select({
          id: usersTable.id,
          name: usersTable.name,
          email: usersTable.email,
          phone: usersTable.phone,
          avatarUrl: usersTable.avatarUrl,
          mustChangePassword: usersTable.mustChangePassword,
          createdAt: usersTable.createdAt,
          role: workspaceMembersTable.role,
        })
        .from(workspaceMembersTable)
        .innerJoin(usersTable, eq(workspaceMembersTable.userId, usersTable.id))
        .where(eq(workspaceMembersTable.workspaceId, wsId))
        .orderBy(asc(usersTable.createdAt));

      const q = typeof args.busca === "string" ? args.busca.trim().toLowerCase() : "";
      const filtered = q
        ? rows.filter((r) => r.name.toLowerCase().includes(q) || r.email.toLowerCase().includes(q) || r.role.toLowerCase().includes(q))
        : rows;

      return {
        total: filtered.length,
        membros: filtered.map((m) => ({
          id: m.id,
          nome: m.name,
          email: m.email,
          telefone: m.phone,
          papel: m.role,
          avatar_url: m.avatarUrl,
          troca_senha_pendente: m.mustChangePassword,
          criado_em: formatTimestampSaoPaulo(m.createdAt),
        })),
      };
    },
  },

  // 2. membro_gerenciar (Tier 2 — criar/editar/remover membro; NUNCA altera senha de usuário existente!)
  {
    name: "membro_gerenciar",
    module: "equipe",
    description:
      "Cria novo membro no workspace (com troca de senha obrigatória no 1º acesso), edita nome/telefone/papel/avatar ou remove membro do workspace (Tier 2 + confirmado=true). Trava vermelha: alteração de senha de usuários existentes é bloqueada via MCP.",
    requiredScope: "equipe:admin",
    isWrite: true,
    requiresConfirmation: true,
    inputSchema: {
      type: "object",
      properties: {
        acao: { type: "string", enum: ["criar", "editar", "remover"] },
        membro_id: { type: "string", description: "UUID do usuário (para editar/remover)." },
        nome: { type: "string" },
        email: { type: "string" },
        senha_inicial: { type: "string", description: "Senha temporária inicial (>= 8 chars) apenas para criar novo usuário (troca obrigatória no 1º login)." },
        telefone: { type: "string" },
        papel: { type: "string", enum: ["owner", "admin", "member", "viewer", "ceo", "cto", "cmo"] },
        avatar_url: { type: ["string", "null"] },
        motivo: { type: "string", description: "Motivo obrigatório ao remover membro." },
        ...CONFIRM_PROPS,
      },
      required: ["acao"],
    },
    async execute(args, ctx) {
      const wsId = ctx.principal.workspaceId;
      const acao = String(args.acao);

      // Red-line guard: NEVER allow changing password of an existing user via MCP
      if (acao !== "criar" && (args.senha_inicial !== undefined || (args as any).senha !== undefined || (args as any).password !== undefined)) {
        throw new FinanceDomainError(
          "sem_permissao",
          "Operação bloqueada por política de segurança (trava vermelha): troca de senha de usuários existentes só é permitida pela interface web.",
        );
      }

      if (acao === "criar") {
        const nome = String(args.nome ?? "").trim();
        const email = String(args.email ?? "").trim().toLowerCase();
        const role = (typeof args.papel === "string" && (VALID_ROLES as readonly string[]).includes(args.papel) ? args.papel : "member") as WorkspaceRole;
        const senhaInicial = typeof args.senha_inicial === "string" ? args.senha_inicial : "";
        if (nome.length < 2) throw new FinanceDomainError("validacao", "Informe 'nome' com ao menos 2 caracteres.");
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new FinanceDomainError("validacao", "E-mail inválido.");

        const [existingUser] = await db.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.email, email)).limit(1);
        if (!existingUser && senhaInicial.length < 8) {
          throw new FinanceDomainError("validacao", "Informe 'senha_inicial' temporária com ao menos 8 caracteres para novo usuário.");
        }

        if (!ctx.confirmed) {
          return buildDryRunResponse("membro_gerenciar", `Adicionar membro "${nome}" (${email}) ao workspace com papel "${role}"`, {
            nome,
            email,
            telefone: args.telefone ?? null,
            papel: role,
            usuario_ja_existe: Boolean(existingUser),
            troca_senha_obrigatoria: !existingUser,
          });
        }

        let userId: string;
        if (existingUser) {
          userId = existingUser.id;
          const [inWs] = await db
            .select({ id: workspaceMembersTable.id })
            .from(workspaceMembersTable)
            .where(and(eq(workspaceMembersTable.workspaceId, wsId), eq(workspaceMembersTable.userId, userId)))
            .limit(1);
          if (inWs) throw new FinanceDomainError("conflito_estado", "Este usuário já pertence ao workspace.");
        } else {
          const passwordHash = await hashPassword(senhaInicial);
          const [created] = await db
            .insert(usersTable)
            .values({
              name: nome,
              email,
              passwordHash,
              phone: typeof args.telefone === "string" ? args.telefone.trim() || null : null,
              mustChangePassword: true,
            })
            .returning({ id: usersTable.id });
          userId = created.id;
        }

        await db.insert(workspaceMembersTable).values({ workspaceId: wsId, userId, role });
        return { ok: true, dry_run: false, confirmado: true, membro: { id: userId, nome, email, papel: role, troca_senha_obrigatoria: !existingUser } };
      }

      if (!isUuid(args.membro_id)) throw new FinanceDomainError("validacao", "Informe 'membro_id' UUID válido.");
      const [membership] = await db
        .select({
          membershipId: workspaceMembersTable.id,
          role: workspaceMembersTable.role,
          userId: usersTable.id,
          name: usersTable.name,
          email: usersTable.email,
        })
        .from(workspaceMembersTable)
        .innerJoin(usersTable, eq(workspaceMembersTable.userId, usersTable.id))
        .where(and(eq(workspaceMembersTable.workspaceId, wsId), eq(usersTable.id, args.membro_id)))
        .limit(1);
      if (!membership) throw new FinanceDomainError("nao_encontrado", `Membro não encontrado neste workspace: ${args.membro_id}`);

      if (acao === "editar") {
        const userUpdates: Record<string, unknown> = { updatedAt: new Date() };
        if (args.nome !== undefined) userUpdates.name = String(args.nome).trim();
        if (args.email !== undefined) userUpdates.email = String(args.email).trim().toLowerCase();
        if (args.telefone !== undefined) userUpdates.phone = args.telefone ? String(args.telefone).trim() : null;
        if (args.avatar_url !== undefined) userUpdates.avatarUrl = args.avatar_url ? String(args.avatar_url) : null;
        const nextRole =
          args.papel !== undefined
            ? (VALID_ROLES as readonly string[]).includes(String(args.papel))
              ? (String(args.papel) as WorkspaceRole)
              : (() => {
                  throw new FinanceDomainError("validacao", `Papel inválido: ${args.papel}`);
                })()
            : undefined;

        if (!ctx.confirmed) {
          return buildDryRunResponse("membro_gerenciar", `Atualizar dados/papel do membro "${membership.name}"`, {
            membro_id: membership.userId,
            alteracoes_usuario: userUpdates,
            papel_anterior: membership.role,
            papel_novo: nextRole ?? membership.role,
          });
        }

        if (Object.keys(userUpdates).length > 1) {
          await db.update(usersTable).set(userUpdates).where(eq(usersTable.id, membership.userId));
        }
        if (nextRole) {
          await db.update(workspaceMembersTable).set({ role: nextRole }).where(eq(workspaceMembersTable.id, membership.membershipId));
        }
        return { ok: true, dry_run: false, confirmado: true, membro_id: membership.userId, papel: nextRole ?? membership.role };
      }

      if (acao === "remover") {
        const motivo = requireReason(args, `remover membro "${membership.name}" do workspace`);
        if (ctx.principal.userId && ctx.principal.userId === membership.userId) {
          throw new FinanceDomainError("conflito_estado", "Não é permitido remover o próprio titular da chave MCP.");
        }
        if (!ctx.confirmed) {
          return buildDryRunResponse("membro_gerenciar", `Remover membro "${membership.name}" (${membership.email}) do workspace`, {
            membro_id: membership.userId,
            nome: membership.name,
            email: membership.email,
            papel: membership.role,
            motivo,
          });
        }
        await db.delete(workspaceMembersTable).where(eq(workspaceMembersTable.id, membership.membershipId));
        return { ok: true, dry_run: false, confirmado: true, membro_removido: { id: membership.userId, nome: membership.name, motivo } };
      }

      throw new FinanceDomainError("validacao", `Ação inválida: ${acao}`);
    },
  },
];
