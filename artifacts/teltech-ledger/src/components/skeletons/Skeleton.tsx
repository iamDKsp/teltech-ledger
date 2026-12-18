import * as React from "react";
import { motion, AnimatePresence } from "framer-motion";
import { MOTION_EASE } from "../../lib/motion";
import { cn } from "../../lib/utils";
import { useDelayedLoading } from "./useDelayedLoading";

export interface SkeletonProps extends React.HTMLAttributes<HTMLDivElement> {
  variant?: "rect" | "text" | "circle" | "pill";
  width?: number | string;
  height?: number | string;
  radius?: number | string;
  /** Apenas para variant="text": número de linhas */
  lines?: number;
  /** Largura da última linha quando `lines > 1` */
  lastLineWidth?: string;
  gap?: number;
}

/**
 * Componente base de Skeleton com shimmer diagonal GPU-only (`translate3d`),
 * calibrado para Dark Mode Teltech e Light Mode.
 */
export function Skeleton({
  variant = "rect",
  width,
  height,
  radius,
  lines = 1,
  lastLineWidth = "68%",
  gap = 8,
  className,
  style,
  ...rest
}: SkeletonProps) {
  if (variant === "text" && lines > 1) {
    return (
      <div
        aria-hidden="true"
        className={className}
        style={{ display: "flex", flexDirection: "column", gap, width: width ?? "100%", ...style }}
      >
        {Array.from({ length: lines }).map((_, idx) => (
          <div
            key={idx}
            className="skeleton-shimmer"
            style={{
              width: idx === lines - 1 ? lastLineWidth : "100%",
              height: height ?? 12,
              borderRadius: radius ?? 6,
            }}
          />
        ))}
      </div>
    );
  }

  const defaultRadius =
    variant === "circle" ? "50%" : variant === "pill" ? 9999 : variant === "text" ? 6 : 10;

  const resolvedHeight =
    height ?? (variant === "text" ? 12 : variant === "circle" ? (width ?? 36) : 16);

  return (
    <div
      aria-hidden="true"
      className={cn("skeleton-shimmer", className)}
      style={{
        width: width ?? "100%",
        height: resolvedHeight,
        borderRadius: radius ?? defaultRadius,
        flexShrink: 0,
        ...style,
      }}
      {...rest}
    />
  );
}

export interface SkeletonCrossfadeProps {
  isLoading: boolean;
  /** Tempo mínimo antes de exibir skeleton (evita flash em respostas < 150ms) */
  delayMs?: number;
  /** Se true, mostra skeleton imediatamente quando `isLoading` (útil em cargas iniciais sem conteúdo prévio) */
  immediate?: boolean;
  skeleton: React.ReactNode;
  children: React.ReactNode;
  style?: React.CSSProperties;
  className?: string;
}

/**
 * Crossfade suave (`opacity` 180ms) entre Skeleton estrutural e Conteúdo Real.
 * Garante proteção contra piscada em carregamentos ultrarrápidos (< 150ms) e zero Layout Shift.
 */
export function SkeletonCrossfade({
  isLoading,
  delayMs = 150,
  immediate = false,
  skeleton,
  children,
  style,
  className,
}: SkeletonCrossfadeProps) {
  const delayedShow = useDelayedLoading(isLoading, immediate ? 0 : delayMs);
  const showSkeleton = isLoading && delayedShow;
  const waitingQuietly = isLoading && !delayedShow;

  return (
    <AnimatePresence mode="wait" initial={false}>
      {showSkeleton ? (
        <motion.div
          key="skeleton-state"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.16, ease: MOTION_EASE.iosSnappy }}
          className={className}
          style={{ width: "100%", ...style }}
        >
          {skeleton}
        </motion.div>
      ) : waitingQuietly ? (
        <div
          key="quiet-wait"
          aria-busy="true"
          className={className}
          style={{ width: "100%", minHeight: 120, opacity: 0, ...style }}
        />
      ) : (
        <motion.div
          key="content-state"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.2, ease: MOTION_EASE.iosSheet }}
          className={className}
          style={{ width: "100%", ...style }}
        >
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  );
}
