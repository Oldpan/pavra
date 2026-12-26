import {
  workspaceActions,
  type AssistantSession,
  type WorkspaceEditor,
} from "@t3tools/client-runtime/pavra/workspace";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PavraWorkspace, PavraWorkspaceChange } from "@t3tools/contracts/pavraWorkspace";
import { useRef, useState, type CSSProperties } from "react";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";
import "~/index.css";
import "./assistant.css";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "~/workspaceTitlebar";
import { AssistantDesktopPanel, AssistantDrawer, AssistantEditor } from "./AssistantDrawer";
import { AssistantGoals } from "./AssistantGoals";
import { ASSISTANT_DESKTOP_MEDIA_QUERY } from "./assistantPanelState";
import { PersonalChatHeader } from "./PersonalChatHeader";
import { PersonalMessageReactionMenu } from "./PersonalMessageReactions";
import { PersonalTypingBubble } from "./PersonalTypingBubble";
import { useMediaQuery } from "~/hooks/useMediaQuery";

const envId = EnvironmentId.make("local");
const mainThreadId = ThreadId.make("pavra-assistant-main");
const sideThreadId = ThreadId.make("pavra-assistant-side-10000000-0000-4000-8000-000000000010");
const travelSpaceId = "10000000-0000-4000-8000-000000000020";
const updatedAt = "2026-12-18T10:00:00.000Z";

function makeGoal(id: string, title: string, parentId?: string, spaceId: string | null = null) {
  return {
    id,
    title,
    spaceId,
    completed: false,
    detail: "",
    source: null,
    updatedAt,
    ...(parentId ? { parentId } : {}),
  };
}

function makeSession(
  goals: PavraWorkspace["goals"],
  options?: {
    readonly goalReorder?: boolean;
    readonly spaces?: PavraWorkspace["spaces"];
    readonly chats?: PavraWorkspace["chats"];
    readonly threadId?: ThreadId;
    readonly journalSupported?: boolean;
  },
) {
  const changes: PavraWorkspaceChange[] = [];
  const edits: WorkspaceEditor[] = [];
  const openedChats: ThreadId[] = [];
  const workspace: PavraWorkspace = {
    version: 1,
    revision: 1,
    mainThreadId,
    goalTracking: true,
    ...(options?.goalReorder === false ? {} : { goalReorder: true as const }),
    displayName: "Pavra",
    preferences: "",
    reactions: [],
    spaces: options?.spaces ?? [],
    chats: options?.chats ?? [],
    goals,
    saved: [],
  };
  const session: AssistantSession = {
    threadRef: { environmentId: envId, threadId: options?.threadId ?? mainThreadId },
    ...(options?.journalSupported !== undefined
      ? { journalSupported: options.journalSupported }
      : {}),
    workspace,
    save: async (change) => {
      changes.push(change);
      return true;
    },
    edit: (editor) => {
      edits.push(editor);
    },
    openSpace: () => {},
    openChat: (id) => {
      openedChats.push(id);
    },
    openSource: () => {},
    discuss: () => {},
  };
  return { session, changes, edits, openedChats };
}

function AssistantChromeHarness({
  session,
  sidebarCollapsed = false,
  initialOpen = false,
  initialSpaceId = null,
  initialPageOpen = false,
}: {
  readonly session: AssistantSession;
  readonly sidebarCollapsed?: boolean;
  readonly initialOpen?: boolean;
  readonly initialSpaceId?: string | null;
  readonly initialPageOpen?: boolean;
}) {
  const isDesktop = useMediaQuery(ASSISTANT_DESKTOP_MEDIA_QUERY);
  const [drawer, setDrawer] = useState<{ spaceId: string | null; pageOpen: boolean } | null>(
    initialOpen ? { spaceId: initialSpaceId, pageOpen: initialPageOpen } : null,
  );
  const [editor, setEditor] = useState<WorkspaceEditor | null>(null);
  const menuRef = useRef<HTMLButtonElement | null>(null);
  const wiredSession: AssistantSession = {
    ...session,
    edit: (next) => {
      session.edit(next);
      setEditor(next);
    },
  };
  const actions = {
    ...workspaceActions(
      wiredSession.threadRef.threadId,
      wiredSession.workspace,
      () => setDrawer((current) => (current ? null : { spaceId: null, pageOpen: false })),
      () => {},
      wiredSession.save,
      wiredSession.edit,
    ),
    drawerOpen: drawer !== null,
  };
  const sidebarWidth = sidebarCollapsed ? 0 : 256;
  const shellStyle = {
    "--sidebar-width": "256px",
    "--desktop-window-controls-inset": "90px",
    "--workspace-controls-left": "var(--desktop-window-controls-inset, 90px)",
    "--workspace-titlebar-control-size": "1.75rem",
    "--workspace-titlebar-control-gap": "0.75rem",
    "--workspace-titlebar-content-left":
      "calc(var(--workspace-controls-left) + var(--workspace-titlebar-control-size) + var(--workspace-titlebar-control-gap))",
  } as CSSProperties;

  return (
    <div
      data-slot="sidebar-wrapper"
      data-sidebar-state={sidebarCollapsed ? "collapsed" : "expanded"}
      className="flex h-screen w-screen overflow-hidden bg-background text-foreground"
      style={shellStyle}
    >
      <div
        data-test-t3-sidebar=""
        className="hidden h-full shrink-0 border-r border-sidebar-border bg-sidebar md:block"
        style={{ width: `${sidebarWidth}px` }}
      />
      <main className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <div data-chat-column className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden">
          <header
            data-chat-header
            className={`relative drag-region flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center bg-background px-3 sm:px-5 ${COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS}`}
          >
            <PersonalChatHeader
              actions={actions}
              activeThreadRef={wiredSession.threadRef}
              activeThreadTitle="Pavra"
              rightPanelOpen={false}
              actionMenuButtonRef={menuRef}
              onOpenActionMenu={() => {}}
              onHeaderContextMenu={() => {}}
            />
          </header>
          <div
            data-pavra-assistant-body=""
            className="@container/assistant-body relative flex min-h-0 min-w-0 flex-1 overflow-hidden"
          >
            {isDesktop && drawer !== null ? (
              <AssistantDesktopPanel
                session={wiredSession}
                spaceId={drawer.spaceId}
                pageOpen={drawer.pageOpen}
                onSelectSpace={(spaceId) => setDrawer({ spaceId, pageOpen: false })}
                onPageOpenChange={(pageOpen) =>
                  setDrawer((current) => (current ? { ...current, pageOpen } : null))
                }
                onSettings={() => setDrawer(null)}
                onClose={() => setDrawer(null)}
              />
            ) : null}
            <div
              data-test-chat-surface=""
              className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center p-6"
            >
              <p className="text-sm text-muted-foreground">Active conversation</p>
            </div>
          </div>
        </div>
      </main>
      {!isDesktop && drawer !== null ? (
        <AssistantDrawer
          session={wiredSession}
          spaceId={drawer.spaceId}
          pageOpen={drawer.pageOpen}
          onSelectSpace={(spaceId) => setDrawer({ spaceId, pageOpen: false })}
          onPageOpenChange={(pageOpen) =>
            setDrawer((current) => (current ? { ...current, pageOpen } : null))
          }
          onSettings={() => setDrawer(null)}
          onClose={() => setDrawer(null)}
        />
      ) : null}
      {editor !== null ? (
        <AssistantEditor session={wiredSession} editor={editor} onClose={() => setEditor(null)} />
      ) : null}
    </div>
  );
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

  it("docks the desktop assistant panel inside the chat column clear of macOS traffic lights and T3 sidebar", async () => {
    await page.viewport(1280, 800);
    const { session, openedChats } = makeSession(
      [makeGoal("10000000-0000-4000-8000-000000000005", "Book flights", undefined, travelSpaceId)],
      {
        spaces: [{ id: travelSpaceId, title: "Japan Trip", projectId: null, updatedAt }],
        chats: [
          {
            threadId: sideThreadId,
            title: "Kyoto hotels",
            spaceId: travelSpaceId,
            archived: false,
            updatedAt,
          },
        ],
      },
    );
    await using screen = await render(<AssistantChromeHarness session={session} />);

    const toggle = screen.getByRole("button", { name: "Open Pavra menu" });
    await expect.element(toggle).toBeVisible();
    await expect.element(toggle).toHaveTextContent("Main chat");
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");

    const sidebar = screen.container.querySelector<HTMLElement>("[data-test-t3-sidebar]")!;
    const header = screen.container.querySelector<HTMLElement>("[data-chat-header]")!;
    const toggleEl = screen.container.querySelector<HTMLElement>("[data-pavra-nav-toggle]")!;
    expect(toggleEl.getBoundingClientRect().top).toBeGreaterThanOrEqual(0);
    expect(toggleEl.getBoundingClientRect().bottom).toBeLessThanOrEqual(52);
    expect(toggleEl.getBoundingClientRect().left).toBeGreaterThanOrEqual(
      sidebar.getBoundingClientRect().right,
    );

    await toggle.click();
    const panel = page.getByRole("complementary", { name: "Pavra" });
    await expect.element(panel).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Close Pavra menu" }))
      .toHaveAttribute("aria-expanded", "true");
    expect(document.querySelector('[data-pavra-assistant-sheet="mobile"]')).toBeNull();

    const panelEl = screen.container.querySelector<HTMLElement>(
      '[data-pavra-assistant-panel="desktop"]',
    )!;
    const chatSurfaceEl = screen.container.querySelector<HTMLElement>("[data-test-chat-surface]")!;
    expect(panelEl.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      header.getBoundingClientRect().bottom - 1,
    );
    expect(panelEl.getBoundingClientRect().left).toBeGreaterThanOrEqual(
      sidebar.getBoundingClientRect().right,
    );
    expect(chatSurfaceEl.getBoundingClientRect().left).toBeGreaterThanOrEqual(
      panelEl.getBoundingClientRect().right - 1,
    );

    // Collapsing T3's left sidebar shifts the header toggle past macOS traffic lights + SidebarTrigger
    // while keeping the docked panel below the header bar.
    await screen.rerender(<AssistantChromeHarness session={session} sidebarCollapsed />);
    expect(toggleEl.getBoundingClientRect().left).toBeGreaterThanOrEqual(128);
    expect(toggleEl.getBoundingClientRect().bottom).toBeLessThanOrEqual(52);
    expect(panelEl.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      header.getBoundingClientRect().bottom - 1,
    );

    // Drill into Space, open a chat, and verify Escape closes a nested dialog first before closing the panel.
    await screen.getByRole("button", { name: "Japan Trip" }).click();
    await expect.element(screen.getByRole("button", { name: "Book flights" })).toBeVisible();
    await screen.getByRole("button", { name: "Kyoto hotels" }).click();
    expect(openedChats).toEqual([sideThreadId]);

    await screen.getByRole("button", { name: "New side chat" }).click();
    await expect.element(page.getByRole("dialog")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    await expect.element(page.getByRole("complementary", { name: "Japan Trip" })).toBeVisible();

    await userEvent.keyboard("{Escape}");
    await expect
      .element(page.getByRole("complementary", { name: "Japan Trip" }))
      .not.toBeInTheDocument();
    expect(document.activeElement).toBe(toggleEl);
  });

  it("switches to a column-scoped overlay when narrow, widens for Space pages, and supports Chinese copy", async () => {
    await page.viewport(840, 800);
    const { session } = makeSession([], {
      spaces: [{ id: travelSpaceId, title: "旅行计划", projectId: null, updatedAt }],
      chats: [
        {
          threadId: sideThreadId,
          title: "京都酒店",
          spaceId: travelSpaceId,
          archived: false,
          updatedAt,
        },
      ],
      threadId: sideThreadId,
      journalSupported: true,
    });
    await using screen = await render(<AssistantChromeHarness session={session} />, {
      locale: "zh",
    });

    const toggle = screen.getByRole("button", { name: "打开 Pavra 菜单" });
    await expect.element(toggle).toBeVisible();
    await expect.element(toggle).toHaveTextContent("旅行计划");
    await toggle.click();

    await expect
      .element(screen.getByRole("button", { name: "关闭 Pavra 菜单" }))
      .toHaveAttribute("aria-expanded", "true");
    const sidebar = screen.container.querySelector<HTMLElement>("[data-test-t3-sidebar]")!;
    const header = screen.container.querySelector<HTMLElement>("[data-chat-header]")!;
    const panelEl = screen.container.querySelector<HTMLElement>(
      '[data-pavra-assistant-panel="desktop"]',
    )!;
    const backdropEl = screen.container.querySelector<HTMLElement>("[data-pavra-panel-backdrop]")!;
    expect(sidebar.getBoundingClientRect().width).toBe(256);
    expect(getComputedStyle(backdropEl).display).not.toBe("none");
    expect(panelEl.getBoundingClientRect().left).toBeGreaterThanOrEqual(
      sidebar.getBoundingClientRect().right,
    );
    expect(panelEl.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      header.getBoundingClientRect().bottom - 1,
    );
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(840);

    await backdropEl.click();
    await expect
      .element(page.getByRole("complementary", { name: "Pavra" }))
      .not.toBeInTheDocument();

    // At wide desktop width, opening a Space page widens the docked panel beyond w-72 (288px)
    // while staying inside the assistant body below the header.
    await page.viewport(1280, 800);
    await screen.rerender(
      <AssistantChromeHarness
        key="space-page-view"
        session={session}
        initialOpen
        initialSpaceId={travelSpaceId}
        initialPageOpen
      />,
    );
    const pageSidebar = screen.container.querySelector<HTMLElement>("[data-test-t3-sidebar]")!;
    const pageHeader = screen.container.querySelector<HTMLElement>("[data-chat-header]")!;
    const pagePanel = screen.container.querySelector<HTMLElement>(
      '[data-pavra-assistant-panel="desktop"][data-pavra-viewing-page="true"]',
    )!;
    expect(pagePanel).not.toBeNull();
    expect(pagePanel.getBoundingClientRect().width).toBeGreaterThan(360);
    expect(pagePanel.getBoundingClientRect().left).toBeGreaterThanOrEqual(
      pageSidebar.getBoundingClientRect().right,
    );
    expect(pagePanel.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      pageHeader.getBoundingClientRect().bottom - 1,
    );
  });

  it("preserves the mobile left sheet with safe-area classes on narrow viewports (< 40rem)", async () => {
    await page.viewport(390, 844);
    const { session } = makeSession([], {
      spaces: [{ id: travelSpaceId, title: "Travel", projectId: null, updatedAt }],
    });
    await using screen = await render(<AssistantChromeHarness session={session} />);

    const toggle = screen.getByRole("button", { name: "Open Pavra menu" });
    await expect.element(toggle).toBeVisible();
    await toggle.click();

    const sheet = document.querySelector<HTMLElement>('[data-pavra-assistant-sheet="mobile"]');
    expect(sheet).not.toBeNull();
    expect(document.querySelector('[data-pavra-assistant-panel="desktop"]')).toBeNull();
    expect(sheet?.querySelector(".pt-safe.pb-safe.pl-safe")).not.toBeNull();
    await expect.element(page.getByRole("button", { name: "Travel" })).toBeVisible();

    await page.getByRole("button", { name: "Close" }).click();
    await expect.element(page.getByRole("button", { name: "Travel" })).not.toBeInTheDocument();
  });
});
