import * as React from "react";
import { motion, AnimatePresence } from "framer-motion";
import { buttonPop } from "../../lib/motion";

export interface ConditionalActionProps {
  show: boolean;
  children: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
  /** Key opcional para forçar reentrada limpa */
  actionKey?: string;
}

/**
 * Wrapper para botões condicionais (limpar filtros, limpar busca, ações contextuais, FABs).
 * Entra/sai com scale(0.92 -> 1) + opacity + leve slide sem dar "pulo" seco.
 */
export function ConditionalAction({
  show,
  children,
  className,
  style,
  actionKey = "conditional-action",
}: ConditionalActionProps) {
  return (
    <AnimatePresence initial={false}>
      {show && (
        <motion.div
          key={actionKey}
          variants={buttonPop}
          initial="hidden"
          animate="visible"
          exit="exit"
          className={className}
          style={{
            display: "inline-flex",
            alignItems: "center",
            willChange: "transform, opacity",
            ...style,
          }}
        >
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/**
 * Barra flutuante sticky/fixed para ações em lote ou "Você tem alterações não salvas".
 * Nunca empurra o conteúdo da página ao entrar ou sair.
 */
export function FloatingActionBar({
  show,
  children,
  className,
  style,
  actionKey = "floating-action-bar",
}: ConditionalActionProps) {
  return (
    <AnimatePresence initial={false}>
      {show && (
        <motion.div
          key={actionKey}
          initial={{ opacity: 0, scale: 0.94, y: 12 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.96, y: 10, pointerEvents: "none" as const }}
          transition={{ type: "spring", stiffness: 420, damping: 32, mass: 0.8 }}
          className={className}
          style={{
            willChange: "transform, opacity",
            ...style,
          }}
        >
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  );
}
