import {
  applyGoalStarterToDraft,
  findGoalStarter,
  goalStarterCategories,
} from "@t3tools/client-runtime/pavra/goalStarters";
import {
  buildStarterDiscussPrompt,
  canScheduleGoal,
  createdChatId,
  partitionedSidebarChats,
  workspaceEditAction,
  workspaceEditConflict,
  workspaceDrawerRows,
  editorHeading,
  formChange,
  initialWorkspaceForm,
  projectChoices,
  validGoalTime,
  type AssistantChat,
  type AssistantSession,
  type WorkspaceEditor,
} from "@t3tools/client-runtime/pavra/workspace";
import { PAVRA_PREFERENCE_CHARS, type PavraGoalSchedule } from "@t3tools/contracts/pavraWorkspace";
import { pavraJournalCopy } from "@t3tools/shared/pavra/journalCopy";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useGT, useMessages } from "gt-react";
import {
  ArchiveIcon,
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowUpIcon,
  ChevronRightIcon,
  EllipsisIcon,
  FolderIcon,
  MessageCircleIcon,
  PanelLeftIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  Share2Icon,
  SquarePenIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ESCAPE_LAYER_SELECTOR } from "~/components/chat/composerFocusRedirect";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger } from "~/components/ui/select";
import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "~/components/ui/sheet";
import { useMobileSidebarOpener } from "~/components/ui/sidebar";
import { Textarea } from "~/components/ui/textarea";
import { isElectron } from "~/env";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { cn, isMacPlatform, randomUUID } from "~/lib/utils";
import { useProjects } from "~/state/entities";
import { ASSISTANT_NAV_PANEL_ID } from "./assistantPanelState";
import { AssistantSpacePageBoundary } from "./AssistantSpacePage";
import { useFamilyShareAction } from "./FamilyShareExcerptDialog";
import { GoalScheduleEditor } from "./AssistantGoals";
import { GoalLinkedTasks } from "./AssistantGoalTasks";

type CommonProps = { readonly session: AssistantSession; readonly onClose: () => void };

export interface AssistantNavigationProps extends CommonProps {
  readonly onSettings: () => void;
  readonly initialSpaceId?: string | null;
  readonly spaceId?: string | null;
  readonly pageOpen?: boolean;
  readonly onSelectSpace?: (spaceId: string | null) => void;
  readonly onPageOpenChange?: (open: boolean) => void;
}

function useAssistantNavigationModel(props: AssistantNavigationProps) {
  const [localSpaceId, setLocalSpaceId] = useState(props.initialSpaceId ?? null);
  const [localPageOpen, setLocalPageOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [showArchived, setArchived] = useState(false);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const spaceId = props.spaceId !== undefined ? props.spaceId : localSpaceId;
  const pageOpen = props.pageOpen !== undefined ? props.pageOpen : localPageOpen;
  const selectSpace = (next: string | null) => {
    if (props.onSelectSpace) props.onSelectSpace(next);
    else setLocalSpaceId(next);
  };
  const setPageOpen = (next: boolean) => {
    if (props.onPageOpenChange) props.onPageOpenChange(next);
    else setLocalPageOpen(next);
  };
  const rows = workspaceDrawerRows(
    props.session.workspace,
    spaceId,
    search,
    showArchived,
    unreadOnly,
  );
  if (unreadOnly && rows.unreadChatCount === 0) {
    setUnreadOnly(false);
  }
  const viewingPage =
    props.session.journalSupported === true && rows.space !== undefined && pageOpen;
  return {
    rows,
    viewingPage,
    search,
    setSearch,
    showArchived,
    setArchived,
    unreadOnly,
    setUnreadOnly,
    selectSpace,
    setPageOpen,
  };
}

function AssistantNavigationInterior({
  session,
  model,
  variant,
  onSettings,
  onClose,
  onDismiss,
}: {
  readonly session: AssistantSession;
  readonly model: ReturnType<typeof useAssistantNavigationModel>;
  readonly variant: "desktop" | "mobile";
  readonly onSettings: () => void;
  readonly onClose: () => void;
  readonly onDismiss: () => void;
}) {
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const jcopy = pavraJournalCopy(m);
  const pcopy = pavraProactiveCopy(m);
  const gt = useGT();
  const openFamilyShare = useFamilyShareAction();
  const openSidebar = useMobileSidebarOpener();
  const projects = projectChoices(session.threadRef.environmentId, useProjects());
  const { workspace, openChat, edit } = session;
  const {
    rows: {
      space,
      spaces,
      chats,
      goals,
      archived,
      hasArchive,
      unreadChatCount,
      unreadOnly,
      emptySearch,
    },
    viewingPage,
    search,
    setSearch,
    setArchived,
    setUnreadOnly,
    selectSpace,
    setPageOpen,
  } = model;
  const inSideChat = session.threadRef.threadId !== workspace.mainThreadId;
  const desktop = variant === "desktop";
  const [deletingChat, setDeletingChat] = useState<AssistantChat | null>(null);
  const [chatActionBusy, setChatActionBusy] = useState(false);
  const partitionedChats = archived
    ? { pinned: [] as readonly AssistantChat[], active: chats }
    : partitionedSidebarChats(chats);

  const togglePinChat = async (chat: AssistantChat) => {
    if (chatActionBusy || !session.museSupported) return;
    setChatActionBusy(true);
    await session.save({
      action: "pinChat",
      targetThreadId: chat.threadId,
      pinned: !chat.pinned,
    });
    setChatActionBusy(false);
  };

  const movePinnedChat = async (index: number, delta: -1 | 1) => {
    if (chatActionBusy || !session.museSupported) return;
    const pinnedList = partitionedChats.pinned;
    const chat = pinnedList[index];
    const targetIdx = index + delta;
    if (!chat || targetIdx < 0 || targetIdx >= pinnedList.length) return;
    const remaining = pinnedList.filter((_, idx) => idx !== index);
    const beforeThreadId = remaining[targetIdx]?.threadId ?? null;
    setChatActionBusy(true);
    await session.save({
      action: "pinChat",
      targetThreadId: chat.threadId,
      pinned: true,
      beforeThreadId,
    });
    setChatActionBusy(false);
  };

  const toggleArchiveChat = async (chat: AssistantChat) => {
    if (chatActionBusy) return;
    setChatActionBusy(true);
    const ok = await session.save({
      action: "chat",
      threadId: chat.threadId,
      title: chat.title,
      spaceId: chat.spaceId,
      archived: !chat.archived,
    });
    setChatActionBusy(false);
    if (ok && !chat.archived && chat.threadId === session.threadRef.threadId) {
      openChat(workspace.mainThreadId);
    }
  };

  const confirmDeleteChat = async () => {
    if (!deletingChat || deletingChat.pageEditor || chatActionBusy || !session.museSupported) {
      return;
    }
    const target = deletingChat;
    setChatActionBusy(true);
    const ok = await session.save({
      action: "deleteChat",
      targetThreadId: target.threadId,
    });
    setChatActionBusy(false);
    if (ok) {
      setDeletingChat(null);
      if (target.threadId === session.threadRef.threadId) {
        openChat(workspace.mainThreadId);
      }
    }
  };

  const renderChatRow = (chat: AssistantChat, pinnedIndex?: number) => (
    <div key={chat.threadId} className="flex items-center gap-1">
      <button
        type="button"
        className={cn(
          "flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-3 text-start outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          rowHeight,
          rowRadius,
          session.threadRef.threadId === chat.threadId && "bg-muted font-medium",
        )}
        onClick={() => (archived ? edit({ type: "chat", chat }) : openChat(chat.threadId))}
      >
        {!archived && chat.unread === true && (
          <span
            role="status"
            aria-label={pcopy.unreadBadgeLabel}
            className="size-2 shrink-0 rounded-full bg-primary"
          />
        )}
        {!archived && chat.pinned && (
          <PinIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
        )}
        <span className="min-w-0 flex-1 truncate">{chat.title}</span>
        {!archived && chat.unread === true && chat.unreadCount ? (
          <span
            role="status"
            aria-label={`${pcopy.unreadBadgeLabel} (${chat.unreadCount})`}
            className="shrink-0 rounded-full bg-primary/15 px-1.5 py-0.5 text-2xs font-semibold text-primary tabular-nums"
          >
            {chat.unreadCount}
          </span>
        ) : null}
      </button>
      {!archived && openFamilyShare !== null ? (
        <Button
          size={actionButtonSize}
          variant="ghost-muted"
          aria-label={gt`Share to family topic` + " · " + chat.title}
          onClick={() =>
            openFamilyShare({
              threadId: chat.threadId,
              initialTitle: chat.title,
            })
          }
        >
          <Share2Icon />
        </Button>
      ) : null}
      {session.museSupported ? (
        <Menu>
          <MenuTrigger
            render={
              <Button
                size={actionButtonSize}
                variant="ghost-muted"
                disabled={chatActionBusy}
                aria-label={copy.editChat + " · " + chat.title}
              />
            }
          >
            <EllipsisIcon />
          </MenuTrigger>
          <MenuPopup align="end">
            {!archived && (
              <MenuItem onClick={() => void togglePinChat(chat)}>
                {chat.pinned ? <PinOffIcon aria-hidden /> : <PinIcon aria-hidden />}
                {chat.pinned ? pcopy.unpinChat : pcopy.pinChat}
              </MenuItem>
            )}
            {!archived && chat.pinned && pinnedIndex !== undefined && pinnedIndex > 0 && (
              <MenuItem onClick={() => void movePinnedChat(pinnedIndex, -1)}>
                <ArrowUpIcon aria-hidden />
                {pcopy.moveUp}
              </MenuItem>
            )}
            {!archived &&
              chat.pinned &&
              pinnedIndex !== undefined &&
              pinnedIndex < partitionedChats.pinned.length - 1 && (
                <MenuItem onClick={() => void movePinnedChat(pinnedIndex, 1)}>
                  <ArrowDownIcon aria-hidden />
                  {pcopy.moveDown}
                </MenuItem>
              )}
            <MenuItem onClick={() => edit({ type: "chat", chat })}>
              <PencilIcon aria-hidden />
              {pcopy.renameChat}
            </MenuItem>
            <MenuItem onClick={() => void toggleArchiveChat(chat)}>
              <ArchiveIcon aria-hidden />
              {chat.archived ? copy.unarchive : copy.archive}
            </MenuItem>
            {!chat.pageEditor && (
              <>
                <MenuSeparator />
                <MenuItem variant="destructive" onClick={() => setDeletingChat(chat)}>
                  <Trash2Icon aria-hidden />
                  {pcopy.deleteChat}
                </MenuItem>
              </>
            )}
          </MenuPopup>
        </Menu>
      ) : (
        <Button
          size={actionButtonSize}
          variant="ghost-muted"
          aria-label={copy.editChat + " · " + chat.title}
          onClick={() => edit({ type: "chat", chat })}
        >
          <EllipsisIcon />
        </Button>
      )}
    </div>
  );
  const linkedProject = space?.projectId
    ? (projects.find((project) => project.id === space.projectId)?.title ?? copy.unavailable)
    : null;
  const create = () => edit({ type: "chat", ...(space ? { spaceId: space.id } : {}) });
  const rowRadius = desktop ? "rounded-lg text-sm" : "rounded-xl";
  const rowHeight = desktop ? "min-h-9" : "min-h-11";
  const actionButtonSize = desktop ? "icon-xs" : "icon";

  const spaceOverviewBeforeCard = (
    <>
      {space && (
        <Button
          size={desktop ? "sm" : "default"}
          variant="ghost"
          onClick={() => {
            setPageOpen(false);
            selectSpace(null);
          }}
        >
          <ArrowLeftIcon />
          {copy.allSpaces}
        </Button>
      )}
      {space && linkedProject && (
        <button
          type="button"
          className={cn(
            "mt-1 flex min-h-9 w-full cursor-pointer items-center gap-2 px-3 text-start text-xs text-muted-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            desktop ? "rounded-lg" : "rounded-xl",
          )}
          onClick={() => edit({ type: "space", space })}
        >
          <FolderIcon aria-hidden className="size-3.5 shrink-0" />
          <span className="shrink-0">{copy.project}:</span>
          <span className="min-w-0 truncate font-medium text-foreground/85">{linkedProject}</span>
        </button>
      )}
      <button
        type="button"
        className={cn(
          "flex w-full cursor-pointer items-center gap-2.5 px-3 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          rowHeight,
          rowRadius,
          !inSideChat && "bg-muted font-medium",
        )}
        onClick={() => openChat(workspace.mainThreadId)}
      >
        {inSideChat ? (
          <ArrowLeftIcon className="size-4 shrink-0" />
        ) : (
          <MessageCircleIcon className="size-4 shrink-0" />
        )}
        <span className="min-w-0 truncate">{inSideChat ? pcopy.backToMainChat : copy.main}</span>
      </button>
    </>
  );

  const spaceOverviewAfterCard = (
    <>
      {space && (
        <>
          <div className="mt-4 flex items-center justify-between px-3">
            <h3 className="text-xs font-medium text-muted-foreground">{copy.goals}</h3>
            <Button
              variant="ghost-muted"
              size={actionButtonSize}
              aria-label={copy.newGoal}
              onClick={() => edit({ type: "goal", spaceId: space.id })}
            >
              <PlusIcon />
            </Button>
          </div>
          {goals.map((goal) => (
            <button
              type="button"
              className={cn(
                "block w-full cursor-pointer truncate rounded-lg px-3 text-start outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                desktop ? "min-h-8.5 text-sm" : "min-h-10",
                goal.completed && "text-muted-foreground line-through",
              )}
              key={goal.id}
              onClick={() => {
                if (session.openGoal) {
                  onClose();
                  session.openGoal(goal.id);
                } else {
                  edit({ type: "goal", goal });
                }
              }}
            >
              {goal.title}
            </button>
          ))}
        </>
      )}
      <div className="mt-4 flex items-center justify-between gap-1.5 border-t border-border/70 pt-3.5 ps-3">
        <div className="flex min-w-0 items-center gap-1.5">
          <h3 className="text-xs font-medium text-muted-foreground">
            {archived ? copy.archived : copy.sideChats}
          </h3>
          {!archived && unreadChatCount > 0 && (
            <button
              type="button"
              aria-pressed={unreadOnly}
              aria-label={`${pcopy.unreadFilter} (${unreadChatCount})`}
              onClick={() => setUnreadOnly(!unreadOnly)}
              className={cn(
                "inline-flex min-h-6 cursor-pointer items-center gap-1 rounded-full border px-2.5 py-0.5 text-2xs font-medium transition-colors",
                unreadOnly
                  ? "border-primary/40 bg-primary/15 text-primary"
                  : "border-border/80 bg-muted/40 text-muted-foreground hover:text-foreground",
              )}
            >
              <span aria-hidden className="size-1.5 rounded-full bg-primary" />
              <span>{pcopy.unreadFilter}</span>
              <span className="tabular-nums">{unreadChatCount}</span>
            </button>
          )}
        </div>
        {hasArchive && (
          <Button
            size={actionButtonSize}
            variant={archived ? "secondary" : "ghost-muted"}
            aria-label={archived ? copy.sideChats : copy.archived}
            aria-pressed={archived}
            onClick={() => {
              setUnreadOnly(false);
              setArchived(!archived);
            }}
          >
            <ArchiveIcon />
          </Button>
        )}
      </div>
      {!archived && partitionedChats.pinned.length > 0 && (
        <div className="mb-2 flex flex-col">
          <div className="px-3 pt-1 pb-0.5 text-2xs font-medium tracking-wide text-muted-foreground uppercase">
            {pcopy.pinnedSection}
          </div>
          {partitionedChats.pinned.map((chat, index) => renderChatRow(chat, index))}
        </div>
      )}
      {partitionedChats.active.map((chat) => renderChatRow(chat))}
      {emptySearch ? <p className="p-4 text-sm text-muted-foreground">{copy.emptySearch}</p> : null}
      {deletingChat && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !chatActionBusy) setDeletingChat(null);
          }}
        >
          <DialogPopup className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>{pcopy.deleteChatConfirmTitle}</DialogTitle>
              <DialogDescription>{pcopy.deleteChatConfirmBody}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                variant="outline"
                disabled={chatActionBusy}
                onClick={() => setDeletingChat(null)}
              >
                {copy.cancel}
              </Button>
              <Button
                variant="destructive"
                disabled={chatActionBusy}
                onClick={() => void confirmDeleteChat()}
              >
                {pcopy.deleteChat}
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      )}
    </>
  );

  const titleText = space?.title ?? workspace.displayName;
  const headerAccessory = viewingPage ? (
    <Badge size="sm" variant="secondary">
      {jcopy.privatePage}
    </Badge>
  ) : (
    <Button
      size={desktop ? "icon-xs" : "icon-sm"}
      variant="ghost-muted"
      aria-label={space ? copy.editSpace : copy.rename}
      onClick={() => edit(space ? { type: "space", space } : { type: "rename" })}
    >
      <PencilIcon />
    </Button>
  );

  return (
    <>
      {desktop ? (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3.5 py-2.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <h2 className="truncate text-sm font-semibold tracking-tight text-foreground">
              {titleText}
            </h2>
            {headerAccessory}
          </div>
          <Button size="icon-xs" variant="ghost-muted" aria-label={copy.close} onClick={onDismiss}>
            <XIcon />
          </Button>
        </div>
      ) : (
        <SheetHeader>
          <div className="flex min-w-0 items-center justify-between gap-2">
            <SheetTitle>
              <span className="flex min-w-0 items-center gap-2">
                <span className="truncate">{titleText}</span>
                {headerAccessory}
              </span>
            </SheetTitle>
            <Button size="icon-sm" variant="ghost" aria-label={copy.close} onClick={onDismiss}>
              <XIcon />
            </Button>
          </div>
        </SheetHeader>
      )}
      <div
        className={cn(
          "min-h-0 flex-1 overflow-y-auto overscroll-contain",
          desktop ? "px-2.5 py-2.5" : "px-3 pb-4",
        )}
      >
        {space && session.journalSupported === true ? (
          <AssistantSpacePageBoundary
            key={space.id}
            session={session}
            space={space}
            viewingPage={viewingPage}
            onOpenPage={() => setPageOpen(true)}
            onClosePage={() => setPageOpen(false)}
            overviewBeforeCard={spaceOverviewBeforeCard}
            overviewAfterCard={spaceOverviewAfterCard}
          />
        ) : (
          <>
            {spaceOverviewBeforeCard}
            {!desktop && openSidebar && !space && (
              <button
                type="button"
                className="flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-xl px-3 text-start hover:bg-accent"
                onClick={() => {
                  onClose();
                  openSidebar();
                }}
              >
                <PanelLeftIcon className="size-4" />
                {gt`Projects`} · {gt`Threads`}
              </button>
            )}
            {!space && (
              <>
                <div className="mt-4 flex items-center justify-between px-3">
                  <h3 className="text-xs font-medium text-muted-foreground">{copy.spaces}</h3>
                </div>
                {spaces.map((item) => (
                  <div key={item.id} className="flex items-center gap-1">
                    <button
                      type="button"
                      className={cn(
                        "flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 px-3 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                        rowHeight,
                        rowRadius,
                      )}
                      onClick={() => {
                        selectSpace(item.id);
                        setPageOpen(false);
                        setSearch("");
                        setArchived(false);
                      }}
                    >
                      <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                      <span className="truncate">{item.title}</span>
                      <ChevronRightIcon className="ms-auto size-3.5 shrink-0 text-muted-foreground" />
                    </button>
                    <Button
                      size={actionButtonSize}
                      variant="ghost-muted"
                      aria-label={copy.editSpace + " · " + item.title}
                      onClick={() => edit({ type: "space", space: item })}
                    >
                      <EllipsisIcon />
                    </Button>
                  </div>
                ))}
                {!search && (
                  <Button
                    size={desktop ? "sm" : "default"}
                    variant="ghost-muted"
                    onClick={() => edit({ type: "space" })}
                  >
                    <PlusIcon />
                    {copy.newSpace}
                  </Button>
                )}
              </>
            )}
            {spaceOverviewAfterCard}
          </>
        )}
      </div>
      {!viewingPage && (
        <div
          className={cn(
            "flex shrink-0 items-center border-t border-border/70 px-3",
            desktop ? "gap-1.5 py-2.5" : "gap-2 py-3",
          )}
        >
          <Button
            variant="secondary"
            size={desktop ? "icon-sm" : "icon"}
            aria-label={copy.settings}
            onClick={onSettings}
          >
            <SettingsIcon />
          </Button>
          <Input
            type="search"
            size={desktop ? "sm" : "default"}
            placeholder={copy.search}
            aria-label={copy.search}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {session.openQuickSearch && session.museSupported && (
            <Button
              variant="secondary"
              size={desktop ? "icon-sm" : "icon"}
              aria-label={pcopy.searchPavra}
              onClick={() => {
                onClose();
                session.openQuickSearch?.();
              }}
            >
              <SearchIcon />
            </Button>
          )}
          <Button
            variant="secondary"
            size={desktop ? "icon-sm" : "icon"}
            aria-label={copy.newChat}
            onClick={create}
          >
            <SquarePenIcon />
          </Button>
        </div>
      )}
    </>
  );
}

export function AssistantDesktopPanel(props: AssistantNavigationProps) {
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const ownerWindow = useOwnerWindow();
  const panelRef = useRef<HTMLElement>(null);
  const model = useAssistantNavigationModel(props);
  const panelTitle = model.rows.space?.title ?? props.session.workspace.displayName;

  const closeAndRestoreFocus = () => {
    const doc = ownerWindow.document;
    const shouldRestoreFocus = Boolean(panelRef.current?.contains(doc.activeElement));
    if (shouldRestoreFocus) {
      const scope = panelRef.current?.closest("[data-chat-column]") ?? doc;
      scope.querySelector<HTMLElement>("[data-pavra-nav-toggle]")?.focus({ preventScroll: true });
    }
    props.onClose();
  };
  const closeAndRestoreFocusStable = useStableCallback(closeAndRestoreFocus);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the docked navigation panel on open and handles Escape dismissal without colliding with nested dialogs or thread find
  useEffect(() => {
    const doc = ownerWindow.document;
    if (!panelRef.current?.contains(doc.activeElement)) {
      panelRef.current?.focus({ preventScroll: true });
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229) {
        return;
      }
      if (doc.querySelector(ESCAPE_LAYER_SELECTOR) !== null) return;
      if (doc.querySelector("[data-thread-find-bar]") !== null) return;
      event.preventDefault();
      event.stopPropagation();
      closeAndRestoreFocusStable();
    };
    doc.addEventListener("keydown", onKeyDown);
    return () => doc.removeEventListener("keydown", onKeyDown);
  }, [closeAndRestoreFocusStable, ownerWindow]);

  return (
    <>
      <button
        type="button"
        tabIndex={-1}
        aria-label={copy.close}
        data-pavra-panel-backdrop=""
        className={cn(
          "absolute inset-0 z-20 cursor-default bg-background/50 backdrop-blur-xs",
          model.viewingPage
            ? "@min-[50rem]/assistant-body:hidden"
            : "@min-[44rem]/assistant-body:hidden",
        )}
        onClick={closeAndRestoreFocus}
      />
      <aside
        ref={panelRef}
        id={ASSISTANT_NAV_PANEL_ID}
        tabIndex={-1}
        aria-label={panelTitle}
        data-pavra-assistant-panel="desktop"
        data-pavra-panel-enter=""
        data-pavra-viewing-page={model.viewingPage ? "true" : undefined}
        className={cn(
          "flex min-h-0 flex-col overflow-hidden rounded-2xl border border-border/80 bg-popover text-popover-foreground outline-none motion-safe:transition-[width] motion-safe:duration-200 motion-safe:ease-out",
          "absolute inset-y-0 start-0 z-30 mb-3 ms-3 shadow-lg/10 dark:shadow-black/25",
          model.viewingPage
            ? "w-[min(36rem,calc(100cqi-1.5rem))] @min-[50rem]/assistant-body:relative @min-[50rem]/assistant-body:inset-auto @min-[50rem]/assistant-body:z-20 @min-[50rem]/assistant-body:w-[min(36rem,55cqi)] @min-[50rem]/assistant-body:shrink-0 @min-[50rem]/assistant-body:shadow-xs/5"
            : "w-[min(18rem,calc(100cqi-1.5rem))] @min-[44rem]/assistant-body:relative @min-[44rem]/assistant-body:inset-auto @min-[44rem]/assistant-body:z-20 @min-[44rem]/assistant-body:w-72 @min-[44rem]/assistant-body:shrink-0 @min-[44rem]/assistant-body:shadow-xs/5",
        )}
      >
        <AssistantNavigationInterior
          session={props.session}
          model={model}
          variant="desktop"
          onSettings={props.onSettings}
          onClose={props.onClose}
          onDismiss={closeAndRestoreFocus}
        />
      </aside>
    </>
  );
}

export function AssistantDrawer(props: AssistantNavigationProps) {
  const model = useAssistantNavigationModel(props);
  const isMacosDesktop =
    isElectron && typeof navigator !== "undefined" && isMacPlatform(navigator.platform);
  return (
    <Sheet
      open
      onOpenChange={(open, eventDetails) => {
        if (open) return;
        if (eventDetails.reason === "escape-key" && eventDetails.event.repeat) {
          return eventDetails.cancel();
        }
        props.onClose();
      }}
    >
      <SheetPopup
        side="left"
        showCloseButton={false}
        data-pavra-assistant-sheet="mobile"
        className={cn(
          model.viewingPage &&
            "w-[calc(100%-(--spacing(6)))] sm:w-[min(92vw,38rem)] sm:max-w-[38rem]",
        )}
      >
        <div
          className={cn(
            "flex min-h-0 flex-1 flex-col pb-safe pl-safe",
            isMacosDesktop
              ? "pt-(--pavra-sheet-top-inset)"
              : "pt-safe wco:pt-(--pavra-sheet-top-inset)",
          )}
        >
          <AssistantNavigationInterior
            session={props.session}
            model={model}
            variant="mobile"
            onSettings={props.onSettings}
            onClose={props.onClose}
            onDismiss={props.onClose}
          />
        </div>
      </SheetPopup>
    </Sheet>
  );
}

export function AssistantEditor({
  session,
  editor,
  onClose,
}: CommonProps & { readonly editor: WorkspaceEditor }) {
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const jcopy = pavraJournalCopy(m);
  const pcopy = pavraProactiveCopy(m);
  const starters = goalStarterCategories(pcopy);
  const { workspace } = session;
  const initialStarter =
    editor.type === "goal" &&
    !editor.goal &&
    !editor.parent &&
    !editor.activity &&
    !editor.newsDraft
      ? findGoalStarter(pcopy, editor.starterId)
      : null;
  const [selectedStarterId, setSelectedStarterId] = useState<string | null>(
    initialStarter?.id ?? null,
  );
  const [appliedTemplate, setAppliedTemplate] = useState<{
    readonly title: string;
    readonly detail: string;
  } | null>(
    initialStarter && initialStarter.id !== "custom"
      ? { title: initialStarter.title, detail: initialStarter.detail }
      : null,
  );
  const [form, setForm] = useState(() => {
    const base = initialWorkspaceForm(workspace, editor);
    return initialStarter ? applyGoalStarterToDraft(base, initialStarter, null).nextForm : base;
  });
  const [schedule, setSchedule] = useState<PavraGoalSchedule | null>(null);
  const canSchedule = editor.type === "goal" && canScheduleGoal(session);
  const invalidTime = !validGoalTime(schedule, Date.parse(useNowMinute() + ":00Z"));
  const [initialProfile, setInitialProfile] = useState({
    displayName: workspace.displayName,
    preferences: workspace.preferences,
  });
  const conflict = workspaceEditConflict(workspace, editor, initialProfile);
  const [id] = useState(randomUUID);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [removing, setRemoving] = useState(false);
  const projects = projectChoices(session.threadRef.environmentId, useProjects());
  const space = editor.type === "space" ? editor.space : null;
  const goal = editor.type === "goal" ? editor.goal : null;
  const parent =
    editor.type === "goal"
      ? (editor.parent ?? workspace.goals.find((row) => row.id === goal?.parentId))
      : null;
  const hasChildren = goal && workspace.goals.some((row) => row.parentId === goal.id);
  const chat = editor.type === "chat" ? editor.chat : null;
  const title = copy[editorHeading(editor)];
  const reload = () => {
    if (!conflict || conflict === "missing") return;
    session.edit(conflict);
    setInitialProfile({ displayName: workspace.displayName, preferences: workspace.preferences });
    setForm(initialWorkspaceForm(workspace, conflict));
    setSchedule(null);
    setRemoving(false);
    setFailed(false);
  };
  const submit = async (archive = false) => {
    if (busy || conflict) return;
    const goalMeta =
      editor.type === "goal" &&
      !goal &&
      !removing &&
      !archive &&
      session.museSupported === true &&
      selectedStarterId &&
      selectedStarterId !== "custom"
        ? { origin: "user_goal" as const, category: selectedStarterId }
        : undefined;
    const change = removing
      ? workspaceEditAction(editor, "remove")
      : archive
        ? workspaceEditAction(editor, "archive")
        : formChange(editor, form, id, schedule, goalMeta);
    if (!change) return;
    setBusy(true);
    setFailed(false);
    if (await session.save(change)) {
      if (
        !removing &&
        !archive &&
        session.museSupported === true &&
        ((editor.type === "goal" && !goal) || (editor.type === "space" && !space))
      ) {
        void editor.onSaved?.();
      }
      onClose();
      const chatId = createdChatId(change);
      if (chatId) session.openChat(chatId);
      else if (archive && chat?.threadId === session.threadRef.threadId && !chat.archived)
        session.openChat(workspace.mainThreadId);
    } else {
      setFailed(true);
      setBusy(false);
    }
  };
  const options = editor.type === "space" ? projects : workspace.spaces;
  const selected = editor.type === "space" ? form.projectId : form.spaceId;
  const empty = editor.type === "space" ? copy.noProject : copy.noSpace;
  const showGoalStarters =
    editor.type === "goal" && !goal && !parent && !editor.activity && !removing;
  const activeStarter = starters.find((item) => item.id === selectedStarterId) ?? null;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          {removing ? (
            <p>
              {space
                ? session.journalSupported === true
                  ? jcopy.deleteSpace
                  : copy.removeSpace
                : hasChildren
                  ? copy.keepChildren
                  : copy.removeGoal}
            </p>
          ) : (
            <div className="flex flex-col gap-4">
              {showGoalStarters && (
                <div className="flex flex-col gap-2 rounded-xl border border-border/70 bg-muted/20 p-2.5">
                  <div className="text-xs font-medium text-foreground">
                    {pcopy.goalStartersTitle}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {starters.map((starter) => (
                      <Button
                        key={starter.id}
                        type="button"
                        size="xs"
                        variant={selectedStarterId === starter.id ? "secondary" : "outline"}
                        aria-pressed={selectedStarterId === starter.id}
                        onClick={() => {
                          setSelectedStarterId(starter.id);
                          const { nextForm, nextTemplate } = applyGoalStarterToDraft(
                            form,
                            starter,
                            appliedTemplate,
                          );
                          setForm(nextForm);
                          setAppliedTemplate(nextTemplate);
                        }}
                      >
                        {starter.label}
                      </Button>
                    ))}
                  </div>
                  {session.draft && (
                    <div className="flex items-center justify-between gap-2 pt-0.5">
                      <span className="text-xs text-muted-foreground">
                        {pcopy.goalStartersHint}
                      </span>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost-muted"
                        onClick={() => {
                          const clearedAppliedStarter =
                            appliedTemplate !== null && !form.title.trim() && !form.detail.trim();
                          const prompt = buildStarterDiscussPrompt({
                            title: form.title,
                            detail: form.detail,
                            starter:
                              !clearedAppliedStarter && appliedTemplate && activeStarter
                                ? {
                                    title: appliedTemplate.title,
                                    detail: appliedTemplate.detail,
                                    discussPrompt: activeStarter.discussPrompt,
                                  }
                                : null,
                            fallbackPrompt:
                              form.title.trim() || form.detail.trim()
                                ? pcopy.starterDiscussTemplate
                                : clearedAppliedStarter
                                  ? pcopy.starterDiscussNeutral
                                  : (activeStarter?.discussPrompt ?? pcopy.starterDiscussNeutral),
                          });
                          if (session.draft?.(prompt) !== false) {
                            onClose();
                          }
                        }}
                      >
                        <MessageCircleIcon aria-hidden />
                        {pcopy.discussWithAssistant}
                      </Button>
                    </div>
                  )}
                </div>
              )}
              {parent && (
                <p className="text-sm text-muted-foreground wrap-anywhere">{parent.title}</p>
              )}
              <Input
                autoFocus
                aria-label={copy.name}
                placeholder={copy.name}
                maxLength={editor.type === "rename" ? 40 : 120}
                value={form.title}
                onChange={(event) => setForm({ ...form, title: event.target.value })}
              />
              {editor.type === "rename" && (
                <label className="flex flex-col gap-1.5 text-sm">
                  <span className="font-medium">{copy.preferences}</span>
                  <Textarea
                    aria-label={copy.preferences}
                    rows={4}
                    maxLength={PAVRA_PREFERENCE_CHARS}
                    value={form.detail}
                    onChange={(event) => setForm({ ...form, detail: event.target.value })}
                  />
                  <span className="text-xs leading-relaxed text-muted-foreground">
                    {copy.preferencesHint}
                  </span>
                </label>
              )}
              {editor.type === "goal" && (
                <Textarea
                  aria-label={copy.detail}
                  placeholder={copy.detail}
                  rows={4}
                  maxLength={500}
                  value={form.detail}
                  onChange={(event) => setForm({ ...form, detail: event.target.value })}
                />
              )}
              {editor.type === "goal" && editor.activity && !form.detail && (
                <Button
                  variant="outline"
                  onClick={() => setForm({ ...form, detail: editor.activity?.text ?? "" })}
                >
                  {copy.quote}
                </Button>
              )}
              {canSchedule && (
                <GoalScheduleEditor
                  goal={goal ?? null}
                  schedule={schedule}
                  onChange={setSchedule}
                  invalid={invalidTime}
                />
              )}
              {schedule && !canSchedule && <p role="alert">{copy.unavailable}</p>}
              {editor.type === "goal" && goal && (
                <GoalLinkedTasks
                  session={session}
                  goalId={goal.id}
                  showHeading
                  onOpenTask={onClose}
                />
              )}
              {editor.type !== "rename" && !chat?.pageEditor && !parent && (
                <div className="grid gap-1.5">
                  <div className="text-xs text-muted-foreground">
                    {editor.type === "space" ? copy.project : copy.spaces}
                  </div>
                  <Select
                    value={selected ?? ""}
                    onValueChange={(value) => {
                      if (editor.type === "space")
                        setForm({
                          ...form,
                          projectId: projects.find((project) => project.id === value)?.id ?? null,
                        });
                      else setForm({ ...form, spaceId: value || null });
                    }}
                  >
                    <SelectTrigger
                      aria-label={editor.type === "space" ? copy.project : copy.spaces}
                    >
                      <span className="truncate">
                        {selected
                          ? (options.find((item) => item.id === selected)?.title ??
                            copy.unavailable)
                          : empty}
                      </span>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="">{empty}</SelectItem>
                      {options.map((item) => (
                        <SelectItem key={item.id} value={item.id}>
                          {item.title}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                  {editor.type === "space" ? (
                    <p className="text-xs text-muted-foreground">{copy.linkHint}</p>
                  ) : editor.type === "goal" ? (
                    <p className="text-xs text-muted-foreground">{copy.hint}</p>
                  ) : !chat ? (
                    <p className="text-xs text-muted-foreground">{copy.newChatHint}</p>
                  ) : null}
                </div>
              )}
            </div>
          )}
          {!busy && conflict && (
            <div
              role="alert"
              className="mt-3 flex items-center gap-3 text-sm text-warning-foreground"
            >
              <span>{conflict === "missing" ? copy.unavailable : copy.saveError}</span>
              {conflict !== "missing" && (
                <Button size="sm" variant="outline" onClick={reload}>
                  {copy.reload}
                </Button>
              )}
            </div>
          )}
          {failed && !conflict && (
            <p role="alert" className="mt-2 text-sm text-destructive-foreground">
              {copy.saveError}
            </p>
          )}
        </DialogPanel>
        <DialogFooter>
          {!conflict && !removing && (space || goal) ? (
            <Button variant="ghost-destructive" disabled={busy} onClick={() => setRemoving(true)}>
              {copy.remove}
            </Button>
          ) : null}
          {!conflict && chat && (
            <Button variant="ghost-muted" disabled={busy} onClick={() => void submit(true)}>
              {chat.archived ? copy.unarchive : copy.archive}
            </Button>
          )}
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => (removing ? setRemoving(false) : onClose())}
          >
            {copy.cancel}
          </Button>
          <Button
            variant={removing ? "destructive" : "default"}
            disabled={
              busy ||
              !!conflict ||
              (!removing && (!form.title.trim() || invalidTime || (!!schedule && !canSchedule)))
            }
            onClick={() => void submit()}
          >
            {removing ? copy.remove : copy.save}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
