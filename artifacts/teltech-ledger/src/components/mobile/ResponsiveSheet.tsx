import * as React from "react";
import { createPortal } from "react-dom";
import { Drawer as VaulDrawer } from "vaul";
import { X } from "lucide-react";
import { useViewport } from "../../hooks/use-mobile";

export type SheetLayer = "sheet" | "modal" | "nested" | "picker" | "confirm";

const LAYER_Z: Record<SheetLayer, { backdrop: number; content: number }> = {
  sheet: { backdrop: 1000, content: 1010 },
  modal: { backdrop: 1100, content: 1110 },
  nested: { backdrop: 10200, content: 10210 },
  picker: { backdrop: 10300, content: 10310 },
  confirm: { backdrop: 10400, content: 10410 },
};

export interface ResponsiveSheetProps {
  open: boolean;
  onClose: () => void;
  title?: React.ReactNode;
  subtitle?: React.ReactNode;
  icon?: React.ReactNode;
  /** No mobile: "sheet" (Bottom Sheet com drag handle) ou "fullscreen" (100dvh). */
  mobileVariant?: "sheet" | "fullscreen";
  /** No desktop: "modal" (centralizado) ou "drawer-left" / "drawer-right". */
  desktopMode?: "modal" | "drawer-left" | "drawer-right";
  /** Largura máxima no desktop (px). */
  desktopWidth?: number;
  /** Camada de z-index padronizada. */
  layer?: SheetLayer;
  /** Rodapé fixo fora da área rolável (protegido com safe-area-bottom). */
  footer?: React.ReactNode;
  /** Renderizar corpo como <form> para submit no rodapé. */
  onSubmit?: (e: React.FormEvent<HTMLFormElement>) => void;
  /** Ocultar cabeçalho padrão (quando o filho desenha seu próprio header). */
  hideHeader?: boolean;
  /** Permitir fechar ao tocar fora. */
  closeOnOverlay?: boolean;
  children: React.ReactNode;
}

export function ResponsiveSheet({
  open,
  onClose,
  title,
  subtitle,
  icon,
  mobileVariant = "sheet",
  desktopMode = "modal",
  desktopWidth = 520,
  layer = "modal",
  footer,
  onSubmit,
  hideHeader = false,
  closeOnOverlay = true,
  children,
}: ResponsiveSheetProps) {
  const { isMobile } = useViewport();
  const z = LAYER_Z[layer];

  React.useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (document.querySelector("[data-radix-popper-content-wrapper]")) return;
      onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const WrapTag: any = onSubmit ? "form" : "div";

  // ── MOBILE: Bottom Sheet nativo iOS (vaul) ────────────────────────────────
  if (isMobile && mobileVariant === "sheet") {
    const DrawerRoot = layer === "nested" || layer === "picker" || layer === "confirm" ? VaulDrawer.NestedRoot : VaulDrawer.Root;
    return (
      <DrawerRoot
        open={open}
        onOpenChange={(isOpen) => {
          if (!isOpen) onClose();
        }}
        dismissible={closeOnOverlay}
        noBodyStyles
        repositionInputs
      >
        <VaulDrawer.Portal>
          <VaulDrawer.Overlay
            style={{
              position: "fixed",
              inset: 0,
              background: "rgba(0, 0, 0, 0.72)",
              backdropFilter: "blur(8px)",
              WebkitBackdropFilter: "blur(8px)",
              zIndex: z.backdrop,
            }}
          />
          <VaulDrawer.Content
            aria-describedby={undefined}
            style={{
              position: "fixed",
              left: 0,
              right: 0,
              bottom: 0,
              width: "100%",
              maxWidth: "100vw",
              boxSizing: "border-box",
              zIndex: z.content,
              maxHeight: "90dvh",
              display: "flex",
              flexDirection: "column",
              borderTopLeftRadius: 20,
              borderTopRightRadius: 20,
              background: "linear-gradient(180deg, #18181d 0%, #111114 100%)",
              borderTop: "1px solid rgba(255, 255, 255, 0.12)",
              boxShadow: "0 -20px 60px rgba(0, 0, 0, 0.78)",
              color: "#fafafa",
              outline: "none",
              overflow: "hidden",
            }}
          >
            {/* iOS Drag Handle */}
            <div
              style={{
                flexShrink: 0,
                display: "flex",
                justifyContent: "center",
                padding: "10px 0 6px",
              }}
            >
              <div
                style={{
                  width: 38,
                  height: 4.5,
                  borderRadius: 999,
                  background: "rgba(255, 255, 255, 0.22)",
                }}
              />
            </div>

            <WrapTag
              onSubmit={onSubmit}
              style={{
                display: "flex",
                flexDirection: "column",
                flex: 1,
                minHeight: 0,
                overflow: "hidden",
              }}
            >
              {!hideHeader && (
                <div
                  style={{
                    flexShrink: 0,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 12,
                    padding: "4px calc(16px + var(--sar)) 12px calc(16px + var(--sal))",
                    borderBottom: "1px solid rgba(255, 255, 255, 0.08)",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, flex: 1 }}>
                    {icon && (
                      <span style={{ color: "#A78BFA", display: "inline-flex", flexShrink: 0 }}>
                        {icon}
                      </span>
                    )}
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <VaulDrawer.Title asChild>
                        <h3
                          style={{
                            margin: 0,
                            fontSize: 16,
                            fontWeight: 700,
                            color: "#fafafa",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {title}
                        </h3>
                      </VaulDrawer.Title>
                      {subtitle && (
                        <p
                          style={{
                            margin: "2px 0 0",
                            fontSize: 12,
                            color: "#9ca3af",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {subtitle}
                        </p>
                      )}
                    </div>
                  </div>

                  <button
                    type="button"
                    className="ios-tap"
                    onClick={onClose}
                    aria-label="Fechar"
                    style={{
                      width: 44,
                      height: 44,
                      borderRadius: "50%",
                      background: "rgba(255, 255, 255, 0.06)",
                      border: "1px solid rgba(255, 255, 255, 0.08)",
                      color: "#d4d4d8",
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                      cursor: "pointer",
                      flexShrink: 0,
                    }}
                  >
                    <X size={18} />
                  </button>
                </div>
              )}

              <div
                className="ios-scroll-y"
                style={{
                  padding: hideHeader
                    ? 0
                    : "16px calc(16px + var(--sar)) 20px calc(16px + var(--sal))",
                  paddingBottom: footer
                    ? 18
                    : "calc(20px + var(--sab))",
                }}
              >
                {children}
              </div>

              {footer && (
                <div
                  className="rs-footer"
                  style={{
                    flexShrink: 0,
                    display: "flex",
                    flexWrap: "wrap",
                    justifyContent: "flex-end",
                    alignItems: "center",
                    gap: 10,
                    paddingTop: 12,
                    paddingLeft: "calc(16px + var(--sal))",
                    paddingRight: "calc(16px + var(--sar))",
                    paddingBottom: "calc(12px + var(--sab))",
                    borderTop: "1px solid rgba(255, 255, 255, 0.08)",
                    background: "rgba(12, 12, 16, 0.94)",
                  }}
                >
                  {footer}
                </div>
              )}
            </WrapTag>
          </VaulDrawer.Content>
        </VaulDrawer.Portal>
      </DrawerRoot>
    );
  }

  // ── MOBILE FULLSCREEN SHEET (inset: 0 + safe areas) ───────────────────────
  if (isMobile && mobileVariant === "fullscreen") {
    return createPortal(
      <div
        role="dialog"
        aria-modal="true"
        style={{
          position: "fixed",
          top: 0,
          right: 0,
          bottom: 0,
          left: 0,
          width: "100%",
          maxWidth: "100vw",
          zIndex: z.content,
          background: "#111114",
          color: "#fafafa",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
        }}
      >
        <WrapTag
          onSubmit={onSubmit}
          style={{
            display: "flex",
            flexDirection: "column",
            flex: 1,
            minHeight: 0,
            overflow: "hidden",
          }}
        >
          {!hideHeader && (
            <div
              style={{
                flexShrink: 0,
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
                paddingTop: "calc(10px + var(--sat))",
                paddingBottom: 10,
                paddingLeft: "calc(14px + var(--sal))",
                paddingRight: "calc(14px + var(--sar))",
                borderBottom: "1px solid rgba(255, 255, 255, 0.08)",
                background: "rgba(22, 22, 26, 0.95)",
                backdropFilter: "blur(16px)",
                WebkitBackdropFilter: "blur(16px)",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, flex: 1 }}>
                {icon && <span style={{ color: "#A78BFA", display: "inline-flex", flexShrink: 0 }}>{icon}</span>}
                <div style={{ minWidth: 0, flex: 1 }}>
                  <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700, color: "#fafafa", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {title}
                  </h3>
                  {subtitle && (
                    <p style={{ margin: "2px 0 0", fontSize: 12, color: "#9ca3af", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {subtitle}
                    </p>
                  )}
                </div>
              </div>
              <button
                type="button"
                className="ios-tap"
                onClick={onClose}
                aria-label="Fechar"
                style={{
                  width: 44,
                  height: 44,
                  borderRadius: "50%",
                  background: "rgba(255, 255, 255, 0.06)",
                  border: "1px solid rgba(255, 255, 255, 0.08)",
                  color: "#d4d4d8",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  cursor: "pointer",
                  flexShrink: 0,
                }}
              >
                <X size={18} />
              </button>
            </div>
          )}

          {hideHeader ? (
            <div
              style={{
                flex: 1,
                minHeight: 0,
                minWidth: 0,
                width: "100%",
                display: "flex",
                flexDirection: "column",
                overflow: "hidden",
              }}
            >
              {children}
            </div>
          ) : (
            <div
              className="ios-scroll-y"
              style={{
                padding: "16px calc(16px + var(--sar)) 20px calc(16px + var(--sal))",
                paddingBottom: footer ? 18 : "calc(20px + var(--sab))",
              }}
            >
              {children}
            </div>
          )}

          {footer && (
            <div
              className="rs-footer"
              style={{
                flexShrink: 0,
                display: "flex",
                flexWrap: "wrap",
                justifyContent: "flex-end",
                alignItems: "center",
                gap: 10,
                paddingTop: 12,
                paddingLeft: "calc(16px + var(--sal))",
                paddingRight: "calc(16px + var(--sar))",
                paddingBottom: "calc(12px + var(--sab))",
                borderTop: "1px solid rgba(255, 255, 255, 0.08)",
                background: "rgba(16, 16, 20, 0.96)",
              }}
            >
              {footer}
            </div>
          )}
        </WrapTag>
      </div>,
      document.body,
    );
  }

  // ── DESKTOP / TABLET: Modal centralizado ou Drawer lateral ────────────────
  const isSideDrawer = desktopMode === "drawer-left" || desktopMode === "drawer-right";

  return createPortal(
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: z.backdrop,
        background: "rgba(0, 0, 0, 0.7)",
        backdropFilter: "blur(6px)",
        WebkitBackdropFilter: "blur(6px)",
        display: "flex",
        alignItems: isSideDrawer ? "stretch" : "center",
        justifyContent:
          desktopMode === "drawer-left"
            ? "flex-start"
            : desktopMode === "drawer-right"
              ? "flex-end"
              : "center",
        padding: isSideDrawer ? 0 : 16,
      }}
      onMouseDown={(e) => {
        if (closeOnOverlay && e.target === e.currentTarget) onClose();
      }}
    >
      <WrapTag
        role="dialog"
        aria-modal="true"
        onSubmit={onSubmit}
        style={{
          zIndex: z.content,
          width: `min(${desktopWidth}px, 100%)`,
          maxHeight: isSideDrawer ? "100dvh" : "90dvh",
          height: isSideDrawer ? "100dvh" : "auto",
          display: "flex",
          flexDirection: "column",
          background: "linear-gradient(180deg, #19191f 0%, #121216 100%)",
          border: "1px solid rgba(255, 255, 255, 0.1)",
          borderRadius: isSideDrawer ? 0 : 16,
          boxShadow: "0 24px 70px rgba(0, 0, 0, 0.8)",
          color: "#fafafa",
          overflow: "hidden",
        }}
      >
        {!hideHeader && (
          <div
            style={{
              flexShrink: 0,
              display: "flex",
              alignItems: "flex-start",
              justifyContent: "space-between",
              gap: 12,
              padding: "18px 20px 14px",
              borderBottom: "1px solid rgba(255, 255, 255, 0.08)",
            }}
          >
            <div style={{ display: "flex", alignItems: "flex-start", gap: 10, minWidth: 0, flex: 1 }}>
              {icon && <span style={{ color: "#A78BFA", display: "inline-flex", marginTop: 2, flexShrink: 0 }}>{icon}</span>}
              <div style={{ minWidth: 0, flex: 1 }}>
                <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700, color: "#fafafa" }}>{title}</h3>
                {subtitle && <p style={{ margin: "3px 0 0", fontSize: 12, color: "#888" }}>{subtitle}</p>}
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Fechar"
              style={{
                width: 32,
                height: 32,
                borderRadius: 8,
                background: "transparent",
                border: "1px solid transparent",
                color: "#999",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                cursor: "pointer",
                flexShrink: 0,
              }}
            >
              <X size={17} />
            </button>
          </div>
        )}

        <div className="ios-scroll-y" style={{ padding: hideHeader ? 0 : "18px 20px 22px" }}>
          {children}
        </div>

        {footer && (
          <div
            style={{
              flexShrink: 0,
              display: "flex",
              justifyContent: "flex-end",
              alignItems: "center",
              flexWrap: "wrap",
              gap: 10,
              padding: "12px 20px",
              borderTop: "1px solid rgba(255, 255, 255, 0.08)",
              background: "rgba(0, 0, 0, 0.25)",
            }}
          >
            {footer}
          </div>
        )}
      </WrapTag>
    </div>,
    document.body,
  );
}
