import * as React from "react";
import { createPortal } from "react-dom";
import { motion, AnimatePresence } from "framer-motion";
import {
  backdropFade,
  modalPop,
  sheetSlide,
  sheetSlideLeft,
  sheetSlideRight,
} from "../../lib/motion";

export type OverlayVariant = "modal" | "sheet" | "drawer-left" | "drawer-right";

export interface MotionOverlayProps {
  open: boolean;
  onClose?: () => void;
  /** Variante desktop/mobile: `modal`, `sheet` (bottom sheet iOS), `drawer-left`, `drawer-right` */
  variant?: OverlayVariant;
  zIndex?: number;
  closeOnBackdrop?: boolean;
  closeOnEscape?: boolean;
  /** Usa portal para document.body (recomendado para modais dentro de containers com overflow/transform) */
  portal?: boolean;
  backdropStyle?: React.CSSProperties;
  panelStyle?: React.CSSProperties;
  panelClassName?: string;
  role?: "dialog" | "alertdialog";
  children: React.ReactNode;
}

/**
 * Primitiva unificada para Modais, Bottom Sheets iOS e Drawers Laterais.
 * Garante sempre entrada E saída animadas (GPU-only) antes de desmontar do DOM,
 * sem animar `backdrop-filter` (evita engasgos no Safari iOS) e sem travar cliques na saída.
 */
export function MotionOverlay({
  open,
  onClose,
  variant = "modal",
  zIndex = 10000,
  closeOnBackdrop = true,
  closeOnEscape = true,
  portal = true,
  backdropStyle,
  panelStyle,
  panelClassName,
  role = "dialog",
  children,
}: MotionOverlayProps) {
  React.useEffect(() => {
    if (!open || !closeOnEscape || !onClose) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (document.querySelector("[data-radix-popper-content-wrapper]")) return;
      onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, closeOnEscape, onClose]);

  const panelVariants =
    variant === "sheet"
      ? sheetSlide
      : variant === "drawer-left"
        ? sheetSlideLeft
        : variant === "drawer-right"
          ? sheetSlideRight
          : modalPop;

  const alignmentStyle: React.CSSProperties =
    variant === "sheet"
      ? { alignItems: "flex-end", justifyContent: "center", padding: 0 }
      : variant === "drawer-left"
        ? { alignItems: "stretch", justifyContent: "flex-start", padding: 0 }
        : variant === "drawer-right"
          ? { alignItems: "stretch", justifyContent: "flex-end", padding: 0 }
          : { alignItems: "center", justifyContent: "center", padding: 16 };

  const content = (
    <AnimatePresence>
      {open && (
        <motion.div
          key="motion-overlay-backdrop"
          variants={backdropFade}
          initial="hidden"
          animate="visible"
          exit="exit"
          onMouseDown={(e) => {
            if (closeOnBackdrop && onClose && e.target === e.currentTarget) {
              onClose();
            }
          }}
          style={{
            position: "fixed",
            inset: 0,
            zIndex,
            display: "flex",
            background: "rgba(0, 0, 0, 0.72)",
            backdropFilter: "blur(8px)",
            WebkitBackdropFilter: "blur(8px)",
            ...alignmentStyle,
            ...backdropStyle,
          }}
        >
          <motion.div
            key="motion-overlay-panel"
            role={role}
            aria-modal="true"
            variants={panelVariants}
            initial="hidden"
            animate="visible"
            exit="exit"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            className={panelClassName}
            style={{
              willChange: "transform, opacity",
              ...panelStyle,
            }}
          >
            {children}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );

  if (portal && typeof document !== "undefined") {
    return createPortal(content, document.body);
  }
  return content;
}

/**
 * Expansão/recolhimento suave sem reflow de `height` por JS.
 * Usa CSS Grid (`grid-template-rows: 0fr -> 1fr`) + `opacity`.
 */
export function MotionCollapse({
  open,
  children,
  className,
  style,
}: {
  open: boolean;
  children: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
}) {
  return (
    <div
      className={`motion-collapse ${className ?? ""}`.trim()}
      data-open={open ? "true" : "false"}
      aria-hidden={!open}
      style={style}
    >
      <div className="motion-collapse-inner">{children}</div>
    </div>
  );
}
