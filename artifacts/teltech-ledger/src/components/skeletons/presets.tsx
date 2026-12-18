import * as React from "react";
import { Skeleton } from "./Skeleton";

const cardBoxStyle: React.CSSProperties = {
  background: "var(--skeleton-surface)",
  border: "1px solid var(--skeleton-border)",
  borderRadius: 12,
};

// ─── 1. KPI Cards Skeleton ────────────────────────────────────────────────────

export function KpiCardSkeleton({
  count = 4,
  isMobile = false,
}: {
  count?: number;
  isMobile?: boolean;
}) {
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: isMobile
          ? "repeat(2, minmax(0, 1fr))"
          : `repeat(auto-fit, minmax(${count >= 4 ? 190 : 220}px, 1fr))`,
        gap: isMobile ? 10 : 14,
        width: "100%",
        minWidth: 0,
      }}
    >
      {Array.from({ length: count }).map((_, i) => (
        <div
          key={i}
          style={{
            ...cardBoxStyle,
            padding: isMobile ? "12px 14px" : "16px 18px",
            display: "flex",
            flexDirection: "column",
            gap: 10,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <Skeleton variant="text" width="58%" height={11} />
            <Skeleton variant="rect" width={30} height={30} radius={8} />
          </div>
          <Skeleton variant="text" width="46%" height={24} radius={6} />
          <Skeleton variant="text" width="70%" height={10} />
        </div>
      ))}
    </div>
  );
}

// ─── 2. Table Rows Skeleton ───────────────────────────────────────────────────

export function TableRowSkeleton({
  rows = 6,
  columns = 5,
  withAvatar = true,
  isMobile = false,
}: {
  rows?: number;
  columns?: number;
  withAvatar?: boolean;
  isMobile?: boolean;
}) {
  if (isMobile) {
    return <ListItemSkeleton rows={rows} withAvatar={withAvatar} />;
  }
  return (
    <div
      style={{
        ...cardBoxStyle,
        overflow: "hidden",
        width: "100%",
      }}
    >
      {/* Header strip */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: `2.2fr repeat(${Math.max(1, columns - 1)}, 1fr)`,
          gap: 12,
          padding: "12px 16px",
          borderBottom: "1px solid var(--skeleton-border)",
          background: "rgba(255,255,255,0.015)",
        }}
      >
        {Array.from({ length: columns }).map((_, c) => (
          <Skeleton key={c} variant="text" width={c === 0 ? "45%" : "60%"} height={10} />
        ))}
      </div>
      {/* Rows */}
      {Array.from({ length: rows }).map((_, r) => (
        <div
          key={r}
          style={{
            display: "grid",
            gridTemplateColumns: `2.2fr repeat(${Math.max(1, columns - 1)}, 1fr)`,
            gap: 12,
            alignItems: "center",
            padding: "13px 16px",
            borderBottom: r < rows - 1 ? "1px solid rgba(255,255,255,0.04)" : "none",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
            {withAvatar && <Skeleton variant="circle" width={32} height={32} />}
            <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 6 }}>
              <Skeleton variant="text" width={`${62 + ((r * 13) % 28)}%`} height={13} />
              <Skeleton variant="text" width="44%" height={10} />
            </div>
          </div>
          {Array.from({ length: Math.max(1, columns - 1) }).map((_, c) => (
            <Skeleton
              key={c}
              variant={c === columns - 2 ? "pill" : "text"}
              width={c === columns - 2 ? 72 : `${55 + ((r + c) * 11) % 30}%`}
              height={c === columns - 2 ? 22 : 12}
            />
          ))}
        </div>
      ))}
    </div>
  );
}

// ─── 3. List Items Skeleton ───────────────────────────────────────────────────

export function ListItemSkeleton({
  rows = 5,
  withAvatar = false,
  compact = false,
}: {
  rows?: number;
  withAvatar?: boolean;
  compact?: boolean;
}) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: compact ? 8 : 10, width: "100%" }}>
      {Array.from({ length: rows }).map((_, i) => (
        <div
          key={i}
          style={{
            ...cardBoxStyle,
            padding: compact ? "10px 12px" : "14px 16px",
            display: "flex",
            alignItems: "center",
            gap: 12,
          }}
        >
          {withAvatar ? (
            <Skeleton variant="circle" width={compact ? 34 : 40} height={compact ? 34 : 40} />
          ) : (
            <Skeleton variant="rect" width={10} height={10} radius={99} />
          )}
          <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 7 }}>
            <Skeleton variant="text" width={`${58 + ((i * 17) % 32)}%`} height={compact ? 12 : 14} />
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Skeleton variant="pill" width={68} height={18} />
              <Skeleton variant="text" width={88} height={10} />
            </div>
          </div>
          <Skeleton variant="pill" width={compact ? 54 : 74} height={24} />
        </div>
      ))}
    </div>
  );
}

// ─── 4. Kanban Board Skeleton ─────────────────────────────────────────────────

export function KanbanBoardSkeleton({ isMobile = false }: { isMobile?: boolean }) {
  const colCount = isMobile ? 1 : 4;
  const cardCounts = [3, 4, 2, 3];

  return (
    <div
      style={{
        display: "flex",
        gap: 16,
        alignItems: "flex-start",
        width: "100%",
        overflow: "hidden",
      }}
    >
      {Array.from({ length: colCount }).map((_, colIdx) => (
        <div
          key={colIdx}
          style={{
            width: isMobile ? "100%" : 220,
            minWidth: isMobile ? "100%" : 220,
            display: "flex",
            flexDirection: "column",
            gap: 10,
            flexShrink: 0,
          }}
        >
          {/* Column Header */}
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "2px 4px 6px" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Skeleton variant="text" width={88} height={14} />
              <Skeleton variant="pill" width={42} height={16} />
            </div>
            <Skeleton variant="rect" width={20} height={16} radius={4} />
          </div>

          {/* Task Cards */}
          {Array.from({ length: cardCounts[colIdx % cardCounts.length] }).map((__, cardIdx) => (
            <div
              key={cardIdx}
              style={{
                ...cardBoxStyle,
                padding: "12px",
                display: "flex",
                flexDirection: "column",
                gap: 10,
                borderRadius: 10,
              }}
            >
              <div style={{ display: "flex", gap: 6 }}>
                <Skeleton variant="pill" width={54} height={18} />
                {cardIdx % 2 === 0 && <Skeleton variant="pill" width={66} height={18} />}
              </div>
              <Skeleton variant="text" lines={2} height={12} lastLineWidth="72%" gap={6} />
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: 2 }}>
                <div style={{ display: "flex", gap: 4 }}>
                  <Skeleton variant="circle" width={20} height={20} />
                  <Skeleton variant="circle" width={20} height={20} />
                </div>
                <Skeleton variant="pill" width={52} height={20} />
              </div>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

// ─── 5. Chat Thread Skeleton ──────────────────────────────────────────────────

export function ChatThreadSkeleton({ rows = 6 }: { rows?: number }) {
  const widths = ["56%", "42%", "68%", "38%", "60%", "48%"];
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14, padding: 18, width: "100%" }}>
      {Array.from({ length: rows }).map((_, i) => {
        const isRight = i % 2 === 1;
        return (
          <div
            key={i}
            style={{
              display: "flex",
              justifyContent: isRight ? "flex-end" : "flex-start",
              alignItems: "flex-end",
              gap: 10,
            }}
          >
            {!isRight && <Skeleton variant="circle" width={32} height={32} />}
            <div
              style={{
                ...cardBoxStyle,
                width: widths[i % widths.length],
                maxWidth: 420,
                padding: "12px 14px",
                borderRadius: isRight ? "14px 14px 4px 14px" : "14px 14px 14px 4px",
                display: "flex",
                flexDirection: "column",
                gap: 7,
              }}
            >
              {!isRight && <Skeleton variant="text" width={92} height={10} />}
              <Skeleton variant="text" lines={i % 3 === 0 ? 2 : 1} height={12} lastLineWidth="65%" />
              <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <Skeleton variant="text" width={40} height={9} />
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ─── 6. Chart Panel Skeleton ──────────────────────────────────────────────────

export function ChartPanelSkeleton({ height = 240 }: { height?: number }) {
  const barHeights = [42, 68, 52, 84, 62, 92, 74, 58, 79];
  return (
    <div
      style={{
        ...cardBoxStyle,
        padding: 20,
        display: "flex",
        flexDirection: "column",
        gap: 16,
        width: "100%",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 6, width: "45%" }}>
          <Skeleton variant="text" width="75%" height={15} />
          <Skeleton variant="text" width="52%" height={11} />
        </div>
        <Skeleton variant="pill" width={96} height={26} />
      </div>
      <div
        style={{
          height,
          display: "flex",
          alignItems: "flex-end",
          justifyContent: "space-between",
          gap: 10,
          paddingTop: 12,
        }}
      >
        {barHeights.map((pct, i) => (
          <div key={i} style={{ flex: 1, height: "100%", display: "flex", flexDirection: "column", justifyContent: "flex-end", gap: 8 }}>
            <Skeleton variant="rect" width="100%" height={`${pct}%`} radius="6px 6px 2px 2px" />
            <Skeleton variant="text" width="60%" height={9} style={{ margin: "0 auto" }} />
          </div>
        ))}
      </div>
    </div>
  );
}

// ─── 7. Timeline / Gantt Skeleton ─────────────────────────────────────────────

export function TimelineGanttSkeleton({ isMobile = false }: { isMobile?: boolean }) {
  return (
    <div style={{ flex: 1, display: "flex", flexDirection: "column", height: "100%", background: "#111113" }}>
      {/* Top toolbar */}
      <div
        style={{
          padding: isMobile ? "10px 12px" : "14px 20px",
          borderBottom: "1px solid rgba(255,255,255,0.06)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", gap: 8 }}>
          <Skeleton variant="rect" width={160} height={32} radius={8} />
          {!isMobile && <Skeleton variant="rect" width={140} height={32} radius={8} />}
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <Skeleton variant="rect" width={120} height={32} radius={8} />
          <Skeleton variant="rect" width={96} height={32} radius={8} />
        </div>
      </div>

      {isMobile ? (
        <div style={{ padding: 14 }}>
          <ListItemSkeleton rows={5} />
        </div>
      ) : (
        <div style={{ flex: 1, display: "flex", overflow: "hidden" }}>
          {/* Left task panel */}
          <div style={{ width: 300, borderRight: "1px solid rgba(255,255,255,0.06)", padding: 16, display: "flex", flexDirection: "column", gap: 14 }}>
            {Array.from({ length: 7 }).map((_, i) => (
              <div key={i} style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <Skeleton variant="circle" width={10} height={10} />
                <Skeleton variant="text" width={`${55 + ((i * 19) % 35)}%`} height={13} />
              </div>
            ))}
          </div>
          {/* Right gantt bars */}
          <div style={{ flex: 1, padding: 16, display: "flex", flexDirection: "column", gap: 16 }}>
            {[
              { ml: "4%", w: "28%" },
              { ml: "18%", w: "34%" },
              { ml: "10%", w: "24%" },
              { ml: "36%", w: "30%" },
              { ml: "26%", w: "40%" },
              { ml: "52%", w: "25%" },
              { ml: "14%", w: "32%" },
            ].map((bar, i) => (
              <div key={i} style={{ width: "100%", height: 22, display: "flex", alignItems: "center" }}>
                <div style={{ marginLeft: bar.ml, width: bar.w }}>
                  <Skeleton variant="pill" width="100%" height={20} />
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ─── 8. Calendar Grid Skeleton ────────────────────────────────────────────────

export function CalendarGridSkeleton({ isMobile = false }: { isMobile?: boolean }) {
  return (
    <div style={{ padding: isMobile ? 14 : 24, display: "flex", flexDirection: "column", gap: 16, width: "100%", boxSizing: "border-box" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
        <Skeleton variant="text" width={isMobile ? 120 : 170} height={22} />
        <div style={{ display: "flex", gap: 8 }}>
          <Skeleton variant="rect" width={34} height={34} radius={8} />
          <Skeleton variant="rect" width={68} height={34} radius={8} />
          <Skeleton variant="rect" width={34} height={34} radius={8} />
        </div>
      </div>

      {isMobile ? (
        <ListItemSkeleton rows={5} />
      ) : (
        <div style={{ ...cardBoxStyle, overflow: "hidden" }}>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", borderBottom: "1px solid var(--skeleton-border)", padding: "10px 8px", gap: 8 }}>
            {Array.from({ length: 7 }).map((_, d) => (
              <Skeleton key={d} variant="text" width="40%" height={12} style={{ margin: "0 auto" }} />
            ))}
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)" }}>
            {Array.from({ length: 35 }).map((_, i) => (
              <div
                key={i}
                style={{
                  minHeight: 92,
                  padding: 8,
                  borderRight: "1px solid rgba(255,255,255,0.04)",
                  borderBottom: "1px solid rgba(255,255,255,0.04)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                }}
              >
                <Skeleton variant="text" width={20} height={11} />
                {i % 4 === 1 && <Skeleton variant="rect" width="85%" height={18} radius={5} />}
                {i % 7 === 2 && <Skeleton variant="rect" width="70%" height={18} radius={5} />}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ─── 9. OKR / Goals Skeleton ──────────────────────────────────────────────────

export function GoalOkrCardSkeleton({ count = 3 }: { count?: number }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16, width: "100%" }}>
      {Array.from({ length: count }).map((_, i) => (
        <div key={i} style={{ ...cardBoxStyle, padding: "20px 24px", display: "flex", flexDirection: "column", gap: 14 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16, flexWrap: "wrap" }}>
            <div style={{ flex: 1, minWidth: 200, display: "flex", flexDirection: "column", gap: 8 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <Skeleton variant="rect" width={70} height={20} radius={5} />
                <Skeleton variant="text" width="55%" height={16} />
              </div>
              <Skeleton variant="text" width="38%" height={11} />
            </div>
            <div style={{ width: 150, display: "flex", flexDirection: "column", gap: 6 }}>
              <div style={{ display: "flex", justifyContent: "space-between" }}>
                <Skeleton variant="text" width={54} height={11} />
                <Skeleton variant="text" width={32} height={11} />
              </div>
              <Skeleton variant="pill" width="100%" height={6} />
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

// ─── 10. Modal Detail Skeleton (TaskModal / Contract / Modules) ───────────────

export function ModalDetailSkeleton({
  isMobile = false,
  compact = false,
}: {
  isMobile?: boolean;
  compact?: boolean;
}) {
  if (compact) {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 10, padding: "8px 0", width: "100%" }}>
        <Skeleton variant="text" width="52%" height={14} />
        <Skeleton variant="rect" width="100%" height={44} radius={8} />
        <Skeleton variant="rect" width="100%" height={44} radius={8} />
      </div>
    );
  }

  return (
    <div
      style={{
        flex: 1,
        display: "flex",
        flexDirection: isMobile ? "column" : "row",
        width: "100%",
        overflow: "hidden",
      }}
    >
      {/* Left main panel */}
      <div style={{ flex: isMobile ? "none" : 6, padding: isMobile ? 16 : "24px 28px", display: "flex", flexDirection: "column", gap: 18 }}>
        <Skeleton variant="text" width="76%" height={26} />
        <div style={{ display: "flex", gap: 8 }}>
          <Skeleton variant="pill" width={72} height={24} />
          <Skeleton variant="pill" width={68} height={24} />
          <Skeleton variant="pill" width={80} height={24} />
        </div>
        <div style={{ display: "flex", gap: 14, borderBottom: "1px solid rgba(255,255,255,0.06)", paddingBottom: 10 }}>
          <Skeleton variant="text" width={72} height={13} />
          <Skeleton variant="text" width={96} height={13} />
          <Skeleton variant="text" width={76} height={13} />
        </div>
        <Skeleton variant="rect" width="100%" height={118} radius={10} />
        <Skeleton variant="text" lines={3} height={13} lastLineWidth="55%" gap={10} />
      </div>

      {/* Right sidebar panel */}
      <div
        style={{
          flex: isMobile ? "none" : 4,
          padding: isMobile ? 16 : "24px 22px",
          borderLeft: isMobile ? "none" : "1px solid rgba(255,255,255,0.05)",
          borderTop: isMobile ? "1px solid rgba(255,255,255,0.05)" : "none",
          display: "flex",
          flexDirection: "column",
          gap: 16,
        }}
      >
        {Array.from({ length: 5 }).map((_, i) => (
          <div key={i} style={{ display: "flex", flexDirection: "column", gap: 7 }}>
            <Skeleton variant="text" width={84} height={10} />
            <Skeleton variant="rect" width="100%" height={36} radius={8} />
          </div>
        ))}
      </div>
    </div>
  );
}

// ─── 11. File Grid / List Skeleton ────────────────────────────────────────────

export function FileGridSkeleton({ viewMode = "grid", isMobile = false }: { viewMode?: "grid" | "list"; isMobile?: boolean }) {
  if (viewMode === "list") {
    return (
      <div style={{ padding: isMobile ? 14 : 24, width: "100%", boxSizing: "border-box" }}>
        <ListItemSkeleton rows={5} withAvatar />
      </div>
    );
  }
  return (
    <div style={{ padding: isMobile ? 14 : 24, display: "flex", flexDirection: "column", gap: 16, width: "100%", boxSizing: "border-box" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
        <Skeleton variant="text" width={110} height={24} />
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", width: isMobile ? "100%" : undefined }}>
          <Skeleton variant="rect" width={isMobile ? "100%" : 200} height={36} radius={8} />
          {!isMobile && <Skeleton variant="rect" width={76} height={36} radius={8} />}
        </div>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: isMobile ? "repeat(2, minmax(0, 1fr))" : "repeat(auto-fill, minmax(220px, 1fr))", gap: isMobile ? 10 : 16 }}>
        {Array.from({ length: isMobile ? 4 : 8 }).map((_, i) => (
          <div key={i} style={{ ...cardBoxStyle, padding: isMobile ? 12 : 16, display: "flex", flexDirection: "column", gap: 10, minWidth: 0 }}>
            <Skeleton variant="rect" width={40} height={40} radius={10} />
            <Skeleton variant="text" width="80%" height={14} />
            <Skeleton variant="text" width="45%" height={11} />
          </div>
        ))}
      </div>
    </div>
  );
}

// ─── 12. Page-Level Composed Skeletons ────────────────────────────────────────

export function InicioDashboardSkeleton({ isMobile = false }: { isMobile?: boolean }) {
  return (
    <div className="ios-scroll-y responsive-page-pad" style={{ flex: 1, padding: isMobile ? "14px calc(14px + var(--sar)) 32px calc(14px + var(--sal))" : "clamp(16px, 3vw, 32px)", display: "flex", flexDirection: "column", gap: isMobile ? 14 : 22, width: "100%", boxSizing: "border-box" }}>
      {/* Welcome Banner */}
      <div style={{ ...cardBoxStyle, padding: isMobile ? 14 : "clamp(18px, 3vw, 28px)", borderRadius: 16, display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 14, width: "100%" }}>
        <div style={{ display: "flex", alignItems: "center", gap: isMobile ? 12 : 18, minWidth: 0, flex: 1 }}>
          <Skeleton variant="circle" width={isMobile ? 52 : 74} height={isMobile ? 52 : 74} />
          <div style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 0, flex: 1 }}>
            <Skeleton variant="text" width={isMobile ? "75%" : 240} height={22} />
            <Skeleton variant="text" width={isMobile ? "60%" : 180} height={13} />
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", width: isMobile ? "100%" : undefined }}>
          <Skeleton variant="rect" width={104} height={44} radius={10} />
          <Skeleton variant="rect" width={104} height={44} radius={10} />
        </div>
      </div>
      <KpiCardSkeleton count={4} isMobile={isMobile} />
      <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "1.35fr 1fr", gap: 18 }}>
        <ListItemSkeleton rows={4} />
        <ListItemSkeleton rows={4} compact />
      </div>
    </div>
  );
}

export function PainelGlobalSkeleton({ isMobile = false }: { isMobile?: boolean }) {
  return (
    <div className="responsive-page-pad" style={{ flex: 1, maxWidth: 1400, margin: "0 auto", width: "100%", padding: "clamp(14px, 2.5vw, 28px)", display: "flex", flexDirection: "column", gap: isMobile ? 16 : 24 }}>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <Skeleton variant="text" width={190} height={26} />
        <Skeleton variant="text" width={290} height={13} />
      </div>
      <KpiCardSkeleton count={4} isMobile={isMobile} />
      <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "1.4fr 1fr", gap: 18 }}>
        <ChartPanelSkeleton height={210} />
        <ListItemSkeleton rows={4} withAvatar compact />
      </div>
    </div>
  );
}

export function FinanceCockpitSkeleton({ isMobile = false }: { isMobile?: boolean }) {
  return (
    <div style={{ flex: 1, padding: isMobile ? "12px 14px" : "24px", display: "flex", flexDirection: "column", gap: isMobile ? 14 : 20, width: "100%", boxSizing: "border-box" }}>
      <KpiCardSkeleton count={4} isMobile={isMobile} />
      <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "1.7fr 1fr", gap: 16 }}>
        <ChartPanelSkeleton height={230} />
        <div style={{ ...cardBoxStyle, padding: 16, display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <Skeleton variant="text" width={150} height={15} />
            <Skeleton variant="pill" width={62} height={22} />
          </div>
          <ListItemSkeleton rows={4} compact />
        </div>
      </div>
    </div>
  );
}

export function SidebarClientsSkeleton() {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6, padding: "4px 6px" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <Skeleton variant="circle" width={14} height={14} />
        <Skeleton variant="text" width="72%" height={10} />
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <Skeleton variant="circle" width={14} height={14} />
        <Skeleton variant="text" width="56%" height={10} />
      </div>
    </div>
  );
}
