import * as React from "react";
import { ArrowRightLeft } from "lucide-react";
import { useViewport } from "../../hooks/use-mobile";

export interface StickyMatrixTableProps {
  children: React.ReactNode;
  hint?: string;
  showHintOnMobile?: boolean;
  fadeColor?: string;
  style?: React.CSSProperties;
}

/**
 * Container para matrizes financeiras / tabelas comparativas largas.
 * Mantém a dica de arraste FORA do container rolável (nunca some ao rolar)
 * e aplica gradiente de affordance à direita indicando colunas adicionais.
 */
export function StickyMatrixTable({
  children,
  hint = "Arraste para o lado para ver todas as colunas",
  showHintOnMobile = true,
  fadeColor = "#141418",
  style,
}: StickyMatrixTableProps) {
  const { isMobile } = useViewport();
  const ref = React.useRef<HTMLDivElement>(null);
  const [hasRightOverflow, setHasRightOverflow] = React.useState(false);

  const checkOverflow = React.useCallback(() => {
    const el = ref.current;
    if (!el) return;
    setHasRightOverflow(el.scrollWidth - el.clientWidth - el.scrollLeft > 8);
  }, []);

  React.useEffect(() => {
    const el = ref.current;
    if (!el) return;
    checkOverflow();
    el.addEventListener("scroll", checkOverflow, { passive: true });
    const ro = new ResizeObserver(checkOverflow);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => {
      el.removeEventListener("scroll", checkOverflow);
      ro.disconnect();
    };
  }, [checkOverflow]);

  return (
    <div style={{ width: "100%", minWidth: 0, ...style }}>
      {isMobile && showHintOnMobile && hasRightOverflow && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            padding: "6px 10px",
            marginBottom: 8,
            borderRadius: 8,
            background: "rgba(139, 92, 246, 0.1)",
            border: "1px solid rgba(139, 92, 246, 0.22)",
            color: "#c4b5fd",
            fontSize: 11.5,
            fontWeight: 500,
          }}
        >
          <ArrowRightLeft size={13} style={{ flexShrink: 0 }} />
          <span>{hint}</span>
        </div>
      )}

      <div style={{ position: "relative", width: "100%", minWidth: 0 }}>
        <div
          ref={ref}
          style={{
            width: "100%",
            overflowX: "auto",
            overflowY: "visible",
            WebkitOverflowScrolling: "touch",
          }}
        >
          {children}
        </div>

        {hasRightOverflow && (
          <div
            aria-hidden="true"
            style={{
              position: "absolute",
              top: 0,
              bottom: 0,
              right: 0,
              width: 24,
              pointerEvents: "none",
              background: `linear-gradient(to left, ${fadeColor} 0%, transparent 100%)`,
            }}
          />
        )}
      </div>
    </div>
  );
}
