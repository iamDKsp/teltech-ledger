import { useState, useEffect } from "react";
import { useAuth } from "../lib/auth-context";
import { useViewport } from "../hooks/use-mobile";
import { Trash2, ChevronUp, ChevronDown } from "lucide-react";
import { API } from "../lib/api";
import { confirmDialog } from "../components/finance-ui";
import { getProjectChanges } from "../lib/project-changes";
import { MotionButton } from "../components/motion";
import { ResponsiveSheet } from "../components/mobile/ResponsiveSheet";

interface ProjectColumn { id: string; title: string; position: number; }
interface Project { id: string; workspaceId: string; name: string; color: string; icon?: string | null; }

const COLORS = ["#7C5AC2","#3B82F6","#14B8A6","#10B981","#F59E0B","#EF4444","#EC4899","#6366F1","#F97316","#8B5CF6"];

const inputStyle: React.CSSProperties = {
  width: "100%", boxSizing: "border-box", background: "rgba(255,255,255,0.04)",
  border: "1px solid rgba(255,255,255,0.09)", borderRadius: 9, padding: "10px 14px",
  fontSize: 15, color: "#e0e0e0", outline: "none", fontFamily: "inherit",
};

export function ProjectModal({ project, onClose, onSaved }: {
  project: Project | null; // null = create mode
  onClose: () => void;
  onSaved: (savedProject?: Project) => void | Promise<void>;
}) {
  const { user } = useAuth();
  const { isMobile } = useViewport();
  const isEdit = !!project;

  const [name, setName] = useState(project?.name ?? "");
  const [color, setColor] = useState(project?.color ?? "#7C5AC2");
  const [icon, setIcon] = useState<string | null>(project?.icon ?? null);
  const [columns, setColumns] = useState<ProjectColumn[]>([]);
  const [savedColumns, setSavedColumns] = useState<ProjectColumn[]>([]);
  const [savedProject, setSavedProject] = useState(project);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteProjectPassword, setDeleteProjectPassword] = useState("");
  const [draggedIdx, setDraggedIdx] = useState<number | null>(null);

  const handleDragStart = (idx: number) => {
    setDraggedIdx(idx);
  };

  const handleDragOver = (e: React.DragEvent, idx: number) => {
    e.preventDefault();
    if (draggedIdx === null || draggedIdx === idx) return;
    const newColumns = [...columns];
    const draggedCol = newColumns[draggedIdx];
    newColumns.splice(draggedIdx, 1);
    newColumns.splice(idx, 0, draggedCol);
    setColumns(newColumns);
    setDraggedIdx(idx);
  };

  const handleDragEnd = () => {
    setDraggedIdx(null);
  };

  const handleImageUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!file.type.startsWith('image/')) {
      setError('Por favor, selecione uma imagem válida.');
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      setError('A imagem deve ter no máximo 2MB.');
      return;
    }

    const reader = new FileReader();
    reader.onload = (event) => {
      setIcon(event.target?.result as string);
    };
    reader.readAsDataURL(file);
  };

  // Load columns for existing project
  useEffect(() => {
    if (!project) return;
    let active = true;
    API.get<{ columns: ProjectColumn[] }>(`/projects/${project.id}/board`)
      .then(data => {
        if (!active) return;
        if (!Array.isArray(data.columns)) throw new Error("Não foi possível carregar as etapas do projeto.");
        const loaded = data.columns.map(c => ({ id: c.id, title: c.title, position: c.position }));
        setColumns(loaded);
        setSavedColumns(loaded);
      })
      .catch(e => { if (active) setError(e instanceof Error ? e.message : "Erro ao carregar etapas"); });
    return () => { active = false; };
  }, [project?.id]);

  const handleSave = async () => {
    if (!name.trim()) { setError("Nome é obrigatório"); return; }
    setLoading(true); setError(null);
    let projectWasSaved = false;
    let confirmedProject: Project | undefined;
    try {
      if (project && savedProject) {
        // Renaming should not also rewrite unchanged color, icon or columns.
        const changes = getProjectChanges(savedProject, { name, color, icon });
        if (Object.keys(changes).length > 0) {
          const result = await API.put<{ project: Project }>(`/projects/${project.id}`, changes);
          if (!result.project) throw new Error("O servidor não confirmou a atualização do projeto.");
          setSavedProject(result.project);
          confirmedProject = result.project;
          projectWasSaved = true;
        }
        const columnsChanged = columns.length !== savedColumns.length || columns.some((column, index) =>
          column.id !== savedColumns[index]?.id || column.title !== savedColumns[index]?.title
        );
        if (columnsChanged) {
          const ordered = columns.map((column, position) => ({ ...column, position }));
          await API.put(`/projects/${project.id}/columns-order`, { columns: ordered });
          setSavedColumns(ordered);
        }
      } else {
        // The login response omits workspaceId; /auth/me includes it.
        let workspaceId = user?.workspaceId;
        if (!workspaceId) {
          const session = await API.get<{ user: { workspaceId?: string | null } }>("/auth/me");
          workspaceId = session.user.workspaceId;
        }
        if (!workspaceId) throw new Error("Não foi possível determinar o workspace. Recarregue a página.");
        const result = await API.post<{ project: Project }>("/projects", { workspaceId, name: name.trim(), color, icon });
        if (!result.project) throw new Error("O servidor não confirmou a criação do projeto.");
        confirmedProject = result.project;
        projectWasSaved = true;
      }
      await onSaved(confirmedProject);
      onClose();
    } catch (e) {
      const message = e instanceof Error ? e.message : "Erro ao salvar projeto";
      setError(projectWasSaved ? `Projeto salvo, mas a atualização das etapas ou da lista falhou: ${message}` : message);
      if (projectWasSaved) {
        try { await onSaved(confirmedProject); } catch { /* Keep the original error visible. */ }
      }
    }
    finally { setLoading(false); }
  };

  const handleDelete = async () => {
    if (!project) return;
    setLoading(true); setError(null);
    try {
      const result = await API.delete<{ success: boolean }>(`/projects/${project.id}`);
      if (!result.success) throw new Error("O servidor não confirmou a exclusão do projeto.");
      await onSaved();
      onClose();
    } catch (e) { setError(e instanceof Error ? e.message : "Erro ao excluir"); }
    finally { setLoading(false); }
  };

  const addColumn = async () => {
    if (!project) return;
    setLoading(true);
    setError(null);
    try {
      const data = await API.post<{ column: ProjectColumn }>(`/projects/${project.id}/columns`, { title: "Nova Etapa" });
      if (data.column) {
        const added = { id: data.column.id, title: data.column.title, position: data.column.position };
        setColumns(prev => [...prev, added]);
        setSavedColumns(prev => [...prev, added]);
      } else {
        throw new Error("Formato de resposta inesperado do servidor.");
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Erro desconhecido");
    } finally {
      setLoading(false);
    }
  };

  const deleteColumn = async (colId: string) => {
    if (!project) return;
    const ok = await confirmDialog({
      title: "Excluir etapa",
      message: "Tem certeza que deseja excluir esta etapa do projeto?",
      confirmLabel: "Excluir",
      danger: true,
    });
    if (!ok) return;
    setLoading(true); setError(null);
    try {
      await API.delete(`/projects/${project.id}/columns/${colId}`);
      setColumns(prev => prev.filter(c => c.id !== colId));
      setSavedColumns(prev => prev.filter(c => c.id !== colId));
    } catch (e) { setError(e instanceof Error ? e.message : "Erro ao excluir etapa"); }
    finally { setLoading(false); }
  };

  const updateColTitle = (colId: string, title: string) => {
    setColumns(prev => prev.map(c => c.id === colId ? { ...c, title } : c));
  };

  const moveColumn = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= columns.length) return;
    setColumns(prev => {
      const next = [...prev];
      const [item] = next.splice(idx, 1);
      next.splice(target, 0, item);
      return next;
    });
  };

  const footerContent = confirmDelete && isEdit ? (
    <div style={{ display: "flex", flexDirection: isMobile ? "column" : "row", gap: 8, width: "100%", alignItems: isMobile ? "stretch" : "center" }}>
      <input
        type="password"
        inputMode="numeric"
        autoFocus={!isMobile}
        placeholder="Senha para excluir (1234)"
        value={deleteProjectPassword}
        onChange={(e) => { setDeleteProjectPassword(e.target.value); if (error) setError(null); }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            if (deleteProjectPassword.trim() !== "1234") {
              setError("Senha incorreta! Digite 1234 para autorizar a exclusão.");
              return;
            }
            handleDelete();
          }
        }}
        style={{
          flex: 1,
          minWidth: 0,
          minHeight: 44,
          padding: "8px 12px",
          borderRadius: 8,
          background: "#18181b",
          border: "1px solid rgba(239,68,68,0.35)",
          color: "#fff",
          fontSize: isMobile ? 16 : 13,
          outline: "none",
          boxSizing: "border-box",
        }}
      />
      <div style={{ display: "flex", gap: 8 }}>
        <button
          type="button"
          className="btn-tactile"
          onClick={() => { setConfirmDelete(false); setDeleteProjectPassword(""); setError(null); }}
          style={{ flex: isMobile ? 1 : undefined, minHeight: 44, padding: "8px 14px", borderRadius: 8, background: "rgba(255,255,255,0.06)", border: "1px solid rgba(255,255,255,0.1)", color: "#ccc", fontSize: 13, cursor: "pointer", fontFamily: "inherit" }}
        >
          Voltar
        </button>
        <MotionButton
          onClick={() => {
            if (deleteProjectPassword.trim() !== "1234") {
              setError("Senha incorreta! Digite 1234 para autorizar a exclusão.");
              return;
            }
            handleDelete();
          }}
          status={loading ? "loading" : error ? "error" : "idle"}
          iconSize={13}
          style={{ flex: isMobile ? 1.4 : undefined, minHeight: 44, padding: "8px 16px", borderRadius: 8, background: "#ef4444", border: "none", color: "#fff", fontSize: 13, cursor: "pointer", fontFamily: "inherit", fontWeight: 700 }}
        >
          Confirmar Exclusão
        </MotionButton>
      </div>
    </div>
  ) : (
    <div style={{ display: "flex", alignItems: "center", justifyContent: isEdit ? "space-between" : "flex-end", width: "100%", flexWrap: "wrap", gap: 10 }}>
      {isEdit && (
        <button
          type="button"
          className="btn-tactile"
          onClick={() => setConfirmDelete(true)}
          style={{ minHeight: 44, padding: "8px 14px", borderRadius: 9, background: "rgba(239,68,68,0.08)", border: "1px solid rgba(239,68,68,0.22)", color: "#f87171", fontSize: 13, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}
        >
          Excluir
        </button>
      )}
      <div style={{ display: "flex", gap: 8, flex: isMobile && !isEdit ? 1 : undefined, marginLeft: "auto" }}>
        <button type="button" className="btn-tactile" onClick={onClose} style={{ flex: isMobile ? 1 : undefined, minHeight: 44, padding: "9px 18px", borderRadius: 9, background: "rgba(255,255,255,0.06)", border: "1px solid rgba(255,255,255,0.1)", color: "#ccc", fontSize: 13, cursor: "pointer", fontFamily: "inherit" }}>Cancelar</button>
        <MotionButton
          onClick={handleSave}
          status={loading ? "loading" : error ? "error" : "idle"}
          loadingLabel="Salvando..."
          iconSize={14}
          style={{ flex: isMobile ? 1.3 : undefined, minHeight: 44, padding: "9px 18px", borderRadius: 9, background: "linear-gradient(135deg,#5b3ea6,#7C5AC2)", border: "none", color: "#fff", fontSize: 13, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}
        >
          {isEdit ? "Salvar" : "Criar Projeto"}
        </MotionButton>
      </div>
    </div>
  );

  return (
    <ResponsiveSheet
      open
      onClose={onClose}
      title={isEdit ? "Editar Projeto" : "Novo Projeto"}
      desktopWidth={480}
      mobileVariant="sheet"
      layer="modal"
      footer={footerContent}
    >
      {error && <div style={{ background: "rgba(239,68,68,0.1)", border: "1px solid rgba(239,68,68,0.25)", borderRadius: 8, padding: "10px 14px", marginBottom: 14, fontSize: 13, color: "#f87171" }}>{error}</div>}

      {/* Name */}
      <div style={{ marginBottom: 16 }}>
        <label style={{ fontSize: 12, color: "#888", fontWeight: 500, display: "block", marginBottom: 6 }}>Nome do Projeto</label>
        <input value={name} onChange={e => setName(e.target.value)} style={{ ...inputStyle, minHeight: 44 }} placeholder="Ex: Marketing 2025" autoFocus={!isMobile} />
      </div>

      {/* Ícone */}
      <div style={{ marginBottom: 16 }}>
        <label style={{ fontSize: 12, color: "#888", fontWeight: 500, display: "block", marginBottom: 6 }}>Ícone do Projeto (Opcional)</label>
        <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 12 }}>
          <div style={{
            width: 44, height: 44, borderRadius: 10, background: icon ? `url(${icon}) center/cover` : "rgba(255,255,255,0.04)",
            border: "1px dashed rgba(255,255,255,0.2)", display: "flex", alignItems: "center", justifyContent: "center",
            flexShrink: 0, overflow: "hidden"
          }}>
            {!icon && <span style={{ color: "#888", fontSize: 20 }}>+</span>}
          </div>
          <label className="ios-tap" style={{ cursor: "pointer", fontSize: 13, color: "#ccc", minHeight: 44, padding: "8px 14px", background: "rgba(255,255,255,0.06)", borderRadius: 8, border: "1px solid rgba(255,255,255,0.1)", transition: "all 0.2s", display: "inline-flex", alignItems: "center" }}>
            Selecionar Foto
            <input type="file" accept="image/*,.heic,.heif" onChange={handleImageUpload} style={{ display: "none" }} />
          </label>
          {icon && (
            <button type="button" className="ios-tap" onClick={() => setIcon(null)} style={{ background: "transparent", border: "none", color: "#f87171", cursor: "pointer", fontSize: 13, minHeight: 44, padding: "0 8px" }}>Remover</button>
          )}
        </div>
      </div>

      {/* Color */}
      <div style={{ marginBottom: 20 }}>
        <label style={{ fontSize: 12, color: "#888", fontWeight: 500, display: "block", marginBottom: 8 }}>Cor</label>
        <div style={{ display: "flex", gap: isMobile ? 10 : 8, flexWrap: "wrap" }}>
          {COLORS.map(c => (
            <button type="button" className="ios-tap" key={c} onClick={() => setColor(c)} aria-label={`Cor ${c}`} style={{
              width: isMobile ? 34 : 28, height: isMobile ? 34 : 28, borderRadius: 8, background: c, border: color === c ? "2px solid #fff" : "2px solid transparent",
              cursor: "pointer", transition: "all 0.15s", transform: color === c ? "scale(1.12)" : "scale(1)",
              boxShadow: color === c ? `0 0 0 3px ${c}44` : "none",
            }} />
          ))}
        </div>
      </div>

      {/* Columns / Stages — only for edit mode */}
      {isEdit && (
        <div>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
            <label style={{ fontSize: 12, color: "#888", fontWeight: 500 }}>Etapas do Funil</label>
            <button type="button" className="ios-tap" onClick={addColumn} style={{ fontSize: 12, color: "#a78bfa", background: "rgba(124,90,194,0.12)", border: "1px solid rgba(124,90,194,0.25)", borderRadius: 8, minHeight: isMobile ? 38 : 28, padding: "4px 12px", cursor: "pointer", fontWeight: 600 }}>+ Adicionar</button>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {columns.map((col, idx) => (
              <div
                key={col.id}
                draggable={!isMobile}
                onDragStart={() => handleDragStart(idx)}
                onDragOver={(e) => handleDragOver(e, idx)}
                onDragEnd={handleDragEnd}
                style={{
                  display: "flex", alignItems: "center", gap: 6,
                  opacity: draggedIdx === idx ? 0.4 : 1,
                  cursor: isMobile ? "default" : "grab",
                  background: "transparent",
                  transition: "opacity 0.2s"
                }}
              >
                {!isMobile ? (
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "center", color: "#555", width: 14, flexShrink: 0 }}>
                    <svg width="10" height="14" viewBox="0 0 10 14" fill="currentColor">
                      <circle cx="3" cy="3" r="1.5"/><circle cx="3" cy="7" r="1.5"/><circle cx="3" cy="11" r="1.5"/>
                      <circle cx="7" cy="3" r="1.5"/><circle cx="7" cy="7" r="1.5"/><circle cx="7" cy="11" r="1.5"/>
                    </svg>
                  </div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 2, flexShrink: 0 }}>
                    <button
                      type="button"
                      className="ios-tap"
                      disabled={idx === 0}
                      onClick={() => moveColumn(idx, -1)}
                      aria-label="Mover etapa para cima"
                      style={{ width: 32, height: 22, borderRadius: 5, background: "rgba(255,255,255,0.05)", border: "1px solid rgba(255,255,255,0.08)", color: idx === 0 ? "#444" : "#bbb", display: "flex", alignItems: "center", justifyContent: "center", cursor: idx === 0 ? "default" : "pointer" }}
                    >
                      <ChevronUp size={13} />
                    </button>
                    <button
                      type="button"
                      className="ios-tap"
                      disabled={idx === columns.length - 1}
                      onClick={() => moveColumn(idx, 1)}
                      aria-label="Mover etapa para baixo"
                      style={{ width: 32, height: 22, borderRadius: 5, background: "rgba(255,255,255,0.05)", border: "1px solid rgba(255,255,255,0.08)", color: idx === columns.length - 1 ? "#444" : "#bbb", display: "flex", alignItems: "center", justifyContent: "center", cursor: idx === columns.length - 1 ? "default" : "pointer" }}
                    >
                      <ChevronDown size={13} />
                    </button>
                  </div>
                )}
                <span className="tabular-nums" style={{ fontSize: 11, color: "#666", width: 14, textAlign: "center", flexShrink: 0 }}>{idx + 1}</span>
                <input value={col.title} onChange={e => updateColTitle(col.id, e.target.value)}
                  style={{ ...inputStyle, minHeight: isMobile ? 44 : 36, padding: "8px 12px", fontSize: isMobile ? 16 : 13, cursor: "text", minWidth: 0, flex: 1 }} />
                <button type="button" className="ios-tap" onClick={() => deleteColumn(col.id)}
                  title="Excluir etapa"
                  aria-label="Excluir etapa"
                  style={{ width: isMobile ? 42 : 30, height: isMobile ? 42 : 30, borderRadius: 8, background: "rgba(239,68,68,0.08)", border: "1px solid rgba(239,68,68,0.18)", color: "#f87171", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, transition: "all 0.15s" }}
                >
                  <Trash2 size={15} />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
    </ResponsiveSheet>
  );
}
