import { useState, useEffect, useCallback } from "react";
import { KeyRound, Plus, Copy, Check, Shield, Trash2, Sparkles, RefreshCw, AlertTriangle } from "lucide-react";
import { toast } from "sonner";
import { API } from "../lib/api";
import { confirmDialog } from "./finance-ui";

interface McpApiKeyRow {
  id: string;
  name: string;
  actorLabel: string;
  keyPrefix: string;
  scopes: string[];
  isActive: boolean;
  lastUsedAt?: string | null;
  createdAt: string;
  revokedAt?: string | null;
}

const SCOPE_META: Record<string, { label: string; desc: string; color: string }> = {
  "financeiro:ler": {
    label: "financeiro:ler",
    desc: "Consultas, DRE, fluxo de caixa, diagnóstico e auditoria (somente leitura)",
    color: "hsl(152 65% 45%)",
  },
  "financeiro:escrever": {
    label: "financeiro:escrever",
    desc: "Criar/editar/baixar/reverter lançamentos, contas, alçadas e regularização em lote (sempre com dry_run)",
    color: "hsl(265 85% 62%)",
  },
  "clientes:escrever": {
    label: "clientes:escrever",
    desc: "Criar/editar clientes, novas vendas e contratos (sempre com dry_run)",
    color: "hsl(220 70% 55%)",
  },
  "cobranca:enviar": {
    label: "cobranca:enviar",
    desc: "Disparar cobranças no WhatsApp para clientes autorizados (somente com confirmação explícita)",
    color: "#F59E0B",
  },
};

export function McpSettingsPanel() {
  const [keys, setKeys] = useState<McpApiKeyRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  // Form state (default read-only scope for safe start)
  const [name, setName] = useState("Muse — Tarcísio");
  const [actorLabel, setActorLabel] = useState("muse");
  const [selectedScopes, setSelectedScopes] = useState<string[]>(["financeiro:ler"]);
  const [newlyCreatedToken, setNewlyCreatedToken] = useState<string | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);

  const mcpUrl =
    typeof window !== "undefined"
      ? `${window.location.origin}/mcp`
      : "https://leadger.teltech.com.br/mcp";

  const loadKeys = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await API.get<{ keys: McpApiKeyRow[] }>("/finance/mcp-keys");
      setKeys(res?.keys ?? []);
    } catch (err: any) {
      setError(err?.message || "Não foi possível carregar as chaves MCP.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadKeys();
  }, [loadKeys]);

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
        actorLabel: actorLabel.trim() || "muse",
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

  return (
    <div
      style={{
        marginTop: 28,
        background: "linear-gradient(135deg, rgba(28,28,34,0.92), rgba(20,20,25,0.92))",
        border: "1px solid hsl(240 4% 20%)",
        borderRadius: 14,
        padding: 24,
        display: "flex",
        flexDirection: "column",
        gap: 20,
        boxShadow: "0 10px 40px -10px rgba(0,0,0,0.55)",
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
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700, color: "#fafafa" }}>
                Servidor MCP do Financeiro (Muse / Agentes)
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
                Streamable HTTP · 42 Tools
              </span>
            </div>
            <p style={{ margin: "4px 0 0", fontSize: 12, color: "hsl(240 5% 65%)", maxWidth: 640 }}>
              Conecte o agente Muse via HTTPS + Bearer API Key com escopos granulares, dry-run obrigatório em escritas, idempotência e trilha de auditoria. Comece liberando apenas <code style={{ color: "#fafafa" }}>financeiro:ler</code>.
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => void loadKeys()}
          style={{
            padding: "7px 12px",
            borderRadius: 8,
            background: "rgba(255,255,255,0.05)",
            border: "1px solid hsl(240 4% 20%)",
            color: "#d4d4d8",
            fontSize: 12,
            cursor: "pointer",
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
          }}
        >
          <RefreshCw size={13} /> Atualizar
        </button>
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
        <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
          <span style={{ fontSize: 10, textTransform: "uppercase", fontWeight: 700, color: "hsl(240 5% 65%)" }}>
            Endpoint MCP (HTTPS POST JSON-RPC 2.0)
          </span>
          <code style={{ fontSize: 13, color: "hsl(265 85% 74%)", fontWeight: 600 }}>{mcpUrl}</code>
        </div>
        <button
          type="button"
          onClick={() => void copyText(mcpUrl, "url")}
          style={{
            padding: "6px 12px",
            borderRadius: 7,
            background: "hsl(265 85% 62% / 0.15)",
            border: "1px solid hsl(265 85% 62% / 0.35)",
            color: "#e9d5ff",
            fontSize: 12,
            fontWeight: 600,
            cursor: "pointer",
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
          }}
        >
          {copiedUrl ? <Check size={13} /> : <Copy size={13} />} {copiedUrl ? "Copiado" : "Copiar URL"}
        </button>
      </div>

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
            <Sparkles size={15} /> Guarde esta credencial no cofre do Muse agora (exibida uma única vez):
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
        <div style={{ fontSize: 13, fontWeight: 700, color: "#fafafa" }}>Gerar nova chave de API MCP</div>
        <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: 12 }}>
          <div>
            <label style={{ display: "block", fontSize: 11, color: "hsl(240 5% 65%)", marginBottom: 4 }}>Nome da chave</label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Ex.: Muse — Tarcísio (Produção)"
              style={{
                width: "100%",
                background: "#111113",
                border: "1px solid hsl(240 4% 20%)",
                borderRadius: 8,
                padding: "9px 11px",
                color: "#fff",
                fontSize: 13,
                boxSizing: "border-box",
              }}
            />
          </div>
          <div>
            <label style={{ display: "block", fontSize: 11, color: "hsl(240 5% 65%)", marginBottom: 4 }}>Ator na auditoria</label>
            <input
              type="text"
              value={actorLabel}
              onChange={(e) => setActorLabel(e.target.value)}
              placeholder="muse"
              style={{
                width: "100%",
                background: "#111113",
                border: "1px solid hsl(240 4% 20%)",
                borderRadius: 8,
                padding: "9px 11px",
                color: "#fff",
                fontSize: 13,
                boxSizing: "border-box",
              }}
            />
          </div>
        </div>

        <div>
          <label style={{ display: "block", fontSize: 11, color: "hsl(240 5% 65%)", marginBottom: 8 }}>Escopos permitidos</label>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: 8 }}>
            {Object.entries(SCOPE_META).map(([scopeKey, meta]) => {
              const checked = selectedScopes.includes(scopeKey);
              return (
                <label
                  key={scopeKey}
                  style={{
                    display: "flex",
                    alignItems: "flex-start",
                    gap: 8,
                    padding: "10px 12px",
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
                  <div>
                    <div style={{ fontSize: 12, fontWeight: 700, color: meta.color }}>{meta.label}</div>
                    <div style={{ fontSize: 11, color: "hsl(240 5% 65%)", lineHeight: 1.35, marginTop: 2 }}>{meta.desc}</div>
                  </div>
                </label>
              );
            })}
          </div>
        </div>

        <div style={{ display: "flex", justifyContent: "flex-end" }}>
          <button
            type="submit"
            disabled={creating}
            style={{
              padding: "9px 18px",
              borderRadius: 8,
              border: "none",
              background: "linear-gradient(135deg, hsl(265 85% 62%), hsl(265 85% 50%))",
              color: "#fff",
              fontSize: 13,
              fontWeight: 700,
              cursor: creating ? "not-allowed" : "pointer",
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              boxShadow: "0 0 24px hsl(265 85% 62% / 0.35)",
            }}
          >
            <Plus size={15} /> {creating ? "Gerando..." : "Gerar Chave MCP"}
          </button>
        </div>
      </form>

      {/* Active Keys List */}
      {error ? (
        <div style={{ display: "flex", alignItems: "center", gap: 8, color: "hsl(0 70% 65%)", fontSize: 13 }}>
          <AlertTriangle size={15} /> {error}
        </div>
      ) : loading ? (
        <div style={{ fontSize: 13, color: "hsl(240 5% 65%)" }}>Carregando chaves MCP...</div>
      ) : keys.length === 0 ? (
        <div style={{ fontSize: 13, color: "hsl(240 5% 65%)", padding: 14, borderRadius: 10, border: "1px dashed hsl(240 4% 20%)", textAlign: "center" }}>
          Nenhuma chave MCP criada ainda. Gere uma chave acima com <code style={{ color: "#fafafa" }}>financeiro:ler</code> para testar o Muse com segurança.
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
                    <div style={{ fontSize: 14, fontWeight: 700, color: "#fafafa" }}>
                      {k.name}{" "}
                      <span style={{ fontSize: 11, fontWeight: 600, color: "hsl(240 5% 65%)", marginLeft: 6 }}>
                        ator: {k.actorLabel}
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
                          padding: "3px 9px",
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
    </div>
  );
}
