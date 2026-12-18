import * as React from "react";
import * as PopoverPrimitive from "@radix-ui/react-popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { useViewport } from "../../hooks/use-mobile";

export interface TouchTipProps {
  content?: React.ReactNode;
  side?: "top" | "right" | "bottom" | "left";
  children: React.ReactElement;
  /** Em touch, se true envolve em Popover acionado por clique; se false, não bloqueia clique de botões. */
  interactiveOnTouch?: boolean;
}

/**
 * Tooltip seguro para Desktop + iOS Touch.
 * No desktop exibe Radix Tooltip no hover; no iOS/touch só abre Popover quando
 * `interactiveOnTouch` é explícito (ex.: HelpTip, badges informativos), nunca
 * interferindo no clique de botões de ação.
 */
export function TouchTip({
  content,
  side = "top",
  children,
  interactiveOnTouch = false,
}: TouchTipProps) {
  const { isTouch, isMobile } = useViewport();
  if (!content) return children;

  if (isTouch || isMobile) {
    if (!interactiveOnTouch) {
      return children;
    }
    return (
      <PopoverPrimitive.Root>
        <PopoverPrimitive.Trigger asChild>{children}</PopoverPrimitive.Trigger>
        <PopoverPrimitive.Portal>
          <PopoverPrimitive.Content
            side={side === "left" || side === "right" ? "top" : side}
            sideOffset={8}
            collisionPadding={12}
            style={{
              zIndex: 1300,
              maxWidth: "min(280px, calc(100vw - 24px))",
              padding: "10px 12px",
              borderRadius: 10,
              background: "#1c1c22",
              border: "1px solid rgba(255,255,255,0.14)",
              boxShadow: "0 14px 36px rgba(0,0,0,0.75)",
              color: "#f4f4f5",
              fontSize: 12.5,
              lineHeight: 1.45,
            }}
          >
            {content}
          </PopoverPrimitive.Content>
        </PopoverPrimitive.Portal>
      </PopoverPrimitive.Root>
    );
  }

  return (
    <Tooltip delayDuration={180}>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent
        side={side}
        className="max-w-xs border border-border bg-popover text-xs leading-relaxed text-popover-foreground shadow-card"
      >
        {content}
      </TooltipContent>
    </Tooltip>
  );
}
