import * as React from "react";

const PHONE_SMALL_BREAKPOINT = 380;
const MOBILE_BREAKPOINT = 768;
const TABLET_MAX_BREAKPOINT = 1024;

export interface ViewportInfo {
  width: number;
  height: number;
  isPhoneSmall: boolean;
  isMobile: boolean;
  isLandscapePhone: boolean;
  isTablet: boolean;
  isDesktop: boolean;
  isTouch: boolean;
}

function readViewport(): ViewportInfo {
  if (typeof window === "undefined") {
    return {
      width: 1440,
      height: 900,
      isPhoneSmall: false,
      isMobile: false,
      isLandscapePhone: false,
      isTablet: false,
      isDesktop: true,
      isTouch: false,
    };
  }

  const width = window.innerWidth;
  const height = window.innerHeight;
  const isTouch =
    window.matchMedia("(pointer: coarse)").matches ||
    window.matchMedia("(hover: none)").matches;
  const isSmallWidth = width < MOBILE_BREAKPOINT;
  const isLandscapePhone = height <= 500 && width <= 950 && isTouch;
  const isMobile = isSmallWidth || isLandscapePhone;
  const isPhoneSmall = width < PHONE_SMALL_BREAKPOINT;
  const isTablet = !isMobile && width >= MOBILE_BREAKPOINT && width < TABLET_MAX_BREAKPOINT;
  const isDesktop = !isMobile && !isTablet;

  return {
    width,
    height,
    isPhoneSmall,
    isMobile,
    isLandscapePhone,
    isTablet,
    isDesktop,
    isTouch,
  };
}

// Store singleton: evita anexar O(N) listeners quando muitos componentes usam o hook
let cachedSnapshot: ViewportInfo = readViewport();
const listeners = new Set<() => void>();
let attached = false;

function sameViewport(a: ViewportInfo, b: ViewportInfo): boolean {
  return (
    a.isMobile === b.isMobile &&
    a.isTablet === b.isTablet &&
    a.isPhoneSmall === b.isPhoneSmall &&
    a.isLandscapePhone === b.isLandscapePhone &&
    a.isDesktop === b.isDesktop &&
    a.isTouch === b.isTouch
  );
}

function emitIfChanged() {
  const next = readViewport();
  if (!sameViewport(cachedSnapshot, next)) {
    cachedSnapshot = next;
    listeners.forEach((fn) => fn());
  }
}

function subscribe(callback: () => void) {
  listeners.add(callback);
  if (!attached && typeof window !== "undefined") {
    attached = true;
    window.addEventListener("resize", emitIfChanged, { passive: true });
    window.addEventListener("orientationchange", emitIfChanged, { passive: true });
  }
  return () => {
    listeners.delete(callback);
    if (listeners.size === 0 && attached && typeof window !== "undefined") {
      attached = false;
      window.removeEventListener("resize", emitIfChanged);
      window.removeEventListener("orientationchange", emitIfChanged);
    }
  };
}

function getSnapshot() {
  return cachedSnapshot;
}

export function useViewport(): ViewportInfo {
  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useIsMobile(): boolean {
  return useViewport().isMobile;
}
