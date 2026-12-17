import { createHash, timingSafeEqual } from "node:crypto";
import { db, mcpApiKeysTable, workspaceMembersTable } from "@workspace/db";
import { and, eq } from "drizzle-orm";
import { ALL_MCP_SCOPES, type McpPrincipal, type McpScope } from "./types";
import { logger } from "../lib/logger";

export function hashApiKey(rawToken: string): string {
  return createHash("sha256").update(rawToken).digest("hex");
}

function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

interface EnvMcpKeyConfig {
  token: string;
  name?: string;
  actorLabel?: string;
  workspaceId: string;
  userId?: string | null;
  userRole?: string | null;
  scopes?: string[];
}

function loadEnvMcpKeys(): EnvMcpKeyConfig[] {
  const raw = process.env.MCP_API_KEYS?.trim();
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is EnvMcpKeyConfig =>
        Boolean(item && typeof item.token === "string" && item.token.length >= 16 && typeof item.workspaceId === "string"),
    );
  } catch (err) {
    logger.warn({ err }, "MCP_API_KEYS env var could not be parsed as JSON array");
    return [];
  }
}

function filterValidScopes(raw: unknown): Set<McpScope> {
  const set = new Set<McpScope>();
  if (!Array.isArray(raw)) return set;
  for (const s of raw) {
    if (typeof s === "string" && (ALL_MCP_SCOPES as readonly string[]).includes(s)) {
      set.add(s as McpScope);
    }
  }
  return set;
}

export async function authenticateMcpBearer(authHeader: string | undefined): Promise<McpPrincipal | null> {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return null;
  const rawToken = authHeader.slice(7).trim();
  if (!rawToken || rawToken.length < 16) return null;

  const incomingHash = hashApiKey(rawToken);

  // 1. Check optional environment-configured bootstrap keys (MCP_API_KEYS)
  for (const envKey of loadEnvMcpKeys()) {
    if (safeEqualHex(hashApiKey(envKey.token), incomingHash)) {
      const scopes = filterValidScopes(envKey.scopes ?? ["financeiro:ler"]);
      return {
        keyId: `env:${envKey.actorLabel ?? "muse"}`,
        name: envKey.name ?? "MCP Env Key",
        actorLabel: envKey.actorLabel ?? "muse",
        workspaceId: envKey.workspaceId,
        userId: envKey.userId ?? null,
        userRole: envKey.userRole ?? null,
        scopes,
      };
    }
  }

  // 2. Check persisted PostgreSQL mcp_api_keys table
  const [row] = await db
    .select()
    .from(mcpApiKeysTable)
    .where(eq(mcpApiKeysTable.keyHash, incomingHash))
    .limit(1);

  if (!row || !row.isActive || row.revokedAt) return null;
  if (row.expiresAt && new Date(row.expiresAt).getTime() < Date.now()) return null;

  // Resolve workspace role if linked to a user
  let userRole: string | null = null;
  if (row.userId) {
    const [member] = await db
      .select({ role: workspaceMembersTable.role })
      .from(workspaceMembersTable)
      .where(and(eq(workspaceMembersTable.workspaceId, row.workspaceId), eq(workspaceMembersTable.userId, row.userId)))
      .limit(1);
    userRole = member?.role ?? null;
  }

  // Non-blocking touch of lastUsedAt
  void db
    .update(mcpApiKeysTable)
    .set({ lastUsedAt: new Date() })
    .where(eq(mcpApiKeysTable.id, row.id))
    .catch(() => {});

  return {
    keyId: row.id,
    name: row.name,
    actorLabel: row.actorLabel || "muse",
    workspaceId: row.workspaceId,
    userId: row.userId ?? null,
    userRole,
    scopes: filterValidScopes(row.scopes),
  };
}
