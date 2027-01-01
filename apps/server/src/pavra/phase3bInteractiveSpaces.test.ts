// oxlint-disable effecttsgo/node-builtin-import -- Isolated filesystem & service tests for Phase 3B Interactive Live Spaces.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, describe } from "@effect/vitest";
import {
  IsoDateTime,
  MessageId,
  ProjectId,
  ThreadId,
  type CommandId,
} from "@t3tools/contracts/baseSchemas";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import type { PavraSpaceHostContext } from "@t3tools/contracts/pavraSpace";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  buildSandboxedSpaceDocument,
  extractPavraAppBlock,
  PAVRA_SPACE_BRIDGE_PROTOCOL,
  PAVRA_SPACE_STRICT_CSP,
  parseSpaceBridgeRequest,
  sanitizeInteractiveSpaceHtml,
} from "@t3tools/shared/pavra/interactiveSpace";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../config.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { isPavraToolDeniedForScope, PAVRA_SPACE_TOOL_NAME } from "../mcp/pavraPolicy.ts";
import { assistantHome, sideChatHome, sideChatProjectId, type Binding } from "./assistantHome.ts";
import {
  assistantWorkspaceStore,
  sideChatThreadId,
  type StoredWorkspace,
} from "./assistantWorkspace.ts";
import { editorId, pageFile } from "./journalStore.ts";
import { buildForgetPlan, executeForgetSweep } from "./memoryForget.ts";
import { applyPauseTransition, memoryStatePaths, memoryVersionStore } from "./memoryVersioning.ts";
import { readNetwork } from "./network.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import { PavraBackgroundRunner } from "./PavraBackgroundRunner.ts";
import { PavraJournalService } from "./PavraJournalService.ts";
import * as PavraSpaceService from "./PavraSpaceService.ts";
import { spaceAppsPaths, spaceAppsStore } from "./spaceAppsStore.ts";
import {
  spaceProposalsPaths,
  spaceProposalsStore,
  STALE_SPACE_PROPOSAL_BUILDING_MS,
} from "./spaceProposalsStore.ts";
import { spaceStatePaths, spaceStateStore } from "./spaceStateStore.ts";
import { taskKey, taskLedger } from "./taskLedger.ts";
import { assistantTurnContext } from "./turnContext.ts";

const ISO_1 = "2026-12-26T10:00:00.000Z" as IsoDateTime;
const ISO_2 = "2026-12-26T10:01:00.000Z" as IsoDateTime;
const ISO_3 = "2026-12-26T10:02:00.000Z" as IsoDateTime;
const ISO_STALE = "2026-12-26T10:05:00.000Z" as IsoDateTime;

const SPACE_1 = "11111111-1111-4111-8111-111111111111";
const GOAL_1 = "22222222-2222-4222-8222-222222222222";
const GOAL_2 = "33333333-3333-4333-8333-333333333333";
const GOAL_ARCHIVED = "44444444-4444-4444-8444-444444444444";
const SIDE_UUID_ACTIVE = "55555555-5555-4555-8555-555555555555";
const SIDE_UUID_ARCHIVED = "66666666-6666-4666-8666-666666666666";

async function makeTempStateDir(): Promise<string> {
  return NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-phase3b-"));
}

const MEMBER_HOST_ID = "b".repeat(64);

async function setupCoordinatorBinding(stateDir: string) {
  const secretsDir = NodePath.join(stateDir, "secrets");
  await NodeFSP.mkdir(secretsDir, { recursive: true, mode: 0o700 });
  const networkFile = {
    version: 1 as const,
    role: "coordinator" as const,
    name: "SparkHost",
    relayUrl: "wss://relay.example.com",
    secretKey: "11".repeat(32),
    registrationKey: "22".repeat(32),
    projects: [],
    members: [],
  };
  await NodeFSP.writeFile(
    NodePath.join(secretsDir, "pavra-network.json"),
    JSON.stringify(networkFile),
    { mode: 0o600 },
  );
  const parsedNetwork = await readNetwork(stateDir);
  if (!parsedNetwork) throw new Error("Failed to read test coordinator network");
  const network = {
    ...parsedNetwork,
    members: [{ id: MEMBER_HOST_ID, name: "MacBook", publicKey: "33".repeat(32), projects: [] }],
  };
  const home = assistantHome(stateDir, "personal");
  const rawBinding = await home.initialize();
  const binding: Binding = await home.storeBinding({ ...rawBinding, launched: true });
  return { binding, secretsDir, network };
}

function makeSpaceContext(spaceId = SPACE_1): PavraSpaceHostContext {
  return {
    space: { id: spaceId, title: "Habit Tracker", kind: "interactive", version: 1 },
    goals: [{ id: GOAL_1, title: "Run 5k", completed: false, progress: "onTrack" }],
    tasks: [],
  };
}

describe("Phase 3B Interactive Live Spaces", () => {
  describe("1. Dual-mode sidecar storage, 0o600/O_NOFOLLOW & v2.18.1 rollback safety", () => {
    it("stores space-apps, space-state, and space-proposals with 0o600, rejects symlinks and excess properties, and keeps pages/workspace free of excess properties", async () => {
      const stateDir = await makeTempStateDir();
      try {
        const { binding } = await setupCoordinatorBinding(stateDir);
        const wsStore = assistantWorkspaceStore(stateDir);
        const initialWs = await wsStore.read(binding);
        const space = { id: SPACE_1, title: "Budget App", projectId: null, updatedAt: ISO_1 };
        const nextWs: StoredWorkspace = {
          ...initialWs,
          revision: initialWs.revision + 1,
          spaces: [space],
        };
        await wsStore.write(binding, nextWs);

        // Write a v2.18.1 markdown page and interactive sidecars
        const pFile = pageFile(stateDir, binding, space);
        await pFile.write({
          version: 1,
          bindingId: binding.id,
          sequence: 1,
          spaceId: SPACE_1,
          generation: 0,
          lastResponse: null,
          proposal: null,
          versions: [
            {
              version: 1,
              content: "# Markdown v1\n- [ ] Check",
              updatedAt: ISO_1,
              restoredFrom: null,
            },
          ],
        });

        const apps = spaceAppsStore(stateDir);
        const st = spaceStateStore(stateDir);
        const props = spaceProposalsStore(stateDir);

        await apps.publishApp(binding.id, SPACE_1, 0, {
          html: "<div>Hello interactive</div>",
          summary: "Initial version",
          updatedAt: ISO_1,
        });
        await st.setState(binding.id, SPACE_1, { count: 1, items: ["a"] }, ISO_1);
        await props.propose(binding.id, {
          requestId: "req-1",
          originThreadId: binding.threadId,
          title: "Meal Planner",
          description: "Interactive weekly meal planner",
          kind: "interactive",
          planPrompt: "Create a weekly meal planner.",
          nowIso: ISO_1,
        });

        // Verify zero excess properties in pages/*.json and workspace.json (v2.18.1 rollback safe)
        const savedPage = await pFile.read();
        expect(Object.keys(savedPage).sort()).toEqual([
          "bindingId",
          "generation",
          "lastResponse",
          "proposal",
          "sequence",
          "spaceId",
          "version",
          "versions",
        ]);
        const savedWs = await wsStore.read(binding);
        expect(Object.keys(savedWs.spaces[0]!).sort()).toEqual([
          "id",
          "projectId",
          "title",
          "updatedAt",
        ]);

        // Verify 0o600 permissions on all three sidecars
        const appFile = spaceAppsPaths(stateDir, binding.id).file;
        const stateFile = spaceStatePaths(stateDir, binding.id, SPACE_1).file;
        const propFile = spaceProposalsPaths(stateDir, binding.id).file;
        for (const f of [appFile, stateFile, propFile]) {
          const stat = await NodeFSP.stat(f);
          expect(stat.mode & 0o777).toBe(0o600);
        }

        // Fail closed on excess properties (onExcessProperty: "error")
        const rawApps = JSON.parse(await NodeFSP.readFile(appFile, "utf8")) as Record<
          string,
          unknown
        >;
        await NodeFSP.writeFile(appFile, JSON.stringify({ ...rawApps, rogue: true }), {
          mode: 0o600,
        });
        await expect(apps.read(binding.id)).rejects.toThrow();
        await NodeFSP.writeFile(appFile, JSON.stringify(rawApps), { mode: 0o600 });

        const rawState = JSON.parse(await NodeFSP.readFile(stateFile, "utf8")) as Record<
          string,
          unknown
        >;
        await NodeFSP.writeFile(stateFile, JSON.stringify({ ...rawState, rogue: true }), {
          mode: 0o600,
        });
        await expect(st.readState(binding.id, SPACE_1)).rejects.toThrow();
        await NodeFSP.writeFile(stateFile, JSON.stringify(rawState), { mode: 0o600 });

        const rawProps = JSON.parse(await NodeFSP.readFile(propFile, "utf8")) as Record<
          string,
          unknown
        >;
        await NodeFSP.writeFile(propFile, JSON.stringify({ ...rawProps, rogue: true }), {
          mode: 0o600,
        });
        await expect(props.read(binding.id)).rejects.toThrow();
        await NodeFSP.writeFile(propFile, JSON.stringify(rawProps), { mode: 0o600 });

        // Reject symlinked sidecar file (O_NOFOLLOW)
        const decoy = NodePath.join(stateDir, "decoy.json");
        await NodeFSP.writeFile(decoy, JSON.stringify(rawProps), { mode: 0o600 });
        await NodeFSP.unlink(propFile);
        await NodeFSP.symlink(decoy, propFile);
        await expect(props.read(binding.id)).rejects.toThrow();

        // Enforce 128 KiB HTML limit, NUL rejection, and <= 10 version cap
        await expect(
          apps.publishApp(binding.id, SPACE_1, 0, {
            html: `<div>${"x".repeat(128 * 1024)}</div>`,
            updatedAt: ISO_2,
          }),
        ).rejects.toThrow();
        await expect(
          apps.publishApp(binding.id, SPACE_1, 0, {
            html: "<div>bad\u0000nul</div>",
            updatedAt: ISO_2,
          }),
        ).rejects.toThrow();
        for (let i = 2; i <= 14; i += 1) {
          await apps.publishApp(binding.id, SPACE_1, 0, {
            html: `<div>Version ${i}</div>`,
            updatedAt: ISO_2,
          });
        }
        const rec = await apps.getSpace(binding.id, SPACE_1, 0);
        expect(rec.versions.length).toBe(10);
        expect(rec.versions[0]?.version).toBe(14);
        expect(rec.versions[9]?.version).toBe(5);
      } finally {
        await NodeFSP.rm(stateDir, { recursive: true, force: true });
      }
    });
  });

  describe("2. buildSandboxedSpaceDocument & bridge protocol security", () => {
    it("injects strict CSP as the very first tag in <head>, strips hostile base/meta tags, escapes </script>/<!--, and enforces per-mount bridgeToken", () => {
      const hostileHtml = `<!doctype html>
<html>
<head>
  <BASE href="https://evil.example/">
  <meta http-equiv="Refresh" content="0;url=https://evil.example/steal">
  <meta content="default-src * 'unsafe-eval'" http-equiv='Content-Security-Policy'>
  <meta name="description" content="harmless">
</head>
<body>
  <div id="app">Hello</div>
</body>
</html>`;

      const sanitized = sanitizeInteractiveSpaceHtml(hostileHtml);
      expect(sanitized.toLowerCase()).not.toContain("<base");
      expect(sanitized.toLowerCase()).not.toContain('http-equiv="refresh"');
      expect(sanitized.toLowerCase()).not.toContain("content-security-policy");
      expect(sanitized).toContain('name="description"');

      const token = "mount-token-abc123";
      const doc = buildSandboxedSpaceDocument({
        html: hostileHtml,
        bridgeToken: token,
        initialContext: {
          space: {
            id: SPACE_1,
            title: "</script><!-- Breakout -->",
            kind: "interactive",
            version: 1,
          },
          goals: [],
          tasks: [],
        },
        initialState: { note: "</script><script>alert(1)</script><!--" },
        themeCssVars: {
          "--background": "#ffffff",
          "--evil": "red; } body { background: url(https://evil.example); }",
          "not-a-var": "#000",
        },
        platform: "web",
      });

      // Strict CSP MUST be the very first tag immediately after <head>
      const expectedHeadStart = `<head><meta http-equiv="Content-Security-Policy" content="${PAVRA_SPACE_STRICT_CSP}">`;
      expect(doc).toContain(expectedHeadStart);
      expect(doc).toContain("connect-src 'none'");
      expect(doc).toContain("default-src 'none'");
      expect(doc).toContain("Object.freeze");
      expect(doc).toContain("writable: false");

      // Hostile tags stripped & inline JSON escaped
      expect(doc.toLowerCase()).not.toContain("<base");
      expect(doc.toLowerCase()).not.toContain("https://evil.example");
      expect(doc).not.toContain("</script><!-- Breakout -->");
      expect(doc).toContain("\\u003c/script\\u003e\\u003c!-- Breakout --\\u003e");
      expect(doc).toContain("--background: #ffffff;");
      expect(doc).not.toContain("--evil");
      expect(doc).not.toContain("not-a-var");

      // Bridge request validation enforces protocol & per-mount bridgeToken
      const valid = parseSpaceBridgeRequest(
        {
          protocol: PAVRA_SPACE_BRIDGE_PROTOCOL,
          bridgeToken: token,
          direction: "toHost",
          requestId: "r1",
          kind: "getState",
        },
        token,
      );
      expect(valid?.kind).toBe("getState");
      expect(
        parseSpaceBridgeRequest(
          {
            protocol: PAVRA_SPACE_BRIDGE_PROTOCOL,
            bridgeToken: "wrong-token",
            direction: "toHost",
            requestId: "r1",
            kind: "getState",
          },
          token,
        ),
      ).toBeNull();
      expect(
        parseSpaceBridgeRequest(
          {
            protocol: "wrong-proto",
            bridgeToken: token,
            direction: "toHost",
            requestId: "r1",
            kind: "getState",
          },
          token,
        ),
      ).toBeNull();
    });
  });

  describe("3. spaceStateStore caps, prototype-pollution, secrets & Forget scrubbing", () => {
    it("enforces 64 KiB, depth 8, 200 keys, rejects prototype pollution and raw secrets, merges patchState cleanly, and scrubs forgotten terms", async () => {
      const stateDir = await makeTempStateDir();
      try {
        const { binding } = await setupCoordinatorBinding(stateDir);
        const st = spaceStateStore(stateDir);

        // Size cap (64 KiB)
        await expect(
          st.setState(binding.id, SPACE_1, { big: "a".repeat(65 * 1024) }, ISO_1),
        ).rejects.toThrow(/64 KiB/u);

        // Nesting depth cap (8 OK, 9 rejected)
        const depth8 = { a: { b: { c: { d: { e: { f: { g: { h: 1 } } } } } } } };
        const depth9 = { a: { b: { c: { d: { e: { f: { g: { h: { i: 1 } } } } } } } } };
        await expect(st.setState(binding.id, SPACE_1, depth8, ISO_1)).resolves.toMatchObject({
          sequence: 1,
        });
        await expect(st.setState(binding.id, SPACE_1, depth9, ISO_1)).rejects.toThrow(/depth/u);

        // Key count cap (200 OK, 201 rejected)
        const ok200: Record<string, number> = {};
        for (let i = 0; i < 200; i += 1) ok200[`k${i}`] = i;
        await expect(st.setState(binding.id, SPACE_1, ok200, ISO_1)).resolves.toMatchObject({
          sequence: 2,
        });
        const bad201 = { ...ok200, k200: 200 };
        await expect(st.setState(binding.id, SPACE_1, bad201, ISO_1)).rejects.toThrow(/key count/u);

        // Prototype pollution keys rejected everywhere
        const protoPayload = JSON.parse('{"__proto__":{"polluted":true}}') as Record<
          string,
          unknown
        >;
        await expect(st.setState(binding.id, SPACE_1, protoPayload, ISO_1)).rejects.toThrow(
          /Forbidden/u,
        );
        await expect(
          st.setState(binding.id, SPACE_1, { nested: { constructor: "bad" } }, ISO_1),
        ).rejects.toThrow(/Forbidden/u);
        await expect(
          st.patchState(binding.id, SPACE_1, { prototype: { x: 1 } }, ISO_1),
        ).rejects.toThrow(/Forbidden/u);
        expect(({} as { polluted?: boolean }).polluted).toBeUndefined();

        // Raw secret tokens rejected (reset state to empty first so key-count cap isn't tripped before secret check)
        await st.setState(binding.id, SPACE_1, {}, ISO_1);
        await expect(
          st.setState(
            binding.id,
            SPACE_1,
            { apiKey: "sk-proj-1234567890abcdef1234567890abcdef" },
            ISO_1,
          ),
        ).rejects.toThrow(/secrets/u);
        await expect(
          st.patchState(
            binding.id,
            SPACE_1,
            {
              pem: "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQ==\n-----END PRIVATE KEY-----",
            },
            ISO_1,
          ),
        ).rejects.toThrow(/secrets/u);

        // Atomic shallow merge patchState with null/undefined key deletion
        await st.setState(binding.id, SPACE_1, { a: 1, b: "keep", c: "dropMe" }, ISO_1);
        const patched = await st.patchState(
          binding.id,
          SPACE_1,
          { a: 2, c: null, d: "added" },
          ISO_2,
        );
        expect(patched.state).toEqual({ a: 2, b: "keep", d: "added" });

        // Forget scrubbing removes keys matching forgotten terms
        await st.setState(
          binding.id,
          SPACE_1,
          { safeNote: "Weekly running plan", secretCode: "Project Hyperion launch" },
          ISO_2,
        );
        const versionStore = memoryVersionStore(stateDir);
        const excl = await versionStore.readExclusions(binding.id);
        const scrubbed = await st.scrubForgotten(binding.id, excl, undefined, ["Project Hyperion"]);
        expect(scrubbed).toBeGreaterThanOrEqual(1);
        const afterScrub = await st.readState(binding.id, SPACE_1);
        expect(afterScrub.state).toEqual({ safeNote: "Weekly running plan" });
      } finally {
        await NodeFSP.rm(stateDir, { recursive: true, force: true });
      }
    });
  });

  describe("4-6. Live getContext, pavra-app proposals, pavra_space MCP, buildSpaceProposal, Forget & member blocking", () => {
    function buildServiceHarness(options: {
      readonly stateDir: string;
      readonly secretsDir: string;
      readonly binding: Binding;
      readonly coordinatorId?: string;
      readonly networkRole: "coordinator" | "member";
      readonly runner?: PavraBackgroundRunner["Service"];
      readonly sendShouldFail?: boolean;
      readonly openEditorShouldFail?: boolean;
      readonly openEditorHook?: () => Effect.Effect<void>;
    }) {
      const wsStore = assistantWorkspaceStore(options.stateDir);
      const sentMessages: Array<{
        readonly commandId: string;
        readonly threadId: ThreadId;
        readonly text: string;
      }> = [];
      const receipts = new Set<string>();
      const timelines = new Map<
        ThreadId,
        Array<{
          readonly visibility: "local";
          readonly item: {
            readonly type: "user_message" | "assistant_message";
            readonly threadId: ThreadId;
            readonly messageId: MessageId;
            readonly text: string;
            readonly updatedAt: DateTime.Utc;
            readonly streaming: boolean;
          };
        }>
      >();

      const network =
        options.networkRole === "coordinator"
          ? {
              version: 1 as const,
              role: "coordinator" as const,
              id: options.coordinatorId ?? "a".repeat(64),
              name: "SparkHost",
              relayUrl: "wss://relay.example.com",
              secretKey: "11".repeat(32),
              registrationKey: "22".repeat(32),
              projects: [],
              members: [
                {
                  id: MEMBER_HOST_ID,
                  name: "MacBook",
                  publicKey: "33".repeat(32),
                  projects: [],
                },
              ],
            }
          : {
              version: 1 as const,
              role: "member" as const,
              id: MEMBER_HOST_ID,
              name: "MacBook",
              relayUrl: "wss://relay.example.com",
              secretKey: "11".repeat(32),
              registrationKey: "22".repeat(32),
              projects: [],
              members: [],
            };

      const fakeAssistant = PavraAssistant.of({
        network: network as never,
        provision: Effect.void,
        features: () =>
          options.networkRole === "member"
            ? {}
            : { pavraInteractiveSpaces: true as const, pavraJournal: true as const },
        resolve: () => Effect.succeed(options.binding),
        retiredTaskOrigins: () => Effect.succeed(new Set()),
        resolvePersonalConversation: (threadId) =>
          Effect.gen(function* () {
            if (options.networkRole === "member") {
              return yield* new OrchestrationDispatchCommandError({ message: "Member host" });
            }
            const ws = yield* Effect.promise(() => wsStore.read(options.binding));
            if (threadId === options.binding.threadId) {
              return {
                binding: options.binding,
                projectId: options.binding.projectId,
                archived: false,
              };
            }
            const chat = ws.chats.find((c) => c.threadId === threadId);
            if (!chat) {
              return yield* new OrchestrationDispatchCommandError({ message: "Unknown chat" });
            }
            return {
              binding: options.binding,
              projectId: ProjectId.make(`proj-${threadId}`),
              archived: chat.archived,
            };
          }),
        request: () =>
          Effect.fail(
            new OrchestrationDispatchCommandError({
              message: "Assistant request disabled in space harness",
            }),
          ),
        plan: () =>
          Effect.succeed({
            ok: false as const,
            message: "Assistant planning disabled in space harness",
          }),
        subscribeWorkspace: () => Stream.empty,
        updateWorkspace: (input) =>
          Effect.gen(function* () {
            const ws = yield* Effect.promise(() => wsStore.read(options.binding));
            const change = input.change;
            if (change.action === "space") {
              const exists = ws.spaces.some((s) => s.id === change.id);
              const nextSpaces = exists
                ? ws.spaces
                : [
                    ...ws.spaces,
                    {
                      id: change.id,
                      title: change.title,
                      projectId: change.projectId,
                      updatedAt: ISO_1,
                    },
                  ];
              yield* Effect.promise(() =>
                wsStore.write(options.binding, {
                  ...ws,
                  revision: ws.revision + 1,
                  spaces: nextSpaces,
                }),
              );
              return;
            }
            if (change.action === "removeSpace") {
              const removed = ws.spaces.find((s) => s.id === change.id);
              yield* Effect.promise(() =>
                wsStore.write(options.binding, {
                  ...ws,
                  revision: ws.revision + 1,
                  spaces: ws.spaces.filter((s) => s.id !== change.id),
                  chats: ws.chats.map((c) =>
                    c.spaceId === change.id ? { ...c, spaceId: null } : c,
                  ),
                }),
              );
              if (removed) {
                yield* Effect.promise(() =>
                  pageFile(options.stateDir, options.binding, removed).remove(),
                );
                yield* Effect.promise(() =>
                  spaceAppsStore(options.stateDir).removeSpace(options.binding.id, removed.id),
                );
                yield* Effect.promise(() =>
                  spaceStateStore(options.stateDir).removeSpaceState(
                    options.binding.id,
                    removed.id,
                  ),
                );
                yield* Effect.promise(() =>
                  spaceProposalsStore(options.stateDir).removeBySpaceId(
                    options.binding.id,
                    removed.id,
                  ),
                );
              }
              return;
            }
          }),
        commitPage: () => Effect.succeed(true),
      });

      const fakeJournal = PavraJournalService.of({
        subscribe: () => Stream.empty,
        update: () => Effect.void,
        subscribePage: () => Stream.empty,
        updatePage: (input) =>
          Effect.gen(function* () {
            if (options.openEditorHook) yield* options.openEditorHook();
            if (options.openEditorShouldFail) {
              return yield* new OrchestrationDispatchCommandError({
                message: "openEditor failed",
              });
            }
            const ws = yield* Effect.promise(() => wsStore.read(options.binding));
            const space = ws.spaces.find((s) => s.id === input.spaceId);
            if (!space) {
              return yield* new OrchestrationDispatchCommandError({ message: "Space missing" });
            }
            const edThreadId = sideChatThreadId(editorId(options.binding, space));
            if (!ws.chats.some((c) => c.threadId === edThreadId)) {
              yield* Effect.promise(() =>
                wsStore.write(options.binding, {
                  ...ws,
                  revision: ws.revision + 1,
                  chats: [
                    ...ws.chats,
                    {
                      threadId: edThreadId,
                      title: space.title,
                      spaceId: space.id,
                      archived: false,
                      updatedAt: ISO_1,
                    },
                  ],
                }),
              );
            }
            return {
              spaceId: space.id,
              revision: "0".repeat(64),
              editorThreadId: edThreadId,
              editorArchived: false,
              proposal: null,
              versions: [],
            };
          }),
        removeForgottenItems: () =>
          Effect.succeed({ removedPrivateNotes: 0, removedSharedSummaries: 0 }),
        notifyChanged: Effect.void,
        tick: Effect.void,
        run: Effect.never,
      });

      const fakeThreads = {
        getTimelinePage: (threadId: ThreadId) =>
          Effect.succeed({ items: timelines.get(threadId) ?? [], nextBeforePosition: null }),
        hasReceipt: (commandId: CommandId) => Effect.succeed(receipts.has(String(commandId))),
        sendToThread: (req: {
          readonly commandId: CommandId;
          readonly threadId: ThreadId;
          readonly text: string;
        }) =>
          Effect.gen(function* () {
            if (options.sendShouldFail) {
              return yield* new OrchestrationDispatchCommandError({
                message: "sendToThread failed",
              });
            }
            receipts.add(String(req.commandId));
            sentMessages.push({
              commandId: String(req.commandId),
              threadId: req.threadId,
              text: req.text,
            });
            return { ok: true } as never;
          }),
      } as unknown as ThreadManagementService["Service"];

      const baseLayer = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ServerConfig, {
          stateDir: options.stateDir,
          secretsDir: options.secretsDir,
        } as never),
        Layer.succeed(PavraAssistant, fakeAssistant),
        Layer.succeed(PavraJournalService, fakeJournal),
        Layer.succeed(ThreadManagementService, fakeThreads),
        ...(options.runner ? [Layer.succeed(PavraBackgroundRunner, options.runner)] : []),
      );

      return {
        layer: PavraSpaceService.layer.pipe(Layer.provide(baseLayer)),
        assistant: fakeAssistant,
        sentMessages,
        timelines,
      };
    }

    it.live(
      "builds redacted, Forget-filtered, archived-side-chat-isolated live getContext and fails closed on corrupt exclusions",
      () =>
        Effect.gen(function* () {
          const stateDir = yield* Effect.promise(() => makeTempStateDir());
          yield* Effect.addFinalizer(() =>
            Effect.promise(() => NodeFSP.rm(stateDir, { recursive: true, force: true })),
          );
          const { binding, secretsDir, network } = yield* Effect.promise(() =>
            setupCoordinatorBinding(stateDir),
          );
          const activeSide = sideChatThreadId(SIDE_UUID_ACTIVE);
          const archivedSide = sideChatThreadId(SIDE_UUID_ARCHIVED);

          const wsStore = assistantWorkspaceStore(stateDir);
          const ws = yield* Effect.promise(() => wsStore.read(binding));
          yield* Effect.promise(() =>
            wsStore.write(binding, {
              ...ws,
              revision: ws.revision + 1,
              spaces: [{ id: SPACE_1, title: "Ops Dashboard", projectId: null, updatedAt: ISO_1 }],
              chats: [
                {
                  threadId: activeSide,
                  title: "Active Side",
                  spaceId: null,
                  archived: false,
                  updatedAt: ISO_1,
                },
                {
                  threadId: archivedSide,
                  title: "Archived Side",
                  spaceId: null,
                  archived: true,
                  updatedAt: ISO_1,
                },
              ],
              goals: [
                {
                  id: GOAL_1,
                  title: "Ship Phase 3B with token sk-proj-1234567890abcdef1234567890abcdef",
                  detail: "",
                  spaceId: null,
                  completed: false,
                  source: null,
                  updatedAt: ISO_1,
                },
                {
                  id: GOAL_2,
                  title: "Secret Project Obsidian milestone",
                  detail: "",
                  spaceId: SPACE_1,
                  completed: false,
                  source: null,
                  updatedAt: ISO_1,
                },
                {
                  id: GOAL_ARCHIVED,
                  title: "Archived side goal",
                  detail: "",
                  spaceId: SPACE_1,
                  completed: false,
                  source: { kind: "message", threadId: archivedSide, messageId: "m1" },
                  updatedAt: ISO_1,
                },
              ],
            }),
          );

          yield* Effect.promise(() =>
            spaceAppsStore(stateDir).setLinkedGoals(binding.id, SPACE_1, 0, [GOAL_1]),
          );

          const ledger = taskLedger(secretsDir, network.id);
          yield* Effect.promise(() =>
            ledger.write({
              version: 1,
              machineId: network.id,
              inbox: [],
              outbox: [
                {
                  id: taskKey("t-active"),
                  assistant: binding.threadId,
                  machineId: MEMBER_HOST_ID,
                  text: "Run UI checks using key sk-proj-1234567890abcdef1234567890abcdef",
                  status: "completed",
                  attempted: true,
                  returned: true,
                  result: "RAW_SECRET_OUTPUT_SHOULD_NEVER_APPEAR",
                  workerName: "ui-bot",
                  updatedAt: ISO_1,
                },
                {
                  id: taskKey("t-archived"),
                  assistant: archivedSide,
                  machineId: MEMBER_HOST_ID,
                  text: "Archived chat task",
                  status: "working",
                  attempted: true,
                  returned: false,
                  updatedAt: ISO_1,
                },
              ],
            }),
          );

          const versionStore = memoryVersionStore(stateDir);
          const home = assistantHome(stateDir, "personal");
          const mem = yield* Effect.promise(() => home.readMemory(binding));
          yield* Effect.promise(() =>
            home.saveMemory(binding, mem.revision, "- Secret Project Obsidian milestone\n"),
          );
          const plan = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir,
              binding,
              threadId: binding.threadId,
              query: "Project Obsidian",
              nowIso: ISO_1,
            }),
          );
          yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir,
              binding,
              storedPlan: plan,
              targetIds: plan.targets.map((t) => t.targetId),
              nowIso: ISO_1,
            }),
          );

          const harness = buildServiceHarness({
            stateDir,
            secretsDir,
            binding,
            coordinatorId: network.id,
            networkRole: "coordinator",
          });

          const ctx = yield* Effect.gen(function* () {
            const svc = yield* PavraSpaceService.PavraSpaceService;
            return yield* svc.getContext({ threadId: binding.threadId, spaceId: SPACE_1 });
          }).pipe(Effect.provide(harness.layer));

          expect(ctx.goals.map((g) => g.id)).toEqual([GOAL_1]);
          expect(ctx.goals[0]?.title).not.toContain("sk-proj-");
          expect(ctx.goals[0]?.title).toContain("[REDACTED");

          expect(ctx.tasks.length).toBe(1);
          expect(ctx.tasks[0]?.workerName).toBe("ui-bot");
          expect(ctx.tasks[0]?.title).not.toContain("sk-proj-");
          expect(JSON.stringify(ctx)).not.toContain("RAW_SECRET_OUTPUT_SHOULD_NEVER_APPEAR");

          const manifest1 = yield* Effect.promise(() =>
            versionStore.readManifestOrDefault(binding.id),
          );
          yield* Effect.promise(() =>
            versionStore.writeManifest(applyPauseTransition(manifest1, true, ISO_2)),
          );
          const pausedCtx = yield* Effect.gen(function* () {
            const svc = yield* PavraSpaceService.PavraSpaceService;
            return yield* svc.getContext({ threadId: binding.threadId, spaceId: SPACE_1 });
          }).pipe(Effect.provide(harness.layer));
          expect(pausedCtx.goals).toEqual([]);
          expect(pausedCtx.tasks).toEqual([]);
          const manifest2 = yield* Effect.promise(() =>
            versionStore.readManifestOrDefault(binding.id),
          );
          yield* Effect.promise(() =>
            versionStore.writeManifest(applyPauseTransition(manifest2, false, ISO_3)),
          );

          const exclPath = memoryStatePaths(stateDir, binding.id).exclusionsFile;
          yield* Effect.promise(() =>
            NodeFSP.writeFile(exclPath, "{corrupt json", { mode: 0o600 }),
          );
          const corruptExit = yield* Effect.gen(function* () {
            const svc = yield* PavraSpaceService.PavraSpaceService;
            return yield* svc.getContext({ threadId: binding.threadId, spaceId: SPACE_1 });
          }).pipe(Effect.provide(harness.layer), Effect.exit);
          expect(Exit.isFailure(corruptExit)).toBe(true);
        }),
    );

    it.live(
      "extracts ```pavra-app blocks without resurrecting dismissed/published proposals, supports version restore, removeSpace cleanup, and Space Editor turnContext",
      () =>
        Effect.gen(function* () {
          const stateDir = yield* Effect.promise(() => makeTempStateDir());
          yield* Effect.addFinalizer(() =>
            Effect.promise(() => NodeFSP.rm(stateDir, { recursive: true, force: true })),
          );
          const { binding, secretsDir } = yield* Effect.promise(() =>
            setupCoordinatorBinding(stateDir),
          );
          const wsStore = assistantWorkspaceStore(stateDir);
          const ws = yield* Effect.promise(() => wsStore.read(binding));
          const space = { id: SPACE_1, title: "Workout Studio", projectId: null, updatedAt: ISO_1 };
          const edThreadId = sideChatThreadId(editorId(binding, space));
          yield* Effect.promise(() =>
            wsStore.write(binding, {
              ...ws,
              revision: ws.revision + 1,
              spaces: [space],
              chats: [
                {
                  threadId: edThreadId,
                  title: space.title,
                  spaceId: space.id,
                  archived: false,
                  updatedAt: ISO_1,
                },
              ],
            }),
          );

          const replyText = [
            "Here is an interactive workout tracker:",
            "```pavra-app",
            "<!-- summary: Interactive rep counter -->",
            "<div id='counter'>0</div><script>window.pavraSpace.getState();</script>",
            "```",
          ].join("\n");
          const extracted = extractPavraAppBlock(replyText);
          expect(extracted?.summary).toBe("Interactive rep counter");
          expect(extracted?.html).toContain("<div id='counter'>0</div>");

          const apps = spaceAppsStore(stateDir);
          const reply = {
            threadId: edThreadId,
            messageId: "msg-app-1",
            text: replyText,
            updatedAt: ISO_1,
          };
          const first = yield* Effect.promise(() => apps.proposeApp(binding.id, SPACE_1, 0, reply));
          expect(first.changed).toBe(true);
          expect(first.record.proposal?.summary).toBe("Interactive rep counter");

          yield* Effect.promise(() => apps.dismissAppProposal(binding.id, SPACE_1, 0));
          const afterDismiss = yield* Effect.promise(() =>
            apps.proposeApp(binding.id, SPACE_1, 0, reply),
          );
          expect(afterDismiss.changed).toBe(false);
          expect(afterDismiss.record.proposal).toBeNull();

          yield* Effect.promise(() =>
            apps.publishApp(binding.id, SPACE_1, 0, {
              html: "<div>App v1</div>",
              summary: "v1",
              updatedAt: ISO_1,
            }),
          );
          yield* Effect.promise(() =>
            apps.publishApp(binding.id, SPACE_1, 0, {
              html: "<div>App v2</div>",
              summary: "v2",
              updatedAt: ISO_2,
            }),
          );
          const restored = yield* Effect.promise(() =>
            apps.restoreApp(binding.id, SPACE_1, 0, {
              version: 1,
              updatedAt: ISO_3,
            }),
          );
          expect(restored?.versions[0]?.version).toBe(3);
          expect(restored?.versions[0]?.html).toBe("<div>App v1</div>");
          expect(restored?.versions[0]?.restoredFrom).toBe(1);

          const edCwd = yield* Effect.promise(() =>
            sideChatHome(stateDir, binding, edThreadId, true),
          );
          const turnCtx = yield* assistantTurnContext({
            stateDir,
            cwd: edCwd,
            thread: {
              id: edThreadId,
              projectId: sideChatProjectId(binding, edThreadId),
              worktreePath: null,
            },
          });
          expect(turnCtx).toContain("```pavra-page");
          expect(turnCtx).toContain("```pavra-app");
          expect(turnCtx).toContain("window.pavraSpace");
          expect(turnCtx).toContain('"mode":"interactive"');

          const cleared = yield* Effect.promise(() => apps.clearApp(binding.id, SPACE_1, 0));
          expect(cleared.versions).toEqual([]);

          yield* Effect.promise(() =>
            spaceStateStore(stateDir).setState(binding.id, SPACE_1, { reps: 10 }, ISO_1),
          );
          const prop = yield* Effect.promise(() =>
            spaceProposalsStore(stateDir).propose(binding.id, {
              requestId: "req-rm",
              originThreadId: binding.threadId,
              title: "To Remove",
              description: "desc",
              kind: "interactive",
              planPrompt: "plan",
              nowIso: ISO_1,
            }),
          );
          yield* Effect.promise(() =>
            spaceProposalsStore(stateDir).completeBuild(binding.id, prop.proposal.proposalId, {
              spaceId: SPACE_1,
              nowIso: ISO_1,
            }),
          );

          const harness = buildServiceHarness({
            stateDir,
            secretsDir,
            binding,
            networkRole: "coordinator",
          });
          const liveWs = yield* Effect.promise(() => wsStore.read(binding));
          yield* harness.assistant.updateWorkspace({
            threadId: binding.threadId,
            revision: liveWs.revision,
            change: { action: "removeSpace", id: SPACE_1 },
          });
          expect(
            (yield* Effect.promise(() => apps.getSpace(binding.id, SPACE_1, 0))).versions,
          ).toEqual([]);
          expect(
            (yield* Effect.promise(() => spaceStateStore(stateDir).readState(binding.id, SPACE_1)))
              .state,
          ).toEqual({});
          expect(
            (yield* Effect.promise(() => spaceProposalsStore(stateDir).read(binding.id))).proposals,
          ).toEqual([]);
        }),
    );

    it.live(
      "enforces pavra_space MCP policy, builds proposals online/offline, recovers stale building TTL, handles interrupt/die recovery, aborts on mid-flight Forget/archive, and blocks member hosts",
      () =>
        Effect.gen(function* () {
          const stateDir = yield* Effect.promise(() => makeTempStateDir());
          yield* Effect.addFinalizer(() =>
            Effect.promise(() => NodeFSP.rm(stateDir, { recursive: true, force: true })),
          );
          const { binding, secretsDir } = yield* Effect.promise(() =>
            setupCoordinatorBinding(stateDir),
          );
          const activeSide = sideChatThreadId(SIDE_UUID_ACTIVE);
          const archivedSide = sideChatThreadId(SIDE_UUID_ARCHIVED);
          const existingSpace = {
            id: SPACE_1,
            title: "Existing Space",
            projectId: null,
            updatedAt: ISO_1,
          };
          const editorThread = sideChatThreadId(editorId(binding, existingSpace));

          const wsStore = assistantWorkspaceStore(stateDir);
          const ws = yield* Effect.promise(() => wsStore.read(binding));
          yield* Effect.promise(() =>
            wsStore.write(binding, {
              ...ws,
              revision: ws.revision + 1,
              spaces: [existingSpace],
              chats: [
                {
                  threadId: activeSide,
                  title: "Active Side",
                  spaceId: null,
                  archived: false,
                  updatedAt: ISO_1,
                },
                {
                  threadId: archivedSide,
                  title: "Archived Side",
                  spaceId: null,
                  archived: true,
                  updatedAt: ISO_1,
                },
                {
                  threadId: editorThread,
                  title: existingSpace.title,
                  spaceId: existingSpace.id,
                  archived: false,
                  updatedAt: ISO_1,
                },
              ],
              goals: [
                {
                  id: GOAL_1,
                  title: "Daily Hydration",
                  detail: "",
                  spaceId: null,
                  completed: false,
                  source: null,
                  updatedAt: ISO_1,
                },
              ],
            }),
          );

          expect(
            isPavraToolDeniedForScope(
              {
                environmentId: "env-1" as never,
                capabilities: new Set(),
                issuedAt: 1,
                requestNamespace: "ns",
                client: undefined,
                thread: {
                  threadId: ThreadId.make("pavra-worker-1"),
                  providerSessionId: "s",
                  providerInstanceId: ProviderInstanceId.make("codex"),
                  pavraWorker: true,
                },
              },
              PAVRA_SPACE_TOOL_NAME,
            ),
          ).toBe(true);

          const onlineRunner = PavraBackgroundRunner.of({
            resolveModel: () => Effect.succeed(null),
            runStructuredJson: (input) =>
              Effect.succeed({
                ok: true as const,
                value: Option.getOrThrow(
                  input.decodeOutput({
                    html: "<div id='hydration'>Hydration Tracker</div><script>window.pavraSpace.getContext();</script>",
                    summary: "Hydration tracker v1",
                  }),
                ),
                modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-test" },
                stepsUsed: 1,
                toolCallsMade: 0,
              }),
            runToolLoop: () =>
              Effect.succeed({ ok: false as const, reason: "model_unavailable" as const }),
            getBudgetSnapshot: () => Effect.succeed({} as never),
            cancelBinding: () => Effect.void,
          });

          const onlineHarness = buildServiceHarness({
            stateDir,
            secretsDir,
            binding,
            networkRole: "coordinator",
            runner: onlineRunner,
          });

          yield* Effect.gen(function* () {
            const svc = yield* PavraSpaceService.PavraSpaceService;

            const editorExit = yield* svc
              .runMcp(editorThread, { action: "list" })
              .pipe(Effect.exit);
            expect(Exit.isFailure(editorExit)).toBe(true);

            const archExit = yield* svc.runMcp(archivedSide, { action: "list" }).pipe(Effect.exit);
            expect(Exit.isFailure(archExit)).toBe(true);

            const propRes = yield* svc.runMcp(binding.threadId, {
              action: "propose",
              requestId: "req-hydration",
              title: "Hydration Tracker",
              description: "Log daily water intake",
              kind: "interactive",
              planPrompt: "Build a daily hydration tracker linked to my hydration goal.",
              linkedGoalIds: [GOAL_1],
            });
            const parsed = JSON.parse(propRes.message) as { proposalId: string; status: string };
            expect(parsed.status).toBe("proposed");

            const retryRes = yield* svc.runMcp(binding.threadId, {
              action: "propose",
              requestId: "req-hydration",
              title: "Hydration Tracker",
              description: "Log daily water intake",
              kind: "interactive",
              planPrompt: "Build a daily hydration tracker linked to my hydration goal.",
              linkedGoalIds: [GOAL_1],
            });
            expect(JSON.parse(retryRes.message).proposalId).toBe(parsed.proposalId);

            const conflictExit = yield* svc
              .runMcp(binding.threadId, {
                action: "propose",
                requestId: "req-hydration",
                title: "Different Title",
                description: "Log daily water intake",
                kind: "interactive",
                planPrompt: "Different prompt",
              })
              .pipe(Effect.exit);
            expect(Exit.isFailure(conflictExit)).toBe(true);

            const built = yield* svc.buildProposal({
              threadId: binding.threadId,
              proposalId: parsed.proposalId,
            });
            expect(built.status).toBe("ready");
            expect(built.spaceId).toBeDefined();
            expect(built.editorThreadId).toBeDefined();

            const appRec = yield* Effect.promise(() =>
              spaceAppsStore(stateDir).getSpace(binding.id, built.spaceId!, 0),
            );
            expect(appRec.versions.length).toBe(1);
            expect(appRec.versions[0]?.html).toContain("Hydration Tracker");
            expect(appRec.linkedGoalIds).toEqual([GOAL_1]);

            const rebuilt = yield* svc.buildProposal({
              threadId: binding.threadId,
              proposalId: parsed.proposalId,
            });
            expect(rebuilt.spaceId).toBe(built.spaceId);
          }).pipe(Effect.provide(onlineHarness.layer));

          const offlineHarness = buildServiceHarness({
            stateDir,
            secretsDir,
            binding,
            networkRole: "coordinator",
          });
          yield* Effect.gen(function* () {
            const svc = yield* PavraSpaceService.PavraSpaceService;
            const p = yield* svc.runMcp(activeSide, {
              action: "propose",
              requestId: "req-offline",
              title: "Offline Checklist",
              description: "Markdown trip checklist",
              kind: "markdown",
              planPrompt: "Create a trip packing checklist.",
            });
            const proposalId = JSON.parse(p.message).proposalId as string;
            const built = yield* svc.buildProposal({ threadId: activeSide, proposalId });
            expect(built.status).toBe("ready");
            expect(offlineHarness.sentMessages.length).toBe(1);
            expect(offlineHarness.sentMessages[0]?.text).toContain("```pavra-page");
          }).pipe(Effect.provide(offlineHarness.layer));

          const gate = yield* Deferred.make<void>();
          const started = yield* Deferred.make<void>();
          const interruptingHarness = buildServiceHarness({
            stateDir,
            secretsDir,
            binding,
            networkRole: "coordinator",
            openEditorHook: () =>
              Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(gate))),
          });
          const propInt = yield* Effect.promise(() =>
            spaceProposalsStore(stateDir).propose(binding.id, {
              requestId: "req-interrupt",
              originThreadId: binding.threadId,
              title: "Interruptible Space",
              description: "Tests fiber interrupt cleanup",
              kind: "markdown",
              planPrompt: "Plan",
              nowIso: ISO_1,
            }),
          );
          yield* Effect.gen(function* () {
            const svc = yield* PavraSpaceService.PavraSpaceService;
            const fiber = yield* svc
              .buildProposal({
                threadId: binding.threadId,
                proposalId: propInt.proposal.proposalId,
              })
              .pipe(Effect.forkChild);
            yield* Deferred.await(started);
            yield* Fiber.interrupt(fiber);
          }).pipe(Effect.provide(interruptingHarness.layer));
          const afterInterrupt = (yield* Effect.promise(() =>
            spaceProposalsStore(stateDir).read(binding.id),
          )).proposals.find((p) => p.proposalId === propInt.proposal.proposalId);
          expect(afterInterrupt?.status).toBe("failed");
          expect(afterInterrupt?.error).toContain("interrupted");

          const dieHarness = buildServiceHarness({
            stateDir,
            secretsDir,
            binding,
            networkRole: "coordinator",
            openEditorHook: () => Effect.die(new Error("unexpected-defect")),
          });
          const propDie = yield* Effect.promise(() =>
            spaceProposalsStore(stateDir).propose(binding.id, {
              requestId: "req-die",
              originThreadId: binding.threadId,
              title: "Defect Recovery Space",
              description: "Tests Effect.die cleanup",
              kind: "markdown",
              planPrompt: "Plan",
              nowIso: ISO_1,
            }),
          );
          const dieExit = yield* Effect.gen(function* () {
            const svc = yield* PavraSpaceService.PavraSpaceService;
            return yield* svc.buildProposal({
              threadId: binding.threadId,
              proposalId: propDie.proposal.proposalId,
            });
          }).pipe(Effect.provide(dieHarness.layer), Effect.exit);
          expect(Exit.isFailure(dieExit)).toBe(true);
          const afterDie = (yield* Effect.promise(() =>
            spaceProposalsStore(stateDir).read(binding.id),
          )).proposals.find((p) => p.proposalId === propDie.proposal.proposalId);
          expect(afterDie?.status).toBe("failed");

          yield* Effect.promise(() =>
            spaceProposalsStore(stateDir).tryBeginBuild(binding.id, propInt.proposal.proposalId, {
              nowIso: ISO_1,
            }),
          );
          const staleRecovered = yield* Effect.gen(function* () {
            const svc = yield* PavraSpaceService.PavraSpaceService;
            return yield* svc.buildProposal(
              {
                threadId: binding.threadId,
                proposalId: propInt.proposal.proposalId,
              },
              {
                nowMs: Date.parse(ISO_STALE),
                staleBuildingMs: STALE_SPACE_PROPOSAL_BUILDING_MS,
              },
            );
          }).pipe(Effect.provide(offlineHarness.layer));
          expect(staleRecovered.status).toBe("ready");

          const midFlightProp = yield* Effect.promise(() =>
            spaceProposalsStore(stateDir).propose(binding.id, {
              requestId: "req-midflight-archive",
              originThreadId: activeSide,
              title: "Mid-flight Archived Space",
              description: "Will be archived mid-build",
              kind: "markdown",
              planPrompt: "Plan",
              nowIso: ISO_1,
            }),
          );
          const midFlightHarness = buildServiceHarness({
            stateDir,
            secretsDir,
            binding,
            networkRole: "coordinator",
            openEditorHook: () =>
              Effect.promise(async () => {
                const live = await wsStore.read(binding);
                await wsStore.write(binding, {
                  ...live,
                  revision: live.revision + 1,
                  chats: live.chats.map((c) =>
                    c.threadId === activeSide ? { ...c, archived: true } : c,
                  ),
                });
              }),
          });
          const midFlightExit = yield* Effect.gen(function* () {
            const svc = yield* PavraSpaceService.PavraSpaceService;
            return yield* svc.buildProposal({
              threadId: binding.threadId,
              proposalId: midFlightProp.proposal.proposalId,
            });
          }).pipe(Effect.provide(midFlightHarness.layer), Effect.exit);
          expect(Exit.isFailure(midFlightExit)).toBe(true);
          const midFlightAfter = (yield* Effect.promise(() =>
            spaceProposalsStore(stateDir).read(binding.id),
          )).proposals.find((p) => p.proposalId === midFlightProp.proposal.proposalId);
          expect(midFlightAfter?.status).toBe("failed");

          const memberHarness = buildServiceHarness({
            stateDir,
            secretsDir,
            binding,
            networkRole: "member",
          });
          yield* Effect.gen(function* () {
            const svc = yield* PavraSpaceService.PavraSpaceService;
            const ctxExit = yield* svc
              .getContext({ threadId: binding.threadId, spaceId: SPACE_1 })
              .pipe(Effect.exit);
            const appExit = yield* svc
              .updateApp({
                threadId: binding.threadId,
                spaceId: SPACE_1,
                change: { action: "clearApp" },
              })
              .pipe(Effect.exit);
            const mcpExit = yield* svc
              .runMcp(binding.threadId, { action: "list" })
              .pipe(Effect.exit);
            expect(Exit.isFailure(ctxExit)).toBe(true);
            expect(Exit.isFailure(appExit)).toBe(true);
            expect(Exit.isFailure(mcpExit)).toBe(true);
          }).pipe(Effect.provide(memberHarness.layer));

          yield* Effect.promise(() =>
            spaceAppsStore(stateDir).publishApp(binding.id, SPACE_1, 0, {
              html: "<div>Aurora Borealis secret tracker</div>",
              summary: "Aurora Borealis app",
              updatedAt: ISO_1,
            }),
          );
          yield* Effect.promise(() =>
            spaceStateStore(stateDir).setState(
              binding.id,
              SPACE_1,
              { theme: "Aurora Borealis", ok: "keep" },
              ISO_1,
            ),
          );
          yield* Effect.promise(() =>
            spaceProposalsStore(stateDir).propose(binding.id, {
              requestId: "req-forget-aurora",
              originThreadId: binding.threadId,
              title: "Aurora Borealis Planner",
              description: "Track Aurora Borealis sightings",
              kind: "interactive",
              planPrompt: "Aurora Borealis dashboard",
              nowIso: ISO_1,
            }),
          );
          const home = assistantHome(stateDir, "personal");
          const curMem = yield* Effect.promise(() => home.readMemory(binding));
          yield* Effect.promise(() =>
            home.saveMemory(binding, curMem.revision, "- Aurora Borealis secret trip\n"),
          );
          const forgetPlan = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir,
              binding,
              threadId: binding.threadId,
              query: "Aurora Borealis",
              nowIso: ISO_2,
            }),
          );
          yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir,
              binding,
              storedPlan: forgetPlan,
              targetIds: forgetPlan.targets.map((t) => t.targetId),
              nowIso: ISO_2,
            }),
          );
          expect(
            (yield* Effect.promise(() => spaceAppsStore(stateDir).getSpace(binding.id, SPACE_1, 0)))
              .versions,
          ).toEqual([]);
          expect(
            (yield* Effect.promise(() => spaceStateStore(stateDir).readState(binding.id, SPACE_1)))
              .state,
          ).toEqual({
            ok: "keep",
          });
          expect(
            (yield* Effect.promise(() =>
              spaceProposalsStore(stateDir).read(binding.id),
            )).proposals.some((p) => p.title.includes("Aurora Borealis")),
          ).toBe(false);

          const cjkMem = yield* Effect.promise(() => home.readMemory(binding));
          yield* Effect.promise(() =>
            home.saveMemory(binding, cjkMem.revision, "- 秘密企划星河\n"),
          );
          const cjkForget = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir,
              binding,
              threadId: binding.threadId,
              query: "秘密企划星河",
              nowIso: ISO_3,
            }),
          );
          yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir,
              binding,
              storedPlan: cjkForget,
              targetIds: cjkForget.targets.map((t) => t.targetId),
              nowIso: ISO_3,
            }),
          );
          const cjkExit = yield* Effect.gen(function* () {
            const svc = yield* PavraSpaceService.PavraSpaceService;
            return yield* svc.runMcp(binding.threadId, {
              action: "propose",
              requestId: "req-cjk-forgotten",
              title: "2027年秘密企划星河追踪器",
              description: "用于跟踪2027年秘密企划星河进展",
              kind: "interactive",
              planPrompt: "制作一个秘密企划星河项目看板",
            });
          }).pipe(Effect.provide(offlineHarness.layer), Effect.exit);
          expect(Exit.isFailure(cjkExit)).toBe(true);

          expect(makeSpaceContext(SPACE_1).space.id).toBe(SPACE_1);
          void MessageId;
        }),
    );
  });
});
