import { useState, useEffect, useMemo } from "react";
import {
  BookOpen,
  Search,
  Copy,
  Check,
  Download,
  Sparkles,
  ShieldAlert,
  Webhook,
  Terminal,
  FileCode2,
  Layers,
  AlertTriangle,
} from "lucide-react";
import { toast } from "sonner";
import { API } from "../lib/api";
import { ModalDetailSkeleton } from "./skeletons";
import { useIsMobile } from "../hooks/use-mobile";
import { ResponsiveSheet } from "./mobile/ResponsiveSheet";
import { ScrollableTabs } from "./mobile/ScrollableTabs";

interface ToolParamDoc {
  name: string;
  type: string;
  required: boolean;
  enum: (string | number | boolean)[] | null;
  default: unknown;
  description: string;
}

interface ToolDoc {
  name: string;
  module: string;
  description: string;
  requiredScope: string;
  requiredScopesAny: string[];
  isWrite: boolean;
  riskTier: "read" | "tier1_direct" | "tier2_confirmed";
  destructive: boolean;
  parameters: ToolParamDoc[];
  examples: {
    dryRunArgs: Record<string, unknown>;
    confirmedArgs: Record<string, unknown> | null;
    rpcDryRun: Record<string, unknown>;
    rpcConfirmed: Record<string, unknown> | null;
  };
}

interface ResourceDoc {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
  requiredScope: string;
  rpcRead: Record<string, unknown>;
}

interface PromptDoc {
  name: string;
  description: string;
  requiredScope: string;
  arguments: Array<{ name: string; description: string; required?: boolean }>;
  rpcGet: Record<string, unknown>;
}

interface BestPracticeDoc {
  id: string;
  title: string;
  badge: string;
  summary: string;
  rules: string[];
}

interface ErrorCodeDoc {
  codigo: string;
  http: number;
  quando: string;
}

interface WebhookDocs {
  endpoint_pattern: string;
  algorithm: string;
  signature_formula: string;
  headers: Array<{ name: string; required: boolean; example: string; desc: string }>;
  events: Array<{ event: string; title: string; description: string; payload: Record<string, unknown> }>;
}

interface FullMcpDocsResponse {
  server: { name: string; version: string };
  protocolVersion: string;
  endpoint: string;
  aliasEndpoint: string;
  healthEndpoint: string;
  modules: string[];
  moduleCounts: Record<string, number>;
  forbiddenRedLines: string[];
  errorCodes: ErrorCodeDoc[];
  bestPractices: BestPracticeDoc[];
  webhooks: WebhookDocs;
  totals: {
    tools: number;
    readTools: number;
    tier1WriteTools: number;
    tier2WriteTools: number;
    resources: number;
    prompts: number;
  };
  tools: ToolDoc[];
  resources: ResourceDoc[];
  prompts: PromptDoc[];
  museSystemPrompt: string;
  markdownExport: string;
}

function riskMeta(tier: ToolDoc["riskTier"], destructive: boolean) {
  if (destructive) {
    return { label: "DESTRUTIVA · TIER 2", color: "hsl(0 75% 62%)", bg: "hsl(0 75% 62% / 0.14)", border: "hsl(0 75% 62% / 0.4)" };
  }
  if (tier === "read") {
    return { label: "LEITURA", color: "hsl(152 65% 50%)", bg: "hsl(152 65% 45% / 0.14)", border: "hsl(152 65% 45% / 0.35)" };
  }
  if (tier === "tier1_direct") {
    return { label: "TIER 1 · DIRETO", color: "hsl(190 85% 58%)", bg: "hsl(190 85% 58% / 0.14)", border: "hsl(190 85% 58% / 0.35)" };
  }
  return { label: "TIER 2 · DRY_RUN", color: "hsl(265 85% 72%)", bg: "hsl(265 85% 62% / 0.16)", border: "hsl(265 85% 62% / 0.4)" };
}

function buildCurl(endpoint: string, rpcPayload: Record<string, unknown>) {
  const json = JSON.stringify(rpcPayload, null, 2);
  return `curl -X POST "${endpoint}" \\\n  -H "Authorization: Bearer ttm_SEU_TOKEN_AQUI" \\\n  -H "Content-Type: application/json" \\\n  -d '${json}'`;
}

function buildTsFetch(endpoint: string, rpcPayload: Record<string, unknown>) {
  const json = JSON.stringify(rpcPayload, null, 2);
  return `const res = await fetch("${endpoint}", {\n  method: "POST",\n  headers: {\n    Authorization: \`Bearer \${process.env.TELTECH_MCP_TOKEN}\`,\n    "Content-Type": "application/json",\n  },\n  body: JSON.stringify(${json}),\n});\nconst data = await res.json();\nconsole.log(data.result?.structuredContent);`;
}

export function McpApiLibraryPanel() {
  const isMobile = useIsMobile();
  const [docs, setDocs] = useState<FullMcpDocsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [section, setSection] = useState<"tools" | "resources" | "practices" | "webhooks">("tools");
  const [search, setSearch] = useState("");
  const [moduleFilter, setModuleFilter] = useState("todos");
  const [riskFilter, setRiskFilter] = useState<"todos" | "read" | "tier1_direct" | "tier2_confirmed">("todos");
  const [selectedToolName, setSelectedToolName] = useState<string | null>(null);
  const [mobileInspectorOpen, setMobileInspectorOpen] = useState(false);
  const [payloadFormat, setPayloadFormat] = useState<"jsonrpc" | "curl" | "fetch">("jsonrpc");
  const [payloadStep, setPayloadStep] = useState<"dry_run" | "confirmed">("dry_run");
  const [copiedId, setCopiedId] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    API.get<FullMcpDocsResponse>("/finance/mcp-docs")
      .then((res) => {
        if (!active) return;
        setDocs(res);
        if (res?.tools?.length > 0) {
          setSelectedToolName(res.tools[0].name);
        }
      })
      .catch((err: any) => {
        if (!active) return;
        setError(err?.message || "Erro ao carregar a biblioteca de API & MCP.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const filteredTools = useMemo(() => {
    if (!docs) return [];
    const q = search.trim().toLowerCase();
    return docs.tools.filter((t) => {
      if (moduleFilter !== "todos" && t.module !== moduleFilter) return false;
      if (riskFilter !== "todos" && t.riskTier !== riskFilter) return false;
      if (q) {
        const hay = [
          t.name,
          t.module,
          t.description,
          t.requiredScope,
          ...t.parameters.map((p) => `${p.name} ${p.description}`),
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [docs, search, moduleFilter, riskFilter]);

  const activeTool = useMemo(() => {
    if (!filteredTools.length) return null;
    return filteredTools.find((t) => t.name === selectedToolName) ?? filteredTools[0];
  }, [filteredTools, selectedToolName]);

  const handleCopy = async (id: string, text: string, label = "Copiado para a área de transferência.") => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 2000);
      toast.success(label);
    } catch {
      toast.error("Não foi possível copiar.");
    }
  };

  const handleDownloadMarkdown = () => {
    if (!docs) return;
    const blob = new Blob([docs.markdownExport], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `teltech-ledger-mcp-v${docs.server.version}-referencia.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    toast.success("Referência completa baixada em Markdown (.md).");
  };

  if (loading) {
    return (
      <div style={{ padding: 14 }}>
        <ModalDetailSkeleton compact />
      </div>
    );
  }

  if (error || !docs) {
    return (
      <div style={{ display: "flex", alignItems: "center", gap: 8, color: "hsl(0 70% 65%)", fontSize: 13, padding: 14 }}>
        <AlertTriangle size={15} /> {error || "Biblioteca indisponível."}
      </div>
    );
  }

  const activeRpc =
    activeTool && activeTool.riskTier === "tier2_confirmed" && payloadStep === "confirmed" && activeTool.examples.rpcConfirmed
      ? activeTool.examples.rpcConfirmed
      : activeTool?.examples.rpcDryRun ?? null;

  const formattedCode =
    activeTool && activeRpc
      ? payloadFormat === "jsonrpc"
        ? JSON.stringify(activeRpc, null, 2)
        : payloadFormat === "curl"
          ? buildCurl(docs.endpoint, activeRpc)
          : buildTsFetch(docs.endpoint, activeRpc)
      : "";

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {/* Hero Summary & Quick Export Actions */}
      <div
        style={{
          padding: "14px 16px",
          borderRadius: 12,
          background: "linear-gradient(135deg, hsl(265 85% 62% / 0.12), rgba(17,17,19,0.95))",
          border: "1px solid hsl(265 85% 62% / 0.3)",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 12,
        }}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <BookOpen size={16} style={{ color: "hsl(265 85% 72%)" }} />
            <strong style={{ fontSize: 14, color: "#fafafa" }}>Biblioteca Interativa de API, MCP & Webhooks</strong>
            <span style={{ fontSize: 11, color: "hsl(240 5% 65%)" }}>
              Gerada ao vivo a partir do servidor ({docs.server.name} v{docs.server.version})
            </span>
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, fontSize: 11 }}>
            <span style={{ padding: "2px 8px", borderRadius: 10, background: "hsl(152 65% 45% / 0.15)", color: "hsl(152 65% 55%)", fontWeight: 700 }}>
              {docs.totals.readTools} Leitura
            </span>
            <span style={{ padding: "2px 8px", borderRadius: 10, background: "hsl(190 85% 58% / 0.15)", color: "hsl(190 85% 62%)", fontWeight: 700 }}>
              {docs.totals.tier1WriteTools} Tier 1 Direto
            </span>
            <span style={{ padding: "2px 8px", borderRadius: 10, background: "hsl(265 85% 62% / 0.18)", color: "#e9d5ff", fontWeight: 700 }}>
              {docs.totals.tier2WriteTools} Tier 2 dry_run
            </span>
            <span style={{ padding: "2px 8px", borderRadius: 10, background: "rgba(255,255,255,0.06)", color: "#d4d4d8", fontWeight: 600 }}>
              {docs.totals.resources} Resources · {docs.totals.prompts} Prompts · {docs.webhooks.events.length} Eventos Webhook
            </span>
          </div>
        </div>

        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button
            type="button"
            onClick={() => void handleCopy("muse-prompt", docs.museSystemPrompt, "System Prompt da Muse copiado!")}
            style={{
              padding: "7px 12px",
              borderRadius: 8,
              background: "hsl(265 85% 62% / 0.2)",
              border: "1px solid hsl(265 85% 62% / 0.5)",
              color: "#e9d5ff",
              fontSize: 12,
              fontWeight: 700,
              cursor: "pointer",
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
            }}
          >
            {copiedId === "muse-prompt" ? <Check size={13} /> : <Sparkles size={13} />}
            {copiedId === "muse-prompt" ? "Prompt Copiado" : "Copiar Manual p/ Muse"}
          </button>
          <button
            type="button"
            onClick={handleDownloadMarkdown}
            style={{
              padding: "7px 12px",
              borderRadius: 8,
              background: "rgba(255,255,255,0.05)",
              border: "1px solid hsl(240 4% 22%)",
              color: "#e4e4e7",
              fontSize: 12,
              fontWeight: 600,
              cursor: "pointer",
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
            }}
          >
            <Download size={13} /> Baixar Guia (.md)
          </button>
        </div>
      </div>

      {/* Sub-navigation */}
      <ScrollableTabs activeKey={section} fadeColor="#16161b" gap={6} padding="0" ariaLabel="Seções da biblioteca MCP">
        {[
          { id: "tools", label: `Ferramentas (${docs.totals.tools})`, icon: Terminal },
          { id: "resources", label: `Resources & Prompts (${docs.totals.resources + docs.totals.prompts})`, icon: Layers },
          { id: "practices", label: "Boas Práticas & Erros", icon: ShieldAlert },
          { id: "webhooks", label: "Webhooks HMAC", icon: Webhook },
        ].map((tab) => {
          const Icon = tab.icon;
          const active = section === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              data-active={active ? "true" : "false"}
              onClick={() => setSection(tab.id as any)}
              style={{
                padding: isMobile ? "9px 13px" : "7px 13px",
                minHeight: isMobile ? 40 : undefined,
                borderRadius: 8,
                background: active ? "hsl(265 85% 62% / 0.2)" : "#111113",
                border: `1px solid ${active ? "hsl(265 85% 62% / 0.5)" : "hsl(240 4% 20%)"}`,
                color: active ? "#e9d5ff" : "#a1a1aa",
                fontSize: 12,
                fontWeight: 600,
                cursor: "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                whiteSpace: "nowrap",
                flexShrink: 0,
              }}
            >
              <Icon size={13} /> {tab.label}
            </button>
          );
        })}
      </ScrollableTabs>

      {/* ─── SECTION 1: INTERACTIVE TOOL EXPLORER ─── */}
      {section === "tools" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }}>
          {/* Search & Filters */}
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
            <div style={{ position: "relative", flex: isMobile ? "1 1 100%" : "1 1 240px", minWidth: 0 }}>
              <Search size={14} style={{ position: "absolute", left: 11, top: "50%", transform: "translateY(-50%)", color: "hsl(240 5% 58%)" }} />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Buscar ferramenta, módulo ou parâmetro..."
                style={{
                  width: "100%",
                  background: "#111113",
                  border: "1px solid hsl(240 4% 20%)",
                  borderRadius: 8,
                  padding: "9px 11px 9px 32px",
                  color: "#fafafa",
                  fontSize: isMobile ? 16 : 12,
                  boxSizing: "border-box",
                }}
              />
            </div>
            <div className="ios-select-wrap" style={{ flex: isMobile ? "1 1 150px" : undefined }}>
              <select
                value={moduleFilter}
                onChange={(e) => setModuleFilter(e.target.value)}
                style={{
                  width: isMobile ? "100%" : undefined,
                  background: "#111113",
                  border: "1px solid hsl(240 4% 20%)",
                  borderRadius: 8,
                  padding: "9px 30px 9px 10px",
                  color: "#fafafa",
                  fontSize: isMobile ? 16 : 12,
                }}
              >
                <option value="todos">Todos os módulos ({docs.totals.tools})</option>
                {docs.modules.map((m) => (
                  <option key={m} value={m}>
                    {m} ({docs.moduleCounts[m] ?? 0})
                  </option>
                ))}
              </select>
            </div>
            <div className="ios-select-wrap" style={{ flex: isMobile ? "1 1 150px" : undefined }}>
              <select
                value={riskFilter}
                onChange={(e) => setRiskFilter(e.target.value as any)}
                style={{
                  width: isMobile ? "100%" : undefined,
                  background: "#111113",
                  border: "1px solid hsl(240 4% 20%)",
                  borderRadius: 8,
                  padding: "9px 30px 9px 10px",
                  color: "#fafafa",
                  fontSize: isMobile ? 16 : 12,
                }}
              >
                <option value="todos">Todos os níveis</option>
                <option value="read">Leitura</option>
                <option value="tier1_direct">Tier 1 (Execução Direta)</option>
                <option value="tier2_confirmed">Tier 2 (dry_run → confirmado)</option>
              </select>
            </div>
          </div>

          {/* Master-Detail Explorer (Desktop 2-col; Mobile list + fullscreen ResponsiveSheet inspector) */}
          <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "repeat(auto-fit, minmax(min(300px, 100%), 1fr))", gap: 14, alignItems: "start" }}>
            {/* Tool List */}
            <div
              style={{
                maxHeight: isMobile ? undefined : 620,
                overflowY: isMobile ? undefined : "auto",
                display: "flex",
                flexDirection: "column",
                gap: 6,
                paddingRight: isMobile ? 0 : 4,
                minWidth: 0,
              }}
            >
              {filteredTools.length === 0 ? (
                <div style={{ padding: 18, fontSize: 12, color: "hsl(240 5% 65%)", textAlign: "center", border: "1px dashed hsl(240 4% 20%)", borderRadius: 10 }}>
                  Nenhuma ferramenta encontrada para este filtro.
                </div>
              ) : (
                filteredTools.map((t) => {
                  const selected = activeTool?.name === t.name;
                  const rm = riskMeta(t.riskTier, t.destructive);
                  return (
                    <button
                      key={t.name}
                      type="button"
                      onClick={() => {
                        setSelectedToolName(t.name);
                        setPayloadStep("dry_run");
                        if (isMobile) setMobileInspectorOpen(true);
                      }}
                      style={{
                        textAlign: "left",
                        padding: isMobile ? "12px" : "10px 12px",
                        borderRadius: 9,
                        cursor: "pointer",
                        background: selected ? "hsl(265 85% 62% / 0.14)" : "#111113",
                        border: `1px solid ${selected ? "hsl(265 85% 62% / 0.55)" : "hsl(240 4% 18%)"}`,
                        display: "flex",
                        flexDirection: "column",
                        gap: 5,
                        minWidth: 0,
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <code style={{ fontSize: 12, fontWeight: 700, color: selected ? "#fff" : "#e4e4e7", wordBreak: "break-all" }}>{t.name}</code>
                        <span
                          style={{
                            fontSize: 9,
                            fontWeight: 700,
                            padding: "2px 6px",
                            borderRadius: 8,
                            color: rm.color,
                            background: rm.bg,
                            border: `1px solid ${rm.border}`,
                          }}
                        >
                          {rm.label}
                        </span>
                      </div>
                      <div style={{ fontSize: 11, color: "hsl(240 5% 65%)", lineHeight: 1.35 }}>
                        {t.description.length > 96 ? `${t.description.slice(0, 96)}...` : t.description}
                      </div>
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, fontSize: 10, color: "hsl(240 5% 55%)" }}>
                        <span>módulo: {t.module}</span>
                        <span>·</span>
                        <span>escopo: {t.requiredScope}</span>
                      </div>
                    </button>
                  );
                })
              )}
            </div>

            {/* Detail Inspector (Inline on Desktop, Fullscreen ResponsiveSheet on Mobile) */}
            {(() => {
              if (!activeTool) return null;
              const inspectorContent = (
                <div style={{ display: "flex", flexDirection: "column", gap: 14, minWidth: 0 }}>
                  <div>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                      <code style={{ fontSize: 15, fontWeight: 700, color: "hsl(265 85% 74%)", wordBreak: "break-all" }}>{activeTool.name}</code>
                      {(() => {
                        const rm = riskMeta(activeTool.riskTier, activeTool.destructive);
                        return (
                          <span style={{ fontSize: 10, fontWeight: 700, padding: "3px 8px", borderRadius: 10, color: rm.color, background: rm.bg, border: `1px solid ${rm.border}` }}>
                            {rm.label}
                          </span>
                        );
                      })()}
                    </div>
                    <p style={{ margin: "6px 0 0", fontSize: 12, color: "#d4d4d8", lineHeight: 1.45 }}>{activeTool.description}</p>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 8, fontSize: 11, color: "hsl(240 5% 65%)" }}>
                      <span>
                        <strong>Módulo:</strong> {activeTool.module}
                      </span>
                      <span>·</span>
                      <span>
                        <strong>Escopo:</strong> <code style={{ wordBreak: "break-all" }}>{activeTool.requiredScopesAny.join(" ou ")}</code>
                      </span>
                    </div>
                  </div>

                  {/* Parameters Table */}
                  <div>
                    <div style={{ fontSize: 11, fontWeight: 700, color: "hsl(240 5% 70%)", textTransform: "uppercase", marginBottom: 6 }}>
                      Parâmetros ({activeTool.parameters.length})
                    </div>
                    {activeTool.parameters.length === 0 ? (
                      <div style={{ fontSize: 11, color: "hsl(240 5% 58%)", padding: "8px 10px", background: "#09090b", borderRadius: 8 }}>
                        Nenhum parâmetro obrigatório — envie <code>{"{}"}</code>.
                      </div>
                    ) : (
                      <div style={{ display: "flex", flexDirection: "column", gap: 5, maxHeight: isMobile ? undefined : 220, overflowY: isMobile ? undefined : "auto" }}>
                        {activeTool.parameters.map((p) => (
                          <div
                            key={p.name}
                            style={{
                              padding: "7px 10px",
                              borderRadius: 7,
                              background: "#09090b",
                              border: "1px solid hsl(240 4% 16%)",
                              display: "flex",
                              flexDirection: "column",
                              gap: 2,
                              minWidth: 0,
                            }}
                          >
                            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                              <code style={{ fontSize: 11, fontWeight: 700, color: "#fafafa", wordBreak: "break-all" }}>{p.name}</code>
                              <span style={{ fontSize: 10, color: "hsl(190 80% 58%)" }}>{p.type}</span>
                              {p.required && (
                                <span style={{ fontSize: 9, fontWeight: 700, padding: "1px 5px", borderRadius: 6, background: "hsl(0 75% 62% / 0.16)", color: "hsl(0 75% 68%)" }}>
                                  obrigatório
                                </span>
                              )}
                              {p.default !== null && p.default !== undefined && (
                                <span style={{ fontSize: 10, color: "hsl(240 5% 55%)" }}>padrão: {JSON.stringify(p.default)}</span>
                              )}
                            </div>
                            {p.description && <div style={{ fontSize: 11, color: "hsl(240 5% 65%)" }}>{p.description}</div>}
                            {p.enum && (
                              <div style={{ fontSize: 10, color: "hsl(265 85% 74%)", wordBreak: "break-word" }}>
                                valores: {p.enum.map((v) => JSON.stringify(v)).join(" | ")}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Payload Code Box (dedicated header bar above <pre> so Copy never overlaps code!) */}
                  <div style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
                      <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
                        {(["jsonrpc", "curl", "fetch"] as const).map((fmt) => (
                          <button
                            key={fmt}
                            type="button"
                            onClick={() => setPayloadFormat(fmt)}
                            style={{
                              padding: isMobile ? "7px 10px" : "4px 9px",
                              minHeight: isMobile ? 36 : undefined,
                              borderRadius: 6,
                              fontSize: 11,
                              fontWeight: 600,
                              cursor: "pointer",
                              background: payloadFormat === fmt ? "hsl(265 85% 62% / 0.22)" : "rgba(255,255,255,0.04)",
                              border: `1px solid ${payloadFormat === fmt ? "hsl(265 85% 62% / 0.5)" : "hsl(240 4% 20%)"}`,
                              color: payloadFormat === fmt ? "#e9d5ff" : "#a1a1aa",
                            }}
                          >
                            {fmt === "jsonrpc" ? "JSON-RPC 2.0" : fmt === "curl" ? "cURL" : "TS / fetch"}
                          </button>
                        ))}
                      </div>

                      {activeTool.riskTier === "tier2_confirmed" && (
                        <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                          <button
                            type="button"
                            onClick={() => setPayloadStep("dry_run")}
                            style={{
                              padding: isMobile ? "7px 9px" : "4px 8px",
                              minHeight: isMobile ? 36 : undefined,
                              borderRadius: 6,
                              fontSize: 10,
                              fontWeight: 700,
                              cursor: "pointer",
                              background: payloadStep === "dry_run" ? "rgba(245,158,11,0.18)" : "transparent",
                              border: `1px solid ${payloadStep === "dry_run" ? "rgba(245,158,11,0.45)" : "hsl(240 4% 20%)"}`,
                              color: payloadStep === "dry_run" ? "#fbbf24" : "#a1a1aa",
                            }}
                          >
                            1. Prévia (dry_run)
                          </button>
                          <button
                            type="button"
                            onClick={() => setPayloadStep("confirmed")}
                            style={{
                              padding: isMobile ? "7px 9px" : "4px 8px",
                              minHeight: isMobile ? 36 : undefined,
                              borderRadius: 6,
                              fontSize: 10,
                              fontWeight: 700,
                              cursor: "pointer",
                              background: payloadStep === "confirmed" ? "hsl(152 65% 45% / 0.18)" : "transparent",
                              border: `1px solid ${payloadStep === "confirmed" ? "hsl(152 65% 45% / 0.45)" : "hsl(240 4% 20%)"}`,
                              color: payloadStep === "confirmed" ? "hsl(152 65% 58%)" : "#a1a1aa",
                            }}
                          >
                            2. Confirmado
                          </button>
                        </div>
                      )}
                    </div>

                    <div style={{ borderRadius: 8, background: "#09090b", border: "1px solid hsl(240 4% 18%)", overflow: "hidden", minWidth: 0 }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "6px 10px", borderBottom: "1px solid hsl(240 4% 16%)", background: "rgba(255,255,255,0.02)" }}>
                        <span style={{ fontSize: 10, fontWeight: 700, color: "#71717a", textTransform: "uppercase" }}>
                          {payloadFormat === "jsonrpc" ? "JSON-RPC 2.0" : payloadFormat === "curl" ? "cURL" : "TypeScript / fetch"}
                        </span>
                        <button
                          type="button"
                          onClick={() => void handleCopy(`code-${activeTool.name}`, formattedCode, "Payload copiado!")}
                          style={{
                            padding: isMobile ? "6px 10px" : "4px 8px",
                            minHeight: isMobile ? 34 : undefined,
                            borderRadius: 6,
                            background: "rgba(255,255,255,0.08)",
                            border: "1px solid hsl(240 4% 25%)",
                            color: "#fafafa",
                            fontSize: 11,
                            fontWeight: 600,
                            cursor: "pointer",
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 5,
                          }}
                        >
                          {copiedId === `code-${activeTool.name}` ? <Check size={12} /> : <Copy size={12} />}
                          {copiedId === `code-${activeTool.name}` ? "Copiado" : "Copiar"}
                        </button>
                      </div>
                      <pre
                        style={{
                          margin: 0,
                          padding: "12px",
                          color: "#e4e4e7",
                          fontSize: 11,
                          lineHeight: 1.45,
                          overflowX: "auto",
                          maxHeight: isMobile ? 320 : 280,
                          maxWidth: "100%",
                        }}
                      >
                        {formattedCode}
                      </pre>
                    </div>
                  </div>
                </div>
              );

              if (isMobile) {
                return (
                  <ResponsiveSheet
                    open={mobileInspectorOpen}
                    onClose={() => setMobileInspectorOpen(false)}
                    title={activeTool.name}
                    subtitle={`Módulo: ${activeTool.module}`}
                    mobileVariant="fullscreen"
                    layer="modal"
                  >
                    {inspectorContent}
                  </ResponsiveSheet>
                );
              }

              return (
                <div
                  style={{
                    background: "#111113",
                    border: "1px solid hsl(240 4% 20%)",
                    borderRadius: 12,
                    padding: 16,
                    minWidth: 0,
                  }}
                >
                  {inspectorContent}
                </div>
              );
            })()}
          </div>
        </div>
      )}

      {/* ─── SECTION 2: RESOURCES & PROMPTS ─── */}
      {section === "resources" && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(300px, 100%), 1fr))", gap: 14 }}>
          <div style={{ display: "flex", flexDirection: "column", gap: 10, minWidth: 0 }}>
            <div style={{ fontSize: 12, fontWeight: 700, color: "#fafafa", textTransform: "uppercase" }}>
              MCP Resources ({docs.resources.length})
            </div>
            {docs.resources.map((r) => (
              <div key={r.uri} style={{ background: "#111113", border: "1px solid hsl(240 4% 20%)", borderRadius: 10, padding: 12, display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <code style={{ fontSize: 12, fontWeight: 700, color: "hsl(152 65% 55%)", wordBreak: "break-all" }}>{r.uri}</code>
                  <button
                    type="button"
                    onClick={() => void handleCopy(`res-${r.uri}`, buildCurl(docs.endpoint, r.rpcRead), "cURL do Resource copiado!")}
                    style={{ padding: isMobile ? "6px 10px" : "3px 8px", minHeight: isMobile ? 34 : undefined, borderRadius: 6, background: "rgba(255,255,255,0.06)", border: "1px solid hsl(240 4% 22%)", color: "#e4e4e7", fontSize: 11, cursor: "pointer" }}
                  >
                    {copiedId === `res-${r.uri}` ? "Copiado" : "Copiar cURL"}
                  </button>
                </div>
                <div style={{ fontSize: 12, fontWeight: 600, color: "#fafafa" }}>{r.name}</div>
                <div style={{ fontSize: 11, color: "hsl(240 5% 65%)" }}>{r.description}</div>
                <div style={{ fontSize: 10, color: "hsl(240 5% 55%)" }}>Escopo: <code>{r.requiredScope}</code></div>
              </div>
            ))}
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 10, minWidth: 0 }}>
            <div style={{ fontSize: 12, fontWeight: 700, color: "#fafafa", textTransform: "uppercase" }}>
              MCP Prompts ({docs.prompts.length})
            </div>
            {docs.prompts.map((p) => (
              <div key={p.name} style={{ background: "#111113", border: "1px solid hsl(240 4% 20%)", borderRadius: 10, padding: 12, display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <code style={{ fontSize: 12, fontWeight: 700, color: "hsl(265 85% 74%)", wordBreak: "break-all" }}>{p.name}</code>
                  <button
                    type="button"
                    onClick={() => void handleCopy(`prm-${p.name}`, buildCurl(docs.endpoint, p.rpcGet), "cURL do Prompt copiado!")}
                    style={{ padding: isMobile ? "6px 10px" : "3px 8px", minHeight: isMobile ? 34 : undefined, borderRadius: 6, background: "rgba(255,255,255,0.06)", border: "1px solid hsl(240 4% 22%)", color: "#e4e4e7", fontSize: 11, cursor: "pointer" }}
                  >
                    {copiedId === `prm-${p.name}` ? "Copiado" : "Copiar cURL"}
                  </button>
                </div>
                <div style={{ fontSize: 11, color: "hsl(240 5% 65%)" }}>{p.description}</div>
                <div style={{ fontSize: 10, color: "hsl(240 5% 55%)" }}>
                  Escopo: <code>{p.requiredScope}</code>
                  {p.arguments.length > 0 && ` · Args: ${p.arguments.map((a) => a.name).join(", ")}`}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ─── SECTION 3: BEST PRACTICES & ERROR CODES ─── */}
      {section === "practices" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 14, minWidth: 0 }}>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(280px, 100%), 1fr))", gap: 10 }}>
            {docs.bestPractices.map((bp) => (
              <div key={bp.id} style={{ background: "#111113", border: "1px solid hsl(240 4% 20%)", borderRadius: 10, padding: 14, display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <strong style={{ fontSize: 13, color: "#fafafa" }}>{bp.title}</strong>
                  <span style={{ fontSize: 10, fontWeight: 700, padding: "2px 7px", borderRadius: 10, background: "hsl(265 85% 62% / 0.16)", color: "#e9d5ff" }}>
                    {bp.badge}
                  </span>
                </div>
                <p style={{ margin: 0, fontSize: 12, color: "hsl(240 5% 70%)", lineHeight: 1.4 }}>{bp.summary}</p>
                <ul style={{ margin: 0, paddingLeft: 18, display: "flex", flexDirection: "column", gap: 4, fontSize: 11, color: "hsl(240 5% 65%)", lineHeight: 1.4 }}>
                  {bp.rules.map((r, i) => (
                    <li key={i}>{r}</li>
                  ))}
                </ul>
              </div>
            ))}
          </div>

          {/* Error Codes Table */}
          <div style={{ background: "#111113", border: "1px solid hsl(240 4% 20%)", borderRadius: 10, padding: 14, minWidth: 0 }}>
            <div style={{ fontSize: 12, fontWeight: 700, color: "#fafafa", marginBottom: 8 }}>
              Códigos de Erro Estruturados (<code style={{ wordBreak: "break-word" }}>{"{ erro: { codigo, mensagem, detalhes } }"}</code>)
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(220px, 100%), 1fr))", gap: 8 }}>
              {docs.errorCodes.map((ec) => (
                <div key={ec.codigo} style={{ padding: 10, borderRadius: 8, background: "#09090b", border: "1px solid hsl(240 4% 16%)", minWidth: 0 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                    <code style={{ fontSize: 12, fontWeight: 700, color: "hsl(0 75% 65%)", wordBreak: "break-all" }}>{ec.codigo}</code>
                    <span style={{ fontSize: 10, color: "hsl(240 5% 58%)", flexShrink: 0 }}>HTTP {ec.http}</span>
                  </div>
                  <div style={{ fontSize: 11, color: "hsl(240 5% 65%)", marginTop: 4, lineHeight: 1.35 }}>{ec.quando}</div>
                </div>
              ))}
            </div>
          </div>

          {/* Muse System Prompt Preview */}
          <div style={{ background: "#111113", border: "1px solid hsl(265 85% 62% / 0.35)", borderRadius: 10, padding: 14, minWidth: 0 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 8 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 700, color: "#e9d5ff" }}>
                <FileCode2 size={14} /> System Prompt pronto para colar na Muse
              </div>
              <button
                type="button"
                onClick={() => void handleCopy("muse-prompt-2", docs.museSystemPrompt, "System Prompt copiado!")}
                style={{ padding: isMobile ? "7px 12px" : "4px 10px", minHeight: isMobile ? 36 : undefined, borderRadius: 6, background: "hsl(265 85% 62% / 0.2)", border: "1px solid hsl(265 85% 62% / 0.5)", color: "#e9d5ff", fontSize: 11, fontWeight: 600, cursor: "pointer" }}
              >
                {copiedId === "muse-prompt-2" ? "Copiado!" : "Copiar Prompt"}
              </button>
            </div>
            <pre style={{ margin: 0, padding: 10, borderRadius: 8, background: "#09090b", fontSize: 11, color: "#d4d4d8", whiteSpace: "pre-wrap", wordBreak: "break-word", lineHeight: 1.45 }}>
              {docs.museSystemPrompt}
            </pre>
          </div>
        </div>
      )}

      {/* ─── SECTION 4: INBOUND WEBHOOKS HMAC ─── */}
      {section === "webhooks" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }}>
          <div style={{ background: "#111113", border: "1px solid hsl(240 4% 20%)", borderRadius: 10, padding: 14, display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: "#fafafa" }}>
              Webhooks de Entrada com Assinatura {docs.webhooks.algorithm}
            </div>
            <div style={{ fontSize: 12, color: "hsl(240 5% 70%)", wordBreak: "break-word" }}>
              Endpoint: <code style={{ color: "hsl(265 85% 74%)", wordBreak: "break-all" }}>POST {docs.webhooks.endpoint_pattern}</code>
            </div>
            <div style={{ fontSize: 12, color: "hsl(240 5% 70%)", wordBreak: "break-word" }}>
              Fórmula da assinatura: <code style={{ color: "hsl(152 65% 58%)", wordBreak: "break-all" }}>{docs.webhooks.signature_formula}</code>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(220px, 100%), 1fr))", gap: 8, marginTop: 4 }}>
              {docs.webhooks.headers.map((h) => (
                <div key={h.name} style={{ padding: 9, borderRadius: 8, background: "#09090b", border: "1px solid hsl(240 4% 16%)", minWidth: 0 }}>
                  <code style={{ fontSize: 11, fontWeight: 700, color: "#fafafa", wordBreak: "break-all" }}>{h.name}</code>
                  <div style={{ fontSize: 10, color: "hsl(190 80% 58%)", marginTop: 2, wordBreak: "break-all" }}>{h.example}</div>
                  <div style={{ fontSize: 11, color: "hsl(240 5% 65%)", marginTop: 3 }}>{h.desc}</div>
                </div>
              ))}
            </div>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(280px, 100%), 1fr))", gap: 10 }}>
            {docs.webhooks.events.map((ev) => {
              const json = JSON.stringify(ev.payload, null, 2);
              return (
                <div key={ev.event} style={{ background: "#111113", border: "1px solid hsl(240 4% 20%)", borderRadius: 10, padding: 12, display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <code style={{ fontSize: 12, fontWeight: 700, color: "#fbbf24", wordBreak: "break-all" }}>{ev.event}</code>
                    <button
                      type="button"
                      onClick={() => void handleCopy(`wh-${ev.event}`, json, `Payload ${ev.event} copiado!`)}
                      style={{ padding: isMobile ? "6px 10px" : "3px 8px", minHeight: isMobile ? 34 : undefined, borderRadius: 6, background: "rgba(255,255,255,0.06)", border: "1px solid hsl(240 4% 22%)", color: "#e4e4e7", fontSize: 11, cursor: "pointer" }}
                    >
                      {copiedId === `wh-${ev.event}` ? "Copiado" : "Copiar JSON"}
                    </button>
                  </div>
                  <div style={{ fontSize: 12, fontWeight: 600, color: "#fafafa" }}>{ev.title}</div>
                  <div style={{ fontSize: 11, color: "hsl(240 5% 65%)" }}>{ev.description}</div>
                  <pre style={{ margin: 0, padding: 10, borderRadius: 7, background: "#09090b", fontSize: 11, color: "#d4d4d8", overflowX: "auto", maxWidth: "100%" }}>
                    {json}
                  </pre>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
