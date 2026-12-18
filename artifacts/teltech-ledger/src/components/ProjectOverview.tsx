import React, { useState, useContext, useEffect, useCallback } from "react";
import { AppContext } from "../TeltechLedger";
import { API } from "../lib/api";
import { CheckCircle, Clock, AlertTriangle, ListTodo, RefreshCw } from "lucide-react";
import { useViewport } from "../hooks/use-mobile";
import { KpiCardSkeleton, ChartPanelSkeleton } from "./skeletons";

export function ProjectOverview() {
  const { activeProject } = useContext(AppContext);
  const { isMobile, isTablet } = useViewport();
  const [stats, setStats] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadStats = useCallback(() => {
    if (!activeProject?.id) return;
    setLoading(true);
    setError(null);
    API.get(`/api/projects/${activeProject.id}/stats`)
      .then((res: any) => {
        setStats(res);
      })
      .catch((err) => {
        console.error(err);
        setError("Não foi possível carregar as estatísticas do projeto.");
      })
      .finally(() => setLoading(false));
  }, [activeProject?.id]);

  useEffect(() => {
    loadStats();
  }, [loadStats]);

  if (loading) {
    return (
      <div className="ios-scroll-y" style={{ display: "flex", flexDirection: "column", padding: isMobile ? "14px calc(14px + var(--sar)) 24px calc(14px + var(--sal))" : "24px", gap: isMobile ? 16 : 24, boxSizing: "border-box" }}>
        <KpiCardSkeleton count={4} isMobile={isMobile} />
        <ChartPanelSkeleton height={220} />
      </div>
    );
  }

  if (error || !stats) {
    return (
      <div className="ios-scroll-y" style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: 24, gap: 12, textAlign: "center", color: "#a1a1aa" }}>
        <AlertTriangle size={32} color="#f87171" />
        <p style={{ margin: 0, fontSize: 14, color: "#e4e4e7" }}>{error || "Dados indisponíveis."}</p>
        <button
          type="button"
          className="ios-tap"
          onClick={loadStats}
          style={{ minHeight: 44, padding: "10px 18px", borderRadius: 10, background: "rgba(124,90,194,0.16)", border: "1px solid rgba(124,90,194,0.35)", color: "#c4b5fd", fontSize: 13, fontWeight: 600, cursor: "pointer", display: "inline-flex", alignItems: "center", gap: 8 }}
        >
          <RefreshCw size={14} /> Tentar novamente
        </button>
      </div>
    );
  }

  const radius = isMobile ? 54 : 62;
  const stroke = isMobile ? 9 : 11;
  const normalizedRadius = radius - stroke / 2;
  const circumference = normalizedRadius * 2 * Math.PI;
  const pct = Math.max(0, Math.min(100, Number(stats.completionPercentage) || 0));
  const strokeDashoffset = circumference - (pct / 100) * circumference;

  return (
    <div
      className="ios-scroll-y"
      style={{
        display: "flex",
        flexDirection: "column",
        padding: isMobile ? "14px calc(14px + var(--sar)) 36px calc(14px + var(--sal))" : "24px",
        color: "#fafafa",
        gap: isMobile ? "16px" : "24px",
        boxSizing: "border-box",
      }}
    >
      <h2 style={{ margin: 0, fontSize: isMobile ? "20px" : "24px", fontWeight: "700" }}>Visão Geral</h2>

      {/* Top Stats Cards */}
      <div style={{
        display: "grid",
        gridTemplateColumns: isMobile ? "repeat(2, minmax(0, 1fr))" : "repeat(auto-fit, minmax(200px, 1fr))",
        gap: isMobile ? "10px" : "16px",
      }}>

        {/* Total Tasks */}
        <div style={{
          backgroundColor: "#1a1a1a",
          border: "1px solid #242424",
          borderRadius: "10px",
          padding: isMobile ? "12px" : "16px",
          display: "flex",
          flexDirection: isMobile ? "column" : "row",
          alignItems: isMobile ? "stretch" : "center",
          gap: isMobile ? "10px" : "16px",
          minWidth: 0,
        }}>
          {isMobile ? (
            <>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <div style={{ width: 34, height: 34, backgroundColor: "#2b2b2e", borderRadius: "8px", color: "#a1a1aa", flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center" }}>
                  <ListTodo size={18} />
                </div>
                <div className="tabular-nums" style={{ fontSize: "22px", fontWeight: "bold" }}>{stats.totalTasks}</div>
              </div>
              <div style={{ color: "#a1a1aa", fontSize: "12.5px", fontWeight: 500 }}>Total</div>
            </>
          ) : (
            <>
              <div style={{ padding: "12px", backgroundColor: "#2b2b2e", borderRadius: "8px", color: "#a1a1aa", flexShrink: 0, display: "flex" }}>
                <ListTodo size={24} />
              </div>
              <div style={{ minWidth: 0 }}>
                <div style={{ color: "#a1a1aa", fontSize: "14px", marginBottom: "2px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>Total</div>
                <div className="tabular-nums" style={{ fontSize: "24px", fontWeight: "bold" }}>{stats.totalTasks}</div>
              </div>
            </>
          )}
        </div>

        {/* Completed Tasks */}
        <div style={{
          backgroundColor: "#1a1a1a",
          border: "1px solid #242424",
          borderRadius: "10px",
          padding: isMobile ? "12px" : "16px",
          display: "flex",
          flexDirection: isMobile ? "column" : "row",
          alignItems: isMobile ? "stretch" : "center",
          gap: isMobile ? "10px" : "16px",
          minWidth: 0,
        }}>
          {isMobile ? (
            <>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <div style={{ width: 34, height: 34, backgroundColor: "rgba(16, 185, 129, 0.1)", borderRadius: "8px", color: "#10B981", flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center" }}>
                  <CheckCircle size={18} />
                </div>
                <div className="tabular-nums" style={{ fontSize: "22px", fontWeight: "bold", color: "#10B981" }}>{stats.completedTasks}</div>
              </div>
              <div style={{ color: "#a1a1aa", fontSize: "12.5px", fontWeight: 500 }}>Concluídas</div>
            </>
          ) : (
            <>
              <div style={{ padding: "12px", backgroundColor: "rgba(16, 185, 129, 0.1)", borderRadius: "8px", color: "#10B981", flexShrink: 0, display: "flex" }}>
                <CheckCircle size={24} />
              </div>
              <div style={{ minWidth: 0 }}>
                <div style={{ color: "#a1a1aa", fontSize: "14px", marginBottom: "2px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>Concluídas</div>
                <div className="tabular-nums" style={{ fontSize: "24px", fontWeight: "bold", color: "#10B981" }}>{stats.completedTasks}</div>
              </div>
            </>
          )}
        </div>

        {/* In Progress Tasks */}
        <div style={{
          backgroundColor: "#1a1a1a",
          border: "1px solid #242424",
          borderRadius: "10px",
          padding: isMobile ? "12px" : "16px",
          display: "flex",
          flexDirection: isMobile ? "column" : "row",
          alignItems: isMobile ? "stretch" : "center",
          gap: isMobile ? "10px" : "16px",
          minWidth: 0,
        }}>
          {isMobile ? (
            <>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <div style={{ width: 34, height: 34, backgroundColor: "rgba(59, 130, 246, 0.1)", borderRadius: "8px", color: "#3b82f6", flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center" }}>
                  <Clock size={18} />
                </div>
                <div className="tabular-nums" style={{ fontSize: "22px", fontWeight: "bold", color: "#3b82f6" }}>{Math.max(0, stats.totalTasks - stats.completedTasks)}</div>
              </div>
              <div style={{ color: "#a1a1aa", fontSize: "12.5px", fontWeight: 500 }}>Em Progresso</div>
            </>
          ) : (
            <>
              <div style={{ padding: "12px", backgroundColor: "rgba(59, 130, 246, 0.1)", borderRadius: "8px", color: "#3b82f6", flexShrink: 0, display: "flex" }}>
                <Clock size={24} />
              </div>
              <div style={{ minWidth: 0 }}>
                <div style={{ color: "#a1a1aa", fontSize: "14px", marginBottom: "2px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>Em Progresso</div>
                <div className="tabular-nums" style={{ fontSize: "24px", fontWeight: "bold", color: "#3b82f6" }}>{Math.max(0, stats.totalTasks - stats.completedTasks)}</div>
              </div>
            </>
          )}
        </div>

        {/* Overdue Tasks */}
        <div style={{
          backgroundColor: "#1a1a1a",
          border: stats.overdueTasks > 0 ? "1px solid rgba(239, 68, 68, 0.5)" : "1px solid #242424",
          borderRadius: "10px",
          padding: isMobile ? "12px" : "16px",
          display: "flex",
          flexDirection: isMobile ? "column" : "row",
          alignItems: isMobile ? "stretch" : "center",
          gap: isMobile ? "10px" : "16px",
          minWidth: 0,
        }}>
          {isMobile ? (
            <>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <div style={{ width: 34, height: 34, backgroundColor: stats.overdueTasks > 0 ? "rgba(239, 68, 68, 0.1)" : "#2b2b2e", borderRadius: "8px", color: stats.overdueTasks > 0 ? "#ef4444" : "#a1a1aa", flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center" }}>
                  <AlertTriangle size={18} />
                </div>
                <div className="tabular-nums" style={{ fontSize: "22px", fontWeight: "bold", color: stats.overdueTasks > 0 ? "#ef4444" : "#fafafa" }}>{stats.overdueTasks}</div>
              </div>
              <div style={{ color: "#a1a1aa", fontSize: "12.5px", fontWeight: 500 }}>Atrasadas</div>
            </>
          ) : (
            <>
              <div style={{ padding: "12px", backgroundColor: stats.overdueTasks > 0 ? "rgba(239, 68, 68, 0.1)" : "#2b2b2e", borderRadius: "8px", color: stats.overdueTasks > 0 ? "#ef4444" : "#a1a1aa", flexShrink: 0, display: "flex" }}>
                <AlertTriangle size={24} />
              </div>
              <div style={{ minWidth: 0 }}>
                <div style={{ color: "#a1a1aa", fontSize: "14px", marginBottom: "2px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>Atrasadas</div>
                <div className="tabular-nums" style={{ fontSize: "24px", fontWeight: "bold", color: stats.overdueTasks > 0 ? "#ef4444" : "#fafafa" }}>{stats.overdueTasks}</div>
              </div>
            </>
          )}
        </div>

      </div>

      <div style={{ display: "grid", gridTemplateColumns: isMobile || isTablet ? "1fr" : "1fr 1fr", gap: isMobile ? "16px" : "24px", marginTop: "4px" }}>

        {/* Progress Ring */}
        <div style={{ backgroundColor: "#1a1a1a", border: "1px solid #242424", borderRadius: "10px", padding: isMobile ? "18px" : "24px", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", minWidth: 0 }}>
          <h3 style={{ margin: "0 0 20px 0", fontSize: "16px", fontWeight: "600", alignSelf: "flex-start" }}>Progresso Geral</h3>

          <div style={{ position: "relative", width: radius * 2, height: radius * 2, display: "flex", alignItems: "center", justifyContent: "center" }}>
            <svg height={radius * 2} width={radius * 2} style={{ position: "absolute", transform: "rotate(-90deg)" }}>
              <circle
                stroke="#2b2b2e"
                fill="transparent"
                strokeWidth={stroke}
                r={normalizedRadius}
                cx={radius}
                cy={radius}
              />
              <circle
                stroke="#7C5AC2"
                fill="transparent"
                strokeWidth={stroke}
                strokeDasharray={circumference + " " + circumference}
                style={{ strokeDashoffset, transition: "stroke-dashoffset 0.5s ease-in-out" }}
                strokeLinecap="round"
                r={normalizedRadius}
                cx={radius}
                cy={radius}
              />
            </svg>
            <div className="tabular-nums" style={{ position: "absolute", fontSize: isMobile ? "22px" : "26px", fontWeight: "bold", color: "#fafafa" }}>
              {pct}%
            </div>
          </div>
          <div className="tabular-nums" style={{ marginTop: "18px", color: "#a1a1aa", fontSize: "13px" }}>
            {stats.completedTasks} de {stats.totalTasks} tarefas concluídas
          </div>
        </div>

        {/* Tasks by Column & Priority */}
        <div style={{ display: "flex", flexDirection: "column", gap: isMobile ? "16px" : "24px", minWidth: 0 }}>

          <div style={{ backgroundColor: "#1a1a1a", border: "1px solid #242424", borderRadius: "10px", padding: isMobile ? "16px" : "24px", minWidth: 0 }}>
            <h3 style={{ margin: "0 0 16px 0", fontSize: "16px", fontWeight: "600" }}>Tarefas por Coluna</h3>
            <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
              {(stats.tasksByColumn || []).map((col: any) => {
                const maxCount = Math.max(...(stats.tasksByColumn || []).map((c: any) => c.count), 1);
                const widthPercent = (col.count / maxCount) * 100;

                return (
                  <div key={col.id} style={{ minWidth: 0 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", gap: 8, marginBottom: "4px", fontSize: "13px" }}>
                      <span style={{ color: "#a1a1aa", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{col.title}</span>
                      <span className="tabular-nums" style={{ fontWeight: "500", flexShrink: 0 }}>{col.count}</span>
                    </div>
                    <div style={{ width: "100%", height: "8px", backgroundColor: "#2b2b2e", borderRadius: "4px", overflow: "hidden" }}>
                      <div className="progress-bar-gpu" style={{
                        height: "100%",
                        width: "100%",
                        transform: `scaleX(${Math.max(0, Math.min(1, widthPercent / 100))})`,
                        backgroundColor: activeProject?.color || "#7C5AC2",
                        borderRadius: "4px",
                      }} />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div style={{ backgroundColor: "#1a1a1a", border: "1px solid #242424", borderRadius: "10px", padding: isMobile ? "16px" : "24px", minWidth: 0 }}>
            <h3 style={{ margin: "0 0 16px 0", fontSize: "16px", fontWeight: "600" }}>Tarefas por Prioridade</h3>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "12px" }}>

              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                <div style={{ width: "12px", height: "12px", borderRadius: "50%", backgroundColor: "#ef4444", flexShrink: 0 }} />
                <span style={{ fontSize: "13px", color: "#a1a1aa", flex: 1 }}>Urgente</span>
                <span className="tabular-nums" style={{ fontWeight: "600" }}>{stats.tasksByPriority?.urgent || 0}</span>
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                <div style={{ width: "12px", height: "12px", borderRadius: "50%", backgroundColor: "#f59e0b", flexShrink: 0 }} />
                <span style={{ fontSize: "13px", color: "#a1a1aa", flex: 1 }}>Alta</span>
                <span className="tabular-nums" style={{ fontWeight: "600" }}>{stats.tasksByPriority?.high || 0}</span>
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                <div style={{ width: "12px", height: "12px", borderRadius: "50%", backgroundColor: "#3b82f6", flexShrink: 0 }} />
                <span style={{ fontSize: "13px", color: "#a1a1aa", flex: 1 }}>Normal</span>
                <span className="tabular-nums" style={{ fontWeight: "600" }}>{stats.tasksByPriority?.normal || 0}</span>
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                <div style={{ width: "12px", height: "12px", borderRadius: "50%", backgroundColor: "#4a4a4a", flexShrink: 0 }} />
                <span style={{ fontSize: "13px", color: "#a1a1aa", flex: 1 }}>Baixa</span>
                <span className="tabular-nums" style={{ fontWeight: "600" }}>{stats.tasksByPriority?.low || 0}</span>
              </div>

            </div>
          </div>

        </div>

      </div>

    </div>
  );
}
