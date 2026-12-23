import test from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL ??= "postgresql://unit:test@127.0.0.1:5432/unit_test";

async function loadSessionModule() {
  return import("../services/whatsapp-session");
}

test("resolveWhatsAppVersion prefere WA Web quando retorna versão mais recente", async () => {
  const { resolveWhatsAppVersion } = await loadSessionModule();
  let baileysCalled = false;

  const resolved = await resolveWhatsAppVersion({
    now: () => 1_700_000_000_000,
    fetchWaWeb: async () => ({ version: [2, 3000, 1059824524], isLatest: true }),
    fetchBaileys: async () => {
      baileysCalled = true;
      return { version: [2, 3000, 1058448691], isLatest: true };
    },
    defaultVersion: [2, 3000, 1043857760],
  });

  assert.deepEqual(resolved.version, [2, 3000, 1059824524]);
  assert.equal(resolved.source, "wa_web");
  assert.equal(baileysCalled, false);
});

test("resolveWhatsAppVersion faz fallback para Baileys repo quando WA Web falha", async () => {
  const { resolveWhatsAppVersion } = await loadSessionModule();

  const resolved = await resolveWhatsAppVersion({
    now: () => 1_700_000_000_000,
    fetchWaWeb: async () => {
      throw new Error("network blocked");
    },
    fetchBaileys: async () => ({ version: [2, 3000, 1058448691], isLatest: true }),
    defaultVersion: [2, 3000, 1043857760],
  });

  assert.deepEqual(resolved.version, [2, 3000, 1058448691]);
  assert.equal(resolved.source, "baileys_repo");
});

test("resolveWhatsAppVersion faz fallback para versão embutida quando todas as consultas remotas falham", async () => {
  const { resolveWhatsAppVersion } = await loadSessionModule();

  const resolved = await resolveWhatsAppVersion({
    now: () => 1_700_000_000_000,
    fetchWaWeb: async () => ({ version: [2, 3000, 1000000000], isLatest: false }),
    fetchBaileys: async () => ({ version: [2, 3000, 1000000000], isLatest: false }),
    defaultVersion: [2, 3000, 1058448691],
  });

  assert.deepEqual(resolved.version, [2, 3000, 1058448691]);
  assert.equal(resolved.source, "bundled_default");
});

test("classifyDisconnectReason classifica erro 405 explicitamente sem revogar sessão", async () => {
  const { classifyDisconnectReason } = await loadSessionModule();
  const classified = classifyDisconnectReason(405, new Error("Connection Failure"));

  assert.equal(classified.code, "405");
  assert.equal(classified.sessionState, "desconectado");
  assert.equal(classified.internalStatus, "disconnected");
  assert.equal(classified.isRevoked, false);
  assert.match(classified.reasonText, /405/);
});

test("resolveEffectiveConnectionStatus expõe connecting durante pareamento não pareado e respeita sessão parada", async () => {
  const { resolveEffectiveConnectionStatus } = await loadSessionModule();

  // Sessão nova (não pareada -> reconnecting=false) no meio do handshake inicial
  assert.equal(
    resolveEffectiveConnectionStatus({
      connected: false,
      sessionState: "desconectado",
      reconnecting: false,
      configured: true,
      activeSessionStatus: "connecting",
      activeSessionStopped: false,
      isConnectingInFlight: false,
    }),
    "connecting",
  );

  // Enquanto createSocket ainda está rodando (antes do objeto session existir)
  assert.equal(
    resolveEffectiveConnectionStatus({
      connected: false,
      sessionState: "desconectado",
      reconnecting: false,
      configured: true,
      activeSessionStatus: null,
      activeSessionStopped: false,
      isConnectingInFlight: true,
    }),
    "connecting",
  );

  // Sessão ativa com QR pronto
  assert.equal(
    resolveEffectiveConnectionStatus({
      connected: false,
      sessionState: "aguardando_qr",
      reconnecting: false,
      configured: true,
      activeSessionStatus: "qr",
      activeSessionStopped: false,
      isConnectingInFlight: false,
    }),
    "qr",
  );

  // Sessão parada após timeout ou encerramento -> desconectado
  assert.equal(
    resolveEffectiveConnectionStatus({
      connected: false,
      sessionState: "desconectado",
      reconnecting: false,
      configured: true,
      activeSessionStatus: "connecting",
      activeSessionStopped: true,
      isConnectingInFlight: false,
    }),
    "disconnected",
  );
});

test("shouldFlushSessionCreds bloqueia flush de sessões revogadas, expiradas, banidas ou não pareadas", async () => {
  const { shouldFlushSessionCreds } = await loadSessionModule();

  // Sessão expirada (401) nunca deve regravar credenciais no banco ao reconectar
  assert.equal(
    shouldFlushSessionCreds({
      status: "logged_out",
      sessionState: "sessao_expirada",
      revoked: true,
      isPaired: true,
    }),
    false,
  );

  // Mesmo se flag revoked não estivesse setada, status logged_out ou banned bloqueia flush
  assert.equal(
    shouldFlushSessionCreds({
      status: "logged_out",
      sessionState: "sessao_expirada",
      revoked: false,
      isPaired: true,
    }),
    false,
  );
  assert.equal(
    shouldFlushSessionCreds({
      status: "banned",
      sessionState: "banido",
      revoked: false,
      isPaired: true,
    }),
    false,
  );

  // Sessão em QR ou handshake ainda não pareada não deve persistir credenciais vazias
  assert.equal(
    shouldFlushSessionCreds({
      status: "qr",
      sessionState: "aguardando_qr",
      revoked: false,
      isPaired: false,
    }),
    false,
  );

  // Sessão pareada conectada ou em desconexão transitória (ex.: 408/428/515) pode fazer flush
  assert.equal(
    shouldFlushSessionCreds({
      status: "connected",
      sessionState: "conectado",
      revoked: false,
      isPaired: true,
    }),
    true,
  );
  assert.equal(
    shouldFlushSessionCreds({
      status: "disconnected",
      sessionState: "desconectado",
      revoked: false,
      isPaired: true,
    }),
    true,
  );
});

test("createCredsSaveController drena gravação em voo no revoke e impede regravações posteriores", async () => {
  const { createCredsSaveController } = await import("../services/whatsapp-auth");
  const events: string[] = [];
  let markFirstStarted!: () => void;
  const firstWriteStarted = new Promise<void>((resolve) => {
    markFirstStarted = resolve;
  });
  let releaseFirstWrite!: () => void;

  const controller = createCredsSaveController(async () => {
    events.push("write_start");
    if (events.length === 1) {
      markFirstStarted();
      await new Promise<void>((resolve) => {
        releaseFirstWrite = resolve;
      });
    }
    events.push("write_end");
  });

  // Inicia 1ª gravação e aguarda ela estar realmente em voo no banco
  const firstSave = controller.save();
  await firstWriteStarted;

  // Enfileira 2ª gravação e dispara revoke() (simulando 401 durante creds.update)
  const secondQueuedSave = controller.save();
  const revokePromise = controller.revoke().then(() => {
    events.push("revoked_then_clear_db");
  });

  // Libera a gravação que já tinha iniciado antes do revoke
  releaseFirstWrite();
  await Promise.all([firstSave, secondQueuedSave, revokePromise]);

  // Qualquer tentativa posterior de flush após revoke é ignorada
  await controller.save();

  assert.equal(controller.isRevoked(), true);
  assert.deepEqual(events, ["write_start", "write_end", "revoked_then_clear_db"]);
});
