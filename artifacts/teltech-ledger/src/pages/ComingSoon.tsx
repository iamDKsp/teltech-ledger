import { Construction } from "lucide-react";

export function ComingSoon({ module }: { module: string }) {
  return (
    <div
      className="ios-scroll-y"
      style={{
        display: "flex",
        flexDirection: "column",
        paddingTop: 24,
        paddingBottom: 24,
        paddingLeft: "calc(20px + var(--sal))",
        paddingRight: "calc(20px + var(--sar))",
        boxSizing: "border-box",
      }}
    >
      <div style={{ margin: "auto", textAlign: "center", maxWidth: 340, width: "100%", animation: "fadeIn 0.3s ease" }}>
        <div
          style={{
            width: 68,
            height: 68,
            borderRadius: 20,
            background: "rgba(124,90,194,0.1)",
            border: "1px solid rgba(124,90,194,0.18)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            margin: "0 auto 18px",
            color: "hsl(265 85% 62%)",
          }}
        >
          <Construction size={32} />
        </div>
        <h2 style={{ margin: "0 0 8px", fontSize: 20, fontWeight: 700, color: "#f0f0f0", overflowWrap: "anywhere" }}>
          {module}
        </h2>
        <p style={{ margin: "0 auto", fontSize: 14, color: "#9ca3af", maxWidth: 300, lineHeight: 1.5 }}>
          Este módulo está sendo desenvolvido e estará disponível em breve.
        </p>
        <div
          style={{
            marginTop: 22,
            display: "inline-flex",
            alignItems: "center",
            gap: 8,
            background: "rgba(124,90,194,0.08)",
            border: "1px solid rgba(124,90,194,0.18)",
            borderRadius: 10,
            padding: "10px 20px",
            fontSize: 13,
            color: "#b48ef0",
          }}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
            <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.5" />
            <path d="M12 8v4l3 2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
          Em desenvolvimento
        </div>
      </div>
    </div>
  );
}
