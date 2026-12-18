import { useState, useEffect, useCallback } from "react";
import {
  KeyRound,
  Plus,
  Copy,
  Check,
  Shield,
  Trash2,
  Sparkles,
  RefreshCw,
  AlertTriangle,
  Activity,
  ChevronDown,
  ChevronRight,
  Zap,
  BookOpen,
} from "lucide-react";
import { toast } from "sonner";
import { API } from "../lib/api";
import { confirmDialog } from "./finance-ui";
import { McpApiLibraryPanel } from "./McpApiLibraryPanel";
import { MotionButton, MotionCollapse, SlidingTabs, TabTransition } from "./motion";
import { ListItemSkeleton } from "./skeletons";
import { useIsMobile } from "../hooks/use-mobile";
import {
  notifyClientMessagingPolicyUpdated,
  useClientMessagingPolicy,
} from "../hooks/use-client-messaging-policy";

interface McpWorkspaceMember {
  id: string;
  name: string;
  email: string;
  role: string;
}

interface McpApiKeyRow {
  id: string;
  name: string;
  actorLabel: string;
  userId?: string | null;
  ownerName?: string | null;
  ownerEmail?: string | null;
  ownerRole?: string | null;
  keyPrefix: string;
  scopes: string[];
  isActive: boolean;
  lastUsedAt?: string | null;
  createdAt: string;
  revokedAt?: string | null;
}

interface McpAuditRow {
  id: string;
  modulo: string;
  ferramenta: string;
  ator: string;
  origem?: string;
  ator_exibicao?: string;
  usuario_id?: string | null;
  nivel_risco: "read" | "tier1_direct" | "tier2_confirmed";
  confirmado: boolean;
  dry_run: boolean;
  status: "ok" | "error" | "denied";
  codigo_erro?: string | null;
  duracao_ms: number;
  idempotency_key?: string | null;
  parametros?: Record<string, unknown> | null;
  resumo_resultado?: Record<string, unknown> | null;
  criado_em: string | null;
}

interface ScopeMetaItem {
  label: string;
  group: string;
  desc: string;
  color: string;
}

const SCOPE_META: Record<string, ScopeMetaItem> = {
  "sistema:ler": {
    label: "sistema:ler",
    group: "Sistema & Admin",
    desc: "Painel executivo, busca global, auditoria unificada e webhooks (leitura)",
    color: "hsl(190 80% 55%)",
  },
  "sistema:admin": {
    label: "sistema:admin",
    group: "Sistema & Admin",
    desc: "Exclusão de projeto/coluna, admin WhatsApp, webhooks e envio de Push (Tier 2)",
    color: "hsl(0 75% 62%)",
  },
  "financeiro:ler": {
    label: "financeiro:ler",
    group: "Financeiro & Comercial",
    desc: "Resumo, lançamentos, DRE, fluxo de caixa, diagnóstico, orçamentos e comissões",
    color: "hsl(152 65% 48%)",
  },
  "financeiro:escrever": {
    label: "financeiro:escrever",
    group: "Financeiro & Comercial",
    desc: "Lançamentos, baixas, estornos, alçadas, contas, categorias, módulos e vendas (Tier 2)",
    color: "hsl(265 85% 66%)",
  },
  "clientes:escrever": {
    label: "clientes:escrever",
    group: "Financeiro & Comercial",
    desc: "Criar, editar, desativar/reativar clientes e configurar contratos (Tier 2)",
    color: "hsl(220 75% 60%)",
  },
  "cobranca:enviar": {
    label: "cobranca:enviar",
    group: "Financeiro & Comercial",
    desc: "Disparar cobranças Pix no WhatsApp para clientes (Tier 2)",
    color: "#F59E0B",
  },
  "projetos:ler": {
    label: "projetos:ler",
    group: "Projetos, Tarefas, Metas & Reuniões",
    desc: "Projetos, boards Kanban, tarefas, subtarefas, comentários, metas e reuniões",
    color: "hsl(152 65% 48%)",
  },
  "projetos:escrever": {
    label: "projetos:escrever",
    group: "Projetos, Tarefas, Metas & Reuniões",
    desc: "Criar/editar/mover tarefas, Kanban, comentários, timer, metas e reuniões (Tier 1 direto)",
    color: "hsl(265 85% 66%)",
  },
  "whatsapp:ler": {
    label: "whatsapp:ler",
    group: "WhatsApp & Funil Demo",
    desc: "Status da sessão, inbox/conversas, mensagens, contatos, templates e prévia Pix",
    color: "hsl(142 70% 48%)",
  },
  "whatsapp:enviar": {
    label: "whatsapp:enviar",
    group: "WhatsApp & Funil Demo",
    desc: "Enviar texto/mídia/Pix no WhatsApp, gerenciar contatos, opt-in e retry (Tier 2)",
    color: "#F59E0B",
  },
  "leads:ler": {
    label: "leads:ler",
    group: "WhatsApp & Funil Demo",
    desc: "Listar leads do funil demo, KPIs, histórico de mensagens e réguas de cadência",
    color: "hsl(190 80% 55%)",
  },
  "leads:escrever": {
    label: "leads:escrever",
    group: "WhatsApp & Funil Demo",
    desc: "Atualizar status/notas/pausar (Tier 1), simular, disparar passo agora e editar cadência (Tier 2)",
    color: "hsl(285 80% 65%)",
  },
  "equipe:ler": {
    label: "equipe:ler",
    group: "Equipe / Workspace",
    desc: "Listar membros, papéis, telefones e perfis do workspace",
    color: "hsl(152 65% 48%)",
  },
  "equipe:admin": {
    label: "equipe:admin",
    group: "Equipe / Workspace",
    desc: "Criar, editar papel ou remover membros (Tier 2; troca de senha bloqueada)",
    color: "hsl(0 75% 62%)",
  },
};

const PRESETS: Array<{ id: string; label: string; badge: string; scopes: string[] }> = [
  {
    id: "leitura_total",
    label: "Somente Leitura Total",
    badge: "Seguro",
    scopes: ["sistema:ler", "financeiro:ler", "projetos:ler", "whatsapp:ler", "leads:ler", "equipe:ler"],
  },
  {
    id: "operacao_diaria",
    label: "Operação Diária",
    badge: "Sem Admin",
    scopes: [
      "sistema:ler",
      "financeiro:ler",
      "financeiro:escrever",
      "clientes:escrever",
      "cobranca:enviar",
      "projetos:ler",
      "projetos:escrever",
      "whatsapp:ler",
      "whatsapp:enviar",
      "leads:ler",
      "leads:escrever",
      "equipe:ler",
    ],
  },
  {
    id: "super_muse",
    label: "Super Muse (Total)",
    badge: "14 escopos",
    scopes: Object.keys(SCOPE_META),
  },
  {
    id: "financeiro_only",
    label: "Financeiro Only",
    badge: "Clássico",
    scopes: ["financeiro:ler", "financeiro:escrever", "clientes:escrever", "cobranca:enviar"],
  },
];

const MODULE_OPTIONS = [
  "todos",
  "sistema",
  "financeiro",
  "projetos",
  "tarefas",
  "metas",
  "reunioes",
  "whatsapp",
  "leads",
  "equipe",
  "integracoes",
];

export function McpSettingsPanel() {
  const isMobile = useIsMobile();
  const [activeTab, setActiveTab] = useState<"keys" | "audit" | "docs">("keys");
  const [keys, setKeys] = useState<McpApiKeyRow[]>([]);
  const [members, setMembers] = useState<McpWorkspaceMember[]>([]);
  const [totalTools, setTotalTools] = useState<number>(99);
  const [toolsByScope, setToolsByScope] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  // Audit state
  const [auditRows, setAuditRows] = useState<McpAuditRow[]>([]);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditModule, setAuditModule] = useState("todos");
  const [auditStatus, setAuditStatus] = useState("todos");
  const [auditActor, setAuditActor] = useState("todos");
  const [expandedAuditId, setExpandedAuditId] = useState<string | null>(null);

  // Form state (key strictly bound to a real workspace owner: Tarcísio or Lucas)
  const [ownerUserId, setOwnerUserId] = useState<string>("");
  const [name, setName] = useState("Muse — Tarcísio (Super Muse)");
  const [selectedScopes, setSelectedScopes] = useState<string[]>(PRESETS[0].scopes);
  const [newlyCreatedToken, setNewlyCreatedToken] = useState<string | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const messagingPolicy = useClientMessagingPolicy();
  const [savingPolicy, setSavingPolicy] = useState(false);

  const handleToggleConfirmClientMessage = async () => {
    const nextValue = !messagingPolicy.confirmBeforeClientMessage;
    setSavingPolicy(true);
    try {
      const res = await API.put<{ settings?: { confirmBeforeClientMessage?: boolean; receiptEnabled?: boolean; autoBillingEnabled?: boolean } }>(
        "/whatsapp/settings",
        { confirmBeforeClientMessage: nextValue },
      );
      notifyClientMessagingPolicyUpdated({
        confirmBeforeClientMessage: res?.settings?.confirmBeforeClientMessage ?? nextValue,
        receiptEnabled: res?.settings?.receiptEnabled ?? messagingPolicy.receiptEnabled,
        autoBillingEnabled: res?.settings?.autoBillingEnabled ?? messagingPolicy.autoBillingEnabled,
      });
      toast.success(
        nextValue
          ? "Confirmação obrigatória ativada: interface e MCP sempre perguntarão antes de enviar mensagem ao cliente."
          : "Confirmação obrigatória desativada: interface e MCP usarão o padrão configurado (ainda com opção por ação).",
      );
    } catch (err: any) {
      toast.error(err?.message || "Não foi possível atualizar a política de envio ao cliente.");
    } finally {
      setSavingPolicy(false);
    }
  };

  const mcpUrl =
    typeof window !== "undefined"
      ? `${window.location.origin}/api/mcp`
      : "https://leadger.teltech.com.br/api/mcp";

  const loadKeys = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await API.get<{
        keys: McpApiKeyRow[];
        members?: McpWorkspaceMember[];
        totalTools?: number;
        toolsByScope?: Record<string, number>;
      }>("/finance/mcp-keys");
      setKeys(res?.keys ?? []);
      if (Array.isArray(res?.members) && res.members.length > 0) {
        setMembers(res.members);
        setOwnerUserId((prev) => prev || res.members![0].id);
      }
      if (res?.totalTools) setTotalTools(res.totalTools);
      if (res?.toolsByScope) setToolsByScope(res.toolsByScope);
    } catch (err: any) {
      setError(err?.message || "Não foi possível carregar as chaves MCP.");
    } finally {
      setLoading(false);
    }
  }, []);

  const loadAudit = useCallback(async () => {
    setAuditLoading(true);
    try {
      const qs = new URLSearchParams();
      if (auditModule !== "todos") qs.set("modulo", auditModule);
      if (auditStatus !== "todos") qs.set("status", auditStatus);
      if (auditActor !== "todos") qs.set("ator", auditActor);
      qs.set("por_pagina", "40");
      const res = await API.get<{ registros: McpAuditRow[] }>(`/finance/mcp-audit?${qs.toString()}`);
      setAuditRows(res?.registros ?? []);
    } catch (err: any) {
      toast.error(err?.message || "Erro ao carregar auditoria MCP.");
    } finally {
      setAuditLoading(false);
    }
  }, [auditModule, auditStatus, auditActor]);

  useEffect(() => {
    void loadKeys();
  }, [loadKeys]);

  useEffect(() => {
    if (activeTab === "audit") {
      void loadAudit();
    }
  }, [activeTab, loadAudit]);

  const toggleScope = (scope: string) => {
    setSelectedScopes((prev) =>
      prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope],
    );
  };

  const handleCreateKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      toast.error("Informe um nome para identificar esta chave.");
      return;
    }
    if (selectedScopes.length === 0) {
      toast.error("Selecione ao menos um escopo.");
      return;
    }
    try {
      setCreating(true);
      const res = await API.post<{ key: McpApiKeyRow; token: string }>("/finance/mcp-keys", {
        name: name.trim(),
        userId: ownerUserId || undefined,
        scopes: selectedScopes,
      });
      setNewlyCreatedToken(res.token);
      toast.success("Chave MCP criada! Copie o token agora — ele não será exibido novamente.");
      await loadKeys();
    } catch (err: any) {
      toast.error(err?.message || "Erro ao criar chave MCP.");
    } finally {
      setCreating(false);
    }
  };

  const handleApplyPresetToKey = async (key: McpApiKeyRow, scopes: string[], presetLabel: string) => {
    try {
      await API.put(`/finance/mcp-keys/${key.id}`, { scopes });
      toast.success(`Preset "${presetLabel}" aplicado à chave "${key.name}".`);
      await loadKeys();
    } catch (err: any) {
      toast.error(err?.message || "Erro ao atualizar escopos.");
    }
  };

  const handleToggleKeyScope = async (key: McpApiKeyRow, scope: string) => {
    const next = key.scopes.includes(scope)
      ? key.scopes.filter((s) => s !== scope)
      : [...key.scopes, scope];
    if (next.length === 0) {
      toast.error("A chave precisa manter ao menos um escopo (ou revogue a chave).");
      return;
    }
    try {
      await API.put(`/finance/mcp-keys/${key.id}`, { scopes: next });
      toast.success("Escopos da chave atualizados.");
      await loadKeys();
    } catch (err: any) {
      toast.error(err?.message || "Erro ao atualizar escopos.");
    }
  };

  const handleRevoke = async (key: McpApiKeyRow) => {
    const ok = await confirmDialog({
      title: "Revogar chave MCP",
      message: `Deseja revogar imediatamente a chave "${key.name}" (${key.keyPrefix})? O agente perderá acesso ao servidor MCP na hora.`,
      confirmLabel: "Revogar agora",
      danger: true,
    });
    if (!ok) return;
    try {
      await API.delete(`/finance/mcp-keys/${key.id}`);
      toast.success("Chave MCP revogada.");
      await loadKeys();
    } catch (err: any) {
      toast.error(err?.message || "Erro ao revogar chave.");
    }
  };

  const copyText = async (val: string, kind: "token" | "url") => {
    try {
      await navigator.clipboard.writeText(val);
      if (kind === "token") {
        setCopiedToken(true);
        setTimeout(() => setCopiedToken(false), 2000);
      } else {
        setCopiedUrl(true);
        setTimeout(() => setCopiedUrl(false), 2000);
      }
      toast.success("Copiado para a área de transferência.");
    } catch {
      toast.error("Não foi possível copiar.");
    }
  };

  const groupedScopes = Object.entries(SCOPE_META).reduce<Record<string, Array<[string, ScopeMetaItem]>>>((acc, entry) => {
    const grp = entry[1].group;
    if (!acc[grp]) acc[grp] = [];
    acc[grp].push(entry);
    return acc;
  }, {});

  return (
    <div
      style={{
        marginTop: 28,
        background: "linear-gradient(135deg, rgba(28,28,34,0.94), rgba(18,18,23,0.94))",
        border: "1px solid hsl(240 4% 20%)",
        borderRadius: 14,
        padding: isMobile ? 16 : 24,
        display: "flex",
        flexDirection: "column",
        gap: 20,
        boxShadow: "0 10px 40px -10px rgba(0,0,0,0.55)",
        minWidth: 0,
      }}
    >
      {/* Header */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 12 }}>
        <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
          <div
            style={{
              width: 42,
              height: 42,
              borderRadius: 11,
              background: "hsl(265 85% 62% / 0.16)",
              border: "1px solid hsl(265 85% 62% / 0.35)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: "hsl(265 85% 70%)",
            }}
          >
            <KeyRound size={20} />
          </div>
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700, color: "#fafafa" }}>
                Servidor MCP Completo — Teltech Ledger (Muse)
              </h3>
              <span
                style={{
                  fontSize: 10,
                  fontWeight: 700,
                  padding: "2px 8px",
                  borderRadius: 10,
                  background: "hsl(152 65% 45% / 0.16)",
                  border: "1px solid hsl(152 65% 45% / 0.35)",
                  color: "hsl(152 65% 55%)",
                }}
              >
                v2.0 · {totalTools} Tools · 6 Resources · 5 Prompts
              </span>
            </div>
            <p style={{ margin: "4px 0 0", fontSize: 12, color: "hsl(240 5% 65%)", maxWidth: 680 }}>
              Acesso unificado aos 10 módulos (Financeiro, Projetos, Kanban, Tarefas, Metas, Reuniões, WhatsApp, Funil Demo, Equipe e Webhooks) com execução direta em ações operacionais (Tier 1), dry-run obrigatório em ações sensíveis (Tier 2) e auditoria completa.
            </p>
          </div>
        </div>

        {/* Tab switcher — SlidingTabs estilo iOS */}
        <div style={{ display: "flex", gap: 6, alignItems: "center", maxWidth: "100%", minWidth: 0 }}>
          <div className="no-scrollbar" style={{ overflowX: "auto", WebkitOverflowScrolling: "touch", maxWidth: "100%", minWidth: 0 }}>
            <SlidingTabs
              layoutId="mcp-settings-tabs"
              variant="pill"
              size="sm"
              value={activeTab}
              onChange={(next) => setActiveTab(next)}
              items={[
                { id: "keys", label: "Chaves & Escopos", icon: <KeyRound size={13} /> },
                { id: "audit", label: "Auditoria da Muse", icon: <Activity size={13} /> },
                { id: "docs", label: "Biblioteca API & Payloads", icon: <BookOpen size={13} /> },
              ]}
            />
          </div>
          <button
            type="button"
            aria-label="Atualizar dados MCP"
            className="btn-tactile"
            onClick={() => (activeTab === "keys" ? void loadKeys() : void loadAudit())}
            style={{
              width: isMobile ? 40 : 34,
              height: isMobile ? 40 : 34,
              flexShrink: 0,
              borderRadius: 8,
              background: "rgba(255,255,255,0.05)",
              border: "1px solid hsl(240 4% 20%)",
              color: "#d4d4d8",
              fontSize: 12,
              cursor: "pointer",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <RefreshCw size={14} className={loading || auditLoading ? "animate-spin" : ""} />
          </button>
        </div>
      </div>

      {/* Endpoint Box */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          padding: "12px 14px",
          borderRadius: 10,
          background: "#111113",
          border: "1px solid hsl(240 4% 20%)",
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 3, minWidth: 0, flex: "1 1 220px" }}>
          <span style={{ fontSize: 10, textTransform: "uppercase", fontWeight: 700, color: "hsl(240 5% 65%)" }}>
            Endpoint MCP Único (Streamable HTTP · filtro opcional ?modulos=financeiro,projetos,whatsapp)
          </span>
          <code style={{ fontSize: 13, color: "hsl(265 85% 74%)", fontWeight: 600, wordBreak: "break-all" }}>{mcpUrl}</code>
        </div>
        <MotionButton
          type="button"
          status={copiedUrl ? "success" : "idle"}
          successLabel="Copiado"
          onClick={() => void copyText(mcpUrl, "url")}
          style={{
            padding: "8px 14px",
            minHeight: isMobile ? 42 : undefined,
            borderRadius: 8,
            background: "hsl(265 85% 62% / 0.15)",
            border: "1px solid hsl(265 85% 62% / 0.35)",
            color: "#e9d5ff",
            fontSize: 12,
            fontWeight: 600,
            cursor: "pointer",
            gap: 6,
          }}
        >
          <Copy size={13} /> Copiar URL
        </MotionButton>
      </div>

      {/* Global Client-Messaging Policy Switch (synced with Configurações → WhatsApp and MCP) */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 14,
          padding: "13px 16px",
          borderRadius: 12,
          background: messagingPolicy.confirmBeforeClientMessage
            ? "linear-gradient(135deg, hsl(152 65% 45% / 0.10), hsl(240 3% 12% / 0.9))"
            : "linear-gradient(135deg, rgba(245, 158, 11, 0.08), hsl(240 3% 12% / 0.9))",
          border: messagingPolicy.confirmBeforeClientMessage
            ? "1px solid hsl(152 65% 45% / 0.35)"
            : "1px solid rgba(245, 158, 11, 0.32)",
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "flex-start", gap: 10, minWidth: 0, flex: "1 1 260px" }}>
          <div
            style={{
              width: 34,
              height: 34,
              borderRadius: 9,
              background: messagingPolicy.confirmBeforeClientMessage
                ? "hsl(152 65% 45% / 0.16)"
                : "rgba(245, 158, 11, 0.16)",
              color: messagingPolicy.confirmBeforeClientMessage ? "hsl(152 65% 58%)" : "#fbbf24",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
              marginTop: 1,
            }}
          >
            <Shield size={16} />
          </div>
          <div style={{ minWidth: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span style={{ fontSize: 13, fontWeight: 700, color: "#fafafa" }}>
                Sempre perguntar antes de enviar mensagem ao cliente
              </span>
              <span
                style={{
                  fontSize: 10,
                  fontWeight: 700,
                  textTransform: "uppercase",
                  padding: "2px 8px",
                  borderRadius: 999,
                  background: messagingPolicy.confirmBeforeClientMessage
                    ? "hsl(152 65% 45% / 0.2)"
                    : "rgba(245, 158, 11, 0.2)",
                  color: messagingPolicy.confirmBeforeClientMessage ? "hsl(152 65% 65%)" : "#fcd34d",
                }}
              >
                {messagingPolicy.confirmBeforeClientMessage ? "Ativado" : "Desativado"}
              </span>
            </div>
            <p style={{ margin: "3px 0 0", fontSize: 11.5, color: "#a1a1aa", lineHeight: 1.45 }}>
              Controla o comportamento global na <strong>interface</strong> e no <strong>MCP</strong> (exige <code style={{ color: "#c4b5fd" }}>enviar_mensagem_cliente: true | false</code> em baixas, lançamentos pagos, cobranças Pix, reenvios e cadência).
            </p>
          </div>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={messagingPolicy.confirmBeforeClientMessage}
          disabled={savingPolicy}
          onClick={() => void handleToggleConfirmClientMessage()}
          className="ios-tap"
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 8,
            minHeight: 38,
            padding: "6px 12px",
            borderRadius: 999,
            border: messagingPolicy.confirmBeforeClientMessage
              ? "1px solid hsl(152 65% 45% / 0.55)"
              : "1px solid rgba(255,255,255,0.16)",
            background: messagingPolicy.confirmBeforeClientMessage
              ? "hsl(152 65% 45% / 0.22)"
              : "rgba(255,255,255,0.06)",
            color: messagingPolicy.confirmBeforeClientMessage ? "hsl(152 65% 68%)" : "#d4d4d8",
            fontSize: 12,
            fontWeight: 700,
            cursor: savingPolicy ? "wait" : "pointer",
            flexShrink: 0,
          }}
        >
          <span
            style={{
              width: 30,
              height: 18,
              borderRadius: 999,
              background: messagingPolicy.confirmBeforeClientMessage ? "hsl(152 65% 45%)" : "#3f3f46",
              position: "relative",
              display: "inline-block",
              transition: "background 0.2s ease",
            }}
          >
            <span
              style={{
                width: 14,
                height: 14,
                borderRadius: "50%",
                background: "#fff",
                position: "absolute",
                top: 2,
                left: messagingPolicy.confirmBeforeClientMessage ? 14 : 2,
                transition: "left 0.2s ease",
              }}
            />
          </span>
          {savingPolicy ? "Salvando..." : messagingPolicy.confirmBeforeClientMessage ? "Ativado" : "Desativado"}
        </button>
      </div>

      <TabTransition activeKey={activeTab}>
      {activeTab === "docs" ? (
        <McpApiLibraryPanel />
      ) : activeTab === "keys" ? (
        <>
          {/* Newly Generated Token Reveal */}
          {newlyCreatedToken && (
            <div
              style={{
                padding: "14px 16px",
                borderRadius: 10,
                background: "hsl(152 65% 45% / 0.12)",
                border: "1px solid hsl(152 65% 45% / 0.45)",
                display: "flex",
                flexDirection: "column",
                gap: 10,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8, color: "hsl(152 65% 60%)", fontSize: 13, fontWeight: 700 }}>
                <Sparkles size={15} /> Guarde esta credencial no cofre da Muse agora (exibida uma única vez):
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                <code
                  style={{
                    flex: 1,
                    minWidth: 220,
                    padding: "10px 12px",
                    borderRadius: 8,
                    background: "#111113",
                    border: "1px solid hsl(152 65% 45% / 0.35)",
                    color: "#fafafa",
                    fontSize: 12,
                    wordBreak: "break-all",
                  }}
                >
                  {newlyCreatedToken}
                </code>
                <button
                  type="button"
                  onClick={() => void copyText(newlyCreatedToken, "token")}
                  style={{
                    padding: "9px 14px",
                    borderRadius: 8,
                    background: "hsl(152 65% 45%)",
                    border: "none",
                    color: "#fff",
                    fontSize: 12,
                    fontWeight: 700,
                    cursor: "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                  }}
                >
                  {copiedToken ? <Check size={14} /> : <Copy size={14} />} {copiedToken ? "Copiado" : "Copiar Token"}
                </button>
              </div>
            </div>
          )}

          {/* Create Key Form */}
          <form
            onSubmit={handleCreateKey}
            style={{
              padding: 16,
              borderRadius: 12,
              background: "rgba(255,255,255,0.025)",
              border: "1px solid hsl(240 4% 20%)",
              display: "flex",
              flexDirection: "column",
              gap: 14,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
              <div style={{ fontSize: 13, fontWeight: 700, color: "#fafafa" }}>Gerar nova chave de API MCP</div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
                <span style={{ fontSize: 11, color: "hsl(240 5% 65%)", display: "inline-flex", alignItems: "center", gap: 4 }}>
                  <Zap size={12} /> Presets rápidos:
                </span>
                {PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => setSelectedScopes([...preset.scopes])}
                    style={{
                      padding: isMobile ? "7px 11px" : "4px 10px",
                      minHeight: isMobile ? 36 : undefined,
                      borderRadius: 16,
                      fontSize: 11,
                      fontWeight: 600,
                      cursor: "pointer",
                      background: preset.id === "super_muse" ? "hsl(265 85% 62% / 0.2)" : "rgba(255,255,255,0.05)",
                      border: `1px solid ${preset.id === "super_muse" ? "hsl(265 85% 62% / 0.5)" : "hsl(240 4% 22%)"}`,
                      color: preset.id === "super_muse" ? "#e9d5ff" : "#e4e4e7",
                    }}
                  >
                    {preset.label} <span style={{ opacity: 0.65 }}>· {preset.badge}</span>
                  </button>
                ))}
              </div>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "2fr 1fr", gap: 12 }}>
              <div style={{ minWidth: 0 }}>
                <label style={{ display: "block", fontSize: 11, color: "hsl(240 5% 65%)", marginBottom: 4 }}>Nome da chave</label>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Ex.: Muse — Tarcísio (Super Muse)"
                  style={{
                    width: "100%",
                    background: "#111113",
                    border: "1px solid hsl(240 4% 20%)",
                    borderRadius: 8,
                    padding: "9px 11px",
                    color: "#fff",
                    fontSize: isMobile ? 16 : 13,
                    boxSizing: "border-box",
                  }}
                />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ display: "block", fontSize: 11, color: "hsl(240 5% 65%)", marginBottom: 4 }}>
                  Usuário dono da chave (ator na auditoria)
                </label>
                <div className="ios-select-wrap">
                  <select
                    value={ownerUserId}
                    onChange={(e) => {
                      const uid = e.target.value;
                      setOwnerUserId(uid);
                      const picked = members.find((m) => m.id === uid);
                      if (picked) setName(`Muse — ${picked.name}`);
                    }}
                    style={{
                      width: "100%",
                      background: "#111113",
                      border: "1px solid hsl(240 4% 20%)",
                      borderRadius: 8,
                      padding: "9px 32px 9px 11px",
                      color: "#fff",
                      fontSize: isMobile ? 16 : 13,
                      boxSizing: "border-box",
                    }}
                  >
                    {members.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name} ({m.role.toUpperCase()})
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <label style={{ fontSize: 11, color: "hsl(240 5% 65%)" }}>
                  Escopos permitidos ({selectedScopes.length}/{Object.keys(SCOPE_META).length} selecionados)
                </label>
              </div>
              {Object.entries(groupedScopes).map(([groupName, entries]) => (
                <div key={groupName} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: "hsl(240 5% 70%)", textTransform: "uppercase", letterSpacing: 0.4 }}>
                    {groupName}
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(240px, 100%), 1fr))", gap: 8 }}>
                    {entries.map(([scopeKey, meta]) => {
                      const checked = selectedScopes.includes(scopeKey);
                      const count = toolsByScope[scopeKey];
                      return (
                        <label
                          key={scopeKey}
                          style={{
                            display: "flex",
                            alignItems: "flex-start",
                            gap: 8,
                            padding: "9px 11px",
                            borderRadius: 9,
                            cursor: "pointer",
                            background: checked ? "hsl(265 85% 62% / 0.12)" : "#111113",
                            border: `1px solid ${checked ? "hsl(265 85% 62% / 0.45)" : "hsl(240 4% 20%)"}`,
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleScope(scopeKey)}
                            style={{ marginTop: 2, accentColor: "hsl(265 85% 62%)" }}
                          />
                          <div style={{ flex: 1 }}>
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                              <span style={{ fontSize: 12, fontWeight: 700, color: meta.color }}>{meta.label}</span>
                              {typeof count === "number" && (
                                <span style={{ fontSize: 10, color: "hsl(240 5% 58%)" }}>{count} tools</span>
                              )}
                            </div>
                            <div style={{ fontSize: 11, color: "hsl(240 5% 65%)", lineHeight: 1.35, marginTop: 2 }}>{meta.desc}</div>
                          </div>
                        </label>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>

            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
              <span style={{ fontSize: 11, color: "hsl(240 5% 58%)" }}>
                Travas vermelhas permanentes no MCP: <code>reset-all</code>, chaves MCP e troca de senha de terceiros.
              </span>
              <MotionButton
                type="submit"
                status={creating ? "loading" : "idle"}
                loadingLabel="Gerando..."
                style={{
                  padding: "9px 18px",
                  borderRadius: 8,
                  border: "none",
                  background: "linear-gradient(135deg, hsl(265 85% 62%), hsl(265 85% 50%))",
                  color: "#fff",
                  fontSize: 13,
                  fontWeight: 700,
                  cursor: creating ? "not-allowed" : "pointer",
                  gap: 6,
                  boxShadow: "0 0 24px hsl(265 85% 62% / 0.35)",
                }}
              >
                <Plus size={15} /> Gerar Chave MCP
              </MotionButton>
            </div>
          </form>

          {/* Active Keys List */}
          {error ? (
            <div style={{ display: "flex", alignItems: "center", gap: 8, color: "hsl(0 70% 65%)", fontSize: 13 }}>
              <AlertTriangle size={15} /> {error}
            </div>
          ) : loading ? (
            <ListItemSkeleton rows={3} compact />
          ) : keys.length === 0 ? (
            <div style={{ fontSize: 13, color: "hsl(240 5% 65%)", padding: 14, borderRadius: 10, border: "1px dashed hsl(240 4% 20%)", textAlign: "center" }}>
              Nenhuma chave MCP criada ainda. Escolha um preset acima (ex.: <strong>Somente Leitura Total</strong> ou <strong>Super Muse</strong>) e clique em <strong>Gerar Chave MCP</strong>.
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {keys.map((k) => (
                <div
                  key={k.id}
                  style={{
                    padding: "14px 16px",
                    borderRadius: 10,
                    background: "#111113",
                    border: `1px solid ${k.isActive ? "hsl(240 4% 20%)" : "hsl(0 70% 58% / 0.25)"}`,
                    opacity: k.isActive ? 1 : 0.6,
                    display: "flex",
                    flexDirection: "column",
                    gap: 10,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                      <Shield size={16} style={{ color: k.isActive ? "hsl(152 65% 45%)" : "#71717a" }} />
                      <div>
                        <div style={{ fontSize: 14, fontWeight: 700, color: "#fafafa", display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                          <span>{k.name}</span>
                          <span
                            style={{
                              fontSize: 10,
                              fontWeight: 700,
                              padding: "2px 8px",
                              borderRadius: 12,
                              background: "hsl(265 85% 62% / 0.16)",
                              border: "1px solid hsl(265 85% 62% / 0.4)",
                              color: "#e9d5ff",
                            }}
                          >
                            Dono: {k.ownerName || k.actorLabel}
                            {k.ownerRole ? ` (${k.ownerRole.toUpperCase()})` : ""}
                          </span>
                          <span style={{ fontSize: 11, fontWeight: 600, color: "hsl(240 5% 65%)" }}>
                            {k.scopes.length} escopos
                          </span>
                        </div>
                        <div style={{ fontSize: 11, color: "hsl(240 5% 65%)", marginTop: 2 }}>
                          Prefixo: <code style={{ color: "#d4d4d8" }}>{k.keyPrefix}</code>
                          {k.lastUsedAt && ` · Último uso: ${new Date(k.lastUsedAt).toLocaleString("pt-BR")}`}
                          {!k.isActive && " · REVOGADA"}
                        </div>
                      </div>
                    </div>
                    {k.isActive && (
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        <button
                          type="button"
                          onClick={() => void handleApplyPresetToKey(k, PRESETS[2].scopes, PRESETS[2].label)}
                          style={{
                            padding: "5px 9px",
                            borderRadius: 7,
                            background: "hsl(265 85% 62% / 0.14)",
                            border: "1px solid hsl(265 85% 62% / 0.35)",
                            color: "#e9d5ff",
                            fontSize: 11,
                            fontWeight: 600,
                            cursor: "pointer",
                          }}
                        >
                          Liberar Super Muse
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleRevoke(k)}
                          style={{
                            padding: "6px 10px",
                            borderRadius: 7,
                            background: "hsl(0 70% 58% / 0.12)",
                            border: "1px solid hsl(0 70% 58% / 0.3)",
                            color: "hsl(0 70% 68%)",
                            fontSize: 11,
                            fontWeight: 700,
                            cursor: "pointer",
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 5,
                          }}
                        >
                          <Trash2 size={12} /> Revogar
                        </button>
                      </div>
                    )}
                  </div>

                  {k.isActive && (
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                      {Object.keys(SCOPE_META).map((sc) => {
                        const has = k.scopes.includes(sc);
                        return (
                          <button
                            key={sc}
                            type="button"
                            onClick={() => void handleToggleKeyScope(k, sc)}
                            title={has ? "Clique para remover este escopo" : "Clique para liberar este escopo"}
                            style={{
                              padding: isMobile ? "7px 11px" : "3px 9px",
                              minHeight: isMobile ? 36 : undefined,
                              borderRadius: 20,
                              fontSize: 11,
                              fontWeight: 600,
                              cursor: "pointer",
                              background: has ? "hsl(265 85% 62% / 0.18)" : "rgba(255,255,255,0.03)",
                              border: `1px solid ${has ? "hsl(265 85% 62% / 0.45)" : "hsl(240 4% 20%)"}`,
                              color: has ? "#e9d5ff" : "#71717a",
                            }}
                          >
                            {has ? "✓ " : "+ "}
                            {sc}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </>
      ) : (
        /* Audit Log Tab */
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
            <div className="ios-select-wrap" style={{ flex: isMobile ? "1 1 100%" : undefined }}>
              <select
                value={auditModule}
                onChange={(e) => setAuditModule(e.target.value)}
                style={{
                  width: isMobile ? "100%" : undefined,
                  background: "#111113",
                  border: "1px solid hsl(240 4% 20%)",
                  borderRadius: 8,
                  padding: "8px 30px 8px 10px",
                  color: "#fafafa",
                  fontSize: isMobile ? 16 : 12,
                }}
              >
                {MODULE_OPTIONS.map((m) => (
                  <option key={m} value={m}>
                    Módulo: {m}
                  </option>
                ))}
              </select>
            </div>
            <div className="ios-select-wrap" style={{ flex: isMobile ? "1 1 140px" : undefined }}>
              <select
                value={auditStatus}
                onChange={(e) => setAuditStatus(e.target.value)}
                style={{
                  width: isMobile ? "100%" : undefined,
                  background: "#111113",
                  border: "1px solid hsl(240 4% 20%)",
                  borderRadius: 8,
                  padding: "8px 30px 8px 10px",
                  color: "#fafafa",
                  fontSize: isMobile ? 16 : 12,
                }}
              >
                <option value="todos">Status: todos</option>
                <option value="ok">OK</option>
                <option value="denied">Negado</option>
                <option value="error">Erro</option>
              </select>
            </div>
            <div className="ios-select-wrap" style={{ flex: isMobile ? "1 1 140px" : undefined }}>
              <select
                value={auditActor}
                onChange={(e) => setAuditActor(e.target.value)}
                style={{
                  width: isMobile ? "100%" : undefined,
                  background: "#111113",
                  border: "1px solid hsl(240 4% 20%)",
                  borderRadius: 8,
                  padding: "8px 30px 8px 10px",
                  color: "#fafafa",
                  fontSize: isMobile ? 16 : 12,
                }}
              >
                <option value="todos">Ator: todos</option>
                {members.map((m) => (
                  <option key={m.id} value={m.name}>
                    {m.name} ({m.role.toUpperCase()})
                  </option>
                ))}
              </select>
            </div>
            <span style={{ fontSize: 11, color: "hsl(240 5% 65%)", marginLeft: isMobile ? 0 : "auto" }}>
              Exibindo {auditRows.length} registros recentes (parâmetros sensíveis mascarados)
            </span>
          </div>

          {auditLoading ? (
            <ListItemSkeleton rows={4} compact />
          ) : auditRows.length === 0 ? (
            <div style={{ fontSize: 13, color: "hsl(240 5% 65%)", padding: 20, borderRadius: 10, border: "1px dashed hsl(240 4% 20%)", textAlign: "center" }}>
              Nenhuma chamada MCP registrada ainda com os filtros selecionados.
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {auditRows.map((row) => {
                const isExpanded = expandedAuditId === row.id;
                const statusColor =
                  row.status === "ok"
                    ? row.dry_run
                      ? "#F59E0B"
                      : "hsl(152 65% 50%)"
                    : "hsl(0 75% 62%)";
                return (
                  <div
                    key={row.id}
                    style={{
                      background: "#111113",
                      border: "1px solid hsl(240 4% 20%)",
                      borderRadius: 9,
                      overflow: "hidden",
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => setExpandedAuditId(isExpanded ? null : row.id)}
                      style={{
                        width: "100%",
                        padding: "10px 12px",
                        background: "transparent",
                        border: "none",
                        color: "#fafafa",
                        cursor: "pointer",
                        display: "flex",
                        alignItems: "center",
                        gap: 10,
                        textAlign: "left",
                        flexWrap: "wrap",
                      }}
                    >
                      {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                      <span
                        style={{
                          fontSize: 10,
                          fontWeight: 700,
                          padding: "2px 7px",
                          borderRadius: 10,
                          color: statusColor,
                          background: `${statusColor}20`,
                          border: `1px solid ${statusColor}55`,
                        }}
                      >
                        {row.dry_run ? "DRY_RUN" : row.status.toUpperCase()}
                      </span>
                      <span style={{ fontSize: 11, fontWeight: 700, color: "hsl(265 85% 74%)" }}>{row.modulo}</span>
                      <code style={{ fontSize: 12, color: "#fafafa", fontWeight: 600, wordBreak: "break-all" }}>{row.ferramenta}</code>
                      <span style={{ fontSize: 11, color: "hsl(240 5% 65%)" }}>
                        {row.ator_exibicao || `${row.ator} (via Muse)`} · {row.duracao_ms}ms
                      </span>
                      <span style={{ fontSize: 11, color: "hsl(240 5% 58%)", marginLeft: "auto" }}>
                        {row.criado_em ?? ""}
                      </span>
                    </button>
                    <MotionCollapse open={isExpanded}>
                      <div style={{ padding: "10px 14px", borderTop: "1px solid hsl(240 4% 18%)", fontSize: 11, color: "#d4d4d8", display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}>
                        <div style={{ wordBreak: "break-word" }}>
                          <strong style={{ color: "hsl(240 5% 65%)" }}>Nível de risco:</strong> {row.nivel_risco}
                          {row.idempotency_key && <> · <strong>idempotency_key:</strong> <code style={{ wordBreak: "break-all" }}>{row.idempotency_key}</code></>}
                          {row.codigo_erro && <> · <strong style={{ color: "hsl(0 75% 62%)" }}>erro:</strong> {row.codigo_erro}</>}
                        </div>
                        <pre style={{ margin: 0, padding: 10, borderRadius: 7, background: "#09090b", overflowX: "auto", fontSize: 11, maxWidth: "100%" }}>
                          {JSON.stringify({ parametros: row.parametros, resumo_resultado: row.resumo_resultado }, null, 2)}
                        </pre>
                      </div>
                    </MotionCollapse>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
      </TabTransition>
    </div>
  );
}
