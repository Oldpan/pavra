import { RegistryContext, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import {
  assistantTabs,
  saveWorkspaceChange,
  discussionPrompt,
  workspaceActions,
  workspaceMatchesThread,
  type AssistantSession,
  type AssistantTab,
  type WorkspaceEditor,
} from "@t3tools/client-runtime/pavra/workspace";
import type { PavraWorkspaceChange, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useMessages } from "gt-react";
import {
  BlocksIcon,
  LightbulbIcon,
  MessageCircleIcon,
  NewspaperIcon,
  SquareCheckBigIcon,
} from "lucide-react";
import { createContext, useContext, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { openThreadFindOnQuery } from "~/components/chat/threadFindStore";
import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { cn } from "~/lib/utils";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";
import { AssistantActionsContext } from "./AssistantActions";
import { AssistantDrawer, AssistantEditor } from "./AssistantDrawer";
import { AssistantPages } from "./AssistantPages";
import { PavraTaskBody, PavraTaskDialog } from "./PavraTaskProgress";
import "./assistant.css";

interface Props {
  readonly threadRef: ScopedThreadRef;
  readonly tasksSupported: boolean;
  readonly timestampFormat: TimestampFormat;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly onDraft: (prompt: string) => boolean;
  readonly onRevealMessage: (messageId: string) => boolean;
  readonly onSettings: () => void;
  readonly children: ReactNode;
}

const icons = {
  chat: MessageCircleIcon,
  feed: NewspaperIcon,
  ideas: LightbulbIcon,
  goals: SquareCheckBigIcon,
  library: BlocksIcon,
};
const WorkspaceContext = createContext<{
  readonly session: AssistantSession;
  readonly tab: AssistantTab;
  readonly show: (tab: AssistantTab) => void;
  readonly tasksSupported: boolean;
  readonly timestampFormat: TimestampFormat;
} | null>(null);

export function AssistantWorkspace(props: Props) {
  const allowed = useAtomValue(
    projectEnvironment.pavraUpdateWorkspace.permissionAtom(props.threadRef.environmentId),
  );
  if (!allowed) return props.children;
  return <PersonalWorkspace {...props} />;
}

function PersonalWorkspace({
  threadRef,
  children,
  tasksSupported,
  timestampFormat,
  onDraft,
  onRevealMessage,
  onOpenThread,
  onSettings,
}: Props) {
  const copy = pavraWorkspaceCopy(useMessages());
  const registry = useContext(RegistryContext);
  const atom = projectEnvironment.pavraWorkspaceAtom(threadRef);
  const progress = useAtomValue(atom);
  const retry = useAtomRefresh(atom);
  const update = useAtomCommand(projectEnvironment.pavraUpdateWorkspace, { reportFailure: false });
  const canReadTasks = useAtomValue(
    projectEnvironment.pavraTaskDetails.permissionAtom(threadRef.environmentId),
  );
  const [tab, show] = useState<AssistantTab>("chat");
  const [drawer, setDrawer] = useState<{ spaceId: string | null } | null>(null);
  const [editor, edit] = useState<WorkspaceEditor | null>(null);
  const [selected, select] = useState<{ id: string; confirm: boolean } | null>(null);
  const workspace =
    progress._tag === "Success" && workspaceMatchesThread(progress.value, threadRef.threadId)
      ? progress.value
      : null;
  const save = async (change: PavraWorkspaceChange) => {
    if (!workspace) return false;
    const ok = await saveWorkspaceChange(
      workspace,
      change,
      () => {
        const latest = registry.get(atom);
        return latest._tag === "Success" && workspaceMatchesThread(latest.value, threadRef.threadId)
          ? latest.value
          : null;
      },
      async (revision) => {
        const outcome = await update({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId, revision, change },
        });
        return outcome._tag === "Success";
      },
    );
    if (!ok) toastManager.add({ type: "error", title: copy.saveError });
    return ok;
  };
  const openChat = (id: ThreadId) => {
    setDrawer(null);
    show("chat");
    if (threadRef.threadId !== id) onOpenThread(id);
  };
  const session: AssistantSession | null = workspace
    ? {
        threadRef,
        workspace,
        save,
        edit,
        openChat,
        openSpace: (spaceId) => setDrawer({ spaceId }),
        openSource(source, text) {
          if (source.kind === "task") {
            if (tasksSupported && canReadTasks) select({ id: source.taskId, confirm: false });
            else toastManager.add({ type: "info", title: copy.unavailable });
            return;
          }
          if (!workspaceMatchesThread(workspace, source.threadId)) {
            toastManager.add({ type: "info", title: copy.unavailable });
            return;
          }
          flushSync(() => openChat(source.threadId));
          if (source.threadId === threadRef.threadId && onRevealMessage(source.messageId)) return;
          const query = text.trim().split(/\s+/u)[0]?.slice(0, 40);
          if (query)
            openThreadFindOnQuery(
              scopedThreadKey({
                environmentId: threadRef.environmentId,
                threadId: source.threadId,
              }),
              {
                query,
                start: { entryId: source.messageId, occurrence: 0 },
              },
            );
        },
        discuss(entry) {
          flushSync(() => show("chat"));
          if (!onDraft(discussionPrompt(copy, entry, workspace))) {
            toastManager.add({ type: "info", title: copy.draftBusy });
          }
        },
      }
    : null;
  const actions = workspace
    ? workspaceActions(
        threadRef.threadId,
        workspace,
        () => setDrawer({ spaceId: null }),
        () => show("library"),
        save,
        edit,
      )
    : null;
  return (
    <AssistantActionsContext value={actions}>
      <WorkspaceContext
        value={
          session
            ? {
                session,
                tab,
                show,
                tasksSupported:
                  tasksSupported &&
                  canReadTasks &&
                  session.workspace.mainThreadId === threadRef.threadId,
                timestampFormat,
              }
            : null
        }
      >
        {children}
        {!session && progress._tag !== "Initial" && (
          <div
            className="absolute inset-x-0 top-16 z-10 mx-auto flex w-fit max-w-full items-center justify-center gap-2 rounded-xl border border-border bg-background px-3 py-2 text-sm"
            role="alert"
          >
            {copy.loadError}
            <Button size="sm" variant="outline" onClick={retry}>
              {copy.reload}
            </Button>
          </div>
        )}
      </WorkspaceContext>
      {session && drawer && (
        <AssistantDrawer
          initialSpaceId={drawer.spaceId}
          session={session}
          onSettings={() => {
            setDrawer(null);
            onSettings();
          }}
          onClose={() => setDrawer(null)}
        />
      )}
      {session && editor && (
        <AssistantEditor editor={editor} session={session} onClose={() => edit(null)} />
      )}
      {session && selected && tasksSupported && canReadTasks && (
        <SourceTask
          threadRef={{
            environmentId: threadRef.environmentId,
            threadId: session.workspace.mainThreadId,
          }}
          fromSideChat={threadRef.threadId !== session.workspace.mainThreadId}
          timestampFormat={timestampFormat}
          selection={selected}
          select={select}
          onOpenThread={onOpenThread}
        />
      )}
    </AssistantActionsContext>
  );
}

function SourceTask({
  threadRef,
  selection,
  fromSideChat,
  select,
  onOpenThread,
  timestampFormat,
}: Pick<Props, "threadRef" | "onOpenThread" | "timestampFormat"> & {
  readonly selection: { id: string; confirm: boolean };
  readonly fromSideChat: boolean;
  readonly select: (value: { id: string; confirm: boolean } | null) => void;
}) {
  if (fromSideChat)
    return (
      <TaskSourceDialog
        threadRef={threadRef}
        onOpenThread={onOpenThread}
        taskId={selection.id}
        onClose={() => select(null)}
      />
    );
  return (
    <LiveTaskSource
      threadRef={threadRef}
      selection={selection}
      select={select}
      timestampFormat={timestampFormat}
      onOpenThread={onOpenThread}
    />
  );
}

function TaskSourceDialog({
  threadRef,
  taskId,
  onOpenThread,
  onClose,
}: Pick<Props, "threadRef" | "onOpenThread"> & {
  readonly taskId: string;
  readonly onClose: () => void;
}) {
  const copy = pavraWorkspaceCopy(useMessages());
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{copy.source}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            <PavraTaskBody threadRef={threadRef} task={taskId} onOpenThread={onOpenThread} />
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {copy.close}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function LiveTaskSource({
  threadRef,
  selection,
  select,
  timestampFormat,
  onOpenThread,
}: Omit<Parameters<typeof SourceTask>[0], "fromSideChat">) {
  const progress = useAtomValue(projectEnvironment.pavraTasksAtom(threadRef));
  const canCancel = useAtomValue(
    projectEnvironment.pavraCancelTask.permissionAtom(threadRef.environmentId),
  );
  const task =
    progress._tag === "Success" ? progress.value.find((row) => row.id === selection.id) : undefined;
  if (!task)
    return (
      <TaskSourceDialog
        threadRef={threadRef}
        onOpenThread={onOpenThread}
        taskId={selection.id}
        onClose={() => select(null)}
      />
    );
  return (
    <PavraTaskDialog
      threadRef={threadRef}
      task={task}
      timestampFormat={timestampFormat}
      onOpenThread={onOpenThread}
      canCancel={canCancel}
      selection={selection}
      select={select}
    />
  );
}

export function AssistantChatBody({ children }: { readonly children: ReactNode }) {
  const model = useContext(WorkspaceContext);
  const copy = pavraWorkspaceCopy(useMessages());
  const reading = model !== null && model.tab !== "chat";
  return (
    <>
      <div
        className={cn("relative flex min-h-0 min-w-0 flex-1", reading && "hidden")}
        inert={reading}
      >
        {children}
      </div>
      {model && (
        <>
          {model.tab !== "chat" && (
            <AssistantPages
              tab={model.tab}
              session={model.session}
              tasksSupported={model.tasksSupported}
              timestampFormat={model.timestampFormat}
            />
          )}
          <nav
            aria-label={model.session.workspace.displayName}
            className="mx-auto flex w-full max-w-lg shrink-0 items-center justify-around gap-1 px-3 pt-1"
            style={{ paddingBottom: "max(0.5rem, env(safe-area-inset-bottom))" }}
          >
            {assistantTabs.map((tab) => {
              const Icon = icons[tab];
              const active = model.tab === tab;
              return (
                <button
                  key={tab}
                  type="button"
                  aria-label={copy[tab]}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "flex min-h-11 min-w-11 flex-1 cursor-pointer items-center justify-center gap-2 rounded-2xl text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring hover:bg-accent",
                    active ? "font-medium text-foreground" : "text-muted-foreground",
                  )}
                  onClick={() => model.show(tab)}
                >
                  <Icon
                    aria-hidden
                    className="size-5.5 sm:size-4.5"
                    strokeWidth={active ? 2.6 : 1.8}
                    fill={active && (tab === "chat" || tab === "ideas") ? "currentColor" : "none"}
                  />
                  <span className="hidden sm:inline">{copy[tab]}</span>
                </button>
              );
            })}
          </nav>
        </>
      )}
    </>
  );
}
