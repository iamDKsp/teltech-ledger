import express, { type Express } from "express";
import cors from "cors";
import pinoHttp from "pino-http";
import router from "./routes";
import { logger } from "./lib/logger";
import path from "path";
import { createInboundWebhookRouter } from "./routes/inbound-webhooks";
import { loadActiveWebhookIntegrations } from "./services/webhook-config-store";
import { processInboundWebhook } from "./services/inbound-webhook";
import { summarizeDemoLeadsForIntegration } from "./services/lead-cadence";
import { createMcpRouter } from "./mcp/server";

const app: Express = express();

// Trust Railway / Nginx reverse proxy headers (X-Forwarded-For, X-Forwarded-Proto)
app.set("trust proxy", 1);

// Serve uploaded files statically
app.use("/uploads", express.static(path.join(process.cwd(), "public", "uploads")));

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);
app.use(cors());
app.use("/api/webhooks/inbound", createInboundWebhookRouter({
  integrations: loadActiveWebhookIntegrations,
  process: processInboundWebhook,
  summarizeLeads: summarizeDemoLeadsForIntegration,
}));
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: false, limit: "10mb" }));
const mcpRouter = createMcpRouter();
app.use("/api/mcp", mcpRouter);
app.use("/mcp", mcpRouter);
app.use("/api", router);

export default app;
