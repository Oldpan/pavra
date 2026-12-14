import { useAtomValue } from "@effect/atom-react";
import {
  assistantMessages,
  ideaPreview,
  saveChange,
  sourceKey,
  toggleGoal,
  workspaceContent,
  type AssistantSession,
  type AssistantTab,
  type AssistantActivity,
} from "@t3tools/client-runtime/pavra/workspace";
import type { PavraTaskSummary } from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { pavraTaskCopy, pavraTaskStatusLabel } from "@t3tools/shared/pavra/taskProgressCopy";
import { useMessages } from "gt-react";
import {
  CheckSquare2Icon,
  ChevronRightIcon,
  EllipsisIcon,
  FileTextIcon,
  FolderIcon,
  HeartIcon,
  ImageIcon,
  InfoIcon,
  LightbulbIcon,
  MessageCircleIcon,
  MonitorIcon,
  PlusIcon,
  SquareIcon,
} from "lucide-react";
import { useState } from "react";
import { TimelineRowTimestamp } from "~/components/chat/TimelineRowParts";
import avatar from "../../../../assets/pavra/assistant.png";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { useThreadVisibleTurnItems } from "~/state/entities";
import { projectEnvironment } from "~/state/projects";
import { AssistantJournalFeedPage, AssistantJournalLibrarySections } from "./AssistantJournal";

interface Props {
  readonly session: AssistantSession;
  readonly tab: Exclude<AssistantTab, "chat">;
  readonly timestampFormat: TimestampFormat;
}
const noTasks: readonly PavraTaskSummary[] = [];
export function AssistantPages({
  tasksSupported,
  ...props
}: Props & { readonly tasksSupported: boolean }) {
  return tasksSupported ? (
    <WithTasks {...props} />
  ) : (
    <TabContent key={props.tab} {...props} tasks={noTasks} />
  );
}

function WithTasks(props: Props) {
  const progress = useAtomValue(projectEnvironment.pavraTasksAtom(props.session.threadRef));
  return (
    <TabContent
      key={props.tab}
      {...props}
      tasks={progress._tag === "Success" ? progress.value : noTasks}
    />
  );
}

function TabContent(props: Props & { readonly tasks: readonly PavraTaskSummary[] }) {
  if (props.session.journalSupported === true && (props.tab === "feed" || props.tab === "ideas")) {
    return (
      <AssistantJournalFeedPage
        session={props.session}
        tab={props.tab}
        timestampFormat={props.timestampFormat}
        tasks={props.tasks}
        renderSaved={(item) => (
          <Activity
            key={sourceKey(item.source)}
            item={item}
            session={props.session}
            ideas={false}
            timestampFormat={props.timestampFormat}
          />
        )}
      />
    );
  }
  return <Pages {...props} />;
}

function Pages({
  session,
  tab,
  timestampFormat,
  tasks,
}: Props & { readonly tasks: readonly PavraTaskSummary[] }) {
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const taskCopy = pavraTaskCopy(m);
  const { workspace, edit, save, openSource } = session;
  const [media, setMedia] = useState(false);
  const [limit, setLimit] = useState(12);
  const [savedOnly, setSavedOnly] = useState(false);
  const rows = useThreadVisibleTurnItems(tab === "goals" ? null : session.threadRef);
  const content = workspaceContent(
    session.threadRef.threadId,
    workspace,
    assistantMessages(rows),
    tasks,
  );
  const entries =
    tab === "ideas"
      ? content.ideas
      : savedOnly
        ? content.feed.filter((item) => item.saved)
        : content.feed;
  const files = content.files.filter((file) => file.media === media);
  return (
    <section
      aria-label={copy[tab]}
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain scrollbar-gutter-both"
    >
      <div className="mx-auto w-full max-w-2xl px-5 pt-6 pb-10 sm:px-8 sm:pt-10">
        <div className="mb-5 flex items-center justify-between gap-4">
          <h2 className="text-2xl font-semibold tracking-tight">{copy[tab]}</h2>
          {tab === "goals" && (
            <Button size="sm" variant="outline" onClick={() => edit({ type: "goal" })}>
              <PlusIcon />
              {copy.newGoal}
            </Button>
          )}
          {tab === "feed" && (
            <Button
              size="sm"
              variant={savedOnly ? "secondary" : "ghost-muted"}
              aria-pressed={savedOnly}
              onClick={() => setSavedOnly(!savedOnly)}
            >
              <HeartIcon fill={savedOnly ? "currentColor" : "none"} />
              {copy.saved}
            </Button>
          )}
        </div>
        {tab === "goals" ? (
          <>
            {!workspace.goals.length && (
              <p className="my-8 text-muted-foreground">{copy.emptyGoals}</p>
            )}
            {[false, true].map((completed) => {
              const goals = workspace.goals.filter((item) => item.completed === completed);
              if (!goals.length) return null;
              return (
                <div key={String(completed)} className="mb-6">
                  <h3
                    className={cn(
                      "mb-2 flex items-center gap-2 text-sm font-medium",
                      completed ? "text-muted-foreground" : "text-success-foreground",
                    )}
                  >
                    <span className="size-2 rounded-full bg-current" />
                    {completed ? copy.done : copy.tracking}
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {goals.length}
                    </span>
                  </h3>
                  {goals.map((goal) => {
                    const space = workspace.spaces.find((s) => s.id === goal.spaceId);
                    const source = goal.source;
                    return (
                      <div key={goal.id} className="flex items-start gap-2 py-2.5">
                        <Button
                          size="icon"
                          variant="ghost-muted"
                          aria-label={
                            (goal.completed ? copy.reopen : copy.markDone) + " · " + goal.title
                          }
                          onClick={() => void save(toggleGoal(goal))}
                        >
                          {goal.completed ? <CheckSquare2Icon /> : <SquareIcon />}
                        </Button>
                        <div className="min-w-0 flex-1 pt-1">
                          <button
                            type="button"
                            className="block w-full cursor-pointer text-start wrap-anywhere"
                            onClick={() => edit({ type: "goal", goal })}
                          >
                            <span
                              className={cn(
                                "font-medium",
                                completed && "text-muted-foreground line-through",
                              )}
                            >
                              {goal.title}
                            </span>
                            {goal.detail && (
                              <span className="mt-1 line-clamp-3 text-sm/5 text-muted-foreground">
                                {goal.detail}
                              </span>
                            )}
                            {space && (
                              <span className="mt-1 inline-flex items-center gap-1 text-xs text-muted-foreground">
                                <FolderIcon className="size-3" />
                                {space.title}
                              </span>
                            )}
                          </button>
                          {source && (
                            <Button
                              size="xs"
                              variant="link"
                              onClick={() => openSource(source, goal.detail || goal.title)}
                            >
                              {copy.source}
                            </Button>
                          )}
                        </div>
                        <Button
                          size="icon"
                          variant="ghost-muted"
                          aria-label={copy.editGoal + " · " + goal.title}
                          onClick={() => edit({ type: "goal", goal })}
                        >
                          <EllipsisIcon />
                        </Button>
                      </div>
                    );
                  })}
                </div>
              );
            })}
            {tasks.length > 0 && (
              <div className="mt-7 border-t border-border pt-6">
                <h3 className="mb-2 font-semibold">{taskCopy.tasks}</h3>
                {tasks.map((task) => (
                  <button
                    key={task.id}
                    type="button"
                    className="flex min-h-12 w-full cursor-pointer items-center gap-3 rounded-xl py-2 text-start hover:bg-accent"
                    onClick={() => openSource({ kind: "task", taskId: task.id }, task.title)}
                  >
                    <MonitorIcon className="size-5 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">{task.title}</span>
                      <span className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        <span className="max-w-48 truncate">
                          {task.machineName ?? taskCopy.unknownMachine}
                        </span>
                        {pavraTaskStatusLabel(task.status, m)}
                        {task.updatedAt && (
                          <TimelineRowTimestamp
                            alwaysVisible
                            createdAt={task.updatedAt}
                            timestampFormat={timestampFormat}
                          />
                        )}
                      </span>
                      {task.unreachable && (
                        <span className="text-xs text-warning-foreground">
                          {taskCopy.unreachable}
                        </span>
                      )}
                    </span>
                    <ChevronRightIcon className="size-4 text-muted-foreground" />
                  </button>
                ))}
              </div>
            )}
          </>
        ) : tab === "library" ? (
          <>
            <div className="mb-4 flex rounded-full bg-muted p-1">
              {[false, true].map((value) => (
                <button
                  type="button"
                  key={String(value)}
                  aria-pressed={media === value}
                  onClick={() => setMedia(value)}
                  className={cn(
                    "min-h-10 flex-1 cursor-pointer rounded-full text-sm font-medium",
                    media === value ? "bg-background shadow-xs" : "text-muted-foreground",
                  )}
                >
                  {value ? copy.media : copy.files}
                </button>
              ))}
            </div>
            {!media && session.journalSupported === true && (
              <AssistantJournalLibrarySections
                session={session}
                timestampFormat={timestampFormat}
              />
            )}
            {!media &&
              workspace.spaces.map((space) => (
                <div key={space.id} className="flex items-center gap-2">
                  <button
                    type="button"
                    className="flex min-h-16 min-w-0 flex-1 cursor-pointer items-center gap-4 rounded-xl py-2 text-start hover:bg-accent"
                    onClick={() => session.openSpace(space.id)}
                  >
                    <FolderIcon className="size-6 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{space.title}</span>
                      <span className="block text-xs text-muted-foreground">{copy.spaces}</span>
                    </span>
                  </button>
                  <Button
                    size="icon"
                    variant="ghost-muted"
                    aria-label={copy.editSpace + " · " + space.title}
                    onClick={() => edit({ type: "space", space })}
                  >
                    <EllipsisIcon />
                  </Button>
                </div>
              ))}
            {files.slice(0, limit).map(({ attachment, source }) => (
              <button
                key={attachment.id}
                type="button"
                className="flex min-h-16 w-full cursor-pointer items-center gap-4 rounded-xl py-2 text-start hover:bg-accent"
                onClick={() => openSource(source, attachment.name)}
              >
                {media ? (
                  <ImageIcon className="size-6 shrink-0" />
                ) : (
                  <FileTextIcon className="size-6 shrink-0" />
                )}
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{attachment.name}</span>
                  <span className="block text-xs text-muted-foreground">{copy.attach}</span>
                </span>
                <ChevronRightIcon className="size-4 text-muted-foreground" />
              </button>
            ))}
            {files.length > limit && (
              <Button variant="ghost-muted" onClick={() => setLimit(limit + 12)}>
                {copy.more}
              </Button>
            )}
            {files.length === 0 && (
              <p className="mt-6 text-sm text-muted-foreground">{copy.emptyFiles}</p>
            )}
          </>
        ) : (
          <>
            {!entries.length && (
              <p className="my-8 text-muted-foreground">
                {tab === "ideas" || savedOnly ? copy.emptyIdeas : copy.emptyFeed}
              </p>
            )}
            <div className="divide-y divide-border">
              {entries.slice(0, limit).map((entry) => (
                <Activity
                  key={sourceKey(entry.source)}
                  item={entry}
                  session={session}
                  ideas={tab === "ideas"}
                  timestampFormat={timestampFormat}
                />
              ))}
            </div>
            {entries.length > limit && (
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

function Activity({
  item,
  session,
  ideas,
  timestampFormat,
}: {
  readonly item: AssistantActivity;
  readonly session: AssistantSession;
  readonly ideas: boolean;
  readonly timestampFormat: TimestampFormat;
}) {
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const tasks = pavraTaskCopy(m);
  const source = item.source;
  const preview = ideas ? ideaPreview(item, copy) : null;
  const label =
    source.kind === "task"
      ? item.task
        ? (item.task.machineName ?? tasks.unknownMachine) +
          " · " +
          pavraTaskStatusLabel(item.task.status, m)
        : copy.savedExcerpt
      : source.threadId === session.workspace.mainThreadId
        ? session.workspace.displayName
        : (session.workspace.chats.find((chat) => chat.threadId === source.threadId)?.title ??
          copy.savedExcerpt);
  const toggle = () => {
    void session.save(saveChange(source, item.text, item.saved));
  };
  return (
    <article className="flex gap-3 py-5 sm:gap-4">
      <div className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl">
        {item.task ? (
          <MonitorIcon className="size-4.5" />
        ) : ideas ? (
          <LightbulbIcon className="size-4.5" />
        ) : (
          <img alt="" src={avatar} className="size-9" />
        )}
      </div>
      <div className="min-w-0 flex-1">
        <button
          type="button"
          className="w-full cursor-pointer text-start wrap-anywhere"
          onClick={() => session.openSource(item.source, item.text)}
        >
          {preview && (
            <span dir="auto" className="mb-1 line-clamp-3 text-lg leading-snug font-semibold">
              {preview.title}
            </span>
          )}
          <span className="flex flex-wrap items-baseline justify-between gap-x-2">
            <span
              className={cn(
                "min-w-0 truncate",
                ideas ? "text-sm text-muted-foreground" : "font-semibold",
              )}
            >
              {label}
            </span>
            {item.updatedAt && (
              <span className="shrink-0 text-xs text-muted-foreground">
                <TimelineRowTimestamp
                  alwaysVisible
                  createdAt={item.updatedAt}
                  timestampFormat={timestampFormat}
                />
              </span>
            )}
          </span>
          {(!preview || preview.detail) && (
            <span
              dir="auto"
              className={cn(
                "mt-1 leading-relaxed whitespace-pre-line",
                ideas ? "line-clamp-4 text-muted-foreground" : "line-clamp-6",
              )}
            >
              {preview?.detail ?? item.text}
            </span>
          )}
        </button>
        {item.task?.unreachable && (
          <p className="text-xs text-warning-foreground">{tasks.unreachable}</p>
        )}
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          <Button
            size="icon"
            variant="ghost"
            aria-pressed={item.saved}
            aria-label={item.saved ? copy.unlike : copy.like}
            onClick={toggle}
          >
            <HeartIcon fill={item.saved ? "currentColor" : "none"} />
          </Button>
          <Button size="sm" variant="ghost" onClick={() => session.discuss(item)}>
            <MessageCircleIcon />
            {copy.discuss}
          </Button>
          <Button
            size="icon"
            variant="ghost-muted"
            aria-label={copy.newGoal}
            onClick={() => session.edit({ type: "goal", activity: item })}
          >
            <PlusIcon />
          </Button>
          <span className="flex-1" />
          <Button
            size="icon"
            variant="ghost-muted"
            aria-label={copy.source}
            onClick={() => session.openSource(item.source, item.text)}
          >
            <InfoIcon />
          </Button>
        </div>
      </div>
    </article>
  );
}
