import { scopeThreadRef } from "@t3tools/client-runtime/environment";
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

import {
  canDisplayDeliveries,
  canDisplayDeliveryCount,
  executeWebDeliveryTransfer,
  isSafeWebInlineImageDelivery,
  resolveFollowUpWork,
  retrieveWebDelivery,
  safeDeliveryBasename,
  triggerWebAttachmentDownload,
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
        title: "Release notes",
        spaceId: null,
        archived: false,
        updatedAt: ISO,
      },
      {
        threadId: ARCHIVED_THREAD,
        title: "Old chat",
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
    threadRef: scopeThreadRef(ENV_A, MAIN_THREAD),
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
    name: "chart.png",
    mimeType: "image/png",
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

describe("AssistantDeliveries.logic (web)", () => {
  it("sanitizes basenames and blocks HTML, SVG, and APK from inline web preview", () => {
    expect(safeDeliveryBasename("../../secrets/report.pdf")).toBe("report.pdf");
    expect(safeDeliveryBasename("..")).toBe("file");
    expect(safeDeliveryBasename("bad\u202Egpj.exe")).toBe("badgpj.exe");

    expect(isSafeWebInlineImageDelivery({ name: "photo.png", mimeType: "image/png" })).toBe(true);
    expect(isSafeWebInlineImageDelivery({ name: "photo.webp", mimeType: "image/webp" })).toBe(true);
    expect(isSafeWebInlineImageDelivery({ name: "vector.svg", mimeType: "image/svg+xml" })).toBe(
      false,
    );
    expect(isSafeWebInlineImageDelivery({ name: "spoofed.svg", mimeType: "image/png" })).toBe(
      false,
    );
    expect(isSafeWebInlineImageDelivery({ name: "page.html", mimeType: "text/html" })).toBe(false);
    expect(isSafeWebInlineImageDelivery({ name: "spoofed.html", mimeType: "image/jpeg" })).toBe(
      false,
    );
    expect(
      isSafeWebInlineImageDelivery({
        name: "app.apk",
        mimeType: "application/vnd.android.package-archive",
      }),
    ).toBe(false);
    expect(isSafeWebInlineImageDelivery({ name: "spoofed.apk", mimeType: "image/png" })).toBe(
      false,
    );
  });

  it("gates deliveries and counts on exact thread/environment match, capability, and permission", async () => {
    const file = await makeDelivery(new Uint8Array([1, 2, 3]));
    const ref = scopeThreadRef(ENV_A, MAIN_THREAD);
    const session = makeSession();

    expect(
      canDisplayDeliveries({ session, threadRef: ref, hasPermission: true, deliveries: [file] }),
    ).toBe(true);
    expect(
      canDisplayDeliveryCount({ session, threadRef: ref, hasPermission: true, deliveryCount: 2 }),
    ).toBe(true);

    expect(
      canDisplayDeliveries({ session, threadRef: ref, hasPermission: false, deliveries: [file] }),
    ).toBe(false);
    expect(
      canDisplayDeliveries({
        session: makeSession({ deliveriesSupported: false }),
        threadRef: ref,
        hasPermission: true,
        deliveries: [file],
      }),
    ).toBe(false);
    expect(
      canDisplayDeliveries({
        session: makeSession({ threadRef: scopeThreadRef(ENV_B, MAIN_THREAD) }),
        threadRef: ref,
        hasPermission: true,
        deliveries: [file],
      }),
    ).toBe(false);
    expect(
      canDisplayDeliveries({
        session: makeSession({ threadRef: scopeThreadRef(ENV_A, SIDE_THREAD) }),
        threadRef: ref,
        hasPermission: true,
        deliveries: [file],
      }),
    ).toBe(false);
    expect(
      canDisplayDeliveryCount({ session, threadRef: ref, hasPermission: false, deliveryCount: 1 }),
    ).toBe(false);
  });

  it("resolves follow-up work drafts only for settled non-archived chats with openWork", () => {
    const ref = scopeThreadRef(ENV_A, MAIN_THREAD);
    const session = makeSession();

    const settled = resolveFollowUpWork({
      session,
      threadRef: ref,
      status: "completed",
      text: "Check release build",
      machineId: MACHINE_ID,
    });
    expect(settled?.runOnce).toEqual({ text: "Check release build", machineId: MACHINE_ID });
    expect(settled?.recurring).toEqual({
      text: "Check release build",
      machineId: MACHINE_ID,
      repeat: "daily",
    });

    const fromLibrary = resolveFollowUpWork({
      session,
      threadRef: ref,
      status: "failed",
      text: "Collect logs",
      machineId: undefined,
    });
    expect(fromLibrary?.runOnce).toEqual({ text: "Collect logs" });
    expect(fromLibrary?.recurring).toEqual({ text: "Collect logs", repeat: "daily" });

    const withoutRoutines = resolveFollowUpWork({
      session: makeSession({ routinesSupported: false }),
      threadRef: ref,
      status: "cancelled",
      text: "Retry build",
      machineId: MACHINE_ID,
    });
    expect(withoutRoutines?.runOnce).toEqual({ text: "Retry build", machineId: MACHINE_ID });
    expect(withoutRoutines?.recurring).toBeNull();

    // Active, archived, missing openWork, blank text, or mismatched thread must not offer follow-up.
    expect(
      resolveFollowUpWork({
        session,
        threadRef: ref,
        status: "working",
        text: "Still running",
        machineId: MACHINE_ID,
      }),
    ).toBeNull();
    expect(
      resolveFollowUpWork({
        session: makeSession({ threadRef: scopeThreadRef(ENV_A, ARCHIVED_THREAD) }),
        threadRef: scopeThreadRef(ENV_A, ARCHIVED_THREAD),
        status: "completed",
        text: "Archived chat task",
        machineId: MACHINE_ID,
      }),
    ).toBeNull();
    const { openWork: _omitted, ...sessionWithoutOpenWork } = makeSession();
    expect(
      resolveFollowUpWork({
        session: sessionWithoutOpenWork,
        threadRef: ref,
        status: "completed",
        text: "No handler",
        machineId: MACHINE_ID,
      }),
    ).toBeNull();
    expect(
      resolveFollowUpWork({
        session,
        threadRef: ref,
        status: "completed",
        text: "   \n ",
        machineId: MACHINE_ID,
      }),
    ).toBeNull();
  });

  it("streams verified chunks into an octet-stream download blob and safe image preview blob only", async () => {
    const payload = new TextEncoder().encode("png-chunk-1|png-chunk-2|png-chunk-3");
    const pngFile = await makeDelivery(payload, { name: "diagram.png", mimeType: "image/png" });
    const { read, requests } = makeChunkReader(payload, 10);
    const progress: number[] = [];

    const outcome = await retrieveWebDelivery({
      threadId: MAIN_THREAD,
      taskId: TASK_ID,
      file: pngFile,
      signal: new AbortController().signal,
      checkPermission: () => true,
      read,
      onProgress: (received) => progress.push(received),
    });

    expect(outcome.status).toBe("verified");
    if (outcome.status !== "verified") return;
    expect(requests.map((r) => r.offset)).toEqual([0, 10, 20, 30]);
    expect(progress.at(-1)).toBe(payload.byteLength);
    expect(outcome.artifact.downloadBlob.type).toBe("application/octet-stream");
    expect(outcome.artifact.previewBlob?.type).toBe("image/png");
    expect(new Uint8Array(await outcome.artifact.downloadBlob.arrayBuffer())).toEqual(payload);

    const htmlPayload = new TextEncoder().encode("<script>alert(1)</script>");
    const htmlFile = await makeDelivery(htmlPayload, { name: "index.html", mimeType: "text/html" });
    const htmlOutcome = await retrieveWebDelivery({
      threadId: MAIN_THREAD,
      taskId: TASK_ID,
      file: htmlFile,
      signal: new AbortController().signal,
      checkPermission: () => true,
      read: makeChunkReader(htmlPayload, 8).read,
    });
    expect(htmlOutcome.status).toBe("verified");
    if (htmlOutcome.status !== "verified") return;
    expect(htmlOutcome.artifact.downloadBlob.type).toBe("application/octet-stream");
    expect(htmlOutcome.artifact.previewBlob).toBeNull();
  });

  it("rejects tampered bytes and aborts cleanly on cancel or mid-transfer permission loss", async () => {
    const payload = new TextEncoder().encode("0123456789abcdefghij");
    const badHashFile = await makeDelivery(payload, { sha256: "f".repeat(64) });
    const failed = await retrieveWebDelivery({
      threadId: MAIN_THREAD,
      taskId: TASK_ID,
      file: badHashFile,
      signal: new AbortController().signal,
      checkPermission: () => true,
      read: makeChunkReader(payload, 10).read,
    });
    expect(failed).toEqual({ status: "failed" });

    // Revoking permission between chunks stops transfer with no verified artifact.
    const validFile = await makeDelivery(payload);
    let allowed = true;
    let calls = 0;
    const revoked = await retrieveWebDelivery({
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
    });
    expect(revoked).toEqual({ status: "aborted" });
    expect(calls).toBe(1);

    // Explicit abort stops further reads immediately.
    const controller = new AbortController();
    let abortCalls = 0;
    const aborted = await retrieveWebDelivery({
      threadId: MAIN_THREAD,
      taskId: TASK_ID,
      file: validFile,
      signal: controller.signal,
      checkPermission: () => true,
      read: async (request) => {
        abortCalls += 1;
        controller.abort();
        return makeChunkReader(payload, 10).read(request);
      },
    });
    expect(aborted).toEqual({ status: "aborted" });
    expect(abortCalls).toBe(1);
  });

  it("triggers attachment downloads with sanitized names and revokes object URLs on cleanup", () => {
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    using _create = vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const next = `blob:delivery-${createdUrls.length + 1}`;
      createdUrls.push(next);
      return next;
    });
    using _revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
      revokedUrls.push(url);
    });

    const clicked: Array<{ href: string; download: string; rel: string }> = [];
    const fakeAnchor = {
      href: "",
      download: "",
      rel: "",
      click() {
        clicked.push({ href: this.href, download: this.download, rel: this.rel });
      },
    };
    const fakeDoc = {
      createElement: () => fakeAnchor,
    } as unknown as Document;

    const cleanups = new Set<() => void>();
    const ok = triggerWebAttachmentDownload({
      blob: new Blob(["ok"], { type: "application/octet-stream" }),
      fileName: "../build/output.apk",
      doc: fakeDoc,
      registerCleanup: (cleanup) => {
        cleanups.add(cleanup);
        return () => cleanups.delete(cleanup);
      },
    });

    expect(ok).toBe(true);
    expect(clicked).toEqual([
      { href: "blob:delivery-1", download: "output.apk", rel: "noopener noreferrer" },
    ]);
    for (const cleanup of cleanups) cleanup();
    expect(revokedUrls).toEqual(["blob:delivery-1"]);
    expect(cleanups.size).toBe(0);
  });

  it("executes direct member downloads with ticket renewal and never falls back to host relay on failure", async () => {
    const payload = new TextEncoder().encode("direct-web-1|direct-web-2|direct-web-3");
    const file = await makeDelivery(payload, { name: "diagram.png", mimeType: "image/png" });
    const directRoute: DeliveryRoute = {
      kind: "direct",
      hostEnvironmentId: ENV_A,
      memberEnvironmentId: ENV_B,
      machineId: MACHINE_ID,
      canSaveHostCopy: true,
    };
    const fetchSpy =
      vi.fn<
        (
          envId: EnvironmentId,
          input: PavraFetchDelivery,
          signal: AbortSignal,
        ) => Promise<PavraDeliveryChunk>
      >();
    const memberEnvIds: EnvironmentId[] = [];
    const authEnvIds: EnvironmentId[] = [];
    let clockMs = 5_000_000;
    let authCount = 0;

    const ok = await executeWebDeliveryTransfer({
      threadRef: scopeThreadRef(ENV_A, MAIN_THREAD),
      taskId: TASK_ID,
      file,
      mode: "direct",
      route: directRoute,
      signal: new AbortController().signal,
      checkContext: () => true,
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
            clockMs += PAVRA_DELIVERY_TICKET_LIFETIME_MS - 10_000;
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
    expect(memberEnvIds).toEqual([ENV_B, ENV_B, ENV_B, ENV_B]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(new Uint8Array(await ok.artifact.downloadBlob.arrayBuffer())).toEqual(payload);

    // Reopening the panel and requesting a copy must still require a live member read.
    const refuse = vi.fn(async () => {
      throw new Error("denied");
    });
    for (const mode of ["direct", "host-copy"] as const) {
      const failedDirect = await executeWebDeliveryTransfer({
        threadRef: scopeThreadRef(ENV_A, MAIN_THREAD),
        taskId: TASK_ID,
        file,
        mode,
        route: directRoute,
        signal: new AbortController().signal,
        checkContext: () => true,
        now: () => clockMs,
        commands: {
          authorize: async (_, input) => ({
            scope: "5".repeat(64),
            machineId: MACHINE_ID,
            taskId: input.taskId,
            deliveryId: input.deliveryId,
            sha256: file.sha256,
            expiresAt: clockMs + PAVRA_DELIVERY_TICKET_LIFETIME_MS,
            signature: "6".repeat(64),
          }),
          readMember: refuse,
          fetchDelivery: fetchSpy,
        },
      });
      expect(failedDirect).toEqual({ status: "failed" });
      expect(fetchSpy).not.toHaveBeenCalled();
    }
    expect(refuse).toHaveBeenCalledTimes(2);
  });

  it("enforces no default host caching, explicit saveCopy:true, denied blocking, and environment-switch abort", async () => {
    const payload = new TextEncoder().encode("offline-relay-bytes");
    const file = await makeDelivery(payload, { name: "notes.txt", mimeType: "text/plain" });
    const relayRoute: DeliveryRoute = {
      kind: "relay-choice",
      reason: "member-offline",
      hostEnvironmentId: ENV_A,
      memberEnvironmentId: ENV_B,
      machineId: MACHINE_ID,
      canSaveHostCopy: true,
    };
    const deniedRoute: DeliveryRoute = {
      kind: "denied",
      reason: "member-permission",
      hostEnvironmentId: ENV_A,
      memberEnvironmentId: ENV_B,
      machineId: MACHINE_ID,
      canSaveHostCopy: false,
    };

    const relayRequests: PavraFetchDelivery[] = [];
    const authorizeSpy = vi.fn();
    const readMemberSpy = vi.fn();
    const fetchRelay = async (
      _envId: EnvironmentId,
      input: PavraFetchDelivery,
    ): Promise<PavraDeliveryChunk> => {
      relayRequests.push(input);
      return {
        threadId: input.threadId,
        taskId: input.taskId,
        deliveryId: input.deliveryId,
        offset: input.offset,
        data: Base64.encode(payload),
      };
    };

    const relayed = await executeWebDeliveryTransfer({
      threadRef: scopeThreadRef(ENV_A, MAIN_THREAD),
      taskId: TASK_ID,
      file,
      mode: "relay",
      route: relayRoute,
      signal: new AbortController().signal,
      checkContext: () => true,
      commands: {
        authorize: authorizeSpy,
        readMember: readMemberSpy,
        fetchDelivery: fetchRelay,
      },
    });
    expect(relayed.status).toBe("verified");
    expect(relayRequests).toHaveLength(1);
    expect(Object.hasOwn(relayRequests[0]!, "saveCopy")).toBe(false);

    const savedCopy = await executeWebDeliveryTransfer({
      threadRef: scopeThreadRef(ENV_A, MAIN_THREAD),
      taskId: TASK_ID,
      file,
      mode: "host-copy",
      route: relayRoute,
      signal: new AbortController().signal,
      checkContext: () => true,
      commands: {
        authorize: authorizeSpy,
        readMember: readMemberSpy,
        fetchDelivery: fetchRelay,
      },
    });
    expect(savedCopy.status).toBe("verified");
    expect(relayRequests[1]).toEqual({
      threadId: MAIN_THREAD,
      taskId: TASK_ID,
      deliveryId: file.id,
      offset: 0,
      saveCopy: true,
    });

    // Denied route blocks both relay and host-copy without issuing any RPC.
    const blockedCopy = await executeWebDeliveryTransfer({
      threadRef: scopeThreadRef(ENV_A, MAIN_THREAD),
      taskId: TASK_ID,
      file,
      mode: "host-copy",
      route: deniedRoute,
      signal: new AbortController().signal,
      checkContext: () => true,
      commands: {
        authorize: authorizeSpy,
        readMember: readMemberSpy,
        fetchDelivery: fetchRelay,
      },
    });
    expect(blockedCopy).toEqual({ status: "aborted" });
    expect(relayRequests).toHaveLength(2);
    expect(authorizeSpy).not.toHaveBeenCalled();
    expect(readMemberSpy).not.toHaveBeenCalled();

    // Switching environment/chat mid-transfer aborts cleanly.
    let sameEnvironment = true;
    const switched = await executeWebDeliveryTransfer({
      threadRef: scopeThreadRef(ENV_A, MAIN_THREAD),
      taskId: TASK_ID,
      file,
      mode: "relay",
      route: relayRoute,
      signal: new AbortController().signal,
      checkContext: () => sameEnvironment,
      commands: {
        authorize: authorizeSpy,
        readMember: readMemberSpy,
        fetchDelivery: async (_envId, input) => {
          sameEnvironment = false;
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
  });
});
