import { useState, useEffect, useContext, useRef } from "react";
import { createPortal } from "react-dom";
import { AppContext, FaceAvatar, TAG_STYLES, Task, TagColor } from "../TeltechLedger";
import { useAuth } from "../lib/auth-context";
import { useViewport } from "../hooks/use-mobile";
import { ArrowDown, Flag, ArrowUp, AlertTriangle, X, Paperclip, Check, Plus, Send } from "lucide-react";
import { motion, AnimatePresence } from "framer-motion";
import { backdropVariants, modalVariants, bottomSheetVariants, dropdownVariants, MOTION_SPRING } from "../lib/motion";
import { MotionButton, TabTransition } from "./motion";
import { SkeletonCrossfade, ModalDetailSkeleton } from "./skeletons";
import { ResponsiveSheet } from "./mobile/ResponsiveSheet";

const API = import.meta.env.VITE_API_URL !== undefined && import.meta.env.VITE_API_URL !== ""
  ? import.meta.env.VITE_API_URL
  : (import.meta.env.DEV ? "http://localhost:5000" : "");

const PRIORITY_MAP: Record<string, { idx: number; label: string; color: string; icon: React.ComponentType<{ size?: number; className?: string }> }> = {
  low: { idx: 0, label: "Baixa", color: "#22c55e", icon: ArrowDown },
  normal: { idx: 1, label: "Normal", color: "#3B82F6", icon: Flag },
  high: { idx: 2, label: "Alta", color: "#f59e0b", icon: ArrowUp },
  urgent: { idx: 3, label: "Urgente", color: "#ef4444", icon: AlertTriangle }
};
const PRIORITY_ORDER = ["low", "normal", "high", "urgent"];

function ModalAvatar({ index, size=24, url }: { index?:number; size?:number; url?:string|null }) {
  if (url) {
    return <img src={url} alt="" style={{ width:size, height:size, borderRadius:"50%", objectFit:"cover", border:"2px solid #1e1e22", flexShrink:0 }} />;
  }
  return (
    <div style={{ width:size, height:size, borderRadius:"50%", flexShrink:0, overflow:"hidden", border:"2px solid #1e1e22" }}>
      <FaceAvatar index={index || 0} size={size}/>
    </div>
  );
}

function safeParseMeta(raw?: string | null): { target?: string; new?: string } | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// ─── Custom Date Picker ───────────────────────────────────────────────────────
function CustomDatePicker({ value, onChange, isMobile }: { value: string; onChange: (v: string)=>void; isMobile: boolean }) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const d = value ? new Date(value + "T00:00:00") : new Date();
  const [month, setMonth] = useState(new Date(d.getFullYear(), d.getMonth(), 1));

  useEffect(() => {
    if (!open || isMobile) return;
    const onDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open, isMobile]);

  const daysInMonth = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const firstDay = month.getDay();
  const days: (number | null)[] = (Array.from({ length: firstDay }, () => null) as (number | null)[]).concat(Array.from({ length: daysInMonth }, (_, i) => i + 1));
  const monthNames = ["Janeiro","Fevereiro","Março","Abril","Maio","Junho","Julho","Agosto","Setembro","Outubro","Novembro","Dezembro"];

  const handleDayClick = (day: number) => {
    const newVal = `${month.getFullYear()}-${String(month.getMonth() + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    onChange(newVal);
    setOpen(false);
  };

  const calendarGrid = (
    <div>
      <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:12 }}>
        <button type="button" className="ios-tap" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))} style={{ background:"rgba(255,255,255,0.04)", border:"1px solid rgba(255,255,255,0.08)", borderRadius:8, color:"#ccc", cursor:"pointer", minWidth: isMobile ? 40 : 28, minHeight: isMobile ? 40 : 28, display:"inline-flex", alignItems:"center", justifyContent:"center" }} aria-label="Mês anterior">&lt;</button>
        <span style={{ fontSize: isMobile ? 14 : 13, fontWeight:600, color:"#eee" }}>{monthNames[month.getMonth()]} {month.getFullYear()}</span>
        <button type="button" className="ios-tap" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))} style={{ background:"rgba(255,255,255,0.04)", border:"1px solid rgba(255,255,255,0.08)", borderRadius:8, color:"#ccc", cursor:"pointer", minWidth: isMobile ? 40 : 28, minHeight: isMobile ? 40 : 28, display:"inline-flex", alignItems:"center", justifyContent:"center" }} aria-label="Próximo mês">&gt;</button>
      </div>
      <div style={{ display:"grid", gridTemplateColumns:"repeat(7, 1fr)", gap:4, textAlign:"center", marginBottom:8 }}>
        {["D","S","T","Q","Q","S","S"].map((dayLbl,i) => <div key={i} style={{ fontSize:11, color:"#777", fontWeight:600 }}>{dayLbl}</div>)}
      </div>
      <div style={{ display:"grid", gridTemplateColumns:"repeat(7, 1fr)", gap:4, textAlign:"center" }}>
        {days.map((day, i) => {
          if (!day) return <div key={i} />;
          const isSelected = value === `${month.getFullYear()}-${String(month.getMonth() + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
          return (
            <button
              type="button"
              className="ios-tap tabular-nums"
              key={i} onClick={() => handleDayClick(day)}
              style={{ fontSize: isMobile ? 14 : 12, minHeight: isMobile ? 40 : 30, cursor:"pointer", borderRadius:8, border:"none", background: isSelected ? "#7C5AC2" : "transparent", color: isSelected ? "#fff" : "#ccc", fontWeight: isSelected ? 600 : 400, display:"flex", alignItems:"center", justifyContent:"center" }}
              onMouseEnter={e => { if(!isSelected && !isMobile) e.currentTarget.style.background="rgba(255,255,255,0.1)"; }}
              onMouseLeave={e => { if(!isSelected && !isMobile) e.currentTarget.style.background="transparent"; }}
            >
              {day}
            </button>
          );
        })}
      </div>
      <div style={{ display:"flex", justifyContent:"space-between", marginTop:14, paddingTop:12, borderTop:"1px solid rgba(255,255,255,0.06)" }}>
        <button type="button" className="ios-tap" onClick={() => { onChange(""); setOpen(false); }} style={{ fontSize:13, color:"#999", background:"transparent", border:"none", cursor:"pointer", minHeight: isMobile ? 40 : 28, padding:"0 8px" }}>Limpar</button>
        <button type="button" className="ios-tap" onClick={() => { const today = new Date(); onChange(`${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`); setOpen(false); }} style={{ fontSize:13, color:"#a78bfa", background:"transparent", border:"none", cursor:"pointer", fontWeight:600, minHeight: isMobile ? 40 : 28, padding:"0 8px" }}>Hoje</button>
      </div>
    </div>
  );

  return (
    <div ref={wrapRef} style={{ position: "relative" }}>
      <button
        type="button"
        className="ios-tap tabular-nums"
        onClick={() => setOpen(!open)}
        style={{ width:"100%", minHeight: isMobile ? 44 : 38, padding:"10px 12px", background:"rgba(255,255,255,0.04)", border:"1px solid rgba(255,255,255,0.08)", borderRadius:8, color: value ? "#ccc" : "#666", fontSize: isMobile ? 15 : 13, cursor:"pointer", boxSizing:"border-box", display:"flex", justifyContent:"space-between", alignItems:"center", fontFamily:"inherit" }}
      >
        <span>{value ? `${value.split('-')[2]}/${value.split('-')[1]}/${value.split('-')[0]}` : "dd/mm/aaaa"}</span>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect><line x1="16" y1="2" x2="16" y2="6"></line><line x1="8" y1="2" x2="8" y2="6"></line><line x1="3" y1="10" x2="21" y2="10"></line></svg>
      </button>

      {isMobile ? (
        <ResponsiveSheet open={open} onClose={() => setOpen(false)} title="Prazo de Entrega" layer="nested">
          {calendarGrid}
        </ResponsiveSheet>
      ) : open && (
        <div style={{ position:"absolute", top:"100%", left:0, marginTop:8, zIndex:20, background:"#25252b", border:"1px solid rgba(255,255,255,0.1)", borderRadius:12, padding:16, width: 252, boxShadow:"0 12px 40px rgba(0,0,0,0.6)" }}>
          {calendarGrid}
        </div>
      )}
    </div>
  );
}

export interface TaskModalProps { task: Task; colId: string; projectId?: string; onClose: () => void; onSave: () => void; }

export function TaskModal({ task: initialTask, colId: initialColId, projectId: propProjectId, onClose, onSave }: TaskModalProps) {
  const { activeProject } = useContext(AppContext);
  const { token, user } = useAuth();
  const { isMobile } = useViewport();
  const effectiveProjectId = propProjectId || activeProject?.id;
  const colDropRef = useRef<HTMLDivElement>(null);
  const assigneesDropRef = useRef<HTMLDivElement>(null);
  const tagsDropRef = useRef<HTMLDivElement>(null);
  
  // State UI
  const [activeTab, setActiveTab] = useState<"descricao"|"comentarios"|"atividades">("descricao");
  const [hoverClose, setHoverClose] = useState(false);
  const [showAssigneesDrop, setShowAssigneesDrop] = useState(false);
  const [showTagsDrop, setShowTagsDrop] = useState(false);
  const [showColDrop, setShowColDrop] = useState(false);
  const [creatingTag, setCreatingTag] = useState(false);
  const [newTagLabel, setNewTagLabel] = useState("");
  const [newTagColor, setNewTagColor] = useState<TagColor>("gray");
  
  // Data State
  const [loading, setLoading] = useState(true);
  const [fullTask, setFullTask] = useState<any>(null);
  const [columns, setColumns] = useState<any[]>([]);
  const [workspaceMembers, setWorkspaceMembers] = useState<any[]>([]);
  const [projectTags, setProjectTags] = useState<any[]>([]);
  const [comments, setComments] = useState<any[]>([]);
  const [activities, setActivities] = useState<any[]>([]);
  
  // Editable Fields
  const [title, setTitle] = useState(initialTask.title);
  const [description, setDescription] = useState("");
  const [priority, setPriority] = useState<string>("normal");
  const [colId, setColId] = useState(initialColId);
  const [dueDate, setDueDate] = useState("");
  const [estimatedHours, setEstimatedHours] = useState("");
  const [newSubtask, setNewSubtask] = useState("");
  const [newComment, setNewComment] = useState("");
  const [newCommentMedia, setNewCommentMedia] = useState("");
  const [showMediaInput, setShowMediaInput] = useState(false);
  const [attachments, setAttachments] = useState<any[]>([]);
  const [uploadingAttachment, setUploadingAttachment] = useState(false);
  const [uploadingCover, setUploadingCover] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deletePassword, setDeletePassword] = useState("");
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const ACTION_MAP: Record<string, string> = {
    "added_comment": "adicionou um comentário",
    "moveu esta tarefa para": "moveu esta tarefa para",
    "alterou o título": "alterou o título",
    "atualizou a descrição": "atualizou a descrição",
    "alterou a prioridade": "alterou a prioridade",
    "atualizou a estimativa de horas": "atualizou a estimativa de horas"
  };

  const initialLoadDone = useRef(false);

  // Outside-dismiss for desktop popovers
  useEffect(() => {
    if (isMobile) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (showColDrop && colDropRef.current && !colDropRef.current.contains(target)) setShowColDrop(false);
      if (showAssigneesDrop && assigneesDropRef.current && !assigneesDropRef.current.contains(target)) setShowAssigneesDrop(false);
      if (showTagsDrop && tagsDropRef.current && !tagsDropRef.current.contains(target)) setShowTagsDrop(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [isMobile, showColDrop, showAssigneesDrop, showTagsDrop]);

  const loadData = async () => {
    if (!effectiveProjectId || !initialTask.id) {
      setLoading(false);
      return;
    }
    try {
      const [taskRes, membersRes, tagsRes, commentsRes, actsRes, attRes] = await Promise.all([
        fetch(`${API}/api/projects/${effectiveProjectId}/tasks/${initialTask.id}`, { headers: { Authorization: `Bearer ${token}` } }),
        fetch(`${API}/api/projects/${effectiveProjectId}/members`, { headers: { Authorization: `Bearer ${token}` } }),
        fetch(`${API}/api/projects/${effectiveProjectId}/tags`, { headers: { Authorization: `Bearer ${token}` } }),
        fetch(`${API}/api/tasks/${initialTask.id}/comments`, { headers: { Authorization: `Bearer ${token}` } }),
        fetch(`${API}/api/tasks/${initialTask.id}/activities`, { headers: { Authorization: `Bearer ${token}` } }),
        fetch(`${API}/api/tasks/${initialTask.id}/attachments`, { headers: { Authorization: `Bearer ${token}` } }),
      ]);
      const [taskData, membersData, tagsData, commentsData, actsData, attData] = await Promise.all([
        taskRes.json(),
        membersRes.json(),
        tagsRes.json(),
        commentsRes.json(),
        actsRes.json(),
        attRes.json(),
      ]);

      setFullTask(taskData);
      setColumns(taskData.columns || []);
      setWorkspaceMembers(membersData.members || []);
      setProjectTags(tagsData.tags || []);
      setComments(commentsData.comments || []);
      setActivities(actsData.activities || []);
      setAttachments(attData?.attachments || []);

      if (taskData?.task) {
        setTitle(taskData.task.title);
        setDescription(taskData.task.description || "");
        setPriority(taskData.task.priority || "normal");
        setColId(taskData.task.columnId);
        setDueDate(taskData.task.dueDate ? new Date(taskData.task.dueDate).toISOString().split('T')[0] : "");
        setEstimatedHours(taskData.task.estimatedHours?.toString() || "");
      }
    } catch (err) {
      console.error(err);
    } finally {
      setLoading(false);
      setTimeout(() => { initialLoadDone.current = true; }, 500); // allow states to settle
    }
  };

  useEffect(() => { loadData(); }, [effectiveProjectId, initialTask.id]);

  // Patch Task Function
  const patchTask = async (updates: any) => {
    if (!effectiveProjectId || !initialLoadDone.current) return;
    try {
      await fetch(`${API}/api/projects/${effectiveProjectId}/tasks/${initialTask.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify(updates)
      });
      onSave(); // notify board
      // Refetch activities to show new logs
      const actsRes = await fetch(`${API}/api/tasks/${initialTask.id}/activities`, { headers: { Authorization: `Bearer ${token}` } });
      const actsData = await actsRes.json();
      setActivities(actsData.activities || []);
    } catch (err) {
      console.error("Error patching task", err);
    }
  };

  // Debounced Save for text inputs
  useEffect(() => {
    if (!initialLoadDone.current) return;
    const timer = setTimeout(() => {
      patchTask({
        title, 
        description,
        estimatedHours: estimatedHours ? parseInt(estimatedHours, 10) : null
      });
    }, 1000);
    return () => clearTimeout(timer);
  }, [title, description, estimatedHours]);

  // Immediate Save for exact changes
  const handleImmediateChange = (key: string, val: any) => {
    if (key === "colId") setColId(val);
    if (key === "priority") setPriority(val);
    if (key === "dueDate") setDueDate(val);
    
    if (!initialLoadDone.current) return;
    patchTask({
      [key === "colId" ? "columnId" : key]: key === "dueDate"
        ? (val ? new Date(val + "T12:00:00").toISOString() : null)
        : val
    });
  };

  const handleToggleAssignee = async (userId: string) => {
    if (!effectiveProjectId || !fullTask) return;
    const isAssigned = fullTask.assignees.some((a:any) => a.id === userId);
    try {
      if (isAssigned) {
        await fetch(`${API}/api/projects/${effectiveProjectId}/tasks/${initialTask.id}/assignees/${userId}`, { method: "DELETE", headers: { Authorization: `Bearer ${token}` } });
        setFullTask({ ...fullTask, assignees: fullTask.assignees.filter((a:any)=>a.id !== userId) });
      } else {
        await fetch(`${API}/api/projects/${effectiveProjectId}/tasks/${initialTask.id}/assignees`, {
          method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ userId })
        });
        const member = workspaceMembers.find(m => m.id === userId);
        if (member) setFullTask({ ...fullTask, assignees: [...fullTask.assignees, member] });
      }
    } catch (e) { console.error(e); }
  };

  const handleAddSubtask = async () => {
    if (!newSubtask.trim()) return;
    try {
      const res = await fetch(`${API}/api/tasks/${initialTask.id}/subtasks`, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ title: newSubtask.trim() })
      });
      const data = await res.json();
      if (data.subtask) {
        setFullTask((prev: any) => prev ? { ...prev, subtasks: [...(prev?.subtasks || []), data.subtask] } : prev);
        setNewSubtask("");
      }
    } catch (e) { console.error(e); }
  };

  const handleToggleSubtask = async (stId: string, completed: boolean) => {
    try {
      await fetch(`${API}/api/tasks/${initialTask.id}/subtasks/${stId}`, {
        method: "PATCH", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ completed })
      });
      setFullTask((prev: any) => prev ? {
        ...prev,
        subtasks: prev?.subtasks?.map((st:any) => st.id === stId ? { ...st, completed } : st)
      } : prev);
    } catch (e) { console.error(e); }
  };

  const handleFormat = (type: string) => {
    const textarea = document.getElementById("task-description") as HTMLTextAreaElement;
    if (!textarea) return;
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    const selectedText = description.substring(start, end);
    let formatted = "";
    if (type === "B") formatted = `**${selectedText}**`;
    if (type === "I") formatted = `*${selectedText}*`;
    if (type === "U") formatted = `__${selectedText}__`;
    if (type === "S") formatted = `~~${selectedText}~~`;

    const newDesc = description.substring(0, start) + formatted + description.substring(end);
    setDescription(newDesc);
    setTimeout(() => {
      textarea.focus();
      textarea.setSelectionRange(start + formatted.length, start + formatted.length);
    }, 0);
  };

  const handleUploadAttachment = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadingAttachment(true);
    try {
      const formData = new FormData();
      formData.append("file", file);
      const upRes = await fetch(`${API}/api/upload`, {
        method: "POST", headers: { Authorization: `Bearer ${token}` }, body: formData
      });
      const upData = await upRes.json();
      if (upData.url) {
        const attRes = await fetch(`${API}/api/tasks/${initialTask.id}/attachments`, {
          method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({ fileName: upData.originalName, fileUrl: upData.url, fileType: upData.mimetype })
        });
        const attData = await attRes.json();
        if (attData.attachment) {
          setAttachments([...attachments, attData.attachment]);
        }
      }
    } catch (err) { console.error(err); } finally { setUploadingAttachment(false); }
  };

  const handleUploadCover = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadingCover(true);
    try {
      const formData = new FormData();
      formData.append("file", file);
      const upRes = await fetch(`${API}/api/upload`, {
        method: "POST", headers: { Authorization: `Bearer ${token}` }, body: formData
      });
      const upData = await upRes.json();
      if (upData.url) {
        const coverUrl = `${API}${upData.url}`;
        handleImmediateChange("coverImageUrl", coverUrl);
        setFullTask((prev: any) => prev ? { ...prev, coverImageUrl: coverUrl } : prev);
      }
    } catch (err) { console.error(err); } finally { setUploadingCover(false); }
  };

  const handleToggleTag = async (tagId: string) => {
    if (!effectiveProjectId || !fullTask) return;
    const hasTag = fullTask.tags.some((t:any) => t.id === tagId);
    try {
      if (hasTag) {
        await fetch(`${API}/api/projects/${effectiveProjectId}/tasks/${initialTask.id}/tags/${tagId}`, { method: "DELETE", headers: { Authorization: `Bearer ${token}` } });
        setFullTask({ ...fullTask, tags: fullTask.tags.filter((t:any)=>t.id !== tagId) });
      } else {
        await fetch(`${API}/api/projects/${effectiveProjectId}/tasks/${initialTask.id}/tags`, {
          method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ tagId })
        });
        const tag = projectTags.find(t => t.id === tagId);
        if (tag) setFullTask({ ...fullTask, tags: [...fullTask.tags, tag] });
      }
    } catch (e) { console.error(e); }
  };

  const handleCreateTag = async () => {
    if (!effectiveProjectId || !newTagLabel.trim()) return;
    try {
      const res = await fetch(`${API}/api/projects/${effectiveProjectId}/tags`, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ label: newTagLabel.trim(), color: newTagColor })
      });
      const data = await res.json();
      if (data.tag) {
        setProjectTags(prev => [...prev, data.tag]);
        await handleToggleTag(data.tag.id);
        setCreatingTag(false);
        setNewTagLabel("");
      }
    } catch (e) { console.error(e); }
  };

  const handleAddComment = async () => {
    if ((!newComment.trim() && !newCommentMedia) || !initialTask.id) return;
    try {
      const res = await fetch(`${API}/api/tasks/${initialTask.id}/comments`, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ body: newComment.trim() || "Anexo", attachmentUrl: newCommentMedia })
      });
      const data = await res.json();
      if (data.comment) {
        setNewComment("");
        setNewCommentMedia("");
        setShowMediaInput(false);
        // Optimistic update
        setComments([...comments, {
          ...data.comment,
          user: { id: user?.id, name: user?.name, avatarUrl: user?.avatarUrl },
          likes: 0, dislikes: 0, userVote: null
        }]);
        // Refetch activities
        const actsRes = await fetch(`${API}/api/tasks/${initialTask.id}/activities`, { headers: { Authorization: `Bearer ${token}` } });
        const actsData = await actsRes.json();
        setActivities(actsData.activities || []);
      }
    } catch (e) { console.error(e); }
  };

  const handleVoteComment = async (commentId: string, isLike: boolean) => {
    const comment = comments.find(c => c.id === commentId);
    if (!comment) return;

    let payload: boolean | null = isLike;
    if ((isLike && comment.userVote === "like") || (!isLike && comment.userVote === "dislike")) {
      payload = null; // remove vote
    }

    // Optimistic UI
    setComments(prev => prev.map(c => {
      if (c.id !== commentId) return c;
      let newLikes = c.likes;
      let newDislikes = c.dislikes;
      
      // Remove old vote
      if (c.userVote === "like") newLikes--;
      if (c.userVote === "dislike") newDislikes--;
      
      // Apply new vote
      if (payload === true) newLikes++;
      if (payload === false) newDislikes++;
      
      return { ...c, likes: newLikes, dislikes: newDislikes, userVote: payload === true ? "like" : payload === false ? "dislike" : null };
    }));

    try {
      await fetch(`${API}/api/tasks/${initialTask.id}/comments/${commentId}/like`, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ isLike: payload })
      });
    } catch (e) { console.error(e); }
  };

  const currentColumn = columns.find(c => c.id === colId);

  const handleConfirmDeleteTask = async () => {
    if (deletePassword.trim() !== "1234") {
      setDeleteError("Senha incorreta! Digite 1234 para autorizar.");
      return;
    }
    try {
      await fetch(`${API}/api/projects/${effectiveProjectId}/tasks/${initialTask.id}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      });
      setShowDeleteConfirm(false);
      setDeletePassword("");
      setDeleteError(null);
      onSave();
      onClose();
    } catch (err) {
      console.error(err);
    }
  };

  return createPortal(
    <motion.div
      variants={backdropVariants}
      initial="hidden"
      animate="visible"
      exit="exit"
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}
      style={{
        position: "fixed",
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        background: "rgba(0,0,0,0.65)",
        zIndex: 1110,
        display: "flex",
        alignItems: isMobile ? "stretch" : "center",
        justifyContent: "center",
        padding: isMobile ? 0 : 16,
      }}
    >
      <motion.div
        variants={isMobile ? bottomSheetVariants : modalVariants}
        style={{
          width: isMobile ? "100%" : "min(900px, calc(100vw - 32px))",
          maxWidth: "100vw",
          height: isMobile ? "100%" : undefined,
          maxHeight: isMobile ? "100%" : "88dvh",
          background: "#1a1a1f",
          borderRadius: isMobile ? 0 : 16,
          border: isMobile ? "none" : "1px solid rgba(255,255,255,0.07)",
          boxShadow: "0 32px 80px rgba(0,0,0,0.8)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
        }}
      >

        {/* ── Top bar ── */}
        <div style={{
          flexShrink: 0,
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          padding: isMobile
            ? "calc(env(safe-area-inset-top, 0px) + 10px) calc(14px + var(--sar)) 10px calc(14px + var(--sal))"
            : "14px 18px 12px",
          borderBottom: "1px solid rgba(255,255,255,0.05)"
        }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, flex: 1 }}>
            <span style={{ fontSize: 12, color: "#777", fontWeight: 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {fullTask?.project?.name || activeProject?.name || "Projeto"}
            </span>
            <span style={{ color: "#444", fontSize: 12, flexShrink: 0 }}>›</span>
            <span style={{ fontSize: 12, color: "#999", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {currentColumn?.title || "Sem Título"}
            </span>
          </div>
          <div style={{ display: "flex", gap: isMobile ? 10 : 6, flexShrink: 0 }}>
            <button
              type="button"
              className="ios-tap"
              onClick={() => setShowDeleteConfirm(true)}
              aria-label="Excluir tarefa"
              style={{
                width: isMobile ? 44 : 28,
                height: isMobile ? 44 : 28,
                borderRadius: isMobile ? 10 : 7,
                background: isMobile ? "rgba(239,68,68,0.08)" : "transparent",
                border: `1px solid ${isMobile ? "rgba(239,68,68,0.2)" : "rgba(255,255,255,0.06)"}`,
                color: isMobile ? "#f87171" : "#888",
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                transition: "all 0.15s",
              }}
              title="Excluir Tarefa"
            >
              <svg width={isMobile ? 16 : 14} height={isMobile ? 16 : 14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>
            </button>
            <button
              type="button"
              className="ios-tap"
              onMouseEnter={() => { if (!isMobile) setHoverClose(true); }}
              onMouseLeave={() => { if (!isMobile) setHoverClose(false); }}
              onClick={onClose}
              aria-label="Fechar janela"
              style={{
                width: isMobile ? 44 : 28,
                height: isMobile ? 44 : 28,
                borderRadius: isMobile ? 10 : 7,
                background: hoverClose ? "rgba(239,68,68,0.15)" : isMobile ? "rgba(255,255,255,0.06)" : "transparent",
                border: "1px solid rgba(255,255,255,0.08)",
                color: hoverClose ? "#ef4444" : isMobile ? "#d4d4d8" : "#888",
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                transition: "all 0.15s",
              }}
            >
              <X size={isMobile ? 18 : 15} />
            </button>
          </div>
        </div>

        {/* ── Body (Two Panels) ── */}
        <SkeletonCrossfade
          isLoading={loading}
          immediate
          skeleton={<ModalDetailSkeleton isMobile={isMobile} />}
          style={{ flex: 1, display: "flex", minHeight: 0, overflow: "hidden" }}
        >
          <div style={{
            flex: 1,
            minHeight: 0,
            display: "flex",
            flexDirection: isMobile ? "column" : "row",
            overflowY: isMobile ? "auto" : "hidden",
            overflowX: "hidden",
            WebkitOverflowScrolling: "touch",
            overscrollBehaviorY: "contain",
          }}>

            {/* Left Panel (Content) */}
            <div style={{
              flex: isMobile ? "none" : 6,
              minWidth: 0,
              padding: isMobile ? "16px calc(16px + var(--sar)) 18px calc(16px + var(--sal))" : "24px 28px",
              overflowY: isMobile ? "visible" : "auto",
              borderRight: isMobile ? "none" : "1px solid rgba(255,255,255,0.05)",
              borderBottom: isMobile ? "1px solid rgba(255,255,255,0.05)" : "none"
            }}>
              {/* Title Input */}
              <input
                className="allow-large-input"
                value={title} onChange={e=>setTitle(e.target.value)}
                placeholder="Título da tarefa..."
                style={{ width: "100%", background: "transparent", border: "none", outline: "none", fontSize: isMobile ? 19 : 24, fontWeight: 700, color: "#f0f0f0", marginBottom: 14, fontFamily: "inherit" }}
              />

              {/* Priority */}
              <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 18 }}>
                {PRIORITY_ORDER.map(p => {
                  const info = PRIORITY_MAP[p];
                  const Icon = info.icon;
                  const active = priority === p;
                  return (
                    <button key={p} type="button" className="ios-tap" onClick={()=>handleImmediateChange("priority", p)} style={{ display:"flex", alignItems:"center", gap:6, minHeight: isMobile ? 36 : 28, padding: isMobile ? "6px 12px" : "4px 10px", borderRadius:20, background: active ? `${info.color}22` : "transparent", border:`1px solid ${active ? info.color : "rgba(255,255,255,0.08)"}`, color: active ? info.color : "#777", fontSize:12, cursor:"pointer", fontWeight: active ? 600 : 400, transition:"all 0.15s" }}>
                      <Icon size={12} /> {info.label}
                    </button>
                  );
                })}
              </div>

              {/* Tabs — indicador deslizante estilo iOS */}
              <div className="no-scrollbar" style={{ display: "flex", gap: 0, borderBottom: "1px solid rgba(255,255,255,0.05)", marginBottom: 20, overflowX: "auto", WebkitOverflowScrolling: "touch", position: "relative" }}>
                {(["descricao","comentarios","atividades"] as const).map(tab=>{
                  const labels = { descricao:"Descrição", comentarios:`Comentários (${comments.length})`, atividades:"Atividades" };
                  const isActive = activeTab === tab;
                  return (
                    <button key={tab} type="button" className="btn-tactile" onClick={()=>setActiveTab(tab)} style={{ position: "relative", minHeight: isMobile ? 44 : 38, padding: "10px 14px", background:"transparent", border:"none", color: isActive ? "#e0e0e0" : "#666", fontWeight: isActive ? 600 : 400, fontSize:13, cursor:"pointer", outline:"none", whiteSpace: "nowrap", flexShrink: 0 }}>
                      {labels[tab]}
                      {isActive && (
                        <motion.span
                          layoutId="task-modal-tab-underline"
                          transition={MOTION_SPRING.tab}
                          style={{ position: "absolute", bottom: 0, left: 4, right: 4, height: 2, borderRadius: "2px 2px 0 0", background: "#7C5AC2", boxShadow: "0 0 8px rgba(124,90,194,0.6)" }}
                        />
                      )}
                    </button>
                  );
                })}
              </div>

              <TabTransition activeKey={activeTab}>
              {activeTab === "descricao" && (
                <div>
                  {/* Rich text area with formatting toolbar */}
                  <div style={{ marginBottom:24 }}>
                    <div style={{ display:"flex", gap:6, marginBottom:8 }}>
                      {["B","I","U","S"].map((f,i)=>(
                        <button key={i} type="button" className="ios-tap" onClick={() => handleFormat(f)} style={{ width: isMobile ? 36 : 26, height: isMobile ? 36 : 26, borderRadius:6, background:"rgba(255,255,255,0.04)", border:"1px solid rgba(255,255,255,0.08)", color:"#aaa", fontSize:12, fontWeight: f==="B"?700:400, fontStyle: f==="I"?"italic":"normal", cursor:"pointer", display:"flex", alignItems:"center", justifyContent:"center" }}>{f}</button>
                      ))}
                    </div>
                    <textarea
                      id="task-description"
                      value={description} onChange={e=>setDescription(e.target.value)} placeholder="Adicionar descrição detalhada..."
                      style={{ width:"100%", minHeight:120, background:"rgba(255,255,255,0.03)", border:"1px solid rgba(255,255,255,0.08)", borderRadius:8, padding:"14px", fontSize: isMobile ? 16 : 13, color:"#ccc", lineHeight:1.6, resize:"vertical", outline:"none", fontFamily:"inherit", boxSizing:"border-box" }}
                    />
                  </div>

                  {/* Subtasks */}
                  <div style={{ marginBottom:20 }}>
                    <div style={{ fontSize:11, fontWeight:700, color:"#666", letterSpacing:"0.05em", marginBottom:10 }}>SUBTAREFAS ({fullTask?.subtasks?.length || 0})</div>
                    {fullTask?.subtasks?.map((st:any)=>(
                      <div key={st.id} style={{ display:"flex", alignItems:"center", gap:6, marginBottom:4, minHeight: isMobile ? 40 : 28 }}>
                        <button
                          type="button"
                          className="ios-tap"
                          onClick={() => handleToggleSubtask(st.id, !st.completed)}
                          aria-label={st.completed ? "Desmarcar subtarefa" : "Concluir subtarefa"}
                          style={{
                            width: isMobile ? 36 : 24,
                            height: isMobile ? 36 : 24,
                            marginLeft: isMobile ? -8 : -4,
                            background: "transparent",
                            border: "none",
                            cursor: "pointer",
                            flexShrink: 0,
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                            padding: 0,
                          }}
                        >
                          <span style={{ width: isMobile ? 18 : 14, height: isMobile ? 18 : 14, borderRadius: 4, background: st.completed ? "rgba(124,90,194,0.85)" : "rgba(255,255,255,0.1)", border: st.completed ? "none" : "1px solid rgba(255,255,255,0.15)", display: "flex", alignItems: "center", justifyContent: "center" }}>
                            {st.completed && <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>}
                          </span>
                        </button>
                        <span style={{ fontSize:13, color:"#ccc", textDecoration: st.completed ? "line-through" : "none", opacity: st.completed ? 0.5 : 1, minWidth: 0, overflowWrap: "anywhere" }}>{st.title}</span>
                      </div>
                    ))}
                    <div style={{ display:"flex", alignItems:"center", gap:8, marginTop:10 }}>
                      <div style={{ width:16, height:16, borderRadius:4, border:"1.5px solid #444", flexShrink:0 }}/>
                      <input
                        value={newSubtask} onChange={e=>setNewSubtask(e.target.value)}
                        onKeyDown={e => { if (e.key === 'Enter') handleAddSubtask(); }}
                        placeholder={isMobile ? "Nova subtarefa..." : "Adicionar subtarefa... (Pressione Enter)"}
                        style={{ flex:1, minWidth:0, background:"rgba(255,255,255,0.03)", border:"1px solid rgba(255,255,255,0.08)", borderRadius:8, padding: isMobile ? "10px 12px" : "6px 10px", outline:"none", fontSize: isMobile ? 16 : 13, color:"#ccc", fontFamily:"inherit" }}
                      />
                      <button
                        type="button"
                        className="ios-tap"
                        onClick={handleAddSubtask}
                        disabled={!newSubtask.trim()}
                        aria-label="Adicionar subtarefa"
                        style={{
                          minWidth: isMobile ? 44 : 32,
                          minHeight: isMobile ? 44 : 32,
                          borderRadius: 8,
                          background: newSubtask.trim() ? "#7C5AC2" : "rgba(255,255,255,0.06)",
                          border: "none",
                          color: newSubtask.trim() ? "#fff" : "#666",
                          cursor: newSubtask.trim() ? "pointer" : "default",
                          display: "inline-flex",
                          alignItems: "center",
                          justifyContent: "center",
                          flexShrink: 0,
                        }}
                      >
                        <Plus size={16} />
                      </button>
                    </div>
                  </div>

                  <div style={{ height:1, background:"rgba(255,255,255,0.05)", marginBottom:16 }}/>

                  {/* Anexos */}
                  <div style={{ marginBottom:20 }}>
                    <div style={{ display:"flex", alignItems:"center", gap:10, marginBottom:10 }}>
                      <span style={{ fontSize:10, fontWeight:700, color:"#666", letterSpacing:"0.1em" }}>ANEXOS ({attachments.length})</span>
                      <label className="ios-tap" style={{ fontSize:12, color:"#a78bfa", fontWeight:600, cursor:"pointer", minHeight: isMobile ? 36 : 24, padding: isMobile ? "6px 10px" : "2px 6px", borderRadius:6, background: isMobile ? "rgba(124,90,194,0.12)" : "transparent", display:"inline-flex", alignItems:"center" }}>
                        {uploadingAttachment ? "Enviando..." : "Enviar arquivo"}
                        <input type="file" style={{ display:"none" }} onChange={handleUploadAttachment} />
                      </label>
                    </div>
                    <div style={{ display:"flex", flexWrap:"wrap", gap:8 }}>
                      {attachments.map(att => (
                        <div key={att.id} style={{ display:"flex", alignItems:"center", gap:8, background:"rgba(255,255,255,0.04)", border:"1px solid rgba(255,255,255,0.07)", borderRadius:8, padding:"8px 12px", minWidth: isMobile ? "100%" : 200, maxWidth: "100%", boxSizing: "border-box" }}>
                          <div style={{ width:28, height:32, background: att.fileType?.includes("pdf") ? "#ef4444" : "#3b82f6", borderRadius:4, display:"flex", alignItems:"center", justifyContent:"center", flexShrink:0 }}>
                            <span style={{ fontSize:8, fontWeight:800, color:"#fff" }}>{att.fileType?.includes("pdf") ? "PDF" : "IMG"}</span>
                          </div>
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ fontSize:12, color:"#ccc", fontWeight:500, overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" }}>{att.fileName}</div>
                            <div style={{ fontSize:11, color:"#888" }}><a href={`${API}${att.fileUrl}`} target="_blank" rel="noreferrer" style={{ color:"#a78bfa", textDecoration:"none" }}>Baixar</a></div>
                          </div>
                        </div>
                      ))}
                      <label className="ios-tap" style={{ width:50, height:50, background:"rgba(255,255,255,0.03)", border:"1.5px dashed rgba(255,255,255,0.12)", borderRadius:8, display:"flex", alignItems:"center", justifyContent:"center", color:"#777", fontSize:18, cursor:"pointer", transition:"all 0.15s", flexShrink:0 }}>
                        +
                        <input type="file" style={{ display:"none" }} onChange={handleUploadAttachment} />
                      </label>
                    </div>
                  </div>
                </div>
              )}

              {activeTab === "comentarios" && (
                <div style={{ paddingBottom:16 }}>
                  <div style={{ display:"flex", gap:10, marginBottom:20, alignItems:"flex-start" }}>
                    <ModalAvatar url={user?.avatarUrl} size={28}/>
                    <div style={{ flex:1, minWidth:0, display:"flex", flexDirection:"column", gap:8 }}>
                      <div style={{ display:"flex", alignItems:"center", gap:6, background:"rgba(255,255,255,0.04)", border:"1px solid rgba(255,255,255,0.08)", borderRadius:10, padding:"4px 6px 4px 4px" }}>
                        <input
                          value={newComment} onChange={e=>setNewComment(e.target.value)}
                          onKeyDown={e=>{ if(e.key==="Enter") handleAddComment(); }}
                          placeholder="Adicionar comentário..."
                          style={{ flex:1, minWidth:0, background:"transparent", border:"none", padding:"8px 10px", fontSize: isMobile ? 16 : 13, color:"#ccc", outline:"none", fontFamily:"inherit" }}
                        />
                        <label className="ios-tap" style={{ background:"transparent", border:"none", color:"#888", cursor:"pointer", minWidth: isMobile ? 40 : 32, minHeight: isMobile ? 40 : 32, display:"flex", alignItems:"center", justifyContent:"center", transition:"color 0.15s", flexShrink:0 }} title="Anexar Arquivo Local">
                          <Paperclip size={16} />
                          <input type="file" style={{ display:"none" }} onChange={async (e) => {
                            const file = e.target.files?.[0];
                            if(!file) return;
                            const formData = new FormData();
                            formData.append("file", file);
                            const upRes = await fetch(`${API}/api/upload`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: formData });
                            const upData = await upRes.json();
                            if(upData.url) setNewCommentMedia(`${API}${upData.url}`);
                          }} />
                        </label>
                        <button
                          type="button"
                          className="ios-tap"
                          onClick={handleAddComment}
                          disabled={!newComment.trim() && !newCommentMedia}
                          aria-label="Enviar comentário"
                          style={{
                            minWidth: isMobile ? 40 : 34,
                            minHeight: isMobile ? 40 : 32,
                            borderRadius: 8,
                            background: (newComment.trim() || newCommentMedia) ? "#7C5AC2" : "rgba(255,255,255,0.06)",
                            border: "none",
                            color: (newComment.trim() || newCommentMedia) ? "#fff" : "#666",
                            cursor: (newComment.trim() || newCommentMedia) ? "pointer" : "default",
                            display: "inline-flex",
                            alignItems: "center",
                            justifyContent: "center",
                            flexShrink: 0,
                          }}
                        >
                          <Send size={15} />
                        </button>
                      </div>
                      {newCommentMedia && (
                        <div style={{ fontSize:11, color:"#a78bfa", display:"flex", alignItems:"center", gap:8 }}>
                          <span>Anexo pronto para envio.</span>
                          <button type="button" onClick={() => setNewCommentMedia("")} style={{ background:"none", border:"none", color:"#f87171", fontSize:11, cursor:"pointer", padding:0 }}>Remover</button>
                        </div>
                      )}
                    </div>
                  </div>
                  {comments.length === 0 && <div style={{ color:"#666", fontSize:12, textAlign:"center", padding:20 }}>Nenhum comentário ainda.</div>}
                  {comments.map((c)=>(
                    <div key={c.id} style={{ display:"flex", gap:10, marginBottom:16 }}>
                      <ModalAvatar url={c.user?.avatarUrl} size={28}/>
                      <div style={{ flex:1, minWidth:0 }}>
                        <div style={{ display:"flex", gap:8, alignItems:"baseline", flexWrap:"wrap", marginBottom:4 }}>
                          <span style={{ fontSize:13, color:"#ccc", fontWeight:600 }}>{c.user?.name}</span>
                          <span className="tabular-nums" style={{ fontSize:11, color:"#666" }}>{new Date(c.createdAt).toLocaleDateString('pt-BR', {day:'numeric', month:'short', hour:'2-digit', minute:'2-digit'})}</span>
                        </div>
                        <div style={{ fontSize:13, color:"#999", lineHeight:1.6, overflowWrap:"anywhere", wordBreak:"break-word" }}>{c.body}</div>
                        {c.attachmentUrl && (
                          <div style={{ marginTop:8, maxWidth:240, borderRadius:8, overflow:"hidden", border:"1px solid rgba(255,255,255,0.05)" }}>
                            <img src={c.attachmentUrl} alt="Anexo" style={{ width:"100%", display:"block" }} />
                          </div>
                        )}
                        {/* Likes */}
                        <div style={{ display:"flex", gap:8, marginTop:6 }}>
                          <button type="button" className="ios-tap tabular-nums" onClick={()=>handleVoteComment(c.id, true)} style={{ background:"rgba(255,255,255,0.03)", border:"1px solid rgba(255,255,255,0.06)", borderRadius:8, display:"inline-flex", alignItems:"center", gap:5, fontSize:12, color: c.userVote === "like" ? "#a78bfa" : "#777", cursor:"pointer", minHeight: isMobile ? 36 : 26, padding: isMobile ? "4px 10px" : "2px 8px", fontWeight: c.userVote === "like" ? 600 : 400 }}>
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M14 9V5a3 3 0 0 0-3-3l-4 9v11h11.28a2 2 0 0 0 2-1.7l1.38-9a2 2 0 0 0-2-2.3zM7 22H4a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2h3"></path></svg>
                            {c.likes > 0 && c.likes}
                          </button>
                          <button type="button" className="ios-tap tabular-nums" onClick={()=>handleVoteComment(c.id, false)} style={{ background:"rgba(255,255,255,0.03)", border:"1px solid rgba(255,255,255,0.06)", borderRadius:8, display:"inline-flex", alignItems:"center", gap:5, fontSize:12, color: c.userVote === "dislike" ? "#ef4444" : "#777", cursor:"pointer", minHeight: isMobile ? 36 : 26, padding: isMobile ? "4px 10px" : "2px 8px", fontWeight: c.userVote === "dislike" ? 600 : 400 }}>
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ transform:"scaleY(-1)" }}><path d="M14 9V5a3 3 0 0 0-3-3l-4 9v11h11.28a2 2 0 0 0 2-1.7l1.38-9a2 2 0 0 0-2-2.3zM7 22H4a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2h3"></path></svg>
                            {c.dislikes > 0 && c.dislikes}
                          </button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {activeTab === "atividades" && (
                <div style={{ paddingBottom:16 }}>
                  {activities.length === 0 && <div style={{ color:"#666", fontSize:12, textAlign:"center", padding:20 }}>Nenhuma atividade registrada.</div>}
                  {activities.map((act)=>{
                    const meta = safeParseMeta(act.metadata);
                    return (
                    <div key={act.id} style={{ display:"flex", alignItems:"flex-start", gap:10, marginBottom:12, paddingBottom:12, borderBottom:"1px solid rgba(255,255,255,0.04)" }}>
                      <ModalAvatar url={act.user?.avatarUrl} size={24}/>
                      <div style={{ flex:1, minWidth:0 }}>
                        <span style={{ fontSize:13, color:"#999", overflowWrap:"anywhere", wordBreak:"break-word" }}>
                          <span style={{ color:"#ccc", fontWeight:600 }}>{act.user?.name || "Sistema"}</span> {ACTION_MAP[act.action] || act.action}
                          {meta?.target && <span style={{ color:"#a78bfa" }}> {meta.target}</span>}
                          {meta?.new !== undefined && <span style={{ color:"#a78bfa" }}> para {meta.new}</span>}
                        </span>
                        <div className="tabular-nums" style={{ fontSize:11, color:"#666", marginTop:2 }}>{new Date(act.createdAt).toLocaleDateString('pt-BR', {day:'numeric', month:'short', hour:'2-digit', minute:'2-digit'})}</div>
                      </div>
                    </div>
                  );})}
                </div>
              )}
              </TabTransition>
            </div>

            {/* Right Panel (Metadata) */}
            <div style={{
              flex: isMobile ? "none" : 4,
              minWidth: 0,
              padding: isMobile ? "16px calc(16px + var(--sar)) 24px calc(16px + var(--sal))" : "24px",
              background: "rgba(0,0,0,0.15)",
              overflowY: isMobile ? "visible" : "auto"
            }}>

              {/* Funil / Column Custom Dropdown */}
              <div ref={colDropRef} style={{ marginBottom:24, position:"relative" }}>
                <div style={{ fontSize:11, color:"#666", marginBottom:8, fontWeight:600 }}>ETAPA</div>
                <button
                  type="button"
                  onClick={()=>setShowColDrop(!showColDrop)}
                  className="btn-tactile"
                  style={{ display:"flex", alignItems:"center", justifyContent:"space-between", width:"100%", minHeight: isMobile ? 44 : 38, padding:"10px 12px", background:"rgba(255,255,255,0.04)", border:"1px solid rgba(255,255,255,0.08)", borderRadius:8, color:"#e0e0e0", fontSize: isMobile ? 15 : 13, cursor:"pointer", boxSizing:"border-box", fontFamily:"inherit" }}
                >
                  <span style={{ overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" }}>{currentColumn?.title || "Selecionar Funil"}</span>
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#666" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ transform: showColDrop ? "rotate(180deg)" : "rotate(0deg)", transition: "transform 180ms cubic-bezier(0.32,0.72,0,1)", flexShrink: 0 }}><polyline points="6 9 12 15 18 9"></polyline></svg>
                </button>
                {isMobile ? (
                  <ResponsiveSheet open={showColDrop} onClose={() => setShowColDrop(false)} title="Mover para Etapa" layer="nested">
                    <div style={{ display:"flex", flexDirection:"column", gap:6 }}>
                      {columns.map(c => (
                        <button key={c.id} type="button" className="ios-tap" onClick={()=>{ handleImmediateChange("colId", c.id); setShowColDrop(false); }}
                          style={{ minHeight:46, padding:"10px 14px", display:"flex", alignItems:"center", justifyContent:"space-between", cursor:"pointer", borderRadius:10, border:`1px solid ${c.id === colId ? "rgba(124,90,194,0.35)" : "rgba(255,255,255,0.06)"}`, background: c.id === colId ? "rgba(124,90,194,0.14)" : "rgba(255,255,255,0.02)", fontFamily:"inherit" }}
                        >
                          <span style={{ fontSize:14, color: c.id === colId ? "#c4b5fd" : "#e4e4e7", fontWeight: c.id === colId ? 600 : 400 }}>{c.title}</span>
                          {c.id === colId && <Check size={16} color="#a78bfa" />}
                        </button>
                      ))}
                    </div>
                  </ResponsiveSheet>
                ) : (
                <AnimatePresence>
                {showColDrop && (
                  <motion.div
                    key="task-col-dropdown"
                    variants={dropdownVariants}
                    initial="hidden"
                    animate="visible"
                    exit="exit"
                    style={{ position:"absolute", top:"100%", left:0, marginTop:6, background:"rgba(18,18,22,0.97)", backdropFilter:"blur(14px)", WebkitBackdropFilter:"blur(14px)", border:"1px solid rgba(124,90,194,0.2)", borderRadius:10, width:"100%", zIndex:20, boxShadow:"0 16px 48px rgba(0,0,0,0.75), 0 0 0 1px rgba(255,255,255,0.04)", overflow:"hidden" }}
                  >
                    {columns.map(c => (
                      <div key={c.id} onClick={()=>{ handleImmediateChange("colId", c.id); setShowColDrop(false); }}
                        style={{ padding:"10px 14px", display:"flex", alignItems:"center", justifyContent:"space-between", cursor:"pointer", borderBottom:"1px solid rgba(255,255,255,0.04)", background: c.id === colId ? "rgba(124,90,194,0.12)" : "transparent", transition:"background 0.12s" }}
                        onMouseEnter={e=>{ if(c.id!==colId) e.currentTarget.style.background="rgba(255,255,255,0.05)"; }}
                        onMouseLeave={e=>{ if(c.id!==colId) e.currentTarget.style.background="transparent"; }}
                      >
                        <span style={{ fontSize:13, color: c.id === colId ? "#a78bfa" : "#ccc", fontWeight: c.id === colId ? 600 : 400 }}>{c.title}</span>
                        {c.id === colId && <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#a78bfa" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12"/></svg>}
                      </div>
                    ))}
                  </motion.div>
                )}
                </AnimatePresence>
                )}
              </div>

              {/* Prazo */}
              <div style={{ marginBottom:24 }}>
                <div style={{ fontSize:11, color:"#666", marginBottom:8, fontWeight:600 }}>PRAZO DE ENTREGA</div>
                <CustomDatePicker value={dueDate} onChange={val => handleImmediateChange("dueDate", val)} isMobile={isMobile} />
              </div>

              {/* Estimativa */}
              <div style={{ marginBottom:24 }}>
                <div style={{ fontSize:11, color:"#666", marginBottom:8, fontWeight:600 }}>ESTIMATIVA (HORAS)</div>
                <div style={{ display:"flex", alignItems:"center", background:"rgba(255,255,255,0.04)", border:"1px solid rgba(255,255,255,0.08)", borderRadius:8, overflow:"hidden" }}>
                  <button
                    type="button"
                    className="ios-tap"
                    onClick={() => { const v = Math.max(0, Number(estimatedHours) - 1); setEstimatedHours(String(v)); handleImmediateChange("estimatedHours", v); }}
                    style={{ width: isMobile ? 44 : 36, height: isMobile ? 44 : 38, background:"rgba(0,0,0,0.15)", border:"none", borderRight:"1px solid rgba(255,255,255,0.05)", color:"#aaa", cursor:"pointer", fontSize:18, display:"flex", alignItems:"center", justifyContent:"center", transition:"background 0.15s", flexShrink: 0 }}
                    onMouseEnter={e=>{ if(!isMobile) e.currentTarget.style.background="rgba(0,0,0,0.3)"; }}
                    onMouseLeave={e=>{ if(!isMobile) e.currentTarget.style.background="rgba(0,0,0,0.15)"; }}
                  >−</button>
                  <input
                    type="number" inputMode="numeric" min="0" value={estimatedHours} onChange={e=>setEstimatedHours(e.target.value)} placeholder="0"
                    className="tabular-nums"
                    style={{ flex:1, minWidth:0, width:"100%", padding:"10px 0", background:"transparent", border:"none", color:"#ccc", fontSize: isMobile ? 16 : 13, outline:"none", fontFamily:"inherit", textAlign:"center", boxSizing:"border-box" }}
                  />
                  <button
                    type="button"
                    className="ios-tap"
                    onClick={() => { const v = Number(estimatedHours) + 1; setEstimatedHours(String(v)); handleImmediateChange("estimatedHours", v); }}
                    style={{ width: isMobile ? 44 : 36, height: isMobile ? 44 : 38, background:"rgba(0,0,0,0.15)", border:"none", borderLeft:"1px solid rgba(255,255,255,0.05)", color:"#aaa", cursor:"pointer", fontSize:18, display:"flex", alignItems:"center", justifyContent:"center", transition:"background 0.15s", flexShrink: 0 }}
                    onMouseEnter={e=>{ if(!isMobile) e.currentTarget.style.background="rgba(0,0,0,0.3)"; }}
                    onMouseLeave={e=>{ if(!isMobile) e.currentTarget.style.background="rgba(0,0,0,0.15)"; }}
                  >+</button>
                </div>
              </div>

              {/* Assignees */}
              <div ref={assigneesDropRef} style={{ marginBottom:24, position:"relative" }}>
                <div style={{ fontSize:11, color:"#666", marginBottom:8, fontWeight:600 }}>RESPONSÁVEIS</div>
                <div style={{ display:"flex", flexWrap:"wrap", gap:8, alignItems:"center" }}>
                  {fullTask?.assignees?.map((a:any) => (
                    <div key={a.id} style={{ display:"flex", alignItems:"center", gap:6, background:"rgba(255,255,255,0.06)", padding: isMobile ? "4px 6px 4px 6px" : "4px 10px 4px 4px", minHeight: isMobile ? 36 : 28, borderRadius:20, border:"1px solid rgba(255,255,255,0.05)" }}>
                      <ModalAvatar url={a.avatarUrl} size={22} />
                      <span style={{ fontSize:12, color:"#ccc" }}>{a.name.split(" ")[0]}</span>
                      <button type="button" className="ios-tap" onClick={()=>handleToggleAssignee(a.id)} aria-label={`Remover ${a.name}`} style={{ background:"transparent", border:"none", color:"#888", cursor:"pointer", width: isMobile ? 28 : 18, height: isMobile ? 28 : 18, display:"flex", alignItems:"center", justifyContent:"center", borderRadius:"50%" }}>
                        <X size={12} />
                      </button>
                    </div>
                  ))}
                  <button type="button" className="ios-tap" onClick={()=>setShowAssigneesDrop(!showAssigneesDrop)} aria-label="Adicionar responsável" style={{ width: isMobile ? 40 : 28, height: isMobile ? 40 : 28, borderRadius:"50%", border:"1px dashed rgba(255,255,255,0.22)", background:"transparent", color:"#aaa", display:"flex", alignItems:"center", justifyContent:"center", cursor:"pointer", fontSize:18 }}>+</button>
                </div>
                {/* Assignees Picker */}
                {isMobile ? (
                  <ResponsiveSheet open={showAssigneesDrop} onClose={() => setShowAssigneesDrop(false)} title="Responsáveis" layer="nested">
                    <div style={{ display:"flex", flexDirection:"column", gap:6 }}>
                      {workspaceMembers.map(m => {
                        const isAssigned = fullTask?.assignees?.some((a:any)=>a.id===m.id);
                        return (
                          <button key={m.id} type="button" className="ios-tap" onClick={()=>{ handleToggleAssignee(m.id); setShowAssigneesDrop(false); }}
                            style={{ minHeight:48, padding:"10px 12px", display:"flex", alignItems:"center", gap:10, cursor:"pointer", borderRadius:10, border:`1px solid ${isAssigned ? "rgba(124,90,194,0.35)" : "rgba(255,255,255,0.06)"}`, background: isAssigned ? "rgba(124,90,194,0.12)" : "rgba(255,255,255,0.02)", fontFamily:"inherit", textAlign:"left" }}
                          >
                            <ModalAvatar url={m.avatarUrl} size={28}/>
                            <span style={{ fontSize:14, color: isAssigned ? "#e0e0e0" : "#bbb", flex:1, fontWeight: isAssigned ? 600 : 400 }}>{m.name}</span>
                            {isAssigned && <Check size={16} color="#a78bfa" />}
                          </button>
                        );
                      })}
                    </div>
                  </ResponsiveSheet>
                ) : showAssigneesDrop && (
                  <div style={{ position:"absolute", top:"100%", left:0, marginTop:6, background:"rgba(18,18,22,0.97)", backdropFilter:"blur(14px)", border:"1px solid rgba(124,90,194,0.2)", borderRadius:10, width:240, zIndex:20, boxShadow:"0 16px 48px rgba(0,0,0,0.75), 0 0 0 1px rgba(255,255,255,0.04)", maxHeight:220, overflowY:"auto", animation:"dropdownFadeIn 0.18s cubic-bezier(0.34,1.4,0.64,1)" }}>
                    <div style={{ padding:"8px 12px 6px", borderBottom:"1px solid rgba(255,255,255,0.06)" }}>
                      <span style={{ fontSize:10, fontWeight:700, color:"#555", letterSpacing:"0.08em" }}>RESPONSÁVEIS</span>
                    </div>
                    {workspaceMembers.map(m => {
                      const isAssigned = fullTask?.assignees?.some((a:any)=>a.id===m.id);
                      return (
                        <div key={m.id} onClick={()=>{ handleToggleAssignee(m.id); setShowAssigneesDrop(false); }}
                          style={{ padding:"9px 12px", display:"flex", alignItems:"center", gap:9, cursor:"pointer", borderBottom:"1px solid rgba(255,255,255,0.03)", background: isAssigned ? "rgba(124,90,194,0.08)" : "transparent", transition:"background 0.12s" }}
                          onMouseEnter={e=>{ if(!isAssigned) e.currentTarget.style.background="rgba(255,255,255,0.05)"; }}
                          onMouseLeave={e=>{ if(!isAssigned) e.currentTarget.style.background="transparent"; }}
                        >
                          <ModalAvatar url={m.avatarUrl} size={24}/>
                          <span style={{ fontSize:13, color: isAssigned ? "#e0e0e0" : "#aaa", flex:1, fontWeight: isAssigned ? 500 : 400 }}>{m.name}</span>
                          {isAssigned && <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#a78bfa" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12"/></svg>}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Imagem de Capa */}
              <div style={{ marginBottom:24 }}>
                <div style={{ fontSize:11, color:"#666", marginBottom:8, fontWeight:600 }}>CAPA DA TAREFA</div>
                {fullTask?.coverImageUrl && (
                  <div style={{ width:"100%", height:120, borderRadius:8, overflow:"hidden", marginBottom:10, border:"1px solid rgba(255,255,255,0.08)" }}>
                    <img src={fullTask.coverImageUrl} alt="Capa" style={{ width:"100%", height:"100%", objectFit:"cover" }} />
                  </div>
                )}
                <label className="ios-tap" style={{ display:"flex", alignItems:"center", justifyContent:"center", width:"100%", minHeight: isMobile ? 44 : 38, background:"rgba(255,255,255,0.04)", border:"1px dashed rgba(255,255,255,0.15)", borderRadius:8, color:"#ccc", fontSize:13, textAlign:"center", cursor:"pointer", transition:"background 0.15s" }}>
                  {uploadingCover ? "Enviando..." : (fullTask?.coverImageUrl ? "Alterar Capa" : "Adicionar Capa")}
                  <input type="file" style={{ display:"none" }} onChange={handleUploadCover} accept="image/*,.heic,.heif" />
                </label>
              </div>

              {/* Tags */}
              <div ref={tagsDropRef} style={{ marginBottom:24, position:"relative" }}>
                <div style={{ fontSize:11, color:"#666", marginBottom:8, fontWeight:600 }}>TAGS</div>
                <div style={{ display:"flex", flexWrap:"wrap", gap:6, alignItems:"center" }}>
                  {fullTask?.tags?.map((t:any) => {
                    const s = TAG_STYLES[t.color as TagColor] || TAG_STYLES.gray;
                    return (
                      <span key={t.id} style={{ background:s.bg, color:s.text, fontSize:11, padding: isMobile ? "4px 6px 4px 10px" : "3px 10px", minHeight: isMobile ? 32 : 24, borderRadius:20, display:"inline-flex", alignItems:"center", gap:6, border:`1px solid ${s.dot}44` }}>
                        <span style={{ width:6, height:6, borderRadius:"50%", background:s.dot }}/>
                        {t.label}
                        <button type="button" className="ios-tap" onClick={()=>handleToggleTag(t.id)} aria-label={`Remover tag ${t.label}`} style={{ background:"transparent", border:"none", color:s.text, cursor:"pointer", width: isMobile ? 24 : 16, height: isMobile ? 24 : 16, padding:0, display:"inline-flex", alignItems:"center", justifyContent:"center", opacity:0.8 }}>
                          <X size={11} />
                        </button>
                      </span>
                    );
                  })}
                  <button type="button" className="ios-tap" onClick={()=>{ setCreatingTag(false); setShowTagsDrop(!showTagsDrop); }} style={{ fontSize:12, color:"#a78bfa", background: isMobile ? "rgba(124,90,194,0.12)" : "transparent", border: isMobile ? "1px solid rgba(124,90,194,0.25)" : "none", borderRadius:20, minHeight: isMobile ? 36 : 26, padding: isMobile ? "4px 12px" : "2px 6px", cursor:"pointer", fontWeight:600, display:"flex", alignItems:"center", gap:4 }}>+ Tag</button>
                </div>
                {isMobile ? (
                  <ResponsiveSheet open={showTagsDrop} onClose={() => { setShowTagsDrop(false); setCreatingTag(false); }} title={creatingTag ? "Criar Nova Tag" : "Tags do Projeto"} layer="nested">
                    {!creatingTag ? (
                      <div style={{ display:"flex", flexDirection:"column", gap:8 }}>
                        {projectTags.length === 0 && (
                          <div style={{ padding:"18px 12px", fontSize:13, color:"#777", textAlign:"center" }}>Nenhuma tag criada</div>
                        )}
                        {projectTags.map(t => {
                          const hasTag = fullTask?.tags?.some((ft:any)=>ft.id===t.id);
                          const s = TAG_STYLES[t.color as TagColor] || TAG_STYLES.gray;
                          return (
                            <button key={t.id} type="button" className="ios-tap" onClick={()=>handleToggleTag(t.id)}
                              style={{ minHeight:46, padding:"10px 12px", display:"flex", alignItems:"center", gap:10, cursor:"pointer", borderRadius:10, border:`1px solid ${hasTag ? "rgba(124,90,194,0.35)" : "rgba(255,255,255,0.06)"}`, background: hasTag ? "rgba(124,90,194,0.12)" : "rgba(255,255,255,0.02)", fontFamily:"inherit", textAlign:"left" }}
                            >
                              <span style={{ width:10, height:10, borderRadius:"50%", background:s.dot, flexShrink:0 }}/>
                              <span style={{ fontSize:14, color: hasTag ? s.text : "#ddd", flex:1, fontWeight: hasTag ? 600 : 400 }}>{t.label}</span>
                              {hasTag && <Check size={16} color="#a78bfa" />}
                            </button>
                          );
                        })}
                        <button type="button" className="ios-tap" onClick={()=>setCreatingTag(true)}
                          style={{ minHeight:46, marginTop:6, padding:"10px 14px", borderRadius:10, border:"1px dashed rgba(124,90,194,0.4)", background:"rgba(124,90,194,0.1)", display:"flex", alignItems:"center", justifyContent:"center", gap:8, color:"#c4b5fd", fontSize:14, cursor:"pointer", fontWeight:600, fontFamily:"inherit" }}
                        >
                          <Plus size={16} /> Criar Nova Tag
                        </button>
                      </div>
                    ) : (
                      <div>
                        <input value={newTagLabel} onChange={e=>setNewTagLabel(e.target.value)} placeholder="Nome da tag..." style={{ width:"100%", padding:"12px", marginBottom:14, background:"rgba(255,255,255,0.05)", border:"1px solid rgba(124,90,194,0.35)", borderRadius:10, color:"#f0f0f0", fontSize:16, boxSizing:"border-box", outline:"none", fontFamily:"inherit" }} />
                        <div style={{ display:"flex", flexWrap:"wrap", gap:10, marginBottom:16, alignItems:"center" }}>
                          <span style={{ fontSize:12, color:"#888" }}>Cor:</span>
                          {(Object.keys(TAG_STYLES) as TagColor[]).map(c=>(
                            <button type="button" key={c} onClick={()=>setNewTagColor(c)} aria-label={`Cor ${c}`} style={{ width:32, height:32, borderRadius:"50%", background:TAG_STYLES[c].dot, cursor:"pointer", border: newTagColor===c ? "2.5px solid #fff" : "2.5px solid transparent", boxShadow: newTagColor===c ? `0 0 0 2px ${TAG_STYLES[c].dot}66` : "none" }}/>
                          ))}
                        </div>
                        <div style={{ display:"flex", gap:10 }}>
                          <button type="button" className="ios-tap" onClick={()=>setCreatingTag(false)} style={{ flex:1, minHeight:44, fontSize:14, borderRadius:10, background:"rgba(255,255,255,0.05)", border:"1px solid rgba(255,255,255,0.1)", color:"#ccc", cursor:"pointer", fontFamily:"inherit" }}>Voltar</button>
                          <button type="button" className="ios-tap" onClick={handleCreateTag} disabled={!newTagLabel.trim()} style={{ flex:1, minHeight:44, fontSize:14, borderRadius:10, background:"linear-gradient(135deg,#7C5AC2,#6044a8)", border:"none", color:"#fff", cursor:"pointer", fontFamily:"inherit", fontWeight:600, opacity: newTagLabel.trim() ? 1 : 0.5 }}>Criar Tag</button>
                        </div>
                      </div>
                    )}
                  </ResponsiveSheet>
                ) : showTagsDrop && (
                  <div style={{ position:"absolute", bottom:"calc(100% + 8px)", left:0, background:"rgba(18,18,22,0.97)", backdropFilter:"blur(14px)", border:"1px solid rgba(124,90,194,0.2)", borderRadius:10, width:260, zIndex:20, boxShadow:"0 -16px 48px rgba(0,0,0,0.75), 0 0 0 1px rgba(255,255,255,0.04)", overflow:"hidden", animation:"dropdownFadeUp 0.18s cubic-bezier(0.34,1.4,0.64,1)" }}>
                    {!creatingTag ? (
                      <>
                        <div style={{ padding:"8px 12px 6px", borderBottom:"1px solid rgba(255,255,255,0.06)" }}>
                          <span style={{ fontSize:10, fontWeight:700, color:"#555", letterSpacing:"0.08em" }}>TAGS DO PROJETO</span>
                        </div>
                        <div style={{ maxHeight:180, overflowY:"auto" }}>
                          {projectTags.length === 0 && (
                            <div style={{ padding:"14px 12px", fontSize:12, color:"#555", textAlign:"center" }}>Nenhuma tag criada</div>
                          )}
                          {projectTags.map(t => {
                            const hasTag = fullTask?.tags?.some((ft:any)=>ft.id===t.id);
                            const s = TAG_STYLES[t.color as TagColor] || TAG_STYLES.gray;
                            return (
                              <div key={t.id} onClick={()=>handleToggleTag(t.id)}
                                style={{ padding:"9px 12px", display:"flex", alignItems:"center", gap:9, cursor:"pointer", borderBottom:"1px solid rgba(255,255,255,0.03)", background: hasTag ? "rgba(124,90,194,0.08)" : "transparent", transition:"background 0.12s" }}
                                onMouseEnter={e=>{ if(!hasTag) e.currentTarget.style.background="rgba(255,255,255,0.05)"; }}
                                onMouseLeave={e=>{ if(!hasTag) e.currentTarget.style.background="transparent"; }}
                              >
                                <span style={{ width:10, height:10, borderRadius:"50%", background:s.dot, flexShrink:0 }}/>
                                <span style={{ fontSize:13, color: hasTag ? s.text : "#ccc", flex:1, fontWeight: hasTag ? 500 : 400 }}>{t.label}</span>
                                {hasTag && <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#a78bfa" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12"/></svg>}
                              </div>
                            );
                          })}
                        </div>
                        <div onClick={()=>setCreatingTag(true)}
                          style={{ padding:"10px 14px", borderTop:"1px solid rgba(124,90,194,0.15)", display:"flex", alignItems:"center", gap:8, color:"#a78bfa", fontSize:12, cursor:"pointer", fontWeight:600, transition:"background 0.12s" }}
                          onMouseEnter={e=>e.currentTarget.style.background="rgba(124,90,194,0.1)"}
                          onMouseLeave={e=>e.currentTarget.style.background="transparent"}
                        >
                          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><path d="M12 5v14M5 12h14"/></svg>
                          Criar Nova Tag
                        </div>
                      </>
                    ) : (
                      <div style={{ padding:16 }}>
                        <div style={{ fontSize:11, fontWeight:700, color:"#555", letterSpacing:"0.08em", marginBottom:10 }}>NOVA TAG</div>
                        <input value={newTagLabel} onChange={e=>setNewTagLabel(e.target.value)} placeholder="Nome da tag..." style={{ width:"100%", padding:"9px 12px", marginBottom:12, background:"rgba(255,255,255,0.04)", border:"1px solid rgba(124,90,194,0.3)", borderRadius:7, color:"#f0f0f0", fontSize:13, boxSizing:"border-box", outline:"none", fontFamily:"inherit" }}
                          onFocus={e=>{e.currentTarget.style.borderColor="rgba(124,90,194,0.6)"; e.currentTarget.style.boxShadow="0 0 0 2px rgba(124,90,194,0.1)";}} onBlur={e=>{e.currentTarget.style.borderColor="rgba(124,90,194,0.3)"; e.currentTarget.style.boxShadow="none";}}
                        />
                        <div style={{ display:"flex", gap:8, marginBottom:14, alignItems:"center" }}>
                          <span style={{ fontSize:11, color:"#555" }}>Cor:</span>
                          {(Object.keys(TAG_STYLES) as TagColor[]).map(c=>(
                            <div key={c} onClick={()=>setNewTagColor(c)} style={{ width:22, height:22, borderRadius:"50%", background:TAG_STYLES[c].dot, cursor:"pointer", border: newTagColor===c ? "2.5px solid #fff" : "2.5px solid transparent", boxShadow: newTagColor===c ? `0 0 0 2px ${TAG_STYLES[c].dot}66` : "none", transition:"all 0.15s" }}/>
                          ))}
                        </div>
                        <div style={{ display:"flex", gap:8 }}>
                          <button type="button" onClick={()=>setCreatingTag(false)} style={{ flex:1, padding:"8px", fontSize:12, borderRadius:7, background:"transparent", border:"1px solid rgba(255,255,255,0.1)", color:"#888", cursor:"pointer", fontFamily:"inherit", transition:"all 0.12s" }}
                            onMouseEnter={e=>e.currentTarget.style.background="rgba(255,255,255,0.05)"} onMouseLeave={e=>e.currentTarget.style.background="transparent"}
                          >Cancelar</button>
                          <button type="button" onClick={handleCreateTag} disabled={!newTagLabel.trim()} style={{ flex:1, padding:"8px", fontSize:12, borderRadius:7, background:"linear-gradient(135deg,#7C5AC2,#6044a8)", border:"none", color:"#fff", cursor:"pointer", fontFamily:"inherit", fontWeight:600, boxShadow:"0 4px 12px rgba(124,90,194,0.3)", opacity: newTagLabel.trim() ? 1 : 0.5, transition:"all 0.12s" }}
                            onMouseEnter={e=>{ if(newTagLabel.trim()) e.currentTarget.style.transform="translateY(-1px)"; }} onMouseLeave={e=>e.currentTarget.style.transform=""}
                          >Criar Tag</button>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Criador */}
              {fullTask?.creator && (
                <div>
                  <div style={{ fontSize:11, color:"#666", marginBottom:8, fontWeight:600 }}>CRIADO POR</div>
                  <div style={{ display:"flex", alignItems:"center", gap:8 }}>
                    <ModalAvatar url={fullTask.creator.avatarUrl} size={24} />
                    <span style={{ fontSize:13, color:"#888" }}>{fullTask.creator.name}</span>
                  </div>
                </div>
              )}

            </div>
          </div>
        </SkeletonCrossfade>

        {/* ── Footer ── */}
        <div style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          padding: isMobile
            ? "12px calc(16px + var(--sar)) calc(12px + var(--sab)) calc(16px + var(--sal))"
            : "16px 24px",
          borderTop: "1px solid rgba(255,255,255,0.05)",
          background: "#161619",
          flexShrink: 0
        }}>
          <span style={{ fontSize:11, color:"#888", fontStyle:"italic", display:"inline-flex", alignItems:"center", gap:4 }}>
            Salvo automaticamente <Check size={12} style={{ color:"#10B981" }} />
          </span>
          <button type="button" className="btn-tactile" onClick={onClose} style={{ minHeight: isMobile ? 44 : 38, padding:"10px 20px", borderRadius:8, background:"transparent", border:"1px solid rgba(255,255,255,0.1)", color:"#ccc", fontSize:13, cursor:"pointer", fontFamily:"inherit", fontWeight:500 }}>Fechar</button>
        </div>

        {/* Delete Confirm Sheet / Modal */}
        <ResponsiveSheet
          open={showDeleteConfirm}
          onClose={() => { setShowDeleteConfirm(false); setDeletePassword(""); setDeleteError(null); }}
          title="Excluir Tarefa"
          layer="confirm"
          desktopWidth={390}
          footer={
            <>
              <button
                type="button"
                className="btn-tactile"
                onClick={() => { setShowDeleteConfirm(false); setDeletePassword(""); setDeleteError(null); }}
                style={{ flex: isMobile ? 1 : undefined, minHeight: 44, padding: "10px 16px", borderRadius: 9, background: "rgba(255,255,255,0.06)", border: "1px solid rgba(255,255,255,0.1)", color: "#ccc", fontSize: 13, cursor: "pointer", fontWeight: 500, fontFamily: "inherit" }}
              >
                Cancelar
              </button>
              <MotionButton
                status={deleteError ? "error" : "idle"}
                onClick={handleConfirmDeleteTask}
                style={{ flex: isMobile ? 1 : undefined, minHeight: 44, padding: "10px 18px", borderRadius: 9, background: "#ef4444", border: "none", color: "#fff", fontSize: 13, cursor: "pointer", fontWeight: 600, fontFamily: "inherit" }}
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
              value={deletePassword}
              onChange={(e) => {
                setDeletePassword(e.target.value);
                if (deleteError) setDeleteError(null);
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
                border: `1px solid ${deleteError ? "#ef4444" : "rgba(255,255,255,0.15)"}`,
                color: "#fafafa",
                fontSize: isMobile ? 16 : 13,
                outline: "none",
              }}
            />
            {deleteError && (
              <span style={{ display: "block", fontSize: 12, color: "#ef4444", fontWeight: 600, marginTop: 6 }}>
                {deleteError}
              </span>
            )}
          </div>
        </ResponsiveSheet>
      </motion.div>
    </motion.div>,
    document.body,
  );
}
