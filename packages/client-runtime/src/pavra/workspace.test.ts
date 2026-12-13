import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  type PavraTaskSummary,
  type PavraWorkspace,
  type PavraWorkspaceChange,
  PavraWorkspaceFrame,
} from "@t3tools/contracts";
import { applyWorkspaceFrame, workspaceFrame } from "@t3tools/shared/pavra/workspaceFrames";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import {
  assistantMessages,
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
    const fromSide = workspaceContent(side, workspace, messages, [task]);
    expect(fromSide.feed.map((row) => row.text)).toEqual(["Private side history"]);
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
