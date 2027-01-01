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
  RunId,
  ThreadId,
  TurnItemId,
  type CommandId,
} from "@t3tools/contracts/baseSchemas";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import type { PavraSpaceHostContext } from "@t3tools/contracts/pavraSpace";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  buildSandboxedSpaceDocument,
  decodeHtmlEntities,
  extractParsedHtmlInspectableSegments,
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
import { chatPinStore } from "./chatPinStore.ts";
import { completedExchanges } from "./journalDigest.ts";
import { editorId, pageFile } from "./journalStore.ts";
import * as JournalWriter from "./JournalWriter.ts";
import { buildForgetPlan, executeForgetSweep } from "./memoryForget.ts";
import {
  fingerprintMemoryContent,
  htmlMatchesExclusion,
  htmlMatchesSecretOrExclusion,
  redactMemorySecrets,
  textMatchesExclusionLookupChunked,
} from "./memoryRedaction.ts";
import { applyPauseTransition, memoryStatePaths, memoryVersionStore } from "./memoryVersioning.ts";
import { readNetwork } from "./network.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import { PavraBackgroundRunner } from "./PavraBackgroundRunner.ts";
import * as PavraJournalServiceModule from "./PavraJournalService.ts";
import { PavraJournalService } from "./PavraJournalService.ts";
import * as PavraMemoryServiceModule from "./PavraMemoryService.ts";
import * as PavraSpaceService from "./PavraSpaceService.ts";
import { PavraTaskEngine } from "./PavraTaskEngine.ts";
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
      readonly sendHook?: (req: {
        readonly commandId: CommandId;
        readonly threadId: ThreadId;
        readonly text: string;
      }) => Effect.Effect<void, OrchestrationDispatchCommandError>;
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
      const timelines = new Map<ThreadId, Array<OrchestrationV2ProjectedTurnItem>>();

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
        subscribeWorkspace: () => Stream.make({} as never),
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
                      generation: ws.revision + 1,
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
            if (change.action === "deleteChat") {
              yield* Effect.promise(() =>
                chatPinStore(options.stateDir).markDeleted(
                  options.binding.id,
                  change.targetThreadId,
                ),
              );
              yield* Effect.promise(() =>
                wsStore.write(options.binding, {
                  ...ws,
                  revision: ws.revision + 1,
                  chats: ws.chats.filter((c) => c.threadId !== change.targetThreadId),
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
            if (options.sendHook) {
              yield* options.sendHook(req);
            }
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
          const began = yield* Effect.promise(() =>
            spaceProposalsStore(stateDir).tryBeginBuild(binding.id, prop.proposal.proposalId, {
              nowIso: ISO_1,
            }),
          );
          expect(began.status).toBe("started");
          yield* Effect.promise(() =>
            spaceProposalsStore(stateDir).completeBuild(binding.id, prop.proposal.proposalId, {
              buildAttemptId: began.status === "started" ? began.buildAttemptId : "",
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

            const createdSpace = (yield* Effect.promise(() => wsStore.read(binding))).spaces.find(
              (s) => s.id === built.spaceId,
            );
            const appRec = yield* Effect.promise(() =>
              spaceAppsStore(stateDir).getSpace(
                binding.id,
                built.spaceId!,
                createdSpace?.generation ?? 0,
              ),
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
          const spacesBeforeMidFlight = (yield* Effect.promise(() => wsStore.read(binding))).spaces
            .length;
          const midFlightExit = yield* Effect.gen(function* () {
            const svc = yield* PavraSpaceService.PavraSpaceService;
            return yield* svc.buildProposal({
              threadId: activeSide,
              proposalId: midFlightProp.proposal.proposalId,
            });
          }).pipe(Effect.provide(midFlightHarness.layer), Effect.exit);
          expect(Exit.isFailure(midFlightExit)).toBe(true);
          const midFlightAfter = (yield* Effect.promise(() =>
            spaceProposalsStore(stateDir).read(binding.id),
          )).proposals.find((p) => p.proposalId === midFlightProp.proposal.proposalId);
          expect(midFlightAfter?.status).toBe("failed");
          // Rollback removes any Space created during the aborted build (zero orphans!).
          const wsAfterMidFlight = yield* Effect.promise(() => wsStore.read(binding));
          expect(wsAfterMidFlight.spaces.length).toBe(spacesBeforeMidFlight);
          expect(wsAfterMidFlight.spaces.some((s) => s.title === "Mid-flight Archived Space")).toBe(
            false,
          );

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

    describe("7. Round 2 security, isolation, atomicity, seed extraction & export regression tests", () => {
      it("P1-1 & P2-2: strips all meta/entity/quote/iframe/object/embed/applet/form/link bypasses and removes bootstrap script via document.currentScript.remove()", () => {
        const payloads = [
          `<meta data-http-equiv="safe" http-equiv="refresh" content="0;url=https://evil.test/">`,
          `<meta name=">" http-equiv="refresh" content="0;url=https://evil.test/">`,
          `<meta http-equiv="&#114;efresh" content="0;url=https://evil.test/">`,
          `<meta http-equiv="&#x72;efresh" content="0;url=https://evil.test/">`,
          `<meta data-http-equiv="safe" http-equiv="Content-Security-Policy" content="default-src *">`,
          `<iframe srcdoc="<script>alert(1)</script>"></iframe>`,
          `<meta/http-equiv="refresh"/content="0;url=https://evil.test/">`,
          `<meta name="viewport" content="width=device-width" http-equiv="refresh">`,
          `<object data="https://evil.test/x.swf"></object>`,
          `<embed src="https://evil.test/x.swf">`,
          `<applet code="Evil.class"></applet>`,
          `<form action="https://evil.test/steal"><button>Go</button></form>`,
          `<link rel="prefetch" href="https://evil.test/leak">`,
          `<link rel="dns-prefetch" href="https://evil.test/">`,
          `<link rel="stylesheet" href="https://evil.test/x.css">`,
        ];
        const html = `<!doctype html><html><head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <meta name="description" content="harmless">
          ${payloads.join("\n")}
        </head><body><main>Safe Body</main></body></html>`;

        const sanitized = sanitizeInteractiveSpaceHtml(html);
        expect(sanitized).toContain('<meta charset="utf-8">');
        expect(sanitized).toContain('name="viewport"');
        expect(sanitized).toContain('name="description"');
        expect(sanitized).toContain("<main>Safe Body</main>");
        expect(sanitized.toLowerCase()).not.toContain("evil.test");
        expect(sanitized.toLowerCase()).not.toContain("http-equiv");
        expect(sanitized.toLowerCase()).not.toContain("<iframe");
        expect(sanitized.toLowerCase()).not.toContain("</iframe>");
        expect(sanitized.toLowerCase()).not.toContain("<object");
        expect(sanitized.toLowerCase()).not.toContain("<embed");
        expect(sanitized.toLowerCase()).not.toContain("<applet");
        expect(sanitized.toLowerCase()).not.toContain("<form");
        expect(sanitized.toLowerCase()).not.toContain("</form>");
        expect(sanitized.toLowerCase()).not.toContain("<link");
        expect(sanitized.toLowerCase()).not.toContain("<base");
        expect(sanitized.toLowerCase()).not.toContain("alert(1)");

        // Malformed tag-in-tag `<me<base ...>ta ...>` unwraps the bogus `<me<base>` wrapper
        // without manufacturing a `<meta>` or `<base>` tag and preserves `<main>Safe Body</main>`.
        const malformedTagInTag = sanitizeInteractiveSpaceHtml(
          `<!doctype html><html><head><me<base href="https://evil.test/">ta http-equiv="refresh" content="0;url=https://evil.test/"></head><body><main>Safe Body</main></body></html>`,
        );
        expect(malformedTagInTag).toContain("<main>Safe Body</main>");
        expect(malformedTagInTag.toLowerCase()).not.toContain("<base");
        expect(malformedTagInTag.toLowerCase()).not.toContain("<meta");

        const doc = buildSandboxedSpaceDocument({
          html,
          bridgeToken: "tok-123",
          initialContext: makeSpaceContext(),
          platform: "web",
        });
        expect(doc).toContain("document.currentScript.remove()");
        expect(doc.toLowerCase()).not.toContain("evil.test");
      });

      it("P1-2: spaceStateStore rejects env/CLI secrets and hash-only Forget terms (nested & 55-word padded) on write and scrubs them on hash-only scrubForgotten", async () => {
        const stateDir = await makeTempStateDir();
        try {
          const { binding } = await setupCoordinatorBinding(stateDir);
          const st = spaceStateStore(stateDir);

          // All 4 secret payloads + secret in object key MUST be rejected!
          for (const badState of [
            { env: "DB_PASS=supersecret123" },
            { env: "PGPASS=supersecret123" },
            { env: "AWS_KEY=mysecretkey12345" },
            { cmd: "-u admin:supersecret123" },
            { nested: { list: [{ cmd: "-u admin:supersecret123" }] } },
            { "DB_PASS=supersecret123": "innocent" },
          ]) {
            await expect(st.setState(binding.id, SPACE_1, badState, ISO_1)).rejects.toThrow(
              /secrets/u,
            );
          }

          // Store forgotten topics BEFORE forgetting so we can verify hash-only scrubForgotten!
          const padding55 = Array.from({ length: 55 }, (_, i) => `padword${i}`).join(" ");
          await st.setState(
            binding.id,
            SPACE_1,
            {
              direct: "Project Apollo",
              nestedItems: [{ title: "Project Apollo", done: false }],
              singleWord: "confidential",
              paddedLong: `${padding55} Project Apollo tailword`,
              keepMe: "Safe weekly checklist",
            },
            ISO_1,
          );

          // Record HASH-ONLY exclusions (no plaintext extraTerms passed to scrubForgotten!).
          const versionStore = memoryVersionStore(stateDir);
          const exclStore = {
            version: 1 as const,
            bindingId: binding.id,
            exclusions: [
              {
                id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                scopeKey: `binding:${binding.id}`,
                contentHash: fingerprintMemoryContent("Project Apollo"),
                normalizedV2: true as const,
                createdAt: ISO_1,
              },
              {
                id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
                scopeKey: `binding:${binding.id}`,
                contentHash: fingerprintMemoryContent("confidential"),
                normalizedV2: true as const,
                createdAt: ISO_1,
              },
            ],
          };
          await versionStore.writeExclusions(exclStore);
          const lookup = {
            contentHashes: new Set([
              fingerprintMemoryContent("Project Apollo"),
              fingerprintMemoryContent("confidential"),
            ]),
            sourceHandleHashes: new Set<string>(),
          };

          // Hash-only scrubForgotten (NO forgottenTerms arg!) MUST scrub all 4 keys & preserve keepMe!
          const scrubbedCount = await st.scrubForgotten(binding.id, exclStore);
          expect(scrubbedCount).toBe(4);
          expect((await st.readState(binding.id, SPACE_1)).state).toEqual({
            keepMe: "Safe weekly checklist",
          });

          // Hash-only validation on write MUST reject all 4 payloads!
          for (const forgottenState of [
            { note: "Project Apollo" },
            { items: [{ title: "Project Apollo", done: false }] },
            { note: "confidential" },
            { note: `${padding55} Project Apollo tailword` },
          ]) {
            await expect(
              st.setState(binding.id, SPACE_1, forgottenState, ISO_2, lookup),
            ).rejects.toThrow(/forgotten/u);
            await expect(
              st.patchState(binding.id, SPACE_1, forgottenState, ISO_2, lookup),
            ).rejects.toThrow(/forgotten/u);
          }
        } finally {
          await NodeFSP.rm(stateDir, { recursive: true, force: true });
        }
      });

      it.live(
        "P1-3: enforces secret & chunked 60-rule <style> Forget checks on proposeApp (persisting lastResponse), publishApp, buildProposal runner HTML, and spaceAppsStore.scrubForgotten",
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
            const space = {
              id: SPACE_1,
              title: "Style Guard Space",
              projectId: null,
              updatedAt: ISO_1,
            };
            const edThread = sideChatThreadId(editorId(binding, space));
            yield* Effect.promise(() =>
              wsStore.write(binding, {
                ...ws,
                revision: ws.revision + 1,
                spaces: [space],
                chats: [
                  {
                    threadId: edThread,
                    title: space.title,
                    spaceId: space.id,
                    archived: false,
                    updatedAt: ISO_1,
                  },
                ],
              }),
            );

            // Seed hash-only Forget exclusion for "Project Apollo"
            const versionStore = memoryVersionStore(stateDir);
            const exclStore = {
              version: 1 as const,
              bindingId: binding.id,
              exclusions: [
                {
                  id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
                  scopeKey: `binding:${binding.id}`,
                  contentHash: fingerprintMemoryContent("Project Apollo"),
                  normalizedV2: true as const,
                  createdAt: ISO_1,
                },
              ],
            };
            yield* Effect.promise(() => versionStore.writeExclusions(exclStore));
            const lookup = {
              contentHashes: new Set([fingerprintMemoryContent("Project Apollo")]),
              sourceHandleHashes: new Set<string>(),
            };

            const sixtyCssRules = Array.from(
              { length: 65 },
              (_, i) => `.rule-${i} { color: #${String(i).padStart(6, "0")}; padding: ${i}px; }`,
            ).join("\n");
            const longStyleForgottenHtml = `<style>\n${sixtyCssRules}\n</style><h1>Project Apollo</h1>`;
            const scriptSecretHtml = `<div>App</div><script>const cfg = "DB_PASS=supersecret123";</script>`;
            const iframeOnlyHtml = `<iframe srcdoc="<script>alert(1)</script>"></iframe>`;

            // 1. proposeApp rejects secret, 60-rule forgotten HTML, and hostile-only iframe AND persists lastResponse!
            const apps = spaceAppsStore(stateDir);
            const badReplies = [
              { id: "msg-secret", html: scriptSecretHtml, expectedReason: "secret" as const },
              {
                id: "msg-forgotten",
                html: longStyleForgottenHtml,
                expectedReason: "excluded" as const,
              },
              { id: "msg-iframe-only", html: iframeOnlyHtml, expectedReason: "invalid" as const },
            ];
            for (const entry of badReplies) {
              const reply = {
                threadId: edThread,
                messageId: entry.id,
                text: `\`\`\`pavra-app\n${entry.html}\n\`\`\``,
                updatedAt: ISO_1,
              };
              const first = yield* Effect.promise(() =>
                apps.proposeApp(binding.id, SPACE_1, 0, reply, { exclusions: lookup }),
              );
              expect(first.rejected).toBe(entry.expectedReason);
              expect(first.record.proposal).toBeNull();
              expect(first.record.lastResponse).toBe(taskKey(edThread, entry.id));

              // Second call with the same reply is immediately consumed (no loop / no re-rejection)!
              const second = yield* Effect.promise(() =>
                apps.proposeApp(binding.id, SPACE_1, 0, reply, { exclusions: lookup }),
              );
              expect(second.changed).toBe(false);
              expect(second.rejected).toBeUndefined();
              expect(second.record.proposal).toBeNull();
            }

            // 2. publishApp via PavraSpaceService rejects secret HTML AND 60-rule forgotten HTML!
            const runnerWithForgottenHtml = PavraBackgroundRunner.of({
              resolveModel: () => Effect.succeed(null),
              runStructuredJson: (input) =>
                Effect.succeed({
                  ok: true as const,
                  value: Option.getOrThrow(
                    input.decodeOutput({
                      html: longStyleForgottenHtml,
                      summary: "Safe looking summary",
                    }),
                  ),
                  modelSelection: {
                    instanceId: ProviderInstanceId.make("codex"),
                    model: "gpt-test",
                  },
                  stepsUsed: 1,
                  toolCallsMade: 0,
                }),
              runToolLoop: () =>
                Effect.succeed({ ok: false as const, reason: "model_unavailable" as const }),
              getBudgetSnapshot: () => Effect.succeed({} as never),
              cancelBinding: () => Effect.void,
            });
            const harness = buildServiceHarness({
              stateDir,
              secretsDir,
              binding,
              networkRole: "coordinator",
              runner: runnerWithForgottenHtml,
            });

            yield* Effect.gen(function* () {
              const svc = yield* PavraSpaceService.PavraSpaceService;
              const secretPubExit = yield* svc
                .updateApp({
                  threadId: binding.threadId,
                  spaceId: SPACE_1,
                  change: { action: "publishApp", html: scriptSecretHtml },
                })
                .pipe(Effect.exit);
              expect(Exit.isFailure(secretPubExit)).toBe(true);

              const forgottenPubExit = yield* svc
                .updateApp({
                  threadId: binding.threadId,
                  spaceId: SPACE_1,
                  change: { action: "publishApp", html: longStyleForgottenHtml },
                })
                .pipe(Effect.exit);
              expect(Exit.isFailure(forgottenPubExit)).toBe(true);

              // 3. buildProposal rejects runner HTML with 60 <style> rules + <h1>Project Apollo</h1>!
              const proposed = yield* svc.runMcp(binding.threadId, {
                action: "propose",
                requestId: "req-style-runner",
                title: "Clean Board",
                description: "A clean tracker",
                kind: "interactive",
                planPrompt: "Build a clean tracker",
              });
              const proposalId = JSON.parse(proposed.message).proposalId as string;
              const built = yield* svc.buildProposal({ threadId: binding.threadId, proposalId });
              expect(built.status).toBe("ready");
              const createdSpace = (yield* Effect.promise(() => wsStore.read(binding))).spaces.find(
                (s) => s.id === built.spaceId,
              );
              const builtApp = yield* Effect.promise(() =>
                apps.getSpace(binding.id, built.spaceId!, createdSpace?.generation ?? 0),
              );
              // Runner HTML was rejected so ZERO interactive app version was published!
              expect(builtApp.versions).toEqual([]);
            }).pipe(Effect.provide(harness.layer));

            // 4. spaceAppsStore.scrubForgotten (hash-only) catches forgotten text after 60 CSS rules!
            yield* Effect.promise(() =>
              apps.publishApp(binding.id, SPACE_1, 0, {
                html: longStyleForgottenHtml,
                summary: "Unrelated summary",
                updatedAt: ISO_1,
              }),
            );
            const scrubbedApps = yield* Effect.promise(() =>
              apps.scrubForgotten(binding.id, exclStore),
            );
            expect(scrubbedApps).toBe(1);
            expect(
              (yield* Effect.promise(() => apps.getSpace(binding.id, SPACE_1, 0))).versions,
            ).toEqual([]);
          }),
      );

      it.live(
        "P1-4 & P2-3: enforces Side-Chat task isolation, orphan-thread filtering, strict proposal ownership, Side-Chat Forget isolation, and archived/deleted/editor blocking",
        () =>
          Effect.gen(function* () {
            const stateDir = yield* Effect.promise(() => makeTempStateDir());
            yield* Effect.addFinalizer(() =>
              Effect.promise(() => NodeFSP.rm(stateDir, { recursive: true, force: true })),
            );
            const { binding, secretsDir, network } = yield* Effect.promise(() =>
              setupCoordinatorBinding(stateDir),
            );
            const sideA = sideChatThreadId("77777777-7777-4777-8777-777777777777");
            const sideB = sideChatThreadId("88888888-8888-4888-8888-888888888888");
            const archivedSide = sideChatThreadId(SIDE_UUID_ARCHIVED);
            const deletedSide = sideChatThreadId("99999999-9999-4999-8999-999999999999");
            const orphanedRetiredSide = sideChatThreadId("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
            const space = { id: SPACE_1, title: "Shared Space", projectId: null, updatedAt: ISO_1 };
            const editorThread = sideChatThreadId(editorId(binding, space));

            const taskMain = taskKey("task-main");
            const taskSideA = taskKey("task-side-a");
            const taskSideBPrivate = taskKey("task-side-b-private");
            const taskSideBGoalLinked = taskKey("task-side-b-linked");
            const taskOrphaned = taskKey("task-orphaned-retired");

            const wsStore = assistantWorkspaceStore(stateDir);
            const ws = yield* Effect.promise(() => wsStore.read(binding));
            yield* Effect.promise(() =>
              wsStore.write(binding, {
                ...ws,
                revision: ws.revision + 1,
                spaces: [space],
                chats: [
                  {
                    threadId: sideA,
                    title: "Side A",
                    spaceId: null,
                    archived: false,
                    updatedAt: ISO_1,
                  },
                  {
                    threadId: sideB,
                    title: "Side B",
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
                    title: space.title,
                    spaceId: space.id,
                    archived: false,
                    updatedAt: ISO_1,
                  },
                ],
                goals: [
                  {
                    id: GOAL_1,
                    title: "Public Launch Goal",
                    detail: "",
                    spaceId: SPACE_1,
                    completed: false,
                    source: null,
                    updatedAt: ISO_1,
                  },
                ],
                planning: {
                  pending: [],
                  receipts: [],
                  events: [],
                  links: [
                    {
                      goalId: GOAL_1,
                      taskId: taskSideBGoalLinked,
                      title: "Goal-linked Side B task",
                      threadId: sideB,
                    },
                  ],
                },
              }),
            );
            yield* Effect.promise(() =>
              chatPinStore(stateDir).markDeleted(binding.id, deletedSide),
            );

            const ledger = taskLedger(secretsDir, network.id);
            yield* Effect.promise(() =>
              ledger.write({
                version: 1,
                machineId: network.id,
                inbox: [],
                outbox: [
                  {
                    id: taskMain,
                    assistant: binding.threadId,
                    machineId: MEMBER_HOST_ID,
                    text: "Main chat deployment task",
                    status: "completed",
                    attempted: true,
                    returned: true,
                    updatedAt: ISO_1,
                  },
                  {
                    id: taskSideA,
                    assistant: sideA,
                    machineId: MEMBER_HOST_ID,
                    text: "Side A private research task",
                    status: "working",
                    attempted: true,
                    returned: false,
                    updatedAt: ISO_1,
                  },
                  {
                    id: taskSideBPrivate,
                    assistant: sideB,
                    machineId: MEMBER_HOST_ID,
                    text: "Side B secret unlinked task",
                    status: "working",
                    attempted: true,
                    returned: false,
                    updatedAt: ISO_1,
                  },
                  {
                    id: taskSideBGoalLinked,
                    assistant: sideB,
                    machineId: MEMBER_HOST_ID,
                    text: "Side B linked goal task",
                    status: "working",
                    attempted: true,
                    returned: false,
                    updatedAt: ISO_1,
                  },
                  {
                    id: taskOrphaned,
                    assistant: orphanedRetiredSide,
                    machineId: MEMBER_HOST_ID,
                    text: "Orphaned retired thread task",
                    status: "working",
                    attempted: true,
                    returned: false,
                    updatedAt: ISO_1,
                  },
                ],
              }),
            );

            const harness = buildServiceHarness({
              stateDir,
              secretsDir,
              binding,
              coordinatorId: network.id,
              networkRole: "coordinator",
            });

            yield* Effect.gen(function* () {
              const svc = yield* PavraSpaceService.PavraSpaceService;

              // Side A getContext sees ONLY Side A's task (never Main, Side B, or orphaned!).
              const sideACtx = yield* svc.getContext({ threadId: sideA, spaceId: SPACE_1 });
              expect(sideACtx.tasks.map((t) => t.id)).toEqual([taskSideA]);

              // Main getContext sees Main task + goal-linked active Side B task (NEVER unlinked Side A/B or orphaned!).
              const mainCtx = yield* svc.getContext({
                threadId: binding.threadId,
                spaceId: SPACE_1,
              });
              expect(new Set(mainCtx.tasks.map((t) => t.id))).toEqual(
                new Set([taskMain, taskSideBGoalLinked]),
              );
              expect(mainCtx.tasks.some((t) => t.id === taskSideBPrivate)).toBe(false);
              expect(mainCtx.tasks.some((t) => t.id === taskSideA)).toBe(false);
              expect(mainCtx.tasks.some((t) => t.id === taskOrphaned)).toBe(false);

              // Proposals isolation: Side A proposal invisible to Main Chat and Side B across subscribeProposals, list, status, build, dismiss!
              const propA = yield* svc.runMcp(sideA, {
                action: "propose",
                requestId: "req-side-a-private",
                title: "Side A Private Space",
                description: "Private to Side A",
                kind: "markdown",
                planPrompt: "Private plan",
              });
              const propAId = JSON.parse(propA.message).proposalId as string;

              const mainList = JSON.parse(
                (yield* svc.runMcp(binding.threadId, { action: "list" })).message,
              );
              expect(
                mainList.proposals.some((p: { proposalId: string }) => p.proposalId === propAId),
              ).toBe(false);
              const sideBList = JSON.parse((yield* svc.runMcp(sideB, { action: "list" })).message);
              expect(
                sideBList.proposals.some((p: { proposalId: string }) => p.proposalId === propAId),
              ).toBe(false);
              const sideAList = JSON.parse((yield* svc.runMcp(sideA, { action: "list" })).message);
              expect(
                sideAList.proposals.some((p: { proposalId: string }) => p.proposalId === propAId),
              ).toBe(true);

              const mainSnap = yield* Stream.runHead(svc.subscribeProposals(binding.threadId));
              expect(Option.isSome(mainSnap)).toBe(true);
              if (Option.isSome(mainSnap)) {
                expect(mainSnap.value.proposals.some((p) => p.proposalId === propAId)).toBe(false);
              }
              const mainStatusExit = yield* svc
                .runMcp(binding.threadId, { action: "status", proposalId: propAId })
                .pipe(Effect.exit);
              expect(Exit.isFailure(mainStatusExit)).toBe(true);
              const mainBuildExit = yield* svc
                .buildProposal({ threadId: binding.threadId, proposalId: propAId })
                .pipe(Effect.exit);
              expect(Exit.isFailure(mainBuildExit)).toBe(true);
              const mainDismissExit = yield* svc
                .dismissProposal({ threadId: binding.threadId, proposalId: propAId })
                .pipe(Effect.exit);
              expect(Exit.isFailure(mainDismissExit)).toBe(true);

              // P2-3: Archived Side Chat, Deleted Side Chat, AND Space Editor thread MUST be blocked on getContext, subscribeApp, and updateApp!
              for (const blockedThread of [archivedSide, deletedSide, editorThread]) {
                const ctxExit = yield* svc
                  .getContext({ threadId: blockedThread, spaceId: SPACE_1 })
                  .pipe(Effect.exit);
                expect(Exit.isFailure(ctxExit)).toBe(true);

                const subExit = yield* Stream.runHead(
                  svc.subscribeApp(blockedThread, SPACE_1),
                ).pipe(Effect.exit);
                expect(Exit.isFailure(subExit)).toBe(true);

                const updExit = yield* svc
                  .updateApp({
                    threadId: blockedThread,
                    spaceId: SPACE_1,
                    change: { action: "setState", state: { k: "v" } },
                  })
                  .pipe(Effect.exit);
                expect(Exit.isFailure(updExit)).toBe(true);
              }
            }).pipe(Effect.provide(harness.layer));

            // P1-4 Side-Chat Forget isolation: Side A Forget MUST NOT wipe Main Chat's published Space app versions or Space state!
            yield* Effect.promise(() =>
              spaceAppsStore(stateDir).publishApp(binding.id, SPACE_1, 0, {
                html: "<main>Shared Phoenix Dashboard</main>",
                summary: "Phoenix tracker",
                updatedAt: ISO_1,
              }),
            );
            yield* Effect.promise(() =>
              spaceStateStore(stateDir).setState(
                binding.id,
                SPACE_1,
                { project: "Phoenix Dashboard" },
                ISO_1,
              ),
            );
            yield* Effect.promise(() =>
              spaceProposalsStore(stateDir).propose(binding.id, {
                requestId: "req-main-phoenix",
                originThreadId: binding.threadId,
                title: "Main Phoenix Space",
                description: "Main chat proposal",
                kind: "interactive",
                planPrompt: "Phoenix dashboard for Main",
                nowIso: ISO_1,
              }),
            );
            yield* Effect.promise(() =>
              spaceProposalsStore(stateDir).propose(binding.id, {
                requestId: "req-side-a-phoenix",
                originThreadId: sideA,
                title: "Side A Phoenix Space",
                description: "Side A proposal",
                kind: "interactive",
                planPrompt: "Phoenix dashboard for Side A",
                nowIso: ISO_1,
              }),
            );

            // Seed a Side A private note matching "Phoenix" so Side A Forget has a target
            const sideAConvFile = yield* Effect.promise(async () => {
              const mod = await import("./journalStore.ts");
              return mod.conversationFile(stateDir, binding, sideA);
            });
            const curSideConv = yield* Effect.promise(() => sideAConvFile.read());
            yield* Effect.promise(() =>
              sideAConvFile.write({
                ...curSideConv,
                sequence: curSideConv.sequence + 1,
                notes: [
                  {
                    id: taskKey("note-side-a-phoenix"),
                    summary: "Phoenix Dashboard notes in Side A",
                    updatedAt: ISO_1,
                    source: { kind: "message", threadId: sideA, messageId: "m-side-a" },
                  },
                ],
              }),
            );

            const sideForgetPlan = yield* Effect.promise(() =>
              buildForgetPlan({
                stateDir,
                binding,
                threadId: sideA,
                query: "Phoenix",
                nowIso: ISO_2,
              }),
            );
            expect(sideForgetPlan.scope).toBe("side");
            yield* Effect.promise(() =>
              executeForgetSweep({
                stateDir,
                binding,
                storedPlan: sideForgetPlan,
                targetIds: sideForgetPlan.targets.map((t) => t.targetId),
                nowIso: ISO_2,
              }),
            );

            // Main Space app version, Main Space state, AND Main proposal MUST survive Side A Forget!
            expect(
              (yield* Effect.promise(() =>
                spaceAppsStore(stateDir).getSpace(binding.id, SPACE_1, 0),
              )).versions.length,
            ).toBe(1);
            expect(
              (yield* Effect.promise(() =>
                spaceStateStore(stateDir).readState(binding.id, SPACE_1),
              )).state,
            ).toEqual({ project: "Phoenix Dashboard" });
            const remainingProposals = (yield* Effect.promise(() =>
              spaceProposalsStore(stateDir).read(binding.id),
            )).proposals;
            expect(remainingProposals.some((p) => p.requestId === "req-main-phoenix")).toBe(true);
            expect(remainingProposals.some((p) => p.requestId === "req-side-a-phoenix")).toBe(
              false,
            );
          }),
      );

      it.live(
        "P1-5 & P3-2: enforces atomic dismiss vs building/ready, buildAttemptId fencing against stale complete/fail, and zero-orphan rollback on mid-flight Forget before AND after Space creation",
        () =>
          Effect.gen(function* () {
            const stateDir = yield* Effect.promise(() => makeTempStateDir());
            yield* Effect.addFinalizer(() =>
              Effect.promise(() => NodeFSP.rm(stateDir, { recursive: true, force: true })),
            );
            const { binding, secretsDir } = yield* Effect.promise(() =>
              setupCoordinatorBinding(stateDir),
            );
            const props = spaceProposalsStore(stateDir);
            const wsStore = assistantWorkspaceStore(stateDir);

            // 1. Atomic dismiss rejection during building & ready + buildAttemptId fencing!
            const p1 = yield* Effect.promise(() =>
              props.propose(binding.id, {
                requestId: "req-atomic-fence",
                originThreadId: binding.threadId,
                title: "Atomic Fence Space",
                description: "Tests attempt token fencing",
                kind: "markdown",
                planPrompt: "Plan",
                nowIso: ISO_1,
              }),
            );
            const attempt1 = yield* Effect.promise(() =>
              props.tryBeginBuild(binding.id, p1.proposal.proposalId, { nowIso: ISO_1 }),
            );
            expect(attempt1.status).toBe("started");
            const token1 = attempt1.status === "started" ? attempt1.buildAttemptId : "";

            // Dismissing while building MUST be rejected atomically!
            const dismissWhileBuilding = yield* Effect.promise(() =>
              props.dismiss(binding.id, p1.proposal.proposalId, ISO_2),
            );
            expect(dismissWhileBuilding.status).toBe("building");

            // Stale TTL takeover issues attempt2 with a NEW buildAttemptId!
            const attempt2 = yield* Effect.promise(() =>
              props.tryBeginBuild(binding.id, p1.proposal.proposalId, {
                nowIso: ISO_STALE,
                nowMs: Date.parse(ISO_STALE),
                staleBuildingMs: STALE_SPACE_PROPOSAL_BUILDING_MS,
              }),
            );
            expect(attempt2.status).toBe("started");
            const token2 = attempt2.status === "started" ? attempt2.buildAttemptId : "";
            expect(token2).not.toBe(token1);

            // Stale attempt1 calling failBuild OR completeBuild MUST be a strict no-op!
            expect(
              yield* Effect.promise(() =>
                props.failBuild(binding.id, p1.proposal.proposalId, {
                  buildAttemptId: token1,
                  error: "stale failure",
                  nowIso: ISO_STALE,
                }),
              ),
            ).toBeNull();
            expect(
              yield* Effect.promise(() =>
                props.completeBuild(binding.id, p1.proposal.proposalId, {
                  buildAttemptId: token1,
                  spaceId: SPACE_1,
                  nowIso: ISO_STALE,
                }),
              ),
            ).toBeNull();

            // Active attempt2 completes cleanly!
            const completed = yield* Effect.promise(() =>
              props.completeBuild(binding.id, p1.proposal.proposalId, {
                buildAttemptId: token2,
                spaceId: SPACE_1,
                nowIso: ISO_STALE,
              }),
            );
            expect(completed?.status).toBe("ready");

            // Dismissing a ready proposal MUST be rejected atomically!
            const dismissWhenReady = yield* Effect.promise(() =>
              props.dismiss(binding.id, p1.proposal.proposalId, ISO_STALE),
            );
            expect(dismissWhenReady.status).toBe("ready");

            // Dismissed proposal can NEVER be resurrected to ready or failed!
            const p2 = yield* Effect.promise(() =>
              props.propose(binding.id, {
                requestId: "req-never-resurrect",
                originThreadId: binding.threadId,
                title: "Dismissed Proposal",
                description: "Never resurrects",
                kind: "markdown",
                planPrompt: "Plan",
                nowIso: ISO_1,
              }),
            );
            const dismissed = yield* Effect.promise(() =>
              props.dismiss(binding.id, p2.proposal.proposalId, ISO_2),
            );
            expect(dismissed.status).toBe("dismissed");
            expect(
              yield* Effect.promise(() =>
                props.completeBuild(binding.id, p2.proposal.proposalId, {
                  buildAttemptId: token2,
                  spaceId: SPACE_1,
                  nowIso: ISO_3,
                }),
              ),
            ).toBeNull();
            expect(
              yield* Effect.promise(() =>
                props.failBuild(binding.id, p2.proposal.proposalId, {
                  buildAttemptId: token2,
                  error: "late error",
                  nowIso: ISO_3,
                }),
              ),
            ).toBeNull();
            const p2Final = (yield* Effect.promise(() => props.read(binding.id))).proposals.find(
              (p) => p.proposalId === p2.proposal.proposalId,
            );
            expect(p2Final?.status).toBe("dismissed");

            // 2. Mid-flight Forget during PavraBackgroundRunner (BEFORE Space creation) -> ZERO Space & ZERO Editor created!
            const pRunnerForget = yield* Effect.promise(() =>
              props.propose(binding.id, {
                requestId: "req-forget-in-runner",
                originThreadId: binding.threadId,
                title: "Project Nebula Secret Space",
                description: "Forgotten during runner",
                kind: "interactive",
                planPrompt: "Build Project Nebula dashboard",
                nowIso: ISO_1,
              }),
            );
            const versionStore = memoryVersionStore(stateDir);
            const forgetRunner = PavraBackgroundRunner.of({
              resolveModel: () => Effect.succeed(null),
              runStructuredJson: (input) =>
                Effect.gen(function* () {
                  // Trigger Forget exclusion mid-flight while runner is executing!
                  yield* Effect.promise(() =>
                    versionStore.writeExclusions({
                      version: 1,
                      bindingId: binding.id,
                      exclusions: [
                        {
                          id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
                          scopeKey: `binding:${binding.id}`,
                          contentHash: fingerprintMemoryContent("Project Nebula"),
                          normalizedV2: true,
                          createdAt: ISO_2,
                        },
                      ],
                    }),
                  );
                  return {
                    ok: true as const,
                    value: Option.getOrThrow(
                      input.decodeOutput({
                        html: "<div>Project Nebula</div>",
                        summary: "Nebula",
                      }),
                    ),
                    modelSelection: {
                      instanceId: ProviderInstanceId.make("codex"),
                      model: "gpt-test",
                    },
                    stepsUsed: 1,
                    toolCallsMade: 0,
                  };
                }),
              runToolLoop: () =>
                Effect.succeed({ ok: false as const, reason: "model_unavailable" as const }),
              getBudgetSnapshot: () => Effect.succeed({} as never),
              cancelBinding: () => Effect.void,
            });
            const runnerForgetHarness = buildServiceHarness({
              stateDir,
              secretsDir,
              binding,
              networkRole: "coordinator",
              runner: forgetRunner,
            });
            const runnerForgetExit = yield* Effect.gen(function* () {
              const svc = yield* PavraSpaceService.PavraSpaceService;
              return yield* svc.buildProposal({
                threadId: binding.threadId,
                proposalId: pRunnerForget.proposal.proposalId,
              });
            }).pipe(Effect.provide(runnerForgetHarness.layer), Effect.exit);
            expect(Exit.isFailure(runnerForgetExit)).toBe(true);
            const wsAfterRunnerForget = yield* Effect.promise(() => wsStore.read(binding));
            expect(wsAfterRunnerForget.spaces).toEqual([]);
            expect(wsAfterRunnerForget.chats).toEqual([]);

            // 3. Failure AFTER Space + Editor creation (during sendToThread) rolls back Space AND Editor cleanly!
            const pPostCreateFail = yield* Effect.promise(() =>
              props.propose(binding.id, {
                requestId: "req-post-create-fail",
                originThreadId: binding.threadId,
                title: "Rollback Target Space",
                description: "Send fails after Space & Editor creation",
                kind: "markdown",
                planPrompt: "Plan",
                nowIso: ISO_1,
              }),
            );
            const sendFailHarness = buildServiceHarness({
              stateDir,
              secretsDir,
              binding,
              networkRole: "coordinator",
              sendShouldFail: true,
            });
            const sendFailExit = yield* Effect.gen(function* () {
              const svc = yield* PavraSpaceService.PavraSpaceService;
              return yield* svc.buildProposal({
                threadId: binding.threadId,
                proposalId: pPostCreateFail.proposal.proposalId,
              });
            }).pipe(Effect.provide(sendFailHarness.layer), Effect.exit);
            expect(Exit.isFailure(sendFailExit)).toBe(true);
            const wsAfterSendFail = yield* Effect.promise(() => wsStore.read(binding));
            expect(wsAfterSendFail.spaces).toEqual([]);
            expect(wsAfterSendFail.chats).toEqual([]);
          }),
      );

      it.live(
        "P1-6: accepts user-confirmed pavra-space-proposal-msg-* seeds for BOTH ```pavra-app (PavraSpaceService) and ```pavra-page (PavraJournalService) while excluding generic server notices",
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
            const space = {
              id: SPACE_1,
              title: "Seeded Studio",
              projectId: null,
              updatedAt: ISO_1,
            };
            const edThread = sideChatThreadId(editorId(binding, space));
            const ws = yield* Effect.promise(() => wsStore.read(binding));
            yield* Effect.promise(() =>
              wsStore.write(binding, {
                ...ws,
                revision: ws.revision + 1,
                spaces: [space],
                chats: [
                  {
                    threadId: edThread,
                    title: space.title,
                    spaceId: space.id,
                    archived: false,
                    updatedAt: ISO_1,
                  },
                ],
              }),
            );

            const runProposal = RunId.make("run-proposal-seed");
            const runGenericServer = RunId.make("run-generic-server");
            const proposalTimeline: OrchestrationV2ProjectedTurnItem[] = [
              {
                position: 0,
                visibility: "local",
                sourceThreadId: edThread,
                sourceItemId: TurnItemId.make("ti-1"),
                item: {
                  id: TurnItemId.make("ti-1"),
                  type: "user_message",
                  threadId: edThread,
                  runId: runProposal,
                  messageId: MessageId.make(`pavra-space-proposal-msg-${"a".repeat(64)}`),
                  text: "Build this Space",
                  createdBy: "agent",
                  creationSource: "server",
                  status: "completed",
                  updatedAt: DateTime.makeUnsafe(Date.parse(ISO_1)),
                } as never,
              },
              {
                position: 1,
                visibility: "local",
                sourceThreadId: edThread,
                sourceItemId: TurnItemId.make("ti-2"),
                item: {
                  id: TurnItemId.make("ti-2"),
                  type: "assistant_message",
                  threadId: edThread,
                  runId: runProposal,
                  messageId: MessageId.make("msg-seeded-app-and-page"),
                  text: [
                    "Here are both proposals:",
                    "```pavra-page",
                    "# Seeded Checklist",
                    "- [ ] Step 1",
                    "```",
                    "```pavra-app",
                    "<!-- summary: Seeded interactive app -->",
                    "<main>Seeded Live App</main>",
                    "```",
                  ].join("\n"),
                  streaming: false,
                  status: "completed",
                  updatedAt: DateTime.makeUnsafe(Date.parse(ISO_2)),
                } as never,
              },
              // Generic server notice (NOT pavra-space-proposal-msg-*) MUST stay excluded!
              {
                position: 2,
                visibility: "local",
                sourceThreadId: edThread,
                sourceItemId: TurnItemId.make("ti-3"),
                item: {
                  id: TurnItemId.make("ti-3"),
                  type: "user_message",
                  threadId: edThread,
                  runId: runGenericServer,
                  messageId: MessageId.make("pavra-server-notice-1"),
                  text: "Unprompted notice",
                  createdBy: "agent",
                  creationSource: "server",
                  status: "completed",
                  updatedAt: DateTime.makeUnsafe(Date.parse(ISO_2)),
                } as never,
              },
              {
                position: 3,
                visibility: "local",
                sourceThreadId: edThread,
                sourceItemId: TurnItemId.make("ti-4"),
                item: {
                  id: TurnItemId.make("ti-4"),
                  type: "assistant_message",
                  threadId: edThread,
                  runId: runGenericServer,
                  messageId: MessageId.make("msg-generic-ignored"),
                  text: "```pavra-app\n<main>SHOULD BE IGNORED</main>\n```",
                  streaming: false,
                  status: "completed",
                  updatedAt: DateTime.makeUnsafe(Date.parse(ISO_3)),
                } as never,
              },
            ];

            // Default completedExchanges (used by digesting/memory) MUST exclude BOTH server messages!
            expect(completedExchanges(edThread, proposalTimeline)).toEqual([]);
            // Opt-in allowSpaceProposalSeeds accepts ONLY pavra-space-proposal-msg-*!
            const allowedExchanges = completedExchanges(edThread, proposalTimeline, {
              allowSpaceProposalSeeds: true,
            });
            expect(allowedExchanges.length).toBe(1);
            expect(allowedExchanges[0]?.answer.messageId).toBe("msg-seeded-app-and-page");

            // End-to-end PavraSpaceService.subscribeApp extracts ```pavra-app from seeded exchange!
            const spaceHarness = buildServiceHarness({
              stateDir,
              secretsDir,
              binding,
              networkRole: "coordinator",
            });
            spaceHarness.timelines.set(edThread, proposalTimeline);
            const appSnap = yield* Effect.gen(function* () {
              const svc = yield* PavraSpaceService.PavraSpaceService;
              return yield* Stream.runHead(svc.subscribeApp(binding.threadId, SPACE_1));
            }).pipe(Effect.provide(spaceHarness.layer));
            expect(Option.isSome(appSnap)).toBe(true);
            if (Option.isSome(appSnap)) {
              expect(appSnap.value.proposal?.messageId).toBe("msg-seeded-app-and-page");
              expect(appSnap.value.proposal?.html).toContain("Seeded Live App");
              expect(appSnap.value.proposal?.html).not.toContain("SHOULD BE IGNORED");
            }

            // End-to-end PavraJournalService.subscribePage extracts ```pavra-page from seeded exchange!
            const fakeJournalAssistant = PavraAssistant.of({
              ...spaceHarness.assistant,
              commitPage: (_tid, page) =>
                Effect.promise(async () => {
                  await pageFile(stateDir, binding, space).write(page);
                  return true;
                }),
            });
            const journalLayer = Layer.effect(
              PavraJournalService,
              PavraJournalServiceModule.make,
            ).pipe(
              Layer.provide(
                Layer.mergeAll(
                  NodeServices.layer,
                  NodeCrypto.layer,
                  Layer.succeed(ServerConfig, { stateDir, secretsDir } as never),
                  Layer.succeed(PavraAssistant, fakeJournalAssistant),
                  Layer.succeed(
                    PavraTaskEngine,
                    PavraTaskEngine.of({ subscribe: () => Stream.make([]) } as never),
                  ),
                  Layer.succeed(ThreadManagementService, {
                    getTimelinePage: (tid: ThreadId) =>
                      Effect.succeed({
                        items: tid === edThread ? proposalTimeline : [],
                        nextBeforePosition: null,
                      }),
                  } as never),
                  Layer.succeed(JournalWriter.JournalWriter, {
                    write: () => Effect.succeed([]),
                  }),
                ),
              ),
            );
            const pageSnap = yield* Effect.gen(function* () {
              const journal = yield* PavraJournalService;
              return yield* Stream.runHead(journal.subscribePage(binding.threadId, SPACE_1));
            }).pipe(Effect.provide(journalLayer));
            expect(Option.isSome(pageSnap)).toBe(true);
            if (Option.isSome(pageSnap)) {
              expect(pageSnap.value.proposal?.messageId).toBe("msg-seeded-app-and-page");
              expect(pageSnap.value.proposal?.content).toContain("# Seeded Checklist");
            }
          }),
      );

      it.live(
        "P2-4: PavraMemoryService exportSpaceHtml wraps Interactive Space with buildSandboxedSpaceDocument (readOnly, offline window.pavraSpace, single valid document, hostile tags stripped)",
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
            const space = { id: SPACE_1, title: "Budget App", projectId: null, updatedAt: ISO_1 };
            const ws = yield* Effect.promise(() => wsStore.read(binding));
            yield* Effect.promise(() =>
              wsStore.write(binding, {
                ...ws,
                revision: ws.revision + 1,
                spaces: [space],
              }),
            );
            yield* Effect.promise(() =>
              spaceAppsStore(stateDir).publishApp(binding.id, SPACE_1, 0, {
                html: `<!doctype html><html><head><meta data-http-equiv="safe" http-equiv="refresh" content="0;url=https://evil.test/"><style>body{padding:12px}</style></head><body><main id="app">Budget v1</main><script>window.pavraSpace.getContext();</script></body></html>`,
                summary: "Budget tracker",
                updatedAt: ISO_1,
              }),
            );

            const memLayer = Layer.effect(
              PavraMemoryServiceModule.PavraMemoryService,
              PavraMemoryServiceModule.make,
            ).pipe(
              Layer.provide(
                Layer.mergeAll(
                  NodeServices.layer,
                  NodeCrypto.layer,
                  Layer.succeed(ServerConfig, { stateDir, secretsDir } as never),
                  Layer.succeed(PavraAssistant, {
                    network: null,
                    resolve: () => Effect.succeed(binding),
                    resolvePersonalConversation: (tid: ThreadId) =>
                      Effect.succeed({
                        binding,
                        projectId: binding.projectId,
                        archived: false,
                        threadId: tid,
                      }),
                  } as never),
                  Layer.succeed(ThreadManagementService, {
                    getTimelinePage: () =>
                      Effect.succeed({ items: [], hasMore: false, hasEarlier: false }),
                    getThreadShell: () => Effect.succeed(null),
                  } as never),
                  Layer.succeed(JournalWriter.JournalWriter, {
                    write: () => Effect.succeed([]),
                  }),
                ),
              ),
            );

            const exported = yield* Effect.gen(function* () {
              const mem = yield* PavraMemoryServiceModule.PavraMemoryService;
              return yield* mem.command({
                action: "exportSpaceHtml",
                threadId: binding.threadId,
                spaceId: SPACE_1,
              });
            }).pipe(Effect.provide(memLayer));

            expect(exported.kind).toBe("spaceHtml");
            if (exported.kind === "spaceHtml") {
              // Single valid HTML document — NEVER nested `<body><!doctype html>`!
              expect(exported.html.match(/<!doctype html>/giu)?.length).toBe(1);
              expect(exported.html.match(/<head>/giu)?.length).toBe(1);
              expect(exported.html.match(/<body>/giu)?.length).toBe(1);
              expect(exported.html).toContain(
                `<head><meta http-equiv="Content-Security-Policy" content="${PAVRA_SPACE_STRICT_CSP}">`,
              );
              expect(exported.html).toContain('"readOnly":true');
              expect(exported.html).toContain('"goals":[]');
              expect(exported.html).toContain('"tasks":[]');
              expect(exported.html).toContain("window.pavraSpace");
              expect(exported.html).toContain("Budget v1");
              expect(exported.html).toContain("body{padding:12px}");
              expect(exported.html.toLowerCase()).not.toContain("evil.test");
            }
          }),
      );
    });

    describe("8. Round 2 Re-Review security, rollback fencing, CJK chunking, Side Chat isolation & bonus cleanups", () => {
      it("P1-1: closes WHATWG HTML5 comment/leading-=/foreign-content/RCDATA parser differentials, prevents tag reassembly, fails closed on non-stabilizing markup, and catches entity-encoded comment differentials", () => {
        const payloads = [
          `<!--><meta http-equiv="refresh" content="0;url=https://evil.test/"><iframe src="https://evil.test/"></iframe><!-- -->`,
          `<!---><meta http-equiv="refresh" content="0;url=https://evil.test/"><!-- -->`,
          `<!--x--!><meta http-equiv="refresh" content="0;url=https://evil.test/"><!-- -->`,
          `<div ="><meta http-equiv='refresh' content='0;url=https://evil.test/'>">`,
          `<svg><script/></svg><meta http-equiv="refresh" content="0;url=https://evil.test/"><iframe src="https://evil.test/"></iframe>`,
          `<svg><style/></svg><base href="https://evil.test/"><form action="https://evil.test/"></form>`,
          `<math><script/></math><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
          `<textarea><script></textarea><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
          `<title><script></title><iframe src="https://evil.test/"></iframe>`,
          `<xmp><script></xmp><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
          `<noembed><script></noembed><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
          `<noframes><script></noframes><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
          `<noscript><script></noscript><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
        ];

        for (const payload of payloads) {
          const sanitized = sanitizeInteractiveSpaceHtml(`<main>Safe</main>${payload}`);
          expect(sanitized).toContain("<main>Safe</main>");
          expect(sanitized.toLowerCase()).not.toContain("evil.test");
          expect(sanitized.toLowerCase()).not.toContain("http-equiv");
          expect(sanitized.toLowerCase()).not.toContain("<iframe");
          expect(sanitized.toLowerCase()).not.toContain("<base");
          expect(sanitized.toLowerCase()).not.toContain("<form");

          const doc = buildSandboxedSpaceDocument({
            html: `<main>Safe</main>${payload}`,
            bridgeToken: "tok-re-review",
            initialContext: makeSpaceContext(),
            platform: "web",
          });
          expect(doc.toLowerCase()).not.toContain("evil.test");
        }

        // Nested tag-in-tag payloads (`deep8`, `deep70`) NEVER manufacture `<meta>` or `<base>`
        // tags in WHATWG HTML5 (`parse5`): malformed tag wrappers are unwrapped into inert text!
        const deep8 =
          '<m<b<b<b<b<b<b<b<base>ase>ase>ase>ase>ase>ase>ase>eta http-equiv="refresh" content="0;url=https://evil.test/">';
        const deep70 =
          "<m" +
          "<b".repeat(70) +
          "<base>" +
          "ase>".repeat(70) +
          'eta http-equiv="refresh" content="0;url=https://evil.test/">';
        for (const nestedPayload of [deep8, deep70]) {
          const sanitizedNested = sanitizeInteractiveSpaceHtml(`<main>Safe</main>${nestedPayload}`);
          expect(sanitizedNested).toContain("<main>Safe</main>");
          expect(sanitizedNested.toLowerCase()).not.toContain("<meta");
          expect(sanitizedNested.toLowerCase()).not.toContain("<base");
        }

        // Unclosed double-escaped `<script><!--<script>` (which would swallow subsequent
        // `</head><body>` markup!) is pruned cleanly, while benign multi-newline `<pre>` survives!
        expect(sanitizeInteractiveSpaceHtml(`<script><!--<script>`)).toBe("");
        expect(sanitizeInteractiveSpaceHtml(`<pre>\n\n\n\n\nhello</pre>`)).toContain("hello");
        const prunedScriptDoc = buildSandboxedSpaceDocument({
          html: `<script><!--<script>`,
          bridgeToken: "tok-pruned-script",
          initialContext: makeSpaceContext(),
          platform: "web",
        });
        expect(prunedScriptDoc).toContain(
          `<head><meta http-equiv="Content-Security-Policy" content="${PAVRA_SPACE_STRICT_CSP}">`,
        );
        expect(prunedScriptDoc).not.toContain(`<!--<script>`);
        expect(prunedScriptDoc).toContain("<body></body>");

        // Entity-encoded secrets & hash-only forgotten phrases after HTML5 abrupt/bang comments
        // MUST be caught by htmlMatchesSecretOrExclusion!
        const apolloLookup = {
          contentHashes: new Set([fingerprintMemoryContent("Project Apollo")]),
          sourceHandleHashes: new Set<string>(),
        };
        expect(
          htmlMatchesSecretOrExclusion("<!--><p>&#115;k-ant-secret1234567890</p>", apolloLookup),
        ).toEqual({ matched: true, reason: "secret" });
        expect(
          htmlMatchesSecretOrExclusion("<!---><p>&#115;k-ant-secret1234567890</p>", apolloLookup),
        ).toEqual({ matched: true, reason: "secret" });
        expect(
          htmlMatchesSecretOrExclusion(
            "<!--x--!><p>&#115;k-ant-secret1234567890</p>",
            apolloLookup,
          ),
        ).toEqual({ matched: true, reason: "secret" });
        expect(
          htmlMatchesSecretOrExclusion("<!--><p>&#80;roject &#65;pollo</p>", apolloLookup),
        ).toEqual({ matched: true, reason: "excluded" });
        expect(
          htmlMatchesSecretOrExclusion('<div ="><p>&#80;roject &#65;pollo</p>">', apolloLookup),
        ).toEqual({ matched: true, reason: "excluded" });
      });

      it.live(
        "P1-2: fences rollbackCreatedSpace by buildAttemptId so stale attempt A1 exiting AFTER retry A2 reached ready (or while A2 is building) leaves A2's Space, Editor, apps, state, and ready proposal intact",
        () =>
          Effect.gen(function* () {
            const stateDir = yield* Effect.promise(() => makeTempStateDir());
            yield* Effect.addFinalizer(() =>
              Effect.promise(() => NodeFSP.rm(stateDir, { recursive: true, force: true })),
            );
            const { binding, secretsDir } = yield* Effect.promise(() =>
              setupCoordinatorBinding(stateDir),
            );
            const props = spaceProposalsStore(stateDir);
            const wsStore = assistantWorkspaceStore(stateDir);
            const apps = spaceAppsStore(stateDir);
            const st = spaceStateStore(stateDir);

            // 1. Direct unit check of canRollbackBuildAttempt ownership semantics
            const pUnit = yield* Effect.promise(() =>
              props.propose(binding.id, {
                requestId: "req-rollback-unit",
                originThreadId: binding.threadId,
                title: "Rollback Unit Space",
                description: "Direct ownership check",
                kind: "markdown",
                planPrompt: "Plan",
                nowIso: ISO_1,
              }),
            );
            const b1 = yield* Effect.promise(() =>
              props.tryBeginBuild(binding.id, pUnit.proposal.proposalId, { nowIso: ISO_1 }),
            );
            const tok1 = b1.status === "started" ? b1.buildAttemptId : "";
            expect(
              yield* Effect.promise(() =>
                props.canRollbackBuildAttempt(binding.id, pUnit.proposal.proposalId, tok1, SPACE_1),
              ),
            ).toBe(true);
            const b2 = yield* Effect.promise(() =>
              props.tryBeginBuild(binding.id, pUnit.proposal.proposalId, {
                nowIso: ISO_STALE,
                nowMs: Date.parse(ISO_STALE),
                staleBuildingMs: STALE_SPACE_PROPOSAL_BUILDING_MS,
              }),
            );
            const tok2 = b2.status === "started" ? b2.buildAttemptId : "";
            // Superseded attempt tok1 MUST NOT roll back while tok2 owns building!
            expect(
              yield* Effect.promise(() =>
                props.canRollbackBuildAttempt(binding.id, pUnit.proposal.proposalId, tok1, SPACE_1),
              ),
            ).toBe(false);
            expect(
              yield* Effect.promise(() =>
                props.canRollbackBuildAttempt(binding.id, pUnit.proposal.proposalId, tok2, SPACE_1),
              ),
            ).toBe(true);
            yield* Effect.promise(() =>
              props.completeBuild(binding.id, pUnit.proposal.proposalId, {
                buildAttemptId: tok2,
                spaceId: SPACE_1,
                nowIso: ISO_STALE,
              }),
            );
            // Neither tok1 nor tok2 may roll back once proposal is ready!
            expect(
              yield* Effect.promise(() =>
                props.canRollbackBuildAttempt(binding.id, pUnit.proposal.proposalId, tok1, SPACE_1),
              ),
            ).toBe(false);
            expect(
              yield* Effect.promise(() =>
                props.canRollbackBuildAttempt(binding.id, pUnit.proposal.proposalId, tok2, SPACE_1),
              ),
            ).toBe(false);
            // Missing proposal (e.g. forgotten/pruned) returns true for its own orphan spaceId,
            // while still protecting a spaceId owned by another ready proposal!
            expect(
              yield* Effect.promise(() =>
                props.canRollbackBuildAttempt(
                  binding.id,
                  "f".repeat(64),
                  tok1,
                  "99999999-9999-4999-8999-999999999999",
                ),
              ),
            ).toBe(true);
            expect(
              yield* Effect.promise(() =>
                props.canRollbackBuildAttempt(binding.id, "f".repeat(64), tok1, SPACE_1),
              ),
            ).toBe(false);

            // 2. End-to-end concurrent race (A1 exits AFTER A2 reached "ready"):
            // A1 creates Space & Editor, stalls in sendToThread, A2 takes over after stale TTL
            // and reaches "ready", then A1 wakes up & fails!
            const pRace = yield* Effect.promise(() =>
              props.propose(binding.id, {
                requestId: "req-stale-a1-after-a2-ready",
                originThreadId: binding.threadId,
                title: "Concurrent Retry Space",
                description: "Stale attempt must not destroy ready Space",
                kind: "markdown",
                planPrompt: "Plan",
                nowIso: ISO_1,
              }),
            );
            const a1EnteredSend = yield* Deferred.make<void>();
            const releaseA1 = yield* Deferred.make<void>();
            let sendCalls = 0;

            const raceHarness = buildServiceHarness({
              stateDir,
              secretsDir,
              binding,
              networkRole: "coordinator",
              sendHook: () =>
                Effect.gen(function* () {
                  sendCalls += 1;
                  if (sendCalls === 1) {
                    // Attempt A1 stalls here AFTER creating Space & Space Editor!
                    yield* Deferred.succeed(a1EnteredSend, undefined);
                    yield* Deferred.await(releaseA1);
                    return yield* new OrchestrationDispatchCommandError({
                      message: "Stale attempt A1 timed out",
                    });
                  }
                }),
            });

            yield* Effect.gen(function* () {
              const svc = yield* PavraSpaceService.PavraSpaceService;
              const fiberA1 = yield* Effect.forkChild(
                svc.buildProposal({
                  threadId: binding.threadId,
                  proposalId: pRace.proposal.proposalId,
                }),
              );
              // Wait until A1 has created Space + Editor and paused inside sendToThread.
              yield* Deferred.await(a1EnteredSend);

              // Retry A2 takes over via stale TTL and completes cleanly to "ready"!
              const staleNowMs =
                DateTime.toEpochMillis(yield* DateTime.now) +
                STALE_SPACE_PROPOSAL_BUILDING_MS +
                60_000;
              const a2Result = yield* svc.buildProposal(
                {
                  threadId: binding.threadId,
                  proposalId: pRace.proposal.proposalId,
                },
                {
                  nowMs: staleNowMs,
                  staleBuildingMs: STALE_SPACE_PROPOSAL_BUILDING_MS,
                },
              );
              expect(a2Result.status).toBe("ready");
              expect(a2Result.spaceId).toBeTruthy();
              expect(a2Result.editorThreadId).toBeTruthy();
              const readySpaceId = a2Result.spaceId!;
              const readyEditorId = a2Result.editorThreadId!;

              // Persist app & state on A2's live Space to verify A1 does not delete sidecars either!
              const wsNow = yield* Effect.promise(() => wsStore.read(binding));
              const readySpace = wsNow.spaces.find((s) => s.id === readySpaceId);
              expect(readySpace).toBeDefined();
              yield* Effect.promise(() =>
                apps.publishApp(binding.id, readySpaceId, readySpace!.generation ?? 0, {
                  html: "<main>Live A2 Space</main>",
                  updatedAt: ISO_2,
                }),
              );
              yield* Effect.promise(() =>
                st.setState(binding.id, readySpaceId, { owner: "attempt-2" }, ISO_2),
              );

              // Release stale attempt A1 so it exits with failure and runs onExit!
              yield* Deferred.succeed(releaseA1, undefined);
              const exitA1 = yield* Fiber.await(fiberA1);
              expect(Exit.isFailure(exitA1)).toBe(true);

              // A2's Space, Space Editor chat, space-apps, space-state, and "ready" proposal MUST remain intact!
              const wsAfter = yield* Effect.promise(() => wsStore.read(binding));
              expect(wsAfter.spaces.some((s) => s.id === readySpaceId)).toBe(true);
              expect(wsAfter.chats.some((c) => c.threadId === readyEditorId)).toBe(true);
              const pinsAfter = yield* Effect.promise(() =>
                chatPinStore(stateDir).read(binding.id),
              );
              expect(pinsAfter.deletedThreadIds.includes(readyEditorId)).toBe(false);
              expect(
                (yield* Effect.promise(() =>
                  apps.getSpace(binding.id, readySpaceId, readySpace!.generation ?? 0),
                )).versions.length,
              ).toBe(1);
              expect(
                (yield* Effect.promise(() => st.readState(binding.id, readySpaceId))).state,
              ).toEqual({ owner: "attempt-2" });
              const propAfter = (yield* Effect.promise(() =>
                props.read(binding.id),
              )).proposals.find((p) => p.proposalId === pRace.proposal.proposalId);
              expect(propAfter?.status).toBe("ready");
              expect(propAfter?.spaceId).toBe(readySpaceId);
              expect(propAfter?.editorThreadId).toBe(readyEditorId);
            }).pipe(Effect.provide(raceHarness.layer));

            // 3. End-to-end concurrent race (A1 exits WHILE A2 is still "building"):
            // A1 must NOT delete the Space/Editor while A2 owns "building", and A2 must finish "ready"!
            const pRaceBuilding = yield* Effect.promise(() =>
              props.propose(binding.id, {
                requestId: "req-stale-a1-while-a2-building",
                originThreadId: binding.threadId,
                title: "Concurrent Building Space",
                description: "Stale attempt must not destroy Space while retry is building",
                kind: "markdown",
                planPrompt: "Plan",
                nowIso: ISO_1,
              }),
            );
            const bA1Paused = yield* Deferred.make<void>();
            const bReleaseA1 = yield* Deferred.make<void>();
            const bA2Paused = yield* Deferred.make<void>();
            const bReleaseA2 = yield* Deferred.make<void>();
            let bSendCalls = 0;

            const raceBuildingHarness = buildServiceHarness({
              stateDir,
              secretsDir,
              binding,
              networkRole: "coordinator",
              sendHook: () =>
                Effect.gen(function* () {
                  bSendCalls += 1;
                  if (bSendCalls === 1) {
                    yield* Deferred.succeed(bA1Paused, undefined);
                    yield* Deferred.await(bReleaseA1);
                    return yield* new OrchestrationDispatchCommandError({
                      message: "Stale A1 failed while A2 building",
                    });
                  }
                  yield* Deferred.succeed(bA2Paused, undefined);
                  yield* Deferred.await(bReleaseA2);
                }),
            });

            yield* Effect.gen(function* () {
              const svc = yield* PavraSpaceService.PavraSpaceService;
              const fiberA1 = yield* Effect.forkChild(
                svc.buildProposal({
                  threadId: binding.threadId,
                  proposalId: pRaceBuilding.proposal.proposalId,
                }),
              );
              yield* Deferred.await(bA1Paused);

              // Start A2 via stale TTL and wait until A2 is actively in sendToThread ("building").
              const staleNowMs2 =
                DateTime.toEpochMillis(yield* DateTime.now) +
                STALE_SPACE_PROPOSAL_BUILDING_MS +
                60_000;
              const fiberA2 = yield* Effect.forkChild(
                svc.buildProposal(
                  {
                    threadId: binding.threadId,
                    proposalId: pRaceBuilding.proposal.proposalId,
                  },
                  {
                    nowMs: staleNowMs2,
                    staleBuildingMs: STALE_SPACE_PROPOSAL_BUILDING_MS,
                  },
                ),
              );
              yield* Deferred.await(bA2Paused);

              // Release A1 so A1 fails and exits while A2 is STILL "building"!
              yield* Deferred.succeed(bReleaseA1, undefined);
              const exitA1 = yield* Fiber.await(fiberA1);
              expect(Exit.isFailure(exitA1)).toBe(true);

              // Release A2 -> A2 completes cleanly to "ready" with Space & Editor intact!
              yield* Deferred.succeed(bReleaseA2, undefined);
              const a2Done = yield* Fiber.join(fiberA2);
              expect(a2Done.status).toBe("ready");
              const wsAfterB = yield* Effect.promise(() => wsStore.read(binding));
              expect(wsAfterB.spaces.some((s) => s.id === a2Done.spaceId)).toBe(true);
              expect(wsAfterB.chats.some((c) => c.threadId === a2Done.editorThreadId)).toBe(true);
            }).pipe(Effect.provide(raceBuildingHarness.layer));
          }),
      );

      it("P1-3: detects forgotten CJK term in sentence 26 after 25 distinct ~22-char Chinese sentences across space-separated, period-separated, and HTML inputs", () => {
        const lookup = {
          contentHashes: new Set([
            fingerprintMemoryContent("秘密项目"),
            fingerprintMemoryContent("秘密Apollo2026"),
          ]),
          sourceHandleHashes: new Set<string>(),
        };

        // 25 distinct ~22-char Chinese sentences (each <= 128 chars; together > 4,096 sliding checks!)
        const prefixes = [
          "甲",
          "乙",
          "丙",
          "丁",
          "戊",
          "己",
          "庚",
          "辛",
          "壬",
          "癸",
          "子",
          "丑",
          "寅",
          "卯",
          "辰",
          "巳",
          "午",
          "未",
          "申",
          "酉",
          "戌",
          "亥",
          "春",
          "夏",
          "秋",
        ];
        const sentences25 = prefixes.map(
          (tag, idx) =>
            `${tag}号晨间复盘记录今天完成了第${prefixes[(idx + 7) % prefixes.length]}轮日常运动整理与规划清单`,
        );
        const targetSentence = "冬号最终归档条目提到秘密项目核心交付里程碑计划";
        const mixedTargetSentence = "冬号混合归档包含秘密Apollo2026核心交付计划";

        // Control: first 25 sentences alone must NOT match
        expect(textMatchesExclusionLookupChunked(sentences25.join(" "), lookup)).toBe(false);
        expect(textMatchesExclusionLookupChunked(sentences25.join("。"), lookup)).toBe(false);

        // 1. Space-separated 26 sentences
        expect(
          textMatchesExclusionLookupChunked([...sentences25, targetSentence].join(" "), lookup),
        ).toBe(true);
        // 2. Period (`。`)-separated 26 sentences
        expect(
          textMatchesExclusionLookupChunked([...sentences25, targetSentence].join("。"), lookup),
        ).toBe(true);
        // 3. HTML `<main><p>...</p></main>` with 26 paragraphs
        const html26 = `<main>${[...sentences25, targetSentence].map((s) => `<p>${s}</p>`).join("")}</main>`;
        expect(htmlMatchesExclusion(html26, lookup)).toBe(true);
        expect(htmlMatchesSecretOrExclusion(html26, lookup)).toEqual({
          matched: true,
          reason: "excluded",
        });
        // 4. Mixed CJK+ASCII forgotten run in sentence 26
        expect(
          textMatchesExclusionLookupChunked(
            [...sentences25, mixedTargetSentence].join("。"),
            lookup,
          ),
        ).toBe(true);
      });

      it.live(
        "P2-1: Side Chat with private Forget subscribing to Space filters proposal at read time without poisoning shared spaceAppsStore.lastResponse for Main Chat (both PavraSpaceService & PavraJournalService)",
        () =>
          Effect.gen(function* () {
            const stateDir = yield* Effect.promise(() => makeTempStateDir());
            yield* Effect.addFinalizer(() =>
              Effect.promise(() => NodeFSP.rm(stateDir, { recursive: true, force: true })),
            );
            const { binding, secretsDir } = yield* Effect.promise(() =>
              setupCoordinatorBinding(stateDir),
            );
            const sideA = sideChatThreadId(SIDE_UUID_ACTIVE);
            const space = {
              id: SPACE_1,
              title: "Shared Studio",
              projectId: null,
              updatedAt: ISO_1,
            };
            const edThread = sideChatThreadId(editorId(binding, space));
            const wsStore = assistantWorkspaceStore(stateDir);
            const ws = yield* Effect.promise(() => wsStore.read(binding));
            yield* Effect.promise(() =>
              wsStore.write(binding, {
                ...ws,
                revision: ws.revision + 1,
                spaces: [space],
                chats: [
                  {
                    threadId: sideA,
                    title: "Side A",
                    spaceId: null,
                    archived: false,
                    updatedAt: ISO_1,
                  },
                  {
                    threadId: edThread,
                    title: space.title,
                    spaceId: space.id,
                    archived: false,
                    updatedAt: ISO_1,
                  },
                ],
              }),
            );

            // Seed a Side-Chat-A-ONLY private Forget exclusion for "Phoenix" (Main Chat did NOT forget it!).
            yield* Effect.promise(() =>
              memoryVersionStore(stateDir).writeExclusions({
                version: 1,
                bindingId: binding.id,
                exclusions: [
                  {
                    id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
                    scopeKey: `thread:${sideA}`,
                    contentHash: fingerprintMemoryContent("Phoenix"),
                    normalizedV2: true,
                    createdAt: ISO_1,
                  },
                ],
              }),
            );

            const runId = RunId.make("run-phoenix-editor");
            const editorTimeline: OrchestrationV2ProjectedTurnItem[] = [
              {
                position: 0,
                visibility: "local",
                sourceThreadId: edThread,
                sourceItemId: TurnItemId.make("ti-ph-1"),
                item: {
                  id: TurnItemId.make("ti-ph-1"),
                  type: "user_message",
                  threadId: edThread,
                  runId,
                  messageId: MessageId.make("msg-user-phoenix"),
                  text: "Build a Phoenix tracker",
                  createdBy: "user",
                  creationSource: "client",
                  status: "completed",
                  updatedAt: DateTime.makeUnsafe(Date.parse(ISO_1)),
                } as never,
              },
              {
                position: 1,
                visibility: "local",
                sourceThreadId: edThread,
                sourceItemId: TurnItemId.make("ti-ph-2"),
                item: {
                  id: TurnItemId.make("ti-ph-2"),
                  type: "assistant_message",
                  threadId: edThread,
                  runId,
                  messageId: MessageId.make("msg-app-phoenix-1"),
                  text: "```pavra-app\n<!-- summary: Phoenix tracker v1 -->\n<main>Phoenix Live Tracker</main>\n```",
                  streaming: false,
                  status: "completed",
                  updatedAt: DateTime.makeUnsafe(Date.parse(ISO_2)),
                } as never,
              },
            ];

            const spaceHarness = buildServiceHarness({
              stateDir,
              secretsDir,
              binding,
              networkRole: "coordinator",
            });
            spaceHarness.timelines.set(edThread, editorTimeline);

            // 1. Side Chat A subscribes via PavraJournalService.subscribePage FIRST -> must NOT poison spaceAppsStore!
            const fakeJournalAssistant = PavraAssistant.of({
              ...spaceHarness.assistant,
              commitPage: (_tid, page) =>
                Effect.promise(async () => {
                  await pageFile(stateDir, binding, space).write(page);
                  return true;
                }),
            });
            const journalLayer = Layer.effect(
              PavraJournalService,
              PavraJournalServiceModule.make,
            ).pipe(
              Layer.provide(
                Layer.mergeAll(
                  NodeServices.layer,
                  NodeCrypto.layer,
                  Layer.succeed(ServerConfig, { stateDir, secretsDir } as never),
                  Layer.succeed(PavraAssistant, fakeJournalAssistant),
                  Layer.succeed(
                    PavraTaskEngine,
                    PavraTaskEngine.of({ subscribe: () => Stream.make([]) } as never),
                  ),
                  Layer.succeed(ThreadManagementService, {
                    getTimelinePage: (tid: ThreadId) =>
                      Effect.succeed({
                        items: tid === edThread ? editorTimeline : [],
                        nextBeforePosition: null,
                      }),
                  } as never),
                  Layer.succeed(JournalWriter.JournalWriter, {
                    write: () => Effect.succeed([]),
                  }),
                ),
              ),
            );
            yield* Effect.gen(function* () {
              const journal = yield* PavraJournalService;
              yield* Stream.runHead(journal.subscribePage(sideA, SPACE_1));
            }).pipe(Effect.provide(journalLayer));

            // Shared disk record MUST have the proposal intact (NOT wiped to null)!
            const afterJournalSub = yield* Effect.promise(() =>
              spaceAppsStore(stateDir).getSpace(binding.id, SPACE_1, 0),
            );
            expect(afterJournalSub.proposal?.messageId).toBe("msg-app-phoenix-1");
            expect(afterJournalSub.proposal?.html).toContain("Phoenix Live Tracker");

            // Reset spaceAppsStore and test Side Chat A subscribing via PavraSpaceService.subscribeApp FIRST!
            yield* Effect.promise(() => spaceAppsStore(stateDir).removeSpace(binding.id, SPACE_1));
            yield* Effect.gen(function* () {
              const svc = yield* PavraSpaceService.PavraSpaceService;
              // Side Chat A views Space -> proposal projected as null for Side Chat A!
              const sideSnap = yield* Stream.runHead(svc.subscribeApp(sideA, SPACE_1));
              expect(Option.isSome(sideSnap)).toBe(true);
              if (Option.isSome(sideSnap)) {
                expect(sideSnap.value.proposal).toBeNull();
              }

              // Main Chat views Space -> pending proposal is INTACT on disk and visible to Main Chat!
              const mainSnap = yield* Stream.runHead(svc.subscribeApp(binding.threadId, SPACE_1));
              expect(Option.isSome(mainSnap)).toBe(true);
              if (Option.isSome(mainSnap)) {
                expect(mainSnap.value.proposal?.messageId).toBe("msg-app-phoenix-1");
                expect(mainSnap.value.proposal?.html).toContain("Phoenix Live Tracker");
              }
            }).pipe(Effect.provide(spaceHarness.layer));
          }),
      );

      it("P3-1 & P3-2: blocks DB_PASS/PGPASS/AWS_KEY/DB_PASSWORD/AWS_SECRET JSON keys in spaceStateStore and isolates requestId deduplication per originThreadId", async () => {
        const stateDir = await makeTempStateDir();
        try {
          const { binding } = await setupCoordinatorBinding(stateDir);
          const st = spaceStateStore(stateDir);
          const props = spaceProposalsStore(stateDir);

          // P3-1: credential-named JSON keys blocked in spaceStateStore AND redacted by redactMemorySecrets!
          for (const badState of [
            { DB_PASS: "secret" },
            { PGPASS: "secret" },
            { AWS_KEY: "secret" },
            { DB_PASSWORD: "secret" },
            { AWS_SECRET: "secret" },
            { nested: { db_pass: "secret" } },
          ]) {
            await expect(st.setState(binding.id, SPACE_1, badState, ISO_1)).rejects.toThrow(
              /secrets/u,
            );
            await expect(st.patchState(binding.id, SPACE_1, badState, ISO_1)).rejects.toThrow(
              /secrets/u,
            );
            expect(redactMemorySecrets(JSON.stringify(badState)).redactedCount).toBeGreaterThan(0);
          }

          // P3-2: Side Chat A and Side Chat B can independently reuse the same requestId without collision!
          const sideA = sideChatThreadId(SIDE_UUID_ACTIVE);
          const sideB = sideChatThreadId("77777777-7777-4777-8777-777777777777");
          const resA = await props.propose(binding.id, {
            requestId: "shared-req-id-1",
            originThreadId: sideA,
            title: "Side A Space",
            description: "Created from Side A",
            kind: "interactive",
            planPrompt: "Plan A",
            nowIso: ISO_1,
          });
          const resB = await props.propose(binding.id, {
            requestId: "shared-req-id-1",
            originThreadId: sideB,
            title: "Side B Space",
            description: "Created from Side B",
            kind: "markdown",
            planPrompt: "Plan B",
            nowIso: ISO_2,
          });
          expect(resA.created).toBe(true);
          expect(resB.created).toBe(true);
          expect(resA.proposal.proposalId).not.toBe(resB.proposal.proposalId);

          // Same originThreadId + same requestId + same payload stays idempotent
          const replayA = await props.propose(binding.id, {
            requestId: "shared-req-id-1",
            originThreadId: sideA,
            title: "Side A Space",
            description: "Created from Side A",
            kind: "interactive",
            planPrompt: "Plan A",
            nowIso: ISO_3,
          });
          expect(replayA.created).toBe(false);
          expect(replayA.proposal.proposalId).toBe(resA.proposal.proposalId);

          // Same originThreadId + same requestId + DIFFERENT payload still rejects
          await expect(
            props.propose(binding.id, {
              requestId: "shared-req-id-1",
              originThreadId: sideA,
              title: "Conflicting Side A Space",
              description: "Different payload",
              kind: "interactive",
              planPrompt: "Plan A2",
              nowIso: ISO_3,
            }),
          ).rejects.toThrow(/requestId/u);
        } finally {
          await NodeFSP.rm(stateDir, { recursive: true, force: true });
        }
      });
    });

    describe("9. Round 3 parse5 WHATWG HTML5 root-cause fixes (P1-1, P1-2, P2-1 & <template>)", () => {
      it("P1-1: strips ALL 5 HTML5 parser differentials (self-closing rawtext/RCDATA, foreign HTML breakout CDATA, bogus close comments, tag-in-tag, double-escaped script, and classic mXSS) via parse5 AST", () => {
        const closedRawtextAndDifferentialPayloads = [
          `<script/><!--</script><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
          `<style/><!--</style><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
          `<textarea/><!--</textarea><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
          `<title/><!--</title><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
          `<svg><p><![CDATA[</p><meta http-equiv="refresh" content="0;url=https://evil.test/">]]></svg>`,
          `<math><p><![CDATA[</p><meta http-equiv="refresh" content="0;url=https://evil.test/">]]></math>`,
          `<svg><foreignObject><div><![CDATA[</div><meta http-equiv="refresh" content="0;url=https://evil.test/">]]></div></foreignObject></svg>`,
          `</!<script>><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
          `</ <script>><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
          `<div<script>><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
          `<script><!--<script></script><!--</script><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
          `<math><mtext><table><mglyph><style></math><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
        ];

        for (const payload of closedRawtextAndDifferentialPayloads) {
          const sanitized = sanitizeInteractiveSpaceHtml(`<main>Safe</main>${payload}`);
          expect(sanitized).toContain("<main>Safe</main>");
          expect(sanitized.toLowerCase()).not.toContain("evil.test");
          expect(sanitized.toLowerCase()).not.toContain("http-equiv");
          expect(sanitized.toLowerCase()).not.toContain("<meta");

          const doc = buildSandboxedSpaceDocument({
            html: `<main>Safe</main>${payload}`,
            bridgeToken: "tok-r3-p1-1",
            initialContext: makeSpaceContext(),
            platform: "web",
          });
          expect(doc).toContain(
            `<head><meta http-equiv="Content-Security-Policy" content="${PAVRA_SPACE_STRICT_CSP}">`,
          );
          expect(doc.toLowerCase()).not.toContain("evil.test");
          expect(doc.toLowerCase()).not.toContain('http-equiv="refresh"');
        }

        // Unclosed `<textarea/>` / `<title/>` treat trailing markup as HTML-escaped RCDATA text
        // (NEVER a live `<meta>` element!).
        for (const unclosedRcdata of [
          `<textarea/><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
          `<title/><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
        ]) {
          const sanitized = sanitizeInteractiveSpaceHtml(unclosedRcdata);
          expect(sanitized).toContain("&lt;meta");
          expect(sanitized.toLowerCase()).not.toContain("<meta");

          const doc = buildSandboxedSpaceDocument({
            html: unclosedRcdata,
            bridgeToken: "tok-r3-rcdata",
            initialContext: makeSpaceContext(),
            platform: "web",
          });
          expect(doc).toContain("&lt;meta");
          expect(doc.match(/<meta\b[^>]*http-equiv/giu)?.length).toBe(1);
        }
      });

      it("P1-2: eliminates splitUserHtmlDocument reassembly bypasses (<m<html>eta>, <m<!doctype>, <if<html>rame>, <m<head></head>eta>), prunes <template>.content, and preserves inline <script> containing <head><title>", () => {
        const reassemblyPayloads = [
          `<m<html>eta http-equiv="refresh" content="0;url=https://evil.test/">`,
          `<m<!doctype x>eta http-equiv="refresh" content="0;url=https://evil.test/">`,
          `<if<html>rame src="https://evil.test/"></iframe>`,
          `<m<head></head>eta http-equiv="refresh" content="0;url=https://evil.test/">`,
        ];

        for (const payload of reassemblyPayloads) {
          const sanitized = sanitizeInteractiveSpaceHtml(`<main>Safe</main>${payload}`);
          expect(sanitized).toContain("<main>Safe</main>");
          expect(sanitized.toLowerCase()).not.toContain("<meta");
          expect(sanitized.toLowerCase()).not.toContain("<iframe");

          const doc = buildSandboxedSpaceDocument({
            html: `<main>Safe</main>${payload}`,
            bridgeToken: "tok-r3-p1-2",
            initialContext: makeSpaceContext(),
            platform: "web",
          });
          expect(doc).toContain(
            `<head><meta http-equiv="Content-Security-Policy" content="${PAVRA_SPACE_STRICT_CSP}">`,
          );
          expect(doc).toContain("<main>Safe</main>");
          expect(doc.toLowerCase()).not.toContain('<meta http-equiv="refresh"');
          expect(doc.toLowerCase()).not.toContain("<iframe");
          // Verify exactly ONE http-equiv meta (our host CSP) exists across the whole document!
          expect(doc.match(/<meta\b[^>]*http-equiv/giu)?.length).toBe(1);
        }

        // Inline `<script>` containing `<head><title>x</title></head>` MUST stay intact!
        const scriptWithHeadLiteral = `<script>const tpl = "<head><title>x</title></head>";</script><main>Hello</main>`;
        const sanitizedScript = sanitizeInteractiveSpaceHtml(scriptWithHeadLiteral);
        expect(sanitizedScript).toContain(`const tpl = "<head><title>x</title></head>";`);
        expect(sanitizedScript).toContain("<main>Hello</main>");

        const wrappedScriptDoc = buildSandboxedSpaceDocument({
          html: scriptWithHeadLiteral,
          bridgeToken: "tok-r3-script-literal",
          initialContext: makeSpaceContext(),
          platform: "web",
        });
        expect(wrappedScriptDoc).toContain(
          `<script>const tpl = "<head><title>x</title></head>";</script>`,
        );
        expect(wrappedScriptDoc).toContain("<body><main>Hello</main></body>");

        // `<template>.content` MUST be recursively pruned across all blocked elements and comments!
        const templatePayload = `<template><meta http-equiv="refresh" content="0;url=https://evil.test/"><iframe src="https://evil.test/"></iframe><!-- secret comment --><p>Allowed inside template</p></template><main>Host</main>`;
        const sanitizedTemplate = sanitizeInteractiveSpaceHtml(templatePayload);
        expect(sanitizedTemplate).toContain("<template><p>Allowed inside template</p></template>");
        expect(sanitizedTemplate.toLowerCase()).not.toContain("evil.test");
        expect(sanitizedTemplate.toLowerCase()).not.toContain("<meta");
        expect(sanitizedTemplate.toLowerCase()).not.toContain("<iframe");
        expect(sanitizedTemplate).not.toContain("secret comment");

        const wrappedTemplateDoc = buildSandboxedSpaceDocument({
          html: templatePayload,
          bridgeToken: "tok-r3-template",
          initialContext: makeSpaceContext(),
          platform: "web",
        });
        expect(wrappedTemplateDoc).toContain("<template><p>Allowed inside template</p></template>");
        expect(wrappedTemplateDoc.toLowerCase()).not.toContain("evil.test");
      });

      it("P2-1: decodes arbitrary leading-zero numeric entities and catches entity/comment/CDATA/script-escape/template/split-tag secrets and forgotten phrases via parse5 AST extraction", () => {
        // decodeHtmlEntities handles arbitrary leading zeros (decimal & hex/HEX) and clamps > 0x10ffff
        expect(decodeHtmlEntities("&#00000000115;k-ant-secret1234567890")).toBe(
          "sk-ant-secret1234567890",
        );
        expect(decodeHtmlEntities("&#0000000080;roject &#0000000065;pollo")).toBe("Project Apollo");
        expect(decodeHtmlEntities("&#x0000000073;k-ant-secret1234567890")).toBe(
          "sk-ant-secret1234567890",
        );
        expect(decodeHtmlEntities("&#X0000000050;roject &#X0000000041;pollo")).toBe(
          "Project Apollo",
        );
        expect(decodeHtmlEntities("&#00000000;")).toBe("\ufffd");
        expect(decodeHtmlEntities("&#00001114112;")).toBe("\ufffd");
        expect(decodeHtmlEntities("&#999999999999999999;")).toBe("\ufffd");
        expect(decodeHtmlEntities("&#x0000110000;")).toBe("\ufffd");

        const apolloLookup = {
          contentHashes: new Set([fingerprintMemoryContent("Project Apollo")]),
          sourceHandleHashes: new Set<string>(),
        };

        // Secrets across leading-zero entities, comments, CDATA, script-escape, template, split spans, noscript
        for (const secretHtml of [
          `<p>&#00000000115;k-ant-secret1234567890</p>`,
          `<p>&#x0000000073;k-ant-secret1234567890</p>`,
          `<!--><p>&#00000000115;k-ant-secret1234567890</p>`,
          `<svg><p><![CDATA[</p>&#00000000115;k-ant-secret1234567890]]></svg>`,
          `<script><!--<script></script><!--</script><p>&#00000000115;k-ant-secret1234567890</p>`,
          `<template><p>&#00000000115;k-ant-secret1234567890</p></template>`,
          `<template><script>const k = "sk-ant-secret1234567890";</script></template>`,
          `<span>sk-</span><span>ant-secret1234567890</span>`,
          `<noscript><p>&#00000000115;k-ant-secret1234567890</p></noscript>`,
          `<iframe srcdoc="<p>&#00000000115;k-ant-secret1234567890</p>"></iframe>`,
        ]) {
          expect(htmlMatchesSecretOrExclusion(secretHtml, apolloLookup)).toEqual({
            matched: true,
            reason: "secret",
          });
        }

        // Hash-only forgotten phrases across leading-zero entities, comments, CDATA, script-escape, template, split comments
        for (const excludedHtml of [
          `<p>&#0000000080;roject &#0000000065;pollo</p>`,
          `<p>&#X0000000050;roject &#X0000000041;pollo</p>`,
          `<!--x--!><p>&#0000000080;roject &#0000000065;pollo</p>`,
          `<svg><foreignObject><div><![CDATA[</div>&#0000000080;roject &#0000000065;pollo]]></div></foreignObject></svg>`,
          `<script><!--<script></script><!--</script><p>&#0000000080;roject &#0000000065;pollo</p>`,
          `<template><p>&#0000000080;roject &#0000000065;pollo</p></template>`,
          `<p>Pro<!-- split -->ject <!-- split -->Apollo</p>`,
          `<div data-title="&#0000000080;roject &#0000000065;pollo">ok</div>`,
          `<iframe srcdoc="<p>&#0000000080;roject &#0000000065;pollo</p>"></iframe>`,
        ]) {
          expect(htmlMatchesSecretOrExclusion(excludedHtml, apolloLookup)).toEqual({
            matched: true,
            reason: "excluded",
          });
        }
      });
    });

    describe("10. Round 4 Sign-Off surgical fixes (foreign-namespace AST walk, iterative AST depth guard, fixed-point mXSS onions)", () => {
      it("P1: walks full subtrees of foreign-namespace <style>/<script>/<xmp> elements (SVG/MathML) without taking HTML rawtext fast-paths, catching all 8 secret & EN/CJK/&ensp; Forget payloads", () => {
        const lookup = {
          contentHashes: new Set([
            fingerprintMemoryContent("Project Apollo"),
            fingerprintMemoryContent("秘密项目代号"),
          ]),
          sourceHandleHashes: new Set<string>(),
        };

        const foreignSecretPayloads = [
          `<svg><style><foreignObject><template><p>sk-<span>ant-</span>secret1234567890</p></template></foreignObject></style></svg>`,
          `<svg><script><foreignObject><template><p>sk-<span>ant-</span>secret1234567890</p></template></foreignObject></script></svg>`,
          `<svg><style>body { content: "sk-ant-secret1234567890"; }</style></svg>`,
        ];
        for (const payload of foreignSecretPayloads) {
          expect(htmlMatchesSecretOrExclusion(payload, lookup)).toEqual({
            matched: true,
            reason: "secret",
          });
        }

        const foreignExcludedPayloads = [
          `<math><style><mtext><p>Project</p><p>Apollo</p></mtext></style></math>`,
          `<svg><style><foreignObject><p>Project</p><p>Apollo</p></foreignObject></style></svg>`,
          `<svg><xmp><foreignObject><p>Project</p><p>Apollo</p></foreignObject></xmp></svg>`,
          `<svg><style><foreignObject><template><p>Pro<span>ject</span> <span>A</span>pollo</p></template></foreignObject></style></svg>`,
          `<svg><style><foreignObject><template><p>秘密<span>项目</span>代号</p></template></foreignObject></style></svg>`,
          `<svg><style><g data-x="Project&ensp;Apollo"></g></style></svg>`,
        ];
        for (const payload of foreignExcludedPayloads) {
          expect(htmlMatchesSecretOrExclusion(payload, lookup)).toEqual({
            matched: true,
            reason: "excluded",
          });
        }
      });

      it.live(
        "P2-1: iterative AST walkers & max AST depth guard handle <template>×2000, <div>×6000, and <svg><g>×3000/×6000 with zero RangeError and fail closed cleanly in sanitizer, sandbox doc, and PavraSpaceService",
        () =>
          Effect.gen(function* () {
            const lookup = {
              contentHashes: new Set([fingerprintMemoryContent("Project Apollo")]),
              sourceHandleHashes: new Set<string>(),
            };

            const deepCases = [
              {
                name: "template x2000",
                html: `${"<template>".repeat(2000)}<p>sk-ant-secret1234567890</p>${"</template>".repeat(2000)}`,
                expectedReason: "secret" as const,
                expectedToken: "sk-ant-secret1234567890",
              },
              {
                name: "div x6000",
                html: `${"<div>".repeat(6000)}<p>Project Apollo</p>${"</div>".repeat(6000)}`,
                expectedReason: "excluded" as const,
                expectedToken: "Project Apollo",
              },
              {
                name: "svg g x3000",
                html: `<svg>${"<g>".repeat(3000)}<text>Project Apollo</text>${"</g>".repeat(3000)}</svg>`,
                expectedReason: "excluded" as const,
                expectedToken: "Project Apollo",
              },
              {
                name: "svg g x6000",
                html: `<svg>${"<g>".repeat(6000)}<text>Project Apollo</text>${"</g>".repeat(6000)}</svg>`,
                expectedReason: "excluded" as const,
                expectedToken: "Project Apollo",
              },
              {
                name: "svg style x3000",
                html: `<svg>${"<style>".repeat(3000)}<text>Project Apollo</text>${"</style>".repeat(3000)}</svg>`,
                expectedReason: "excluded" as const,
                expectedToken: "Project Apollo",
              },
            ];

            for (const c of deepCases) {
              const segments = extractParsedHtmlInspectableSegments(c.html);
              expect(segments.visibleTexts.some((t) => t.includes(c.expectedToken))).toBe(true);
              expect(htmlMatchesSecretOrExclusion(c.html, lookup)).toEqual({
                matched: true,
                reason: c.expectedReason,
              });
              // Exceeds MAX_PARSE5_AST_DEPTH (256): fails closed cleanly BEFORE parse5.serialize!
              expect(sanitizeInteractiveSpaceHtml(c.html)).toBe("");
              const doc = buildSandboxedSpaceDocument({
                html: c.html,
                bridgeToken: `tok-deep-${c.name}`,
                initialContext: makeSpaceContext(),
                platform: "web",
              });
              expect(doc).toContain(
                `<head><meta http-equiv="Content-Security-Policy" content="${PAVRA_SPACE_STRICT_CSP}">`,
              );
              expect(doc).toContain("<body></body>");
            }

            // PavraSpaceService.updateApp("publishApp") rejects >256-deep HTML cleanly as a typed
            // error (never an uncaught RangeError defect!).
            const stateDir = yield* Effect.promise(() => makeTempStateDir());
            yield* Effect.addFinalizer(() =>
              Effect.promise(() => NodeFSP.rm(stateDir, { recursive: true, force: true })),
            );
            const { binding, secretsDir } = yield* Effect.promise(() =>
              setupCoordinatorBinding(stateDir),
            );
            const wsStore = assistantWorkspaceStore(stateDir);
            const ws = yield* Effect.promise(() => wsStore.read(binding));
            yield* Effect.promise(() =>
              wsStore.write(binding, {
                ...ws,
                revision: ws.revision + 1,
                spaces: [{ id: SPACE_1, title: "Deep Space", projectId: null, updatedAt: ISO_1 }],
              }),
            );
            const harness = buildServiceHarness({
              stateDir,
              secretsDir,
              binding,
              networkRole: "coordinator",
            });
            const deepBenign = `${"<div>".repeat(3000)}<p>Deep benign</p>${"</div>".repeat(3000)}`;
            const publishExit = yield* Effect.gen(function* () {
              const svc = yield* PavraSpaceService.PavraSpaceService;
              return yield* svc.updateApp({
                threadId: binding.threadId,
                spaceId: SPACE_1,
                change: { action: "publishApp", html: deepBenign },
              });
            }).pipe(Effect.provide(harness.layer), Effect.exit);
            expect(Exit.isFailure(publishExit)).toBe(true);
            expect(String(publishExit)).not.toContain("RangeError");
          }),
      );

      it("P2-2: enforces serialization fixed-point idempotence against k=3,4,6,8,10 foster-parenting mXSS onions while keeping normal Interactive Space apps intact", () => {
        const makeOnion = (k: number, inner: string) =>
          `${"<math><mtext><table><mglyph><style>".repeat(k)}${inner}${"</style></mglyph></table></mtext></math>".repeat(k)}`;

        const innerPayloads = [
          `<meta http-equiv="refresh" content="0;url=https://evil.test/">`,
          `<iframe src="https://evil.test/"></iframe>`,
        ];

        for (const k of [3, 4, 6, 8, 10]) {
          for (const inner of innerPayloads) {
            const onion = makeOnion(k, inner);
            for (const candidate of [onion, `<main>Safe</main>${onion}`]) {
              const sanitized = sanitizeInteractiveSpaceHtml(candidate);
              expect(sanitized.toLowerCase()).not.toContain("evil.test");
              expect(sanitized.toLowerCase()).not.toContain("<meta");
              expect(sanitized.toLowerCase()).not.toContain("<iframe");
              if (k >= 4) {
                expect(sanitized).toBe("");
              }

              // Re-sanitizing an already sanitized output MUST stay idempotent and clean!
              expect(sanitizeInteractiveSpaceHtml(sanitized)).toBe(sanitized);

              const doc = buildSandboxedSpaceDocument({
                html: candidate,
                bridgeToken: `tok-onion-${k}`,
                initialContext: makeSpaceContext(),
                platform: "web",
              });
              expect(doc).toContain(
                `<head><meta http-equiv="Content-Security-Policy" content="${PAVRA_SPACE_STRICT_CSP}">`,
              );
              expect(doc.toLowerCase()).not.toContain("evil.test");
              expect(doc.toLowerCase()).not.toContain('http-equiv="refresh"');
              expect(doc.toLowerCase()).not.toContain("<iframe");
              expect(doc.match(/<meta\b[^>]*http-equiv/giu)?.length).toBe(1);
              if (k >= 4) {
                expect(doc).toContain("<body></body>");
              }
            }
          }
        }

        // Normal Interactive Space app (<!doctype html>, <style>, <script>, <svg>, <button>,
        // window.pavraSpace) converges cleanly on pass 1 and stays intact!
        const normalSpaceApp = `<!doctype html>
<html>
<head>
  <title>Habit Tracker</title>
  <style>button { border-radius: 8px; }</style>
</head>
<body>
  <main>
    <svg width="16" height="16"><circle cx="8" cy="8" r="6"></circle></svg>
    <button id="inc">+1</button>
  </main>
  <script>document.getElementById("inc").addEventListener("click", () => window.pavraSpace.patchState({ count: 1 }));</script>
</body>
</html>`;
        const sanitizedNormal = sanitizeInteractiveSpaceHtml(normalSpaceApp);
        expect(sanitizedNormal).toContain("<title>Habit Tracker</title>");
        expect(sanitizedNormal).toContain("button { border-radius: 8px; }");
        expect(sanitizedNormal).toContain('<circle cx="8" cy="8" r="6"></circle>');
        expect(sanitizedNormal).toContain('<button id="inc">+1</button>');
        expect(sanitizedNormal).toContain("window.pavraSpace.patchState");
        expect(sanitizeInteractiveSpaceHtml(sanitizedNormal)).toBe(sanitizedNormal);

        const normalDoc = buildSandboxedSpaceDocument({
          html: normalSpaceApp,
          bridgeToken: "tok-normal-app",
          initialContext: makeSpaceContext(),
          platform: "web",
        });
        expect(normalDoc).toContain(
          `<head><meta http-equiv="Content-Security-Policy" content="${PAVRA_SPACE_STRICT_CSP}">`,
        );
        expect(normalDoc).toContain('<button id="inc">+1</button>');
        expect(normalDoc).toContain("window.pavraSpace.patchState");
        expect(normalDoc.match(/<meta\b[^>]*http-equiv/giu)?.length).toBe(1);
      });
    });

    describe("11. Round 5 Sign-Off surgical fix (foreign-namespace ChildTextContent semantics)", () => {
      it("P1: matches browser ChildTextContent() for foreign-namespace <svg><script>/<svg><style> at every nesting level across <g>NOISE</g> splits, CDATA, entities, quote/comment parity flips, and <svg><style>x3000 in O(N)", () => {
        const lookup = {
          contentHashes: new Set([
            fingerprintMemoryContent("Project Apollo"),
            fingerprintMemoryContent("秘密项目代号"),
          ]),
          sourceHandleHashes: new Set<string>(),
        };

        const cases: ReadonlyArray<{
          readonly name: string;
          readonly html: string;
          readonly reason: "secret" | "excluded";
        }> = [
          {
            name: "svg style EN exclusion split by <g>NOISE</g>",
            html: `<svg><style>#out::after { content: "CSS:Project<g>NOISE</g> Apollo"; }</style></svg>`,
            reason: "excluded",
          },
          {
            name: "svg style secret split by <g>NOISE</g>",
            html: `<svg><style>#a::after{content:"sk<g>NOISE</g>-ant-secret1234567890"}</style></svg>`,
            reason: "secret",
          },
          {
            name: "svg style CJK exclusion split by <g>NOISE</g>",
            html: `<svg><style>#a::after{content:"秘密<g>NOISE</g>项目代号"}</style></svg>`,
            reason: "excluded",
          },
          {
            name: "svg script secret split by <g>NOISE</g>",
            html: `<svg><script>const s="sk<g>NOISE</g>-ant-secret1234567890";</script></svg>`,
            reason: "secret",
          },
          {
            name: "svg script CDATA secret split by <g>NOISE</g>",
            html: `<svg><script><![CDATA[const s="sk]]><g>NOISE</g><![CDATA[-ant-secret1234567890";]]></script></svg>`,
            reason: "secret",
          },
          {
            name: "svg script HTML entity secret split by <g>NOISE</g>",
            html: `<svg><script>const s="&#115;k<g>NOISE</g>&#45;ant-secret1234567890";</script></svg>`,
            reason: "secret",
          },
          {
            name: 'nested svg style -> <g>"</g> quote parity flip before <script>',
            html: '<svg><style><g>"</g><script>window.pavraSpace.patchState({ secret: "sk\\-ant-secret1234567890", excl: "Project\\nApollo" });</script></style></svg>',
            reason: "secret",
          },
          {
            name: "nested svg style -> <g>/*</g> comment parity flip before <script>",
            html: '<svg><style><g>/*</g><script>window.pavraSpace.patchState({ secret: "sk\\-ant-secret1234567890", excl: "Project\\nApollo" });</script></style></svg>',
            reason: "secret",
          },
          {
            name: 'svg script with leading <g>"</g> quote parity flip child',
            html: '<svg><script><g>"</g>window.pavraSpace.patchState({ secret: "sk\\-ant-secret1234567890", excl: "Project\\nApollo" });</script></svg>',
            reason: "secret",
          },
          {
            name: 'nested svg style -> <g>"</g> exclusion-only parity flip before <script>',
            html: '<svg><style><g>"</g><script>window.pavraSpace.patchState({ excl: "Project\\nApollo" });</script></style></svg>',
            reason: "excluded",
          },
          {
            name: "nested svg style -> <g>/*</g> exclusion-only parity flip before <script>",
            html: '<svg><style><g>/*</g><script>window.pavraSpace.patchState({ excl: "Project\\nApollo" });</script></style></svg>',
            reason: "excluded",
          },
          {
            name: 'svg script with leading <g>"</g> exclusion-only parity flip child',
            html: '<svg><script><g>"</g>window.pavraSpace.patchState({ excl: "Project\\nApollo" });</script></svg>',
            reason: "excluded",
          },
          {
            name: "svg script with leading <g>/*</g> exclusion-only parity flip child",
            html: '<svg><script><g>/*</g>window.pavraSpace.patchState({ excl: "Project\\nApollo" });</script></svg>',
            reason: "excluded",
          },
        ];

        for (const c of cases) {
          expect(htmlMatchesSecretOrExclusion(c.html, lookup), `${c.name} (raw)`).toEqual({
            matched: true,
            reason: c.reason,
          });
          const sanitized = sanitizeInteractiveSpaceHtml(c.html);
          expect(sanitized.length, `${c.name} (sanitized non-empty)`).toBeGreaterThan(0);
          expect(htmlMatchesSecretOrExclusion(sanitized, lookup), `${c.name} (sanitized)`).toEqual({
            matched: true,
            reason: c.reason,
          });
        }

        // Deeply nested `<svg><style>×3000` stays strictly O(N) with zero RangeError!
        const deepSvgStyle = `<svg>${"<style>".repeat(3000)}<script>const s="sk<g>NOISE</g>-ant-secret1234567890";</script>${"</style>".repeat(3000)}</svg>`;
        const deepSegments = extractParsedHtmlInspectableSegments(deepSvgStyle);
        expect(
          deepSegments.codeBlocks.some((block) => block.includes("sk-ant-secret1234567890")),
        ).toBe(true);
        expect(htmlMatchesSecretOrExclusion(deepSvgStyle, lookup)).toEqual({
          matched: true,
          reason: "secret",
        });
        expect(sanitizeInteractiveSpaceHtml(deepSvgStyle)).toBe("");
      });
    });
  });
});
