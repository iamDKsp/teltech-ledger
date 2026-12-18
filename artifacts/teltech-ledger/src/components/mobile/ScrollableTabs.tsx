import * as React from "react";

export interface ScrollableTabsProps {
  children: React.ReactNode;
  /** Selector ou chave para centralizar o item ativo automaticamente (use data-active="true" nos filhos). */
  activeKey?: string | number;
  fadeColor?: string;
  gap?: number;
  padding?: string;
  style?: React.CSSProperties;
  className?: string;
  ariaLabel?: string;
}

/**
 * Trilha horizontal fluida com auto-centralização do item ativo e máscaras de
 * gradiente nas extremidades indicando conteúdo rolável (padrão iOS).
 */
export function ScrollableTabs({
  children,
  activeKey,
  fadeColor = "#1A1A1A",
  gap = 4,
  padding = "0 12px",
  style,
  className = "",
  ariaLabel,
}: ScrollableTabsProps) {
  const scrollerRef = React.useRef<HTMLDivElement>(null);
  const [canLeft, setCanLeft] = React.useState(false);
  const [canRight, setCanRight] = React.useState(false);

  const updateFades = React.useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const maxScroll = el.scrollWidth - el.clientWidth;
    setCanLeft(el.scrollLeft > 6);
    setCanRight(maxScroll - el.scrollLeft > 6);
  }, []);

  React.useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    updateFades();
    el.addEventListener("scroll", updateFades, { passive: true });
    const ro = new ResizeObserver(updateFades);
    ro.observe(el);
    return () => {
      el.removeEventListener("scroll", updateFades);
      ro.disconnect();
    };
  }, [updateFades]);

  React.useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const activeEl = el.querySelector<HTMLElement>('[data-active="true"], [aria-selected="true"]');
    if (activeEl) {
      activeEl.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
    }
    const t = window.setTimeout(updateFades, 220);
    return () => window.clearTimeout(t);
  }, [activeKey, updateFades]);

  return (
    <div style={{ position: "relative", minWidth: 0, width: "100%", maxWidth: "100%", ...style }} className={className}>
      <div
        ref={scrollerRef}
        role={ariaLabel ? "tablist" : undefined}
        aria-label={ariaLabel}
        className="ios-scroll-x"
        style={{
          alignItems: "center",
          gap,
          padding,
        }}
      >
        {children}
      </div>

      {/* Gradiente esquerdo indicando que há mais itens à esquerda */}
      {canLeft && (
        <div
          aria-hidden="true"
          style={{
            position: "absolute",
            top: 0,
            bottom: 0,
            left: 0,
            width: 26,
            pointerEvents: "none",
            background: `linear-gradient(to right, ${fadeColor} 15%, transparent 100%)`,
          }}
        />
      )}

      {/* Gradiente direito indicando que há mais itens à direita */}
      {canRight && (
        <div
          aria-hidden="true"
          style={{
            position: "absolute",
            top: 0,
            bottom: 0,
            right: 0,
            width: 30,
            pointerEvents: "none",
            background: `linear-gradient(to left, ${fadeColor} 15%, transparent 100%)`,
          }}
        />
      )}
    </div>
  );
}
