import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentRegistry,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
  type EnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { AssistantSession, WorkDraft } from "@t3tools/client-runtime/pavra/workspace";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  type AuthEnvironmentScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PavraJournalItem } from "@t3tools/contracts/pavraJournal";
import type {
  PavraDecideGoalSuggestionInput,
  PavraDecideGoalSuggestionResult,
  PavraGoalBookkeepingSnapshot,
  PavraStudyGoalNowInput,
  PavraWorkspace,
} from "@t3tools/contracts/pavraWorkspace";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { ToastProvider } from "~/components/ui/toast";
import { environmentCatalog } from "~/connection/catalog";
import { connectionAtomRuntime } from "~/connection/runtime";
import "~/index.css";
import { environmentPresentations } from "~/state/presentation";
import { projectEnvironment } from "~/state/projects";
import { environmentSession } from "~/state/session";
import { render } from "../../test/render";
import { AssistantBriefItem } from "./AssistantBriefItem";
import { AssistantGoalDetailDialog } from "./AssistantGoalDetail";

const ENV_ID = EnvironmentId.make("env-phase2b");
const MAIN_THREAD = ThreadId.make("pavra-assistant-main");
const SIDE_THREAD = ThreadId.make("pavra-side-11111111-1111-4111-8111-111111111111");
const GOAL_ID = "11111111-1111-4111-8111-111111111111";
const SUBGOAL_ID = "22222222-2222-4222-8222-222222222222";
const SPACE_ID = "33333333-3333-4333-8333-333333333333";
const SUGG_CHAT_ID = "d".repeat(64);
const SUGG_SUBGOAL_ID = "e".repeat(64);
const SUGG_ROUTINE_ID = "f".repeat(64);
const ISO = "2026-12-26T10:00:00.000Z";
const ACT_BY_ISO = "2026-12-30T12:00:00.000Z";

const FULL_SCOPES: readonly AuthEnvironmentScope[] = [
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthProvidersManageScope,
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
];

function makeWorkspace(): PavraWorkspace {
  return {
    version: 1,
    revision: 4,
    mainThreadId: MAIN_THREAD,
    goalTracking: true,
    displayName: "Pavra",
    preferences: "",
    reactions: [],
    spaces: [{ id: SPACE_ID, title: "Phase 2B Notes", projectId: null, updatedAt: ISO }],
    chats: [],
    saved: [],
    goals: [
      {
        id: GOAL_ID,
        title: "Ship Phase 2B",
        detail: "Complete researched feed, executable ideas, and goal bookkeeping",
        spaceId: null,
        completed: false,
        source: null,
        updatedAt: ISO,
      },
      {
        id: SUBGOAL_ID,
        parentId: GOAL_ID,
        title: "Chromium UI Verification",
        detail: "Verify EN and ZH flows",
        spaceId: null,
        completed: false,
        source: null,
        updatedAt: ISO,
      },
    ],
    activity: { threadId: MAIN_THREAD, links: [], proposals: [], events: [] },
    tracking: { threadId: MAIN_THREAD, watches: [], checks: [] },
  };
}

function makeBookkeepingSnapshot(): PavraGoalBookkeepingSnapshot {
  return {
    threadId: MAIN_THREAD,
    entries: [
      {
        goalId: GOAL_ID,
        briefingSummary: "Phase 2B backend is wired; UI verification is the next milestone.",
        lastStudiedAt: ISO,
        usedModel: true,
        updates: [
          {
            at: ISO,
            summary: "Completed SSRF web research and scored ideas execution.",
            evidence: "All unit checks green.",
          },
        ],
        suggestions: [
          {
            suggestionId: SUGG_CHAT_ID,
            title: "Plan final QA pass",
            reason: "Open a focused side chat to review edge cases.",
            actionKind: "start_side_chat",
            payload: {
              actionKind: "start_side_chat",
              chatTitle: "Phase 2B QA",
              initialPrompt: "Review Phase 2B QA checklist.",
            },
            status: "pending",
            fingerprint: "a".repeat(64),
            createdAt: ISO,
          },
          {
            suggestionId: SUGG_SUBGOAL_ID,
            title: "Add rollback test subgoal",
            reason: "Track v2.18.1 compatibility explicitly.",
            actionKind: "add_subgoal",
            payload: {
              actionKind: "add_subgoal",
              subgoalTitle: "Verify v2.18.1 rollback",
              subgoalDetail: "Ensure legacy clients keep working.",
            },
            status: "pending",
            fingerprint: "b".repeat(64),
            createdAt: ISO,
          },
          {
            suggestionId: SUGG_ROUTINE_ID,
            title: "Propose daily check routine",
            reason: "Requires your explicit approval before scheduling.",
            actionKind: "propose_routine",
            payload: {
              actionKind: "propose_routine",
              text: "Check Phase 2B metrics daily",
              repeat: "daily",
              reportMode: "failures_only",
            },
            status: "pending",
            fingerprint: "c".repeat(64),
            createdAt: ISO,
          },
        ],
      },
    ],
  };
}

function makeRegistry(input: {
  readonly bookkeeping?: PavraGoalBookkeepingSnapshot;
  readonly goalBookkeepingSupported?: boolean;
  readonly onStudyNow?: (req: PavraStudyGoalNowInput) => void;
  readonly onDecideSuggestion?: (
    req: PavraDecideGoalSuggestionInput,
  ) => PavraDecideGoalSuggestionResult;
}) {
  const target = new PrimaryConnectionTarget({
    environmentId: ENV_ID,
    label: "Spark",
    httpBaseUrl: "https://example.test",
    wsBaseUrl: "wss://example.test",
  });
  const serverConfig = {
    pavraAssistant: true,
    pavraWorkspace: true,
    pavraJournal: true,
    pavraMemory: true,
    pavraProactive: true,
    pavraProactiveOutreach: true,
    pavraExecutableIdeas: true,
    ...(input.goalBookkeepingSupported === false ? {} : { pavraGoalBookkeeping: true }),
    pavraMuse: true,
    pavraHost: {
      role: "coordinator",
      id: "a".repeat(64),
      name: "Spark",
      taskProgress: true,
      sideChatTasks: true,
      routines: true,
    },
  } as unknown as ServerConfig;

  const rpcSession = {
    client: {
      [WS_METHODS.pavraStudyGoalNow]: (req: PavraStudyGoalNowInput) =>
        Effect.sync(() => {
          input.onStudyNow?.(req);
          return (
            input.bookkeeping?.entries[0] ?? {
              goalId: req.goalId,
              briefingSummary: "Updated analysis.",
              lastStudiedAt: ISO,
              usedModel: true,
              updates: [],
              suggestions: [],
            }
          );
        }),
      [WS_METHODS.pavraDecideGoalSuggestion]: (req: PavraDecideGoalSuggestionInput) =>
        Effect.sync(() => {
          if (input.onDecideSuggestion) {
            return input.onDecideSuggestion(req);
          }
          return {
            status: req.decision === "accept" ? ("accepted" as const) : ("dismissed" as const),
            suggestionId: req.suggestionId,
          };
        }),
    },
  };
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_envId, effect) =>
    SubscriptionRef.make(Option.some(rpcSession)).pipe(
      Effect.flatMap((sessionRef) =>
        Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, {
          target,
          session: sessionRef,
        } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"]),
      ),
    );
  const envRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    run,
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

  const sessionState = {
    authenticated: true,
    auth: { policy: "desktop-managed-local" },
    sessionMethod: "bearer-session-token",
    permissions: FULL_SCOPES,
  } as unknown as AuthSessionState;
  const httpClient = HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(sessionState))),
  );
  const runtimeContext = Context.make(EnvironmentRegistry.EnvironmentRegistry, envRegistry).pipe(
    Context.add(HttpClient.HttpClient, httpClient),
  );
  const preparedConnection = {
    environmentId: ENV_ID,
    target,
    httpBaseUrl: "https://example.test",
    wsBaseUrl: "wss://example.test",
    authMode: "none" as const,
  };
  const presentations = new Map<EnvironmentId, EnvironmentPresentation>([
    [
      ENV_ID,
      {
        entry: { target, profile: Option.none(), enabled: true },
        connection: { phase: "connected", error: null, traceId: null },
        serverConfig,
        refusedRouteIds: [],
      },
    ],
  ]);

  const threadRef = scopeThreadRef(ENV_ID, MAIN_THREAD);
  const seed = <A,>(atom: Atom.Atom<A>, value: A, skipInitialRun = false) =>
    skipInitialRun
      ? Atom.initialValue(atom, value, { skipInitialRun: true })
      : Atom.initialValue(atom, value);

  return AtomRegistry.make({
    initialValues: [
      seed(connectionAtomRuntime, AsyncResult.success(runtimeContext as never), true),
      seed(
        environmentCatalog.catalogAtom,
        AsyncResult.success({ isReady: true, entries: new Map() }),
        true,
      ),
      seed(
        environmentSession.preparedConnectionAtom(ENV_ID),
        AsyncResult.success(Option.some(preparedConnection as never)),
        true,
      ),
      seed(
        environmentSession.transportSessionAtom(ENV_ID),
        AsyncResult.success(Option.some(rpcSession as never)),
        true,
      ),
      seed(environmentSession.sessionStateAtom(ENV_ID), AsyncResult.success(sessionState), true),
      seed(environmentPresentations.presentationsAtom, presentations),
      seed(projectEnvironment.pavraTasksAtom(threadRef), AsyncResult.success([]), true),
      seed(
        projectEnvironment.pavraRoutinesAtom(threadRef),
        AsyncResult.success({ threadId: MAIN_THREAD, revision: 1, items: [], proposals: [] }),
        true,
      ),
      ...(input.bookkeeping
        ? [
            seed(
              projectEnvironment.pavraGoalBookkeepingAtom(threadRef),
              AsyncResult.success(input.bookkeeping),
              true,
            ),
          ]
        : []),
    ],
  });
}

function makeSession(overrides?: Partial<AssistantSession>): AssistantSession {
  return {
    threadRef: scopeThreadRef(ENV_ID, MAIN_THREAD),
    workspace: makeWorkspace(),
    tasksSupported: true,
    routinesSupported: true,
    journalSupported: true,
    proactiveSupported: true,
    proactiveOutreachSupported: true,
    executableIdeasSupported: true,
    goalBookkeepingSupported: true,
    museSupported: true,
    openWork: () => {},
    save: async () => true,
    edit: () => {},
    openSpace: () => {},
    openChat: () => {},
    openSource: () => {},
    discuss: () => {},
    draft: () => {},
    ...overrides,
  };
}

describe("Phase 2B Web UI: Researched Feed Sources/Badges, Executable Ideas, and Goal AI Briefing & Suggestions (EN + ZH + v2.18.1 Gating)", () => {
  it("renders researched Feed verified sources, stakeType, actBy, readerLink, and whyDidISeeThis in EN and ZH", async () => {
    const feedItem: PavraJournalItem = {
      id: "a".repeat(64),
      title: "Local AI Runtime Cuts Latency 35%",
      detail: "Verified benchmark shows major quantization improvements.",
      reason: "conversation",
      source: { kind: "message", threadId: MAIN_THREAD, messageId: "m1" },
      updatedAt: ISO,
      kicker: "Local AI",
      stakeType: "act",
      actBy: ACT_BY_ISO,
      readerLink: "goal",
      whyDidISeeThis: "Directly informs your Ship Phase 2B goal.",
      sources: [
        {
          title: "Runtime Benchmark Report",
          url: "https://docs.example.com/runtime-benchmark",
          publisher: "Docs Example",
        },
      ],
    };

    const enScreen = await render(
      <AssistantBriefItem
        item={feedItem}
        session={makeSession()}
        ideas={false}
        saved={false}
        unread
        important={false}
        focused={false}
        reduced={false}
        activeFeedback={null}
        focusText=""
        tasks={[]}
        timestampFormat="24-hour"
        busy={false}
        onMarkRead={() => {}}
        onFeedback={() => {}}
      />,
    );
    await expect.element(page.getByText("Act", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Act by:")).toBeVisible();
    await expect.element(page.getByText("Linked to goal")).toBeVisible();
    await expect.element(page.getByText("Directly informs your Ship Phase 2B goal.")).toBeVisible();
    const sourceLink = page.getByRole("link", { name: /Runtime Benchmark Report/ });
    await expect.element(sourceLink).toBeVisible();
    await expect
      .element(sourceLink)
      .toHaveAttribute("href", "https://docs.example.com/runtime-benchmark");
    await enScreen.unmount();

    const zhScreen = await render(
      <AssistantBriefItem
        item={feedItem}
        session={makeSession()}
        ideas={false}
        saved={false}
        unread
        important={false}
        focused={false}
        reduced={false}
        activeFeedback={null}
        focusText=""
        tasks={[]}
        timestampFormat="24-hour"
        busy={false}
        onMarkRead={() => {}}
        onFeedback={() => {}}
      />,
      { locale: "zh" },
    );
    await expect.element(page.getByText("行动", { exact: true })).toBeVisible();
    await expect.element(page.getByText("截止:")).toBeVisible();
    await expect.element(page.getByText("关联目标")).toBeVisible();
    await expect.element(page.getByText("来源:")).toBeVisible();
    await zhScreen.unmount();
  });

  it("renders Executable Ideas (lane/score, in_progress -> ready -> Open chat/goal/space, failed -> Retry) and v2.18.1 fallback", async () => {
    const executedCalls: Array<{ readonly id: string; readonly target?: string }> = [];
    const openedChats: ThreadId[] = [];
    const openedSpaces: string[] = [];
    const legacyActivated: Array<{ readonly id: string; readonly target: string }> = [];

    const baseIdea: PavraJournalItem = {
      id: "b".repeat(64),
      title: "Explore memory compaction",
      detail: "Launch a side chat to benchmark compaction savings.",
      reason: "conversation",
      source: { kind: "message", threadId: MAIN_THREAD, messageId: "m2" },
      updatedAt: ISO,
      domain: "research",
      lane: "explore",
      scores: { relevance: 8.5, novelty: 9, feasibility: 8.5, value: 8.8, composite: 8.7 },
      actionPlan: {
        target: "side_chat",
        title: "Explore memory compaction",
        prompt: "Benchmark compaction savings.",
      },
    };

    // 1. Initial pending idea -> clicking Start chat triggers onExecuteIdea
    const pendingScreen = await render(
      <AssistantBriefItem
        item={baseIdea}
        session={makeSession()}
        ideas
        saved={false}
        unread={false}
        important={false}
        focused={false}
        reduced={false}
        activeFeedback={null}
        focusText=""
        tasks={[]}
        timestampFormat="24-hour"
        busy={false}
        onMarkRead={() => {}}
        onFeedback={() => {}}
        onExecuteIdea={(item, target) =>
          executedCalls.push({ id: item.id, ...(target ? { target } : {}) })
        }
      />,
    );
    await expect.element(page.getByText("Explore", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Score 8.7/10")).toBeVisible();
    await page.getByRole("button", { name: "Start chat" }).click();
    expect(executedCalls).toEqual([{ id: baseIdea.id, target: "side_chat" }]);
    await pendingScreen.unmount();

    // 2. in_progress state (ZH locale)
    const buildingScreen = await render(
      <AssistantBriefItem
        item={{ ...baseIdea, buildStatus: "in_progress" }}
        session={makeSession()}
        ideas
        saved={false}
        unread={false}
        important={false}
        focused={false}
        reduced={false}
        activeFeedback={null}
        focusText=""
        tasks={[]}
        timestampFormat="24-hour"
        busy={false}
        onMarkRead={() => {}}
        onFeedback={() => {}}
        onExecuteIdea={() => {}}
      />,
      { locale: "zh" },
    );
    await expect.element(page.getByText("探索", { exact: true })).toBeVisible();
    await expect.element(page.getByText("评分 8.7/10")).toBeVisible();
    await expect.element(page.getByText("执行中…")).toBeVisible();
    await buildingScreen.unmount();

    // 3. ready -> Open chat & Open space
    const readyChatScreen = await render(
      <AssistantBriefItem
        item={{
          ...baseIdea,
          buildStatus: "ready",
          resultRef: { kind: "side_chat", threadId: SIDE_THREAD },
        }}
        session={makeSession({ openChat: (tid) => openedChats.push(tid) })}
        ideas
        saved={false}
        unread={false}
        important={false}
        focused={false}
        reduced={false}
        activeFeedback={null}
        focusText=""
        tasks={[]}
        timestampFormat="24-hour"
        busy={false}
        onMarkRead={() => {}}
        onFeedback={() => {}}
      />,
    );
    await page.getByRole("button", { name: "Open chat" }).click();
    expect(openedChats).toEqual([SIDE_THREAD]);
    await readyChatScreen.unmount();

    const readySpaceScreen = await render(
      <AssistantBriefItem
        item={{
          ...baseIdea,
          buildStatus: "ready",
          resultRef: { kind: "space", spaceId: SPACE_ID },
        }}
        session={makeSession({ openSpace: (sid) => openedSpaces.push(sid) })}
        ideas
        saved={false}
        unread={false}
        important={false}
        focused={false}
        reduced={false}
        activeFeedback={null}
        focusText=""
        tasks={[]}
        timestampFormat="24-hour"
        busy={false}
        onMarkRead={() => {}}
        onFeedback={() => {}}
      />,
    );
    await page.getByRole("button", { name: "Open space" }).click();
    expect(openedSpaces).toEqual([SPACE_ID]);
    await readySpaceScreen.unmount();

    // 4. failed -> Retry
    const failedScreen = await render(
      <AssistantBriefItem
        item={{
          ...baseIdea,
          buildStatus: "failed",
          buildError: "Transient timeout",
        }}
        session={makeSession()}
        ideas
        saved={false}
        unread={false}
        important={false}
        focused={false}
        reduced={false}
        activeFeedback={null}
        focusText=""
        tasks={[]}
        timestampFormat="24-hour"
        busy={false}
        onMarkRead={() => {}}
        onFeedback={() => {}}
        onExecuteIdea={(item) => executedCalls.push({ id: item.id })}
      />,
    );
    await expect.element(page.getByText("Transient timeout")).toBeVisible();
    await page.getByRole("button", { name: "Retry" }).click();
    expect(executedCalls.at(-1)).toEqual({ id: baseIdea.id });
    await failedScreen.unmount();

    // 5. v2.18.1 fallback (executableIdeasSupported: false -> calls legacy onActivateIdea, NOT onExecuteIdea)
    const legacyScreen = await render(
      <AssistantBriefItem
        item={baseIdea}
        session={makeSession({ executableIdeasSupported: false })}
        ideas
        saved={false}
        unread={false}
        important={false}
        focused={false}
        reduced={false}
        activeFeedback={null}
        focusText=""
        tasks={[]}
        timestampFormat="24-hour"
        busy={false}
        onMarkRead={() => {}}
        onFeedback={() => {}}
        onActivateIdea={(item, target) => legacyActivated.push({ id: item.id, target })}
        onExecuteIdea={() => {
          throw new Error("Should not call executeIdea on v2.18.1 host");
        }}
      />,
    );
    await page.getByRole("button", { name: "Start chat" }).click();
    expect(legacyActivated).toEqual([{ id: baseIdea.id, target: "chat" }]);
    await legacyScreen.unmount();
  });

  it("renders Goal Detail AI Briefing, Study now (EN + ZH), Suggestions Accept/Dismiss with direct navigation, and v2.18.1 capability gating", async () => {
    const studyCalls: PavraStudyGoalNowInput[] = [];
    const decideCalls: PavraDecideGoalSuggestionInput[] = [];
    const openedChats: ThreadId[] = [];
    const openedWork: Array<WorkDraft | undefined> = [];
    const onClose = vi.fn();

    const bookkeeping = makeBookkeepingSnapshot();
    const registry = makeRegistry({
      bookkeeping,
      onStudyNow: (req) => studyCalls.push(req),
      onDecideSuggestion: (req) => {
        decideCalls.push(req);
        if (req.decision === "accept" && req.suggestionId === SUGG_CHAT_ID) {
          return {
            status: "accepted",
            suggestionId: req.suggestionId,
            threadId: SIDE_THREAD,
          };
        }
        return {
          status: req.decision === "accept" ? "accepted" : "dismissed",
          suggestionId: req.suggestionId,
        };
      },
    });

    // 1. ZH locale renders AI 目标简报, 立即分析进展, 建议下一步, 采纳, 忽略
    const zhScreen = await render(
      <RegistryContext value={registry}>
        <ToastProvider>
          <AssistantGoalDetailDialog
            session={makeSession({
              openChat: (tid) => openedChats.push(tid),
              openWork: (draft) => openedWork.push(draft),
            })}
            goalId={GOAL_ID}
            timestampFormat="24-hour"
            onClose={onClose}
          />
        </ToastProvider>
      </RegistryContext>,
      { locale: "zh" },
    );

    await expect.element(page.getByText("AI 目标简报")).toBeVisible();
    await expect
      .element(page.getByText("Phase 2B backend is wired; UI verification is the next milestone."))
      .toBeVisible();
    await expect.element(page.getByText("建议下一步")).toBeVisible();
    await page.getByRole("button", { name: "立即分析进展" }).click();
    expect(studyCalls).toEqual([{ threadId: MAIN_THREAD, goalId: GOAL_ID }]);

    // Click Accept on first suggestion (start_side_chat) -> calls decideGoalSuggestion + navigates to Side Chat!
    await page.getByRole("button", { name: "采纳" }).first().click();
    expect(decideCalls[0]).toEqual({
      threadId: MAIN_THREAD,
      goalId: GOAL_ID,
      suggestionId: SUGG_CHAT_ID,
      decision: "accept",
    });
    expect(openedChats).toEqual([SIDE_THREAD]);

    // Click Dismiss on second suggestion -> calls decideGoalSuggestion with dismiss
    await page.getByRole("button", { name: "忽略" }).nth(1).click();
    expect(decideCalls[1]).toEqual({
      threadId: MAIN_THREAD,
      goalId: GOAL_ID,
      suggestionId: SUGG_SUBGOAL_ID,
      decision: "dismiss",
    });
    await zhScreen.unmount();

    // 2. v2.18.1 host (goalBookkeepingSupported: false) hides AI Goal Briefing & Suggestions completely!
    const legacyRegistry = makeRegistry({ bookkeeping, goalBookkeepingSupported: false });
    const legacyScreen = await render(
      <RegistryContext value={legacyRegistry}>
        <ToastProvider>
          <AssistantGoalDetailDialog
            session={makeSession({ goalBookkeepingSupported: false })}
            goalId={GOAL_ID}
            timestampFormat="24-hour"
            onClose={() => {}}
          />
        </ToastProvider>
      </RegistryContext>,
    );
    await expect.element(page.getByText("Ship Phase 2B")).toBeVisible();
    await expect.element(page.getByText("AI goal briefing")).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Study now" })).not.toBeInTheDocument();
    await expect.element(page.getByText("Suggested next steps")).not.toBeInTheDocument();
    await legacyScreen.unmount();
  });
});
