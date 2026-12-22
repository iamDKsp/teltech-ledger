import { useEffect, useState } from "react";
import { BellRing, CalendarClock, Check, CheckCheck, CircleAlert, Clock3, Copy, Flame, QrCode, Send, ShieldCheck, Sparkles, WalletCards } from "lucide-react";
import { toast } from "sonner";
import { API } from "@/lib/api";
import { cn } from "@/lib/utils";
import type { PixKeyTypeSetting, TestResult, WhatsAppSettings, WhatsAppStatus } from "./types";
import { Badge, Btn, Card, Field, NumberInput, Segmented, SelectInput, SubHeading, TextInput, ToggleRow } from "./ui";

type Patch = (patch: Partial<WhatsAppSettings>) => void;

const keyTypeOptions: { value: PixKeyTypeSetting; label: string }[] = [
  { value: "auto", label: "Detectar automaticamente" },
  { value: "phone", label: "Celular" },
  { value: "cpf", label: "CPF" },
  { value: "cnpj", label: "CNPJ" },
  { value: "email", label: "E-mail" },
  { value: "random", label: "Chave aleatória" },
];

function TimelineStep({ active, title, subtitle, icon, tone }: { active: boolean; title: string; subtitle: string; icon: React.ReactNode; tone: "primary" | "warning" | "danger" }) {
  const toneClass = {
    primary: "border-primary/40 bg-primary/15 text-primary",
    warning: "border-amber-500/40 bg-amber-500/15 text-amber-400",
    danger: "border-destructive/40 bg-destructive/15 text-destructive",
  }[tone];
  return (
    <div className={cn("relative z-10 flex flex-col items-center gap-2 text-center transition", !active && "opacity-40 grayscale")}>
      <div className={cn("flex h-11 w-11 items-center justify-center rounded-full border backdrop-blur", active ? toneClass : "border-border bg-muted text-muted-foreground")}>{icon}</div>
      <div>
        <p className="text-xs font-semibold text-foreground">{title}</p>
        <p className="text-[11px] text-muted-foreground">{active ? subtitle : "desligado"}</p>
      </div>
    </div>
  );
}

export function BillingRules({
  settings,
  connection,
  onChange,
  onTested,
}: {
  settings: WhatsAppSettings;
  connection?: WhatsAppStatus;
  onChange: Patch;
  onTested?: () => void;
}) {
  const [detected, setDetected] = useState<{
    type: string | null;
    label: string | null;
    whatsappKeyType?: string | null;
    normalizedKey?: string | null;
    formattedKey?: string | null;
    code?: string | null;
  } | null>(null);
  const [copiedPixCode, setCopiedPixCode] = useState(false);
  const [testingPixButton, setTestingPixButton] = useState(false);

  useEffect(() => {
    const key = settings.pixKey.trim();
    if (!key) {
      setDetected(null);
      return;
    }
    const timer = window.setTimeout(() => {
      API.post<{
        type: string | null;
        label: string | null;
        whatsappKeyType?: string | null;
        normalizedKey?: string | null;
        formattedKey?: string | null;
        code?: string | null;
      }>("/whatsapp/pix/detect", {
        key,
        keyType: settings.pixKeyType,
        merchantName: settings.pixMerchantName || settings.companyName || "Teltech",
        merchantCity: settings.pixMerchantCity || "SAO PAULO",
      })
        .then(setDetected)
        .catch(() => setDetected(null));
    }, 350);
    return () => window.clearTimeout(timer);
  }, [settings.pixKey, settings.pixKeyType, settings.pixMerchantName, settings.pixMerchantCity, settings.companyName]);

  const handleCopyStaticPix = async () => {
    if (!detected?.code) return;
    try {
      await navigator.clipboard.writeText(detected.code);
      setCopiedPixCode(true);
      toast.success("Código Pix Copia e Cola copiado.");
      window.setTimeout(() => setCopiedPixCode(false), 2500);
    } catch {
      toast.error("Não foi possível copiar automaticamente. Toque no código abaixo para selecionar.");
    }
  };

  const handleTestPixButton = async () => {
    if (!detected?.normalizedKey || testingPixButton) return;
    setTestingPixButton(true);
    try {
      await API.post<TestResult>("/whatsapp/test", {
        kind: "pix_button",
        target: "self",
        overrides: {
          pixKey: settings.pixKey.trim(),
          pixKeyType: settings.pixKeyType,
          pixMerchantName: settings.pixMerchantName.trim(),
          companyName: settings.companyName.trim(),
        },
      });
      toast.success("Botão nativo “Copiar chave Pix” enviado para o seu WhatsApp conectado!");
      onTested?.();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : "Não foi possível enviar o teste do botão Pix.");
    } finally {
      setTestingPixButton(false);
    }
  };

  const connected = connection?.status === "connected";

  const number = (value: string) => (value === "" ? Number.NaN : Number(value));
  const hour = Number.isFinite(settings.dailySendHour) ? `${String(settings.dailySendHour).padStart(2, "0")}:00` : "--:--";
  const keyFilled = settings.pixKey.trim().length > 0;

  return (
    <div className="space-y-6">
      <Card
        icon={<CalendarClock size={19} />}
        title="Cobrança automática de parcelas"
        description="O Nexus lembra seus clientes sozinho, apenas em lançamentos a receber de clientes com autorização de WhatsApp registrada."
      >
        <div className="space-y-5">
          <ToggleRow
            icon={<BellRing size={18} />}
            title="Cobrança automática"
            description="Envia lembretes conforme o vencimento de cada parcela."
            help="Desligada, nenhuma cobrança sai sozinha. Você ainda pode cobrar manualmente pelo financeiro."
            checked={settings.autoBillingEnabled}
            onChange={(value) => onChange({ autoBillingEnabled: value })}
          />

          <div className="relative rounded-xl border border-border bg-background/40 px-2.5 py-5 sm:px-4 sm:py-6">
            <div aria-hidden className="absolute left-[16.6%] right-[16.6%] top-[2.9rem] h-px bg-gradient-to-r from-primary/60 via-amber-500/60 to-destructive/60 sm:top-[3.25rem]" />
            <div className="grid grid-cols-3 gap-2">
              <TimelineStep
                active={settings.autoBillingEnabled && settings.daysBeforeDue > 0}
                title="Lembrete"
                subtitle={`${settings.daysBeforeDue} dia(s) antes · ${hour}`}
                icon={<Clock3 size={18} />}
                tone="primary"
              />
              <TimelineStep
                active={settings.autoBillingEnabled && settings.sendOnDueDate}
                title="Vencimento"
                subtitle={`no dia · ${hour}`}
                icon={<Flame size={18} />}
                tone="warning"
              />
              <TimelineStep
                active={settings.autoBillingEnabled && settings.daysAfterDue > 0}
                title="Atraso"
                subtitle={`${settings.daysAfterDue} dia(s) depois · ${hour}`}
                icon={<CircleAlert size={18} />}
                tone="danger"
              />
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="Dias antes do vencimento" help="Quantos dias antes de vencer o cliente recebe o lembrete. Use 0 para não enviar.">
              <NumberInput min={0} max={30} suffix="dias" value={Number.isNaN(settings.daysBeforeDue) ? "" : settings.daysBeforeDue} onChange={(event) => onChange({ daysBeforeDue: number(event.target.value) })} />
            </Field>
            <Field label="Dias após o vencimento" help="Quantos dias depois de vencida a parcela em aberto recebe a cobrança. Use 0 para não enviar.">
              <NumberInput min={0} max={30} suffix="dias" value={Number.isNaN(settings.daysAfterDue) ? "" : settings.daysAfterDue} onChange={(event) => onChange({ daysAfterDue: number(event.target.value) })} />
            </Field>
            <Field label="Horário de envio" help="Horário de Brasília em que as mensagens do dia começam a sair." hint={`Todos os dias a partir das ${hour}.`}>
              <NumberInput min={0} max={23} suffix="h" value={Number.isNaN(settings.dailySendHour) ? "" : settings.dailySendHour} onChange={(event) => onChange({ dailySendHour: number(event.target.value) })} />
            </Field>
          </div>

          <ToggleRow
            title="Enviar também no dia do vencimento"
            description="Um lembrete extra na manhã em que a parcela vence."
            checked={settings.sendOnDueDate}
            onChange={(value) => onChange({ sendOnDueDate: value })}
          />
          <ToggleRow
            title="Disparar também nos fins de semana (sábado e domingo)"
            description="Mantém a régua ativa em vencimentos de sábado e domingo; desative para cobrar apenas em dias úteis."
            checked={settings.sendOnWeekends}
            onChange={(value) => onChange({ sendOnWeekends: value })}
          />
          <ToggleRow
            title="Consolidar múltiplas cobranças do mesmo cliente no mesmo dia"
            description="Quando o cliente tem 2 ou mais lançamentos vencendo no mesmo dia, envia uma única mensagem com o detalhamento e o valor total."
            checked={settings.consolidateSameDayBilling}
            onChange={(value) => onChange({ consolidateSameDayBilling: value })}
          />
        </div>
      </Card>

      <Card
        icon={<WalletCards size={19} />}
        title="Pix da empresa"
        description="A chave e o código Pix Copia e Cola (com o valor da parcela) vão junto de cada cobrança."
      >
        <div className="space-y-5">
          <div className="grid gap-4 sm:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
            <Field
              label="Chave Pix"
              help="CPF, CNPJ, celular, e-mail ou chave aleatória. O celular é convertido para o formato +55 exigido pelo Pix."
              hint={keyFilled ? undefined : "Cadastre a chave para habilitar cobranças com Pix."}
            >
              <div className="relative flex flex-col gap-2 sm:block">
                <TextInput
                  autoComplete="off"
                  value={settings.pixKey}
                  onChange={(event) => onChange({ pixKey: event.target.value })}
                  placeholder="CNPJ, e-mail, celular ou chave aleatória"
                  className="sm:pr-28"
                />
                {keyFilled && settings.pixKeyType === "auto" && detected && (
                  <span className="flex items-center sm:absolute sm:inset-y-0 sm:right-2">
                    {detected.type ? (
                      <Badge tone="success">
                        <CheckCheck size={11} /> {detected.label}
                      </Badge>
                    ) : (
                      <Badge tone="danger">não reconhecida</Badge>
                    )}
                  </span>
                )}
              </div>
            </Field>
            <Field label="Tipo da chave" help="Deixe em automático. Escolha manualmente só se o tipo detectado estiver errado (ex.: celular com 11 dígitos que parece CPF).">
              <SelectInput value={settings.pixKeyType} onChange={(event) => onChange({ pixKeyType: event.target.value as PixKeyTypeSetting })}>
                {keyTypeOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </SelectInput>
            </Field>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Nome do recebedor" help="Exibido na mensagem de cobrança Pix e no app do banco (no BR Code é normalizado para 25 caracteres)." hint={`Em branco: usa “${settings.companyName || "Teltech"}”.`}>
              <TextInput maxLength={80} value={settings.pixMerchantName} onChange={(event) => onChange({ pixMerchantName: event.target.value })} placeholder={settings.companyName || "Teltech"} />
            </Field>
            <Field label="Cidade do recebedor" help="Cidade exibida no Pix. Máximo de 15 caracteres, sem acentos." hint="Em branco: usa “SAO PAULO”.">
              <TextInput maxLength={15} value={settings.pixMerchantCity} onChange={(event) => onChange({ pixMerchantCity: event.target.value })} placeholder="SAO PAULO" />
            </Field>
          </div>

          {keyFilled && detected?.code && (
            <div className="rounded-xl border border-primary/30 bg-primary/5 p-3.5">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <QrCode size={15} className="text-primary" />
                  <span className="text-xs font-semibold text-foreground">Pix Copia e Cola da sua chave (Padrão Banco Central)</span>
                </div>
                <Btn
                  size="sm"
                  variant={copiedPixCode ? "primary" : "secondary"}
                  icon={copiedPixCode ? <Check size={13} /> : <Copy size={13} />}
                  onClick={handleCopyStaticPix}
                >
                  {copiedPixCode ? "Código Pix Copiado!" : "Copiar Pix Copia e Cola"}
                </Btn>
              </div>
              <p className="select-all break-all rounded-lg border border-border bg-background/80 px-3 py-2 font-mono text-[11px] text-muted-foreground">
                {detected.code}
              </p>
            </div>
          )}

          <div>
            <SubHeading hint="Define como o Pix chega no WhatsApp do cliente.">Como enviar o Pix</SubHeading>
            <Segmented<WhatsAppSettings["pixDeliveryMode"]>
              value={settings.pixDeliveryMode}
              onChange={(value) => onChange({ pixDeliveryMode: value })}
              options={[
                {
                  value: "native",
                  icon: <Sparkles size={15} />,
                  label: "Botão nativo “Copiar chave Pix”",
                  badge: <Badge tone="success"><ShieldCheck size={11} /> recomendado</Badge>,
                  description: "Logo após a mensagem de cobrança, envia o cartão nativo do WhatsApp com o botão de copiar a chave Pix com um toque.",
                  tip: "Se o botão nativo falhar, o sistema envia automaticamente o código Pix Copia e Cola como fallback.",
                },
                {
                  value: "text",
                  icon: <QrCode size={15} />,
                  label: "Texto + Copia e Cola",
                  description: "Envia a chave e, logo depois, uma mensagem só com o código Pix Copia e Cola, fácil de copiar com um toque.",
                  tip: "Funciona em qualquer celular e com qualquer número de WhatsApp.",
                },
              ]}
            />

            {settings.pixDeliveryMode === "native" && keyFilled && detected?.normalizedKey && (
              <div className="mt-4 flex flex-col gap-4 rounded-xl border border-border bg-background/50 p-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="w-full max-w-xs overflow-hidden rounded-2xl rounded-tl-sm border border-success/30 bg-success/[0.10] shadow-card">
                  <div className="space-y-1.5 px-3.5 py-3">
                    <div className="flex items-center justify-between gap-2 text-[10px] font-bold uppercase tracking-wider text-success">
                      <span>Pix · {detected.whatsappKeyType || detected.label}</span>
                      <Badge tone="success">nativo</Badge>
                    </div>
                    <p className="truncate text-xs font-semibold text-foreground">
                      {settings.pixMerchantName.trim() || settings.companyName.trim() || "Teltech"}
                    </p>
                    <p className="truncate font-mono text-[11px] text-muted-foreground">
                      {detected.formattedKey || detected.normalizedKey}
                    </p>
                  </div>
                  <div className="flex items-center justify-center gap-1.5 border-t border-success/25 bg-success/[0.06] py-2 text-xs font-semibold text-success">
                    <Copy size={13} />
                    <span>Copiar chave Pix</span>
                  </div>
                </div>

                <div className="flex flex-col items-start gap-2 sm:items-end">
                  <p className="text-[11px] leading-relaxed text-muted-foreground sm:max-w-[16rem] sm:text-right">
                    Envie este cartão agora para o seu WhatsApp conectado para conferir como o cliente vê o botão.
                  </p>
                  <Btn
                    size="sm"
                    variant="secondary"
                    icon={<Send size={13} />}
                    loading={testingPixButton}
                    disabled={!connected || !detected.normalizedKey}
                    onClick={() => void handleTestPixButton()}
                    tip={
                      connected
                        ? "Envia o cartão nativo “Copiar chave Pix” para o número conectado agora."
                        : "Conecte o WhatsApp da empresa para enviar o teste."
                    }
                  >
                    {testingPixButton ? "Enviando…" : "Testar botão Pix"}
                  </Btn>
                </div>
              </div>
            )}
          </div>
        </div>
      </Card>

      <Card
        icon={<ShieldCheck size={19} />}
        tone="success"
        title="Comportamento das mensagens"
        description="Ajustes finos que valem para todos os envios."
      >
        <div className="space-y-3">
          <ToggleRow
            icon={<ShieldCheck size={18} />}
            title="Sempre perguntar antes de enviar mensagem ao cliente"
            description="Exibe um controle Enable/Disable em toda ação da interface e exige enviar_mensagem_cliente no MCP antes de disparar WhatsApp ao cliente."
            help="Quando ativado, baixas, lançamentos pagos, cobranças Pix, reenvios e novos leads sempre questionam se a mensagem deve ou não ser enviada."
            checked={settings.confirmBeforeClientMessage}
            onChange={(value) => onChange({ confirmBeforeClientMessage: value })}
          />
          <ToggleRow
            title="Confirmar pagamento ao cliente"
            description="Quando um pagamento é confirmado no caixa, o Nexus agradece ao cliente."
            checked={settings.receiptEnabled}
            onChange={(value) => onChange({ receiptEnabled: value })}
          />
          <ToggleRow
            title="Aviso de “PARAR” nas cobranças"
            description="Inclui no rodapé que o cliente pode responder PARAR para não receber mais lembretes."
            help="Boa prática e reduz denúncias de spam, que podem levar ao bloqueio do número."
            checked={settings.optOutHintEnabled}
            onChange={(value) => onChange({ optOutHintEnabled: value })}
          />
          <Field label="Limite de mensagens em 24 horas" help="Trava de segurança: ao atingir o limite, as próximas mensagens aguardam. Evita rajadas que o WhatsApp interpreta como spam." className="max-w-xs pt-2">
            <NumberInput min={1} max={500} suffix="msgs" value={Number.isNaN(settings.dailyMessageLimit) ? "" : settings.dailyMessageLimit} onChange={(event) => onChange({ dailyMessageLimit: number(event.target.value) })} />
          </Field>
        </div>
      </Card>
    </div>
  );
}
