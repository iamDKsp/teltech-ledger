import * as React from "react";
import { useLocation } from "wouter";
import {
  Activity,
  CheckSquare,
  ChevronRight,
  DollarSign,
  Flame,
  FolderKanban,
  Home,
  LogOut,
  MessageSquare,
  Plus,
  Search,
  Settings,
  Target,
  Users,
  X,
} from "lucide-react";
import { ResponsiveSheet } from "./ResponsiveSheet";
import type { AppProject } from "../../TeltechLedger";
import { getMemberProfile } from "../../TeltechLedger";

interface MobileMoreSheetProps {
  open: boolean;
  onClose: () => void;
  activeModule: string;
  projects: AppProject[];
  activeProject: AppProject | null;
  user: any;
  logout: () => void;
  onEditProfile: () => void;
  onNewProject: () => void;
  onEditProject: (p: AppProject) => void;
}

export function MobileMoreSheet({
  open,
  onClose,
  activeModule,
  projects,
  activeProject,
  user,
  logout,
  onEditProfile,
  onNewProject,
  onEditProject,
}: MobileMoreSheetProps) {
  const [, navigate] = useLocation();
  const [query, setQuery] = React.useState("");

  React.useEffect(() => {
    if (!open) setQuery("");
  }, [open]);

  const prof = user ? getMemberProfile(user.name) : null;
  const q = query.trim().toLowerCase();

  const defaultProjectPath = activeProject
    ? `/projetos/${activeProject.id}/quadros`
    : projects[0]
      ? `/projetos/${projects[0].id}/quadros`
      : "/projetos";

  const secondaryModules = [
    { id: "project", label: "Projetos", subtitle: "Quadros, Lista, Cronologia & Arquivos", path: defaultProjectPath, icon: FolderKanban },
    { id: "Painel", label: "Painel Global", subtitle: "Produtividade & entregas do workspace", path: "/painel", icon: Activity },
    { id: "Funil Demo", label: "Funil Demo & Régua", subtitle: "Leads, disparos e cadência", path: "/funil-demo", icon: Flame },
    { id: "Metas", label: "Metas & OKRs", subtitle: "Objetivos e resultados-chave", path: "/metas", icon: Target },
    { id: "Membros", label: "Membros da Equipe", subtitle: "Acessos, cargos e convites", path: "/membros", icon: Users },
    { id: "Configurações", label: "Configurações", subtitle: "Geral, Reuniões, WhatsApp & MCP", path: "/configuracoes", icon: Settings },
  ];

  // Quando o usuário digita na busca, incluímos também os 4 atalhos principais para navegação instantânea
  const primaryShortcutModules = [
    { id: "Início", label: "Início", subtitle: "Resumo diário & vencimentos", path: "/", icon: Home },
    { id: "Monitoramento", label: "Conversas (Nexus)", subtitle: "WhatsApp & atendimento", path: "/monitoramento", icon: MessageSquare },
    { id: "Minhas Tarefas", label: "Minhas Tarefas", subtitle: "Atividades atribuídas a você", path: "/minhas-tarefas", icon: CheckSquare },
    { id: "Financeiro", label: "Financeiro", subtitle: "Cockpit, Extrato, DRE & Equipe", path: "/financeiro", icon: DollarSign },
  ];

  const visibleModules = React.useMemo(() => {
    if (!q) return secondaryModules;
    return [...secondaryModules, ...primaryShortcutModules].filter(
      (m) => m.label.toLowerCase().includes(q) || m.subtitle.toLowerCase().includes(q),
    );
  }, [q, defaultProjectPath]);

  const visibleProjects = React.useMemo(() => {
    if (!q) return projects;
    return projects.filter((p) => p.name.toLowerCase().includes(q));
  }, [projects, q]);

  const go = (path: string) => {
    navigate(path);
    onClose();
  };

  return (
    <ResponsiveSheet
      open={open}
      onClose={onClose}
      title="Menu & Projetos"
      subtitle={user?.name ? `Workspace Teltech · ${user.name}` : "Workspace Teltech"}
      icon={
        <img
          src="/teltech-logo.png"
          alt="Teltech"
          style={{
            width: 28,
            height: 28,
            borderRadius: 8,
            objectFit: "cover",
            border: "1px solid rgba(255,255,255,0.1)",
          }}
        />
      }
      mobileVariant="sheet"
      layer="sheet"
      footer={
        <div style={{ display: "flex", gap: 10, width: "100%" }}>
          <button
            type="button"
            className="ios-tap"
            onClick={() => {
              onClose();
              onEditProfile();
            }}
            style={{
              flex: 1,
              minHeight: 44,
              padding: "10px 14px",
              borderRadius: 11,
              background: "rgba(255,255,255,0.06)",
              border: "1px solid rgba(255,255,255,0.1)",
              color: "#f4f4f5",
              fontSize: 13,
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            Editar Perfil
          </button>

          <button
            type="button"
            className="ios-tap"
            onClick={() => {
              onClose();
              logout();
            }}
            style={{
              minHeight: 44,
              padding: "10px 16px",
              borderRadius: 11,
              background: "rgba(239,68,68,0.1)",
              border: "1px solid rgba(239,68,68,0.24)",
              color: "#f87171",
              fontSize: 13,
              fontWeight: 600,
              cursor: "pointer",
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
            }}
          >
            <LogOut size={15} />
            <span>Sair</span>
          </button>
        </div>
      }
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
        {/* Busca rápida iOS */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "0 12px",
            minHeight: 44,
            borderRadius: 12,
            background: "rgba(255,255,255,0.05)",
            border: "1px solid rgba(255,255,255,0.1)",
          }}
        >
          <Search size={16} color="#8e8e93" style={{ flexShrink: 0 }} />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Buscar módulo ou projeto..."
            style={{
              flex: 1,
              minWidth: 0,
              background: "transparent",
              border: "none",
              outline: "none",
              color: "#fafafa",
              fontSize: 16,
              fontFamily: "inherit",
            }}
          />
          {query && (
            <button
              type="button"
              className="ios-tap"
              onClick={() => setQuery("")}
              aria-label="Limpar busca"
              style={{
                width: 32,
                height: 32,
                borderRadius: "50%",
                background: "rgba(255,255,255,0.08)",
                border: "none",
                color: "#d4d4d8",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                cursor: "pointer",
                flexShrink: 0,
              }}
            >
              <X size={14} />
            </button>
          )}
        </div>

        {/* Cartão de perfil compacto (oculto durante busca) */}
        {user && !q && (
          <button
            type="button"
            className="ios-tap"
            onClick={() => {
              onClose();
              onEditProfile();
            }}
            style={{
              width: "100%",
              padding: "12px 14px",
              background: "rgba(255,255,255,0.035)",
              border: "1px solid rgba(255,255,255,0.07)",
              borderRadius: 14,
              display: "flex",
              alignItems: "center",
              gap: 12,
              textAlign: "left",
              cursor: "pointer",
            }}
          >
            <div
              style={{
                width: 44,
                height: 44,
                borderRadius: "50%",
                border: `2px solid ${prof?.color ?? "#7C5AC2"}`,
                overflow: "hidden",
                background: "linear-gradient(135deg,#4f2d8a,#7C5AC2)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontSize: 16,
                fontWeight: 700,
                color: "#fff",
                flexShrink: 0,
              }}
            >
              {user.avatarUrl ? (
                <img src={user.avatarUrl} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
              ) : (
                user.name?.[0]?.toUpperCase()
              )}
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 14, fontWeight: 700, color: "#fafafa", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {user.name}
              </div>
              <div style={{ fontSize: 11.5, fontWeight: 600, color: prof?.color ?? "#A78BFA", marginTop: 1 }}>
                {prof?.role || "Membro"}
              </div>
              <div style={{ fontSize: 11, color: "#8e8e93", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {user.email}
              </div>
            </div>
            <ChevronRight size={16} color="#636366" style={{ flexShrink: 0 }} />
          </button>
        )}

        {/* Módulos (iOS Grouped Inset List) */}
        {visibleModules.length > 0 && (
          <div>
            <div
              style={{
                fontSize: 11,
                fontWeight: 700,
                color: "#71717a",
                letterSpacing: "0.08em",
                textTransform: "uppercase",
                padding: "0 4px 8px",
              }}
            >
              Módulos
            </div>
            <div
              style={{
                background: "rgba(255,255,255,0.03)",
                border: "1px solid rgba(255,255,255,0.07)",
                borderRadius: 14,
                overflow: "hidden",
              }}
            >
              {visibleModules.map((item, idx) => {
                const Icon = item.icon;
                const isActive = activeModule === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className="ios-tap"
                    onClick={() => go(item.path)}
                    style={{
                      width: "100%",
                      minHeight: 50,
                      padding: "10px 14px",
                      display: "flex",
                      alignItems: "center",
                      gap: 12,
                      background: isActive ? "rgba(124,90,194,0.14)" : "transparent",
                      border: "none",
                      borderBottom: idx < visibleModules.length - 1 ? "1px solid rgba(255,255,255,0.06)" : "none",
                      color: isActive ? "#fafafa" : "#d4d4d8",
                      textAlign: "left",
                      cursor: "pointer",
                    }}
                  >
                    <div
                      style={{
                        width: 32,
                        height: 32,
                        borderRadius: 9,
                        background: isActive ? "rgba(124,90,194,0.28)" : "rgba(255,255,255,0.05)",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        color: isActive ? "#c4b5fd" : "#a1a1aa",
                        flexShrink: 0,
                      }}
                    >
                      <Icon size={17} />
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 14, fontWeight: isActive ? 600 : 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {item.label}
                      </div>
                      <div style={{ fontSize: 11.5, color: "#71717a", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {item.subtitle}
                      </div>
                    </div>
                    <ChevronRight size={15} color={isActive ? "#a78bfa" : "#52525b"} style={{ flexShrink: 0 }} />
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Projetos */}
        <div>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "0 4px 8px" }}>
            <span
              style={{
                fontSize: 11,
                fontWeight: 700,
                color: "#71717a",
                letterSpacing: "0.08em",
                textTransform: "uppercase",
              }}
            >
              Projetos ({visibleProjects.length})
            </span>
            <button
              type="button"
              className="ios-tap"
              onClick={() => {
                onClose();
                onNewProject();
              }}
              style={{
                minHeight: 36,
                padding: "4px 10px",
                borderRadius: 8,
                background: "rgba(124,90,194,0.14)",
                border: "1px solid rgba(124,90,194,0.3)",
                color: "#c4b5fd",
                cursor: "pointer",
                fontSize: 12,
                fontWeight: 600,
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
              }}
            >
              <Plus size={14} />
              <span>Novo Projeto</span>
            </button>
          </div>

          {visibleProjects.length === 0 ? (
            <div
              style={{
                padding: 18,
                textAlign: "center",
                fontSize: 13,
                color: "#71717a",
                background: "rgba(255,255,255,0.02)",
                borderRadius: 12,
                border: "1px solid rgba(255,255,255,0.06)",
              }}
            >
              Nenhum projeto encontrado.
            </div>
          ) : (
            <div
              style={{
                background: "rgba(255,255,255,0.03)",
                border: "1px solid rgba(255,255,255,0.07)",
                borderRadius: 14,
                overflow: "hidden",
              }}
            >
              {visibleProjects.map((proj, idx) => {
                const isActive = activeProject?.id === proj.id && activeModule === "project";
                return (
                  <div
                    key={proj.id}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      borderBottom: idx < visibleProjects.length - 1 ? "1px solid rgba(255,255,255,0.06)" : "none",
                      background: isActive ? "rgba(124,90,194,0.14)" : "transparent",
                    }}
                  >
                    <button
                      type="button"
                      className="ios-tap"
                      onClick={() => go(`/projetos/${proj.id}/quadros`)}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        minHeight: 48,
                        padding: "8px 12px",
                        background: "transparent",
                        border: "none",
                        display: "flex",
                        alignItems: "center",
                        gap: 10,
                        color: isActive ? "#fafafa" : "#d4d4d8",
                        fontSize: 14,
                        fontWeight: isActive ? 600 : 500,
                        textAlign: "left",
                        cursor: "pointer",
                      }}
                    >
                      <div
                        style={{
                          width: 26,
                          height: 26,
                          borderRadius: 7,
                          background: proj.icon ? `url(${proj.icon}) center/cover` : proj.color,
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "center",
                          fontSize: 11,
                          fontWeight: 700,
                          color: "#fff",
                          flexShrink: 0,
                        }}
                      >
                        {!proj.icon && proj.name[0]}
                      </div>
                      <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {proj.name}
                      </span>
                    </button>

                    <button
                      type="button"
                      className="ios-tap"
                      aria-label={`Configurações de ${proj.name}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onClose();
                        onEditProject(proj);
                      }}
                      style={{
                        width: 44,
                        height: 44,
                        background: "transparent",
                        border: "none",
                        color: "#71717a",
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                        cursor: "pointer",
                        flexShrink: 0,
                      }}
                    >
                      <Settings size={16} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </ResponsiveSheet>
  );
}
