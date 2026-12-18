import { useLocation } from "wouter";
import { AlertCircle, ArrowLeft } from "lucide-react";

export default function NotFound() {
  const [, navigate] = useLocation();

  return (
    <div
      style={{
        minHeight: "100dvh",
        width: "100%",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        overflowY: "auto",
        background: "hsl(var(--background))",
        color: "hsl(var(--foreground))",
        paddingTop: "calc(24px + var(--sat))",
        paddingBottom: "calc(24px + var(--sab))",
        paddingLeft: "calc(16px + var(--sal))",
        paddingRight: "calc(16px + var(--sar))",
        boxSizing: "border-box",
      }}
    >
      <div
        className="glass shadow-card"
        style={{
          width: "100%",
          maxWidth: 420,
          borderRadius: 16,
          padding: 24,
          display: "flex",
          flexDirection: "column",
          gap: 16,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <div
            style={{
              width: 44,
              height: 44,
              borderRadius: 12,
              background: "hsl(var(--destructive) / 0.14)",
              border: "1px solid hsl(var(--destructive) / 0.3)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: "hsl(var(--destructive))",
              flexShrink: 0,
            }}
          >
            <AlertCircle size={22} />
          </div>
          <div style={{ minWidth: 0 }}>
            <h1 style={{ margin: 0, fontSize: 20, fontWeight: 700, color: "hsl(var(--foreground))" }}>
              Página não encontrada
            </h1>
            <p style={{ margin: "2px 0 0", fontSize: 12, color: "hsl(var(--muted-foreground))" }}>
              Erro 404
            </p>
          </div>
        </div>

        <p style={{ margin: 0, fontSize: 14, lineHeight: 1.55, color: "hsl(var(--muted-foreground))" }}>
          O endereço acessado não existe ou foi movido. Use o botão abaixo para retornar ao workspace.
        </p>

        <button
          type="button"
          className="ios-tap"
          onClick={() => navigate("/")}
          style={{
            minHeight: 44,
            width: "100%",
            borderRadius: 10,
            border: "none",
            background: "linear-gradient(135deg, hsl(var(--primary)), hsl(270 90% 72%))",
            color: "#fff",
            fontSize: 14,
            fontWeight: 600,
            cursor: "pointer",
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            gap: 8,
          }}
        >
          <ArrowLeft size={16} />
          Voltar ao Início
        </button>
      </div>
    </div>
  );
}
