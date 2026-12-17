import { randomUUID } from "node:crypto";
import dns from "node:dns/promises";
import fs from "node:fs/promises";
import path from "node:path";
import { FinanceDomainError } from "../services/finance-format";
import { isPublicPhotoAddress } from "../services/client-photo";

export const MCP_MEDIA_MAX_BYTES = 10 * 1024 * 1024; // 10 MB

const MIME_TO_EXT: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "application/pdf": ".pdf",
  "audio/ogg": ".ogg",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "audio/wav": ".wav",
  "audio/webm": ".webm",
  "text/csv": ".csv",
  "text/plain": ".txt",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.ms-excel": ".xls",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/msword": ".doc",
};

const EXT_TO_MIME: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".webm": "audio/webm",
  ".csv": "text/csv",
  ".txt": "text/plain",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xls": "application/vnd.ms-excel",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".doc": "application/msword",
};

const ALLOWED_SUBDIRS = new Set(["mcp", "receipts", "attachments", "whatsapp"]);

export interface IngestMcpMediaInput {
  url?: string | null;
  base64?: string | null;
  filename?: string | null;
  mimeType?: string | null;
  subdir?: string | null;
  uploadRoot?: string;
}

export interface IngestedMcpMedia {
  fileUrl: string;
  absPath: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  mediaKind: "image" | "audio" | "document";
}

function classifyMediaKind(mimeType: string): "image" | "audio" | "document" {
  if (mimeType.startsWith("image/")) return "image";
  if (mimeType.startsWith("audio/")) return "audio";
  return "document";
}

function sanitizeBaseFilename(raw: string | null | undefined, ext: string): string {
  const base = raw ? path.basename(raw, path.extname(raw)) : "arquivo";
  const clean = base
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return `${clean || "arquivo"}-${Date.now()}-${randomUUID().slice(0, 8)}${ext}`;
}

export function validateSafeMediaUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new FinanceDomainError("validacao", "URL de mídia inválida.");
  }
  if (parsed.protocol !== "https:") {
    throw new FinanceDomainError("validacao", "Apenas URLs HTTPS são permitidas para download de mídia.");
  }
  if (parsed.username || parsed.password) {
    throw new FinanceDomainError("validacao", "URLs com credenciais embutidas não são permitidas.");
  }
  if (parsed.port && parsed.port !== "443") {
    throw new FinanceDomainError("validacao", "Apenas porta HTTPS padrão (443) é permitida.");
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".localhost") ||
    !host.includes(".")
  ) {
    throw new FinanceDomainError("validacao", `Host de mídia não permitido por proteção SSRF: "${host}".`);
  }
  return parsed;
}

export async function assertPublicMediaHost(hostname: string): Promise<void> {
  // Check literal IP first
  if (/^[\d.:]+$/.test(hostname)) {
    if (!isPublicPhotoAddress(hostname)) {
      throw new FinanceDomainError("validacao", `Endereço IP privado/reservado bloqueado por proteção SSRF: "${hostname}".`);
    }
    return;
  }
  let records: Array<{ address: string }>;
  try {
    records = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new FinanceDomainError("validacao", `Não foi possível resolver DNS do host "${hostname}".`);
  }
  if (!records.length || records.some((r) => !isPublicPhotoAddress(r.address))) {
    throw new FinanceDomainError("validacao", `Host "${hostname}" aponta para rede privada/reservada (SSRF bloqueado).`);
  }
}

async function fetchBoundedBytes(url: URL, maxBytes: number): Promise<{ buffer: Buffer; contentType: string | null }> {
  await assertPublicMediaHost(url.hostname);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch(url.toString(), {
      method: "GET",
      redirect: "error",
      signal: controller.signal,
      headers: { "User-Agent": "Teltech-Ledger-MCP/2.0" },
    });
    if (!res.ok) {
      throw new FinanceDomainError("validacao", `Falha ao baixar mídia da URL (HTTP ${res.status}).`);
    }
    const declaredLen = Number(res.headers.get("content-length") || "0");
    if (declaredLen > maxBytes) {
      throw new FinanceDomainError("validacao", `Arquivo excede o limite máximo de ${Math.round(maxBytes / (1024 * 1024))} MB.`);
    }
    const contentType = res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? null;
    if (!res.body) {
      const ab = await res.arrayBuffer();
      if (ab.byteLength > maxBytes) {
        throw new FinanceDomainError("validacao", `Arquivo excede o limite máximo de ${Math.round(maxBytes / (1024 * 1024))} MB.`);
      }
      return { buffer: Buffer.from(ab), contentType };
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const reader = res.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new FinanceDomainError("validacao", `Arquivo excede o limite máximo de ${Math.round(maxBytes / (1024 * 1024))} MB.`);
      }
      chunks.push(Buffer.from(value));
    }
    return { buffer: Buffer.concat(chunks, total), contentType };
  } catch (err) {
    if (err instanceof FinanceDomainError) throw err;
    throw new FinanceDomainError("validacao", `Erro ao baixar mídia da URL: ${err instanceof Error ? err.message : "falha de rede"}`);
  } finally {
    clearTimeout(timeout);
  }
}

export function resolveAllowedMimeAndExt(mimeHint?: string | null, filenameHint?: string | null): { mimeType: string; ext: string } {
  const cleanMime = mimeHint?.split(";")[0]?.trim().toLowerCase() || "";
  const rawExt = filenameHint ? path.extname(filenameHint).toLowerCase() : "";

  if (cleanMime && MIME_TO_EXT[cleanMime]) {
    const ext = rawExt && EXT_TO_MIME[rawExt] ? rawExt : MIME_TO_EXT[cleanMime];
    return { mimeType: cleanMime, ext };
  }
  if (rawExt && EXT_TO_MIME[rawExt]) {
    return { mimeType: EXT_TO_MIME[rawExt], ext: rawExt };
  }
  throw new FinanceDomainError(
    "validacao",
    `Tipo de arquivo não permitido (${cleanMime || rawExt || "desconhecido"}). Permitidos: JPG, PNG, WEBP, GIF, PDF, OGG, MP3, M4A, WAV, CSV, TXT, XLS/XLSX, DOC/DOCX.`,
  );
}

export async function ingestMcpMedia(input: IngestMcpMediaInput): Promise<IngestedMcpMedia> {
  const subdir = input.subdir && ALLOWED_SUBDIRS.has(input.subdir) ? input.subdir : "mcp";
  const uploadRoot = path.resolve(input.uploadRoot ?? path.join(process.cwd(), "public", "uploads"));

  let buffer: Buffer;
  let detectedMime = input.mimeType ?? null;
  let filenameHint = input.filename ?? null;

  if (input.url && input.url.trim()) {
    const trimmed = input.url.trim();
    // Already a local /uploads/... file — verify existence inside uploadRoot (no traversal!)
    if (trimmed.startsWith("/uploads/")) {
      const rel = trimmed.slice("/uploads/".length);
      const abs = path.resolve(uploadRoot, rel);
      if (!abs.startsWith(uploadRoot + path.sep)) {
        throw new FinanceDomainError("validacao", "Caminho /uploads inválido.");
      }
      const stat = await fs.stat(abs).catch(() => null);
      if (!stat || !stat.isFile()) {
        throw new FinanceDomainError("nao_encontrado", `Arquivo local não encontrado: ${trimmed}`);
      }
      const { mimeType } = resolveAllowedMimeAndExt(detectedMime, abs);
      return {
        fileUrl: trimmed,
        absPath: abs,
        fileName: path.basename(abs),
        mimeType,
        sizeBytes: stat.size,
        mediaKind: classifyMediaKind(mimeType),
      };
    }

    const parsedUrl = validateSafeMediaUrl(trimmed);
    if (!filenameHint) {
      const urlBase = path.basename(parsedUrl.pathname);
      if (urlBase && urlBase.includes(".")) filenameHint = urlBase;
    }
    const fetched = await fetchBoundedBytes(parsedUrl, MCP_MEDIA_MAX_BYTES);
    buffer = fetched.buffer;
    if (!detectedMime && fetched.contentType) detectedMime = fetched.contentType;
  } else if (input.base64 && input.base64.trim()) {
    let raw = input.base64.trim();
    const dataUrlMatch = /^data:([^;,]+);base64,(.+)$/s.exec(raw);
    if (dataUrlMatch) {
      if (!detectedMime) detectedMime = dataUrlMatch[1];
      raw = dataUrlMatch[2];
    }
    // Reject obvious oversized base64 before decoding
    if (raw.length > Math.ceil((MCP_MEDIA_MAX_BYTES * 4) / 3) + 64) {
      throw new FinanceDomainError("validacao", "Arquivo base64 excede o limite máximo de 10 MB.");
    }
    buffer = Buffer.from(raw, "base64");
    if (buffer.byteLength === 0) {
      throw new FinanceDomainError("validacao", "Conteúdo base64 vazio ou inválido.");
    }
    if (buffer.byteLength > MCP_MEDIA_MAX_BYTES) {
      throw new FinanceDomainError("validacao", "Arquivo excede o limite máximo de 10 MB.");
    }
  } else {
    throw new FinanceDomainError("validacao", "Informe 'url' (HTTPS ou /uploads/...) ou 'base64' para enviar a mídia.");
  }

  const { mimeType, ext } = resolveAllowedMimeAndExt(detectedMime, filenameHint);
  const fileName = sanitizeBaseFilename(filenameHint, ext);
  const targetDir = path.join(uploadRoot, subdir);
  await fs.mkdir(targetDir, { recursive: true });
  const absPath = path.join(targetDir, fileName);
  await fs.writeFile(absPath, buffer);

  return {
    fileUrl: `/uploads/${subdir}/${fileName}`,
    absPath,
    fileName,
    mimeType,
    sizeBytes: buffer.byteLength,
    mediaKind: classifyMediaKind(mimeType),
  };
}
