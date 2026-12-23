import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  BufferJSON,
  initAuthCreds,
  proto,
  type AuthenticationState,
  type SignalDataSet,
  type SignalDataTypeMap,
} from "@whiskeysockets/baileys";
import { db, whatsappAuthKeysTable, whatsappConnectionsTable } from "@workspace/db";
import { and, eq, inArray } from "drizzle-orm";

const DEFAULT_SESSION_KEY = "973871a19f10a6bfe9b0654f88ddb51f13ef9bc30b79db3c7b4ff359a2692840";

function sessionKey(): Buffer {
  const configured = process.env.WHATSAPP_SESSION_KEY?.trim() || DEFAULT_SESSION_KEY;
  const key = /^[\da-fA-F]{64}$/.test(configured)
    ? Buffer.from(configured, "hex")
    : Buffer.from(configured, "base64");
  if (key.length !== 32) {
    throw new Error("WHATSAPP_SESSION_KEY deve conter 32 bytes (64 caracteres hex ou base64)");
  }
  return key;
}

export function isWhatsAppEncryptionConfigured(): boolean {
  try {
    sessionKey();
    return true;
  } catch {
    return false;
  }
}

function encrypt(workspaceId: string, label: string, value: unknown): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", sessionKey(), nonce);
  cipher.setAAD(Buffer.from(`${workspaceId}:${label}`));
  const plaintext = Buffer.from(JSON.stringify(value, BufferJSON.replacer));
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return `v1:${nonce.toString("base64url")}:${cipher.getAuthTag().toString("base64url")}:${encrypted.toString("base64url")}`;
}

function decrypt(workspaceId: string, label: string, ciphertext: string): any {
  const [version, nonce, tag, encrypted] = ciphertext.split(":");
  if (version !== "v1" || !nonce || !tag || !encrypted) throw new Error("Formato de sessão inválido");
  const decipher = createDecipheriv("aes-256-gcm", sessionKey(), Buffer.from(nonce, "base64url"));
  decipher.setAAD(Buffer.from(`${workspaceId}:${label}`));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(encrypted, "base64url")),
    decipher.final(),
  ]);
  return JSON.parse(plaintext.toString("utf8"), BufferJSON.reviver);
}

export function extractPhoneFromCreds(creds: any): string | null {
  const rawId = typeof creds?.me?.id === "string" ? creds.me.id : null;
  if (!rawId) return null;
  const phone = rawId.split(":")[0]?.split("@")[0]?.trim() || null;
  return phone;
}

export function isCredsPaired(creds: any): boolean {
  return Boolean(extractPhoneFromCreds(creds) || creds?.account || creds?.registered);
}

export async function readStoredWhatsAppCredsInfo(workspaceId: string): Promise<{
  hasRecord: boolean;
  paired: boolean;
  phone: string | null;
}> {
  if (!isWhatsAppEncryptionConfigured()) {
    return { hasRecord: false, paired: false, phone: null };
  }
  try {
    const [saved] = await db.select({ credsCiphertext: whatsappConnectionsTable.credsCiphertext })
      .from(whatsappConnectionsTable)
      .where(eq(whatsappConnectionsTable.workspaceId, workspaceId))
      .limit(1);
    if (!saved?.credsCiphertext) {
      return { hasRecord: false, paired: false, phone: null };
    }
    const creds = decrypt(workspaceId, "creds", saved.credsCiphertext);
    const phone = extractPhoneFromCreds(creds);
    const paired = isCredsPaired(creds);
    return { hasRecord: true, paired, phone };
  } catch {
    return { hasRecord: false, paired: false, phone: null };
  }
}

export interface CredsSaveController {
  save: () => Promise<void>;
  revoke: () => Promise<void>;
  isRevoked: () => boolean;
}

/**
 * Serializes credential writes and provides a permanent `revoke()` fence:
 * once revoked, no new writes can start and `revoke()` drains any in-flight
 * write so a subsequent `clearWhatsAppAuth()` can never be overwritten by a
 * stale `creds.update` or `flushCreds()` call.
 */
export function createCredsSaveController(persist: () => Promise<void>): CredsSaveController {
  let revoked = false;
  let inFlight: Promise<void> = Promise.resolve();

  const save = (): Promise<void> => {
    if (revoked) return inFlight.catch(() => undefined);
    inFlight = inFlight.catch(() => undefined).then(async () => {
      if (revoked) return;
      await persist();
    });
    return inFlight;
  };

  const revoke = async (): Promise<void> => {
    revoked = true;
    await inFlight.catch(() => undefined);
  };

  return {
    save,
    revoke,
    isRevoked: () => revoked,
  };
}

// Baileys updates Signal keys during sends and receives. Each set call is fully
// committed before it resolves, so a process restart can restore the session.
export async function useEncryptedDbAuthState(workspaceId: string): Promise<{
  state: AuthenticationState;
  saveCreds: () => Promise<void>;
  revokeCreds: () => Promise<void>;
}> {
  sessionKey();
  const [saved] = await db.select({ credsCiphertext: whatsappConnectionsTable.credsCiphertext })
    .from(whatsappConnectionsTable)
    .where(eq(whatsappConnectionsTable.workspaceId, workspaceId))
    .limit(1);
  let decryptedCreds: any = null;
  if (saved?.credsCiphertext) {
    try {
      decryptedCreds = decrypt(workspaceId, "creds", saved.credsCiphertext);
    } catch {
      decryptedCreds = null;
    }
  }
  const paired = Boolean(decryptedCreds && isCredsPaired(decryptedCreds));
  const creds = paired ? decryptedCreds : initAuthCreds();
  if (!paired) {
    // Remove orphan Signal/LID keys left over from a previous failed or expired pairing
    // so a fresh QR handshake always starts from a clean cryptographic state.
    await db.delete(whatsappAuthKeysTable).where(eq(whatsappAuthKeysTable.workspaceId, workspaceId));
  }

  const state: AuthenticationState = {
    creds,
    keys: {
      get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
        const result: { [id: string]: SignalDataTypeMap[T] } = {};
        if (!ids.length) return result;
        const rows = await db.select({ keyId: whatsappAuthKeysTable.keyId, value: whatsappAuthKeysTable.valueCiphertext })
          .from(whatsappAuthKeysTable)
          .where(and(
            eq(whatsappAuthKeysTable.workspaceId, workspaceId),
            eq(whatsappAuthKeysTable.keyType, type),
            inArray(whatsappAuthKeysTable.keyId, ids),
          ));
        for (const row of rows) {
          try {
            let value = decrypt(workspaceId, `${type}:${row.keyId}`, row.value);
            if (type === "app-state-sync-key") {
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            }
            result[row.keyId] = value;
          } catch {
            // Skip undecryptable legacy/corrupt key entries instead of crashing the socket
          }
        }
        return result;
      },
      set: async (data: SignalDataSet) => {
        await db.transaction(async (tx) => {
          for (const [keyType, entries] of Object.entries(data)) {
            for (const [keyId, value] of Object.entries(entries ?? {})) {
              const where = and(
                eq(whatsappAuthKeysTable.workspaceId, workspaceId),
                eq(whatsappAuthKeysTable.keyType, keyType),
                eq(whatsappAuthKeysTable.keyId, keyId),
              );
              if (value == null) {
                await tx.delete(whatsappAuthKeysTable).where(where);
              } else {
                const valueCiphertext = encrypt(workspaceId, `${keyType}:${keyId}`, value);
                await tx.insert(whatsappAuthKeysTable).values({ workspaceId, keyType, keyId, valueCiphertext })
                  .onConflictDoUpdate({
                    target: [whatsappAuthKeysTable.workspaceId, whatsappAuthKeysTable.keyType, whatsappAuthKeysTable.keyId],
                    set: { valueCiphertext },
                  });
              }
            }
          }
        });
      },
      clear: async () => {
        await db.delete(whatsappAuthKeysTable).where(eq(whatsappAuthKeysTable.workspaceId, workspaceId));
      },
      listIds: async function* <T extends keyof SignalDataTypeMap>(type: T) {
        const rows = await db.select({ keyId: whatsappAuthKeysTable.keyId })
          .from(whatsappAuthKeysTable)
          .where(and(
            eq(whatsappAuthKeysTable.workspaceId, workspaceId),
            eq(whatsappAuthKeysTable.keyType, type),
          ));
        for (const row of rows) {
          yield row.keyId;
        }
      },
    },
  };

  const credsController = createCredsSaveController(async () => {
    const credsCiphertext = encrypt(workspaceId, "creds", creds);
    await db.insert(whatsappConnectionsTable)
      .values({ workspaceId, credsCiphertext, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: whatsappConnectionsTable.workspaceId,
        set: { credsCiphertext, updatedAt: new Date() },
      });
  });
  return { state, saveCreds: credsController.save, revokeCreds: credsController.revoke };
}

export async function clearWhatsAppAuth(
  workspaceId: string,
  meta?: {
    sessionState?: string;
    disconnectedAt?: Date;
    disconnectReason?: string | null;
    disconnectCode?: string | null;
  },
): Promise<void> {
  const now = meta?.disconnectedAt ?? new Date();
  await db.transaction(async (tx) => {
    await tx.delete(whatsappAuthKeysTable).where(eq(whatsappAuthKeysTable.workspaceId, workspaceId));
    if (meta) {
      await tx
        .insert(whatsappConnectionsTable)
        .values({
          workspaceId,
          credsCiphertext: null,
          sessionState: meta.sessionState ?? "desconectado",
          connectedAt: null,
          disconnectedAt: now,
          disconnectReason: meta.disconnectReason ?? null,
          disconnectCode: meta.disconnectCode ?? null,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: whatsappConnectionsTable.workspaceId,
          set: {
            credsCiphertext: null,
            sessionState: meta.sessionState ?? "desconectado",
            connectedAt: null,
            disconnectedAt: now,
            disconnectReason: meta.disconnectReason ?? null,
            disconnectCode: meta.disconnectCode ?? null,
            updatedAt: now,
          },
        });
    } else {
      await tx
        .update(whatsappConnectionsTable)
        .set({
          credsCiphertext: null,
          sessionState: "desconectado",
          connectedAt: null,
          disconnectedAt: now,
          updatedAt: now,
        })
        .where(eq(whatsappConnectionsTable.workspaceId, workspaceId));
    }
  });
}
