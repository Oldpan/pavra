import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { PavraTaskSummary } from "@t3tools/contracts/pavraAssistant";
import type { PavraJournal } from "@t3tools/contracts/pavraJournal";
import { PavraWorkspace, PavraWorkspaceFrame } from "@t3tools/contracts/pavraWorkspace";
import { applyWorkspaceFrame, workspaceFrame } from "@t3tools/shared/pavra/workspaceFrames";
import * as Schema from "effect/Schema";
import { describe, it, expect } from "vite-plus/test";
import { openLibraryHit, searchLibrary } from "./librarySearch.ts";
import {
  goalTrackingFor,
  upcomingWatches,
  visibleWatchAlert,
  resultCandidates,
} from "./tracking.ts";
import {
  pendingReviewsForChat,
  visibleResults,
  workspaceMatchesThread,
  type AssistantSession,
  type AssistantMessage,
} from "./workspace.ts";

const main = ThreadId.make("pavra-assistant-test");
const side = ThreadId.make("pavra-assistant-side-00000000-0000-4000-8000-000000000001");
const updatedAt = "2026-12-12T10:00:00.000Z";
const next = "2026-12-13T10:00:00.000Z";
const goalId = "10000000-0000-4000-8000-000000000000";
const childId = "20000000-0000-4000-8000-000000000000";
const goal = {
  id: goalId,
  title: "Release",
  spaceId: null,
  source: null,
  completed: false,
  detail: "",
  updatedAt,
  suggested: true,
} as const;
const schedule = { repeat: "weekly", startAt: next, timeZone: "Asia/Shanghai" } as const;
const watch = {
  goalId,
  schedule,
  nextAt: next,
  paused: false,
  staleDays: 3,
  alertAt: updatedAt,
} as const;
const check = {
  goalId,
  at: updatedAt,
  scheduledFor: null,
  progress: "atRisk",
  waiting: 1,
  failed: 0,
  stalled: 0,
  openChildren: 1,
  totalChildren: 1,
  reminderDue: false,
} as const;
const task: PavraTaskSummary = {
  id: "b".repeat(64),
  status: "completed",
  reportPreview: "Mac result",
  machineId: "c".repeat(64),
  machineName: "Mac",
  updatedAt: null,
  title: "Run tests",
  unreachable: false,
};
const report = {
  id: "d".repeat(64),
  source: { kind: "task", taskId: task.id },
  goalId,
  kind: "report",
  title: task.title,
  preview: "Sensitive excerpt",
  updatedAt,
} as const;
const privateView: PavraWorkspace = {
  version: 1,
  revision: 3,
  mainThreadId: main,
  goalTracking: true,
  goals: [goal, { ...goal, id: childId, parentId: goalId, title: "Test APK" }],
  displayName: "Pavra",
  preferences: "",
  saved: [],
  spaces: [],
  reactions: [],
  chats: [{ threadId: side, spaceId: null, archived: false, updatedAt, title: "QA" }],
  tracking: {
    threadId: side,
    suggestions: [
      {
        action: "track",
        goalId,
        id: "a".repeat(64),
        title: "Check release",
        schedule,
        staleDays: 3,
        createdAt: updatedAt,
      },
    ],
    watches: [{ ...watch, goalId: childId, paused: true, nextAt: updatedAt }, watch],
    checks: [check, { ...check, at: next }],
  },
  activity: {
    threadId: side,
    proposals: [],
    events: [],
    links: [{ goalId, taskId: task.id, title: task.title }],
  },
  results: { threadId: side, items: [report] },
};
const journal: PavraJournal = {
  threadId: side,
  revision: "a".repeat(64),
  preferences: {
    autoNotes: false,
    autoBriefs: false,
    importantReminders: false,
    quietFrom: 22 * 60,
    quietUntil: 8 * 60,
  },
  notes: [],
  shared: [],
  reminders: [],
  feed: [],
  ideas: [],
  topics: [],
};
function session(workspace = privateView, threadId = side): AssistantSession {
  return {
    threadRef: { threadId, environmentId: EnvironmentId.make("spark") },
    workspace,
    tasksSupported: true,
    save: async () => false,
    edit: () => undefined,
    openChat: () => undefined,
    openSpace: () => undefined,
    openSource: () => undefined,
    discuss: () => undefined,
  };
}
describe("private goal checks and saved results", () => {
  it("merges checks with regular proposals only for the current chat, newest first", () => {
    const current: PavraWorkspace = {
      ...privateView,
      activity: {
        ...privateView.activity!,
        proposals: [
          {
            id: "f".repeat(64),
            action: "update",
            goalId,
            title: "Update release",
            createdAt: next,
          },
        ],
      },
    };
    expect(pendingReviewsForChat(session(current)).map((review) => review.action)).toEqual([
      "update",
      "track",
    ]);
    expect(pendingReviewsForChat(session(current, main))).toEqual([]);
    const { tracking, ...older } = current;
    expect(pendingReviewsForChat(session(older))).toEqual(current.activity?.proposals);
    expect(
      pendingReviewsForChat(session({ ...current, tracking: { ...tracking!, threadId: main } })),
    ).toEqual([]);
  });

  it("finds retained results only in their chat and respects task permission on older reports", () => {
    const current = session();
    const input = { session: current, messages: [], tasks: [] };
    const query = "sensitive excerpt";
    const hits = searchLibrary(input, null, query);
    expect(hits).toMatchObject([
      { kind: "results", target: { kind: "source", source: report.source } },
    ]);
    let opened: unknown;
    openLibraryHit(
      {
        ...current,
        openSource: (source) => {
          opened = source;
        },
      },
      hits[0]!,
    );
    expect(opened).toEqual(report.source);
    expect(
      searchLibrary({ ...input, session: { ...current, tasksSupported: false } }, null, query),
    ).toEqual([]);
    expect(searchLibrary({ ...input, session: session(privateView, main) }, null, query)).toEqual(
      [],
    );
    const otherChat = {
      ...report,
      kind: "message" as const,
      source: {
        kind: "message" as const,
        threadId: main,
        messageId: "foreign",
        itemId: TurnItemId.make("other"),
      },
    };
    expect(
      searchLibrary(
        {
          ...input,
          session: session({ ...privateView, results: { threadId: side, items: [otherChat] } }),
        },
        null,
        query,
      ),
    ).toEqual([]);
    expect(
      searchLibrary(
        {
          ...input,
          session: session({
            ...privateView,
            results: {
              threadId: side,
              items: [{ ...otherChat, source: { ...otherChat.source, threadId: side } }],
            },
          }),
        },
        null,
        query,
      ),
    ).toHaveLength(1);
  });

  it("delivers only changed rows and rejects a mixed owner even with matching revisions", () => {
    const wire = Schema.fromJsonString(PavraWorkspaceFrame);
    const encode = Schema.encodeSync(wire);
    const decode = Schema.decodeUnknownSync(wire);
    const full = decode(encode(workspaceFrame(null, privateView)));
    expect(applyWorkspaceFrame(null, full)).toEqual(privateView);
    const after = {
      ...privateView,
      revision: 4,
      tracking: { ...privateView.tracking!, checks: [check] },
      results: { threadId: side, items: [{ ...report, goalId: null }] },
    };
    const delta = workspaceFrame(privateView, after);
    if ("version" in delta) throw new Error("Expected private patch");
    expect(encode(delta)).not.toContain("Check release");
    expect(applyWorkspaceFrame(privateView, decode(encode(delta)))).toEqual(after);
    expect(
      applyWorkspaceFrame(privateView, {
        ...delta,
        tracking: { ...delta.tracking!, threadId: main },
      }),
    ).toBeNull();
    expect(
      applyWorkspaceFrame(privateView, {
        ...delta,
        results: { ...delta.results!, threadId: main },
      }),
    ).toBeNull();
    expect(
      applyWorkspaceFrame(privateView, {
        ...delta,
        results: { threadId: side, items: { start: 2, remove: 0, items: [] } },
      }),
    ).toBeNull();
    expect(
      applyWorkspaceFrame(privateView, {
        ...delta,
        tracking: {
          threadId: side,
          checks: { start: 0, remove: 0, items: Array.from({ length: 96 }, () => check) },
        },
      }),
    ).toBeNull();
    expect(
      applyWorkspaceFrame(null, { ...after, results: { threadId: main, items: [] } }),
    ).toBeNull();
    const { results: _results, tracking: _tracking, ...legacy } = privateView;
    expect(workspaceFrame(legacy, after)).toBe(after);
    expect(applyWorkspaceFrame(legacy, delta)).toBeNull();
    const rename = workspaceFrame(privateView, {
      ...privateView,
      revision: 4,
      displayName: "Frog",
    });
    expect(encode(rename)).not.toContain(report.preview);
    expect(applyWorkspaceFrame(privateView, decode(encode(rename)))?.results).toBe(
      privateView.results,
    );
  });
  it("only shows active checks after quiet hours in the owning conversation", () => {
    const own = session();
    const view = goalTrackingFor(own, goalId);
    expect(view.canChange).toBe(true);
    expect(view.latest?.at).toBe(next);
    expect(view.results).toEqual([report]);
    expect(view.children[0]?.id).toBe(childId);
    expect(upcomingWatches(own).map((p) => p.goal.id)).toEqual([goalId, childId]);
    expect(visibleWatchAlert(own, journal, 480)?.id).toBe(goalId);
    expect(visibleWatchAlert(own, journal, 479)).toBeNull();
    expect(visibleWatchAlert(own, journal, 1320)).toBeNull();
    expect(visibleWatchAlert(own, { ...journal, threadId: main }, 600)).toBeNull();
    const archived = session({
      ...privateView,
      chats: privateView.chats.map((row) => ({ ...row, archived: true })),
    });
    expect(visibleWatchAlert(archived, journal, 600)).toBeNull();
    expect(goalTrackingFor(archived, goalId).canChange).toBe(false);
    expect(visibleResults(archived)).toEqual([report]);
    expect(goalTrackingFor({ ...own, tasksSupported: false }, goalId)).toMatchObject({
      results: [],
      links: [],
    });
    expect(workspaceMatchesThread(privateView, main)).toBe(false);
    expect(goalTrackingFor(session(privateView, main), goalId)).toMatchObject({
      results: [],
      checks: [],
      links: [],
      children: [],
      watch: null,
    });
    expect(visibleWatchAlert(session(privateView, main), journal, 540)).toBeNull();
  });
  it("distinguishes multiple files, a settled response and a task and skips stale, duplicate and saved items", () => {
    const attachment = {
      id: "img",
      name: "shot.png",
      sizeBytes: 14,
      mimeType: "image/png",
      type: "image",
    } as const;
    const message: AssistantMessage = {
      sourceThreadId: side,
      itemId: TurnItemId.make("answer"),
      id: "q",
      streaming: false,
      text: "🧪".repeat(160),
      role: "assistant",
      updatedAt,
      attachments: [
        attachment,
        {
          ...attachment,
          type: "file",
          id: "csv",
          name: "/tmp/private/report.CSV",
          mimeType: "text/csv",
        },
        { ...attachment, type: "file", id: "pdf", name: "doc.pdf", mimeType: "application/pdf" },
      ],
    };
    const input = [
      message,
      message,
      { ...message, sourceThreadId: main, id: "cross" },
      { ...message, id: "draft", streaming: true },
      { ...message, id: "upload", role: "user" as const, attachments: [] },
    ];
    const own = session({ ...privateView, results: { threadId: side, items: [] } });
    const candidates = resultCandidates(own, input, [
      task,
      task,
      { ...task, id: "0".repeat(64), reportPreview: "" },
    ]);
    expect(candidates.map((row) => row.kind)).toEqual([
      "image",
      "data",
      "document",
      "message",
      "report",
    ]);
    expect(candidates[1]?.title).toBe("report.CSV");
    expect(candidates[3]?.preview).toBe("🧪".repeat(139) + "…");
    const [single, multi, reportWithPrefix] = resultCandidates(
      own,
      [
        { ...message, text: "发布完成", attachments: [] },
        {
          ...message,
          id: "r",
          itemId: TurnItemId.make("other"),
          text: "Tests\r\nAll passed.",
          attachments: [],
        },
      ],
      [{ ...task, title: "Test", reportPreview: "Testing finished." }],
    );
    expect(single?.preview).toBe("");
    expect(multi?.preview).toBe("All passed.");
    expect(reportWithPrefix?.preview).toBe("Testing finished.");
    const saved = { ...candidates[1]!, id: "e".repeat(64), goalId: null, updatedAt };
    const current = session({
      ...privateView,
      results: { threadId: side, items: [report, saved] },
    });
    expect(resultCandidates(current, input, [task]).map((row) => row.kind)).toEqual([
      "image",
      "document",
      "message",
    ]);
    expect(resultCandidates({ ...own, tasksSupported: false }, [], [task])).toEqual([]);
    expect(resultCandidates(session(privateView, main), input, [task])).toEqual([]);
    expect(
      visibleResults(
        session({
          ...privateView,
          results: {
            threadId: side,
            items: [
              {
                ...saved,
                source: {
                  kind: "message",
                  threadId: main,
                  itemId: TurnItemId.make("answer"),
                  messageId: "cross",
                },
              },
            ],
          },
        }),
      ),
    ).toEqual([]);
  });
});
