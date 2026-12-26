import {
  PAVRA_DELIVERY_TICKET_LIFETIME_MS,
  type DeliveryRoute,
} from "@t3tools/client-runtime/pavra/deliveryRoute";
import type { AssistantSession } from "@t3tools/client-runtime/pavra/workspace";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PavraTaskDelivery } from "@t3tools/contracts/pavraAssistant";
import type {
  PavraDeliveryChunk,
  PavraDeliveryTicket,
  PavraFetchDelivery,
  PavraMemberDeliveryChunk,
  PavraReadMemberDelivery,
} from "@t3tools/contracts/pavraWork";
import type { PavraWorkspace } from "@t3tools/contracts/pavraWorkspace";
import * as Base64 from "effect/encoding/Base64";
import * as Hex from "effect/encoding/Hex";
import { describe, expect, it, vi } from "vite-plus/test";

import type { AttachmentPreviewFile } from "../../lib/attachmentDownload";
import {
  canDisplayDeliveries,
  canDisplayDeliveryCount,
  executeMobileDeliveryTransfer,
  mobileDeliveryPreviewKind,
  resolveFollowUpWork,
  retrieveMobileDeliveryFile,
  safeDeliveryBasename,
  safeMobileShareMimeType,
  type StreamAttachmentWriter,
} from "./AssistantDeliveries.logic";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const MAIN_THREAD = ThreadId.make("pavra-assistant-main");
const SIDE_THREAD = ThreadId.make("pavra-assistant-side-11111111-1111-4111-8111-111111111111");
const ARCHIVED_THREAD = ThreadId.make("pavra-assistant-side-22222222-2222-4222-8222-222222222222");
const TASK_ID = "a".repeat(64);
const MACHINE_ID = "b".repeat(64);
const DELIVERY_ID = "c".repeat(64);
const ISO = "2026-12-15T12:00:00.000Z";

function makeWorkspace(): PavraWorkspace {
  return {
    version: 1,
    revision: 1,
    mainThreadId: MAIN_THREAD,
    displayName: "Pavra",
    preferences: "",
    reactions: [],
    spaces: [],
    chats: [
      {
        threadId: SIDE_THREAD,
        title: "Android checks",
        spaceId: null,
        archived: false,
        updatedAt: ISO,
      },
      {
        threadId: ARCHIVED_THREAD,
        title: "Archived chat",
        spaceId: null,
        archived: true,
        updatedAt: ISO,
      },
    ],
    goals: [],
    saved: [],
  };
}

function makeSession(overrides: Partial<AssistantSession> = {}): AssistantSession {
  return {
    threadRef: { environmentId: ENV_A, threadId: MAIN_THREAD },
    deliveriesSupported: true,
    routinesSupported: true,
    openWork: vi.fn(),
    workspace: makeWorkspace(),
    save: vi.fn(async () => true),
    edit: vi.fn(),
    openSpace: vi.fn(),
    openChat: vi.fn(),
    openSource: vi.fn(),
    discuss: vi.fn(),
    ...overrides,
  };
}

async function sha256Hex(payload: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(payload));
  return Hex.encode(new Uint8Array(digest));
}

async function makeDelivery(
  payload: Uint8Array,
  overrides: Partial<PavraTaskDelivery> = {},
): Promise<PavraTaskDelivery> {
  return {
    id: DELIVERY_ID,
    name: "report.pdf",
    mimeType: "application/pdf",
    sizeBytes: payload.byteLength,
    sha256: await sha256Hex(payload),
    ...overrides,
  };
}

function makeChunkReader(payload: Uint8Array, chunkSize: number) {
  const requests: PavraFetchDelivery[] = [];
  const read = async (request: PavraFetchDelivery): Promise<PavraDeliveryChunk> => {
    requests.push(request);
    const slice = payload.subarray(request.offset, request.offset + chunkSize);
    return {
      ...request,
      data: Base64.encode(slice),
    };
  };
  return { read, requests };
}

function createFakeStreamStorage() {
  const events: string[] = [];
  const writtenChunks: Uint8Array[] = [];
  const attachments: Array<{ readonly name: string; readonly mimeType: string }> = [];
  const streamToTempFile: StreamAttachmentWriter = async ({ attachment, signal, writeTo }) => {
    if (signal.aborted) return null;
    attachments.push(attachment);
    let closed = false;
    let completed = false;
    events.push("open");
    const closeHandle = () => {
      if (!closed) {
        closed = true;
        events.push("close");
      }
    };
    const preview: AttachmentPreviewFile = {
      uri: `file:///cache/t3-attachment-downloads/test/${encodeURIComponent(attachment.name)}`,
      share: vi.fn(async () => {}),
      dispose() {
        events.push("dispose");
      },
    };
    try {
      await writeTo(async (bytes) => {
        if (signal.aborted) throw new Error("The file transfer was cancelled.");
        if (closed) throw new Error("Handle already closed");
        events.push(`write:${bytes.byteLength}`);
        writtenChunks.push(new Uint8Array(bytes));
      });
      if (signal.aborted) return null;
      closeHandle();
      completed = true;
      return preview;
    } catch (error) {
      if (signal.aborted) return null;
      throw error;
    } finally {
      closeHandle();
      if (!completed) preview.dispose();
    }
  };
  return { events, writtenChunks, attachments, streamToTempFile };
}

describe("AssistantDeliveries.logic (mobile)", () => {
  it("allows only safe raster images and PDFs for in-app preview and neutralizes HTML, SVG, and APK share MIME types", () => {
    expect(safeDeliveryBasename("../dir/photo.webp")).toBe("photo.webp");
    expect(mobileDeliveryPreviewKind({ name: "photo.webp", mimeType: "image/webp" })).toBe("image");
    expect(mobileDeliveryPreviewKind({ name: "report.pdf", mimeType: "application/pdf" })).toBe(
      "pdf",
    );

    expect(mobileDeliveryPreviewKind({ name: "page.html", mimeType: "text/html" })).toBeNull();
    expect(mobileDeliveryPreviewKind({ name: "icon.svg", mimeType: "image/svg+xml" })).toBeNull();
    expect(mobileDeliveryPreviewKind({ name: "spoofed.svg", mimeType: "image/png" })).toBeNull();
    expect(
      mobileDeliveryPreviewKind({
        name: "release.apk",
        mimeType: "application/vnd.android.package-archive",
      }),
    ).toBeNull();
    expect(mobileDeliveryPreviewKind({ name: "data.csv", mimeType: "text/csv" })).toBeNull();

    expect(
      safeMobileShareMimeType({
        name: "release.apk",
        mimeType: "application/vnd.android.package-archive",
      }),
    ).toBe("application/octet-stream");
    expect(safeMobileShareMimeType({ name: "page.html", mimeType: "text/html" })).toBe(
      "application/octet-stream",
    );
    expect(safeMobileShareMimeType({ name: "icon.svg", mimeType: "image/svg+xml" })).toBe(
      "application/octet-stream",
    );
    expect(safeMobileShareMimeType({ name: "report.pdf", mimeType: "application/pdf" })).toBe(
      "application/pdf",
    );
  });

  it("gates deliveries, counts, and follow-up work drafts by matching thread, capability, permission, and archive state", async () => {
    const file = await makeDelivery(new Uint8Array([1, 2, 3]));
    const ref = { environmentId: ENV_A, threadId: MAIN_THREAD };
    const session = makeSession();

    expect(
      canDisplayDeliveries({ session, threadRef: ref, hasPermission: true, deliveries: [file] }),
    ).toBe(true);
    expect(
      canDisplayDeliveryCount({ session, threadRef: ref, hasPermission: true, deliveryCount: 3 }),
    ).toBe(true);
    expect(
      canDisplayDeliveries({
        session: makeSession({ threadRef: { environmentId: ENV_B, threadId: MAIN_THREAD } }),
        threadRef: ref,
        hasPermission: true,
        deliveries: [file],
      }),
    ).toBe(false);
    expect(
      canDisplayDeliveries({ session, threadRef: ref, hasPermission: false, deliveries: [file] }),
    ).toBe(false);

    const followUp = resolveFollowUpWork({
      session,
      threadRef: ref,
      status: "completed",
      text: "Run Android check",
      machineId: MACHINE_ID,
    });
    expect(followUp?.runOnce).toEqual({ text: "Run Android check", machineId: MACHINE_ID });
    expect(followUp?.recurring).toEqual({
      text: "Run Android check",
      machineId: MACHINE_ID,
      repeat: "daily",
    });

    const fromLibrary = resolveFollowUpWork({
      session,
      threadRef: ref,
      status: "failed",
      text: "Inspect failure",
      machineId: undefined,
    });
    expect(fromLibrary?.runOnce).toEqual({ text: "Inspect failure" });
    expect(fromLibrary?.recurring).toEqual({ text: "Inspect failure", repeat: "daily" });

    expect(
      resolveFollowUpWork({
        session: makeSession({ threadRef: { environmentId: ENV_A, threadId: ARCHIVED_THREAD } }),
        threadRef: { environmentId: ENV_A, threadId: ARCHIVED_THREAD },
        status: "completed",
        text: "Archived",
        machineId: MACHINE_ID,
      }),
    ).toBeNull();
    expect(
      resolveFollowUpWork({
        session,
        threadRef: ref,
        status: "waiting",
        text: "Waiting for approval",
        machineId: MACHINE_ID,
      }),
    ).toBeNull();
  });

  it("streams chunks sequentially to a file handle, closes before return, and disposes on close", async () => {
    const payload = new TextEncoder().encode("chunk-one|chunk-two|chunk-three");
    const file = await makeDelivery(payload, { name: "summary.pdf", mimeType: "application/pdf" });
    const { read, requests } = makeChunkReader(payload, 10);
    const storage = createFakeStreamStorage();
    const progress: number[] = [];

    const outcome = await retrieveMobileDeliveryFile({
      threadId: MAIN_THREAD,
      taskId: TASK_ID,
      file,
      signal: new AbortController().signal,
      checkPermission: () => true,
      read,
      streamToTempFile: storage.streamToTempFile,
      onProgress: (received) => progress.push(received),
    });

    expect(outcome.status).toBe("verified");
    if (outcome.status !== "verified") return;
    expect(requests.map((r) => r.offset)).toEqual([0, 10, 20, 30]);
    expect(progress.at(-1)).toBe(payload.byteLength);
    expect(storage.attachments).toEqual([{ name: "summary.pdf", mimeType: "application/pdf" }]);
    expect(storage.events).toEqual([
      "open",
      "write:10",
      "write:10",
      "write:10",
      "write:1",
      "close",
    ]);
    expect(outcome.artifact.previewKind).toBe("pdf");

    outcome.artifact.file.dispose();
    expect(storage.events.at(-1)).toBe("dispose");
  });

  it("closes the file handle before disposing temp storage on hash failure, abort, or permission loss", async () => {
    const payload = new TextEncoder().encode("0123456789abcdefghij");
    const badHashFile = await makeDelivery(payload, { sha256: "e".repeat(64) });
    const failedStorage = createFakeStreamStorage();

    const failed = await retrieveMobileDeliveryFile({
      threadId: MAIN_THREAD,
      taskId: TASK_ID,
      file: badHashFile,
      signal: new AbortController().signal,
      checkPermission: () => true,
      read: makeChunkReader(payload, 10).read,
      streamToTempFile: failedStorage.streamToTempFile,
    });

    expect(failed).toEqual({ status: "failed" });
    expect(failedStorage.events).toEqual(["open", "write:10", "write:10", "close", "dispose"]);

    // Mid-transfer permission loss closes handle first and disposes partial file immediately.
    const validFile = await makeDelivery(payload);
    const revokedStorage = createFakeStreamStorage();
    let allowed = true;
    let calls = 0;
    const revoked = await retrieveMobileDeliveryFile({
      threadId: MAIN_THREAD,
      taskId: TASK_ID,
      file: validFile,
      signal: new AbortController().signal,
      checkPermission: () => allowed,
      read: async (request) => {
        calls += 1;
        if (calls === 1) allowed = false;
        return makeChunkReader(payload, 10).read(request);
      },
      streamToTempFile: revokedStorage.streamToTempFile,
    });

    expect(revoked).toEqual({ status: "aborted" });
    expect(calls).toBe(1);
    expect(revokedStorage.events).toEqual(["open", "close", "dispose"]);

    // Permission lost right after stream completes still disposes the returned file.
    const lateDispose = vi.fn();
    let lateAllowed = true;
    const lateRevoked = await retrieveMobileDeliveryFile({
      threadId: MAIN_THREAD,
      taskId: TASK_ID,
      file: validFile,
      signal: new AbortController().signal,
      checkPermission: () => lateAllowed,
      read: makeChunkReader(payload, 20).read,
      streamToTempFile: async ({ writeTo }) => {
        await writeTo(async () => {});
        lateAllowed = false;
        return { uri: "file:///cache/late/report.pdf", share: vi.fn(), dispose: lateDispose };
      },
    });

    expect(lateRevoked).toEqual({ status: "aborted" });
    expect(lateDispose).toHaveBeenCalledTimes(1);
  });

  it("streams direct member downloads with ticket renewal on mobile and never falls back to host relay", async () => {
    const payload = new TextEncoder().encode("mobile-direct-1|mobile-direct-2|mobile-direct-3");
    const file = await makeDelivery(payload, { name: "summary.pdf", mimeType: "application/pdf" });
    const directRoute: DeliveryRoute = {
      kind: "direct",
      hostEnvironmentId: ENV_A,
      memberEnvironmentId: ENV_B,
      machineId: MACHINE_ID,
      canSaveHostCopy: true,
    };
    const storage = createFakeStreamStorage();
    const fetchSpy =
      vi.fn<
        (
          envId: EnvironmentId,
          input: PavraFetchDelivery,
          signal: AbortSignal,
        ) => Promise<PavraDeliveryChunk>
      >();
    const authEnvIds: EnvironmentId[] = [];
    const memberEnvIds: EnvironmentId[] = [];
    let clockMs = 8_000_000;
    let authCount = 0;

    const ok = await executeMobileDeliveryTransfer({
      threadRef: { environmentId: ENV_A, threadId: MAIN_THREAD },
      taskId: TASK_ID,
      file,
      mode: "direct",
      route: directRoute,
      signal: new AbortController().signal,
      checkContext: () => true,
      streamToTempFile: storage.streamToTempFile,
      now: () => clockMs,
      commands: {
        authorize: async (envId, input): Promise<PavraDeliveryTicket> => {
          authEnvIds.push(envId);
          authCount += 1;
          return {
            scope: (authCount === 1 ? "1" : "2").repeat(64),
            machineId: MACHINE_ID,
            taskId: input.taskId,
            deliveryId: input.deliveryId,
            sha256: file.sha256,
            expiresAt: clockMs + PAVRA_DELIVERY_TICKET_LIFETIME_MS,
            signature: (authCount === 1 ? "3" : "4").repeat(64),
          };
        },
        readMember: async (
          envId,
          input: PavraReadMemberDelivery,
        ): Promise<PavraMemberDeliveryChunk> => {
          memberEnvIds.push(envId);
          if (input.offset === 10) {
            clockMs += PAVRA_DELIVERY_TICKET_LIFETIME_MS - 12_000;
          }
          return {
            scope: input.ticket.scope,
            taskId: input.ticket.taskId,
            deliveryId: input.ticket.deliveryId,
            offset: input.offset,
            data: Base64.encode(payload.subarray(input.offset, input.offset + 10)),
          };
        },
        fetchDelivery: fetchSpy,
      },
    });

    expect(ok.status).toBe("verified");
    if (ok.status !== "verified") return;
    expect(authEnvIds).toEqual([ENV_A, ENV_A]);
    expect(memberEnvIds).toEqual([ENV_B, ENV_B, ENV_B, ENV_B, ENV_B]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(Buffer.concat(storage.writtenChunks)).toEqual(Buffer.from(payload));

    // Member rejecting an expired or invalid signature disposes temp storage without fallback.
    const failedStorage = createFakeStreamStorage();
    const failed = await executeMobileDeliveryTransfer({
      threadRef: { environmentId: ENV_A, threadId: MAIN_THREAD },
      taskId: TASK_ID,
      file,
      mode: "direct",
      route: directRoute,
      signal: new AbortController().signal,
      checkContext: () => true,
      streamToTempFile: failedStorage.streamToTempFile,
      now: () => clockMs,
      commands: {
        authorize: async (_, input) => ({
          scope: "5".repeat(64),
          machineId: MACHINE_ID,
          taskId: input.taskId,
          deliveryId: input.deliveryId,
          sha256: file.sha256,
          expiresAt: clockMs - 5,
          signature: "6".repeat(64),
        }),
        readMember: vi.fn(),
        fetchDelivery: fetchSpy,
      },
    });
    expect(failed).toEqual({ status: "failed" });
    expect(failedStorage.events).toEqual(["open", "close", "dispose"]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("omits saveCopy by default on mobile relay, passes saveCopy:true only for host copy, denies blocked routes, and disposes on environment switch", async () => {
    const payload = new TextEncoder().encode("mobile-relay-payload");
    const file = await makeDelivery(payload, { name: "build.log", mimeType: "text/plain" });
    const relayRoute: DeliveryRoute = {
      kind: "relay-choice",
      reason: "member-unpaired",
      hostEnvironmentId: ENV_A,
      memberEnvironmentId: null,
      machineId: MACHINE_ID,
      canSaveHostCopy: true,
    };
    const deniedRoute: DeliveryRoute = {
      kind: "denied",
      reason: "member-capability",
      hostEnvironmentId: ENV_A,
      memberEnvironmentId: ENV_B,
      machineId: MACHINE_ID,
      canSaveHostCopy: false,
    };

    const requests: PavraFetchDelivery[] = [];
    const authorizeSpy = vi.fn();
    const readMemberSpy = vi.fn();
    const fetchDelivery = async (
      _envId: EnvironmentId,
      input: PavraFetchDelivery,
    ): Promise<PavraDeliveryChunk> => {
      requests.push(input);
      return {
        threadId: input.threadId,
        taskId: input.taskId,
        deliveryId: input.deliveryId,
        offset: input.offset,
        data: Base64.encode(payload),
      };
    };

    const relayed = await executeMobileDeliveryTransfer({
      threadRef: { environmentId: ENV_A, threadId: MAIN_THREAD },
      taskId: TASK_ID,
      file,
      mode: "relay",
      route: relayRoute,
      signal: new AbortController().signal,
      checkContext: () => true,
      streamToTempFile: createFakeStreamStorage().streamToTempFile,
      commands: { authorize: authorizeSpy, readMember: readMemberSpy, fetchDelivery },
    });
    expect(relayed.status).toBe("verified");
    expect(requests).toHaveLength(1);
    expect(Object.hasOwn(requests[0]!, "saveCopy")).toBe(false);

    const hostCopy = await executeMobileDeliveryTransfer({
      threadRef: { environmentId: ENV_A, threadId: MAIN_THREAD },
      taskId: TASK_ID,
      file,
      mode: "host-copy",
      route: relayRoute,
      signal: new AbortController().signal,
      checkContext: () => true,
      streamToTempFile: createFakeStreamStorage().streamToTempFile,
      commands: { authorize: authorizeSpy, readMember: readMemberSpy, fetchDelivery },
    });
    expect(hostCopy.status).toBe("verified");
    expect(requests[1]).toEqual({
      threadId: MAIN_THREAD,
      taskId: TASK_ID,
      deliveryId: file.id,
      offset: 0,
      saveCopy: true,
    });

    // Denied route blocks host-copy and relay without opening temp storage or calling RPCs.
    const deniedStorage = createFakeStreamStorage();
    const blocked = await executeMobileDeliveryTransfer({
      threadRef: { environmentId: ENV_A, threadId: MAIN_THREAD },
      taskId: TASK_ID,
      file,
      mode: "host-copy",
      route: deniedRoute,
      signal: new AbortController().signal,
      checkContext: () => true,
      streamToTempFile: deniedStorage.streamToTempFile,
      commands: { authorize: authorizeSpy, readMember: readMemberSpy, fetchDelivery },
    });
    expect(blocked).toEqual({ status: "aborted" });
    expect(deniedStorage.events).toEqual([]);
    expect(requests).toHaveLength(2);

    // Environment switch mid-transfer closes handle and disposes temp file immediately.
    const switchStorage = createFakeStreamStorage();
    let envMatched = true;
    const switched = await executeMobileDeliveryTransfer({
      threadRef: { environmentId: ENV_A, threadId: MAIN_THREAD },
      taskId: TASK_ID,
      file,
      mode: "relay",
      route: relayRoute,
      signal: new AbortController().signal,
      checkContext: () => envMatched,
      streamToTempFile: switchStorage.streamToTempFile,
      commands: {
        authorize: authorizeSpy,
        readMember: readMemberSpy,
        fetchDelivery: async (_envId, input) => {
          envMatched = false;
          return {
            threadId: input.threadId,
            taskId: input.taskId,
            deliveryId: input.deliveryId,
            offset: input.offset,
            data: Base64.encode(payload),
          };
        },
      },
    });
    expect(switched).toEqual({ status: "aborted" });
    expect(switchStorage.events).toEqual(["open", "close", "dispose"]);
  });
});
