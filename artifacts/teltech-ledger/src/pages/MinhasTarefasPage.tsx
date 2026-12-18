import React, { useState, useEffect } from "react";
import { API } from "../lib/api";
import { CheckCircle2, Clock, Calendar, AlertCircle } from "lucide-react";
import { format, isToday, isThisWeek, isBefore, startOfDay, parseISO } from "date-fns";
import { ptBR } from "date-fns/locale";
import { TaskModal } from "../components/TaskModal";
import { AnimatePresence, motion } from "framer-motion";
import { SlidingTabs, TabTransition } from "../components/motion";
import { ScrollableTabs } from "../components/mobile/ScrollableTabs";
import { SkeletonCrossfade, ListItemSkeleton } from "../components/skeletons";
import { getStaggerDelay, MOTION_EASE } from "../lib/motion";
import { useIsMobile } from "../hooks/use-mobile";

interface Task {
  id: string;
  title: string;
  priority: "low" | "normal" | "high" | "urgent";
  dueDate: string | null;
  columnTitle: string;
  projectName: string;
  projectColor: string;
  projectId: string;
  subtasksTotal: number;
  subtasksCompleted: number;
}

type FilterType = "todas" | "hoje" | "semana" | "atrasadas" | "concluidas";

export default function MinhasTarefasPage() {
  const isMobile = useIsMobile();
  const [tasks, setTasks] = useState<Task[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<FilterType>("todas");
  const [hoveredTaskId, setHoveredTaskId] = useState<string | null>(null);
  const [selectedTask, setSelectedTask] = useState<{ task: any; colId: string; projectId?: string } | null>(null);

  useEffect(() => {
    fetchTasks();
  }, []);

  const fetchTasks = async () => {
    try {
      setLoading(true);
      const res = await API.get("/api/tasks/my-tasks");
      if (res.tasks) {
        setTasks(res.tasks);
      }
    } catch (error) {
      console.error("Error fetching my tasks:", error);
    } finally {
      setLoading(false);
    }
  };

  const getPriorityColor = (priority: string) => {
    switch (priority) {
      case "low": return "#4a4a4a";
      case "normal": return "#3b82f6";
      case "high": return "#f59e0b";
      case "urgent": return "#ef4444";
      default: return "#3b82f6";
    }
  };

  const getPriorityLabel = (priority: string) => {
    switch (priority) {
      case "low": return "Baixa";
      case "normal": return "Normal";
      case "high": return "Alta";
      case "urgent": return "Urgente";
      default: return priority;
    }
  };

  const filteredTasks = tasks.filter((task) => {
    const isCompleted = task.columnTitle.toLowerCase() === "concluído";
    const dueDate = task.dueDate ? parseISO(task.dueDate) : null;
    const now = startOfDay(new Date());

    if (filter === "concluidas") return isCompleted;
    if (isCompleted) return false; // Hide completed tasks from other filters

    if (filter === "todas") return true;
    
    if (!dueDate) return false; // The time-based filters need a due date

    if (filter === "hoje") return isToday(dueDate);
    if (filter === "semana") return isThisWeek(dueDate, { locale: ptBR });
    if (filter === "atrasadas") return isBefore(dueDate, now);

    return true;
  });

  const getEmptyStateMessage = () => {
    switch (filter) {
      case "hoje": return "Nenhuma tarefa para hoje. Aproveite o dia!";
      case "semana": return "Nenhuma tarefa para esta semana.";
      case "atrasadas": return "Ótimo trabalho! Nenhuma tarefa atrasada.";
      case "concluidas": return "Você ainda não concluiu nenhuma tarefa.";
      default: return "Você não tem nenhuma tarefa atribuída.";
    }
  };

  return (
    <div
      className="ios-scroll-y responsive-page-pad"
      style={{
        padding: isMobile ? "14px calc(14px + var(--sar)) 36px calc(14px + var(--sal))" : "clamp(1rem, 3vw, 2rem)",
        display: "flex",
        flexDirection: "column",
        boxSizing: "border-box",
        width: "100%",
        maxWidth: "100%",
        minWidth: 0,
        fontFamily: "'Inter', 'SF Pro Display', -apple-system, sans-serif",
      }}
    >
      <div style={{ marginBottom: "1.25rem", flexShrink: 0, width: "100%", minWidth: 0 }}>
        <h1 style={{ fontSize: "clamp(1.35rem, 4vw, 2rem)", fontWeight: 600, color: "#fafafa", margin: "0 0 0.85rem 0" }}>
          Minhas Tarefas
        </h1>
        
        <ScrollableTabs activeKey={filter} fadeColor="#111113" gap={0} padding="0" ariaLabel="Filtrar minhas tarefas">
          <SlidingTabs
            layoutId="minhas-tarefas-filter-tabs"
            variant="pill"
            value={filter}
            onChange={(val) => setFilter(val)}
            containerStyle={{ width: "fit-content" }}
            buttonStyle={isMobile ? { minHeight: 42, padding: "8px 13px", fontSize: 13 } : undefined}
            items={[
              { id: "todas", label: "Todas" },
              { id: "hoje", label: "Para Hoje" },
              { id: "semana", label: "Esta Semana" },
              { id: "atrasadas", label: "Atrasadas" },
              { id: "concluidas", label: "Concluídas" },
            ]}
          />
        </ScrollableTabs>
      </div>

      <SkeletonCrossfade isLoading={loading} skeleton={<ListItemSkeleton rows={6} />}>
      <TabTransition activeKey={filter}>
      {filteredTasks.length === 0 ? (
        <div style={{ 
          display: "flex", 
          flexDirection: "column", 
          alignItems: "center", 
          justifyContent: "center",
          marginTop: "4rem",
          color: "#a1a1aa"
        }}>
          {filter === 'concluidas' ? (
            <CheckCircle2 size={48} style={{ marginBottom: "1rem", opacity: 0.5 }} />
          ) : filter === 'atrasadas' ? (
            <AlertCircle size={48} style={{ marginBottom: "1rem", opacity: 0.5 }} />
          ) : filter === 'hoje' ? (
            <Clock size={48} style={{ marginBottom: "1rem", opacity: 0.5 }} />
          ) : (
            <Calendar size={48} style={{ marginBottom: "1rem", opacity: 0.5 }} />
          )}
          <p style={{ fontSize: "1rem", textAlign: "center", padding: "0 16px" }}>{getEmptyStateMessage()}</p>
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: isMobile ? "0.75rem" : "1rem" }}>
          {filteredTasks.map((task, idx) => (
            <motion.div
              key={task.id}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.2, ease: MOTION_EASE.iosSheet, delay: getStaggerDelay(idx) }}
              whileTap={{ scale: 0.985 }}
              onClick={() => setSelectedTask({
                task: {
                  id: task.id,
                  title: task.title,
                  tags: [],
                  assignees: 0,
                  timerState: "idle",
                  timerValue: "00:00",
                  progress: task.subtasksTotal > 0 ? Math.round((task.subtasksCompleted / task.subtasksTotal) * 100) : 0,
                  estTime: ""
                },
                colId: "",
                projectId: task.projectId,
              })}
              onMouseEnter={() => { if (!isMobile) setHoveredTaskId(task.id); }}
              onMouseLeave={() => { if (!isMobile) setHoveredTaskId(null); }}
              style={{
                background: "#1a1a1a",
                border: `1px solid ${!isMobile && hoveredTaskId === task.id ? "#7C5AC2" : "#242424"}`,
                borderRadius: "12px",
                padding: isMobile ? "14px" : "1.25rem",
                transition: "border-color 0.2s ease",
                display: "flex",
                flexDirection: "column",
                gap: "0.7rem",
                cursor: "pointer",
                WebkitTapHighlightColor: "transparent"
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 10 }}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", marginBottom: "0.4rem" }}>
                    <div style={{ width: 8, height: 8, borderRadius: "50%", background: task.projectColor || "#7C5AC2", flexShrink: 0 }} />
                    <span style={{ color: "#888", fontSize: "0.82rem", fontWeight: 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{task.projectName}</span>
                  </div>
                  <h3 style={{ color: "#e0e0e0", margin: 0, fontSize: isMobile ? "0.98rem" : "1.1rem", fontWeight: 600, lineHeight: 1.35, overflowWrap: "anywhere" }}>{task.title}</h3>
                </div>
                
                <div style={{ display: "flex", gap: "0.5rem", alignItems: "center", flexShrink: 0, maxWidth: isMobile ? "42%" : undefined }}>
                  <span style={{
                    background: "#2b2b2e",
                    color: "#e0e0e0",
                    padding: "0.25rem 0.55rem",
                    borderRadius: "6px",
                    fontSize: "0.75rem",
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    maxWidth: "100%",
                    border: "1px solid #313136"
                  }}>
                    {task.columnTitle}
                  </span>
                </div>
              </div>

              <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "0.65rem 1rem", marginTop: "0.25rem" }}>
                <span style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "0.35rem",
                  fontSize: "0.8rem",
                  color: getPriorityColor(task.priority),
                  background: `${getPriorityColor(task.priority)}15`,
                  padding: "0.25rem 0.55rem",
                  borderRadius: "6px",
                  fontWeight: 500
                }}>
                  <div style={{ width: 6, height: 6, borderRadius: "50%", background: getPriorityColor(task.priority), flexShrink: 0 }} />
                  {getPriorityLabel(task.priority)}
                </span>

                {task.dueDate && (
                  <span className="tabular-nums" style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "0.35rem",
                    fontSize: "0.82rem",
                    color: isBefore(parseISO(task.dueDate), startOfDay(new Date())) && task.columnTitle.toLowerCase() !== "concluído" ? "#ef4444" : "#888"
                  }}>
                    <Calendar size={14} />
                    {format(parseISO(task.dueDate), "dd MMM", { locale: ptBR })}
                  </span>
                )}

                {task.subtasksTotal > 0 && (
                  <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", marginLeft: "auto" }}>
                    <span className="tabular-nums" style={{ fontSize: "0.8rem", color: "#888" }}>
                      {task.subtasksCompleted}/{task.subtasksTotal}
                    </span>
                    <div style={{ width: "60px", height: "4px", background: "#242424", borderRadius: "2px", overflow: "hidden" }}>
                      <div className="progress-bar-gpu" style={{
                        width: "100%",
                        height: "100%",
                        background: task.subtasksCompleted === task.subtasksTotal ? "#10B981" : "#7C5AC2",
                        transform: `scaleX(${Math.max(0, Math.min(1, task.subtasksCompleted / task.subtasksTotal))})`,
                      }} />
                    </div>
                  </div>
                )}
              </div>
            </motion.div>
          ))}
        </div>
      )}
      </TabTransition>
      </SkeletonCrossfade>
      <AnimatePresence>
      {selectedTask && (
        <TaskModal
          key="my-tasks-task-modal"
          task={selectedTask.task}
          colId={selectedTask.colId}
          projectId={selectedTask.projectId}
          onClose={() => setSelectedTask(null)}
          onSave={() => {
            fetchTasks();
            setSelectedTask(null);
          }}
        />
      )}
      </AnimatePresence>
    </div>
  );
}
