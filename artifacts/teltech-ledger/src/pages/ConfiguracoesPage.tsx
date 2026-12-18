import React, { useState, useEffect } from "react";
import { Settings, Video, Plus, Clock, Link as LinkIcon, Trash, MessageCircle, Webhook, ScanFace } from "lucide-react";
import { API } from "../lib/api";
import { confirmDialog } from "../components/finance-ui";
import { WhatsAppSettingsPanel } from "../components/WhatsAppSettingsPanel";
import { WebhookSettingsPanel } from "../components/WebhookSettingsPanel";
import { McpSettingsPanel } from "../components/McpSettingsPanel";
import { MotionButton, TabTransition } from "../components/motion";
import { SkeletonCrossfade, ListItemSkeleton } from "../components/skeletons";
import { motion } from "framer-motion";
import { MOTION_SPRING } from "../lib/motion";
import { useAuth } from "../lib/auth-context";
import { isBiometricsEnabled, registerBiometrics, disableBiometrics } from "../lib/biometrics";
import { toast } from "sonner";
import { useViewport } from "../hooks/use-mobile";
import { ScrollableTabs } from "../components/mobile/ScrollableTabs";

export function ConfiguracoesPage({ workspace }: { workspace?: any }) {
  const { user } = useAuth();
  const { isMobile, isDesktop } = useViewport();
  const [activeTab, setActiveTab] = useState<"geral" | "reunioes" | "whatsapp" | "integracoes">("geral");
  const [meetings, setMeetings] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Biometrics Face ID state
  const [biometricsActive, setBiometricsActive] = useState(() => isBiometricsEnabled());
  const [biometricsLoading, setBiometricsLoading] = useState(false);

  const handleEnableBiometrics = async () => {
    setBiometricsLoading(true);
    try {
      const email = user?.email || "socio@teltech.com.br";
      const name = user?.name || "Sócio Teltech";
      await registerBiometrics(email, name);
      setBiometricsActive(true);
      toast.success("Face ID ativado com sucesso! Será solicitado ao abrir o app.");
    } catch (err: any) {
      console.warn("Enable biometrics error:", err);
      if (err.name === "NotAllowedError") {
        toast.error("Permissão de Face ID / Biometria cancelada.");
      } else {
        toast.error(err.message || "Erro ao configurar Face ID neste aparelho.");
      }
    } finally {
      setBiometricsLoading(false);
    }
  };

  const handleDisableBiometrics = () => {
    disableBiometrics();
    setBiometricsActive(false);
    toast.info("Face ID desativado neste aparelho.");
  };

  // Form states
  const [isCreating, setIsCreating] = useState(false);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [date, setDate] = useState("");
  const [time, setTime] = useState("");
  const [duration, setDuration] = useState("60");
  const [location, setLocation] = useState("");

  useEffect(() => {
    if (activeTab === "reunioes") {
      fetchMeetings();
    }
  }, [activeTab]);

  const fetchMeetings = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await API.get<{ meetings: any[] }>("/meetings");
      if (!Array.isArray(res?.meetings)) throw new Error("Resposta inválida ao carregar reuniões.");
      setMeetings(res.meetings);
    } catch (e) {
      console.error("Failed to load meetings", e);
      setError(e instanceof Error ? e.message : "Não foi possível carregar as reuniões.");
    } finally {
      setLoading(false);
    }
  };

  const handleCreateMeeting = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    if (!workspace?.id) {
      setError("Não foi possível identificar o espaço de trabalho para agendar a reunião.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const start = new Date(`${date}T${time}:00`);
      const end = new Date(start.getTime() + parseInt(duration) * 60000);
      
      const res = await API.post<{ meeting: any }>("/meetings", {
        workspaceId: workspace.id,
        title,
        description,
        startTime: start.toISOString(),
        endTime: end.toISOString(),
        location
      });
      
      if (!res?.meeting?.id) throw new Error("Resposta inválida ao agendar reunião.");
      {
        setMeetings(prev => [...prev, res.meeting].sort((a, b) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime()));
        setIsCreating(false);
        setTitle("");
        setDescription("");
        setDate("");
        setTime("");
        setLocation("");
      }
    } catch (e) {
      console.error("Failed to create meeting", e);
      setError(e instanceof Error ? e.message : "Não foi possível agendar a reunião.");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    const ok = await confirmDialog({
      title: "Excluir Reunião",
      message: "Tem certeza que deseja excluir esta reunião?",
      confirmLabel: "Excluir",
      danger: true,
    });
    if (!ok) return;
    setError(null);
    try {
      await API.delete(`/meetings/${id}`);
      setMeetings(prev => prev.filter(m => m.id !== id));
    } catch (e) {
      console.error("Failed to delete meeting", e);
      setError(e instanceof Error ? e.message : "Não foi possível excluir a reunião.");
    }
  };

  const upcomingMeetings = meetings.filter(m => new Date(m.endTime) >= new Date());
  const pastMeetings = meetings.filter(m => new Date(m.endTime) < new Date());

  const navItems = [
    { id: "geral", label: "Geral", icon: Settings },
    { id: "reunioes", label: "Reuniões", icon: Video },
    { id: "whatsapp", label: "WhatsApp", icon: MessageCircle },
    { id: "integracoes", label: "Integrações", icon: Webhook },
  ] as const;

  return (
    <div className="flex h-full min-h-0 flex-1 min-w-0 flex-col overflow-hidden bg-background text-foreground lg:flex-row">
      {/* Sidebar / Nav de Configurações (horizontal ScrollableTabs < 1024px, sidebar 250px no desktop) */}
      {isDesktop ? (
        <div className="flex w-[250px] shrink-0 flex-col gap-1.5 border-r border-border p-4">
          <h2 className="mb-4 pl-3 text-lg font-semibold">Configurações</h2>

          {navItems.map((item) => {
            const Icon = item.icon;
            const isActive = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className="btn-tactile relative flex items-center gap-3 whitespace-nowrap rounded-lg px-3 py-2.5 text-left"
                style={{
                  background: "transparent",
                  border: "none",
                  color: isActive ? "hsl(265 85% 74%)" : "hsl(240 5% 65%)",
                  fontWeight: isActive ? 600 : 400,
                  cursor: "pointer",
                  zIndex: 1,
                }}
              >
                {isActive && (
                  <motion.span
                    layoutId="settings-nav-active-pill"
                    transition={MOTION_SPRING.tab}
                    style={{
                      position: "absolute",
                      inset: 0,
                      borderRadius: 8,
                      background: "hsl(265 85% 62% / 0.16)",
                      border: "1px solid hsl(265 85% 62% / 0.32)",
                      zIndex: -1,
                      pointerEvents: "none",
                    }}
                  />
                )}
                <Icon size={18} />
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>
      ) : (
        <div className="shrink-0 border-b border-border py-2">
          <ScrollableTabs activeKey={activeTab} fadeColor="#111113" gap={6} padding="0 12px" ariaLabel="Seções de configurações">
            {navItems.map((item) => {
              const Icon = item.icon;
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  data-active={isActive ? "true" : "false"}
                  onClick={() => setActiveTab(item.id)}
                  className="btn-tactile relative flex shrink-0 items-center gap-2 whitespace-nowrap rounded-lg px-3.5 text-left"
                  style={{
                    minHeight: 44,
                    background: "transparent",
                    border: "none",
                    color: isActive ? "hsl(265 85% 74%)" : "hsl(240 5% 65%)",
                    fontWeight: isActive ? 600 : 500,
                    fontSize: 13,
                    cursor: "pointer",
                    zIndex: 1,
                  }}
                >
                  {isActive && (
                    <motion.span
                      layoutId="settings-nav-active-pill"
                      transition={MOTION_SPRING.tab}
                      style={{
                        position: "absolute",
                        inset: 0,
                        borderRadius: 8,
                        background: "hsl(265 85% 62% / 0.16)",
                        border: "1px solid hsl(265 85% 62% / 0.32)",
                        zIndex: -1,
                        pointerEvents: "none",
                      }}
                    />
                  )}
                  <Icon size={16} />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </ScrollableTabs>
        </div>
      )}

      {/* Conteúdo Principal */}
      <div className="ios-scroll-y min-h-0 min-w-0 flex-1 p-4 pb-8 sm:p-6 lg:p-8">
        <TabTransition activeKey={activeTab}>
        {activeTab === "whatsapp" && <WhatsAppSettingsPanel />}
        {activeTab === "integracoes" && (
          <div>
            <WebhookSettingsPanel workspaceId={workspace?.id} />
            <McpSettingsPanel />
          </div>
        )}
        {activeTab === "geral" && (
          <div>
            <h1 style={{ fontSize: 24, fontWeight: 600, marginBottom: 24 }}>Geral</h1>
            
            <div style={{ background: "#1a1a1a", border: "1px solid #242424", borderRadius: 12, padding: isMobile ? 16 : 24 }}>
              <h3 style={{ fontSize: 16, fontWeight: 500, marginBottom: 16 }}>Espaço de Trabalho Atual</h3>
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <label style={{ fontSize: 13, color: "#a1a1aa" }}>Nome do Workspace</label>
                <input 
                  type="text" 
                  value={workspace?.name || "Workspace Principal"} 
                  disabled
                  style={{
                    background: "#232326", border: "1px solid #313136", borderRadius: 8,
                    padding: "10px 12px", color: "#a1a1aa", fontSize: isMobile ? 16 : 14, outline: "none", boxSizing: "border-box"
                  }}
                />
              </div>
            </div>

            {/* Segurança & Desbloqueio com Face ID */}
            <div style={{ background: "#1a1a1a", border: "1px solid #242424", borderRadius: 12, padding: isMobile ? 16 : 24, marginTop: 20 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 16 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
                  <div
                    style={{
                      width: 44,
                      height: 44,
                      borderRadius: 12,
                      background: "hsl(265 85% 62% / 0.15)",
                      border: "1px solid hsl(265 85% 62% / 0.4)",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      color: "#c4a3ff",
                      flexShrink: 0,
                    }}
                  >
                    <ScanFace size={24} />
                  </div>
                  <div>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <h3 style={{ fontSize: 16, fontWeight: 600, margin: 0, color: "#fff" }}>
                        Bloqueio com Face ID / Biometria
                      </h3>
                      {biometricsActive ? (
                        <span
                          style={{
                            fontSize: 10,
                            padding: "2px 8px",
                            borderRadius: 10,
                            background: "hsl(152 65% 45% / 0.2)",
                            border: "1px solid hsl(152 65% 45% / 0.4)",
                            color: "hsl(152 65% 55%)",
                            fontWeight: 700,
                          }}
                        >
                          Ativo neste Aparelho
                        </span>
                      ) : (
                        <span
                          style={{
                            fontSize: 10,
                            padding: "2px 8px",
                            borderRadius: 10,
                            background: "#25252b",
                            border: "1px solid #33333d",
                            color: "#888",
                            fontWeight: 600,
                          }}
                        >
                          Inativo
                        </span>
                      )}
                    </div>
                    <p style={{ fontSize: 12, color: "#a1a1aa", margin: "4px 0 0 0", maxWidth: 460, lineHeight: 1.4 }}>
                      Exige Face ID no iPhone ou biometria no celular sempre que você abrir o Teltech Ledger, garantindo que apenas você acesse as contas e clientes.
                    </p>
                  </div>
                </div>

                <div>
                  {biometricsActive ? (
                    <button
                      type="button"
                      onClick={handleDisableBiometrics}
                      style={{
                        padding: "10px 16px",
                        minHeight: 44,
                        borderRadius: 8,
                        background: "hsl(0 70% 58% / 0.15)",
                        border: "1px solid hsl(0 70% 58% / 0.4)",
                        color: "hsl(0 70% 68%)",
                        fontSize: 13,
                        fontWeight: 600,
                        cursor: "pointer",
                        transition: "all 0.15s ease",
                      }}
                    >
                      Desativar Face ID
                    </button>
                  ) : (
                    <MotionButton
                      onClick={handleEnableBiometrics}
                      status={biometricsLoading ? "loading" : "idle"}
                      loadingLabel="Lendo Face ID..."
                      style={{
                        padding: "10px 18px",
                        minHeight: 44,
                        borderRadius: 8,
                        background: "linear-gradient(135deg, hsl(265 85% 62%), hsl(265 85% 50%))",
                        border: "none",
                        color: "#fff",
                        fontSize: 13,
                        fontWeight: 600,
                        cursor: biometricsLoading ? "not-allowed" : "pointer",
                        boxShadow: "0 0 16px hsl(265 85% 62% / 0.35)",
                        gap: 8,
                      }}
                    >
                      <ScanFace size={16} />
                      <span>Ativar Face ID</span>
                    </MotionButton>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {activeTab === "reunioes" && (
          <div>
            {error && <div role="alert" style={{ color: "#f87171", marginBottom: 16 }}>{error}</div>}
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 12, marginBottom: 24 }}>
              <h1 style={{ fontSize: 24, fontWeight: 600, margin: 0 }}>Reuniões</h1>
              <button
                type="button"
                onClick={() => setIsCreating(!isCreating)}
                style={{
                  display: "flex", alignItems: "center", gap: 8, background: "#7C5AC2",
                  color: "#fff", border: "none", borderRadius: 8, padding: "10px 16px", minHeight: 44,
                  fontWeight: 500, cursor: "pointer"
                }}
              >
                <Plus size={18} />
                Nova Reunião
              </button>
            </div>

            {isCreating && (
              <form onSubmit={handleCreateMeeting} style={{ background: "#1a1a1a", border: "1px solid #242424", borderRadius: 12, padding: isMobile ? 16 : 24, marginBottom: 24 }}>
                <h3 style={{ fontSize: 16, fontWeight: 500, marginBottom: 16 }}>Agendar Nova Reunião</h3>
                
                <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
                  <div>
                    <label style={{ display: "block", fontSize: 13, color: "#a1a1aa", marginBottom: 6 }}>Título</label>
                    <input 
                      required type="text" value={title} onChange={e => setTitle(e.target.value)}
                      style={{ width: "100%", background: "#232326", border: "1px solid #313136", borderRadius: 8, padding: "10px 12px", color: "#fff", fontSize: isMobile ? 16 : 14, boxSizing: "border-box" }}
                    />
                  </div>
                  
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                    <div>
                      <label style={{ display: "block", fontSize: 13, color: "#a1a1aa", marginBottom: 6 }}>Data</label>
                      <input 
                        required type="date" value={date} onChange={e => setDate(e.target.value)}
                        style={{ width: "100%", background: "#232326", border: "1px solid #313136", borderRadius: 8, padding: "10px 12px", color: "#fff", colorScheme: "dark", fontSize: isMobile ? 16 : 14, boxSizing: "border-box" }}
                      />
                    </div>
                    <div>
                      <label style={{ display: "block", fontSize: 13, color: "#a1a1aa", marginBottom: 6 }}>Hora de Início</label>
                      <input 
                        required type="time" value={time} onChange={e => setTime(e.target.value)}
                        style={{ width: "100%", background: "#232326", border: "1px solid #313136", borderRadius: 8, padding: "10px 12px", color: "#fff", colorScheme: "dark", fontSize: isMobile ? 16 : 14, boxSizing: "border-box" }}
                      />
                    </div>
                    <div>
                      <label style={{ display: "block", fontSize: 13, color: "#a1a1aa", marginBottom: 6 }}>Duração (minutos)</label>
                      <div className="ios-select-wrap">
                        <select 
                          value={duration} onChange={e => setDuration(e.target.value)}
                          style={{ width: "100%", background: "#232326", border: "1px solid #313136", borderRadius: 8, padding: "10px 32px 10px 12px", color: "#fff", fontSize: isMobile ? 16 : 14, boxSizing: "border-box" }}
                        >
                          <option value="15">15 min</option>
                          <option value="30">30 min</option>
                          <option value="45">45 min</option>
                          <option value="60">1 hora</option>
                          <option value="90">1.5 horas</option>
                          <option value="120">2 horas</option>
                        </select>
                      </div>
                    </div>
                  </div>

                  <div>
                    <label style={{ display: "block", fontSize: 13, color: "#a1a1aa", marginBottom: 6 }}>Link / Local</label>
                    <input 
                      type="text" placeholder="https://meet.google.com/..." value={location} onChange={e => setLocation(e.target.value)}
                      style={{ width: "100%", background: "#232326", border: "1px solid #313136", borderRadius: 8, padding: "10px 12px", color: "#fff", fontSize: isMobile ? 16 : 14, boxSizing: "border-box" }}
                    />
                  </div>

                  <div>
                    <label style={{ display: "block", fontSize: 13, color: "#a1a1aa", marginBottom: 6 }}>Descrição (Opcional)</label>
                    <textarea 
                      value={description} onChange={e => setDescription(e.target.value)} rows={3}
                      style={{ width: "100%", background: "#232326", border: "1px solid #313136", borderRadius: 8, padding: "10px 12px", color: "#fff", resize: "vertical", fontSize: isMobile ? 16 : 14, boxSizing: "border-box" }}
                    />
                  </div>

                  <div style={{ display: "flex", justifyContent: "flex-end", gap: 12, marginTop: 8 }}>
                    <button type="button" className="btn-tactile" onClick={() => setIsCreating(false)} style={{ background: "transparent", border: "1px solid #313136", color: "#fafafa", padding: "10px 16px", minHeight: 44, borderRadius: 8, cursor: "pointer" }}>
                      Cancelar
                    </button>
                    <MotionButton type="submit" status={saving ? "loading" : "idle"} loadingLabel="Agendando..." style={{ background: "#10B981", border: "none", color: "#fff", padding: "10px 18px", minHeight: 44, borderRadius: 8, cursor: "pointer", fontWeight: 500 }}>
                      Agendar
                    </MotionButton>
                  </div>
                </div>
              </form>
            )}

            <SkeletonCrossfade isLoading={loading} skeleton={<ListItemSkeleton rows={4} />}>
              <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
                {upcomingMeetings.length === 0 && !isCreating && !error && (
                  <div style={{ textAlign: "center", padding: 40, background: "#1a1a1a", borderRadius: 12, border: "1px solid #242424", color: "#a1a1aa" }}>
                    Nenhuma reunião agendada.
                  </div>
                )}
                
                {upcomingMeetings.map(m => (
                  <div key={m.id} style={{ background: "#1a1a1a", border: "1px solid #242424", borderRadius: 12, padding: isMobile ? 14 : 20, display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 12 }}>
                    <div style={{ display: "flex", gap: 14, alignItems: "center", minWidth: 0, flex: "1 1 220px" }}>
                      <div style={{ width: 48, height: 48, borderRadius: 12, background: "#7C5AC222", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", color: "#7C5AC2", flexShrink: 0 }}>
                        <span style={{ fontSize: 12, fontWeight: 600, textTransform: "uppercase" }}>{new Date(m.startTime).toLocaleDateString("pt-BR", { month: "short" })}</span>
                        <span style={{ fontSize: 18, fontWeight: 700, lineHeight: 1, fontVariantNumeric: "tabular-nums" }}>{new Date(m.startTime).getDate()}</span>
                      </div>
                      <div style={{ minWidth: 0 }}>
                        <h3 style={{ margin: 0, fontSize: 16, fontWeight: 500, color: "#fafafa", wordBreak: "break-word" }}>{m.title}</h3>
                        <div style={{ display: "flex", flexWrap: "wrap", gap: "6px 14px", marginTop: 6, color: "#a1a1aa", fontSize: 13 }}>
                          <span style={{ display: "flex", alignItems: "center", gap: 4, fontVariantNumeric: "tabular-nums" }}><Clock size={14} /> {new Date(m.startTime).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}</span>
                          {m.location && (
                            <span style={{ display: "flex", alignItems: "center", gap: 4, minWidth: 0, wordBreak: "break-word" }}>
                              <LinkIcon size={14} style={{ flexShrink: 0 }} /> 
                              {m.location.startsWith("http") ? <a href={m.location} target="_blank" rel="noreferrer" style={{ color: "#7C5AC2", textDecoration: "none" }}>Link da chamada</a> : m.location}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                    
                    <div style={{ display: "flex", alignItems: "center", gap: 12, marginLeft: "auto" }}>
                      <div style={{ display: "flex" }}>
                        {m.participants?.map((p: any, i: number) => (
                          <img key={p.id} src={p.avatarUrl || `https://ui-avatars.com/api/?name=${p.name}&background=random`} alt={p.name} title={p.name} style={{ width: 32, height: 32, borderRadius: "50%", border: "2px solid #1a1a1a", marginLeft: i > 0 ? -8 : 0, flexShrink: 0 }} />
                        ))}
                      </div>
                      <button
                        type="button"
                        aria-label={`Excluir reunião ${m.title}`}
                        className="btn-tactile"
                        onClick={() => handleDelete(m.id)}
                        style={{ background: "rgba(239,68,68,0.08)", border: "1px solid rgba(239,68,68,0.2)", borderRadius: 10, color: "#ef4444", cursor: "pointer", width: 44, height: 44, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}
                      >
                        <Trash size={18} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </SkeletonCrossfade>
          </div>
        )}
        </TabTransition>
      </div>
    </div>
  );
}
