import {
  EnvironmentId,
  MessageId,
  PAVRA_TOPIC_REFRESH_MS,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  type PavraJournal,
  type PavraJournalItem,
  type PavraTaskSummary,
  type PavraWorkspace,
  type PavraWorkspaceChange,
  PavraWorkspaceFrame,
} from "@t3tools/contracts";
import { applyWorkspaceFrame, workspaceFrame } from "@t3tools/shared/pavra/workspaceFrames";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import {
  assistantMessages,
  applyGoalAction,
  canScheduleGoal,
  defaultGoalSchedule,
  goalActions,
  goalGroups,
  localGoalTime,
  parseLocalGoalTime,
  validGoalTime,
  type AssistantSession,
  clipped,
  discussionPrompt,
  formChange,
  ideaPreview,
  initialWorkspaceForm,
  isLocalWorkspaceMessage,
  projectChoices,
  saveWorkspaceChange,
  supportsAssistantWorkspace,
  workspaceActions,
  workspaceContent,
  workspaceDrawerRows,
  workspaceEditConflict,
  workspaceMatchesThread,
} from "./workspace.ts";
import {
  journalEntries,
  journalDraft,
  journalGoal,
  searchLibrary,
  openLibraryHit,
  visibleGoalReminder,
  visibleReminder,
  topicRefreshState,
} from "./journal.ts";

const main = ThreadId.make("pavra-assistant-main");
const side = ThreadId.make("pavra-assistant-side-00000000-0000-4000-8000-000000000001");
const spaceId = "10000000-0000-4000-8000-000000000000";
const updatedAt = "2026-12-12T10:00:00.000Z";
const timestamp = DateTime.makeUnsafe(updatedAt);
const source = { kind: "message", threadId: side, messageId: "answer" } as const;
const workspace: PavraWorkspace = {
  version: 1,
  mainThreadId: main,
  revision: 5,
  displayName: "Pavra",
  preferences: "",
  reactions: [],
  saved: [],
  spaces: [{ id: spaceId, title: "Work", projectId: null, updatedAt }],
  chats: [{ threadId: side, title: "Research", spaceId, archived: false, updatedAt }],
  goals: [],
};
const task: PavraTaskSummary = {
  id: "d".repeat(64),
  machineId: "e".repeat(64),
  machineName: "Mac",
  status: "completed",
  updatedAt,
  title: "Inspect build log",
  reportPreview: "All checks passed",
  unreachable: false,
};

describe("Pavra journal presentation", () => {
  const item: PavraJournalItem = {
    id: "f".repeat(64),
    title: "行动待确认",
    detail: "检查本次任务",
    updatedAt,
    reason: "waiting",
    source: { kind: "task", taskId: task.id },
  };
  const preferences = {
    autoNotes: true,
    autoBriefs: true,
    importantReminders: true,
    quietFrom: 22 * 60,
    quietUntil: 8 * 60,
  };
  const journal: PavraJournal = {
    threadId: side,
    revision: "a".repeat(64),
    preferences,
    reminders: [item.id],
    feed: [item],
    ideas: [],
    shared: [],
    notes: [],
    topics: [],
  };
  const goal = {
    id: "10000000-0000-4000-8000-000000000002",
    title: "周末安排",
    detail: "周五订车票",
    source: null,
    spaceId,
    completed: false,
    updatedAt,
    followUp: {
      startAt: updatedAt,
      nextAt: updatedAt,
      threadId: side,
      timeZone: "Asia/Shanghai",
      repeat: "weekly",
      state: "due",
    },
  } as const;
  const tracking = { ...workspace, goalTracking: true, goals: [goal] } as const;
  const threadRef = { environmentId: EnvironmentId.make("test"), threadId: side };

  it("keeps manual follow-ups in one chat and respects quiet hours separately from machine alerts", () => {
    const local = { ...journal, preferences: { ...preferences, importantReminders: false } };
    expect(visibleGoalReminder(workspace, local, 500)).toBeNull();
    expect(visibleGoalReminder(tracking, local, 7 * 60)).toBeNull();
    expect(visibleGoalReminder(tracking, local, 8 * 60)).toBe(goal);
    expect(visibleGoalReminder(tracking, { ...local, threadId: main }, 8 * 60)).toBeNull();
    expect(
      visibleGoalReminder(
        { ...tracking, chats: [{ ...tracking.chats[0]!, archived: true }] },
        local,
        510,
      ),
    ).toBeNull();
    const older = {
      ...goal,
      id: spaceId,
      followUp: { ...goal.followUp, nextAt: "2026-12-10T00:00:00.000Z" },
    };
    expect(visibleGoalReminder({ ...tracking, goals: [goal, older] }, local, 500)).toBe(older);
  });

  it("sends a single schedule, groups children and rejects stale edits across stream revisions", async () => {
    const editor = { type: "goal", parent: goal } as const;
    const childId = "10000000-0000-4000-8000-000000000003";
    const form = { ...initialWorkspaceForm(tracking, editor), title: "返程" };
    const schedule = defaultGoalSchedule(Date.parse(updatedAt), goal.followUp);
    expect(formChange(editor, form, childId, schedule)).toMatchObject({
      action: "planGoal",
      parentId: goal.id,
      spaceId,
      schedule: { repeat: "weekly" },
    });
    expect(validGoalTime(schedule, Date.parse(updatedAt))).toBe(true);
    expect(validGoalTime(schedule, Date.parse(schedule.startAt))).toBe(false);
    expect(parseLocalGoalTime(localGoalTime(schedule.startAt))).toBe(schedule.startAt);
    expect(parseLocalGoalTime("2027-02-30T14:40")).toBe("");
    const moved = { ...goal, spaceId: null };
    expect(workspaceEditConflict({ ...tracking, goals: [moved] }, editor, tracking)).toEqual({
      ...editor,
      parent: moved,
    });
    expect(workspaceEditConflict({ ...tracking, goals: [] }, editor, tracking)).toBe("missing");
    const child = { ...goal, id: childId, parentId: goal.id };
    const next = { ...tracking, revision: 6, goals: [goal, child] };
    expect(goalGroups(next, false)).toMatchObject([{ locked: true, done: 0, subgoals: [child] }]);
    expect(
      goalGroups({ ...next, goals: [goal, { ...child, completed: true }] }, false),
    ).toMatchObject([{ locked: false, done: 1 }]);
    expect(workspaceFrame(workspace, next)).toEqual(next);
    expect(applyWorkspaceFrame(tracking, workspaceFrame(tracking, next))).toEqual(next);
    const pending = {
      ...next,
      goals: [{ ...goal, followUp: { ...goal.followUp, state: "scheduled" as const } }],
    };
    const attempts: number[] = [];
    expect(
      await saveWorkspaceChange(
        tracking,
        { action: "goalReminder", id: goal.id, response: "acknowledge" },
        () => pending,
        async (revision) => {
          attempts.push(revision);
          return false;
        },
      ),
    ).toBe(false);
    expect(attempts).toEqual([tracking.revision]);
  });

  it("limits local search to loaded chat content, explicit excerpts and matching journal projections", () => {
    const messages = assistantMessages([
      reply(side, "周末去湖边\nMac’s test + [a]"),
      reply(main, "private text from main"),
    ]);
    const session = {
      threadRef,
      workspace: {
        ...tracking,
        saved: [{ source: { ...source, threadId: main }, text: "Explicit excerpt", updatedAt }],
      },
      journalSupported: true,
    };
    const input = { session, messages, tasks: [task] };
    const local = {
      ...journal,
      notes: [{ id: "note", summary: "私有笔记 周末", updatedAt, source }],
      shared: [{ id: "memory", summary: "已确认的偏好", updatedAt }],
      ideas: [{ ...item, id: "idea", title: "周末散步", source }],
    };
    expect(
      searchLibrary(input, local, "周末")
        .map((hit) => hit.kind)
        .sort(),
    ).toEqual(["chat", "goals", "ideas", "notes"]);
    expect(searchLibrary(input, local, "  MAC'S   TEST  ")[0]?.match).toBe("Mac’s test");
    expect(searchLibrary(input, local, "+ [a]")[0]?.kind).toBe("chat");
    expect(searchLibrary(input, local, "checks passed")[0]?.kind).toBe("tasks");
    expect(searchLibrary(input, local, "已确认")[0]?.target).toBeNull();
    expect(searchLibrary(input, local, "private text")).toEqual([]);
    expect(searchLibrary(input, local, "explicit")[0]?.kind).toBe("saved");
    expect(searchLibrary(input, { ...local, threadId: main }, "私有笔记")).toEqual([]);
    expect(
      searchLibrary(
        { ...input, session: { ...session, journalSupported: false } },
        local,
        "私有笔记",
      ),
    ).toEqual([]);
    expect(
      searchLibrary(
        {
          ...input,
          session: { ...session, threadRef: { ...threadRef, threadId: ThreadId.make("other") } },
        },
        local,
        "周末",
      ),
    ).toEqual([]);
    expect(searchLibrary(input, local, "   ")).toEqual([]);
    const hits = searchLibrary(
      { ...input, messages: [{ ...messages[0]!, streaming: true }] },
      local,
      "[a]",
    );
    expect(hits).toEqual([]);
  });

  it("only navigates or prefills a user-selected hit and never sends a message", async () => {
    const actions: string[] = [];
    const session: AssistantSession = {
      threadRef,
      workspace: tracking,
      journalSupported: true,
      draft: (text) => actions.push(text),
      edit: (editor) => actions.push(editor.type),
      openSpace: (id) => actions.push(id),
      openChat: (id) => actions.push(id),
      openSource: (source) => actions.push(source.kind),
      discuss: () => actions.push("unexpected"),
      save: async (change) => {
        actions.push(change.action);
        return true;
      },
    };
    const input = { session, messages: [], tasks: [task] };
    for (const word of ["周末", "work", "research", "checks passed"])
      openLibraryHit(session, searchLibrary(input, journal, word)[0]!);
    expect(actions).toEqual(["goal", spaceId, side, "task"]);
    expect(goalActions({ ...session, workspace }, goal)).toEqual(["editGoal", "discuss"]);
    const foreign = { ...session, threadRef: { ...threadRef, threadId: main } };
    expect(goalActions(foreign, goal)).not.toContain("acknowledge");
    const archived = {
      ...session,
      workspace: { ...tracking, chats: [{ ...tracking.chats[0]!, archived: true }] },
    };
    expect(canScheduleGoal(session)).toBe(true);
    expect(canScheduleGoal({ ...session, journalSupported: false })).toBe(false);
    expect(canScheduleGoal(archived)).toBe(false);
    expect(goalActions(archived, goal)).not.toContain("snooze");
    const paused = { ...goal, followUp: { ...goal.followUp, state: "paused" as const } };
    expect(goalActions(archived, paused)).not.toContain("resume");
    expect(goalActions(archived, paused)).toContain("cancelReminder");
    expect(goalActions(session, paused)).toContain("resume");
    const copy = pavraWorkspaceCopy();
    await applyGoalAction(foreign, goal, "acknowledge", copy);
    await applyGoalAction(session, goal, "discuss", copy);
    expect(actions.slice(4)).toEqual([copy.discussGoal + "\n\n> 周末安排\n> 周五订车票"]);
  });
  it("delivers unacknowledged items only during local waking hours", () => {
    expect(visibleReminder(journal, 21 * 60 + 59)).toBe(item);
    expect(visibleReminder(journal, 22 * 60)).toBeNull();
    expect(visibleReminder(journal, 0)).toBeNull();
    expect(visibleReminder(journal, 8 * 60 - 1)).toBeNull();
    expect(visibleReminder(journal, 8 * 60)).toBe(item);
    const daytime = {
      ...journal,
      preferences: { ...preferences, quietFrom: 600, quietUntil: 700 },
    };
    expect(visibleReminder(daytime, 599)).toBe(item);
    expect(visibleReminder(daytime, 600)).toBeNull();
    expect(visibleReminder(daytime, 700)).toBe(item);
    expect(
      visibleReminder({ ...journal, preferences: { ...preferences, quietFrom: 480 } }, 0),
    ).toBe(item);
    expect(
      visibleReminder(
        { ...journal, preferences: { ...preferences, importantReminders: false } },
        600,
      ),
    ).toBeNull();
    expect(visibleReminder({ ...journal, reminders: [] }, 600)).toBeNull();
    expect(visibleReminder({ ...journal, feed: [] }, 600)).toBeNull();
  });
  it("keeps dismissed feeds empty and uses only the saved text for the saved view", () => {
    const saved = [{ source, text: "An explicitly saved excerpt", updatedAt }];
    expect(journalEntries({ ...journal, feed: [] }, "feed", false, saved)).toEqual([]);
    expect(journalEntries(journal, "ideas", false, saved)).toEqual([]);
    expect(journalEntries(null, "feed", true, saved)).toEqual([]);
    expect(journalEntries(journal, "feed", true, saved)).toEqual([
      { kind: "saved", item: { ...saved[0], saved: true } },
    ]);
    expect(journalEntries(journal, "feed", false, saved)).toEqual([
      { kind: "journal", item, saved: false },
    ]);
    const current = journalGoal(item, false);
    expect(initialWorkspaceForm(workspace, current)).toMatchObject({ title: "", detail: "" });
  });
  it("retains public attribution for a news goal without inventing a workspace source or passing unchecked links", () => {
    const url = "https://news.google.com/rss/articles/id_1?oc=5";
    const article = (href: string): PavraJournalItem => ({
      ...item,
      title: "本周出行",
      reason: "topic",
      source: {
        kind: "news",
        topicId: spaceId,
        publishedAt: updatedAt,
        publisher: "日报",
        url: href,
      },
    });
    const editor = journalGoal(article(url), false);
    const draft = initialWorkspaceForm(workspace, editor);
    expect(draft).toMatchObject({ title: "本周出行", detail: "日报 · 2026-12-12\n" + url });
    expect(formChange(editor, draft, spaceId)).toMatchObject({ source: null, action: "goal" });
    expect(journalDraft("讨论", article(url))).toContain("> " + url);
    const unsafe = article("https://news.google.com.evil.example/read/article");
    expect(journalDraft("讨论", unsafe)).not.toContain("https");
    expect(initialWorkspaceForm(workspace, journalGoal(unsafe, false)).detail).toBe(
      "日报 · 2026-12-12",
    );
    expect(
      initialWorkspaceForm(
        workspace,
        journalGoal(article(url.replace("id_1", "a".repeat(650))), false),
      ).detail,
    ).toBe("日报 · 2026-12-12");
  });
  it("renders the refresh cooldown and pending state using the same interval as the server", () => {
    const topic = {
      id: spaceId,
      query: "Rail",
      enabled: true,
      failed: false,
      lastCheckedAt: updatedAt,
    };
    const at = Date.parse(updatedAt) + PAVRA_TOPIC_REFRESH_MS;
    expect(topicRefreshState(topic, true, at - 1)).toBe("cooldown");
    expect(topicRefreshState({ ...topic, refreshing: true }, true, at)).toBe("refreshing");
    expect(topicRefreshState({ ...topic, lastCheckedAt: null }, true, at)).toBe("refreshing");
    expect(topicRefreshState(topic, true, at)).toBe("refresh");
    expect(topicRefreshState(topic, false, at)).toBe("paused");
    expect(topicRefreshState({ ...topic, enabled: false }, true, at)).toBe("paused");
  });
});

function reply(id: ThreadId, text: string) {
  const item = {
    type: "assistant_message" as const,
    id: TurnItemId.make("item"),
    threadId: id,
    runId: RunId.make("run"),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed" as const,
    title: null,
    startedAt: timestamp,
    completedAt: timestamp,
    updatedAt: timestamp,
    messageId: MessageId.make(source.messageId),
    text,
    streaming: false,
  };
  return {
    item,
    sourceItemId: item.id,
    sourceThreadId: id,
    visibility: "local",
    position: 1,
  } satisfies OrchestrationV2ProjectedTurnItem;
}

describe("personal assistant workspace", () => {
  it("sends changes only against the caller's last snapshot and restarts cleanly on rebind", () => {
    const wire = Schema.fromJsonString(PavraWorkspaceFrame);
    const encode = Schema.encodeSync(wire);
    const decode = Schema.decodeUnknownSync(wire);
    const full = {
      ...workspace,
      saved: [{ source, text: "Only the user saved this", updatedAt }],
      preferences: "Use Celsius",
    };
    const first = workspaceFrame(null, full);
    const received = applyWorkspaceFrame(null, decode(encode(first)));
    expect(received).toEqual(full);
    const next: PavraWorkspace = {
      ...full,
      revision: 7,
      reactions: [{ source, reaction: "👍" }],
    };
    const patch = encode(workspaceFrame(received, next));
    expect(patch).not.toContain(full.preferences);
    expect(patch).not.toContain("Only the user saved this");
    expect(patch).not.toContain("Research");
    expect(applyWorkspaceFrame(null, decode(patch))).toBeNull();
    expect(applyWorkspaceFrame(next, decode(patch))).toBeNull();
    const result = applyWorkspaceFrame(received, decode(patch));
    expect(result).toEqual(next);
    expect(result?.saved).toBe(received?.saved);
    const removed = {
      ...next,
      revision: 8,
      preferences: "",
      chats: next.chats.map((chat) => ({ ...chat, spaceId: null })),
      spaces: [],
      saved: [],
    };
    expect(applyWorkspaceFrame(result, decode(encode(workspaceFrame(result, removed))))).toEqual(
      removed,
    );
    expect(
      applyWorkspaceFrame(removed, {
        baseRevision: 8,
        revision: 9,
        saved: { start: 0, remove: 1, items: [] },
      }),
    ).toBeNull();
    const rotated = {
      ...workspace,
      revision: 9,
      mainThreadId: ThreadId.make("pavra-assistant-reopened"),
    };
    const reset = workspaceFrame(removed, rotated);
    expect(reset).toBe(rotated);
    expect(applyWorkspaceFrame(null, decode(encode(reset)))).toEqual(rotated);
    expect(workspaceFrame(rotated, workspace)).toBe(workspace);
  });

  it("accepts only this host's registered chats and active ordinary project choices", () => {
    expect(supportsAssistantWorkspace(main, { pavraAssistant: true })).toBe(false);
    expect(supportsAssistantWorkspace(side, { pavraAssistant: true, pavraWorkspace: true })).toBe(
      true,
    );
    expect(
      supportsAssistantWorkspace("pavra-supervisor-spark", {
        pavraAssistant: true,
        pavraWorkspace: true,
      }),
    ).toBe(false);
    expect(workspaceMatchesThread(workspace, side)).toBe(true);
    expect(workspaceMatchesThread(workspace, ThreadId.make(side + "-other"))).toBe(false);
    const environmentId = EnvironmentId.make("spark");
    const project = { id: ProjectId.make("a"), title: "A", environmentId };
    expect(
      projectChoices(environmentId, [
        project,
        { ...project, environmentId: EnvironmentId.make("mac") },
        { ...project, id: ProjectId.make("pavra-home-x") },
        { ...project, archivedAt: updatedAt },
        { ...project, isScratch: true },
        { ...project, deletedAt: updatedAt },
      ]),
    ).toEqual([{ id: project.id, title: project.title }]);
    const archived = {
      ...workspace,
      chats: workspace.chats.map((chat) => ({ ...chat, archived: true })),
    };
    expect(workspaceDrawerRows(archived, spaceId, "", false).chats).toEqual([]);
    expect(workspaceDrawerRows(archived, spaceId, "seaRch", true).chats).toEqual(archived.chats);
  });

  it("keeps text and files local, filters draft and inherited replies and distinguishes reactions from saves", () => {
    const first = reply(main, "A result. Would you like a checklist?");
    const other = reply(side, "Private side history");
    const rows: OrchestrationV2ProjectedTurnItem[] = [
      first,
      other,
      { ...other, sourceThreadId: main },
      { ...first, visibility: "inherited" },
      { ...first, item: { ...first.item, streaming: true } },
      { ...first, item: { ...first.item, phase: "commentary" } },
      { ...first, item: { ...first.item, status: "cancelled" } },
    ];
    expect(isLocalWorkspaceMessage(other, main)).toBe(false);
    const messages = assistantMessages(rows);
    expect(messages).toHaveLength(2);
    const local = workspaceContent(main, workspace, messages, [task]);
    expect(local.feed.map((entry) => entry.text)).toEqual([
      "Inspect build log\nAll checks passed",
      first.item.text,
    ]);
    const labels = {
      reviewSaved: "Saved follow-up",
      reviewWaiting: "Waiting for input",
      savedExcerpt: "Saved",
      discussPrompt: "Discuss",
    };
    expect(ideaPreview(local.ideas[0]!, labels).title).toContain("Would you like");
    const fromSide = workspaceContent(side, workspace, messages, []);
    expect(fromSide.feed.map((row) => row.text)).toEqual(["Private side history"]);
    expect(
      workspaceContent(side, workspace, messages, [task]).feed.some(
        (row) => row.task?.id === task.id,
      ),
    ).toBe(true);
    const changes: PavraWorkspaceChange[] = [];
    const actions = workspaceActions(
      side,
      workspace,
      () => {},
      () => {},
      async (change) => {
        changes.push(change);
        return true;
      },
      () => {},
    );
    actions.react({ messageId: source.messageId, reaction: "❤️" });
    expect(changes).toEqual([{ action: "react", source, reaction: "❤️" }]);
    actions.toggleSave(source.messageId, "Selected excerpt");
    expect(changes[1]).toEqual({ action: "save", source, text: "Selected excerpt" });
    const saved = workspaceContent(
      main,
      { ...workspace, saved: [{ source, text: "Selected excerpt", updatedAt }] },
      messages,
      [],
    );
    const shared = saved.ideas.find((entry) => entry.focus === "saved")!;
    expect(shared.source).toEqual(source);
    expect(discussionPrompt(labels, shared, workspace)).toBe(
      "Saved follow-up\n\n> Research\n> Selected excerpt",
    );
    expect(saved.feed.some((entry) => entry.text.includes("Private side"))).toBe(false);
    expect(
      initialWorkspaceForm(workspace, { type: "goal", activity: fromSide.feed[0]! }),
    ).toMatchObject({ title: "", detail: "" });
    expect(initialWorkspaceForm(workspace, { type: "goal", activity: shared }).detail).toBe(
      "Selected excerpt",
    );
    expect(clipped("abc😊xyz", 5)).toBe("abc…");
  });

  it("only carries an open question until the next reply and surfaces waiting work separately", () => {
    const question = assistantMessages([reply(main, "继续吗？")])[0]!;
    const messages = [
      question,
      {
        ...question,
        id: "user",
        role: "user" as const,
        text: "继续",
        attachments: [
          {
            type: "file" as const,
            id: "file-one",
            mimeType: "audio/mp4",
            name: "demo.m4a",
            sizeBytes: 16,
          },
        ],
      },
    ];
    const result = workspaceContent(main, workspace, messages, [{ ...task, status: "waiting" }]);
    expect(result.ideas.map((entry) => entry.focus)).toEqual(["waiting"]);
    expect(result.files[0]?.media).toBe(true);
    expect(workspaceContent(side, workspace, messages, [task]).files).toEqual([]);
  });

  it("retries independent writes once and preserves the user's edits across conflicting changes", async () => {
    const editor = { type: "rename" } as const;
    const form = {
      ...initialWorkspaceForm(workspace, editor),
      title: " Finch ",
      detail: "  Use metric units  ",
    };
    const change = formChange(editor, form, spaceId);
    expect(change).toEqual({
      action: "rename",
      displayName: "Finch",
      preferences: "Use metric units",
    });
    const newer = { ...workspace, revision: 6, spaces: [] };
    const changed = { ...newer, preferences: "Use miles" };
    expect(workspaceEditConflict(newer, editor, workspace)).toBeNull();
    expect(workspaceEditConflict(changed, editor, workspace)).toEqual(editor);
    expect(
      workspaceEditConflict(newer, { type: "space", space: workspace.spaces[0]! }, workspace),
    ).toBe("missing");
    const attempted: number[] = [];
    const write = async (revision: number) => {
      attempted.push(revision);
      return revision === 6;
    };
    expect(await saveWorkspaceChange(workspace, change, () => newer, write)).toBe(true);
    expect(attempted).toEqual([5, 6]);
    attempted.length = 0;
    expect(await saveWorkspaceChange(workspace, change, () => changed, write)).toBe(false);
    expect(
      await saveWorkspaceChange(workspace, change, () => ({ ...newer, mainThreadId: side }), write),
    ).toBe(false);
    expect(
      await saveWorkspaceChange(
        workspace,
        { action: "newChat", id: spaceId, title: "One", spaceId },
        () => newer,
        write,
      ),
    ).toBe(false);
    expect(attempted).toEqual([5, 5, 5]);
  });
});
