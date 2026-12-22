export type ConnectionStatus = "disconnected" | "connecting" | "qr" | "connected";

export interface WhatsAppStatus {
  status: ConnectionStatus;
  connected?: boolean;
  qr?: string | null;
  phone?: string | null;
  configured?: boolean;
  paired?: boolean;
  connectedAt?: string | null;
  lastError?: string | null;
  sessionState?: "conectado" | "desconectado" | "aguardando_qr" | "sessao_expirada" | "restrito" | "banido";
  disconnectedAt?: string | null;
  disconnectReason?: string | null;
  lastActivityAt?: string | null;
}

export type PixKeyTypeSetting = "auto" | "cpf" | "cnpj" | "phone" | "email" | "random";
export type PixDeliveryMode = "text" | "native";

export interface WhatsAppSettings {
  autoBillingEnabled: boolean;
  daysBeforeDue: number;
  sendOnDueDate: boolean;
  daysAfterDue: number;
  dailySendHour: number;
  sendOnWeekends: boolean;
  consolidateSameDayBilling: boolean;
  pixKey: string;
  pixKeyType: PixKeyTypeSetting;
  pixMerchantName: string;
  pixMerchantCity: string;
  pixDeliveryMode: PixDeliveryMode;
  withdrawalAlertsEnabled: boolean;
  expenseAlertsEnabled: boolean;
  movementAlertsEnabled: boolean;
  clientMessagePushEnabled: boolean;
  paymentAlertsEnabled: boolean;
  receiptEnabled: boolean;
  confirmBeforeClientMessage: boolean;
  optOutHintEnabled: boolean;
  dailyMessageLimit: number;
  assistantName: string;
  companyName: string;
  /** Custom bodies by template kind; a missing key means the built-in default. */
  templates: Record<string, string>;
  pixKeyResolved?: { type: string; label: string; key: string } | null;
}

export const emptySettings: WhatsAppSettings = {
  autoBillingEnabled: false,
  daysBeforeDue: 3,
  sendOnDueDate: true,
  daysAfterDue: 3,
  dailySendHour: 10,
  sendOnWeekends: true,
  consolidateSameDayBilling: true,
  pixKey: "",
  pixKeyType: "auto",
  pixMerchantName: "",
  pixMerchantCity: "",
  pixDeliveryMode: "native",
  withdrawalAlertsEnabled: false,
  expenseAlertsEnabled: true,
  movementAlertsEnabled: true,
  clientMessagePushEnabled: true,
  paymentAlertsEnabled: false,
  receiptEnabled: true,
  confirmBeforeClientMessage: true,
  optOutHintEnabled: true,
  dailyMessageLimit: 100,
  assistantName: "Nexus",
  companyName: "Teltech",
  templates: {},
  pixKeyResolved: null,
};

export interface WhatsAppMessage {
  id?: string;
  kind?: string;
  templateModel?: string | null;
  channel?: string | null;
  origin?: "regua_automatica" | "manual_ui" | "mcp" | null;
  status?: string;
  blockReason?: string | null;
  billingDedupeKey?: string | null;
  clientName?: string | null;
  recipient?: string;
  body?: string;
  attempts?: number;
  maxAttempts?: number;
  waMessageId?: string | null;
  providerErrorCode?: string | null;
  providerErrorMessage?: string | null;
  lastError?: string | null;
  createdAt?: string;
  sentAt?: string | null;
  deliveredAt?: string | null;
  readAt?: string | null;
  failedAt?: string | null;
  cancelledAt?: string | null;
}

export interface WhatsAppContact {
  id: string;
  userId: string | null;
  name: string;
  nickname: string | null;
  roleLabel: string | null;
  phone: string;
  callName: string;
  active: boolean;
  notifyWithdrawals: boolean;
  notifyPayments: boolean;
  notifyExpenses: boolean;
  notifyMovements: boolean;
}

export interface WorkspaceMemberOption {
  id: string;
  name: string;
  phone: string | null;
  role: string;
}

export interface TemplateVariable {
  key: string;
  label: string;
  example: string;
}

export type TemplateKind =
  | "billing_before"
  | "billing_due"
  | "billing_overdue"
  | "payment_receipt"
  | "withdrawal_alert"
  | "payment_alert";

export interface TemplateInfo {
  kind: TemplateKind;
  label: string;
  description: string;
  audience: "client" | "partner";
  supportsPix: boolean;
  variables: TemplateVariable[];
  defaultBody: string;
}

export interface PreviewResult {
  text: string;
  fallbackText: string | null;
  footer: string | null;
  pix: {
    mode: PixDeliveryMode;
    key: string;
    formattedKey?: string;
    keyType: string;
    code: string;
    merchantName: string;
    amountCents: number;
  } | null;
  unknownVariables: string[];
}

export interface TestResult {
  phone: string;
  mode: "plain" | "native" | "text_with_code";
  fallbackReason?: string;
  latencyMs: number;
  waMessageId: string | null;
  messageId: string;
}

export type TestKind = "connection" | "pix_button" | TemplateKind;
