import { useState, useRef, useEffect } from "react";
import { CheckCircle2, RotateCcw, Upload, FileText, AlertTriangle, ExternalLink, X } from "lucide-react";
import { toast } from "sonner";
import { API } from "../../lib/api";
import { Drawer, Select, DateInput, drawerBtn } from "../../components/finance-ui";
import { useViewport } from "../../hooks/use-mobile";
import { ClientMessageToggleCard } from "../../components/ClientMessageToggleCard";
import { useClientMessagingPolicy } from "../../hooks/use-client-messaging-policy";

export interface SettleableTransaction {
  id: string;
  type: "inflow" | "outflow";
  status: string;
  description: string;
  amount: number;
  dueDate: string;
  paidAt?: string;
  accountId?: string;
  accountName?: string;
  paymentMethod?: string;
  receiptUrl?: string;
  clientId?: string | null;
  clientName?: string;
  supplierName?: string | null;
  originalAmount?: number | null;
}

export interface SettleClientInfo {
  id?: string;
  name?: string | null;
  phone?: string | null;
  status?: string | null;
  whatsappOptIn?: boolean | null;
}

export interface SettleAccountOption {
  id: string;
  name: string;
  isDefault?: boolean;
  currentBalance: number;
}

function formatBRL(cents?: number | null): string {
  if (cents === null || cents === undefined || isNaN(cents)) return "R$ 0,00";
  return (cents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

function parseBRL(value: string): number {
  const cleaned = value.replace(/[^\d,]/g, "").replace(",", ".");
  const num = parseFloat(cleaned || "0");
  return isNaN(num) ? 0 : Math.round(num * 100);
}

function todayISO(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export const PAYMENT_METHOD_OPTIONS = [
  { value: "", label: "— Selecionar forma —" },
  { value: "pix", label: "Pix" },
  { value: "boleto", label: "Boleto Bancário" },
  { value: "credit_card", label: "Cartão de Crédito" },
  { value: "bank_transfer", label: "Transferência (TED/DOC)" },
  { value: "cash", label: "Dinheiro / Espécie" },
] as const;

export function SettleTransactionModal({
  tx,
  accounts,
  clientInfo,
  onClose,
  onSettled,
}: {
  tx: SettleableTransaction;
  accounts: SettleAccountOption[];
  clientInfo?: SettleClientInfo | null;
  onClose: () => void;
  onSettled: () => void;
}) {
  const { isMobile } = useViewport();
  const policy = useClientMessagingPolicy();
  const defaultAccount = accounts.find((a) => a.isDefault) ?? accounts[0];
  const [paidAt, setPaidAt] = useState(todayISO());
  const [amountInput, setAmountInput] = useState((tx.amount / 100).toFixed(2).replace(".", ","));
  const [accountId, setAccountId] = useState(tx.accountId || defaultAccount?.id || "");
  const [paymentMethod, setPaymentMethod] = useState(tx.paymentMethod || "pix");
  const [receiptUrl, setReceiptUrl] = useState(tx.receiptUrl || "");
  const [paymentNotes, setPaymentNotes] = useState("");
  const [uploading, setUploading] = useState(false);
  const [saving, setSaving] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const isClientInflow = tx.type === "inflow" && Boolean(tx.clientId || tx.clientName || clientInfo);
  const clientMsgDisabledReason = !isClientInflow
    ? null
    : !policy.receiptEnabled
      ? "Confirmações de pagamento ao cliente estão desativadas em Configurações → WhatsApp."
      : clientInfo && clientInfo.status && clientInfo.status !== "active"
        ? "Cliente inativo — nenhuma mensagem será enviada."
        : clientInfo && clientInfo.whatsappOptIn === false
          ? "Cliente sem autorização (opt-in) de WhatsApp cadastrada."
          : clientInfo && !clientInfo.phone?.replace(/\D/g, "")
            ? "Cliente sem número de WhatsApp cadastrado."
            : null;

  const clientMsgEligible = isClientInflow && !clientMsgDisabledReason;
  const [sendClientMessage, setSendClientMessage] = useState<boolean | null>(() =>
    !clientMsgEligible ? false : policy.confirmBeforeClientMessage ? null : policy.receiptEnabled,
  );
  const [showMsgChoiceError, setShowMsgChoiceError] = useState(false);

  useEffect(() => {
    if (!policy.loaded) return;
    setSendClientMessage((prev) => {
      if (!clientMsgEligible) return false;
      if (prev !== null) return prev;
      return policy.confirmBeforeClientMessage ? null : policy.receiptEnabled;
    });
  }, [policy.loaded, policy.confirmBeforeClientMessage, policy.receiptEnabled, clientMsgEligible]);

  const receivedCents = parseBRL(amountInput);
  const isPartial = receivedCents > 0 && receivedCents < tx.amount;
  const remainderCents = Math.max(0, tx.amount - receivedCents);
  const isExcess = receivedCents > tx.amount;

  const handleUploadReceipt = async (file?: File | null) => {
    if (!file) return;
    try {
      setUploading(true);
      const fd = new FormData();
      fd.append("file", file);
      const res = await API.postForm<{ url: string }>("/upload", fd);
      if (res?.url) {
        setReceiptUrl(res.url);
        toast.success("Comprovante anexado com sucesso.");
      }
    } catch (err: any) {
      toast.error(err?.message || "Erro ao enviar comprovante.");
    } finally {
      setUploading(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (receivedCents <= 0) {
      toast.error("Informe um valor recebido/pago maior que zero.");
      return;
    }
    if (isExcess) {
      toast.error("O valor da baixa não pode exceder o valor do lançamento. Edite o lançamento se houve acréscimo.");
      return;
    }
    if (!paidAt) {
      toast.error("Informe a data do pagamento.");
      return;
    }
    if (clientMsgEligible && policy.confirmBeforeClientMessage && sendClientMessage === null) {
      setShowMsgChoiceError(true);
      toast.error("Escolha se deseja enviar ou não o recibo no WhatsApp ao cliente.");
      return;
    }
    const finalSendClientMessage = clientMsgEligible ? Boolean(sendClientMessage) : false;
    try {
      setSaving(true);
      const res = await API.post(`/finance/transactions/${tx.id}/settle`, {
        paidAt,
        receivedAmount: receivedCents,
        accountId: accountId || null,
        paymentMethod: paymentMethod || null,
        receiptUrl: receiptUrl || null,
        paymentNotes: paymentNotes.trim() || null,
        sendClientMessage: finalSendClientMessage,
      });
      if (res?.partial) {
        toast.success(
          finalSendClientMessage && res?.clientMessageQueued
            ? `Baixa parcial registrada e recibo enfileirado no WhatsApp! Saldo restante de ${formatBRL(remainderCents)} criado em aberto.`
            : `Baixa parcial registrada sem envio de mensagem ao cliente! Saldo restante de ${formatBRL(remainderCents)} criado em aberto.`,
        );
      } else if (isClientInflow) {
        toast.success(
          finalSendClientMessage && res?.clientMessageQueued
            ? "Baixa confirmada! Recibo enviado ao cliente no WhatsApp."
            : "Baixa confirmada sem enviar mensagem ao cliente.",
        );
      } else {
        toast.success("Baixa confirmada e saldo bancário atualizado.");
      }
      onSettled();
    } catch (err: any) {
      toast.error(err?.message || "Erro ao confirmar baixa.");
    } finally {
      setSaving(false);
    }
  };

  const inputStyle: React.CSSProperties = {
    width: "100%",
    background: "#111113",
    border: "1px solid rgba(255,255,255,0.12)",
    borderRadius: 8,
    padding: "10px",
    color: "#fff",
    fontSize: 13,
    outline: "none",
    boxSizing: "border-box",
  };

  return (
    <Drawer
      title="Confirmar Baixa Financeira"
      subtitle={tx.type === "inflow" ? "Liquidação de recebimento com trilha de auditoria" : "Liquidação de pagamento com trilha de auditoria"}
      icon={<CheckCircle2 size={18} style={{ color: "#10B981" }} />}
      onClose={onClose}
      onSubmit={handleSubmit}
      width={520}
      zIndex={10200}
      footer={
        <>
          <button type="button" onClick={onClose} style={drawerBtn.ghost}>
            Cancelar
          </button>
          <button type="submit" disabled={saving || uploading || isExcess} style={drawerBtn.primary(saving || uploading || isExcess)}>
            {saving ? "Confirmando..." : isPartial ? `Confirmar Baixa Parcial (${formatBRL(receivedCents)})` : `Confirmar Baixa (${formatBRL(receivedCents)})`}
          </button>
        </>
      }
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        {/* Summary Card */}
        <div
          style={{
            background: "linear-gradient(135deg, rgba(16,185,129,0.10), rgba(26,26,30,0.9))",
            border: "1px solid rgba(16,185,129,0.28)",
            borderRadius: 12,
            padding: "14px 16px",
            display: "flex",
            flexDirection: "column",
            gap: 6,
          }}
        >
          <div style={{ fontSize: 14, fontWeight: 700, color: "#fafafa", overflowWrap: "anywhere" }}>{tx.description}</div>
          <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 8, fontSize: 12, color: "#a1a1aa" }}>
            <span>{tx.clientName ? `Cliente: ${tx.clientName}` : tx.supplierName ? `Fornecedor: ${tx.supplierName}` : tx.type === "inflow" ? "Entrada" : "Saída"}</span>
            <strong className="tabular-nums" style={{ color: "#10B981", fontSize: 14 }}>{formatBRL(tx.amount)}</strong>
          </div>
        </div>

        {/* Date + Amount */}
        <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr", gap: 12 }}>
          <div>
            <label style={{ display: "block", fontSize: 11, fontWeight: 700, color: "#a1a1aa", marginBottom: 4 }}>Data do Pagamento *</label>
            <DateInput value={paidAt} onChange={(e) => setPaidAt(e.target.value)} style={inputStyle} />
          </div>
          <div>
            <label style={{ display: "block", fontSize: 11, fontWeight: 700, color: "#a1a1aa", marginBottom: 4 }}>
              Valor {tx.type === "inflow" ? "Recebido" : "Pago"} (R$) *
            </label>
            <input
              type="text"
              inputMode="decimal"
              value={amountInput}
              onChange={(e) => setAmountInput(e.target.value)}
              placeholder="0,00"
              className="tabular-nums"
              style={{
                ...inputStyle,
                borderColor: isExcess ? "#EF4444" : isPartial ? "#F59E0B" : "rgba(255,255,255,0.12)",
                fontWeight: 700,
              }}
            />
          </div>
        </div>

        {isPartial && (
          <div
            style={{
              background: "rgba(245,158,11,0.12)",
              border: "1px solid rgba(245,158,11,0.35)",
              borderRadius: 10,
              padding: "10px 12px",
              display: "flex",
              gap: 10,
              alignItems: "flex-start",
              fontSize: 12,
              color: "#fcd34d",
              lineHeight: 1.45,
            }}
          >
            <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
            <div>
              <strong>Baixa parcial detectada:</strong> este lançamento será liquidado por{" "}
              <strong className="tabular-nums">{formatBRL(receivedCents)}</strong> e um novo lançamento pendente de{" "}
              <strong className="tabular-nums">{formatBRL(remainderCents)}</strong> será gerado automaticamente com o saldo restante.
            </div>
          </div>
        )}

        {isExcess && (
          <div style={{ fontSize: 12, color: "#EF4444" }}>
            O valor informado ({formatBRL(receivedCents)}) ultrapassa o valor original ({formatBRL(tx.amount)}).
          </div>
        )}

        {/* Bank Account + Payment Method */}
        <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr", gap: 12 }}>
          <div>
            <label style={{ display: "block", fontSize: 11, fontWeight: 700, color: "#a1a1aa", marginBottom: 4 }}>Conta Bancária *</label>
            <Select value={accountId} onChange={(e) => setAccountId(e.target.value)} style={inputStyle}>
              <option value="">— Selecionar conta —</option>
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} {a.isDefault ? "(Principal)" : ""}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <label style={{ display: "block", fontSize: 11, fontWeight: 700, color: "#a1a1aa", marginBottom: 4 }}>Forma de Pagamento</label>
            <Select value={paymentMethod} onChange={(e) => setPaymentMethod(e.target.value)} style={inputStyle}>
              {PAYMENT_METHOD_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </Select>
          </div>
        </div>

        {/* Receipt Attachment */}
        <div>
          <label style={{ display: "block", fontSize: 11, fontWeight: 700, color: "#a1a1aa", marginBottom: 6 }}>Comprovante / Anexo (opcional)</label>
          <input
            ref={fileRef}
            type="file"
            accept="image/*,.pdf,.heic,.heif"
            style={{ display: "none" }}
            onChange={(e) => void handleUploadReceipt(e.target.files?.[0])}
          />
          {receiptUrl ? (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                padding: "6px 8px 6px 12px",
                minHeight: 44,
                borderRadius: 8,
                background: "rgba(139,92,246,0.12)",
                border: "1px solid rgba(139,92,246,0.3)",
                fontSize: 12,
              }}
            >
              <a
                href={receiptUrl}
                target="_blank"
                rel="noreferrer"
                style={{ color: "#c4b5fd", display: "inline-flex", alignItems: "center", gap: 6, textDecoration: "none", fontWeight: 600 }}
              >
                <FileText size={14} /> Ver comprovante anexado <ExternalLink size={12} />
              </a>
              <button
                type="button"
                className="ios-tap"
                onClick={() => setReceiptUrl("")}
                aria-label="Remover comprovante"
                style={{ background: "rgba(255,255,255,0.06)", border: "none", borderRadius: 8, color: "#ccc", cursor: "pointer", width: 38, height: 38, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}
              >
                <X size={16} />
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="ios-tap"
              disabled={uploading}
              onClick={() => fileRef.current?.click()}
              style={{
                width: "100%",
                minHeight: 44,
                padding: "10px 14px",
                borderRadius: 8,
                background: "rgba(255,255,255,0.03)",
                border: "1px dashed rgba(255,255,255,0.18)",
                color: "#d4d4d8",
                fontSize: 12.5,
                fontWeight: 600,
                cursor: "pointer",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                gap: 8,
              }}
            >
              <Upload size={14} /> {uploading ? "Enviando comprovante..." : "Anexar comprovante (PDF ou imagem)"}
            </button>
          )}
        </div>

        {/* Client WhatsApp Receipt Enable/Disable */}
        {isClientInflow && (
          <ClientMessageToggleCard
            value={sendClientMessage}
            onChange={(next) => {
              setSendClientMessage(next);
              setShowMsgChoiceError(false);
            }}
            requireExplicitChoice={policy.confirmBeforeClientMessage}
            showValidationError={showMsgChoiceError}
            recipientName={clientInfo?.name ?? tx.clientName ?? null}
            recipientPhone={clientInfo?.phone ?? null}
            messageLabel="Recibo de confirmação de pagamento no WhatsApp"
            disabledReason={clientMsgDisabledReason}
            enableLabel="Sim, enviar recibo"
            disableLabel="Não enviar mensagem"
          />
        )}

        {/* Notes */}
        <div>
          <label style={{ display: "block", fontSize: 11, fontWeight: 700, color: "#a1a1aa", marginBottom: 4 }}>Observação da Baixa</label>
          <textarea
            rows={2}
            value={paymentNotes}
            onChange={(e) => setPaymentNotes(e.target.value)}
            placeholder="Ex.: Pix confirmado no extrato Mercado Pago..."
            style={{ ...inputStyle, resize: "vertical" }}
          />
        </div>
      </div>
    </Drawer>
  );
}

export function RevertSettlementModal({
  tx,
  onClose,
  onReverted,
}: {
  tx: SettleableTransaction;
  onClose: () => void;
  onReverted: () => void;
}) {
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (reason.trim().length < 3) {
      toast.error("Informe o motivo do estorno (mínimo 3 caracteres).");
      return;
    }
    try {
      setSaving(true);
      await API.post(`/finance/transactions/${tx.id}/revert-settlement`, {
        reason: reason.trim(),
      });
      toast.success("Baixa revertida com sucesso! Lançamento voltou para Pendente e saldo estornado.");
      onReverted();
    } catch (err: any) {
      toast.error(err?.message || "Não foi possível reverter a baixa.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Drawer
      title="Estornar / Reverter Baixa"
      subtitle="Desfaz a liquidação, estorna o saldo bancário e registra trilha de auditoria"
      icon={<RotateCcw size={18} style={{ color: "#F59E0B" }} />}
      onClose={onClose}
      onSubmit={handleSubmit}
      width={480}
      zIndex={10200}
      footer={
        <>
          <button type="button" onClick={onClose} style={drawerBtn.ghost}>
            Cancelar
          </button>
          <button
            type="submit"
            disabled={saving || reason.trim().length < 3}
            style={{
              padding: "9px 18px",
              borderRadius: 8,
              border: "none",
              background: saving || reason.trim().length < 3 ? "rgba(245,158,11,0.3)" : "linear-gradient(135deg, #F59E0B, #D97706)",
              color: "#fff",
              fontSize: 13,
              fontWeight: 700,
              cursor: saving || reason.trim().length < 3 ? "not-allowed" : "pointer",
            }}
          >
            {saving ? "Revertendo..." : "Confirmar Reversão"}
          </button>
        </>
      }
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        <div
          style={{
            background: "rgba(245,158,11,0.08)",
            border: "1px solid rgba(245,158,11,0.3)",
            borderRadius: 12,
            padding: "14px 16px",
            display: "flex",
            flexDirection: "column",
            gap: 6,
          }}
        >
          <div style={{ fontSize: 14, fontWeight: 700, color: "#fafafa" }}>{tx.description}</div>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, fontSize: 12, color: "#a1a1aa" }}>
            <span style={{ minWidth: 0 }}>Conta: {tx.accountName || "Conta Geral (sem conta)"}</span>
            <strong className="tabular-nums" style={{ color: "#F59E0B", whiteSpace: "nowrap", flexShrink: 0 }}>{formatBRL(tx.amount)}</strong>
          </div>
          {tx.originalAmount && tx.originalAmount > tx.amount && (
            <div style={{ fontSize: 11, color: "#fcd34d", marginTop: 4 }}>
              Esta foi uma baixa parcial (valor original {formatBRL(tx.originalAmount)}). Se o saldo restante ainda estiver pendente, ele será reunificado automaticamente.
            </div>
          )}
        </div>

        <div>
          <label style={{ display: "block", fontSize: 11, fontWeight: 700, color: "#a1a1aa", marginBottom: 4 }}>
            Motivo da Reversão *
          </label>
          <textarea
            rows={3}
            required
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Ex.: Baixa efetuada por engano na parcela incorreta; pagamento ainda não caiu no extrato..."
            style={{
              width: "100%",
              background: "#111113",
              border: "1px solid rgba(255,255,255,0.14)",
              borderRadius: 8,
              padding: "10px",
              color: "#fff",
              fontSize: 13,
              outline: "none",
              boxSizing: "border-box",
              resize: "vertical",
            }}
          />
        </div>
      </div>
    </Drawer>
  );
}
