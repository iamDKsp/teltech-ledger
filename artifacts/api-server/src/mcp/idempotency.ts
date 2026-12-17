import { createHash } from "node:crypto";
import { db, mcpIdempotencyKeysTable } from "@workspace/db";
import { and, eq } from "drizzle-orm";
import type { IdempotencyStore } from "./types";

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) sorted[key] = canonicalize(v);
    }
    return sorted;
  }
  return value;
}

export function hashToolRequest(toolName: string, args: Record<string, unknown>): string {
  const { idempotency_key: _ignored, ...rest } = args;
  const payload = JSON.stringify({ toolName, args: canonicalize(rest) });
  return createHash("sha256").update(payload).digest("hex");
}

export const dbIdempotencyStore: IdempotencyStore = {
  async get(workspaceId, toolName, idempotencyKey) {
    const [row] = await db
      .select({
        requestHash: mcpIdempotencyKeysTable.requestHash,
        responseJson: mcpIdempotencyKeysTable.responseJson,
      })
      .from(mcpIdempotencyKeysTable)
      .where(
        and(
          eq(mcpIdempotencyKeysTable.workspaceId, workspaceId),
          eq(mcpIdempotencyKeysTable.toolName, toolName),
          eq(mcpIdempotencyKeysTable.idempotencyKey, idempotencyKey),
        ),
      )
      .limit(1);
    return row ?? null;
  },

  async save(workspaceId, toolName, idempotencyKey, requestHash, responseJson) {
    await db
      .insert(mcpIdempotencyKeysTable)
      .values({
        workspaceId,
        toolName,
        idempotencyKey,
        requestHash,
        responseJson,
      })
      .onConflictDoNothing();
  },
};

export function createMemoryIdempotencyStore(): IdempotencyStore {
  const map = new Map<string, { requestHash: string; responseJson: Record<string, unknown> }>();
  return {
    async get(workspaceId, toolName, idempotencyKey) {
      return map.get(`${workspaceId}:${toolName}:${idempotencyKey}`) ?? null;
    },
    async save(workspaceId, toolName, idempotencyKey, requestHash, responseJson) {
      const k = `${workspaceId}:${toolName}:${idempotencyKey}`;
      if (!map.has(k)) map.set(k, { requestHash, responseJson });
    },
  };
}
