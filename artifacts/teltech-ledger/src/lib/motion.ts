// Teltech Motion System (iOS HIG Native Feel — 60fps GPU-only)
// Exclusively animates GPU-composited properties: transform, opacity, clip-path.

import type { Transition, Variants } from "framer-motion";

/** Curvas de aceleração padrão Apple HIG / iOS */
export const MOTION_EASE = {
  /** Curva oficial iOS para sheets, modais e navegação */
  iosSheet: [0.32, 0.72, 0, 1] as const,
  /** Curva ágil para micro-interações, toggles e badges */
  iosSnappy: [0.2, 0, 0, 1] as const,
  /** Entrada suave com desaceleração orgânica */
  outExpo: [0.16, 1, 0.3, 1] as const,
  /** Saída limpa e rápida sem sensação de arrasto */
  exitClean: [0.32, 0, 0.67, 0] as const,
};

/** Durações padronizadas em segundos (nunca travam o clique do usuário) */
export const MOTION_DURATION = {
  micro: 0.14,   // 140ms — hover, press, toggles, badges
  fast: 0.18,    // 180ms — dropdowns, crossfades, saídas
  normal: 0.26,  // 260ms — trocas de aba, modais desktop
  sheet: 0.32,   // 320ms — bottom sheets iOS, drawers
} as const;

/** Física de mola calibrada (amortecimento firme, zero rebote artificial) */
export const MOTION_SPRING = {
  micro: { type: "spring", stiffness: 520, damping: 36, mass: 0.7 } as const,
  tab: { type: "spring", stiffness: 460, damping: 38, mass: 0.8 } as const,
  sheet: { type: "spring", stiffness: 380, damping: 36, mass: 0.9 } as const,
  pop: { type: "spring", stiffness: 440, damping: 30, mass: 0.75 } as const,
};

/** Helper de stagger com teto rígido para listas longas nunca demorarem */
export function getStaggerDelay(index: number, step = 0.035, maxDelay = 0.28): number {
  return Math.min(index * step, maxDelay);
}

/** Detecta preferência do sistema operacional para movimento reduzido (uso em Canvas/rAF) */
export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || !window.matchMedia) return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

// ─── Presets GPU-only (transform + opacity apenas) ────────────────────────────

/** Entrada sutil de conteúdo em troca de abas, filtros ou seções */
export const fadeUp: Variants = {
  hidden: { opacity: 0, y: 6 },
  visible: {
    opacity: 1,
    y: 0,
    transition: { duration: MOTION_DURATION.normal, ease: MOTION_EASE.iosSheet },
  },
  exit: {
    opacity: 0,
    y: -4,
    transition: { duration: 0.14, ease: MOTION_EASE.exitClean },
  },
};

/** Bottom sheet estilo iOS (mobile) */
export const sheetSlide: Variants = {
  hidden: { opacity: 0, y: "100%" },
  visible: {
    opacity: 1,
    y: 0,
    transition: MOTION_SPRING.sheet,
  },
  exit: {
    opacity: 0,
    y: "100%",
    transition: { duration: 0.22, ease: MOTION_EASE.iosSheet },
  },
};

/** Drawer lateral da esquerda */
export const sheetSlideLeft: Variants = {
  hidden: { x: "-100%" },
  visible: {
    x: 0,
    transition: { duration: MOTION_DURATION.sheet, ease: MOTION_EASE.iosSheet },
  },
  exit: {
    x: "-100%",
    transition: { duration: 0.22, ease: MOTION_EASE.iosSheet },
  },
};

/** Drawer lateral da direita */
export const sheetSlideRight: Variants = {
  hidden: { x: "100%" },
  visible: {
    x: 0,
    transition: { duration: MOTION_DURATION.sheet, ease: MOTION_EASE.iosSheet },
  },
  exit: {
    x: "100%",
    transition: { duration: 0.22, ease: MOTION_EASE.iosSheet },
  },
};

/** Modal centralizado (desktop) */
export const modalPop: Variants = {
  hidden: { opacity: 0, scale: 0.96, y: 8 },
  visible: {
    opacity: 1,
    scale: 1,
    y: 0,
    transition: { duration: MOTION_DURATION.normal, ease: MOTION_EASE.iosSheet },
  },
  exit: {
    opacity: 0,
    scale: 0.97,
    y: 4,
    transition: { duration: 0.15, ease: MOTION_EASE.exitClean },
  },
};

/** Backdrop GPU-only: anima APENAS opacity (backdrop-filter deve ser estático no CSS) */
export const backdropFade: Variants = {
  hidden: { opacity: 0 },
  visible: {
    opacity: 1,
    transition: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.iosSnappy },
  },
  exit: {
    opacity: 0,
    transition: { duration: 0.15, ease: MOTION_EASE.exitClean },
  },
};

/** Dropdowns e popovers contextuais */
export const dropdownPop: Variants = {
  hidden: { opacity: 0, scale: 0.95, y: -4 },
  visible: {
    opacity: 1,
    scale: 1,
    y: 0,
    transition: { duration: 0.16, ease: MOTION_EASE.iosSheet },
  },
  exit: {
    opacity: 0,
    scale: 0.96,
    y: -4,
    transition: { duration: 0.12, ease: MOTION_EASE.exitClean },
  },
};

/** Botões condicionais, FABs e barras flutuantes (sem deslocar irmãos) */
export const buttonPop: Variants = {
  hidden: { opacity: 0, scale: 0.92, y: 6 },
  visible: {
    opacity: 1,
    scale: 1,
    y: 0,
    transition: MOTION_SPRING.pop,
  },
  exit: {
    opacity: 0,
    scale: 0.94,
    y: 4,
    transition: { duration: 0.13, ease: MOTION_EASE.exitClean },
  },
};

/** Shake horizontal curto para erro de validação em botões/inputs */
export const errorShake: Variants = {
  idle: { x: 0 },
  error: {
    x: [0, -6, 6, -4, 4, -2, 0],
    transition: { duration: 0.34, ease: "easeInOut" },
  },
};

/** Transição de telas/módulos (leve, não bloqueia interação) */
export const pageVariants: Variants = {
  initial: { opacity: 0, y: 6 },
  animate: {
    opacity: 1,
    y: 0,
    transition: { duration: 0.2, ease: MOTION_EASE.iosSheet },
  },
  exit: {
    opacity: 0,
    transition: { duration: 0.11, ease: MOTION_EASE.exitClean },
  },
};

/** Container para stagger (use com staggerItemCapped em listas longas) */
export const staggerContainer: Variants = {
  hidden: { opacity: 0 },
  visible: {
    opacity: 1,
    transition: {
      staggerChildren: 0.035,
      delayChildren: 0.015,
    },
  },
};

export const staggerItem: Variants = {
  hidden: { opacity: 0, y: 6 },
  visible: (custom?: number) => ({
    opacity: 1,
    y: 0,
    transition: {
      duration: 0.22,
      ease: MOTION_EASE.iosSheet,
      delay: typeof custom === "number" ? getStaggerDelay(custom) : 0,
    },
  }),
  exit: {
    opacity: 0,
    y: -4,
    transition: { duration: 0.12, ease: MOTION_EASE.exitClean },
  },
};

/** Crossfade suave Skeleton → Conteúdo Real */
export const crossfadeVariants: Variants = {
  hidden: { opacity: 0 },
  visible: {
    opacity: 1,
    transition: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.iosSnappy },
  },
  exit: {
    opacity: 0,
    transition: { duration: 0.14, ease: MOTION_EASE.exitClean },
  },
};

// ─── Aliases retrocompatíveis (mantém 100% dos imports existentes funcionando) ──

export const easings = {
  outExpo: MOTION_EASE.outExpo,
  outQuint: MOTION_EASE.iosSheet,
  inQuad: MOTION_EASE.exitClean,
  inExpo: MOTION_EASE.exitClean,
  inOut: MOTION_EASE.iosSheet,
  springSnap: MOTION_EASE.iosSheet,
  iosSheet: MOTION_EASE.iosSheet,
};

export const durations = {
  instant: 0.12,
  fast: MOTION_DURATION.fast,
  normal: MOTION_DURATION.normal,
  moderate: MOTION_DURATION.sheet,
  slow: 0.36,
  deliberate: 0.45,
};

export const springPhysics: Transition = MOTION_SPRING.sheet;
export const tabSpring: Transition = MOTION_SPRING.tab;
export const snappyTransition: Transition = {
  duration: MOTION_DURATION.normal,
  ease: MOTION_EASE.iosSheet,
};
export const exitTransition: Transition = {
  duration: MOTION_DURATION.fast,
  ease: MOTION_EASE.exitClean,
};

export const modalVariants = modalPop;
export const bottomSheetVariants = sheetSlide;
export const backdropVariants = backdropFade;
export const drawerVariants = sheetSlideLeft;
export const dropdownVariants = dropdownPop;

/** Preferir <MotionCollapse> (CSS Grid 0fr → 1fr) para acordeões; mantido GPU-only via opacity/y */
export const accordionVariants: Variants = {
  hidden: { opacity: 0, y: -4 },
  visible: {
    opacity: 1,
    y: 0,
    transition: { duration: 0.22, ease: MOTION_EASE.iosSheet },
  },
  exit: {
    opacity: 0,
    y: -4,
    transition: { duration: 0.14, ease: MOTION_EASE.exitClean },
  },
};
