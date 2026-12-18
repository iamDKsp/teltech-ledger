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
