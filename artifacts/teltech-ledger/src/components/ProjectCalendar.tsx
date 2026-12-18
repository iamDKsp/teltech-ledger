import React, { useState, useContext, useEffect, useCallback } from "react";
import { AppContext } from "../TeltechLedger";
import { API } from "../lib/api";
import { ChevronLeft, ChevronRight, Calendar as CalendarIcon, List, Clock, RefreshCw } from "lucide-react";
import { useViewport } from "../hooks/use-mobile";
import { TaskModal } from "./TaskModal";
import { AnimatePresence } from "framer-motion";
import { CalendarGridSkeleton } from "./skeletons";
import { ResponsiveSheet } from "./mobile/ResponsiveSheet";

export function ProjectCalendar() {
  const { activeProject } = useContext(AppContext);
  const { isMobile, isLandscapePhone } = useViewport();
  const [currentDate, setCurrentDate] = useState(new Date());
  const [selectedDate, setSelectedDate] = useState<Date>(new Date());
  const [tasks, setTasks] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedTask, setSelectedTask] = useState<any | null>(null);
  const [selectedColId, setSelectedColId] = useState<string>("todo");
  const [mobileMode, setMobileMode] = useState<"calendar" | "agenda">("calendar");
  const [dayOverflowDate, setDayOverflowDate] = useState<Date | null>(null);

  const loadTasks = useCallback(() => {
    if (!activeProject?.id) return;
    setLoading(true);
    setError(null);
    API.get(`/api/projects/${activeProject.id}/board`)
      .then((res: any) => {
        const allTasks: any[] = [];
        res.columns?.forEach((col: any) => {
          col.tasks?.forEach((task: any) => {
            if (task.dueDate) {
              allTasks.push({ ...task, colId: col.id, columnName: col.title });
            }
          });
        });
        setTasks(allTasks);
      })
      .catch((err) => {
        console.error(err);
        setError("Não foi possível carregar o calendário.");
      })
      .finally(() => setLoading(false));
  }, [activeProject?.id]);

  useEffect(() => {
    loadTasks();
  }, [loadTasks]);

  const handleOpenTask = (task: any) => {
    setSelectedTask(task);
    setSelectedColId(task.colId || task.columnId || "todo");
  };

  const prevMonth = () => {
    const next = new Date(currentDate.getFullYear(), currentDate.getMonth() - 1, 1);
    setCurrentDate(next);
    setSelectedDate(next);
  };

  const nextMonth = () => {
    const next = new Date(currentDate.getFullYear(), currentDate.getMonth() + 1, 1);
    setCurrentDate(next);
    setSelectedDate(next);
  };

  const goToToday = () => {
    const now = new Date();
    setCurrentDate(now);
    setSelectedDate(now);
  };

  const startOfMonth = new Date(currentDate.getFullYear(), currentDate.getMonth(), 1);
  const endOfMonth = new Date(currentDate.getFullYear(), currentDate.getMonth() + 1, 0);

  const startDayOfWeek = startOfMonth.getDay() === 0 ? 6 : startOfMonth.getDay() - 1; // 0 = Monday
  const daysInMonth = endOfMonth.getDate();

  const monthNames = [
    "Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho",
    "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro"
  ];

  const getPriorityColor = (priority: string) => {
    switch (priority) {
      case "low": return "#4a4a4a";
      case "normal": return "#3b82f6";
      case "high": return "#f59e0b";
      case "urgent": return "#ef4444";
      default: return "#4a4a4a";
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

  const getTasksForDate = (date: Date) => {
    return tasks.filter(t => {
      const taskDate = new Date(t.dueDate);
      return taskDate.getFullYear() === date.getFullYear() &&
             taskDate.getMonth() === date.getMonth() &&
             taskDate.getDate() === date.getDate();
    });
  };

  const isSameDay = (d1: Date, d2: Date) => {
    return d1.getFullYear() === d2.getFullYear() &&
           d1.getMonth() === d2.getMonth() &&
           d1.getDate() === d2.getDate();
  };

  const isToday = (date: Date) => {
    return isSameDay(date, new Date());
  };

  const monthTasks = tasks
    .filter(t => {
      const taskDate = new Date(t.dueDate);
      return taskDate.getFullYear() === currentDate.getFullYear() &&
             taskDate.getMonth() === currentDate.getMonth();
    })
    .sort((a, b) => new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime());

  const selectedDayTasks = getTasksForDate(selectedDate);

  const renderDesktopCells = () => {
    const cells = [];
    
    // Empty cells before start of month
    for (let i = 0; i < startDayOfWeek; i++) {
      cells.push(<div key={`empty-${i}`} style={{ padding: "8px", minHeight: "120px", borderRight: "1px solid #242424", borderBottom: "1px solid #242424" }} />);
    }

    // Days of month
    for (let d = 1; d <= daysInMonth; d++) {
      const date = new Date(currentDate.getFullYear(), currentDate.getMonth(), d);
      const dayTasks = getTasksForDate(date);
      const today = isToday(date);

      cells.push(
        <div key={d} style={{
          padding: "8px",
          minHeight: "120px",
          minWidth: 0,
          borderRight: "1px solid #242424",
          borderBottom: "1px solid #242424",
          backgroundColor: "#161618",
          border: today ? "2px solid #7C5AC2" : undefined,
          display: "flex",
          flexDirection: "column",
          gap: "4px"
        }}>
          <div className="tabular-nums" style={{
            color: today ? "#A78BFA" : "#fafafa",
            fontWeight: today ? "bold" : "normal",
            marginBottom: "4px",
            fontSize: "14px"
          }}>
            {d}
          </div>

          {dayTasks.slice(0, 3).map(task => (
            <div
              key={task.id}
              onClick={() => handleOpenTask(task)}
              style={{
                backgroundColor: getPriorityColor(task.priority),
                color: "#fff",
                padding: "3px 6px",
                borderRadius: "4px",
                fontSize: "12px",
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
                cursor: "pointer"
              }}
              title={task.title}
            >
              {task.title}
            </div>
          ))}

          {dayTasks.length > 3 && (
            <button
              type="button"
              onClick={() => setDayOverflowDate(date)}
              style={{ fontSize: "11px", color: "#a78bfa", marginTop: "2px", background: "transparent", border: "none", padding: "2px 0", textAlign: "left", cursor: "pointer", fontWeight: 600 }}
            >
              +{dayTasks.length - 3} mais
            </button>
          )}
        </div>
      );
    }

    // Fill remaining cells for grid
    const totalCells = cells.length;
    const remainingCells = (7 - (totalCells % 7)) % 7;
    for (let i = 0; i < remainingCells; i++) {
      cells.push(<div key={`empty-end-${i}`} style={{ padding: "8px", minHeight: "120px", borderRight: "1px solid #242424", borderBottom: "1px solid #242424" }} />);
    }

    return cells;
  };

  const renderMobileCalendarCells = () => {
    const cells = [];
    
    // Empty cells before start of month
    for (let i = 0; i < startDayOfWeek; i++) {
      cells.push(<div key={`m-empty-${i}`} style={{ height: isLandscapePhone ? 42 : undefined, aspectRatio: isLandscapePhone ? undefined : "1 / 1", maxHeight: 54 }} />);
    }

    // Days of month
    for (let d = 1; d <= daysInMonth; d++) {
      const date = new Date(currentDate.getFullYear(), currentDate.getMonth(), d);
      const dayTasks = getTasksForDate(date);
      const today = isToday(date);
      const isSelected = isSameDay(date, selectedDate);

      cells.push(
        <button
          type="button"
          className="ios-tap tabular-nums"
          key={`m-day-${d}`}
          onClick={() => setSelectedDate(date)}
          style={{
            minHeight: 42,
            maxHeight: isLandscapePhone ? 44 : 54,
            aspectRatio: isLandscapePhone ? undefined : "1 / 1",
            width: "100%",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            borderRadius: 10,
            border: isSelected
              ? "1.5px solid #7C5AC2"
              : today
              ? "1px solid rgba(124, 90, 194, 0.4)"
              : "1px solid transparent",
            backgroundColor: isSelected
              ? "rgba(124, 90, 194, 0.2)"
              : today
              ? "rgba(124, 90, 194, 0.08)"
              : "transparent",
            cursor: "pointer",
            padding: 2,
            gap: 2,
          }}
        >
          <span style={{
            fontSize: 13,
            fontWeight: isSelected || today ? 700 : 500,
            color: isSelected ? "#A78BFA" : today ? "#7C5AC2" : "#f4f4f5",
          }}>
            {d}
          </span>

          {/* Task indicator dots */}
          <div style={{ display: "flex", gap: 2, height: 4, alignItems: "center" }}>
            {dayTasks.slice(0, 3).map((t, idx) => (
              <span
                key={idx}
                style={{
                  width: 4,
                  height: 4,
                  borderRadius: "50%",
                  backgroundColor: getPriorityColor(t.priority),
                }}
              />
            ))}
          </div>
        </button>
      );
    }

    return cells;
  };

  if (loading) {
    return <CalendarGridSkeleton isMobile={isMobile} />;
  }

  const dayOverflowTasks = dayOverflowDate ? getTasksForDate(dayOverflowDate) : [];

  return (
    <div
      className="ios-scroll-y"
      style={{
        display: "flex",
        flexDirection: "column",
        padding: isMobile ? "14px calc(14px + var(--sar)) 36px calc(14px + var(--sal))" : "24px",
        color: "#fafafa",
        boxSizing: "border-box",
      }}
    >
      {error && (
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 10, padding: "12px 14px", borderRadius: 10, marginBottom: 14, background: "rgba(239,68,68,0.1)", border: "1px solid rgba(239,68,68,0.25)", color: "#fca5a5", fontSize: 13, flexShrink: 0 }}>
          <span>{error}</span>
          <button type="button" className="ios-tap" onClick={loadTasks} style={{ minHeight: 36, padding: "6px 12px", borderRadius: 8, background: "rgba(239,68,68,0.2)", border: "none", color: "#fff", fontSize: 12, fontWeight: 600, cursor: "pointer", display: "inline-flex", alignItems: "center", gap: 6 }}>
            <RefreshCw size={13} /> Tentar novamente
          </button>
        </div>
      )}

      {/* Header with Navigation and View Switcher */}
      <div style={{
        flexShrink: 0,
        display: "flex",
        flexDirection: isMobile ? "column" : "row",
        justifyContent: "space-between",
        alignItems: isMobile ? "stretch" : "center",
        gap: 12,
        marginBottom: isMobile ? 16 : 24,
      }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <h2 style={{ margin: 0, fontSize: isMobile ? 20 : 24, fontWeight: 700 }}>Calendário</h2>

          {isMobile && (
            <div style={{
              display: "inline-flex",
              backgroundColor: "#161619",
              padding: 3,
              borderRadius: 10,
              border: "1px solid rgba(255,255,255,0.08)",
            }}>
              <button
                type="button"
                className="ios-tap"
                onClick={() => setMobileMode("calendar")}
                style={{
                  minHeight: 42,
                  padding: "6px 12px",
                  borderRadius: 7,
                  border: "none",
                  backgroundColor: mobileMode === "calendar" ? "#7C5AC2" : "transparent",
                  color: mobileMode === "calendar" ? "#fff" : "#a1a1aa",
                  fontSize: 12,
                  fontWeight: 600,
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  gap: 5,
                }}
              >
                <CalendarIcon size={14} /> Mês
              </button>
              <button
                type="button"
                className="ios-tap"
                onClick={() => setMobileMode("agenda")}
                style={{
                  minHeight: 42,
                  padding: "6px 12px",
                  borderRadius: 7,
                  border: "none",
                  backgroundColor: mobileMode === "agenda" ? "#7C5AC2" : "transparent",
                  color: mobileMode === "agenda" ? "#fff" : "#a1a1aa",
                  fontSize: 12,
                  fontWeight: 600,
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  gap: 5,
                }}
              >
                <List size={14} /> Agenda
              </button>
            </div>
          )}
        </div>

        {/* Month Stepper + Hoje */}
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button
            type="button"
            className="ios-tap"
            onClick={goToToday}
            style={{
              minHeight: isMobile ? 44 : 38,
              padding: "6px 12px",
              borderRadius: 8,
              background: "rgba(124,90,194,0.12)",
              border: "1px solid rgba(124,90,194,0.3)",
              color: "#c4b5fd",
              fontSize: 12.5,
              fontWeight: 600,
              cursor: "pointer",
              flexShrink: 0,
            }}
          >
            Hoje
          </button>
          <div style={{
            flex: isMobile ? 1 : undefined,
            minWidth: 0,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            backgroundColor: "#1a1a1a",
            padding: isMobile ? "2px 4px" : "4px 10px",
            borderRadius: 8,
            border: "1px solid #242424",
          }}>
            <button type="button" className="ios-tap" onClick={prevMonth} aria-label="Mês anterior" style={{ background: "none", border: "none", color: "#ccc", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", width: isMobile ? 44 : 32, height: isMobile ? 44 : 32, flexShrink: 0 }}>
              <ChevronLeft size={20} />
            </button>

            <span className="tabular-nums" style={{ fontSize: isMobile ? 13.5 : 16, fontWeight: 600, minWidth: isMobile ? 0 : 140, flex: isMobile ? 1 : undefined, textAlign: "center", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {monthNames[currentDate.getMonth()]} {currentDate.getFullYear()}
            </span>

            <button type="button" className="ios-tap" onClick={nextMonth} aria-label="Próximo mês" style={{ background: "none", border: "none", color: "#ccc", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", width: isMobile ? 44 : 32, height: isMobile ? 44 : 32, flexShrink: 0 }}>
              <ChevronRight size={20} />
            </button>
          </div>
        </div>
      </div>

      {/* MOBILE VIEW */}
      {isMobile ? (
        mobileMode === "calendar" ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            {/* Compact Month Grid */}
            <div style={{
              backgroundColor: "#18181c",
              border: "1px solid rgba(255,255,255,0.08)",
              borderRadius: 14,
              padding: "12px 10px",
            }}>
              {/* Day names */}
              <div style={{
                display: "grid",
                gridTemplateColumns: "repeat(7, 1fr)",
                textAlign: "center",
                fontSize: 11,
                fontWeight: 600,
                color: "#71717a",
                marginBottom: 8,
              }}>
                {["Seg", "Ter", "Qua", "Qui", "Sex", "Sáb", "Dom"].map((d, i) => (
                  <span key={i}>{d}</span>
                ))}
              </div>

              {/* Day cells */}
              <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: 4 }}>
                {renderMobileCalendarCells()}
              </div>
            </div>

            {/* Selected Day Agenda */}
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <span style={{ fontSize: 14, fontWeight: 700, color: "#fff" }}>
                  {selectedDate.toLocaleDateString("pt-BR", { weekday: "short", day: "numeric", month: "short" })}
                </span>
                <span style={{ fontSize: 12, color: "#a1a1aa" }}>
                  {selectedDayTasks.length} {selectedDayTasks.length === 1 ? "tarefa" : "tarefas"}
                </span>
              </div>

              {selectedDayTasks.length > 0 ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {selectedDayTasks.map(task => (
                    <div
                      key={task.id}
                      onClick={() => handleOpenTask(task)}
                      style={{
                        backgroundColor: "#18181c",
                        border: "1px solid rgba(255,255,255,0.08)",
                        borderRadius: 10,
                        padding: "12px 14px",
                        display: "flex",
                        flexDirection: "column",
                        gap: 6,
                        cursor: "pointer",
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 10 }}>
                        <span style={{ fontSize: 14, fontWeight: 600, color: "#fafafa", minWidth: 0, flex: 1, overflowWrap: "anywhere" }}>
                          {task.title}
                        </span>
                        <span style={{
                          fontSize: 10,
                          fontWeight: 700,
                          padding: "2px 7px",
                          borderRadius: 6,
                          backgroundColor: `${getPriorityColor(task.priority)}25`,
                          color: getPriorityColor(task.priority),
                          border: `1px solid ${getPriorityColor(task.priority)}40`,
                          flexShrink: 0,
                        }}>
                          {getPriorityLabel(task.priority)}
                        </span>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11, color: "#a1a1aa" }}>
                        <span>Coluna: <strong style={{ color: "#d4d4d8" }}>{task.columnName}</strong></span>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div style={{
                  padding: "24px 16px",
                  textAlign: "center",
                  backgroundColor: "rgba(255,255,255,0.02)",
                  borderRadius: 10,
                  border: "1px dashed rgba(255,255,255,0.08)",
                  color: "#71717a",
                  fontSize: 13,
                }}>
                  Nenhuma tarefa com vencimento nesta data
                </div>
              )}
            </div>
          </div>
        ) : (
          /* Mobile Agenda Full List */
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {monthTasks.length > 0 ? (
              monthTasks.map(task => {
                const taskDate = new Date(task.dueDate);
                return (
                  <div
                    key={task.id}
                    onClick={() => handleOpenTask(task)}
                    style={{
                      backgroundColor: "#18181c",
                      border: "1px solid rgba(255,255,255,0.08)",
                      borderRadius: 10,
                      padding: "12px 14px",
                      display: "flex",
                      flexDirection: "column",
                      gap: 6,
                      cursor: "pointer",
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 10 }}>
                      <span style={{ fontSize: 14, fontWeight: 600, color: "#fafafa", minWidth: 0, flex: 1, overflowWrap: "anywhere" }}>
                        {task.title}
                      </span>
                      <span style={{
                        fontSize: 10,
                        fontWeight: 700,
                        padding: "2px 7px",
                        borderRadius: 6,
                        backgroundColor: `${getPriorityColor(task.priority)}25`,
                        color: getPriorityColor(task.priority),
                        border: `1px solid ${getPriorityColor(task.priority)}40`,
                        flexShrink: 0,
                      }}>
                        {getPriorityLabel(task.priority)}
                      </span>
                    </div>
                    <div className="tabular-nums" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, fontSize: 11, color: "#a1a1aa" }}>
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                        <Clock size={12} />
                        {taskDate.toLocaleDateString("pt-BR", { day: "numeric", month: "short" })}
                      </span>
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{task.columnName}</span>
                    </div>
                  </div>
                );
              })
            ) : (
              <div style={{
                padding: "36px 16px",
                textAlign: "center",
                backgroundColor: "rgba(255,255,255,0.02)",
                borderRadius: 10,
                border: "1px dashed rgba(255,255,255,0.08)",
                color: "#71717a",
                fontSize: 13,
              }}>
                Nenhuma tarefa agendada para {monthNames[currentDate.getMonth()]}.
              </div>
            )}
          </div>
        )
      ) : (
        /* DESKTOP & TABLET VIEW (7-Column Grid) */
        <div style={{
          flexShrink: 0,
          backgroundColor: "#1a1a1a",
          border: "1px solid #242424",
          borderRadius: "10px",
          overflow: "hidden"
        }}>
          {/* Days of week header */}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(7, minmax(0, 1fr))", borderBottom: "1px solid #242424", backgroundColor: "#2b2b2e" }}>
            {["Seg", "Ter", "Qua", "Qui", "Sex", "Sáb", "Dom"].map(day => (
              <div key={day} style={{ padding: "12px 8px", textAlign: "center", fontWeight: "500", color: "#a1a1aa", fontSize: "14px", borderRight: "1px solid #242424" }}>
                {day}
              </div>
            ))}
          </div>

          {/* Calendar grid */}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(7, minmax(0, 1fr))" }}>
            {renderDesktopCells()}
          </div>
        </div>
      )}

      {/* Overflow Day Tasks Sheet (for "+N mais") */}
      <ResponsiveSheet
        open={Boolean(dayOverflowDate)}
        onClose={() => setDayOverflowDate(null)}
        title={dayOverflowDate ? `Tarefas em ${dayOverflowDate.toLocaleDateString("pt-BR", { day: "numeric", month: "long" })}` : "Tarefas do dia"}
        desktopWidth={440}
        layer="modal"
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {dayOverflowTasks.map(task => (
            <button
              key={task.id}
              type="button"
              className="ios-tap"
              onClick={() => { setDayOverflowDate(null); handleOpenTask(task); }}
              style={{
                width: "100%",
                textAlign: "left",
                backgroundColor: "#1d1d22",
                border: "1px solid rgba(255,255,255,0.08)",
                borderRadius: 10,
                padding: "12px 14px",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
                cursor: "pointer",
                fontFamily: "inherit",
              }}
            >
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ fontSize: 14, fontWeight: 600, color: "#fafafa", overflowWrap: "anywhere" }}>{task.title}</div>
                <div style={{ fontSize: 11, color: "#9ca3af", marginTop: 2 }}>{task.columnName}</div>
              </div>
              <span style={{ fontSize: 10, fontWeight: 700, padding: "2px 8px", borderRadius: 6, backgroundColor: `${getPriorityColor(task.priority)}25`, color: getPriorityColor(task.priority), flexShrink: 0 }}>
                {getPriorityLabel(task.priority)}
              </span>
            </button>
          ))}
        </div>
      </ResponsiveSheet>

      {/* Task Modal on Click — AnimatePresence */}
      <AnimatePresence>
      {selectedTask && (
        <TaskModal
          key="project-calendar-task-modal"
          task={selectedTask}
          colId={selectedColId}
          onClose={() => setSelectedTask(null)}
          onSave={() => {
            setSelectedTask(null);
            loadTasks();
          }}
        />
      )}
      </AnimatePresence>
    </div>
  );
}
