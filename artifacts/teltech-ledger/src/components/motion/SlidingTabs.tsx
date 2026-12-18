import * as React from "react";
import { motion, AnimatePresence } from "framer-motion";
import { MOTION_EASE, MOTION_SPRING } from "../../lib/motion";

export interface SlidingTabItem<T extends string = string> {
  id: T;
  label: React.ReactNode;
  icon?: React.ReactNode;
  badge?: React.ReactNode;
  accentColor?: string;
  activeBg?: string;
  activeBorder?: string;
  title?: string;
}

export interface SlidingTabsProps<T extends string = string> {
  items: SlidingTabItem<T>[];
  value: T;
  onChange: (value: T) => void;
  /** Identificador único do grupo para o indicador deslizante `layoutId` */
  layoutId: string;
  /** `underline`: barra inferior estilo abas de módulo; `pill`: pílula estilo iOS Segmented Control */
  variant?: "underline" | "pill";
  size?: "sm" | "md";
  accentColor?: string;
  containerStyle?: React.CSSProperties;
  containerClassName?: string;
  buttonStyle?: React.CSSProperties;
  fullWidth?: boolean;
  ariaLabel?: string;
}

/**
 * Abas e Segmented Controls estilo iOS com indicador deslizante via `layoutId` (GPU-only).
 */
export function SlidingTabs<T extends string = string>({
  items,
  value,
  onChange,
  layoutId,
  variant = "pill",
  size = "md",
  accentColor = "#8B5CF6",
  containerStyle,
  containerClassName,
  buttonStyle,
  fullWidth = false,
  ariaLabel,
}: SlidingTabsProps<T>) {
  const isUnderline = variant === "underline";

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={containerClassName}
      style={{
        display: "flex",
        alignItems: "center",
        position: "relative",
        gap: isUnderline ? 0 : 2,
        ...(isUnderline
          ? {}
          : {
              background: "rgba(255,255,255,0.035)",
              border: "1px solid rgba(255,255,255,0.08)",
              borderRadius: 10,
              padding: 3,
            }),
        ...containerStyle,
      }}
    >
      {items.map((item) => {
        const isActive = item.id === value;
        const itemAccent = item.accentColor || accentColor;

        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={isActive}
            title={item.title}
            onClick={() => onChange(item.id)}
            className="btn-tactile"
            style={{
              position: "relative",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              gap: size === "sm" ? 5 : 7,
              flex: fullWidth ? 1 : undefined,
              padding: isUnderline
                ? size === "sm"
                  ? "8px 11px"
                  : "11px 15px"
                : size === "sm"
                  ? "5px 10px"
                  : "7px 13px",
              borderRadius: isUnderline ? 0 : 7,
              border: "none",
              background: "transparent",
              color: isActive
                ? item.accentColor && !isUnderline
                  ? item.accentColor
                  : "#fafafa"
                : "#8e8e98",
              fontSize: size === "sm" ? 11.5 : 13,
              fontWeight: isActive ? 600 : 500,
              cursor: "pointer",
              whiteSpace: "nowrap",
              flexShrink: 0,
              outline: "none",
              zIndex: 1,
              ...buttonStyle,
            }}
          >
            {isActive && !isUnderline && (
              <motion.span
                layoutId={layoutId}
                transition={MOTION_SPRING.tab}
                style={{
                  position: "absolute",
                  inset: 0,
                  borderRadius: 7,
                  background: item.activeBg || "rgba(139, 92, 246, 0.22)",
                  border: `1px solid ${item.activeBorder || "rgba(139, 92, 246, 0.45)"}`,
                  boxShadow: "0 2px 10px rgba(0, 0, 0, 0.25)",
                  zIndex: -1,
                  pointerEvents: "none",
                }}
              />
            )}

            {item.icon && (
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  color: isActive ? itemAccent : "currentColor",
                  transition: "color 160ms ease",
                }}
              >
                {item.icon}
              </span>
            )}
            <span>{item.label}</span>
            {item.badge}

            {isActive && isUnderline && (
              <motion.span
                layoutId={layoutId}
                transition={MOTION_SPRING.tab}
                style={{
                  position: "absolute",
                  bottom: 0,
                  left: 2,
                  right: 2,
                  height: 2.5,
                  borderRadius: "2px 2px 0 0",
                  backgroundColor: itemAccent,
                  boxShadow: `0 0 10px ${itemAccent}99`,
                  pointerEvents: "none",
                }}
              />
            )}
          </button>
        );
      })}
    </div>
  );
}

export interface TabTransitionProps {
  activeKey: string | number;
  children: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
}

/**
 * Envolve conteúdo de aba/filtro para entrada suave `opacity + y(6px -> 0)`
 * sem bloquear cliques durante a transição.
 */
export function TabTransition({ activeKey, children, className, style }: TabTransitionProps) {
  return (
    <AnimatePresence mode="wait" initial={false}>
      <motion.div
        key={activeKey}
        initial={{ opacity: 0, y: 5 }}
        animate={{ opacity: 1, y: 0 }}
        exit={{ opacity: 0, y: -3, pointerEvents: "none" as const }}
        transition={{ duration: 0.16, ease: MOTION_EASE.iosSheet }}
        className={className}
        style={{ willChange: "transform, opacity", ...style }}
      >
        {children}
      </motion.div>
    </AnimatePresence>
  );
}
