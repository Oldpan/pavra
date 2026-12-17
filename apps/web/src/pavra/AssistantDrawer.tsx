import {
  canScheduleGoal,
  createdChatId,
  workspaceEditAction,
  workspaceEditConflict,
  workspaceDrawerRows,
  editorHeading,
  formChange,
  initialWorkspaceForm,
  projectChoices,
  validGoalTime,
  type AssistantSession,
  type WorkspaceEditor,
} from "@t3tools/client-runtime/pavra/workspace";
import { PAVRA_PREFERENCE_CHARS, type PavraGoalSchedule } from "@t3tools/contracts";
import { pavraJournalCopy } from "@t3tools/shared/pavra/journalCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useGT, useMessages } from "gt-react";
import {
  ArchiveIcon,
  ArrowLeftIcon,
  ChevronRightIcon,
  EllipsisIcon,
  FolderIcon,
  MessageCircleIcon,
  PanelLeftIcon,
  PencilIcon,
  PlusIcon,
  SettingsIcon,
  Share2Icon,
  SquarePenIcon,
} from "lucide-react";
import { useState } from "react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger } from "~/components/ui/select";
import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "~/components/ui/sheet";
import { useMobileSidebarOpener } from "~/components/ui/sidebar";
import { Textarea } from "~/components/ui/textarea";
import { cn, randomUUID } from "~/lib/utils";
import { useProjects } from "~/state/entities";
import { AssistantSpacePageBoundary } from "./AssistantSpacePage";
import { useFamilyShareAction } from "./FamilyShareExcerptDialog";
import { GoalScheduleEditor } from "./AssistantGoals";
import { GoalLinkedTasks } from "./AssistantGoalTasks";
import { useNowMinute } from "~/hooks/useNowMinute";

type CommonProps = { readonly session: AssistantSession; readonly onClose: () => void };

export function AssistantDrawer({
  session,
  initialSpaceId,
  onSettings,
  onClose,
}: CommonProps & { readonly onSettings: () => void; readonly initialSpaceId: string | null }) {
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const jcopy = pavraJournalCopy(m);
  const { workspace, openChat, edit } = session;
  const gt = useGT();
  const openFamilyShare = useFamilyShareAction();
  const openSidebar = useMobileSidebarOpener();
  const projects = projectChoices(session.threadRef.environmentId, useProjects());
  const [search, setSearch] = useState("");
  const [spaceId, selectSpace] = useState(initialSpaceId);
  const [showArchived, setArchived] = useState(false);
  const [pageOpen, setPageOpen] = useState(false);
  const { space, spaces, chats, goals, archived, hasArchive, emptySearch } = workspaceDrawerRows(
    workspace,
    spaceId,
    search,
    showArchived,
  );
  const viewingPage = session.journalSupported === true && space !== undefined && pageOpen;
  const linkedProject = space?.projectId
    ? (projects.find((project) => project.id === space.projectId)?.title ?? copy.unavailable)
    : null;
  const create = () => edit({ type: "chat", ...(space ? { spaceId: space.id } : {}) });
  const spaceOverviewBeforeCard = (
    <>
      {space && (
        <Button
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
          className="mt-1 flex min-h-9 w-full cursor-pointer items-center gap-2 rounded-xl px-3 text-start text-xs text-muted-foreground hover:bg-accent"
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
          "flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-xl px-3 text-left hover:bg-accent",
          session.threadRef.threadId === workspace.mainThreadId && "bg-muted font-medium",
        )}
        onClick={() => openChat(workspace.mainThreadId)}
      >
        <MessageCircleIcon className="size-4" />
        {copy.main}
      </button>
    </>
  );
  const spaceOverviewAfterCard = (
    <>
      {space && (
        <>
          <div className="mt-4 flex items-center justify-between px-3">
            <h3 className="text-xs text-muted-foreground">{copy.goals}</h3>
            <Button
              variant="ghost-muted"
              size="icon"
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
                "block min-h-10 w-full cursor-pointer truncate rounded-lg px-3 text-start hover:bg-accent",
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
      <div className="mt-4 flex items-center justify-between border-t border-border pt-4 ps-3">
        <h3 className="text-xs font-medium text-muted-foreground">
          {archived ? copy.archived : copy.sideChats}
        </h3>
        {hasArchive && (
          <Button
            size="icon"
            variant={archived ? "secondary" : "ghost-muted"}
            aria-label={archived ? copy.sideChats : copy.archived}
            aria-pressed={archived}
            onClick={() => setArchived(!archived)}
          >
            <ArchiveIcon />
          </Button>
        )}
      </div>
      {chats.map((chat) => (
        <div key={chat.threadId} className="flex items-center gap-1">
          <button
            type="button"
            className={cn(
              "min-h-11 min-w-0 flex-1 cursor-pointer truncate rounded-xl px-3 text-start hover:bg-accent",
              session.threadRef.threadId === chat.threadId && "bg-muted font-medium",
            )}
            onClick={() => (archived ? edit({ type: "chat", chat }) : openChat(chat.threadId))}
          >
            {chat.title}
          </button>
          {!archived && openFamilyShare !== null ? (
            <Button
              size="icon"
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
          <Button
            size="icon"
            variant="ghost-muted"
            aria-label={copy.editChat + " · " + chat.title}
            onClick={() => edit({ type: "chat", chat })}
          >
            <EllipsisIcon />
          </Button>
        </div>
      ))}
      {emptySearch ? <p className="p-4 text-sm text-muted-foreground">{copy.emptySearch}</p> : null}
    </>
  );
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetPopup
        side="left"
        className={cn(
          viewingPage && "w-[calc(100%-(--spacing(6)))] sm:w-[min(92vw,38rem)] sm:max-w-[38rem]",
        )}
      >
        <SheetHeader>
          <SheetTitle>
            <span className="flex min-w-0 items-center gap-2 pe-8">
              <span className="truncate">{space?.title ?? workspace.displayName}</span>
              {viewingPage ? (
                <Badge size="sm" variant="secondary">
                  {jcopy.privatePage}
                </Badge>
              ) : (
                <Button
                  size="icon-sm"
                  variant="ghost-muted"
                  aria-label={space ? copy.editSpace : copy.rename}
                  onClick={() => edit(space ? { type: "space", space } : { type: "rename" })}
                >
                  <PencilIcon />
                </Button>
              )}
            </span>
          </SheetTitle>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-4">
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
              {openSidebar && !space && (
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
                  <div className="mt-5 flex items-center justify-between px-3">
                    <h3 className="text-xs font-medium text-muted-foreground">{copy.spaces}</h3>
                  </div>
                  {spaces.map((item) => (
                    <div key={item.id} className="flex items-center gap-1">
                      <button
                        type="button"
                        className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-xl px-3 hover:bg-accent"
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
                        size="icon"
                        variant="ghost-muted"
                        aria-label={copy.editSpace + " · " + item.title}
                        onClick={() => edit({ type: "space", space: item })}
                      >
                        <EllipsisIcon />
                      </Button>
                    </div>
                  ))}
                  {!search && (
                    <Button variant="ghost-muted" onClick={() => edit({ type: "space" })}>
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
          <div className="flex items-center gap-2 border-t border-border px-3 py-3">
            <Button variant="secondary" size="icon" aria-label={copy.settings} onClick={onSettings}>
              <SettingsIcon />
            </Button>
            <Input
              type="search"
              placeholder={copy.search}
              aria-label={copy.search}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <Button variant="secondary" size="icon" aria-label={copy.newChat} onClick={create}>
              <SquarePenIcon />
            </Button>
          </div>
        )}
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
  const { workspace } = session;
  const [form, setForm] = useState(() => initialWorkspaceForm(workspace, editor));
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
    const change = removing
      ? workspaceEditAction(editor, "remove")
      : archive
        ? workspaceEditAction(editor, "archive")
        : formChange(editor, form, id, schedule);
    if (!change) return;
    setBusy(true);
    setFailed(false);
    if (await session.save(change)) {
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
