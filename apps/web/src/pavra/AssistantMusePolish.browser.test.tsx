import type { AssistantSession, WorkspaceEditor } from "@t3tools/client-runtime/pavra/workspace";
import {
  EnvironmentId,
  MessageId,
  ThreadId,
  type PavraWorkspace,
  type PavraWorkspaceChange,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../test/render";
import "~/index.css";
import "./assistant.css";
import { AssistantGoals } from "./AssistantGoals";
import { PersonalMessageReactionMenu } from "./PersonalMessageReactions";
import { PersonalTypingBubble } from "./PersonalTypingBubble";

const envId = EnvironmentId.make("local");
const mainThreadId = ThreadId.make("pavra-assistant-main");
const updatedAt = "2026-12-18T10:00:00.000Z";

function makeGoal(id: string, title: string, parentId?: string) {
  return {
    id,
    title,
    spaceId: null,
    completed: false,
    detail: "",
    source: null,
    updatedAt,
    ...(parentId ? { parentId } : {}),
  };
}

function makeSession(goals: PavraWorkspace["goals"], options?: { readonly goalReorder?: boolean }) {
  const changes: PavraWorkspaceChange[] = [];
  const edits: WorkspaceEditor[] = [];
  const workspace: PavraWorkspace = {
    version: 1,
    revision: 1,
    mainThreadId,
    goalTracking: true,
    ...(options?.goalReorder === false ? {} : { goalReorder: true as const }),
    displayName: "Pavra",
    preferences: "",
    reactions: [],
    spaces: [],
    chats: [],
    goals,
    saved: [],
  };
  const session: AssistantSession = {
    threadRef: { environmentId: envId, threadId: mainThreadId },
    workspace,
    save: async (change) => {
      changes.push(change);
      return true;
    },
    edit: (editor) => {
      edits.push(editor);
    },
    openSpace: () => {},
    openChat: () => {},
    openSource: () => {},
    discuss: () => {},
  };
  return { session, changes, edits };
}

describe("Pavra Muse UX polish (web browser)", () => {
  it("reorders goals, collapses subgoals, and degrades cleanly on older hosts without goalReorder", async () => {
    await page.viewport(800, 900);
    const g1 = makeGoal("10000000-0000-4000-8000-000000000001", "Ship Android build");
    const g2 = makeGoal("10000000-0000-4000-8000-000000000002", "Verify Electron app");
    const sub1 = makeGoal("10000000-0000-4000-8000-000000000003", "Check 412x915 layout", g1.id);

    const capable = makeSession([g1, sub1, g2], { goalReorder: true });
    {
      await using _screen = await render(<AssistantGoals session={capable.session} />);
      // Subgoal is visible initially, then collapses cleanly when toggle is clicked.
      await expect.element(page.getByText("Check 412x915 layout")).toBeVisible();
      await page.getByRole("button", { name: "Hide subgoals" }).click();
      await expect.element(page.getByText("Check 412x915 layout")).not.toBeInTheDocument();
      await page.getByRole("button", { name: "Show subgoals" }).click();
      await expect.element(page.getByText("Check 412x915 layout")).toBeVisible();

      // Reorder via action menu sends exact reorderGoal change.
      await page.getByRole("button", { name: /Goal actions · Ship Android build/ }).click();
      await page.getByRole("menuitem", { name: "Move down" }).click();
      expect(capable.changes).toContainEqual({
        action: "reorderGoal",
        id: g1.id,
        parentId: null,
        beforeId: null,
      });
    }

    // Older host without goalReorder hides reorder actions and disables drag handles.
    const legacy = makeSession([g1, sub1, g2], { goalReorder: false });
    {
      await using _screen = await render(<AssistantGoals session={legacy.session} />);
      await page.getByRole("button", { name: /Goal actions · Ship Android build/ }).click();
      await expect
        .element(page.getByRole("menuitem", { name: "Move down" }))
        .not.toBeInTheDocument();
    }
  });

  it("renders overlapping reaction pill with exact timestamp header in menu", async () => {
    await page.viewport(800, 700);
    const reacted: Array<{ messageId: string; reaction: string | null }> = [];
    const actions = {
      openDrawer: () => {},
      displayName: "Pavra",
      chatTitle: null,
      openLibrary: () => {},
      editIdentity: () => {},
      isSaved: () => false,
      toggleSave: () => {},
      reactionFor: () => "👍",
      react: (input: { readonly messageId: string; readonly reaction: string | null }) => {
        reacted.push(input);
      },
    };
    await using _screen = await render(
      <div className="p-8">
        <PersonalMessageReactionMenu
          actions={actions}
          message={{ id: MessageId.make("m1"), runId: null }}
          text="Hello from Pavra"
          timestampLabel="Today at 14:23"
          overlap
        />
      </div>,
    );
    const trigger = page.getByRole("button", { name: /Reaction: 👍/ });
    await expect.element(trigger).toBeVisible();
    await trigger.click();
    await expect.element(page.getByText("Today at 14:23")).toBeVisible();
    await page.getByRole("button", { name: /React with ❤️/ }).click();
    expect(reacted).toEqual([{ messageId: "m1", reaction: "❤️" }]);
  });

  it("delays showing PersonalTypingBubble for 180ms to prevent ultra-fast flashes", async () => {
    await using _screen = await render(<PersonalTypingBubble />);
    await expect.element(page.getByRole("status", { name: "Thinking" })).not.toBeInTheDocument();
    await expect.element(page.getByRole("status", { name: "Thinking" })).toBeVisible();
  });
});
