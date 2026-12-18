import { useState, useEffect, useContext, useRef, useCallback } from "react";
import { useAuth } from "../lib/auth-context";
import {
  AppContext,
  API,
  Task,
  Column,
  AvatarCluster,
  TagBadge,
  TimerButton,
  ProgressBar,
  RenameColumnModal
} from "../TeltechLedger";
import { TaskModal } from "./TaskModal";
import { useViewport } from "../hooks/use-mobile";
import { AnimatePresence } from "framer-motion";
import { Check, RefreshCw } from "lucide-react";
import { MotionButton, ConditionalAction, MotionCollapse } from "./motion";
import { TableRowSkeleton, ListItemSkeleton } from "./skeletons";
import { ResponsiveSheet } from "./mobile/ResponsiveSheet";

// ─── Stage Dropdown Component ──────────────────────────────────────────────────

function StageDropdown({ currentColumnId, columns, onMove, isMobile }: { currentColumnId: string; columns: Column[]; onMove: (colId: string) => void; isMobile: boolean }) {
  const [open, setOpen] = useState(false);
  const current = columns.find(c => c.id === currentColumnId);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open || isMobile) return;
    const handler = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", handler);
    return () => document.removeEventListener("pointerdown", handler);
  }, [open, isMobile]);

  // Determine stage colors
  let dotColor = "#888";
  if (currentColumnId === "done") dotColor = "#3B82F6";
  else if (currentColumnId === "doing") dotColor = "#7C5AC2";
  else if (currentColumnId === "todo") dotColor = "#EAB308";
  else if (currentColumnId === "review") dotColor = "#EC4899";

  return (
    <div ref={ref} style={{ position: "relative", flexShrink: 0 }} onClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        className="ios-tap"
        onClick={(e) => { e.stopPropagation(); setOpen(!open); }}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 6,
          minHeight: isMobile ? 34 : 26,
          padding: isMobile ? "5px 10px" : "4px 8px",
          background: "rgba(255,255,255,0.04)",
          border: "1px solid rgba(255,255,255,0.08)",
          borderRadius: 7,
          cursor: "pointer",
          transition: "all 0.15s",
          userSelect: "none",
          fontFamily: "inherit",
        }}
        onMouseEnter={e => { if (!isMobile) e.currentTarget.style.background = "rgba(255,255,255,0.07)"; }}
        onMouseLeave={e => { if (!isMobile && !open) e.currentTarget.style.background = "rgba(255,255,255,0.04)"; }}
      >
        <span style={{ width: 6, height: 6, borderRadius: "50%", background: dotColor }} />
        <span style={{ fontSize: 11, color: "#bbb", fontWeight: 500, maxWidth: isMobile ? 86 : 110, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{current?.title || "Mover"}</span>
        <svg width="8" height="8" viewBox="0 0 24 24" fill="none" stroke="#777" strokeWidth="2.5" style={{ transition: "transform 0.2s", transform: open ? "rotate(180deg)" : "" }}>
          <path d="M6 9l6 6 6-6"/>
        </svg>
      </button>

      {isMobile ? (
        <ResponsiveSheet open={open} onClose={() => setOpen(false)} title="Mover Tarefa para Etapa" layer="sheet">
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {columns.map(opt => (
              <button
                key={opt.id}
                type="button"
                className="ios-tap"
                onClick={(e) => { e.stopPropagation(); onMove(opt.id); setOpen(false); }}
                style={{
                  minHeight: 46,
                  padding: "10px 14px",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  borderRadius: 10,
                  cursor: "pointer",
                  border: `1px solid ${opt.id === currentColumnId ? "rgba(124,90,194,0.35)" : "rgba(255,255,255,0.06)"}`,
                  background: opt.id === currentColumnId ? "rgba(124,90,194,0.14)" : "rgba(255,255,255,0.02)",
                  fontFamily: "inherit",
                  textAlign: "left",
                }}
              >
                <span style={{ fontSize: 14, color: opt.id === currentColumnId ? "#c4b5fd" : "#e4e4e7", fontWeight: opt.id === currentColumnId ? 600 : 400 }}>{opt.title}</span>
                {opt.id === currentColumnId && <Check size={16} color="#a78bfa" />}
              </button>
            ))}
          </div>
        </ResponsiveSheet>
      ) : open && (
        <div style={{
          position: "absolute",
          top: "calc(100% + 4px)",
          left: 0,
          background: "#1e1e22",
          border: "1px solid rgba(255,255,255,0.08)",
          borderRadius: 8,
          boxShadow: "0 12px 36px rgba(0,0,0,0.65)",
          zIndex: 99,
          overflow: "hidden",
          minWidth: 150,
          animation: "fadeIn 0.12s ease"
        }}>
          {columns.map(opt => (
            <div
              key={opt.id}
              onClick={(e) => { e.stopPropagation(); onMove(opt.id); setOpen(false); }}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                padding: "8px 12px",
                cursor: "pointer",
                background: opt.id === currentColumnId ? "rgba(124,90,194,0.12)" : "transparent",
                transition: "background 0.12s"
              }}
              onMouseEnter={e => { if (opt.id !== currentColumnId) e.currentTarget.style.background = "rgba(255,255,255,0.04)"; }}
              onMouseLeave={e => { if (opt.id !== currentColumnId) e.currentTarget.style.background = "transparent"; }}
            >
              <span style={{ fontSize: 12, color: opt.id === currentColumnId ? "#a78bfa" : "#ccc", fontWeight: opt.id === currentColumnId ? 600 : 400 }}>{opt.title}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Task Row Component ────────────────────────────────────────────────────────

interface TaskRowProps {
  task: Task;
  colId: string;
  columns: Column[];
  isMobile: boolean;
  isTouch: boolean;
  onTaskClick: (task: Task) => void;
  onDeleteClick: (task: Task) => void;
  onMoveTask: (taskId: string, targetColId: string) => void;
}

function TaskRow({ task, colId, columns, isMobile, isTouch, onTaskClick, onDeleteClick, onMoveTask }: TaskRowProps) {
  const [hovered, setHovered] = useState(false);

  if (isMobile) {
    return (
      <div
        onClick={() => onTaskClick(task)}
        className="ios-tap"
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 8,
          padding: "12px 6px",
          borderBottom: "1px solid rgba(255,255,255,0.05)",
          background: "transparent",
          cursor: "pointer",
        }}
      >
        {/* Row 1: Title + Delete */}
        <div style={{ display: "flex", alignItems: "flex-start", gap: 8, minWidth: 0 }}>
          <span
            style={{
              fontSize: 14.5,
              fontWeight: 600,
              color: "#ececef",
              flex: 1,
              minWidth: 0,
              lineHeight: 1.35,
              overflowWrap: "anywhere",
              display: "-webkit-box",
              WebkitLineClamp: 2,
              WebkitBoxOrient: "vertical",
              overflow: "hidden",
            }}
          >
            {task.title || <span style={{ color: "#555", fontStyle: "italic" }}>(Sem Título)</span>}
          </span>
          <button
            type="button"
            className="ios-tap"
            onClick={(e) => { e.stopPropagation(); onDeleteClick(task); }}
            aria-label="Excluir tarefa"
            style={{
              background: "rgba(239,68,68,0.08)",
              border: "1px solid rgba(239,68,68,0.18)",
              borderRadius: 8,
              cursor: "pointer",
              width: 44,
              height: 44,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: "#f87171",
              flexShrink: 0,
            }}
            title="Excluir Tarefa"
          >
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
              <path d="M2 4h12M5 4V2.5A1.5 1.5 0 016.5 1h3A1.5 1.5 0 0111 2.5V4M6 7v5M10 7v5M3 4l.9 9a1.5 1.5 0 001.5 1.35h5.2A1.5 1.5 0 0012.1 13L13 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
            </svg>
          </button>
        </div>

        {/* Row 2: Stage + Tags */}
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <StageDropdown currentColumnId={colId} columns={columns} onMove={(targetId) => onMoveTask(task.id, targetId)} isMobile />
          {task.tags && task.tags.map(t => <TagBadge key={t.label} tag={t} />)}
        </div>

        {/* Row 3: Meta & Timer */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8, fontSize: 11, color: "#888", marginTop: 2 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            {task.date && (
              <div className="tabular-nums" style={{ display: "flex", alignItems: "center", gap: 4, color: "#aaa" }}>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ opacity: 0.6 }}>
                  <rect x="3" y="4" width="18" height="18" rx="2" ry="2" />
                  <line x1="16" y1="2" x2="16" y2="6" />
                  <line x1="8" y1="2" x2="8" y2="6" />
                  <line x1="3" y1="10" x2="21" y2="10" />
                </svg>
                <span>{task.date}</span>
              </div>
            )}

            {Array.isArray(task.assignees) ? (
              <AvatarCluster assignees={task.assignees} size={20}/>
            ) : task.assignees > 0 ? (
              <AvatarCluster count={task.assignees} size={20}/>
            ) : null}

            {task.comments != null && task.comments > 0 && (
              <div className="tabular-nums" style={{ display: "flex", alignItems: "center", gap: 3, color: "#888" }}>
                <svg width="11" height="11" viewBox="0 0 16 16" fill="none">
                  <path d="M14 9.5C14 10.33 13.33 11 12.5 11H5L2 14V3.5C2 2.67 2.67 2 3.5 2H12.5C13.33 2 14 2.67 14 3.5V9.5Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"/>
                </svg>
                <span>{task.comments}</span>
              </div>
            )}
          </div>

          <div onClick={e => e.stopPropagation()}>
            <TimerButton taskId={task.id} state={task.timerState} value={task.timerValue} timerSeconds={task.timerSeconds} />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        display: "grid",
        gridTemplateColumns: "2.8fr 1.1fr 1fr 1.2fr 0.7fr 0.4fr",
        gap: 12,
        padding: "12px 10px",
        borderBottom: "1px solid rgba(255,255,255,0.02)",
        alignItems: "center",
        background: hovered ? "rgba(255,255,255,0.015)" : "transparent",
        transition: "background 0.15s ease",
      }}
    >
      {/* Title, Stage Selector & Tags */}
      <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
        <StageDropdown currentColumnId={colId} columns={columns} onMove={(targetId) => onMoveTask(task.id, targetId)} isMobile={false} />

        <span
          onClick={() => onTaskClick(task)}
          style={{
            fontSize: 13,
            fontWeight: 500,
            color: "#dfdfdf",
            cursor: "pointer",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            flex: 1,
            transition: "color 0.15s"
          }}
          onMouseEnter={e => e.currentTarget.style.color = "#7C5AC2"}
          onMouseLeave={e => e.currentTarget.style.color = "#dfdfdf"}
        >
          {task.title || <span style={{ color: "#444", fontStyle: "italic" }}>(Sem Título)</span>}
        </span>

        <div style={{ display: "flex", gap: 4, flexWrap: "wrap", flexShrink: 0 }}>
          {task.tags.map(t => <TagBadge key={t.label} tag={t} />)}
        </div>
      </div>

      {/* Responsáveis */}
      <div style={{ minWidth: 0 }}>
        {Array.isArray(task.assignees) ? (
          <AvatarCluster assignees={task.assignees} size={18}/>
        ) : task.assignees > 0 ? (
          <AvatarCluster count={task.assignees} size={18}/>
        ) : (
          <span style={{ color: "#444", fontSize: 11 }}>Sem responsável</span>
        )}
      </div>

      {/* Prazo */}
      <div className="tabular-nums" style={{ display: "flex", alignItems: "center", gap: 6, color: "#666", fontSize: 11 }}>
        {task.date ? (
          <>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ opacity: 0.6 }}>
              <rect x="3" y="4" width="18" height="18" rx="2" ry="2" />
              <line x1="16" y1="2" x2="16" y2="6" />
              <line x1="8" y1="2" x2="8" y2="6" />
              <line x1="3" y1="10" x2="21" y2="10" />
            </svg>
            <span style={{ color: "#aaa" }}>{task.date}</span>
          </>
        ) : (
          <span style={{ color: "#444" }}>—</span>
        )}
      </div>

      {/* Estimativa & Timer */}
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        {task.estTime ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 4, flex: 1, minWidth: 0 }}>
            <div className="tabular-nums" style={{ display: "flex", justifyContent: "space-between", fontSize: 10, color: "#555" }}>
              <span>{task.estTime}</span>
              <span>{task.progress}%</span>
            </div>
            <ProgressBar progress={task.progress} state={task.timerState} />
          </div>
        ) : (
          <div style={{ flex: 1 }} />
        )}
        <TimerButton taskId={task.id} state={task.timerState} value={task.timerValue} timerSeconds={task.timerSeconds} />
      </div>

      {/* Comentários / Anexos */}
      <div className="tabular-nums" style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
        {task.attachments != null && task.attachments > 0 ? (
          <div style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11, color: "#666" }} title="Anexos">
            <svg width="11" height="11" viewBox="0 0 16 16" fill="none">
              <path d="M13 7L8 12C6.5 13.5 4.5 13.5 3 12C1.5 10.5 1.5 8.5 3 7L8 2C9 1 10.5 1 11.5 2C12.5 3 12.5 4.5 11.5 5.5L7 10C6.5 10.5 5.5 10.5 5 10C4.5 9.5 4.5 8.5 5 8L9 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
            </svg>
            <span>{task.attachments}</span>
          </div>
        ) : null}
        {task.comments != null && task.comments > 0 ? (
          <div style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11, color: "#666" }} title="Comentários">
            <svg width="11" height="11" viewBox="0 0 16 16" fill="none">
              <path d="M14 9.5C14 10.33 13.33 11 12.5 11H5L2 14V3.5C2 2.67 2.67 2 3.5 2H12.5C13.33 2 14 2.67 14 3.5V9.5Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"/>
            </svg>
            <span>{task.comments}</span>
          </div>
        ) : null}
      </div>

      {/* Excluir */}
      <div style={{ display: "flex", justifyContent: "flex-end" }}>
        <button
          type="button"
          onClick={() => onDeleteClick(task)}
          aria-label="Excluir tarefa"
          style={{
            background: "transparent",
            border: "none",
            cursor: "pointer",
            padding: 6,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            opacity: hovered || isTouch ? 0.8 : 0,
            transition: "opacity 0.15s"
          }}
          title="Excluir Tarefa"
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
            <path d="M2 4h12M5 4V2.5A1.5 1.5 0 016.5 1h3A1.5 1.5 0 0111 2.5V4M6 7v5M10 7v5M3 4l.9 9a1.5 1.5 0 001.5 1.35h5.2A1.5 1.5 0 0012.1 13L13 4" stroke="#ef4444" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
          </svg>
        </button>
      </div>
    </div>
  );
}

// ─── Main Project List Component ───────────────────────────────────────────────

export function ProjectList() {
  const { activeProject } = useContext(AppContext);
  const { token } = useAuth();
  const { isMobile, isTouch } = useViewport();

  const [columns, setColumns] = useState<Column[]>([]);
  const [loadingBoard, setLoadingBoard] = useState(false);
  const [boardError, setBoardError] = useState<string | null>(null);
  const [collapsedColumns, setCollapsedColumns] = useState<Record<string, boolean>>({});

  const [selectedTask, setSelectedTask] = useState<{ task: Task; colId: string } | null>(null);
  const [taskToDelete, setTaskToDelete] = useState<Task | null>(null);
  const [deleteTaskPassword, setDeleteTaskPassword] = useState("");
  const [deleteTaskError, setDeleteTaskError] = useState<string | null>(null);
  const [showRename, setShowRename] = useState<Column | null>(null);

  const [quickAddColumnId, setQuickAddColumnId] = useState<string | null>(null);
  const [quickTitle, setQuickTitle] = useState("");

  const quickInputRef = useRef<HTMLInputElement>(null);
  const cancelQuickAddRef = useRef(false);

  const mapColumnsPayload = useCallback((cols: any[]): Column[] => {
    return cols.map((c: any) => ({
      id: c.id,
      title: c.title,
      tasks: (c.tasks || []).map((t: any) => ({
        id: t.id,
        title: t.title,
        tags: (t.tags || []).map((tag: any) => ({ label: tag.label, color: tag.color })),
        date: t.dueDate ? new Date(t.dueDate).toLocaleDateString('pt-BR', { day: '2-digit', month: 'short' }) : undefined,
        assignees: t.assignees,
        comments: t._count?.comments ?? t.commentsCount ?? t.comments ?? 0,
        attachments: t._count?.attachments ?? t.attachmentsCount ?? t.attachments ?? 0,
        timerState: "idle",
        timerValue: "00:00",
        progress: 0,
        estTime: t.estimatedHours ? `${t.estimatedHours}h` : "",
        coverImage: t.coverImageUrl
      }))
    }));
  }, []);

  const loadBoard = useCallback(() => {
    if (!activeProject) return;
    setLoadingBoard(true);
    setBoardError(null);
    fetch(`${API}/api/projects/${activeProject.id}/board`, {
      headers: { Authorization: `Bearer ${token}` }
    })
      .then(r => {
        if (!r.ok) throw new Error("Erro ao carregar tarefas");
        return r.json();
      })
      .then(data => {
        if (data.columns) {
          setColumns(mapColumnsPayload(data.columns));
        }
      })
      .catch(err => {
        console.error("Error loading board:", err);
        setBoardError("Não foi possível carregar a lista de tarefas.");
      })
      .finally(() => {
        setLoadingBoard(false);
      });
  }, [activeProject, token, mapColumnsPayload]);

  useEffect(() => {
    loadBoard();
  }, [loadBoard]);

  useEffect(() => {
    if (quickAddColumnId) {
      setTimeout(() => quickInputRef.current?.focus(), 30);
    }
  }, [quickAddColumnId]);

  const toggleCollapse = (colId: string) => {
    setCollapsedColumns(prev => ({
      ...prev,
      [colId]: !prev[colId]
    }));
  };

  const onTaskClick = (task: Task) => {
    const colId = columns.find(c => c.tasks.some(t => t.id === task.id))?.id ?? "untitled";
    setSelectedTask({ task, colId });
  };

  const onDeleteClick = (task: Task) => {
    setTaskToDelete(task);
  };

  const handleTaskCreated = useCallback((task: Task, colId: string) => {
    setColumns(prev => prev.map(col =>
      col.id === colId
        ? { ...col, tasks: [...col.tasks, task] }
        : col
    ));
    
    // Silent background reload to sync with server ids and comments/attachments
    if (activeProject) {
      fetch(`${API}/api/projects/${activeProject.id}/board`, {
        headers: { Authorization: `Bearer ${token}` }
      })
        .then(r => r.json())
        .then(data => {
          if (data.columns) {
            setColumns(mapColumnsPayload(data.columns));
          }
        })
        .catch(() => {});
    }
  }, [activeProject, token, mapColumnsPayload]);

  const handleQuickSave = async (colId: string) => {
    const title = quickTitle.trim();
    setQuickAddColumnId(null);
    setQuickTitle("");
    if (!title || !activeProject) return;
    
    try {
      const res = await fetch(`${API}/api/projects/${activeProject.id}/tasks`, {
        method: "POST", 
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ columnId: colId, title, priority: "normal" })
      });
      const data = await res.json();
      if (data.task) {
        handleTaskCreated({
          id: data.task.id,
          title,
          tags: [],
          assignees: 0,
          timerState: "idle",
          timerValue: "00:00",
          progress: 0,
          estTime: ""
        }, colId);
      }
    } catch (err) {
      console.error(err);
    }
  };

  const handleRenameConfirm = async (newTitle: string) => {
    if (!showRename || !activeProject) return;
    const colId = showRename.id;
    setShowRename(null);
    
    try {
      await fetch(`${API}/api/projects/${activeProject.id}/columns/${colId}`, {
        method: "PUT", 
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ title: newTitle })
      });
      loadBoard();
    } catch (err) {
      console.error(err);
    }
  };

  const handleMoveTask = async (taskId: string, targetColId: string) => {
    // Find the source column
    const sourceCol = columns.find(c => c.tasks.some(t => t.id === taskId));
    if (!sourceCol || sourceCol.id === targetColId) return;

    const task = sourceCol.tasks.find(t => t.id === taskId);
    if (!task) return;

    // Optimistic state update
    setColumns(prev => prev.map(col => {
      if (col.id === sourceCol.id) {
        return { ...col, tasks: col.tasks.filter(t => t.id !== taskId) };
      }
      if (col.id === targetColId) {
        return { ...col, tasks: [...col.tasks, task] };
      }
      return col;
    }));

    if (activeProject) {
      try {
        await fetch(`${API}/api/projects/${activeProject.id}/tasks/${taskId}/move`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({ targetColumnId: targetColId, targetIndex: 0 })
        });
      } catch (e) {
        console.error("Error moving task:", e);
        loadBoard(); // Rollback on error
      }
    }
  };

  const handleConfirmDeleteTask = async () => {
    if (deleteTaskPassword.trim() !== "1234") {
      setDeleteTaskError("Senha incorreta! Digite 1234 para autorizar.");
      return;
    }
    if (!activeProject || !taskToDelete) return;
    try {
      await fetch(`${API}/api/projects/${activeProject.id}/tasks/${taskToDelete.id}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` }
      });
      setTaskToDelete(null);
      setDeleteTaskPassword("");
      setDeleteTaskError(null);
      loadBoard();
    } catch (err) {
      console.error(err);
    }
  };

  return (
    <div
      className="ios-scroll-y"
      style={{
        padding: isMobile ? "12px calc(12px + var(--sar)) 28px calc(12px + var(--sal))" : "18px 20px",
        background: "#111111",
        display: "flex",
        flexDirection: "column",
        gap: 14,
        boxSizing: "border-box",
      }}
    >
      {boardError && (
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 10, padding: "12px 14px", borderRadius: 10, background: "rgba(239,68,68,0.1)", border: "1px solid rgba(239,68,68,0.25)", color: "#fca5a5", fontSize: 13, flexShrink: 0 }}>
          <span>{boardError}</span>
          <button type="button" className="ios-tap" onClick={loadBoard} style={{ minHeight: 36, padding: "6px 12px", borderRadius: 8, background: "rgba(239,68,68,0.18)", border: "none", color: "#fff", fontSize: 12, fontWeight: 600, cursor: "pointer", display: "inline-flex", alignItems: "center", gap: 6 }}>
            <RefreshCw size={13} /> Tentar novamente
          </button>
        </div>
      )}

      {loadingBoard && columns.length === 0 ? (
        isMobile ? <ListItemSkeleton rows={5} /> : <TableRowSkeleton rows={6} columns={5} withAvatar />
      ) : columns.length === 0 ? (
        <div style={{ color: "#888", fontSize: 14, margin: "auto" }}>Nenhuma etapa neste projeto.</div>
      ) : (
        columns.map(col => {
          const isCollapsed = collapsedColumns[col.id];
          return (
            <div
              key={col.id}
              style={{
                flexShrink: 0,
                background: "#1A1A1E",
                border: "1px solid rgba(255,255,255,0.04)",
                borderRadius: 12,
                overflow: "hidden",
                boxShadow: "0 4px 18px rgba(0,0,0,0.2)"
              }}
            >
              {/* Collapsible Stage Header */}
              <div
                onClick={() => toggleCollapse(col.id)}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  padding: isMobile ? "10px 12px" : "14px 20px",
                  minHeight: isMobile ? 48 : undefined,
                  cursor: "pointer",
                  background: "rgba(255,255,255,0.01)",
                  userSelect: "none"
                }}
              >
                <div style={{
                  width: 22,
                  height: 22,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  color: "#777",
                  flexShrink: 0,
                  transform: isCollapsed ? "rotate(-90deg)" : "rotate(0deg)",
                  transition: "transform 0.2s"
                }}>
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="6 9 12 15 18 9"/>
                  </svg>
                </div>

                <span style={{ fontSize: 13, fontWeight: 600, color: "#d8d8dc", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>{col.title}</span>

                <span className="tabular-nums" style={{
                  marginLeft: 4,
                  fontSize: 10.5,
                  fontWeight: 600,
                  color: "#a78bfa",
                  background: "rgba(124,90,194,0.1)",
                  border: "1px solid rgba(124,90,194,0.18)",
                  borderRadius: 10,
                  padding: "2px 8px",
                  flexShrink: 0,
                }}>
                  {col.tasks.length} {col.tasks.length === 1 ? "Tarefa" : "Tarefas"}
                </span>

                <div style={{ flex: 1 }} />

                <div style={{ display: "flex", gap: 6, flexShrink: 0 }} onClick={e => e.stopPropagation()}>
                  <button
                    type="button"
                    className="ios-tap"
                    onClick={() => {
                      if (isCollapsed) toggleCollapse(col.id);
                      setQuickAddColumnId(col.id);
                    }}
                    aria-label={`Criar nova tarefa em ${col.title}`}
                    style={{ background: isMobile ? "rgba(255,255,255,0.04)" : "transparent", border: isMobile ? "1px solid rgba(255,255,255,0.08)" : "none", borderRadius: 8, color: isMobile ? "#ccc" : "#666", cursor: "pointer", fontSize: 18, width: isMobile ? 38 : 28, height: isMobile ? 38 : 28, display: "flex", alignItems: "center", justifyContent: "center", transition: "color 0.15s" }}
                    onMouseEnter={e => { if (!isMobile) e.currentTarget.style.color = "#aaa"; }}
                    onMouseLeave={e => { if (!isMobile) e.currentTarget.style.color = "#666"; }}
                    title="Criar Nova Tarefa"
                  >+</button>
                  <button
                    type="button"
                    className="ios-tap"
                    onClick={() => setShowRename(col)}
                    aria-label={`Renomear etapa ${col.title}`}
                    style={{ background: isMobile ? "rgba(255,255,255,0.04)" : "transparent", border: isMobile ? "1px solid rgba(255,255,255,0.08)" : "none", borderRadius: 8, color: isMobile ? "#ccc" : "#666", cursor: "pointer", letterSpacing: 1, fontSize: 13, width: isMobile ? 38 : 28, height: isMobile ? 38 : 28, display: "flex", alignItems: "center", justifyContent: "center", transition: "color 0.15s" }}
                    onMouseEnter={e => { if (!isMobile) e.currentTarget.style.color = "#aaa"; }}
                    onMouseLeave={e => { if (!isMobile) e.currentTarget.style.color = "#666"; }}
                    title="Renomear Etapa"
                  >···</button>
                </div>
              </div>

              {/* Stage Task Table — GPU-friendly CSS Grid collapse */}
              <MotionCollapse open={!isCollapsed}>
                <div style={{ padding: isMobile ? "0 10px 12px" : "0 20px 16px" }}>
                  {col.tasks.length === 0 && quickAddColumnId !== col.id ? (
                    <div style={{ padding: "16px 0", color: "#666", fontSize: 12, textAlign: "center" }}>
                      Nenhuma tarefa nesta etapa. Toque em "+" para criar.
                    </div>
                  ) : (
                    <div style={{ overflowX: isMobile ? "visible" : "auto", WebkitOverflowScrolling: "touch" }}>
                      <div style={{ display: "flex", flexDirection: "column", minWidth: isMobile ? undefined : 740 }}>
                        {col.tasks.length > 0 && !isMobile && (
                          <div style={{
                            display: "grid",
                            gridTemplateColumns: "2.8fr 1.1fr 1fr 1.2fr 0.7fr 0.4fr",
                            gap: 12,
                            padding: "10px 10px 8px",
                            borderBottom: "1px solid rgba(255,255,255,0.03)",
                            fontSize: 10,
                            fontWeight: 600,
                            color: "#555",
                            textTransform: "uppercase",
                            letterSpacing: "0.05em"
                          }}>
                            <div>Tarefa</div>
                            <div>Responsáveis</div>
                            <div>Prazo</div>
                            <div>Estimativa & Timer</div>
                            <div>Mídias</div>
                            <div style={{ textAlign: "right" }}>Ações</div>
                          </div>
                        )}

                        {col.tasks.map(task => (
                          <TaskRow
                            key={task.id}
                            task={task}
                            colId={col.id}
                            columns={columns}
                            isMobile={isMobile}
                            isTouch={isTouch}
                            onTaskClick={onTaskClick}
                            onDeleteClick={onDeleteClick}
                            onMoveTask={handleMoveTask}
                          />
                        ))}

                        {/* Quick Add Input Row */}
                        <ConditionalAction show={quickAddColumnId === col.id} actionKey={`list-quick-add-${col.id}`} style={{ width: "100%" }}>
                          <div style={{
                            width: "100%",
                            boxSizing: "border-box",
                            display: "flex",
                            flexDirection: isMobile ? "column" : "row",
                            gap: isMobile ? 10 : 12,
                            alignItems: isMobile ? "stretch" : "center",
                            padding: "10px 12px",
                            background: "#2C2C2E",
                            border: "1.5px solid rgba(124,90,194,0.4)",
                            borderRadius: 10,
                            marginTop: 8,
                            boxShadow: "0 0 0 3px rgba(124,90,194,0.08)"
                          }}>
                            <input
                              ref={quickInputRef}
                              value={quickTitle}
                              onChange={e => setQuickTitle(e.target.value)}
                              onKeyDown={e => {
                                if (e.key === "Enter") handleQuickSave(col.id);
                                if (e.key === "Escape") { cancelQuickAddRef.current = true; setQuickAddColumnId(null); setQuickTitle(""); }
                              }}
                              onBlur={() => {
                                if (cancelQuickAddRef.current) {
                                  cancelQuickAddRef.current = false;
                                  return;
                                }
                                if (isMobile) return;
                                if (!quickTitle.trim()) { setQuickAddColumnId(null); setQuickTitle(""); }
                                else handleQuickSave(col.id);
                              }}
                              placeholder="Nome da tarefa..."
                              style={{
                                flex: 1,
                                minWidth: 0,
                                background: "transparent",
                                border: "none",
                                outline: "none",
                                color: "#dfdfdf",
                                fontSize: isMobile ? 16 : 13,
                                fontWeight: 500,
                                fontFamily: "inherit",
                                minHeight: isMobile ? 36 : undefined,
                              }}
                            />
                            <div style={{ display: "flex", gap: 8, alignItems: "center", justifyContent: isMobile ? "flex-end" : "flex-start" }}>
                              <button
                                type="button"
                                className="btn-tactile"
                                onPointerDown={() => { cancelQuickAddRef.current = true; }}
                                onClick={() => { setQuickAddColumnId(null); setQuickTitle(""); cancelQuickAddRef.current = false; }}
                                style={{ minHeight: isMobile ? 40 : 28, padding: isMobile ? "6px 14px" : "4px 10px", borderRadius: 7, background: "transparent", border: "1px solid rgba(255,255,255,0.12)", color: "#aaa", fontSize: 12, cursor: "pointer", fontFamily: "inherit" }}
                              >Cancelar</button>
                              <button
                                type="button"
                                className="btn-tactile"
                                onPointerDown={() => { cancelQuickAddRef.current = true; }}
                                onClick={() => { cancelQuickAddRef.current = false; handleQuickSave(col.id); }}
                                style={{ minHeight: isMobile ? 40 : 28, padding: isMobile ? "6px 16px" : "4px 12px", borderRadius: 7, background: "linear-gradient(135deg,#7C5AC2,#6044a8)", border: "none", color: "#fff", fontSize: 12, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}
                              >Criar</button>
                              {!isMobile && <span style={{ fontSize: 10, color: "#555", marginLeft: 4 }}>Enter para salvar</span>}
                            </div>
                          </div>
                        </ConditionalAction>
                      </div>
                    </div>
                  )}
                </div>
              </MotionCollapse>
            </div>
          );
        })
      )}

      {/* Task Edit Modal — AnimatePresence */}
      <AnimatePresence>
      {selectedTask && (
        <TaskModal
          key="project-list-task-modal"
          task={selectedTask.task}
          colId={selectedTask.colId}
          onClose={() => setSelectedTask(null)}
          onSave={loadBoard}
        />
      )}
      </AnimatePresence>

      {/* Stage Rename Modal — AnimatePresence */}
      <AnimatePresence>
      {showRename && (
        <RenameColumnModal
          key="project-list-rename-modal"
          colTitle={showRename.title}
          onConfirm={handleRenameConfirm}
          onClose={() => setShowRename(null)}
        />
      )}
      </AnimatePresence>

      {/* Task Delete Confirmation Sheet */}
      <ResponsiveSheet
        open={Boolean(taskToDelete)}
        onClose={() => { setTaskToDelete(null); setDeleteTaskPassword(""); setDeleteTaskError(null); }}
        title="Excluir Tarefa"
        layer="confirm"
        desktopWidth={390}
        footer={
          <>
            <button
              type="button"
              className="btn-tactile"
              onClick={() => { setTaskToDelete(null); setDeleteTaskPassword(""); setDeleteTaskError(null); }}
              style={{ flex: isMobile ? 1 : undefined, minHeight: 44, padding: "10px 16px", borderRadius: 9, background: "rgba(255,255,255,0.06)", border: "1px solid rgba(255,255,255,0.1)", color: "#ccc", fontSize: 13, cursor: "pointer", fontWeight: 500, fontFamily: "inherit" }}
            >
              Cancelar
            </button>
            <MotionButton
              status={deleteTaskError ? "error" : "idle"}
              onClick={handleConfirmDeleteTask}
              style={{ flex: isMobile ? 1.3 : undefined, minHeight: 44, padding: "10px 18px", borderRadius: 9, background: "#ef4444", border: "none", color: "#fff", fontSize: 13, cursor: "pointer", fontWeight: 600, fontFamily: "inherit" }}
            >
              Sim, Excluir
            </MotionButton>
          </>
        }
      >
        <p style={{ margin: "0 0 16px 0", fontSize: 13, color: "#aaa", lineHeight: 1.5 }}>
          Tem certeza que deseja excluir permanentemente esta tarefa? Essa ação não pode ser desfeita e todos os dados serão perdidos.
        </p>
        <div>
          <label style={{ display: "block", fontSize: 12, fontWeight: 600, color: "#ccc", marginBottom: 6 }}>
            Digite a senha para autorizar (Senha: 1234):
          </label>
          <input
            type="password"
            inputMode="numeric"
            autoFocus={!isMobile}
            placeholder="Digite a senha (1234)"
            value={deleteTaskPassword}
            onChange={(e) => {
              setDeleteTaskPassword(e.target.value);
              if (deleteTaskError) setDeleteTaskError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                handleConfirmDeleteTask();
              }
            }}
            style={{
              width: "100%",
              boxSizing: "border-box",
              padding: "10px 12px",
              minHeight: 44,
              borderRadius: 8,
              background: "#18181b",
              border: `1px solid ${deleteTaskError ? "#ef4444" : "rgba(255,255,255,0.15)"}`,
              color: "#fafafa",
              fontSize: isMobile ? 16 : 13,
              outline: "none",
            }}
          />
          {deleteTaskError && (
            <span style={{ display: "block", fontSize: 12, color: "#ef4444", fontWeight: 600, marginTop: 6 }}>
              {deleteTaskError}
            </span>
          )}
        </div>
      </ResponsiveSheet>
    </div>
  );
}
