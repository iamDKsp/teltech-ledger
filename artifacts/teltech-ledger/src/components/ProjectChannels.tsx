import React, { useEffect, useState, useRef, useContext } from "react";
import { Send } from "lucide-react";
import { API } from "../lib/api";
import { AppContext } from "../TeltechLedger";
import { useAuth } from "../lib/auth-context";
import { useViewport } from "../hooks/use-mobile";
import { motion } from "framer-motion";
import { MOTION_EASE } from "../lib/motion";
import { MotionButton } from "./motion";
import { ChatThreadSkeleton } from "./skeletons";

export function ProjectChannels({ projectId }: { projectId: string }) {
  const { user } = useAuth();
  const { setHideMobileNav } = useContext(AppContext);
  const { isMobile } = useViewport();
  const [messages, setMessages] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [body, setBody] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    fetchMessages();
  }, [projectId]);

  useEffect(() => {
    return () => {
      setHideMobileNav?.(false);
    };
  }, [setHideMobileNav]);

  useEffect(() => {
    if (listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [messages]);

  const fetchMessages = async () => {
    setLoading(true);
    setError(null);
    setMessages([]);
    try {
      const res = await API.get<{ messages: any[] }>(`/projects/${projectId}/messages`);
      if (!Array.isArray(res?.messages)) throw new Error("Resposta inválida ao carregar mensagens.");
      setMessages(res.messages);
    } catch (e) {
      console.error("Failed to fetch messages", e);
      setError(e instanceof Error ? e.message : "Não foi possível carregar as mensagens.");
    } finally {
      setLoading(false);
    }
  };

  const handleSend = async () => {
    if (!body.trim() || sending) return;
    setSending(true);
    setError(null);
    try {
      const res = await API.post<{ message: any }>(`/projects/${projectId}/messages`, { body: body.trim() });
      if (!res?.message?.id) throw new Error("Resposta inválida ao enviar mensagem.");
      setMessages(prev => [...prev, res.message]);
      setBody("");
      if (textareaRef.current) {
        textareaRef.current.style.height = "auto";
      }
    } catch (e) {
      console.error("Failed to send message", e);
      setError(e instanceof Error ? e.message : "Não foi possível enviar a mensagem.");
    } finally {
      setSending(false);
    }
  };

  const formatTime = (dateStr: string) => {
    const date = new Date(dateStr);
    const now = new Date();
    const diffMs = now.getTime() - date.getTime();
    const diffMins = Math.floor(diffMs / 60000);
    const diffHours = Math.floor(diffMins / 60);
    const diffDays = Math.floor(diffHours / 24);

    if (diffMins < 1) return "agora";
    if (diffMins < 60) return `há ${diffMins} min`;
    if (diffHours < 24) return `há ${diffHours} hora${diffHours > 1 ? "s" : ""}`;
    if (diffDays === 1) return "ontem";
    return date.toLocaleDateString("pt-BR");
  };

  if (loading) return <ChatThreadSkeleton rows={6} />;

  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0, height: "100%", background: "#111111", overflow: "hidden" }}>
      <div style={{ flexShrink: 0, padding: isMobile ? "12px calc(14px + var(--sar)) 12px calc(14px + var(--sal))" : "20px 24px", borderBottom: "1px solid #242424" }}>
        <h2 style={{ fontSize: isMobile ? 17 : 20, fontWeight: 600, color: "#fafafa", margin: 0 }}>Canal do Projeto</h2>
      </div>
      {error && <div role="alert" style={{ flexShrink: 0, color: "#f87171", padding: isMobile ? "10px 14px" : "12px 24px", fontSize: 13 }}>{error}</div>}

      <div
        ref={listRef}
        className="ios-scroll-y"
        style={{
          padding: isMobile ? "14px calc(14px + var(--sar)) 14px calc(14px + var(--sal))" : 24,
          display: "flex",
          flexDirection: "column",
          gap: 14,
          boxSizing: "border-box",
        }}
      >
        {messages.length === 0 ? !error && (
          <div style={{ margin: "auto", color: "#a1a1aa", textAlign: "center", fontSize: 14 }}>
            <p style={{ margin: "0 0 4px" }}>Nenhuma mensagem ainda.</p>
            <p style={{ margin: 0, opacity: 0.75 }}>Comece a conversa!</p>
          </div>
        ) : (
          messages.map((msg, i) => {
            const isMe = Boolean(user?.id && (msg.userId === user.id || msg.user?.id === user.id));

            return (
              <motion.div
                key={msg.id || i}
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.18, ease: MOTION_EASE.iosSheet }}
                style={{
                  display: "flex",
                  flexDirection: isMe ? "row-reverse" : "row",
                  gap: 10,
                  alignItems: "flex-start",
                  alignSelf: isMe ? "flex-end" : "flex-start",
                  maxWidth: isMobile ? "88%" : "78%",
                }}
              >
                {msg.user?.avatarUrl ? (
                  <img src={msg.user.avatarUrl} alt={msg.user.name} style={{ width: 34, height: 34, borderRadius: "50%", objectFit: "cover", flexShrink: 0 }} />
                ) : (
                  <div style={{ width: 34, height: 34, borderRadius: "50%", background: isMe ? "#6D28D9" : "#7C5AC2", color: "#fff", display: "flex", alignItems: "center", justifyContent: "center", fontWeight: 600, fontSize: 13, flexShrink: 0 }}>
                    {msg.user?.name?.substring(0, 2).toUpperCase() || "??"}
                  </div>
                )}

                <div style={{ display: "flex", flexDirection: "column", alignItems: isMe ? "flex-end" : "flex-start", gap: 4, minWidth: 0 }}>
                  <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
                    <span style={{ color: "#fafafa", fontWeight: 500, fontSize: 13 }}>{isMe ? "Você" : msg.user?.name}</span>
                    <span className="tabular-nums" style={{ color: "#888", fontSize: 11 }}>{formatTime(msg.createdAt)}</span>
                  </div>

                  <div style={{
                    background: isMe ? "rgba(124, 90, 194, 0.22)" : "#1e1e22",
                    border: isMe ? "1px solid rgba(124, 90, 194, 0.35)" : "1px solid rgba(255,255,255,0.05)",
                    padding: "10px 14px",
                    borderRadius: isMe ? "14px 4px 14px 14px" : "4px 14px 14px 14px",
                    color: "#e4e4e7",
                    fontSize: 14,
                    lineHeight: 1.5,
                    whiteSpace: "pre-wrap",
                    overflowWrap: "anywhere",
                    wordBreak: "break-word",
                    maxWidth: "100%",
                  }}>
                    {msg.body}
                  </div>
                </div>
              </motion.div>
            );
          })
        )}
      </div>

      <div style={{
        flexShrink: 0,
        padding: isMobile ? "10px calc(12px + var(--sar)) 10px calc(12px + var(--sal))" : 20,
        borderTop: "1px solid #242424",
        background: "#111111",
      }}>
        <div style={{
          display: "flex",
          alignItems: "flex-end",
          gap: 8,
          background: "#232326",
          borderRadius: 22,
          padding: "6px 6px 6px 14px",
          border: "1px solid #313136"
        }}>
          <textarea
            ref={textareaRef}
            rows={1}
            placeholder="Escreva uma mensagem..."
            value={body}
            disabled={sending}
            onFocus={() => { if (isMobile) setHideMobileNav?.(true); }}
            onBlur={() => { if (isMobile) setHideMobileNav?.(false); }}
            onChange={e => {
              setBody(e.target.value);
              e.currentTarget.style.height = "auto";
              e.currentTarget.style.height = `${Math.min(120, e.currentTarget.scrollHeight)}px`;
            }}
            onKeyDown={e => {
              if (e.key === "Enter" && !e.shiftKey && !isMobile) {
                e.preventDefault();
                handleSend();
              }
            }}
            style={{
              flex: 1,
              minWidth: 0,
              background: "transparent",
              border: "none",
              color: "#fafafa",
              outline: "none",
              fontSize: isMobile ? 16 : 14,
              lineHeight: 1.4,
              resize: "none",
              maxHeight: 120,
              padding: "8px 0",
              fontFamily: "inherit",
            }}
          />
          <MotionButton
            onPointerDown={(e) => { if (isMobile) e.preventDefault(); }}
            onClick={handleSend}
            disabled={!body.trim()}
            status={sending ? "loading" : "idle"}
            iconSize={16}
            aria-label="Enviar mensagem"
            style={{
              background: body.trim() ? "#7C5AC2" : "#313136",
              border: "none",
              borderRadius: "50%",
              width: isMobile ? 44 : 36,
              height: isMobile ? 44 : 36,
              flexShrink: 0,
              cursor: body.trim() ? "pointer" : "not-allowed",
              color: body.trim() ? "#fff" : "#a1a1aa",
            }}
          >
            <Send size={16} style={{ marginLeft: -1 }} />
          </MotionButton>
        </div>
      </div>
    </div>
  );
}
