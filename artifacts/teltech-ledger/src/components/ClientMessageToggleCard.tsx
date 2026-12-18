import React from "react";
import { AlertCircle, BellOff, MessageCircle, Send } from "lucide-react";

export interface ClientMessageToggleCardProps {
  /** true = enviar mensagem, false = não enviar, null = aguardando escolha explícita */
  value: boolean | null;
  onChange: (next: boolean) => void;
  /** Quando true e value === null, exibe destaque de escolha obrigatória */
  requireExplicitChoice?: boolean;
  /** Quando true e value === null, aplica shake e mensagem de erro */
  showValidationError?: boolean;
  /** Nome do cliente/lead destinatário */
  recipientName?: string | null;
  /** Telefone opcional exibido no subtítulo */
  recipientPhone?: string | null;
  /** Tipo de mensagem que seria disparada (ex.: "Recibo de pagamento no WhatsApp") */
  messageLabel: string;
  /** Aviso complementar exibido abaixo das opções */
  warningNote?: string | null;
  /** Se presente, explica por que nenhuma mensagem será disparada mesmo se ativado */
  disabledReason?: string | null;
  enableLabel?: string;
  disableLabel?: string;
}

export function ClientMessageToggleCard({
  value,
  onChange,
  requireExplicitChoice = true,
  showValidationError = false,
  recipientName,
  recipientPhone,
  messageLabel,
  warningNote,
  disabledReason,
  enableLabel = "Sim, enviar",
  disableLabel = "Não enviar",
}: ClientMessageToggleCardProps) {
  const isBlocked = Boolean(disabledReason);
  const needsChoice = !isBlocked && requireExplicitChoice && value === null;
  const hasError = needsChoice && showValidationError;

  const borderColor = hasError
    ? "hsl(0 70% 58% / 0.75)"
    : isBlocked
      ? "hsl(240 4% 24%)"
      : value === true
        ? "hsl(152 65% 45% / 0.5)"
        : value === false
          ? "rgba(245, 158, 11, 0.42)"
          : "hsl(265 85% 62% / 0.5)";

  const background = hasError
    ? "linear-gradient(135deg, hsl(0 70% 58% / 0.12), hsl(240 3% 11% / 0.92))"
    : isBlocked
      ? "hsl(240 3% 10% / 0.7)"
      : value === true
        ? "linear-gradient(135deg, hsl(152 65% 45% / 0.12), hsl(240 3% 12% / 0.9))"
        : value === false
          ? "linear-gradient(135deg, rgba(245, 158, 11, 0.09), hsl(240 3% 12% / 0.9))"
          : "linear-gradient(135deg, hsl(265 85% 62% / 0.12), hsl(240 3% 12% / 0.9))";

  const statusBadge = isBlocked
    ? { label: "Indisponível", bg: "hsl(240 4% 22%)", color: "hsl(240 5% 65%)" }
    : value === true
      ? { label: "Ativado", bg: "hsl(152 65% 45% / 0.2)", color: "hsl(152 65% 62%)" }
      : value === false
        ? { label: "Desativado", bg: "rgba(245, 158, 11, 0.18)", color: "#fcd34d" }
        : { label: "Escolha obrigatória", bg: "hsl(265 85% 62% / 0.22)", color: "#c4b5fd" };

  return (
    <div
      className={hasError ? "animate-shake" : undefined}
      style={{
        background,
        border: `1px solid ${borderColor}`,
        borderRadius: 12,
        padding: "13px 14px",
        display: "flex",
        flexDirection: "column",
        gap: 10,
        transition: "border-color 0.2s ease, background 0.2s ease",
      }}
    >
      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
        <div style={{ display: "flex", alignItems: "flex-start", gap: 9, minWidth: 0 }}>
          <div
            style={{
              width: 32,
              height: 32,
              borderRadius: 9,
              background:
                value === true
                  ? "hsl(152 65% 45% / 0.18)"
                  : value === false
                    ? "rgba(245, 158, 11, 0.16)"
                    : "hsl(265 85% 62% / 0.18)",
              color:
                value === true
                  ? "hsl(152 65% 58%)"
                  : value === false
                    ? "#fbbf24"
                    : "hsl(265 85% 72%)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
              marginTop: 1,
            }}
          >
            <MessageCircle size={16} />
          </div>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 12.5, fontWeight: 700, color: "#fafafa", lineHeight: 1.3 }}>
              Enviar mensagem ao cliente no WhatsApp?
            </div>
            <div style={{ fontSize: 11.5, color: "#a1a1aa", marginTop: 2, lineHeight: 1.4, overflowWrap: "anywhere" }}>
              {messageLabel}
              {recipientName ? (
                <>
                  {" · "}
                  <strong style={{ color: "#e4e4e7", fontWeight: 600 }}>{recipientName}</strong>
                </>
              ) : null}
              {recipientPhone ? ` (${recipientPhone})` : ""}
            </div>
          </div>
        </div>

        <span
          style={{
            fontSize: 10,
            fontWeight: 700,
            letterSpacing: "0.02em",
            textTransform: "uppercase",
            padding: "3px 8px",
            borderRadius: 999,
            background: statusBadge.bg,
            color: statusBadge.color,
            whiteSpace: "nowrap",
            flexShrink: 0,
          }}
        >
          {statusBadge.label}
        </span>
      </div>

      {isBlocked ? (
        <div
          style={{
            display: "flex",
            alignItems: "flex-start",
            gap: 8,
            padding: "8px 10px",
            borderRadius: 8,
            background: "rgba(255,255,255,0.03)",
            border: "1px solid rgba(255,255,255,0.08)",
            fontSize: 11.5,
            color: "#a1a1aa",
            lineHeight: 1.4,
          }}
        >
          <AlertCircle size={14} style={{ flexShrink: 0, marginTop: 1, color: "#71717a" }} />
          <span>{disabledReason}</span>
        </div>
      ) : (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 8 }}>
          <button
            type="button"
            className="ios-tap"
            aria-pressed={value === true}
            onClick={() => onChange(true)}
            style={{
              minHeight: 44,
              padding: "8px 12px",
              borderRadius: 9,
              border:
                value === true
                  ? "1px solid hsl(152 65% 45% / 0.75)"
                  : "1px solid rgba(255,255,255,0.12)",
              background:
                value === true
                  ? "hsl(152 65% 45% / 0.2)"
                  : "rgba(255,255,255,0.03)",
              color: value === true ? "hsl(152 65% 65%)" : "#d4d4d8",
              fontSize: 12.5,
              fontWeight: 700,
              cursor: "pointer",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              gap: 6,
              transition: "all 0.18s ease",
            }}
          >
            <Send size={13} />
            {enableLabel}
          </button>
          <button
            type="button"
            className="ios-tap"
            aria-pressed={value === false}
            onClick={() => onChange(false)}
            style={{
              minHeight: 42,
              padding: "8px 12px",
              borderRadius: 9,
              border:
                value === false
                  ? "1px solid rgba(245, 158, 11, 0.65)"
                  : "1px solid rgba(255,255,255,0.12)",
              background:
                value === false
                  ? "rgba(245, 158, 11, 0.16)"
                  : "rgba(255,255,255,0.03)",
              color: value === false ? "#fcd34d" : "#d4d4d8",
              fontSize: 12.5,
              fontWeight: 700,
              cursor: "pointer",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              gap: 6,
              transition: "all 0.18s ease",
            }}
          >
            <BellOff size={13} />
            {disableLabel}
          </button>
        </div>
      )}

      {warningNote && !isBlocked && (
        <div style={{ fontSize: 11, color: "#fbbf24", lineHeight: 1.4 }}>
          {warningNote}
        </div>
      )}

      {hasError && (
        <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11.5, color: "hsl(0 70% 68%)", fontWeight: 600 }}>
          <AlertCircle size={13} style={{ flexShrink: 0 }} />
          <span>Selecione “{enableLabel}” ou “{disableLabel}” antes de continuar.</span>
        </div>
      )}
    </div>
  );
}
