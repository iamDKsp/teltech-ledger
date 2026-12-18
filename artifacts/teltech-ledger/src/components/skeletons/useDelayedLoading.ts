import { useEffect, useRef, useState } from "react";

/**
 * Proteção contra "piscada de skeleton" em carregamentos ultrarrápidos (< 150ms).
 * - Se o fetch concluir em menos de `delayMs`, retorna `false` o tempo todo (evita flash).
 * - Se o skeleton chegar a aparecer, permanece por pelo menos `minDisplayMs` para um crossfade suave.
 */
export function useDelayedLoading(
  isLoading: boolean,
  delayMs = 150,
  minDisplayMs = 200,
): boolean {
  const [showSkeleton, setShowSkeleton] = useState(false);
  const shownAtRef = useRef<number | null>(null);

  useEffect(() => {
    let showTimer: ReturnType<typeof setTimeout> | undefined;
    let hideTimer: ReturnType<typeof setTimeout> | undefined;

    if (isLoading) {
      showTimer = setTimeout(() => {
        shownAtRef.current = Date.now();
        setShowSkeleton(true);
      }, delayMs);
    } else if (shownAtRef.current !== null) {
      const elapsed = Date.now() - shownAtRef.current;
      const remaining = Math.max(0, minDisplayMs - elapsed);
      hideTimer = setTimeout(() => {
        shownAtRef.current = null;
        setShowSkeleton(false);
      }, remaining);
    } else {
      setShowSkeleton(false);
    }

    return () => {
      if (showTimer) clearTimeout(showTimer);
      if (hideTimer) clearTimeout(hideTimer);
    };
  }, [isLoading, delayMs, minDisplayMs]);

  return showSkeleton;
}
