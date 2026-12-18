import * as React from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Check, Loader2, AlertCircle } from "lucide-react";
import { MOTION_EASE, MOTION_SPRING } from "../../lib/motion";
import { cn } from "../../lib/utils";

export type ButtonFeedbackState = "idle" | "loading" | "success" | "error";

export interface MotionButtonProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "onAnimationStart" | "onDrag" | "onDragStart" | "onDragEnd"> {
  /** Estado da máquina de estados do botão (preserva a largura exata sem salto) */
  status?: ButtonFeedbackState;
  /** Atalho booleano equivalente a status="loading" */
  loading?: boolean;
  /** Rótulo opcional exibido durante loading (ou apenas ícone centralizado se omitido) */
  loadingLabel?: React.ReactNode;
  /** Rótulo opcional exibido no estado de sucesso */
  successLabel?: React.ReactNode;
  /** Rótulo opcional exibido no estado de erro */
  errorLabel?: React.ReactNode;
  /** Desativa a escala tátil ao pressionar */
  disableTapScale?: boolean;
  /** Tamanho do ícone de estado */
  iconSize?: number;
}

/**
 * Botão com física tátil estilo iOS (`scale: 0.965`), máquina de estados
 * (`idle → loading → success → error`) e largura estabilizada via CSS Grid
 * (zero salto de largura durante loading ou checkmark).
 */
export const MotionButton = React.forwardRef<HTMLButtonElement, MotionButtonProps>(
  (
    {
      status: statusProp,
      loading = false,
      loadingLabel,
      successLabel,
      errorLabel,
      disableTapScale = false,
      iconSize = 15,
      disabled,
      className,
      style,
      children,
      type = "button",
      ...rest
    },
    ref,
  ) => {
    const resolvedState: ButtonFeedbackState = statusProp ?? (loading ? "loading" : "idle");
    const isBusy = resolvedState === "loading";
    const isDisabled = Boolean(disabled || isBusy);

    return (
      <motion.button
        ref={ref}
        type={type}
        disabled={isDisabled}
        whileTap={isDisabled || disableTapScale ? undefined : { scale: 0.965 }}
        animate={
          resolvedState === "error"
            ? { x: [0, -5, 5, -3.5, 3.5, -1.5, 0] }
            : { x: 0 }
        }
        transition={
          resolvedState === "error"
            ? { duration: 0.34, ease: "easeInOut" }
            : MOTION_SPRING.micro
        }
        className={cn("btn-tactile", className)}
        style={{
          position: "relative",
          display: "inline-grid",
          placeItems: "center",
          WebkitTapHighlightColor: "transparent",
          ...style,
        }}
        {...rest}
      >
        {/* Camada 1: conteúdo original sempre no fluxo para travar a largura/altura */}
        <span
          aria-hidden={resolvedState !== "idle"}
          style={{
            gridArea: "1 / 1",
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            gap: "inherit",
            opacity: resolvedState === "idle" ? 1 : 0,
            transform: resolvedState === "idle" ? "scale(1)" : "scale(0.92)",
            transition: "opacity 150ms cubic-bezier(0.2, 0, 0, 1), transform 150ms cubic-bezier(0.2, 0, 0, 1)",
            pointerEvents: resolvedState === "idle" ? "auto" : "none",
          }}
        >
          {children}
        </span>

        {/* Camada 2: estado transitório (loading / success / error) sem alterar dimensões */}
        <AnimatePresence mode="popLayout" initial={false}>
          {resolvedState !== "idle" && (
            <motion.span
              key={resolvedState}
              initial={{ opacity: 0, scale: 0.82 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.82 }}
              transition={{ duration: 0.16, ease: MOTION_EASE.iosSheet }}
              style={{
                gridArea: "1 / 1",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                gap: 6,
                whiteSpace: "nowrap",
                pointerEvents: "none",
              }}
            >
              {resolvedState === "loading" && (
                <>
                  <Loader2 size={iconSize} className="animate-spin" style={{ flexShrink: 0 }} />
                  {loadingLabel && <span>{loadingLabel}</span>}
                </>
              )}
              {resolvedState === "success" && (
                <>
                  <Check size={iconSize} strokeWidth={2.6} style={{ flexShrink: 0, color: "#4ade80" }} />
                  {successLabel && <span>{successLabel}</span>}
                </>
              )}
              {resolvedState === "error" && (
                <>
                  <AlertCircle size={iconSize} style={{ flexShrink: 0, color: "#fca5a5" }} />
                  {errorLabel && <span>{errorLabel}</span>}
                </>
              )}
            </motion.span>
          )}
        </AnimatePresence>
      </motion.button>
    );
  },
);
MotionButton.displayName = "MotionButton";
