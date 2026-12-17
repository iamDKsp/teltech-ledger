import { db, financialAuditLogsTable } from "@workspace/db";

export type DbExecutor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface AuditActor {
  actorType: "ui" | "mcp" | "webhook" | "system";
  actorLabel?: string | null;
  userId?: string | null;
  toolName?: string | null;
  idempotencyKey?: string | null;
}

export async function recordFinanceAudit(
  ex: DbExecutor,
  params: {
    workspaceId: string;
    actor: AuditActor;
    action: string;
    entityType?: string;
    entityId?: string | null;
    transactionId?: string | null;
    paramsJson?: Record<string, unknown> | null;
    beforeJson?: Record<string, unknown> | null;
    afterJson?: Record<string, unknown> | null;
    details?: unknown;
  },
): Promise<void> {
  const detailsText =
    params.details !== undefined
      ? typeof params.details === "string"
        ? params.details
        : JSON.stringify(params.details)
      : JSON.stringify({
          actorType: params.actor.actorType,
          actorLabel: params.actor.actorLabel ?? null,
          toolName: params.actor.toolName ?? null,
          before: params.beforeJson ?? null,
          after: params.afterJson ?? null,
        });

  await ex.insert(financialAuditLogsTable).values({
    workspaceId: params.workspaceId,
    transactionId: params.transactionId ?? (params.entityType === "transaction" ? params.entityId ?? null : null),
    userId: params.actor.userId ?? null,
    actorType: params.actor.actorType,
    actorLabel: params.actor.actorLabel ?? null,
    toolName: params.actor.toolName ?? null,
    entityType: params.entityType ?? "transaction",
    entityId: params.entityId ?? params.transactionId ?? null,
    action: params.action,
    details: detailsText,
    paramsJson: params.paramsJson ?? null,
    beforeJson: params.beforeJson ?? null,
    afterJson: params.afterJson ?? null,
    idempotencyKey: params.actor.idempotencyKey ?? null,
  });
}
