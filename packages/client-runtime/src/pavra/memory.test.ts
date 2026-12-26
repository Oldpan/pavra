import { describe, expect, it } from "vite-plus/test";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { pavraMemoryCopy } from "@t3tools/shared/pavra/memoryCopy";
import {
  buildRetrievalDraft,
  evidenceToPavraSource,
  isPavraMemorySupported,
  memoryActorLabel,
  memoryClaimKindLabel,
  memoryDreamOutcomeLabel,
  memoryForgetLocationLabel,
  toggleForgetTargetId,
  toRetrievalConfigInput,
} from "./memory.ts";

describe("client-runtime pavra memory helpers", () => {
  const copy = pavraMemoryCopy();

  it("gates pavraMemory capability strictly on coordinator/standalone hosts", () => {
    expect(isPavraMemorySupported({ pavraMemory: true })).toBe(true);
    expect(isPavraMemorySupported({})).toBe(false);
    expect(
      isPavraMemorySupported({
        pavraMemory: true,
        pavraNode: { role: "member", id: "a".repeat(64), name: "Mac" },
      }),
    ).toBe(false);
  });

  it("maps actor, claim kind, dream outcome, and forget location labels cleanly", () => {
    expect(memoryActorLabel("dreaming", copy)).toBe(copy.actorDreaming);
    expect(memoryActorLabel("rollback", copy)).toBe(copy.actorRollback);
    expect(memoryClaimKindLabel("correction", copy)).toBe(copy.kindCorrection);
    expect(memoryDreamOutcomeLabel("conflict_queued", copy)).toBe(copy.outcomeConflictQueued);
    expect(memoryForgetLocationLabel("memory_line", copy)).toBe(copy.locationMemoryLine);
  });

  it("converts message and task evidence handles to PavraSource", () => {
    const tid = ThreadId.make("pavra-assistant-11111111-1111-4111-8111-111111111111");
    expect(
      evidenceToPavraSource({
        sourceKind: "message",
        threadId: tid,
        messageId: "msg-1",
        observedAt: "2026-12-25T00:00:00.000Z",
      }),
    ).toEqual({ kind: "message", threadId: tid, messageId: "msg-1" });
    expect(
      evidenceToPavraSource({
        sourceKind: "task",
        taskId: "b".repeat(64),
        observedAt: "2026-12-25T00:00:00.000Z",
      }),
    ).toEqual({ kind: "task", taskId: "b".repeat(64) });
    expect(
      evidenceToPavraSource({
        sourceKind: "memory",
        observedAt: "2026-12-25T00:00:00.000Z",
      }),
    ).toBeNull();
  });

  it("toggles forget target selections and preserves write-only API key semantics", () => {
    expect(toggleForgetTargetId(["a", "b"], "a")).toEqual(["b"]);
    expect(toggleForgetTargetId(["b"], "a")).toEqual(["b", "a"]);

    const draft = buildRetrievalDraft({
      embedding: {
        enabled: true,
        baseUrl: "http://127.0.0.1:8080/v1",
        model: "bge-m3",
        hasApiKey: true,
      },
      rerank: {
        enabled: false,
        baseUrl: "",
        model: "",
        hasApiKey: false,
      },
      activeMode: "hybrid",
      degradedToLexical: false,
    });
    expect(draft.embedding.apiKey).toBe("");
    expect(toRetrievalConfigInput(draft)).toEqual({
      embedding: {
        enabled: true,
        baseUrl: "http://127.0.0.1:8080/v1",
        model: "bge-m3",
      },
      rerank: {
        enabled: false,
        baseUrl: "",
        model: "",
      },
    });
    expect(
      toRetrievalConfigInput({
        ...draft,
        embedding: { ...draft.embedding, clearApiKey: true },
      }).embedding.clearApiKey,
    ).toBe(true);
  });
});
