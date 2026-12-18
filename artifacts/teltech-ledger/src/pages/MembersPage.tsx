import { useState, useEffect, useRef, useCallback } from "react";
import { useAuth } from "../lib/auth-context";
import { MotionButton } from "../components/motion";
import { SkeletonCrossfade, TableRowSkeleton, ListItemSkeleton } from "../components/skeletons";
import { KeyRound, Check, Camera, Pencil, Trash2 } from "lucide-react";
import { useViewport } from "../hooks/use-mobile";
import { ResponsiveSheet } from "../components/mobile/ResponsiveSheet";

const API = import.meta.env.VITE_API_URL !== undefined && import.meta.env.VITE_API_URL !== ""
  ? import.meta.env.VITE_API_URL
  : (import.meta.env.DEV ? "http://localhost:5000" : "");

interface Member {
  id: string;
  name: string;
  email: string;
  avatarUrl?: string | null;
  phone?: string | null;
  mustChangePassword: boolean;
  role: string;
  createdAt: string;
}

type ModalMode = "create" | "edit" | "password" | "avatar" | "delete" | null;

const ROLE_LABELS: Record<string, { label: string; color: string; bg: string }> = {
  ceo: { label: "CEO", color: "#F59E0B", bg: "rgba(245,158,11,0.12)" },
  cto: { label: "CTO", color: "#3B82F6", bg: "rgba(59,130,246,0.12)" },
  cmo: { label: "CMO", color: "#EC4899", bg: "rgba(236,72,153,0.12)" },
};

const GRADIENT_COLORS = [
  "linear-gradient(135deg, #7C5AC2, #9B6DE3)",
  "linear-gradient(135deg, #3B82F6, #60A5FA)",
  "linear-gradient(135deg, #10B981, #34D399)",
  "linear-gradient(135deg, #F59E0B, #FBBF24)",
  "linear-gradient(135deg, #EF4444, #F87171)",
  "linear-gradient(135deg, #EC4899, #F472B6)",
];

function getInitials(name: string) {
  return name.split(" ").map(w => w[0]).join("").slice(0, 2).toUpperCase();
}

function Avatar({ member, size = 44 }: { member: Member; size?: number }) {
  const idx = member.name.charCodeAt(0) % GRADIENT_COLORS.length;
  if (member.avatarUrl) {
    return <img src={member.avatarUrl} alt={member.name} style={{ width: size, height: size, borderRadius: "50%", objectFit: "cover", border: "2px solid rgba(255,255,255,0.08)", flexShrink: 0 }} />;
  }
  return (
    <div style={{ width: size, height: size, borderRadius: "50%", background: GRADIENT_COLORS[idx], display: "flex", alignItems: "center", justifyContent: "center", fontSize: size * 0.36, fontWeight: 700, color: "#fff", flexShrink: 0, border: "2px solid rgba(255,255,255,0.08)" }}>
      {getInitials(member.name)}
    </div>
  );
}

// ─── Modal Wrapper (Responsive Bottom Sheet on Mobile) ────────────────────────

function Modal({ title, onClose, footer, children }: { title: string; onClose: () => void; footer?: React.ReactNode; children: React.ReactNode }) {
  return (
    <ResponsiveSheet
      open
      onClose={onClose}
      title={title}
      desktopWidth={460}
      layer="modal"
      footer={footer}
    >
      {children}
    </ResponsiveSheet>
  );
}

const inputStyle: React.CSSProperties = {
  width: "100%", boxSizing: "border-box", background: "rgba(255,255,255,0.04)", border: "1px solid rgba(255,255,255,0.09)", borderRadius: 9, padding: "10px 14px", fontSize: 14, color: "#e0e0e0", outline: "none", fontFamily: "inherit", minHeight: 42,
};
const labelStyle: React.CSSProperties = { fontSize: 12, color: "#888", fontWeight: 500, display: "block", marginBottom: 6 };
const btnPrimary: React.CSSProperties = { padding: "10px 20px", minHeight: 44, borderRadius: 9, background: "linear-gradient(135deg,#5b3ea6,#7C5AC2)", border: "none", color: "#fff", fontSize: 13, fontWeight: 600, cursor: "pointer", fontFamily: "inherit", display: "inline-flex", alignItems: "center", justifyContent: "center" };
const btnDanger: React.CSSProperties = { ...btnPrimary, background: "linear-gradient(135deg,#dc2626,#ef4444)" };
const btnSecondary: React.CSSProperties = { padding: "10px 20px", minHeight: 44, borderRadius: 9, background: "rgba(255,255,255,0.06)", border: "1px solid rgba(255,255,255,0.1)", color: "#aaa", fontSize: 13, fontWeight: 500, cursor: "pointer", fontFamily: "inherit", display: "inline-flex", alignItems: "center", justifyContent: "center" };

// ─── Main Component ───────────────────────────────────────────────────────────

export function MembersPage() {
  const { user, token } = useAuth();
  const { isMobile } = useViewport();
  const [members, setMembers] = useState<Member[]>([]);
  const [loading, setLoading] = useState(true);
  const [modal, setModal] = useState<ModalMode>(null);
  const [selected, setSelected] = useState<Member | null>(null);
  const [search, setSearch] = useState("");
  const [error, setError] = useState<string | null>(null);

  // Form state
  const [formName, setFormName] = useState("");
  const [formEmail, setFormEmail] = useState("");
  const [formPhone, setFormPhone] = useState("");
  const [formPassword, setFormPassword] = useState("");
  const [formRole, setFormRole] = useState("ceo");
  const [formMustChange, setFormMustChange] = useState(false);
  const [formCurrentPassword, setFormCurrentPassword] = useState("");
  const [deletePassword, setDeletePassword] = useState("");
  const [formLoading, setFormLoading] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const headers = useCallback(() => ({ "Content-Type": "application/json", Authorization: `Bearer ${token}` }), [token]);

  const fetchMembers = useCallback(async () => {
    try {
      const res = await fetch(`${API}/api/members`, { headers: headers() });
      if (res.ok) {
        const data = await res.json();
        setMembers(data.members);
      }
    } finally { setLoading(false); }
  }, [headers]);

  useEffect(() => { fetchMembers(); }, [fetchMembers]);

  const filtered = members.filter(m =>
    m.name.toLowerCase().includes(search.toLowerCase()) ||
    m.email.toLowerCase().includes(search.toLowerCase())
  );

  const openCreate = () => {
    setFormName(""); setFormEmail(""); setFormPhone(""); setFormPassword(""); setFormCurrentPassword(""); setFormRole("ceo"); setFormMustChange(false); setError(null);
    setModal("create");
  };

  const openEdit = (m: Member) => {
    setSelected(m); setFormName(m.name); setFormEmail(m.email); setFormPhone(m.phone ?? ""); setFormRole(m.role); setFormMustChange(m.mustChangePassword); setError(null);
    setModal("edit");
  };

  const openPassword = (m: Member) => { setSelected(m); setFormCurrentPassword(""); setFormPassword(""); setError(null); setModal("password"); };
  const openAvatar = (m: Member) => { setSelected(m); setError(null); setModal("avatar"); };
  const openDelete = (m: Member) => { setSelected(m); setError(null); setDeletePassword(""); setModal("delete"); };
  const closeModal = () => { setModal(null); setSelected(null); setError(null); setFormCurrentPassword(""); setFormPassword(""); setDeletePassword(""); };

  const handleCreate = async () => {
    setFormLoading(true); setError(null);
    try {
      const res = await fetch(`${API}/api/members`, {
        method: "POST", headers: headers(),
        body: JSON.stringify({ name: formName, email: formEmail, password: formPassword, phone: formPhone || undefined, role: formRole, mustChangePassword: formMustChange }),
      });
      if (!res.ok) { const d = await res.json(); throw new Error(d.message ?? "Erro ao criar"); }
      await fetchMembers(); closeModal();
    } catch (e) { setError(e instanceof Error ? e.message : "Erro"); } finally { setFormLoading(false); }
  };

  const handleUpdate = async () => {
    if (!selected) return;
    setFormLoading(true); setError(null);
    try {
      const res = await fetch(`${API}/api/members/${selected.id}`, {
        method: "PUT", headers: headers(),
        body: JSON.stringify({ name: formName, email: formEmail, phone: formPhone || undefined, role: formRole, mustChangePassword: formMustChange }),
      });
      if (!res.ok) { const d = await res.json(); throw new Error(d.message ?? "Erro ao atualizar"); }
      await fetchMembers(); closeModal();
    } catch (e) { setError(e instanceof Error ? e.message : "Erro"); } finally { setFormLoading(false); }
  };

  const handleChangePassword = async () => {
    if (!selected) return;
    setFormLoading(true); setError(null);
    try {
      const isSelf = user?.id === selected.id;
      if (isSelf && !formCurrentPassword) {
        throw new Error("Senha atual é obrigatória para alterar sua própria senha");
      }
      const res = await fetch(`${API}/api/members/${selected.id}/password`, {
        method: "PUT", headers: headers(),
        body: JSON.stringify({
          currentPassword: isSelf ? formCurrentPassword : undefined,
          password: formPassword,
        }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.message ?? "Erro ao alterar senha");
      }
      await fetchMembers(); closeModal();
    } catch (e) { setError(e instanceof Error ? e.message : "Erro"); } finally { setFormLoading(false); }
  };

  const handleAvatarUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!selected || !e.target.files?.[0]) return;
    setFormLoading(true); setError(null);
    try {
      const file = e.target.files[0];
      const reader = new FileReader();
      reader.onload = async () => {
        const dataUrl = reader.result as string;
        const res = await fetch(`${API}/api/members/${selected.id}/avatar`, {
          method: "PUT", headers: headers(),
          body: JSON.stringify({ avatarUrl: dataUrl }),
        });
        if (!res.ok) throw new Error("Erro ao atualizar foto");
        await fetchMembers(); closeModal();
        setFormLoading(false);
      };
      reader.readAsDataURL(file);
    } catch (e2) { setError(e2 instanceof Error ? e2.message : "Erro"); setFormLoading(false); }
  };

  const handleDelete = async () => {
    if (!selected) return;
    if (deletePassword.trim() !== "1234") {
      setError("Senha incorreta! Digite 1234 para autorizar a exclusão.");
      return;
    }
    setFormLoading(true); setError(null);
    try {
      const res = await fetch(`${API}/api/members/${selected.id}`, { method: "DELETE", headers: headers() });
      if (!res.ok) { const d = await res.json(); throw new Error(d.message ?? d.error ?? "Erro ao excluir"); }
      await fetchMembers(); closeModal();
    } catch (e) { setError(e instanceof Error ? e.message : "Erro"); } finally { setFormLoading(false); }
  };

  const ErrorBox = () => error ? <div style={{ background: "rgba(239,68,68,0.1)", border: "1px solid rgba(239,68,68,0.25)", borderRadius: 8, padding: "10px 14px", marginBottom: 14, fontSize: 13, color: "#f87171" }}>{error}</div> : null;

  return (
    <div className="ios-scroll-y" style={{ padding: isMobile ? "14px calc(14px + var(--sar)) 28px calc(14px + var(--sal))" : "28px 32px", boxSizing: "border-box" }}>
      {/* Header */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: isMobile ? 16 : 24, flexWrap: "wrap", gap: 12 }}>
        <div style={{ minWidth: 0 }}>
          <h1 style={{ margin: 0, fontSize: isMobile ? 20 : 22, fontWeight: 700, color: "#f0f0f0" }}>Membros</h1>
          <p className="tabular-nums" style={{ margin: "4px 0 0", fontSize: 13, color: "#777" }}>{members.length} membro{members.length !== 1 ? "s" : ""} no workspace</p>
        </div>
        <button type="button" className="btn-tactile" onClick={openCreate} style={btnPrimary}>
          <span style={{ marginRight: 6 }}>+</span>Novo Membro
        </button>
      </div>

      {/* Search */}
      <div style={{ marginBottom: isMobile ? 14 : 20 }}>
        <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Buscar por nome ou email..." style={{ ...inputStyle, maxWidth: isMobile ? "100%" : 360 }} />
      </div>

      {/* Table / Cards */}
      <SkeletonCrossfade
        isLoading={loading && members.length === 0}
        skeleton={isMobile ? <ListItemSkeleton rows={5} withAvatar /> : <TableRowSkeleton rows={6} columns={5} withAvatar />}
      >
      {filtered.length === 0 ? (
        <div style={{ padding: 40, textAlign: "center", color: "#555" }}>Nenhum membro encontrado</div>
      ) : isMobile ? (
        /* Mobile Cards View */
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {filtered.map(m => {
            const r = ROLE_LABELS[m.role] ?? { label: m.role || "Membro", color: "#888", bg: "rgba(255,255,255,0.06)" };
            return (
              <div
                key={m.id}
                style={{
                  background: "#161618",
                  border: "1px solid rgba(255,255,255,0.06)",
                  borderRadius: 12,
                  padding: "14px 16px",
                  display: "flex",
                  flexDirection: "column",
                  gap: 12,
                }}
              >
                {/* Top: Avatar + Name + Role */}
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 12, minWidth: 0 }}>
                    <Avatar member={m} size={40} />
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 14, fontWeight: 700, color: "#e0e0e0", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{m.name}</div>
                      <div style={{ fontSize: 12, color: "#888", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{m.email}</div>
                      {m.phone && <div style={{ fontSize: 11, color: "#666" }}>{m.phone}</div>}
                    </div>
                  </div>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 5, background: r.bg, color: r.color, fontSize: 11, fontWeight: 700, padding: "3px 8px", borderRadius: 16, flexShrink: 0 }}>
                    <span style={{ width: 6, height: 6, borderRadius: "50%", background: r.color }} />{r.label}
                  </span>
                </div>

                {/* Bottom: Status + Actions */}
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", borderTop: "1px solid rgba(255,255,255,0.04)", paddingTop: 10 }}>
                  <div>
                    {m.mustChangePassword ? (
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 11, color: "#f59e0b", background: "rgba(245,158,11,0.1)", padding: "3px 8px", borderRadius: 6 }}>
                        <KeyRound size={11} /> Trocar senha
                      </span>
                    ) : (
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11, color: "#10B981" }}>
                        <Check size={12} /> Ativo
                      </span>
                    )}
                  </div>

                  <div style={{ display: "flex", gap: 8 }}>
                    {[
                      { icon: <Camera size={16} />, title: "Alterar foto", onClick: () => openAvatar(m) },
                      { icon: <Pencil size={16} />, title: "Editar membro", onClick: () => openEdit(m) },
                      { icon: <KeyRound size={16} />, title: "Alterar senha", onClick: () => openPassword(m) },
                      { icon: <Trash2 size={16} />, title: "Excluir membro", onClick: () => openDelete(m), danger: true },
                    ].map((a, i) => (
                      <button
                        type="button"
                        className="ios-tap"
                        key={i}
                        onClick={a.onClick}
                        title={a.title}
                        aria-label={a.title}
                        style={{
                          width: 42,
                          height: 42,
                          borderRadius: 10,
                          background: a.danger ? "rgba(239,68,68,0.08)" : "rgba(255,255,255,0.04)",
                          border: `1px solid ${a.danger ? "rgba(239,68,68,0.2)" : "rgba(255,255,255,0.08)"}`,
                          color: a.danger ? "#f87171" : "#ccc",
                          cursor: "pointer",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        {a.icon}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        /* Desktop & Tablet Table View */
        <div style={{ background: "#161618", border: "1px solid rgba(255,255,255,0.06)", borderRadius: 14, overflowX: "auto", WebkitOverflowScrolling: "touch" }}>
          <div style={{ minWidth: 740 }}>
          {/* Table header */}
          <div style={{ display: "grid", gridTemplateColumns: "minmax(180px, 1fr) minmax(180px, 210px) 110px 120px 156px", gap: 12, padding: "12px 20px", borderBottom: "1px solid rgba(255,255,255,0.06)", fontSize: 11, fontWeight: 600, color: "#555", letterSpacing: "0.05em", textTransform: "uppercase" }}>
            <span>Membro</span><span>Email</span><span>Cargo</span><span>Status</span><span style={{ textAlign: "right" }}>Ações</span>
          </div>

          {filtered.map(m => {
            const r = ROLE_LABELS[m.role] ?? { label: m.role || "Membro", color: "#888", bg: "rgba(255,255,255,0.06)" };
            return (
              <div key={m.id} style={{ display: "grid", gridTemplateColumns: "minmax(180px, 1fr) minmax(180px, 210px) 110px 120px 156px", gap: 12, padding: "14px 20px", borderBottom: "1px solid rgba(255,255,255,0.04)", alignItems: "center", transition: "background 0.15s" }}
                onMouseEnter={e => e.currentTarget.style.background = "rgba(255,255,255,0.02)"}
                onMouseLeave={e => e.currentTarget.style.background = "transparent"}>
                {/* Name + avatar */}
                <div style={{ display: "flex", alignItems: "center", gap: 12, minWidth: 0 }}>
                  <Avatar member={m} size={38} />
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 14, fontWeight: 600, color: "#e0e0e0", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{m.name}</div>
                    {m.phone && <div style={{ fontSize: 11, color: "#666", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{m.phone}</div>}
                  </div>
                </div>
                {/* Email */}
                <span style={{ fontSize: 13, color: "#888", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={m.email}>{m.email}</span>
                {/* Role */}
                <span style={{ display: "inline-flex", alignItems: "center", gap: 5, background: r.bg, color: r.color, fontSize: 11, fontWeight: 600, padding: "4px 10px", borderRadius: 20, width: "fit-content" }}>
                  <span style={{ width: 6, height: 6, borderRadius: "50%", background: r.color }} />{r.label}
                </span>
                {/* Status */}
                <div>
                  {m.mustChangePassword ? (
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 11, color: "#f59e0b", background: "rgba(245,158,11,0.1)", padding: "3px 8px", borderRadius: 6 }}>
                      <KeyRound size={11} /> Trocar senha
                    </span>
                  ) : (
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11, color: "#10B981" }}>
                      <Check size={12} /> Ativo
                    </span>
                  )}
                </div>
                {/* Actions */}
                <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
                  {[
                    { icon: <Camera size={13} />, title: "Foto", onClick: () => openAvatar(m) },
                    { icon: <Pencil size={13} />, title: "Editar", onClick: () => openEdit(m) },
                    { icon: <KeyRound size={13} />, title: "Senha", onClick: () => openPassword(m) },
                    { icon: <Trash2 size={13} />, title: "Excluir", onClick: () => openDelete(m), danger: true },
                  ].map((a, i) => (
                    <button key={i} type="button" onClick={a.onClick} title={a.title} aria-label={a.title} style={{ width: 32, height: 32, borderRadius: 7, background: "rgba(255,255,255,0.04)", border: "1px solid rgba(255,255,255,0.08)", color: a.danger ? "#f87171" : "#aaa", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", transition: "all 0.15s" }}
                      onMouseEnter={e => { e.currentTarget.style.background = a.danger ? "rgba(239,68,68,0.15)" : "rgba(255,255,255,0.1)"; e.currentTarget.style.color = a.danger ? "#ef4444" : "#fff"; }}
                      onMouseLeave={e => { e.currentTarget.style.background = "rgba(255,255,255,0.04)"; e.currentTarget.style.color = a.danger ? "#f87171" : "#aaa"; }}>{a.icon}</button>
                  ))}
                </div>
              </div>
            );
          })}
          </div>
        </div>
      )}
      </SkeletonCrossfade>

      {/* ── Modals / Bottom Sheets ── */}
      {modal === "create" && (
        <Modal
          title="Novo Membro"
          onClose={closeModal}
          footer={
            <>
              <button type="button" className="btn-tactile" onClick={closeModal} style={{ ...btnSecondary, flex: isMobile ? 1 : undefined }}>Cancelar</button>
              <MotionButton onClick={handleCreate} status={formLoading ? "loading" : error ? "error" : "idle"} loadingLabel="Criando..." style={{ ...btnPrimary, flex: isMobile ? 1.4 : undefined }}>Criar Membro</MotionButton>
            </>
          }
        >
          <ErrorBox />
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <div><label style={labelStyle}>Nome</label><input value={formName} onChange={e => setFormName(e.target.value)} style={inputStyle} placeholder="Nome completo" /></div>
            <div><label style={labelStyle}>Email</label><input type="email" value={formEmail} onChange={e => setFormEmail(e.target.value)} style={inputStyle} placeholder="email@teltech.com.br" /></div>
            <div style={{ display: "flex", flexDirection: isMobile ? "column" : "row", gap: 12 }}>
              <div style={{ flex: 1 }}><label style={labelStyle}>Senha</label><input type="password" value={formPassword} onChange={e => setFormPassword(e.target.value)} style={inputStyle} placeholder="Senha inicial" /></div>
              <div style={{ flex: 1 }}><label style={labelStyle}>Telefone</label><input type="tel" inputMode="tel" value={formPhone} onChange={e => setFormPhone(e.target.value)} style={inputStyle} placeholder="Opcional" /></div>
            </div>
            <div>
              <label style={labelStyle}>Cargo</label>
              <div style={{ display: "flex", gap: 10 }}>
                {Object.entries(ROLE_LABELS).map(([key, r]) => {
                  const isSelected = formRole === key;
                  return (
                    <button
                      type="button"
                      className="ios-tap"
                      key={key}
                      onClick={() => setFormRole(key)}
                      style={{
                        flex: 1,
                        minHeight: 44,
                        padding: "10px",
                        borderRadius: 10,
                        background: isSelected ? r.bg : "rgba(255,255,255,0.02)",
                        border: `1px solid ${isSelected ? r.color : "rgba(255,255,255,0.06)"}`,
                        cursor: "pointer",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        gap: 6,
                        transition: "all 0.2s ease",
                        fontFamily: "inherit",
                      }}
                    >
                      <span style={{ width: 8, height: 8, borderRadius: "50%", background: isSelected ? r.color : "#555" }} />
                      <span style={{ fontSize: 13, fontWeight: isSelected ? 600 : 500, color: isSelected ? r.color : "#aaa" }}>
                        {r.label}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
            <label style={{ display: "flex", alignItems: "center", gap: 10, minHeight: 44, cursor: "pointer" }}>
              <input type="checkbox" checked={formMustChange} onChange={e => setFormMustChange(e.target.checked)} style={{ accentColor: "#7C5AC2", width: 18, height: 18 }} />
              <span style={{ fontSize: 13, color: "#999" }}>Exigir troca de senha no primeiro login</span>
            </label>
          </div>
        </Modal>
      )}

      {/* ── Edit Modal ── */}
      {modal === "edit" && selected && (
        <Modal
          title={`Editar ${selected.name}`}
          onClose={closeModal}
          footer={
            <>
              <button type="button" className="btn-tactile" onClick={closeModal} style={{ ...btnSecondary, flex: isMobile ? 1 : undefined }}>Cancelar</button>
              <MotionButton onClick={handleUpdate} status={formLoading ? "loading" : error ? "error" : "idle"} loadingLabel="Salvando..." style={{ ...btnPrimary, flex: isMobile ? 1.4 : undefined }}>Salvar</MotionButton>
            </>
          }
        >
          <ErrorBox />
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <div><label style={labelStyle}>Nome</label><input value={formName} onChange={e => setFormName(e.target.value)} style={inputStyle} /></div>
            <div><label style={labelStyle}>Email</label><input type="email" value={formEmail} onChange={e => setFormEmail(e.target.value)} style={inputStyle} /></div>
            <div><label style={labelStyle}>Telefone</label><input type="tel" inputMode="tel" value={formPhone} onChange={e => setFormPhone(e.target.value)} style={inputStyle} placeholder="Opcional" /></div>
            <div>
              <label style={labelStyle}>Cargo</label>
              <div style={{ display: "flex", gap: 10 }}>
                {Object.entries(ROLE_LABELS).map(([key, r]) => {
                  const isSelected = formRole === key;
                  return (
                    <button
                      type="button"
                      className="ios-tap"
                      key={key}
                      onClick={() => setFormRole(key)}
                      style={{
                        flex: 1,
                        minHeight: 44,
                        padding: "10px",
                        borderRadius: 10,
                        background: isSelected ? r.bg : "rgba(255,255,255,0.02)",
                        border: `1px solid ${isSelected ? r.color : "rgba(255,255,255,0.06)"}`,
                        cursor: "pointer",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        gap: 6,
                        transition: "all 0.2s ease",
                        fontFamily: "inherit",
                      }}
                    >
                      <span style={{ width: 8, height: 8, borderRadius: "50%", background: isSelected ? r.color : "#555" }} />
                      <span style={{ fontSize: 13, fontWeight: isSelected ? 600 : 500, color: isSelected ? r.color : "#aaa" }}>
                        {r.label}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
            <label style={{ display: "flex", alignItems: "center", gap: 10, minHeight: 44, cursor: "pointer" }}>
              <input type="checkbox" checked={formMustChange} onChange={e => setFormMustChange(e.target.checked)} style={{ accentColor: "#7C5AC2", width: 18, height: 18 }} />
              <span style={{ fontSize: 13, color: "#999" }}>Exigir troca de senha no próximo login</span>
            </label>
          </div>
        </Modal>
      )}

      {/* ── Password Modal ── */}
      {modal === "password" && selected && (
        <Modal
          title={`Alterar Senha — ${selected.name}`}
          onClose={closeModal}
          footer={
            <>
              <button type="button" className="btn-tactile" onClick={closeModal} style={{ ...btnSecondary, flex: isMobile ? 1 : undefined }}>Cancelar</button>
              <MotionButton
                onClick={handleChangePassword}
                disabled={!formPassword || (user?.id === selected.id && !formCurrentPassword)}
                status={formLoading ? "loading" : error ? "error" : "idle"}
                loadingLabel="Alterando..."
                style={{ ...btnPrimary, flex: isMobile ? 1.4 : undefined }}
              >
                Alterar Senha
              </MotionButton>
            </>
          }
        >
          <ErrorBox />
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            {user?.id === selected.id && (
              <div>
                <label style={labelStyle}>Senha Atual</label>
                <input
                  type="password"
                  value={formCurrentPassword}
                  onChange={e => setFormCurrentPassword(e.target.value)}
                  style={inputStyle}
                  placeholder="Digite sua senha atual"
                  autoFocus={!isMobile}
                />
              </div>
            )}
            <div>
              <label style={labelStyle}>Nova Senha</label>
              <input
                type="password"
                value={formPassword}
                onChange={e => setFormPassword(e.target.value)}
                style={inputStyle}
                placeholder="Digite a nova senha (mínimo 6 caracteres)"
                autoFocus={!isMobile && user?.id !== selected.id}
              />
            </div>
          </div>
        </Modal>
      )}

      {/* ── Avatar Modal ── */}
      {modal === "avatar" && selected && (
        <Modal
          title={`Foto de Perfil — ${selected.name}`}
          onClose={closeModal}
          footer={
            <button type="button" className="btn-tactile" onClick={closeModal} style={{ ...btnSecondary, width: isMobile ? "100%" : undefined }}>Fechar</button>
          }
        >
          <ErrorBox />
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 18, padding: "8px 0" }}>
            <Avatar member={selected} size={100} />
            <input ref={fileRef} type="file" accept="image/*,.heic,.heif" onChange={handleAvatarUpload} style={{ display: "none" }} />
            <MotionButton onClick={() => fileRef.current?.click()} status={formLoading ? "loading" : error ? "error" : "idle"} loadingLabel="Enviando..." style={{ ...btnPrimary, width: isMobile ? "100%" : undefined }}>Escolher nova foto</MotionButton>
          </div>
        </Modal>
      )}

      {/* ── Delete Modal ── */}
      {modal === "delete" && selected && (
        <Modal
          title="Confirmar Exclusão"
          onClose={closeModal}
          footer={
            <>
              <button type="button" className="btn-tactile" onClick={closeModal} style={{ ...btnSecondary, flex: isMobile ? 1 : undefined }}>Cancelar</button>
              <MotionButton onClick={handleDelete} status={formLoading ? "loading" : error ? "error" : "idle"} loadingLabel="Excluindo..." style={{ ...btnDanger, flex: isMobile ? 1.4 : undefined }}>Excluir Membro</MotionButton>
            </>
          }
        >
          <ErrorBox />
          <div style={{ textAlign: "center", padding: "4px 0" }}>
            <div style={{ display: "flex", justifyContent: "center" }}>
              <Avatar member={selected} size={64} />
            </div>
            <p style={{ fontSize: 15, color: "#e0e0e0", margin: "14px 0 4px", fontWeight: 600 }}>{selected.name}</p>
            <p style={{ fontSize: 13, color: "#888", margin: "0 0 16px" }}>{selected.email}</p>
            <p style={{ fontSize: 13, color: "#f87171", background: "rgba(239,68,68,0.08)", padding: "10px 14px", borderRadius: 8, border: "1px solid rgba(239,68,68,0.2)" }}>
              Esta ação é irreversível. Todas as tarefas atribuídas a este membro serão desvinculadas.
            </p>
            <div style={{ margin: "16px 0 4px", textAlign: "left" }}>
              <label style={{ display: "block", fontSize: 12, fontWeight: 600, color: "#ccc", marginBottom: 6 }}>
                Digite a senha para autorizar (Senha: 1234):
              </label>
              <input
                type="password"
                inputMode="numeric"
                autoFocus={!isMobile}
                placeholder="Digite a senha (1234)"
                value={deletePassword}
                onChange={(e) => {
                  setDeletePassword(e.target.value);
                  setError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleDelete();
                  }
                }}
                style={{
                  width: "100%",
                  boxSizing: "border-box",
                  padding: "10px 12px",
                  minHeight: 44,
                  borderRadius: 8,
                  background: "#18181b",
                  border: `1px solid ${error ? "#ef4444" : "rgba(255,255,255,0.15)"}`,
                  color: "#fafafa",
                  fontSize: isMobile ? 16 : 13,
                  outline: "none",
                }}
              />
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
