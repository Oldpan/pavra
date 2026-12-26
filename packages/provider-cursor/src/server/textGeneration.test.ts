import type { RunResult } from "@cursor/sdk";
import { TextGenerationError } from "@t3tools/contracts/git";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { CursorSettings } from "../settings.ts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { createModelSelection } from "@t3tools/shared/model";
import { beforeEach, vi } from "vite-plus/test";

import { makeCursorTextGeneration } from "./textGeneration.ts";
import * as CursorSdk from "./CursorSdk.ts";

const cursorSdkMock = vi.hoisted(() => ({
  create: vi.fn<(options: unknown) => Promise<unknown>>(),
  send: vi.fn<(prompt: string) => Promise<unknown>>(),
  close: vi.fn(),
  cancel: vi.fn(async () => {}),
  storeOpen: vi.fn<(options: unknown) => Promise<unknown>>(),
  storeDispose: vi.fn(async () => {}),
  prompt: vi.fn<(prompt: string, options: unknown) => Promise<RunResult>>(async () => ({
    id: "run-cursor-text-generation-test",
    status: "finished",
    result:
      '{"subject":"Add generated commit message","body":"- verify cursor sdk text generation"}',
  })),
}));

vi.mock("./sdk.ts", () => ({
  loadCursorSdk: () => ({
    Agent: { create: cursorSdkMock.create },
    createAgentPlatform: vi.fn(),
  }),
  loadCursorSqlite: () => ({ SqliteLocalAgentStore: { open: cursorSdkMock.storeOpen } }),
}));

let hasCustomPolicy = false;
const layerFs = FileSystem.layerNoop({
  exists: () => Effect.succeed(hasCustomPolicy),
  makeTempDirectoryScoped: () => Effect.succeed("/isolated-text-generation"),
});
const layerTest = CursorSdk.layer.pipe(Layer.provideMerge(Layer.merge(layerFs, Path.layer)));

const decodeCursorSettings = Schema.decodeSync(CursorSettings);
const cursorSettings = decodeCursorSettings({ enabled: true });

beforeEach(() => {
  hasCustomPolicy = false;
  cursorSdkMock.create.mockReset();
  cursorSdkMock.send.mockReset();
  cursorSdkMock.create.mockImplementation(async (options) => {
    cursorSdkMock.send.mockImplementation(async (prompt) => {
      const run = {
        status: "running",
        cancel: cursorSdkMock.cancel,
        wait: async () => {
          const result = await cursorSdkMock.prompt(prompt, options);
          run.status = result.status;
          return result;
        },
      };
      return run;
    });
    return {
      close: cursorSdkMock.close,
      [Symbol.asyncDispose]: async () => {
        cursorSdkMock.close();
      },
      send: cursorSdkMock.send,
    };
  });
  cursorSdkMock.close.mockClear();
  cursorSdkMock.cancel.mockClear();
  cursorSdkMock.storeDispose.mockClear();
  cursorSdkMock.storeOpen.mockReset();
  cursorSdkMock.storeOpen.mockResolvedValue({ dispose: cursorSdkMock.storeDispose });
  cursorSdkMock.prompt.mockReset();
  cursorSdkMock.prompt.mockResolvedValue({
    id: "run-cursor-text-generation-test",
    status: "finished",
    result:
      '{"subject":"Add generated commit message","body":"- verify cursor sdk text generation"}',
  });
});

describe("CursorTextGeneration", () => {
  it.effect("keeps private digests on the selected model with no tools or unsandboxed retry", () =>
    Effect.gen(function* () {
      const generation = yield* makeCursorTextGeneration(cursorSettings, {
        CURSOR_API_KEY: "test",
      });
      const input = {
        cwd: "/private-folder",
        prompt: "summarize this test fixture",
        modelSelection: createModelSelection(ProviderInstanceId.make("cursor"), "grok-build"),
      };
      const digest = {
        entries: [
          {
            index: 0,
            note: "Prefers trains",
            headline: "Route",
            update: "Shortlist",
            idea: "Check times",
            reason: "Confirm departure",
          },
        ],
      };
      cursorSdkMock.prompt.mockResolvedValueOnce({
        id: "digest",
        status: "finished",
        result: JSON.stringify(digest),
      });
      expect(yield* generation.generateAssistantDigest!(input)).toEqual(digest);
      expect(cursorSdkMock.create.mock.calls[0]?.[0]).toMatchObject({
        model: { id: "grok-build" },
        tools: [],
        local: {
          cwd: "/isolated-text-generation",
          settingSources: [],
          sandboxOptions: { enabled: true },
          enableAgentRetries: false,
          store: { persistRunEvents: false },
        },
      });
      cursorSdkMock.create.mockRejectedValueOnce(new Error("sandboxing is not supported"));
      expect(yield* Effect.isFailure(generation.generateAssistantDigest!(input))).toBe(true);
      expect(cursorSdkMock.create).toHaveBeenCalledTimes(2);
      expect(cursorSdkMock.prompt).toHaveBeenCalledOnce();
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("resolves the browser credential for every request after an account change", () =>
    Effect.gen(function* () {
      let apiKey = "first-browser-key";
      const generation = yield* makeCursorTextGeneration(
        cursorSettings,
        {},
        Effect.sync(() => apiKey),
      );
      const input = {
        cwd: process.cwd(),
        branch: "feature/cursor",
        stagedSummary: "M file.ts",
        stagedPatch: "diff",
        modelSelection: createModelSelection(ProviderInstanceId.make("cursor"), "auto"),
      };
      yield* generation.generateCommitMessage(input);
      expect(cursorSdkMock.create).toHaveBeenLastCalledWith(
        expect.objectContaining({ apiKey: "first-browser-key" }),
      );
      apiKey = "second-browser-key";
      yield* generation.generateCommitMessage(input);
      expect(cursorSdkMock.create).toHaveBeenLastCalledWith(
        expect.objectContaining({ apiKey: "second-browser-key" }),
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("recovers invalid output after the SDK cannot sandbox", () =>
    Effect.gen(function* () {
      // The SDK checks sandbox support lazily, so create succeeds and send rejects.
      cursorSdkMock.create.mockImplementationOnce(async () => ({
        close: cursorSdkMock.close,
        [Symbol.asyncDispose]: async () => {
          cursorSdkMock.close();
        },
        send: async () => {
          throw new Error(
            "Local SDK sandboxing was requested, but sandboxing is not supported in this environment. Disable local.sandboxOptions.enabled or remove ~/.cursor/sandbox.json to run without sandboxing.",
          );
        },
      }));
      cursorSdkMock.prompt.mockResolvedValueOnce({
        id: "invalid-output-after-sandbox-fallback",
        status: "finished",
        result: "Not JSON",
      });
      const textGeneration = yield* makeCursorTextGeneration(cursorSettings, {
        CURSOR_API_KEY: "test-cursor-key",
      });

      const generated = yield* textGeneration.generateCommitMessage({
        cwd: process.cwd(),
        branch: "feature/cursor-text-generation",
        stagedSummary: "M apps/server/src/textGeneration/CursorTextGeneration.ts",
        stagedPatch: "diff --git a/apps/server/src/textGeneration/CursorTextGeneration.ts",
        modelSelection: createModelSelection(ProviderInstanceId.make("cursor"), "composer-2"),
      });

      expect(generated.subject).toBe("Add generated commit message");
      expect(cursorSdkMock.create).toHaveBeenCalledTimes(3);
      for (const [options] of cursorSdkMock.create.mock.calls) {
        expect(options).toMatchObject({ mode: "agent", tools: [] });
      }
      expect(cursorSdkMock.prompt).toHaveBeenCalledTimes(2);
      expect(cursorSdkMock.close).toHaveBeenCalledTimes(3);
      expect(cursorSdkMock.create.mock.calls[0]?.[0]).toMatchObject({
        local: { sandboxOptions: { enabled: true } },
      });
      expect(cursorSdkMock.create.mock.calls[1]?.[0]).toMatchObject({
        local: {
          cwd: "/isolated-text-generation",
          store: { dispose: cursorSdkMock.storeDispose },
          autoReview: false,
          sandboxOptions: { enabled: false },
          settingSources: [],
          enableAgentRetries: true,
        },
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("accepts json objects with extra assistant text around them", () =>
    Effect.gen(function* () {
      cursorSdkMock.prompt.mockResolvedValueOnce({
        id: "run-cursor-text-generation-test",
        status: "finished",
        result:
          'Sure, here is the JSON:\n```json\n{\n  "subject": "Update README dummy comment with attribution and date",\n  "body": ""\n}\n```\nDone.',
      });
      const textGeneration = yield* makeCursorTextGeneration(cursorSettings, {
        CURSOR_API_KEY: "test-cursor-key",
      });

      const generated = yield* textGeneration.generateCommitMessage({
        cwd: process.cwd(),
        branch: "feature/cursor-noisy-json",
        stagedSummary: "M README.md",
        stagedPatch: "diff --git a/README.md b/README.md",
        modelSelection: {
          instanceId: ProviderInstanceId.make("cursor"),
          model: "composer-2",
        },
      });

      expect(generated.subject).toBe("Update README dummy comment with attribution and date");
      expect(generated.body).toBe("");
      expect(cursorSdkMock.prompt).toHaveBeenCalledOnce();
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([{ name: "invalid JSON", result: "Add a generated commit message" }])(
    "retries $name with a fresh agent before returning a commit message",
    ({ result }) =>
      Effect.gen(function* () {
        cursorSdkMock.prompt
          .mockResolvedValueOnce({ id: "invalid-output", status: "finished", result })
          .mockImplementationOnce(async () => {
            expect(cursorSdkMock.close).toHaveBeenCalledOnce();
            return {
              id: "valid-output",
              status: "finished",
              result: '{"subject":"Add generated commit message","body":""}',
            };
          });
        const generation = yield* makeCursorTextGeneration(cursorSettings, {
          CURSOR_API_KEY: "test-cursor-key",
        });
        const generated = yield* generation.generateCommitMessage({
          cwd: process.cwd(),
          branch: "feature/cursor",
          stagedSummary: "M file.ts",
          stagedPatch: "diff",
          modelSelection: createModelSelection(ProviderInstanceId.make("cursor"), "auto"),
        });

        expect(generated).toEqual({
          subject: "Add generated commit message",
          body: "",
        });
        expect(cursorSdkMock.create).toHaveBeenCalledTimes(2);
        expect(cursorSdkMock.close).toHaveBeenCalledTimes(2);
        expect(cursorSdkMock.storeDispose).toHaveBeenCalledOnce();
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    {
      status: "error",
      error: { message: "Raw Cursor usage text", code: "PRO_USER_USAGE_LIMIT" },
      detail:
        "Grok Build usage limit reached. Try again later or choose another text-generation provider.",
    },
    {
      status: "error",
      error: { message: "Raw Cursor backend text", code: "internal" },
      detail: "Cursor SDK request finished with an error.",
    },
    { status: "cancelled", error: undefined, detail: "Cursor SDK request was cancelled." },
    { status: "finished", error: undefined, detail: "Cursor SDK returned empty output." },
  ] as const)(
    "does not retry an unsuccessful or empty $status Cursor SDK run ($error.code)",
    ({ status, error, detail }) =>
      Effect.gen(function* () {
        const promptResult = {
          id: "run-cursor-partial-title-test",
          status,
          result: status === "finished" ? "   " : '{"title":"Partial title from a failed run."}',
          ...(error ? { error } : {}),
        } satisfies RunResult;
        cursorSdkMock.prompt.mockResolvedValueOnce(promptResult);
        const generation = yield* makeCursorTextGeneration(cursorSettings, {
          CURSOR_API_KEY: "test-cursor-key",
        });
        const failure = yield* Effect.flip(
          generation.generateThreadTitle({
            cwd: process.cwd(),
            message: "Fix the reconnect spinner after a resumed session.",
            modelSelection: {
              instanceId: ProviderInstanceId.make("cursor"),
              model: "composer-2",
            },
          }),
        );
        expect(failure).toBeInstanceOf(TextGenerationError);
        expect(failure.operation).toBe("generateThreadTitle");
        expect(failure.detail).toBe(detail);
        expect(failure.message).not.toContain("Raw Cursor");
        expect(failure.cause).toBe(error);
        expect(cursorSdkMock.close).toHaveBeenCalledOnce();
        expect(cursorSdkMock.prompt).toHaveBeenCalledOnce();
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("fails closed when ambient sandbox policy can expand write access", () =>
    Effect.gen(function* () {
      hasCustomPolicy = true;
      const generation = yield* makeCursorTextGeneration(cursorSettings, { CURSOR_API_KEY: "key" });
      const failure = yield* Effect.flip(
        generation.generateThreadTitle({
          cwd: "/real-workspace",
          message: "Title",
          modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "composer-2" },
        }),
      );
      expect(failure.detail).toContain("custom ~/.cursor/sandbox.json");
      expect(cursorSdkMock.prompt).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("delegates to sdkRunner.textGenerate without loading the in-process SDK", () =>
    Effect.gen(function* () {
      const textGenerate = vi.fn(() =>
        Effect.succeed({
          id: "run-worker-title",
          status: "finished",
          result: JSON.stringify({ title: "Worker title" }),
        } satisfies RunResult),
      );
      const generation = yield* makeCursorTextGeneration(
        cursorSettings,
        { CURSOR_API_KEY: "test-cursor-key" },
        undefined,
        undefined,
        undefined,
        undefined,
        {
          open: () => Effect.die("unused"),
          assertComplete: Effect.void,
          textGenerate,
        },
      );
      const result = yield* generation.generateThreadTitle({
        cwd: process.cwd(),
        message: "Run text generation out of process",
        modelSelection: {
          instanceId: ProviderInstanceId.make("cursor"),
          model: "composer-2",
        },
      });
      expect(result.title).toBe("Worker title");
      expect(textGenerate).toHaveBeenCalledOnce();
      const digest = {
        entries: [{ index: 0, note: "", headline: "", update: "", idea: "", reason: "" }],
      };
      textGenerate.mockReturnValueOnce(
        Effect.succeed({ id: "digest", status: "finished", result: JSON.stringify(digest) }),
      );
      expect(
        yield* generation.generateAssistantDigest!({
          cwd: "/private",
          prompt: "test",
          modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "grok-build" },
        }),
      ).toEqual(digest);
      expect(textGenerate).toHaveBeenLastCalledWith(
        expect.objectContaining({
          requireSandbox: true,
          model: { id: "grok-build" },
        }),
      );
      expect(cursorSdkMock.create).not.toHaveBeenCalled();
      expect(cursorSdkMock.storeOpen).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "isolates generateFamilyReply with mandatory sandbox, zero retries, and custom sandbox.json rejection",
    () =>
      Effect.gen(function* () {
        const generation = yield* makeCursorTextGeneration(cursorSettings, {
          CURSOR_API_KEY: "test",
        });
        const input = {
          cwd: "/private-folder",
          prompt: "Reply to family",
          modelSelection: createModelSelection(ProviderInstanceId.make("cursor"), "grok-build"),
        };
        cursorSdkMock.prompt.mockResolvedValueOnce({
          id: "family-ok",
          status: "finished",
          result: JSON.stringify({ reply: "Safe answer" }),
        });
        expect(yield* generation.generateFamilyReply!(input)).toEqual({ reply: "Safe answer" });
        expect(cursorSdkMock.create.mock.calls[0]?.[0]).toMatchObject({
          model: { id: "grok-build" },
          tools: [],
          local: {
            cwd: "/isolated-text-generation",
            settingSources: [],
            sandboxOptions: { enabled: true },
            enableAgentRetries: false,
            store: { persistRunEvents: false },
          },
        });
        // Rejects unsandboxed fallback.
        cursorSdkMock.create.mockRejectedValueOnce(new Error("sandboxing is not supported"));
        expect(yield* Effect.isFailure(generation.generateFamilyReply!(input))).toBe(true);
        // Zero schema retry (times: 0).
        cursorSdkMock.prompt.mockResolvedValueOnce({
          id: "family-bad-json",
          status: "finished",
          result: "not valid json",
        });
        expect(yield* Effect.isFailure(generation.generateFamilyReply!(input))).toBe(true);
        expect(cursorSdkMock.prompt).toHaveBeenCalledTimes(2);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("fails closed for generateFamilyReply when ~/.cursor/sandbox.json exists", () =>
    Effect.gen(function* () {
      const generation = yield* makeCursorTextGeneration(cursorSettings, {
        CURSOR_API_KEY: "test",
      });
      const error = yield* Effect.flip(
        generation.generateFamilyReply!({
          cwd: "/private-folder",
          prompt: "Reply to family",
          modelSelection: createModelSelection(ProviderInstanceId.make("cursor"), "grok-build"),
        }),
      );
      expect(error.detail).toContain("sandbox.json");
      expect(cursorSdkMock.create).not.toHaveBeenCalled();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerTest,
          Layer.succeed(
            FileSystem.FileSystem,
            FileSystem.makeNoop({
              exists: (p) => Effect.succeed(p.endsWith("/.cursor/sandbox.json")),
              makeTempDirectoryScoped: () => Effect.succeed("/isolated-text-generation"),
            }),
          ),
        ),
      ),
    ),
  );
});
