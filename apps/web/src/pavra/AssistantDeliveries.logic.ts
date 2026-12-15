import {
  canStartDeliveryMode,
  createDirectDeliveryReader,
  createRelayDeliveryReader,
  type DeliveryRoute,
  type DeliveryTransferMode,
} from "@t3tools/client-runtime/pavra/deliveryRoute";
import {
  workspaceHasChat,
  type AssistantSession,
  type WorkDraft,
} from "@t3tools/client-runtime/pavra/workspace";
import {
  isPavraTaskSettled,
  type PavraDeliveryChunk,
  type PavraFetchDelivery,
  type PavraTaskDelivery,
  type PavraTaskStatus,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { retrieveDelivery } from "@t3tools/shared/pavra/delivery";

const SAFE_WEB_INLINE_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
  "image/bmp",
]);

const UNSAFE_DELIVERY_EXTENSIONS = new Set([
  ".svg",
  ".svgz",
  ".html",
  ".htm",
  ".xhtml",
  ".xht",
  ".xml",
  ".xsl",
  ".xslt",
  ".js",
  ".mjs",
  ".cjs",
  ".apk",
  ".apks",
  ".aab",
  ".xapk",
  ".exe",
  ".msi",
  ".dmg",
  ".pkg",
  ".bat",
  ".cmd",
  ".sh",
  ".ps1",
  ".hta",
  ".mhtml",
  ".mht",
  ".swf",
]);

const FORBIDDEN_NAME_CHARS =
  /[\p{Cc}\u00AD\u061C\u200B\u200E\u200F\u2028-\u202E\u2066-\u2069\uFEFF:*?"<>|]/gu;

export function safeDeliveryBasename(name: string): string {
  const leaf = name.split(/[\\/]/).at(-1) ?? "";
  const cleaned = leaf
    .replace(FORBIDDEN_NAME_CHARS, "")
    .trim()
    .replace(/^\.+/, "")
    .replace(/\.+$/, "")
    .trim();
  if (!cleaned) return "file";
  const encoder = new TextEncoder();
  if (encoder.encode(cleaned).byteLength <= 255) return cleaned;
  const extensionMatch = /\.[a-z0-9]{1,16}$/i.exec(cleaned);
  const extension = extensionMatch && extensionMatch.index > 0 ? extensionMatch[0] : "";
  const stem = extension ? cleaned.slice(0, -extension.length) : cleaned;
  let remainingBytes = 255 - encoder.encode(extension).byteLength;
  let shortStem = "";
  for (const ch of stem) {
    const bytes = encoder.encode(ch).byteLength;
    if (bytes > remainingBytes) break;
    shortStem += ch;
    remainingBytes -= bytes;
  }
  return `${shortStem.replace(/\.+$/, "") || "file"}${extension}`;
}

function normalizeDeliveryMimeType(mimeType: string): string {
  return mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

function deliveryExtension(name: string): string {
  const base = safeDeliveryBasename(name);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

export function isSafeWebInlineImageDelivery(
  file: Pick<PavraTaskDelivery, "name" | "mimeType">,
): boolean {
  const mime = normalizeDeliveryMimeType(file.mimeType);
  if (!SAFE_WEB_INLINE_IMAGE_MIMES.has(mime)) return false;
  return !UNSAFE_DELIVERY_EXTENSIONS.has(deliveryExtension(file.name));
}

export function deliveryKey(file: Pick<PavraTaskDelivery, "id" | "sha256" | "sizeBytes">): string {
  return `${file.id}:${file.sha256}:${file.sizeBytes}`;
}

export function deliveryProgressPercent(received: number, total: number): number {
  if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(received) || received <= 0) {
    return 0;
  }
  return Math.min(100, Math.max(0, Math.round((received / total) * 100)));
}

export function shortChecksum(sha256: string): string {
  return sha256.slice(0, 12);
}

export function matchesAssistantThread(
  session: AssistantSession | null,
  threadRef: ScopedThreadRef,
): session is AssistantSession {
  return (
    session !== null &&
    session.threadRef.environmentId === threadRef.environmentId &&
    session.threadRef.threadId === threadRef.threadId
  );
}

export function canDisplayDeliveries(input: {
  readonly session: AssistantSession | null;
  readonly threadRef: ScopedThreadRef;
  readonly hasPermission: boolean;
  readonly deliveries: readonly PavraTaskDelivery[] | undefined;
}): boolean {
  return (
    matchesAssistantThread(input.session, input.threadRef) &&
    input.session.deliveriesSupported === true &&
    input.hasPermission &&
    (input.deliveries?.length ?? 0) > 0
  );
}

export function canDisplayDeliveryCount(input: {
  readonly session: AssistantSession | null;
  readonly threadRef: ScopedThreadRef;
  readonly hasPermission: boolean;
  readonly deliveryCount: number | undefined;
}): boolean {
  return (
    matchesAssistantThread(input.session, input.threadRef) &&
    input.session.deliveriesSupported === true &&
    input.hasPermission &&
    typeof input.deliveryCount === "number" &&
    input.deliveryCount > 0
  );
}

export interface FollowUpWorkActions {
  readonly openWork: (draft?: WorkDraft) => void;
  readonly runOnce: WorkDraft;
  readonly recurring: WorkDraft | null;
}

export function resolveFollowUpWork(input: {
  readonly session: AssistantSession | null;
  readonly threadRef: ScopedThreadRef;
  readonly status: PavraTaskStatus | null;
  readonly text: string | null | undefined;
  readonly machineId: string | undefined;
}): FollowUpWorkActions | null {
  if (!matchesAssistantThread(input.session, input.threadRef)) return null;
  const openWork = input.session.openWork;
  if (typeof openWork !== "function") return null;
  if (!workspaceHasChat(input.session.workspace, input.threadRef.threadId)) return null;
  if (
    input.session.workspace.chats.some(
      (chat) => chat.threadId === input.threadRef.threadId && chat.archived,
    )
  ) {
    return null;
  }
  if (input.status === null || !isPavraTaskSettled(input.status)) return null;
  if (typeof input.text !== "string" || input.text.trim().length === 0) return null;
  const runOnce: WorkDraft = {
    text: input.text,
    ...(input.machineId ? { machineId: input.machineId } : {}),
  };
  const recurring: WorkDraft | null =
    input.session.routinesSupported === false ? null : { ...runOnce, repeat: "daily" };
  return { openWork, runOnce, recurring };
}

export interface VerifiedWebDelivery {
  readonly downloadBlob: Blob;
  readonly previewBlob: Blob | null;
  readonly safeName: string;
}

export type WebDeliveryTransferOutcome =
  | { readonly status: "verified"; readonly artifact: VerifiedWebDelivery }
  | { readonly status: "aborted" }
  | { readonly status: "failed" };

function toBlobPart(chunk: Uint8Array): Uint8Array<ArrayBuffer> {
  if (
    chunk.buffer instanceof ArrayBuffer &&
    chunk.byteOffset === 0 &&
    chunk.byteLength === chunk.buffer.byteLength
  ) {
    return chunk as Uint8Array<ArrayBuffer>;
  }
  return new Uint8Array(chunk);
}

export async function retrieveWebDelivery(input: {
  readonly threadId: ThreadId;
  readonly taskId: string;
  readonly file: PavraTaskDelivery;
  readonly signal: AbortSignal;
  readonly checkPermission: () => boolean;
  readonly read: (request: PavraFetchDelivery) => Promise<PavraDeliveryChunk>;
  readonly onProgress?: (received: number) => void;
  readonly onFinally?: () => void;
}): Promise<WebDeliveryTransferOutcome> {
  if (input.signal.aborted || !input.checkPermission()) {
    input.onFinally?.();
    return { status: "aborted" };
  }
  const chunkBlobs: Blob[] = [];
  try {
    await retrieveDelivery({
      threadId: input.threadId,
      taskId: input.taskId,
      file: input.file,
      signal: input.signal,
      read: async (request) => {
        if (input.signal.aborted || !input.checkPermission()) {
          throw new Error("The file transfer was cancelled.");
        }
        return input.read(request);
      },
      write: (chunk) => {
        if (input.signal.aborted || !input.checkPermission()) {
          throw new Error("The file transfer was cancelled.");
        }
        chunkBlobs.push(new Blob([toBlobPart(chunk)]));
      },
      onProgress: (received) => {
        if (!input.signal.aborted && input.checkPermission()) {
          input.onProgress?.(received);
        }
      },
    });
    if (input.signal.aborted || !input.checkPermission()) {
      chunkBlobs.length = 0;
      return { status: "aborted" };
    }
    const downloadBlob = new Blob(chunkBlobs, { type: "application/octet-stream" });
    const previewBlob = isSafeWebInlineImageDelivery(input.file)
      ? new Blob(chunkBlobs, { type: normalizeDeliveryMimeType(input.file.mimeType) })
      : null;
    chunkBlobs.length = 0;
    return {
      status: "verified",
      artifact: {
        downloadBlob,
        previewBlob,
        safeName: safeDeliveryBasename(input.file.name),
      },
    };
  } catch {
    chunkBlobs.length = 0;
    return input.signal.aborted || !input.checkPermission()
      ? { status: "aborted" }
      : { status: "failed" };
  } finally {
    input.onFinally?.();
  }
}

export type WebDeliveryRpcCommands =
  import("@t3tools/client-runtime/pavra/deliveryAccess").DeliveryRpcCommands;

export async function executeWebDeliveryTransfer(input: {
  readonly threadRef: ScopedThreadRef;
  readonly taskId: string;
  readonly file: PavraTaskDelivery;
  readonly mode: DeliveryTransferMode;
  readonly route: DeliveryRoute;
  readonly signal: AbortSignal;
  readonly checkContext: () => boolean;
  readonly commands: WebDeliveryRpcCommands;
  readonly now?: () => number;
  readonly onProgress?: (received: number) => void;
}): Promise<WebDeliveryTransferOutcome> {
  if (
    input.signal.aborted ||
    !input.checkContext() ||
    !canStartDeliveryMode(input.route, input.mode)
  ) {
    return { status: "aborted" };
  }
  if (input.mode === "direct") {
    if (input.route.kind !== "direct") return { status: "aborted" };
    const { memberEnvironmentId, machineId } = input.route;
    const directReader = createDirectDeliveryReader({
      threadId: input.threadRef.threadId,
      taskId: input.taskId,
      machineId,
      file: input.file,
      signal: input.signal,
      checkContext: input.checkContext,
      authorize: (request) =>
        input.commands.authorize(input.threadRef.environmentId, request, input.signal),
      readMember: (request) =>
        input.commands.readMember(memberEnvironmentId, request, input.signal),
      ...(input.now ? { now: input.now } : {}),
    });
    return retrieveWebDelivery({
      threadId: input.threadRef.threadId,
      taskId: input.taskId,
      file: input.file,
      signal: input.signal,
      checkPermission: input.checkContext,
      read: directReader.read,
      ...(input.onProgress ? { onProgress: input.onProgress } : {}),
      onFinally: directReader.clear,
    });
  }
  const relayReader = createRelayDeliveryReader({
    threadId: input.threadRef.threadId,
    taskId: input.taskId,
    file: input.file,
    saveCopy: input.mode === "host-copy",
    signal: input.signal,
    checkContext: input.checkContext,
    fetchDelivery: (request) =>
      input.commands.fetchDelivery(input.threadRef.environmentId, request, input.signal),
  });
  return retrieveWebDelivery({
    threadId: input.threadRef.threadId,
    taskId: input.taskId,
    file: input.file,
    signal: input.signal,
    checkPermission: input.checkContext,
    read: relayReader.read,
    ...(input.onProgress ? { onProgress: input.onProgress } : {}),
  });
}

const DOWNLOAD_URL_REVOKE_MS = 30_000;

export function triggerWebAttachmentDownload(input: {
  readonly blob: Blob;
  readonly fileName: string;
  readonly doc: Document;
  readonly registerCleanup?: (cleanup: () => void) => () => void;
}): boolean {
  let url: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let unregister: (() => void) | null = null;
  const revoke = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (url !== null) {
      URL.revokeObjectURL(url);
      url = null;
    }
    unregister?.();
    unregister = null;
  };
  try {
    url = URL.createObjectURL(input.blob);
    unregister = input.registerCleanup?.(revoke) ?? null;
    timer = setTimeout(revoke, DOWNLOAD_URL_REVOKE_MS);
    const anchor = input.doc.createElement("a");
    anchor.href = url;
    anchor.download = safeDeliveryBasename(input.fileName);
    anchor.rel = "noopener noreferrer";
    anchor.click();
    return true;
  } catch {
    revoke();
    return false;
  }
}
