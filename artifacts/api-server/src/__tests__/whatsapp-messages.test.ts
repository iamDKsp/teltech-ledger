import test from "node:test";
import assert from "node:assert/strict";
import {
  buildNativePixButtonPayload,
  detectPixKeyType,
  formatPixKeyDisplay,
  generatePixPayload,
  generatePixReferenceId,
  normalizePixKey,
} from "../lib/pix";
import {
  TEMPLATE_KINDS,
  TEMPLATE_META,
  deadlinePhrase,
  firstName,
  greeting,
  overduePhrase,
  renderTemplate,
  resolveTemplate,
  unknownVariables,
} from "../services/whatsapp-templates";
import {
  buildPixAttachmentFromSettings,
  composeBilling,
  composeDirectPixMessage,
  composeExpensePaid,
  composeExpenseRegistered,
  composeIncomeRegistered,
  composePreview,
  composeWithdrawal,
  storedBody,
} from "../services/whatsapp-compose";

test("detectPixKeyType reconhece cada tipo de chave", () => {
  assert.equal(detectPixKeyType("financeiro@teltech.com"), "email");
  assert.equal(detectPixKeyType("123e4567-e89b-12d3-a456-426614174000"), "random");
  assert.equal(detectPixKeyType("+5514998364338"), "phone");
  assert.equal(detectPixKeyType("12.345.678/0001-95"), "cnpj");
  assert.equal(detectPixKeyType("529.982.247-25"), "cpf");
  // 11 dígitos que não fecham como CPF são tratados como celular
  assert.equal(detectPixKeyType("11999998888"), "phone");
  assert.equal(detectPixKeyType("abc"), null);
  assert.equal(detectPixKeyType(""), null);
});

test("normalizePixKey converte para o formato do BR Code", () => {
  assert.deepEqual(normalizePixKey("(14) 99836-4338", "phone"), { key: "+5514998364338", type: "phone" });
  assert.deepEqual(normalizePixKey("529.982.247-25", "cpf"), { key: "52998224725", type: "cpf" });
  assert.deepEqual(normalizePixKey("Financeiro@Teltech.com"), { key: "financeiro@teltech.com", type: "email" });
  assert.equal(normalizePixKey("123", "cpf"), null);
});

test("generatePixPayload inclui chave normalizada, GUI minúsculo padrão BACEN, valor, txId *** e CRC", () => {
  const payload = generatePixPayload({ pixKey: "14998364338", pixKeyType: "phone", amountCents: 125_000 });
  assert.ok(payload.startsWith("000201"));
  assert.ok(payload.includes("0014br.gov.bcb.pix0114+5514998364338"));
  assert.ok(payload.includes("54071250.00"));
  assert.ok(payload.includes("6009SAO PAULO"));
  assert.ok(payload.includes("62070503***"));
  assert.match(payload, /6304[0-9A-F]{4}$/);

  // Garante que a regex usada no frontend captura o BR Code inteiro (incluindo espaços, @ e ***)
  const emailPayload = generatePixPayload({ pixKey: "financeiro@teltech.com", merchantName: "Teltech Group", merchantCity: "Sao Paulo" });
  const frontendRegex = /(000201[^\r\n]*?6304[0-9A-Fa-f]{4})/;
  const match = `Pix Copia e Cola:\n${emailPayload}`.match(frontendRegex);
  assert.equal(match?.[1], emailPayload);
});

test("todos os templates padrão usam apenas variáveis conhecidas", () => {
  for (const kind of TEMPLATE_KINDS) {
    assert.deepEqual(unknownVariables(kind, TEMPLATE_META[kind].defaultBody), [], kind);
  }
});

test("unknownVariables aponta variáveis inexistentes", () => {
  assert.deepEqual(unknownVariables("payment_receipt", "Oi {nome}, {coisa} e {outra}"), ["coisa", "outra"]);
});

test("renderTemplate remove linhas cujas variáveis ficaram vazias", () => {
  const out = renderTemplate("Oi {nome}\n🏦 Conta: {conta}\n\n\n\nFim", { nome: "Ana", conta: "" });
  assert.equal(out, "Oi Ana\n\nFim");
});

test("resolveTemplate usa o texto personalizado só quando não está em branco", () => {
  assert.equal(resolveTemplate("payment_receipt", { payment_receipt: "Olá {nome}" }), "Olá {nome}");
  assert.equal(resolveTemplate("payment_receipt", { payment_receipt: "   " }), TEMPLATE_META.payment_receipt.defaultBody);
  assert.equal(resolveTemplate("payment_receipt", null), TEMPLATE_META.payment_receipt.defaultBody);
});

test("saudação, prazo e atraso em português", () => {
  assert.equal(greeting(9), "Bom dia");
  assert.equal(greeting(15), "Boa tarde");
  assert.equal(greeting(21), "Boa noite");
  assert.equal(firstName("Mariana Souza"), "Mariana");
  assert.equal(deadlinePhrase(3), "em 3 dias");
  assert.equal(deadlinePhrase(1), "amanhã");
  assert.equal(deadlinePhrase(0), "hoje");
  assert.equal(deadlinePhrase(-2), "há 2 dias");
  assert.equal(overduePhrase(-1), "1 dia de atraso");
  assert.equal(overduePhrase(-4), "4 dias de atraso");
  assert.equal(overduePhrase(2), "");
});

const settings = { assistantName: "Nexus", companyName: "Teltech", pixKey: "14998364338", pixKeyType: "phone", optOutHintEnabled: true } as never;

test("prévia de cobrança no modo texto leva chave e código Copia e Cola", () => {
  const preview = composePreview("billing_before", { ...(settings as object), pixDeliveryMode: "text" } as never);
  assert.match(preview.text, /Nexus/);
  assert.match(preview.text, /Chave Pix/);
  assert.equal(preview.pixMode, "text");
  assert.equal(preview.fallbackText, undefined);
  assert.ok(preview.pix?.code.startsWith("000201"));
  assert.match(storedBody(preview), /Pix Copia e Cola/);
});

test("prévia de cobrança no modo nativo aponta para o botão e guarda texto alternativo", () => {
  const preview = composePreview("billing_overdue", { ...(settings as object), pixDeliveryMode: "native" } as never);
  assert.equal(preview.pixMode, "native");
  assert.match(preview.text, /botão de \*Pix\*/);
  assert.match(preview.fallbackText ?? "", /Chave Pix/);
  assert.equal(preview.pix?.keyType, "PHONE");
});

test("sem chave Pix a cobrança não leva anexo de Pix", () => {
  const preview = composePreview("billing_due", { ...(settings as object), pixKey: null } as never);
  assert.equal(preview.pix, undefined);
  assert.doesNotMatch(preview.text, /\{pix\}/);
});

test("rodapé de opt-out pode ser desligado e template personalizado prevalece", () => {
  const preview = composePreview(
    "payment_receipt",
    { ...(settings as object), optOutHintEnabled: false } as never,
    { templateOverride: "Olá {nome}, aqui é o {assistente}!" },
  );
  assert.equal(preview.text, "Olá Mariana, aqui é o Nexus!");
});

test("aviso de retirada chama o sócio pelo nome e marca a própria retirada", () => {
  const transaction = { amount: 300_000, description: "Pró-labore", paidAt: new Date("2026-10-04T15:00:00Z") } as never;
  const common = { partnerName: "Tarcísio", partnerUserId: "u1", account: { name: "Conta principal", currentBalance: 1_842_000 }, actorName: "Lucas" };
  const own = composeWithdrawal(transaction, { ...common, recipient: { phone: "5514", name: "Tarcísio Silva", nickname: null, userId: "u1" } }, settings);
  assert.match(own.text, /, Tarcísio! Aqui é o \*Nexus\*/);
  assert.match(own.text, /Sócio: \*Tarcísio \(você\)\*/);
  const other = composeWithdrawal(transaction, { ...common, recipient: { phone: "5511", name: "Lucas Almeida", nickname: "Lu", userId: "u2" } }, settings);
  assert.match(other.text, /, Lu! Aqui é o \*Nexus\*/);
  assert.match(other.text, /Sócio: \*Tarcísio\*/);
  assert.match(other.text, /Registrado por: Lucas/);
});

test("composeBilling escolhe o texto pelo prazo na cobrança manual", () => {
  const now = new Date("2026-10-04T15:00:00Z");
  const base = { id: "11111111-2222-3333-4444-555555555555", description: "Site", installmentNumber: 2, installmentsTotal: 6, amount: 50_000 };
  const overdue = composeBilling("manual_billing", { ...base, dueDate: new Date("2026-10-01T00:00:00Z") } as never, { name: "Mariana Souza" }, settings, now);
  assert.equal(overdue.templateKind, "billing_overdue");
  assert.match(overdue.text, /3 dias de atraso/);
  assert.match(overdue.text, /Site \(parcela 2\/6\)/);
  const upcoming = composeBilling("manual_billing", { ...base, dueDate: new Date("2026-10-07T00:00:00Z") } as never, { name: "Mariana Souza" }, settings, now);
  assert.equal(upcoming.templateKind, "billing_before");
  assert.match(upcoming.text, /vence \*em 3 dias\*/);
});

test("composeExpenseRegistered e composeExpensePaid avisam os sócios sobre despesas registradas e baixadas", () => {
  const now = new Date("2026-10-10T14:00:00Z");
  const tx = {
    amount: 35_000, // R$ 350,00
    description: "Servidor Cloud AWS",
    dueDate: new Date("2026-10-20T00:00:00Z"),
    paidAt: new Date("2026-10-10T14:00:00Z"),
  } as never;

  const recipient = { phone: "5514999999999", name: "Lucas Almeida", nickname: "Lu", userId: "u1" };

  // 1. Registro de despesa pendente
  const registered = composeExpenseRegistered(tx, {
    recipient,
    categoryName: "Infraestrutura & Cloud",
    account: { name: "Conta Principal Itaú" },
    actorName: "Tarcísio",
  }, settings, now);

  assert.equal(registered.templateKind, "expense_registered");
  assert.match(registered.text, /, Lu! Aqui é o \*Nexus\* 🤖/);
  assert.match(registered.text, /Uma nova despesa foi registrada/);
  assert.match(registered.text, /Servidor Cloud AWS/);
  assert.match(registered.text, /R\$\s*350,00/);
  assert.match(registered.text, /Infraestrutura & Cloud/);
  assert.match(registered.text, /Registrado por: Tarcísio/);

  // 2. Despesa paga / baixa efetuada
  const paid = composeExpensePaid(tx, {
    recipient,
    categoryName: "Infraestrutura & Cloud",
    account: { name: "Conta Principal Itaú", currentBalance: 1_750_000 },
    actorName: "Tarcísio",
  }, settings, now);

  assert.equal(paid.templateKind, "expense_paid");
  assert.match(paid.text, /Pagamento de despesa registrado no caixa/);
  assert.match(paid.text, /Servidor Cloud AWS/);
  assert.match(paid.text, /R\$\s*350,00/);
  assert.match(paid.text, /Saldo após pagamento: R\$\s*17\.500,00/);
  assert.match(paid.text, /Liquidado por: Tarcísio/);
});

test("composeIncomeRegistered avisa os sócios sobre novas receitas", () => {
  const now = new Date("2026-10-10T14:00:00Z");
  const tx = {
    amount: 500_000, // R$ 5.000,00
    description: "Consultoria Mensal",
    dueDate: new Date("2026-10-25T00:00:00Z"),
  } as never;

  const recipient = { phone: "5514999999999", name: "Lucas Almeida", nickname: null, userId: "u1" };
  const income = composeIncomeRegistered(tx, {
    recipient,
    clientName: "Empresa Parceira Ltda",
    account: { name: "Conta Inter" },
    actorName: "Tarcísio",
  }, settings, now);

  assert.equal(income.templateKind, "income_registered");
  assert.match(income.text, /Uma nova receita foi registrada a receber/);
  assert.match(income.text, /Empresa Parceira Ltda/);
  assert.match(income.text, /R\$\s*5\.000,00/);
  assert.match(income.text, /Registrado por: Tarcísio/);
});

test("buildNativePixButtonPayload monta cartão Copiar chave Pix (ORDER_WITHOUT_AMOUNT sem flow_type NATIVE)", () => {
  const cases = [
    { raw: "54.240.232/0001-46", inputType: "cnpj", expectedKey: "54240232000146", expectedType: "CNPJ" },
    { raw: "529.982.247-25", inputType: "cpf", expectedKey: "52998224725", expectedType: "CPF" },
    { raw: "(14) 99836-4338", inputType: "PHONE", expectedKey: "+5514998364338", expectedType: "PHONE" },
    { raw: "Financeiro@Teltech.com.br", inputType: "EMAIL", expectedKey: "financeiro@teltech.com.br", expectedType: "EMAIL" },
    { raw: "123E4567-E89B-12D3-A456-426614174000", inputType: "EVP", expectedKey: "123e4567-e89b-12d3-a456-426614174000", expectedType: "EVP" },
  ] as const;

  for (const c of cases) {
    const built = buildNativePixButtonPayload({
      key: c.raw,
      keyType: c.inputType,
      merchantName: "Teltech Soluções",
      nowSec: 1_760_000_000,
      referenceId: "REF12345678",
    });

    assert.equal(built.key, c.expectedKey);
    assert.equal(built.keyType, c.expectedType);
    assert.equal(built.merchantName, "Teltech Soluções");
    assert.equal(built.referenceId, "REF12345678");

    // Estrutura interactiveMessage limpa (somente nativeFlowMessage com payment_info)
    assert.deepEqual(Object.keys(built.interactiveMessage), ["nativeFlowMessage"]);
    assert.equal(built.interactiveMessage.nativeFlowMessage.buttons.length, 1);
    const btn = built.interactiveMessage.nativeFlowMessage.buttons[0];
    assert.equal(btn.name, "payment_info");

    const parsedParams = JSON.parse(btn.buttonParamsJson);
    assert.equal("referral" in parsedParams, false);
    assert.equal(parsedParams.reference_id, "REF12345678");
    assert.equal(parsedParams.type, "physical-goods");
    assert.equal(parsedParams.currency, "BRL");
    assert.equal(parsedParams.additional_note, "");
    assert.deepEqual(parsedParams.total_amount, { value: 0, offset: 1 });
    assert.equal(parsedParams.order.status, "payment_requested");
    assert.equal(parsedParams.order.order_type, "ORDER_WITHOUT_AMOUNT");
    assert.deepEqual(parsedParams.order.subtotal, { offset: 1, value: 0 });
    assert.deepEqual(parsedParams.order.items, [
      {
        quantity: 0,
        name: "",
        retailer_id: "custom-item-1760000000",
        amount: { offset: 1, value: 0 },
      },
    ]);
    assert.deepEqual(parsedParams.payment_settings, [
      {
        type: "pix_static_code",
        pix_static_code: {
          key: c.expectedKey,
          key_type: c.expectedType,
          merchant_name: "Teltech Soluções",
        },
      },
      {
        cards: { enabled: false },
        type: "cards",
      },
    ]);
    assert.equal("flow_type" in parsedParams.payment_settings[0].pix_static_code, false);

    // Stanza biz exata aceita pelo WhatsApp sem erro 473
    assert.deepEqual(built.additionalNodes, [
      {
        tag: "biz",
        attrs: {
          native_flow_name: "payment_info",
        },
      },
    ]);
  }
});

test("generatePixReferenceId, formatPixKeyDisplay e validações do botão nativo Pix", () => {
  const ref = generatePixReferenceId();
  assert.match(ref, /^[A-Z0-9]{11}$/);

  assert.equal(formatPixKeyDisplay("54240232000146", "CNPJ"), "54.240.232/0001-46");
  assert.equal(formatPixKeyDisplay("52998224725", "cpf"), "529.982.247-25");
  assert.equal(formatPixKeyDisplay("+5514998364338", "PHONE"), "+5514998364338");

  const longName = "A".repeat(80);
  const capped = buildNativePixButtonPayload({ key: "financeiro@teltech.com", merchantName: longName });
  assert.equal(capped.merchantName.length, 60);

  const fallbackName = buildNativePixButtonPayload({ key: "financeiro@teltech.com", merchantName: "   " });
  assert.equal(fallbackName.merchantName, "Pix");

  assert.throws(() => buildNativePixButtonPayload({ key: "" }), /Chave Pix não informada/);
  assert.throws(() => buildNativePixButtonPayload({ key: "123", keyType: "CNPJ" }), /inválida/i);
});

test("buildPixAttachmentFromSettings e composeDirectPixMessage habilitam botão nativo quando pixDeliveryMode=native", () => {
  const nativeSettings = {
    assistantName: "Nexus",
    companyName: "Teltech",
    pixKey: "54.240.232/0001-46",
    pixKeyType: "cnpj",
    pixMerchantName: "Teltech Soluções",
    pixDeliveryMode: "native",
  } as never;

  const built = buildPixAttachmentFromSettings(nativeSettings, { amountCents: 35_000, reference: "tx-1", description: "Mensalidade" });
  assert.ok(built);
  assert.equal(built.mode, "native");
  assert.equal(built.pix.key, "54240232000146");
  assert.equal(built.pix.keyType, "CNPJ");
  assert.equal(built.pix.merchantName, "Teltech Soluções");

  const direct = composeDirectPixMessage(nativeSettings, { amountCents: 35_000 });
  assert.ok(direct);
  assert.equal(direct.pixMode, "native");
  assert.match(direct.text, /botão de \*Pix\*/);
  assert.equal(direct.pix?.keyType, "CNPJ");
  assert.ok(direct.fallbackText);
});

