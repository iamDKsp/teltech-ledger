import React, { useEffect, useState, useContext } from "react";
import { useLocation } from "wouter";
import { API } from "../lib/api";
import { useAuth } from "../lib/auth-context";
import { 
  CalendarCheck, 
  AlertTriangle, 
  CheckCircle2, 
  FolderKanban,
  Plus,
  Folder,
  CheckSquare,
  Clock,
  DollarSign,
  ChevronRight,
  ArrowUpRight
} from "lucide-react";
import { AppContext } from "../TeltechLedger";
import { format, parseISO } from "date-fns";
import { ptBR } from "date-fns/locale";
import { useViewport } from "../hooks/use-mobile";
import { SlidingTabs } from "../components/motion";
import { InicioDashboardSkeleton } from "../components/skeletons";
import { KpiGrid } from "../components/mobile/KpiGrid";
import { ScrollableTabs } from "../components/mobile/ScrollableTabs";

interface IncomingInstallment {
  id: string;
  description: string;
  amount: number;
  dueDate: string;
  status: string;
  installmentNumber?: number;
  installmentsTotal?: number;
  revenueType?: string;
  paymentMethod?: string;
  clientName?: string;
  projectName?: string;
  projectColor?: string;
  urgencyGroup: "overdue" | "today" | "upcoming_month" | "future_later";
}

interface DashboardData {
  welcomeData: {
    name: string;
    date: string;
  };
  todaysTasks: any[];
  allPendingTasks?: any[];
  todaysStrictCount?: number;
  showingFallbackTasks?: boolean;
  overdueTasksCount: number;
  completedTodayCount: number;
  totalActiveProjectsCount: number;
  recentActivity: any[];
  incomingInstallments?: IncomingInstallment[];
  incomingInstallmentsSummary?: {
    overdueCount: number;
    todayCount: number;
    monthUpcomingCount: number;
    futureLaterCount: number;
    totalCount: number;
    totalAmountCents: number;
  };
}

export function InicioPage() {
  const { user } = useAuth();
  const { isMobile, isPhoneSmall } = useViewport();
  const [, navigate] = useLocation();
  const { setSidebarModule, projects } = useContext(AppContext);
  const [data, setData] = useState<DashboardData | null>(null);
  const [loading, setLoading] = useState(true);
  const [vencimentoFilter, setVencimentoFilter] = useState<"todos" | "overdue" | "today" | "upcoming">("todos");
  const [showAllTasks, setShowAllTasks] = useState(false);

  useEffect(() => {
    async function loadData() {
      try {
        const response = await API.get("/dashboard");
        setData(response);
      } catch (error) {
        console.error("Failed to load dashboard data", error);
      } finally {
        setLoading(false);
      }
    }
    loadData();
  }, []);

  if (loading || !data) {
    return <InicioDashboardSkeleton isMobile={isMobile} />;
  }

  const hour = new Date().getHours();
  let greeting = "Bom dia";
  if (hour >= 12 && hour < 18) greeting = "Boa tarde";
  else if (hour >= 18) greeting = "Boa noite";

  const formattedDate = format(new Date(), "EEEE, d 'de' MMMM 'de' yyyy", { locale: ptBR });
  // Capitalize first letter of day
  const displayDate = formattedDate.charAt(0).toUpperCase() + formattedDate.slice(1);

  const formatBRL = (cents: number) => {
    return new Intl.NumberFormat("pt-BR", {
      style: "currency",
      currency: "BRL",
    }).format((cents || 0) / 100);
  };

  const allInstallments = data.incomingInstallments || [];
  const overdueCount = data.incomingInstallmentsSummary?.overdueCount ?? allInstallments.filter(i => i.urgencyGroup === "overdue").length;
  const todayCount = data.incomingInstallmentsSummary?.todayCount ?? allInstallments.filter(i => i.urgencyGroup === "today").length;
  const monthUpcomingCount = data.incomingInstallmentsSummary?.monthUpcomingCount ?? allInstallments.filter(i => i.urgencyGroup === "upcoming_month").length;

  const filteredInstallments = allInstallments.filter(item => {
    if (vencimentoFilter === "overdue") return item.urgencyGroup === "overdue";
    if (vencimentoFilter === "today") return item.urgencyGroup === "today";
    if (vencimentoFilter === "upcoming") return item.urgencyGroup === "upcoming_month" || item.urgencyGroup === "future_later";
    return true;
  });

  const getPriorityColor = (priority: string) => {
    switch (priority) {
      case "urgent": return "#ef4444";
      case "high": return "#f59e0b";
      case "normal": return "#3b82f6";
      case "low": return "#888";
      default: return "#888";
    }
  };

  const getPriorityLabel = (priority: string) => {
    switch (priority) {
      case "urgent": return "Urgente";
      case "high": return "Alta";
      case "normal": return "Normal";
      case "low": return "Baixa";
      default: return "Normal";
    }
  };

  const todayDateKey = format(new Date(), "yyyy-MM-dd");
  const formatTaskDueInfo = (task: any) => {
    if (!task.dueDate) {
      return { label: "Sem prazo", color: "#71717a" };
    }
    const dateKey = new Date(task.dueDate).toISOString().slice(0, 10);
    const parsedDate = new Date(dateKey + "T12:00:00");
    const shortDate = format(parsedDate, "dd 'de' MMM", { locale: ptBR });

    if (dateKey === todayDateKey) {
      return { label: "Hoje", color: "#f59e0b" };
    }
    if (dateKey < todayDateKey) {
      return { label: `Atrasada • ${shortDate}`, color: "#ef4444" };
    }
    return { label: shortDate, color: "#a1a1aa" };
  };

  const displayedTasks = showAllTasks && data.allPendingTasks
    ? data.allPendingTasks
    : data.todaysTasks;

  return (
    <div className="ios-scroll-y responsive-page-pad" style={{
      display: "flex",
      flexDirection: "column",
      width: "100%",
      maxWidth: "100%",
      minWidth: 0,
      boxSizing: "border-box",
      backgroundColor: "#111111",
      color: "#e0e0e0",
      padding: isMobile ? "14px calc(14px + var(--sar)) 36px calc(14px + var(--sal))" : "clamp(16px, 3vw, 32px)",
      gap: isMobile ? "14px" : "24px",
      fontFamily: "'Inter', 'SF Pro Display', -apple-system, 'Segoe UI', sans-serif",
    }}>
      {/* Welcome Banner */}
      <div style={{
        position: "relative",
        flexShrink: 0,
        width: "100%",
        maxWidth: "100%",
        minWidth: 0,
        boxSizing: "border-box",
        padding: isMobile ? "14px" : "clamp(18px, 3vw, 32px)",
        borderRadius: "16px",
        border: "1px solid #242424",
        backgroundColor: "#1a1a1a",
        overflow: "hidden",
        display: "flex",
        justifyContent: "space-between",
        alignItems: "center",
        flexWrap: "wrap",
        gap: isMobile ? "12px" : "16px"
      }}>
        {/* Mesh Gradient Background */}
        <div style={{
          position: "absolute",
          top: 0, left: 0, right: 0, bottom: 0,
          background: "radial-gradient(circle at 15% 50%, rgba(124, 90, 194, 0.15), transparent 25%), radial-gradient(circle at 85% 30%, rgba(16, 185, 129, 0.1), transparent 25%)",
          zIndex: 0
        }} />

        <div style={{
          position: "relative",
          zIndex: 1,
          display: "flex",
          alignItems: "center",
          gap: isMobile ? "12px" : "clamp(14px, 3vw, 22px)",
          minWidth: 0,
          flex: isMobile ? "1 1 100%" : undefined
        }}>
          {/* User Profile Avatar */}
          <div style={{
            width: isMobile ? "52px" : "clamp(64px, 9vw, 82px)",
            height: isMobile ? "52px" : "clamp(64px, 9vw, 82px)",
            borderRadius: "50%",
            background: "linear-gradient(135deg, #7C5AC2 0%, #4F2D8A 100%)",
            border: isMobile ? "2px solid rgba(124, 90, 194, 0.45)" : "3px solid rgba(124, 90, 194, 0.4)",
            boxShadow: "0 8px 24px rgba(124, 90, 194, 0.3)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            overflow: "hidden",
            flexShrink: 0
          }}>
            {user?.avatarUrl ? (
              <img
                src={user.avatarUrl}
                alt={user.name || "Foto de perfil"}
                style={{ width: "100%", height: "100%", objectFit: "cover" }}
              />
            ) : (
              <span style={{ fontSize: isMobile ? "22px" : "clamp(26px, 4vw, 36px)", fontWeight: 700, color: "#fff" }}>
                {(user?.name || data.welcomeData.name || "U")[0]?.toUpperCase()}
              </span>
            )}
          </div>

          <div style={{ minWidth: 0, flex: 1 }}>
            <h1 style={{ margin: "0 0 4px 0", fontSize: isMobile ? "19px" : "clamp(20px, 3.5vw, 28px)", fontWeight: "600", color: "#fafafa", lineHeight: 1.2, overflowWrap: "break-word" }}>
              {greeting}, {user?.name?.split(" ")[0] || data.welcomeData.name?.split(" ")[0] || "Usuário"}!
            </h1>
            <p style={{ margin: 0, color: "#888", fontSize: isMobile ? "12.5px" : "15px", lineHeight: 1.35 }}>
              {displayDate}
            </p>
            <p style={{ margin: "4px 0 0 0", color: "#a1a1aa", fontSize: isMobile ? "12.5px" : "14px", lineHeight: 1.35 }}>
              Aqui está o resumo do seu dia.
            </p>
          </div>
        </div>

        {/* Quick Actions */}
        <div style={{ position: "relative", zIndex: 1, display: "flex", flexWrap: "wrap", gap: "8px", width: isMobile ? "100%" : undefined, minWidth: 0 }}>
          <button
            type="button"
            className="btn-tactile ios-tap"
            onClick={() => {
              if (projects && projects.length > 0) {
                navigate(`/projetos/${projects[0].id}/quadros`);
              } else {
                navigate("/minhas-tarefas");
              }
            }}
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              gap: isMobile ? "6px" : "8px",
              minHeight: 44,
              flex: isMobile ? "0 1 auto" : undefined,
              maxWidth: "100%",
              padding: isMobile ? (isPhoneSmall ? "8px 10px" : "8px 11px") : "10px 14px",
              backgroundColor: "#2b2b2e",
              border: "1px solid #313136",
              borderRadius: "10px",
              color: "#e0e0e0",
              cursor: "pointer",
              fontWeight: "500",
              fontSize: isMobile ? (isPhoneSmall ? 12 : 12.5) : 13,
              whiteSpace: "nowrap",
              transition: "all 0.2s",
            }}
          >
            <Plus size={isMobile ? 15 : 17} style={{ flexShrink: 0 }} />
            <span>Nova Tarefa</span>
          </button>
          
          <button 
            type="button"
            className="btn-tactile ios-tap"
            onClick={() => {
              if (projects && projects.length > 0) {
                navigate(`/projetos/${projects[0].id}/quadros`);
              } else {
                navigate("/projetos");
              }
            }}
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              gap: isMobile ? "6px" : "8px",
              minHeight: 44,
              flex: isMobile ? "0 1 auto" : undefined,
              maxWidth: "100%",
              padding: isMobile ? (isPhoneSmall ? "8px 10px" : "8px 11px") : "10px 14px",
              backgroundColor: "#2b2b2e",
              border: "1px solid #313136",
              borderRadius: "10px",
              color: "#e0e0e0",
              cursor: "pointer",
              fontWeight: "500",
              fontSize: isMobile ? (isPhoneSmall ? 12 : 12.5) : 13,
              whiteSpace: "nowrap",
              transition: "all 0.2s",
            }}
          >
            <Folder size={isMobile ? 15 : 17} style={{ flexShrink: 0 }} />
            <span>Ver Projetos</span>
          </button>

          <button 
            type="button"
            className="btn-tactile ios-tap"
            onClick={() => navigate("/minhas-tarefas")}
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              gap: isMobile ? "6px" : "8px",
              minHeight: 44,
              flex: isMobile ? "0 1 auto" : undefined,
              maxWidth: "100%",
              padding: isMobile ? (isPhoneSmall ? "8px 10px" : "8px 12px") : "10px 16px",
              backgroundColor: "#7C5AC2",
              border: "none",
              borderRadius: "10px",
              color: "#ffffff",
              cursor: "pointer",
              fontWeight: "600",
              fontSize: isMobile ? (isPhoneSmall ? 12 : 12.5) : 13,
              whiteSpace: "nowrap",
              transition: "all 0.2s",
            }}
          >
            <CheckSquare size={isMobile ? 15 : 17} style={{ flexShrink: 0 }} />
            <span>Minhas Tarefas</span>
          </button>
        </div>
      </div>

      {/* Stats Cards */}
      <KpiGrid mobileMode="grid" desktopColumns={4} tabletColumns={2} gap={isMobile ? 10 : 12}>
        {[
          { label: "Tarefas para Hoje", value: data.todaysTasks.length, icon: <CalendarCheck size={isMobile ? 18 : 24} />, iconBg: "rgba(124, 90, 194, 0.12)", iconColor: "#7C5AC2", valColor: "#fafafa" },
          { label: "Atrasadas", value: data.overdueTasksCount, icon: <AlertTriangle size={isMobile ? 18 : 24} />, iconBg: data.overdueTasksCount > 0 ? "rgba(239, 68, 68, 0.12)" : "rgba(124, 90, 194, 0.12)", iconColor: data.overdueTasksCount > 0 ? "#ef4444" : "#7C5AC2", valColor: data.overdueTasksCount > 0 ? "#ef4444" : "#fafafa" },
          { label: "Concluídas Hoje", value: data.completedTodayCount, icon: <CheckCircle2 size={isMobile ? 18 : 24} />, iconBg: "rgba(16, 185, 129, 0.12)", iconColor: "#10B981", valColor: "#10B981" },
          { label: "Projetos Ativos", value: data.totalActiveProjectsCount, icon: <FolderKanban size={isMobile ? 18 : 24} />, iconBg: "rgba(124, 90, 194, 0.12)", iconColor: "#7C5AC2", valColor: "#fafafa" },
        ].map((card) => (
          isMobile ? (
            <div
              key={card.label}
              style={{
                backgroundColor: "#161618",
                border: "1px solid #242424",
                borderRadius: "12px",
                padding: "12px",
                display: "flex",
                flexDirection: "column",
                justifyContent: "space-between",
                gap: "10px",
                minWidth: 0,
                width: "100%",
                height: "100%",
                boxSizing: "border-box",
                transition: "border-color 0.2s ease, box-shadow 0.2s ease",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", width: "100%" }}>
                <div style={{ backgroundColor: card.iconBg, width: 34, height: 34, borderRadius: "9px", color: card.iconColor, flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center" }}>
                  {card.icon}
                </div>
                <p className="tabular-nums" style={{ margin: 0, color: card.valColor, fontSize: "22px", fontWeight: "700", lineHeight: 1.1 }}>
                  {card.value}
                </p>
              </div>
              <p style={{ margin: 0, color: "#a1a1aa", fontSize: isPhoneSmall ? "12px" : "12.5px", fontWeight: 500, lineHeight: 1.25 }}>
                {card.label}
              </p>
            </div>
          ) : (
            <div
              key={card.label}
              style={{
                backgroundColor: "#161618",
                border: "1px solid #242424",
                borderRadius: "12px",
                padding: "20px",
                display: "flex",
                alignItems: "center",
                gap: "16px",
                minWidth: 0,
                height: "100%",
                transition: "border-color 0.2s ease, box-shadow 0.2s ease",
              }}
            >
              <div style={{ backgroundColor: card.iconBg, padding: "12px", borderRadius: "10px", color: card.iconColor, flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center" }}>
                {card.icon}
              </div>
              <div style={{ minWidth: 0, flex: 1 }}>
                <p style={{ margin: "0 0 3px 0", color: "#9ca3af", fontSize: "14px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {card.label}
                </p>
                <p className="tabular-nums" style={{ margin: 0, color: card.valColor, fontSize: "24px", fontWeight: "700", lineHeight: 1.15 }}>
                  {card.value}
                </p>
              </div>
            </div>
          )
        ))}
      </KpiGrid>

      {/* ─── Vencimentos & Parcelas a Entrar (Fluxo de Recebimentos Prioritário) ─── */}
      <div style={{
        flexShrink: 0,
        width: "100%",
        maxWidth: "100%",
        minWidth: 0,
        boxSizing: "border-box",
        backgroundColor: "#161618",
        border: overdueCount > 0 ? "1px solid rgba(239, 68, 68, 0.3)" : "1px solid #242424",
        borderRadius: "14px",
        padding: isMobile ? "14px" : "clamp(16px, 2.5vw, 22px)",
        display: "flex",
        flexDirection: "column",
        gap: isMobile ? "12px" : "14px",
        boxShadow: overdueCount > 0 ? "0 4px 24px rgba(239,68,68,0.08)" : "0 4px 20px rgba(0,0,0,0.3)",
        position: "relative",
        overflow: "hidden"
      }}>
        {/* Subtle glow highlight if overdue items exist */}
        {overdueCount > 0 && (
          <div style={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            height: 3,
            background: "linear-gradient(90deg, #ef4444 0%, #f59e0b 100%)"
          }} />
        )}

        {/* Section Header */}
        <div style={{
          display: "flex",
          flexDirection: isMobile ? "column" : "row",
          justifyContent: "space-between",
          alignItems: isMobile ? "stretch" : "center",
          flexWrap: isMobile ? "nowrap" : "wrap",
          gap: isMobile ? "12px" : "10px",
          width: "100%",
          minWidth: 0,
        }}>
          <div style={{ display: "flex", alignItems: "flex-start", gap: "10px", minWidth: 0, flex: isMobile ? undefined : "1 1 260px" }}>
            <div style={{
              width: isMobile ? 34 : 36,
              height: isMobile ? 34 : 36,
              borderRadius: 10,
              background: overdueCount > 0 
                ? "linear-gradient(135deg, #ef4444 0%, #b91c1c 100%)" 
                : "linear-gradient(135deg, #10B981 0%, #059669 100%)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: "#fff",
              boxShadow: overdueCount > 0 ? "0 4px 12px rgba(239,68,68,0.3)" : "0 4px 12px rgba(16,185,129,0.3)",
              flexShrink: 0
            }}>
              <DollarSign size={isMobile ? 18 : 20} />
            </div>
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <h2 style={{ margin: 0, fontSize: isMobile ? "15.5px" : "17px", fontWeight: "700", color: "#fafafa", lineHeight: 1.25 }}>
                  Vencimentos & Parcelas a Entrar
                </h2>
                {allInstallments.length > 0 && (
                  <span style={{
                    fontSize: 11,
                    fontWeight: 700,
                    padding: "2px 8px",
                    borderRadius: 12,
                    whiteSpace: "nowrap",
                    flexShrink: 0,
                    background: overdueCount > 0 ? "rgba(239,68,68,0.18)" : "rgba(16,185,129,0.18)",
                    color: overdueCount > 0 ? "#f87171" : "#10b981",
                    border: `1px solid ${overdueCount > 0 ? "rgba(239,68,68,0.35)" : "rgba(16,185,129,0.35)"}`
                  }}>
                    {overdueCount > 0 ? `${overdueCount} atrasada(s)` : `${allInstallments.length} prevista(s)`}
                  </span>
                )}
              </div>
              <p style={{ margin: "3px 0 0 0", fontSize: "12px", color: "#888", lineHeight: 1.4 }}>
                {overdueCount > 0 
                  ? "Atenção: cobranças vencidas aguardando liquidação prioritária"
                  : todayCount > 0 
                    ? "Parcelas com previsão de recebimento para hoje"
                    : "Previsão de receitas e parcelas do mês organizadas por vencimento"}
              </p>
            </div>
          </div>

          <div style={{
            display: "flex",
            alignItems: "center",
            justifyContent: isMobile ? "space-between" : "flex-end",
            gap: 8,
            flexWrap: "wrap",
            width: isMobile ? "100%" : undefined,
            minWidth: 0,
          }}>
            {data.incomingInstallmentsSummary?.totalAmountCents !== undefined && (
              <span className="tabular-nums" style={{
                fontSize: isMobile ? 14 : 13,
                fontWeight: 700,
                color: "#10b981",
                background: "rgba(16,185,129,0.1)",
                padding: isMobile ? "8px 12px" : "6px 10px",
                borderRadius: 8,
                border: "1px solid rgba(16,185,129,0.2)",
                whiteSpace: "nowrap",
                flexShrink: 0,
              }}>
                {formatBRL(data.incomingInstallmentsSummary.totalAmountCents)}
              </span>
            )}
            <button
              type="button"
              className="ios-tap"
              onClick={() => navigate("/financeiro")}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "5px",
                minHeight: isMobile ? 44 : 34,
                padding: isMobile ? "8px 14px" : "6px 12px",
                borderRadius: "9px",
                background: "rgba(255,255,255,0.06)",
                border: "1px solid rgba(255,255,255,0.12)",
                color: "#e4e4e7",
                fontSize: "12.5px",
                fontWeight: "600",
                cursor: "pointer",
                transition: "all 0.15s ease",
                whiteSpace: "nowrap",
                flexShrink: 0,
              }}
            >
              <span>Financeiro</span>
              <ChevronRight size={14} />
            </button>
          </div>
        </div>

        {/* Filter Chips — SlidingTabs estilo iOS */}
        {allInstallments.length > 1 && (overdueCount > 0 || todayCount > 0) && (
          <div style={{ width: "100%", maxWidth: "100%", minWidth: 0 }}>
            <ScrollableTabs
              activeKey={vencimentoFilter}
              fadeColor="#161618"
              gap={0}
              padding="0"
              ariaLabel="Filtrar vencimentos"
            >
              <SlidingTabs
                layoutId="inicio-vencimentos-filter"
                variant="pill"
                size="sm"
                value={vencimentoFilter}
                onChange={(v) => setVencimentoFilter(v)}
                containerStyle={{ width: "fit-content" }}
                buttonStyle={isMobile ? { minHeight: 38, padding: "7px 11px", fontSize: 12, whiteSpace: "nowrap" } : undefined}
                items={[
                  { id: "todos" as const, label: `Todas (${allInstallments.length})` },
                  ...(overdueCount > 0
                    ? [{ id: "overdue" as const, label: `Atrasadas (${overdueCount})`, accentColor: "#f87171", activeBg: "rgba(239,68,68,0.22)", activeBorder: "rgba(239,68,68,0.45)" }]
                    : []),
                  ...(todayCount > 0
                    ? [{ id: "today" as const, label: `Hoje (${todayCount})`, accentColor: "#fbbf24", activeBg: "rgba(245,158,11,0.22)", activeBorder: "rgba(245,158,11,0.45)" }]
                    : []),
                  ...(monthUpcomingCount > 0
                    ? [{ id: "upcoming" as const, label: `No Mês (${monthUpcomingCount})`, accentColor: "#93c5fd", activeBg: "rgba(59,130,246,0.22)", activeBorder: "rgba(59,130,246,0.45)" }]
                    : []),
                ]}
              />
            </ScrollableTabs>
          </div>
        )}

        {/* List of Incoming Installments */}
        <div style={{ display: "flex", flexDirection: "column", gap: "8px", width: "100%", minWidth: 0 }}>
          {filteredInstallments.length === 0 ? (
            <div style={{
              textAlign: "center",
              color: "#888",
              padding: "20px 16px",
              background: "rgba(255,255,255,0.02)",
              borderRadius: "10px",
              border: "1px dashed rgba(255,255,255,0.08)"
            }}>
              <CheckCircle2 size={24} style={{ color: "#10b981", margin: "0 auto 6px auto" }} />
              <p style={{ margin: 0, fontSize: "14px", color: "#ddd", fontWeight: 600 }}>
                Nenhum vencimento pendente no período
              </p>
              <p style={{ margin: "4px 0 0 0", fontSize: "12px", color: "#777" }}>
                Todos os recebimentos deste mês estão devidamente liquidados.
              </p>
            </div>
          ) : (
            filteredInstallments.slice(0, 6).map(item => {
              const isOverdue = item.urgencyGroup === "overdue";
              const isToday = item.urgencyGroup === "today";
              const dateStr = item.dueDate ? format(new Date(item.dueDate), "dd/MM/yyyy") : "--";

              return (
                <div
                  key={item.id}
                  onClick={() => navigate("/financeiro")}
                  style={{
                    display: "flex",
                    flexDirection: isMobile ? "column" : "row",
                    alignItems: isMobile ? "stretch" : "center",
                    justifyContent: "space-between",
                    padding: isMobile ? "12px" : "10px 14px",
                    backgroundColor: isOverdue ? "rgba(239,68,68,0.06)" : "#202024",
                    border: `1px solid ${isOverdue ? "rgba(239,68,68,0.25)" : "rgba(255,255,255,0.08)"}`,
                    borderRadius: "10px",
                    cursor: "pointer",
                    transition: "all 0.15s ease",
                    gap: "10px",
                    flexWrap: isMobile ? "nowrap" : "wrap",
                    width: "100%",
                    maxWidth: "100%",
                    minWidth: 0,
                    boxSizing: "border-box",
                    overflow: "hidden",
                  }}
                  onMouseOver={(e) => {
                    e.currentTarget.style.borderColor = isOverdue ? "rgba(239,68,68,0.5)" : "#4a4a52";
                    e.currentTarget.style.backgroundColor = isOverdue ? "rgba(239,68,68,0.1)" : "#28282d";
                  }}
                  onMouseOut={(e) => {
                    e.currentTarget.style.borderColor = isOverdue ? "rgba(239,68,68,0.25)" : "rgba(255,255,255,0.08)";
                    e.currentTarget.style.backgroundColor = isOverdue ? "rgba(239,68,68,0.06)" : "#202024";
                  }}
                >
                  <div style={{ display: "flex", alignItems: isMobile ? "flex-start" : "center", gap: "10px", minWidth: 0, flex: isMobile ? undefined : "1 1 200px", width: isMobile ? "100%" : undefined }}>
                    <div style={{
                      width: "4px",
                      height: isMobile ? "auto" : "32px",
                      minHeight: "32px",
                      alignSelf: isMobile ? "stretch" : undefined,
                      borderRadius: "2px",
                      backgroundColor: isOverdue ? "#ef4444" : (isToday ? "#f59e0b" : "#10b981"),
                      flexShrink: 0
                    }} />

                    <div style={{ display: "flex", flexDirection: "column", gap: "3px", minWidth: 0, flex: 1 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", minWidth: 0 }}>
                        <span style={{ fontSize: "14px", fontWeight: "700", color: "#fafafa", overflowWrap: "anywhere" }}>
                          {item.clientName || "Cliente"}
                        </span>
                        {item.projectName && (
                          <span style={{
                            fontSize: "11px",
                            padding: "1px 6px",
                            borderRadius: "4px",
                            background: "rgba(255,255,255,0.06)",
                            color: "#a1a1aa",
                            maxWidth: "100%",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}>
                            {item.projectName}
                          </span>
                        )}
                        {item.installmentNumber && item.installmentsTotal && (
                          <span className="tabular-nums" style={{
                            fontSize: "10px",
                            padding: "1px 5px",
                            borderRadius: "4px",
                            background: "rgba(124,90,194,0.18)",
                            color: "#c4b5fd",
                            fontWeight: 600,
                            whiteSpace: "nowrap",
                          }}>
                            Parcela {item.installmentNumber}/{item.installmentsTotal}
                          </span>
                        )}
                      </div>
                      <span style={isMobile ? {
                        fontSize: "12px",
                        color: "#9ca3af",
                        lineHeight: 1.35,
                        overflowWrap: "anywhere",
                        display: "-webkit-box",
                        WebkitLineClamp: 2,
                        WebkitBoxOrient: "vertical",
                        overflow: "hidden",
                      } : {
                        fontSize: "12px",
                        color: "#888",
                        maxWidth: "100%",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}>
                        {item.description}
                      </span>
                    </div>
                  </div>

                  <div style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "10px",
                    justifyContent: "space-between",
                    width: isMobile ? "100%" : undefined,
                    paddingTop: isMobile ? "8px" : undefined,
                    borderTop: isMobile ? "1px solid rgba(255,255,255,0.06)" : undefined,
                    flexShrink: 0,
                  }}>
                    <div style={{ textAlign: isMobile ? "left" : "right", minWidth: 0 }}>
                      <div className="tabular-nums" style={{ fontSize: "15px", fontWeight: "800", color: isOverdue ? "#f87171" : "#10b981", letterSpacing: "-0.01em", whiteSpace: "nowrap" }}>
                        {formatBRL(item.amount)}
                      </div>
                      <div className="tabular-nums" style={{ fontSize: "11px", color: "#888", whiteSpace: "nowrap" }}>
                        {dateStr}
                      </div>
                    </div>

                    <span style={{
                      fontSize: "11px",
                      fontWeight: 700,
                      padding: "4px 9px",
                      borderRadius: "6px",
                      whiteSpace: "nowrap",
                      flexShrink: 0,
                      backgroundColor: isOverdue 
                        ? "rgba(239,68,68,0.15)" 
                        : (isToday ? "rgba(245,158,11,0.15)" : "rgba(59,130,246,0.15)"),
                      color: isOverdue 
                        ? "#ef4444" 
                        : (isToday ? "#f59e0b" : "#60a5fa"),
                      border: `1px solid ${isOverdue ? "rgba(239,68,68,0.3)" : (isToday ? "rgba(245,158,11,0.3)" : "rgba(59,130,246,0.3)")}`
                    }}>
                      {isOverdue ? "Atrasada" : (isToday ? "Vence Hoje" : "A Vencer")}
                    </span>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Two Column Layout */}
      <div style={{ display: "flex", gap: isMobile ? "14px" : "20px", flexWrap: "wrap", flexShrink: 0, width: "100%", maxWidth: "100%", minWidth: 0 }}>
        
        {/* Left Column - Today's Tasks */}
        <div style={{
          flex: isMobile ? "1 1 100%" : "1 1 320px",
          minWidth: 0,
          width: isMobile ? "100%" : undefined,
          maxWidth: "100%",
          boxSizing: "border-box",
          backgroundColor: "#1a1a1a",
          border: "1px solid #242424",
          borderRadius: "12px",
          padding: isMobile ? "14px" : "20px",
          display: "flex",
          flexDirection: "column",
          gap: "14px"
        }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "10px", flexWrap: "wrap", minWidth: 0 }}>
            <div style={{ minWidth: 0, flex: "1 1 180px" }}>
              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <h2 style={{ margin: 0, fontSize: isMobile ? "16px" : "18px", fontWeight: "600", color: "#fafafa" }}>Tarefas de Hoje</h2>
                {data.showingFallbackTasks && (
                  <span style={{
                    fontSize: "11px",
                    fontWeight: 600,
                    padding: "2px 8px",
                    borderRadius: "12px",
                    backgroundColor: "rgba(124, 90, 194, 0.16)",
                    color: "#c4b5fd",
                    border: "1px solid rgba(124, 90, 194, 0.3)",
                    whiteSpace: "nowrap",
                  }}>
                    Próximas por vencimento
                  </span>
                )}
              </div>
              {data.showingFallbackTasks && (
                <p style={{ margin: "4px 0 0 0", fontSize: "12px", color: "#888", lineHeight: 1.4 }}>
                  Nenhuma tarefa agendada para hoje — exibindo pendentes da mais próxima de vencer até a mais distante.
                </p>
              )}
            </div>

            {(data.todaysStrictCount || 0) > 0 && (data.allPendingTasks?.length || 0) > (data.todaysStrictCount || 0) && (
              <div style={{ display: "flex", gap: "6px", flexShrink: 0 }}>
                <button
                  type="button"
                  className="ios-tap"
                  onClick={() => setShowAllTasks(false)}
                  style={{
                    minHeight: isMobile ? 44 : 30,
                    padding: "6px 12px",
                    borderRadius: "8px",
                    border: !showAllTasks ? "1px solid #7C5AC2" : "1px solid rgba(255,255,255,0.08)",
                    background: !showAllTasks ? "rgba(124,90,194,0.2)" : "rgba(255,255,255,0.04)",
                    color: !showAllTasks ? "#fff" : "#aaa",
                    fontSize: "12px",
                    fontWeight: 600,
                    cursor: "pointer",
                    whiteSpace: "nowrap",
                  }}
                >
                  Hoje ({data.todaysStrictCount})
                </button>
                <button
                  type="button"
                  className="ios-tap"
                  onClick={() => setShowAllTasks(true)}
                  style={{
                    minHeight: isMobile ? 44 : 30,
                    padding: "6px 12px",
                    borderRadius: "8px",
                    border: showAllTasks ? "1px solid #7C5AC2" : "1px solid rgba(255,255,255,0.08)",
                    background: showAllTasks ? "rgba(124,90,194,0.2)" : "rgba(255,255,255,0.04)",
                    color: showAllTasks ? "#fff" : "#aaa",
                    fontSize: "12px",
                    fontWeight: 600,
                    cursor: "pointer",
                    whiteSpace: "nowrap",
                  }}
                >
                  Todas ({data.allPendingTasks?.length})
                </button>
              </div>
            )}
          </div>
          
          <div style={{ display: "flex", flexDirection: "column", gap: isMobile ? "10px" : "12px", overflowY: isMobile ? "visible" : "auto", minWidth: 0 }}>
            {displayedTasks.length === 0 ? (
              <div style={{ textAlign: "center", color: "#888", padding: "32px 16px" }}>
                <p style={{ margin: 0 }}>Nenhuma tarefa pendente para hoje. Bom trabalho!</p>
              </div>
            ) : (
              displayedTasks.map(task => {
                const dueInfo = formatTaskDueInfo(task);
                return (
                  <div
                    key={task.id}
                    onClick={() => {
                      if (task.projectId) {
                        navigate(`/projetos/${task.projectId}/quadros`);
                      } else {
                        navigate("/minhas-tarefas");
                      }
                    }}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      padding: isMobile ? "12px" : "16px",
                      backgroundColor: "#232326",
                      border: "1px solid #313136",
                      borderRadius: "10px",
                      cursor: "pointer",
                      transition: "all 0.2s",
                      gap: isMobile ? "10px" : "12px",
                      flexWrap: "wrap",
                      width: "100%",
                      minWidth: 0,
                      boxSizing: "border-box",
                    }}
                    onMouseOver={(e) => e.currentTarget.style.borderColor = "#4a4a52"}
                    onMouseOut={(e) => e.currentTarget.style.borderColor = "#313136"}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: "10px", minWidth: 0, flex: "1 1 200px" }}>
                      <div style={{ width: "10px", height: "10px", borderRadius: "50%", backgroundColor: task.projectColor || "#7C5AC2", flexShrink: 0 }} />
                      <div style={{ display: "flex", flexDirection: "column", gap: "3px", minWidth: 0, flex: 1 }}>
                        <span style={{ fontSize: isMobile ? "14px" : "15px", fontWeight: "500", color: "#e0e0e0", overflowWrap: "anywhere", lineHeight: 1.35 }}>{task.title}</span>
                        <span style={{ fontSize: isMobile ? "12px" : "13px", color: "#888", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {task.projectName}{task.columnTitle ? ` • ${task.columnTitle}` : ""}
                        </span>
                      </div>
                    </div>
                    
                    <div style={{ display: "flex", alignItems: "center", gap: isMobile ? "10px" : "16px", flexShrink: 0, flexWrap: "wrap", width: isMobile ? "100%" : undefined, justifyContent: isMobile ? "space-between" : undefined }}>
                      <span style={{
                        fontSize: "12px",
                        padding: "3px 8px",
                        borderRadius: "12px",
                        backgroundColor: `${getPriorityColor(task.priority)}22`,
                        color: getPriorityColor(task.priority),
                        fontWeight: "500",
                        whiteSpace: "nowrap",
                      }}>
                        {getPriorityLabel(task.priority)}
                      </span>
                      <div className="tabular-nums" style={{ display: "flex", alignItems: "center", gap: "6px", color: dueInfo.color, fontSize: "12.5px", fontWeight: task.urgencyGroup === "today" || task.urgencyGroup === "overdue" ? 600 : 400, whiteSpace: "nowrap" }}>
                        <Clock size={14} style={{ flexShrink: 0 }} />
                        <span>{dueInfo.label}</span>
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* Right Column - Recent Activity */}
        <div style={{
          flex: isMobile ? "1 1 100%" : "1 1 280px",
          minWidth: 0,
          width: isMobile ? "100%" : undefined,
          maxWidth: "100%",
          boxSizing: "border-box",
          backgroundColor: "#1a1a1a",
          border: "1px solid #242424",
          borderRadius: "12px",
          padding: isMobile ? "14px" : "24px",
          display: "flex",
          flexDirection: "column",
          gap: "16px"
        }}>
          <h2 style={{ margin: 0, fontSize: isMobile ? "16px" : "18px", fontWeight: "600", color: "#fafafa" }}>Atividade Recente</h2>
          
          <div style={{ display: "flex", flexDirection: "column", gap: "18px", overflowY: isMobile ? "visible" : "auto", paddingRight: isMobile ? 0 : "8px" }}>
            {data.recentActivity.length === 0 ? (
              <div style={{ textAlign: "center", color: "#888", padding: "32px" }}>
                <p>Nenhuma atividade recente.</p>
              </div>
            ) : (
              data.recentActivity.map(activity => {
                const isSystem = !activity.user;
                return (
                  <div key={activity.id} style={{ display: "flex", gap: "12px" }}>
                    <div style={{
                      width: "32px",
                      height: "32px",
                      borderRadius: "50%",
                      backgroundColor: isSystem ? "#2b2b2e" : "#7C5AC2",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      flexShrink: 0,
                      overflow: "hidden"
                    }}>
                      {isSystem ? (
                        <span style={{ fontSize: "12px", color: "#888" }}>Sist.</span>
                      ) : activity.user.avatarUrl ? (
                        <img src={activity.user.avatarUrl} alt={activity.user.name} style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                      ) : (
                        <span style={{ fontSize: "12px", color: "#fff", fontWeight: "600" }}>
                          {activity.user.name.substring(0, 2).toUpperCase()}
                        </span>
                      )}
                    </div>
                    
                    <div style={{ display: "flex", flexDirection: "column", gap: "4px", minWidth: 0, flex: 1 }}>
                      <div style={{ fontSize: "13.5px", color: "#e0e0e0", overflowWrap: "anywhere", lineHeight: 1.45 }}>
                        <span style={{ fontWeight: "600" }}>{isSystem ? "Sistema" : activity.user.name}</span>{" "}
                        {activity.action === "created" && "criou a tarefa"}
                        {activity.action === "moved_to" && "moveu a tarefa"}
                        {activity.action === "added_comment" && "comentou na tarefa"}
                        {activity.action === "changed_priority" && "alterou a prioridade da tarefa"}
                        {!["created", "moved_to", "added_comment", "changed_priority"].includes(activity.action) && activity.action}{" "}
                        <span style={{ fontWeight: "500", color: "#a1a1aa" }}>{activity.task?.title}</span>
                      </div>
                      <div className="tabular-nums" style={{ fontSize: "12px", color: "#888" }}>
                        {format(new Date(activity.createdAt), "dd/MM/yyyy 'às' HH:mm")}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

      </div>
    </div>
  );
}
