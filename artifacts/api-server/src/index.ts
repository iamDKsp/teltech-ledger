import app from "./app";
import { logger } from "./lib/logger";
import { seedUsers, ensureSchemaUpgrades } from "./seed";
import { startWhatsAppAutomation, stopWhatsAppAutomation } from "./services/whatsapp-automation";
import { startSalesBillingScheduler, stopSalesBillingScheduler } from "./services/sales-billing";
import { ensurePushNotificationSchema } from "./services/push-notification";
import { ensureFinanceAndMcpSchema } from "./services/finance-schema";

// Re-verify partial unique indexes and SQL upgrades after async `drizzle-kit push` finishes in start.mjs
(globalThis as Record<string, unknown>).__teltechPostSchemaSync = async () => {
  await ensureFinanceAndMcpSchema();
  await ensureSchemaUpgrades();
};

const rawPort = process.env["PORT"] || "5000";
const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

const server = app.listen(port, async (err) => {
  if (err) {
    logger.error({ err }, "Error listening on port");
    process.exit(1);
  }

  logger.info({ port }, "Server listening");

  // Ensure Push Notification & Movement Alert schema exists
  try {
    await ensurePushNotificationSchema();
  } catch (e) {
    logger.error({ err: e }, "Push notification schema check failed");
  }

  // Ensure Finance Hardening & MCP schema exists
  try {
    await ensureFinanceAndMcpSchema();
  } catch (e) {
    logger.error({ err: e }, "Finance & MCP schema check failed");
  }

  // Seed preset users on startup
  try {
    await seedUsers();
  } catch (e) {
    logger.error({ err: e }, "Seed failed");
  }
  try {
    await startWhatsAppAutomation();
  } catch (e) {
    logger.error({ err: e }, "WhatsApp automation startup failed");
  }
  try {
    startSalesBillingScheduler();
  } catch (e) {
    logger.error({ err: e }, "Sales billing scheduler startup failed");
  }
});

// Prevent Node's 5s default keepAliveTimeout from racing with Nginx (65s) and Railway Edge proxy
server.keepAliveTimeout = 75_000;
server.headersTimeout = 80_000;
server.requestTimeout = 120_000;

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    stopSalesBillingScheduler();
    void stopWhatsAppAutomation().finally(() => process.exit(0));
  });
}
