import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  journalDraft,
  journalEntries,
  journalGoal,
  journalItemToActivity,
} from "@t3tools/client-runtime/pavra/journal";
import {
  saveChange,
  type AssistantActivity,
  type AssistantSession,
} from "@t3tools/client-runtime/pavra/workspace";
import type {
  PavraJournalChange,
  PavraJournalItem,
  PavraTaskSummary,
  PavraWorkspace,
} from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { pavraJournalCopy } from "@t3tools/shared/pavra/journalCopy";
import { pavraTaskCopy, pavraTaskStatusLabel } from "@t3tools/shared/pavra/taskProgressCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { pavraNewsUrl } from "@t3tools/shared/pavra/news";
import { useGT, useMessages } from "gt-react";
import {
  ExternalLinkIcon,
  GlobeIcon,
  HeartIcon,
  InfoIcon,
  LightbulbIcon,
  MessageCircleIcon,
  MonitorIcon,
  PlusIcon,
  SlidersHorizontalIcon,
  XIcon,
} from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { TimelineRowTimestamp } from "~/components/chat/TimelineRowParts";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";
import { AssistantAvatar } from "./AssistantAvatar";
import { AssistantJournalMemory } from "./AssistantJournalMemory";
import { AssistantJournalPreferences } from "./AssistantJournalPreferences";

export function journalSourceLabel(
  item: PavraJournalItem,
  workspace: PavraWorkspace,
  tasks: readonly PavraTaskSummary[],
  labels: {
    readonly savedExcerpt: string;
    readonly unknownMachine: string;
    readonly tasks: string;
    readonly taskStatus: (status: PavraTaskSummary["status"]) => string;
  },
): string {
  const { source } = item;
  if (source.kind === "news") return source.publisher;
  if (source.kind === "task") {
    const task = tasks.find((row) => row.id === source.taskId);
    if (!task) return labels.tasks;
    return `${task.machineName ?? labels.unknownMachine} · ${labels.taskStatus(task.status)}`;
  }
  if (source.threadId === workspace.mainThreadId) return workspace.displayName;
  return (
    workspace.chats.find((chat) => chat.threadId === source.threadId)?.title ?? labels.savedExcerpt
  );
}

interface FeedProps {
  readonly session: AssistantSession;
  readonly tab: "feed" | "ideas";
  readonly timestampFormat: TimestampFormat;
  readonly tasks: readonly PavraTaskSummary[];
  readonly initialPrefsOpen?: boolean;
  readonly focusToken?: number;
  readonly renderSaved: (item: AssistantActivity) => ReactNode;
}
export function AssistantJournalFeedPage(props: FeedProps) {
  const { session, tab, focusToken } = props;
  const allowed = useAtomValue(
    projectEnvironment.pavraUpdateJournal.permissionAtom(session.threadRef.environmentId),
  );
  return allowed ? (
    <AuthorizedJournalFeedPage key={`${tab}:${focusToken ?? 0}`} {...props} />
  ) : null;
}
function AuthorizedJournalFeedPage({
  session,
  tab,
  timestampFormat,
  tasks,
  initialPrefsOpen = false,
  renderSaved,
}: FeedProps) {
  const m = useMessages();
  const gt = useGT();
  const copy = pavraWorkspaceCopy(m);
  const jcopy = pavraJournalCopy(m);

  const journalAtom = projectEnvironment.pavraJournalAtom(session.threadRef);
  const progress = useAtomValue(journalAtom);
  const retry = useAtomRefresh(journalAtom);
  const updateJournal = useAtomCommand(projectEnvironment.pavraUpdateJournal, {
    reportFailure: false,
  });

  const [savedOnly, setSavedOnly] = useState(false);
  const [prefsOpen, setPrefsOpen] = useState(initialPrefsOpen);
  const [limit, setLimit] = useState(12);
  const [busy, setBusy] = useState(false);
  const inFlightRef = useRef(false);
  const [dismissFailed, setDismissFailed] = useState(false);

  const journal =
    progress._tag === "Success" && progress.value.threadId === session.threadRef.threadId
      ? progress.value
      : null;

  const submitUpdate = async (revision: string, change: PavraJournalChange) => {
    if (inFlightRef.current || busy) return false;
    inFlightRef.current = true;
    setBusy(true);
    const outcome = await updateJournal({
      environmentId: session.threadRef.environmentId,
      input: { threadId: session.threadRef.threadId, revision, change },
    });
    inFlightRef.current = false;
    setBusy(false);
    return outcome._tag === "Success";
  };

  const dismissItem = async (itemId: string) => {
    if (!journal || busy) return;
    setDismissFailed(false);
    const ok = await submitUpdate(journal.revision, { action: "dismiss", itemId });
    if (!ok) setDismissFailed(true);
  };

  const items = journalEntries(journal, tab, savedOnly, session.workspace.saved);
  return (
    <section
      aria-label={copy[tab]}
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain scrollbar-gutter-both"
    >
      <div className="mx-auto w-full max-w-2xl px-5 pt-6 pb-10 sm:px-8 sm:pt-10">
        <div className="mb-5 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-2xl font-semibold tracking-tight">{copy[tab]}</h2>
          {tab === "feed" && (
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                size="sm"
                variant={savedOnly ? "secondary" : "ghost-muted"}
                aria-pressed={savedOnly}
                onClick={() => setSavedOnly(!savedOnly)}
              >
                <HeartIcon fill={savedOnly ? "currentColor" : "none"} />
                {copy.saved}
              </Button>
              {journal && (
                <Button
                  size="sm"
                  variant={prefsOpen ? "secondary" : "ghost-muted"}
                  aria-expanded={prefsOpen}
                  onClick={() => setPrefsOpen(!prefsOpen)}
                >
                  <SlidersHorizontalIcon aria-hidden />
                  {jcopy.settings}
                </Button>
              )}
            </div>
          )}
        </div>

        {progress._tag === "Failure" ? (
          <div
            role="alert"
            className="my-6 flex flex-wrap items-center gap-3 rounded-2xl border border-border/80 bg-muted/25 px-4 py-3 text-sm"
          >
            <span className="min-w-0 flex-1">{copy.loadError}</span>
            <Button size="sm" variant="outline" onClick={retry}>
              {copy.reload}
            </Button>
          </div>
        ) : !journal ? (
          <p role="status" className="my-8 text-sm text-muted-foreground">
            {gt`Loading…`}
          </p>
        ) : (
          <>
            {tab === "feed" && prefsOpen && (
              <AssistantJournalPreferences
                journal={journal}
                busy={busy}
                timestampFormat={timestampFormat}
                onUpdate={submitUpdate}
              />
            )}

            {dismissFailed && (
              <p role="alert" className="mb-4 text-sm text-destructive-foreground">
                {copy.saveError}
              </p>
            )}

            {items.length === 0 ? (
              <p className="my-8 text-muted-foreground">
                {tab === "ideas" || savedOnly ? copy.emptyIdeas : copy.emptyFeed}
              </p>
            ) : (
              <div className="divide-y divide-border">
                {items
                  .slice(0, limit)
                  .map((entry) =>
                    entry.kind === "saved" ? (
                      renderSaved(entry.item)
                    ) : (
                      <JournalItemCard
                        key={entry.item.id}
                        item={entry.item}
                        session={session}
                        ideas={tab === "ideas"}
                        saved={entry.saved}
                        tasks={tasks}
                        timestampFormat={timestampFormat}
                        busy={busy}
                        onDismiss={(itemId) => void dismissItem(itemId)}
                      />
                    ),
                  )}
              </div>
            )}

            {items.length > limit && (
              <Button variant="ghost-muted" onClick={() => setLimit(limit + 12)}>
                {copy.more}
              </Button>
            )}
          </>
        )}
      </div>
    </section>
  );
}

export function JournalItemCard({
  item,
  session,
  ideas,
  saved,
  tasks,
  timestampFormat,
  busy,
  onDismiss,
}: {
  readonly item: PavraJournalItem;
  readonly session: AssistantSession;
  readonly ideas: boolean;
  readonly saved: boolean;
  readonly tasks: readonly PavraTaskSummary[];
  readonly timestampFormat: TimestampFormat;
  readonly busy: boolean;
  readonly onDismiss: (itemId: string) => void;
}) {
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const jcopy = pavraJournalCopy(m);
  const taskCopy = pavraTaskCopy(m);

  const isNews = item.source.kind === "news";
  const safeNewsUrl = item.source.kind === "news" ? pavraNewsUrl(item.source.url) : null;
  const activity = journalItemToActivity(item, saved);
  const reasonLabel = jcopy[item.reason];
  const sourceLabel = journalSourceLabel(item, session.workspace, tasks, {
    savedExcerpt: copy.savedExcerpt,
    unknownMachine: taskCopy.unknownMachine,
    tasks: taskCopy.tasks,
    taskStatus: (status) => pavraTaskStatusLabel(status, m),
  });
  const createdAt = item.source.kind === "news" ? item.source.publishedAt : item.updatedAt;
  const taskId = item.source.kind === "task" ? item.source.taskId : null;
  const matchedTask = taskId ? tasks.find((task) => task.id === taskId) : undefined;

  const discuss = () => {
    if (session.draft) {
      session.draft(journalDraft(copy.discussPrompt, item));
    } else if (activity) {
      session.discuss(activity);
    }
  };

  const toggleSave = () => {
    if (activity) void session.save(saveChange(activity.source, activity.text, saved));
  };

  const createGoal = () => session.edit(journalGoal(item, saved));

  const body = (
    <>
      <span dir="auto" className="block text-base leading-snug font-semibold wrap-anywhere">
        {item.title}
      </span>
      <span className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
        <span className="min-w-0 truncate font-medium text-foreground/80">{sourceLabel}</span>
        <span aria-hidden>·</span>
        <span>{reasonLabel}</span>
        <span aria-hidden>·</span>
        <span className="shrink-0">
          <TimelineRowTimestamp
            alwaysVisible
            createdAt={createdAt}
            timestampFormat={timestampFormat}
          />
        </span>
      </span>
      {item.detail.trim() && (
        <span
          dir="auto"
          className={cn(
            "mt-1.5 block text-sm leading-relaxed whitespace-pre-line wrap-anywhere",
            ideas ? "line-clamp-4 text-muted-foreground" : "line-clamp-6 text-foreground/90",
          )}
        >
          {item.detail}
        </span>
      )}
    </>
  );

  return (
    <article className="flex gap-3 py-5 sm:gap-4">
      <div className="mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-xl text-muted-foreground">
        {isNews ? (
          <GlobeIcon aria-hidden className="size-4.5" />
        ) : item.source.kind === "task" ? (
          <MonitorIcon aria-hidden className="size-4.5" />
        ) : ideas ? (
          <LightbulbIcon aria-hidden className="size-4.5" />
        ) : (
          <AssistantAvatar className="size-10" />
        )}
      </div>

      <div className="min-w-0 flex-1">
        {isNews ? (
          safeNewsUrl ? (
            <a
              href={safeNewsUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="block w-full rounded-lg text-start wrap-anywhere outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              {body}
            </a>
          ) : (
            <div className="w-full text-start wrap-anywhere">{body}</div>
          )
        ) : (
          <button
            type="button"
            className="block w-full cursor-pointer rounded-lg text-start wrap-anywhere outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={() => {
              if (item.source.kind !== "news") {
                session.openSource(item.source, item.detail || item.title);
              }
            }}
          >
            {body}
          </button>
        )}

        {matchedTask?.unreachable && (
          <p className="mt-1 text-xs text-warning-foreground">{taskCopy.unreachable}</p>
        )}

        <div className="mt-3 flex flex-wrap items-center gap-0.5 sm:gap-1.5">
          {!isNews && (
            <Button
              size="icon"
              variant="ghost"
              aria-pressed={saved}
              aria-label={saved ? copy.unlike : copy.like}
              onClick={toggleSave}
            >
              <HeartIcon fill={saved ? "currentColor" : "none"} />
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={discuss}>
            <MessageCircleIcon aria-hidden />
            {copy.discuss}
          </Button>
          <Button size="icon" variant="ghost-muted" aria-label={copy.newGoal} onClick={createGoal}>
            <PlusIcon aria-hidden />
          </Button>
          <Button
            size="icon"
            variant="ghost-muted"
            aria-label={jcopy.dismiss}
            title={jcopy.dismiss}
            disabled={busy}
            onClick={() => onDismiss(item.id)}
          >
            <XIcon aria-hidden />
          </Button>
          <span className="flex-1" />
          {isNews ? (
            safeNewsUrl ? (
              <Button
                size="icon"
                variant="ghost-muted"
                aria-label={copy.source}
                render={<a href={safeNewsUrl} target="_blank" rel="noopener noreferrer" />}
              >
                <ExternalLinkIcon aria-hidden />
              </Button>
            ) : null
          ) : (
            <Button
              size="icon"
              variant="ghost-muted"
              aria-label={copy.source}
              onClick={() => {
                if (item.source.kind !== "news") {
                  session.openSource(item.source, item.detail || item.title);
                }
              }}
            >
              <InfoIcon aria-hidden />
            </Button>
          )}
        </div>
      </div>
    </article>
  );
}

export function AssistantJournalLibrarySections({
  session,
  timestampFormat,
  initialNotesOpen = false,
  focusToken,
}: {
  readonly session: AssistantSession;
  readonly timestampFormat: TimestampFormat;
  readonly initialNotesOpen?: boolean;
  readonly focusToken?: number;
}) {
  const allowed = useAtomValue(
    projectEnvironment.pavraUpdateJournal.permissionAtom(session.threadRef.environmentId),
  );
  if (!allowed) return null;
  return (
    <AuthorizedJournalLibrarySections
      key={`${session.threadRef.environmentId}:${session.threadRef.threadId}:${focusToken ?? 0}`}
      session={session}
      timestampFormat={timestampFormat}
      initialNotesOpen={initialNotesOpen}
    />
  );
}

function AuthorizedJournalLibrarySections({
  session,
  timestampFormat,
  initialNotesOpen,
}: {
  readonly session: AssistantSession;
  readonly timestampFormat: TimestampFormat;
  readonly initialNotesOpen: boolean;
}) {
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const journalAtom = projectEnvironment.pavraJournalAtom(session.threadRef);
  const progress = useAtomValue(journalAtom);
  const retry = useAtomRefresh(journalAtom);
  const updateJournal = useAtomCommand(projectEnvironment.pavraUpdateJournal, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const inFlightRef = useRef(false);

  const journal =
    progress._tag === "Success" && progress.value.threadId === session.threadRef.threadId
      ? progress.value
      : null;

  const submitUpdate = async (revision: string, change: PavraJournalChange) => {
    if (inFlightRef.current || busy) return false;
    inFlightRef.current = true;
    setBusy(true);
    const outcome = await updateJournal({
      environmentId: session.threadRef.environmentId,
      input: { threadId: session.threadRef.threadId, revision, change },
    });
    inFlightRef.current = false;
    setBusy(false);
    return outcome._tag === "Success";
  };

  if (progress._tag === "Failure") {
    return (
      <div
        role="alert"
        className="mb-4 flex flex-wrap items-center gap-2 rounded-2xl border border-border/80 bg-muted/25 px-3.5 py-2.5 text-xs"
      >
        <span className="min-w-0 flex-1">{copy.loadError}</span>
        <Button size="xs" variant="outline" onClick={retry}>
          {copy.reload}
        </Button>
      </div>
    );
  }

  if (!journal) return null;

  return (
    <AssistantJournalMemory
      session={session}
      journal={journal}
      busy={busy}
      timestampFormat={timestampFormat}
      initialNotesOpen={initialNotesOpen}
      onUpdate={submitUpdate}
    />
  );
}
