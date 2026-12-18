import * as React from "react";
import { useViewport } from "../../hooks/use-mobile";

export interface KpiGridProps {
  children: React.ReactNode;
  /** No mobile: "grid" (2 colunas) ou "carousel" (swipe horizontal snap-x). */
  mobileMode?: "grid" | "carousel";
  /** Número de colunas no desktop (>=1024px) ou string gridTemplateColumns customizada. */
  desktopColumns?: number | string;
  /** Número de colunas no tablet (768–1023px). */
  tabletColumns?: number | string;
  /** Quando em grid 2 colunas com quantidade ímpar de cards, faz o último ocupar 2 colunas. */
  spanLastOdd?: boolean;
  gap?: number;
  style?: React.CSSProperties;
}

export function KpiGrid({
  children,
  mobileMode = "grid",
  desktopColumns = 4,
  tabletColumns = 2,
  spanLastOdd = true,
  gap = 12,
  style,
}: KpiGridProps) {
  const { isMobile, isTablet, isPhoneSmall } = useViewport();
  const items = React.Children.toArray(children);

  if (isMobile && mobileMode === "carousel") {
    return (
      <div
        className="ios-scroll-x"
        style={{
          gap,
          paddingBottom: 2,
          scrollSnapType: "x mandatory",
          width: "100%",
          ...style,
        }}
      >
        {items.map((child, idx) => (
          <div
            key={idx}
            style={{
              minWidth: isPhoneSmall ? "82%" : "76%",
              maxWidth: 320,
              flexShrink: 0,
              scrollSnapAlign: "start",
              display: "flex",
              flexDirection: "column",
            }}
          >
            {child}
          </div>
        ))}
      </div>
    );
  }

  const resolvedCols = isMobile
    ? "repeat(2, minmax(0, 1fr))"
    : isTablet
      ? typeof tabletColumns === "number"
        ? `repeat(${tabletColumns}, minmax(0, 1fr))`
        : tabletColumns
      : typeof desktopColumns === "number"
        ? `repeat(${desktopColumns}, minmax(0, 1fr))`
        : desktopColumns;

  const isOddCount = items.length % 2 === 1;

  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: resolvedCols,
        gap: isMobile ? Math.min(gap, 10) : gap,
        width: "100%",
        minWidth: 0,
        ...style,
      }}
    >
      {items.map((child, idx) => {
        const shouldSpan = isMobile && spanLastOdd && isOddCount && idx === items.length - 1;
        return (
          <div
            key={idx}
            style={{
              minWidth: 0,
              gridColumn: shouldSpan ? "1 / -1" : undefined,
              display: "flex",
              flexDirection: "column",
            }}
          >
            {child}
          </div>
        );
      })}
    </div>
  );
}
