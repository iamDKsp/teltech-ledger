import React, { useEffect, useState } from "react";
import { FileText, Image as ImageIcon, Film, File, Upload, Download, Search, LayoutGrid, List, X, RefreshCw } from "lucide-react";
import { API } from "../lib/api";
import { useViewport } from "../hooks/use-mobile";
import { SlidingTabs, TabTransition } from "./motion";
import { FileGridSkeleton } from "./skeletons";

export function ProjectFiles({ projectId }: { projectId: string }) {
  const { isMobile } = useViewport();
  const [files, setFiles] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid");
  const [searchTerm, setSearchTerm] = useState("");

  useEffect(() => {
    fetchFiles();
  }, [projectId]);

  const fetchFiles = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await API.get<{ files: any[] }>(`/projects/${projectId}/files`);
      if (!Array.isArray(res?.files)) throw new Error("Resposta inválida ao carregar arquivos.");
      setFiles(res.files);
    } catch (e) {
      console.error("Failed to load files", e);
      setError(e instanceof Error ? e.message : "Não foi possível carregar os arquivos.");
    } finally {
      setLoading(false);
    }
  };

  const filteredFiles = files.filter(f =>
    (f.fileName || "").toLowerCase().includes(searchTerm.toLowerCase())
  );

  const formatSize = (bytes: number) => {
    if (!bytes) return "0 B";
    const k = 1024;
    const sizes = ["B", "KB", "MB", "GB"];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + " " + sizes[i];
  };

  const getIcon = (type: string) => {
    if (type?.startsWith("image/")) return <ImageIcon size={24} color="#7C5AC2" />;
    if (type?.startsWith("video/")) return <Film size={24} color="#7C5AC2" />;
    if (type?.includes("pdf") || type?.includes("text")) return <FileText size={24} color="#7C5AC2" />;
    return <File size={24} color="#7C5AC2" />;
  };

  if (loading) return <FileGridSkeleton viewMode={viewMode} isMobile={isMobile} />;
  if (error) {
    return (
      <div className="ios-scroll-y" style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: 24, gap: 12, textAlign: "center" }}>
        <div role="alert" style={{ color: "#f87171", fontSize: 14 }}>{error}</div>
        <button type="button" className="ios-tap" onClick={fetchFiles} style={{ minHeight: 44, padding: "10px 18px", borderRadius: 10, background: "rgba(124,90,194,0.16)", border: "1px solid rgba(124,90,194,0.35)", color: "#c4b5fd", fontSize: 13, fontWeight: 600, cursor: "pointer", display: "inline-flex", alignItems: "center", gap: 8 }}>
          <RefreshCw size={14} /> Tentar novamente
        </button>
      </div>
    );
  }

  return (
    <div
      className="ios-scroll-y"
      style={{
        padding: isMobile ? "14px calc(14px + var(--sar)) 36px calc(14px + var(--sal))" : 24,
        display: "flex",
        flexDirection: "column",
        gap: isMobile ? 16 : 24,
        boxSizing: "border-box",
      }}
    >
      <div style={{
        display: "flex",
        flexDirection: isMobile ? "column" : "row",
        justifyContent: "space-between",
        alignItems: isMobile ? "stretch" : "center",
        gap: 12,
      }}>
        <h2 style={{ fontSize: isMobile ? 20 : 24, fontWeight: 700, color: "#fafafa", margin: 0 }}>Arquivos</h2>

        <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
          <div style={{
            flex: isMobile ? 1 : undefined,
            minWidth: 0,
            display: "flex",
            alignItems: "center",
            background: "#232326",
            padding: "6px 10px",
            minHeight: isMobile ? 44 : 36,
            borderRadius: 10,
            border: "1px solid #313136",
            boxSizing: "border-box",
          }}>
            <Search size={16} color="#a1a1aa" style={{ marginRight: 8, flexShrink: 0 }} />
            <input
              type="text"
              placeholder="Buscar arquivo..."
              value={searchTerm}
              onChange={e => setSearchTerm(e.target.value)}
              style={{
                flex: 1,
                minWidth: 0,
                background: "transparent",
                border: "none",
                color: "#fafafa",
                outline: "none",
                width: isMobile ? "100%" : 200,
                fontSize: isMobile ? 16 : 13,
              }}
            />
            {searchTerm && (
              <button
                type="button"
                className="ios-tap"
                onClick={() => setSearchTerm("")}
                aria-label="Limpar busca"
                style={{ background: "transparent", border: "none", color: "#888", cursor: "pointer", width: 28, height: 28, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}
              >
                <X size={15} />
              </button>
            )}
          </div>

          <SlidingTabs
            layoutId="project-files-view-mode"
            variant="pill"
            size="sm"
            value={viewMode}
            onChange={(m) => setViewMode(m)}
            items={[
              { id: "grid", label: <LayoutGrid size={16} />, title: "Grade" },
              { id: "list", label: <List size={16} />, title: "Lista" },
            ]}
          />
        </div>
      </div>

      {files.length === 0 ? (
        <div style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", flex: 1, color: "#a1a1aa", textAlign: "center", padding: "32px 16px" }}>
          <Upload size={44} style={{ marginBottom: 14, opacity: 0.5 }} />
          <p style={{ fontSize: 16, margin: "0 0 6px" }}>Nenhum arquivo no projeto</p>
          <p style={{ fontSize: 13, opacity: 0.7, margin: 0 }}>Arquivos anexados às tarefas aparecerão aqui.</p>
        </div>
      ) : filteredFiles.length === 0 ? (
        <div style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: "40px 16px", color: "#a1a1aa", textAlign: "center", background: "#161619", borderRadius: 12, border: "1px dashed rgba(255,255,255,0.08)" }}>
          <Search size={32} style={{ marginBottom: 10, opacity: 0.5 }} />
          <p style={{ fontSize: 14, margin: "0 0 8px", color: "#e4e4e7" }}>Nenhum arquivo encontrado para "{searchTerm}"</p>
          <button type="button" className="ios-tap" onClick={() => setSearchTerm("")} style={{ minHeight: 44, padding: "6px 14px", borderRadius: 8, background: "rgba(124,90,194,0.15)", border: "1px solid rgba(124,90,194,0.3)", color: "#c4b5fd", fontSize: 12, fontWeight: 600, cursor: "pointer" }}>
            Limpar busca
          </button>
        </div>
      ) : (
        <TabTransition activeKey={viewMode}>
        <div style={viewMode === "grid" ? {
          display: "grid",
          gridTemplateColumns: isMobile ? "1fr" : "repeat(auto-fill, minmax(220px, 1fr))",
          gap: isMobile ? 12 : 16
        } : {
          display: "flex",
          flexDirection: "column",
          gap: 10
        }}>
          {filteredFiles.map(file => (
            <div key={file.id} style={{
              background: "#1a1a1a",
              border: "1px solid #242424",
              borderRadius: 12,
              padding: isMobile ? 14 : 16,
              display: viewMode === "grid" ? "flex" : isMobile ? "flex" : "grid",
              gridTemplateColumns: viewMode === "list" && !isMobile ? "auto 1fr auto auto" : undefined,
              flexDirection: viewMode === "grid" ? "column" : "row",
              alignItems: viewMode === "grid" ? "stretch" : "center",
              gap: isMobile ? 12 : 16,
              minWidth: 0,
            }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
                <div style={{
                  width: 44,
                  height: 44,
                  borderRadius: 10,
                  background: "#7C5AC222",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  flexShrink: 0,
                }}>
                  {getIcon(file.fileType)}
                </div>
                {viewMode === "grid" && (
                  <a
                    href={file.fileUrl}
                    target="_blank"
                    rel="noreferrer"
                    aria-label={`Baixar ${file.fileName}`}
                    className="ios-tap"
                    style={{
                      background: "#2b2b2e",
                      border: "1px solid rgba(255,255,255,0.06)",
                      borderRadius: 10,
                      width: 44,
                      height: 44,
                      cursor: "pointer",
                      color: "#fafafa",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      textDecoration: "none",
                      flexShrink: 0,
                    }}
                  >
                    <Download size={18} />
                  </a>
                )}
              </div>

              <div style={{ flex: 1, minWidth: 0, width: "100%" }}>
                <div style={{ color: "#fafafa", fontWeight: 500, fontSize: 14, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                  {file.fileName}
                </div>
                <div style={{ color: "#a1a1aa", fontSize: 12, marginTop: 3, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                  De: {file.taskTitle}
                </div>
                {(viewMode === "grid" || isMobile) && (
                  <div className="tabular-nums" style={{ color: "#888", fontSize: 11, marginTop: 6 }}>
                    {formatSize(file.fileSize)} • {new Date(file.createdAt).toLocaleDateString("pt-BR")}
                  </div>
                )}
              </div>

              {viewMode === "list" && !isMobile && (
                <div className="tabular-nums" style={{ color: "#888", fontSize: 12, textAlign: "right", flexShrink: 0 }}>
                  <div>{formatSize(file.fileSize)}</div>
                  <div>{new Date(file.createdAt).toLocaleDateString("pt-BR")}</div>
                </div>
              )}

              {viewMode === "list" && (
                <a
                  href={file.fileUrl}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={`Baixar ${file.fileName}`}
                  className="ios-tap"
                  style={{
                    background: "#2b2b2e",
                    border: "1px solid rgba(255,255,255,0.06)",
                    borderRadius: 10,
                    width: 44,
                    height: 44,
                    cursor: "pointer",
                    color: "#fafafa",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    textDecoration: "none",
                    flexShrink: 0,
                  }}
                >
                  <Download size={18} />
                </a>
              )}
            </div>
          ))}
        </div>
        </TabTransition>
      )}
    </div>
  );
}
