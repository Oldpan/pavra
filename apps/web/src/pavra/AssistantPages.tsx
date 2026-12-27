import { useAtomValue } from "@effect/atom-react";
import { goalStarterCategories } from "@t3tools/client-runtime/pavra/goalStarters";
import {
  assistantMessages,
  ideaPreview,
  saveChange,
  sourceKey,
  workspaceContent,
  type AssistantSession,
  type AssistantTab,
  type AssistantActivity,
} from "@t3tools/client-runtime/pavra/workspace";
import type { PavraTaskSummary } from "@t3tools/contracts/pavraAssistant";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraTaskCopy, pavraTaskStatusLabel } from "@t3tools/shared/pavra/taskProgressCopy";
import { pavraTrackingCopy } from "@t3tools/shared/pavra/trackingCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useGT, useMessages } from "gt-react";
import {
  ChevronRightIcon,
  EllipsisIcon,
  FileTextIcon,
  FolderIcon,
  HeartIcon,
  ImageIcon,
  InfoIcon,
  LayoutGridIcon,
  LightbulbIcon,
  ListIcon,
  MessageCircleIcon,
  MonitorIcon,
  PlusIcon,
} from "lucide-react";
import { useState } from "react";
import { TimelineRowTimestamp } from "~/components/chat/TimelineRowParts";
import { AssistantAvatar } from "./AssistantAvatar";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { useThreadVisibleTurnItems } from "~/state/entities";
import { projectEnvironment } from "~/state/projects";
import { AssistantGoals } from "./AssistantGoals";
import { GoalTaskLinkMenu } from "./AssistantGoalTasks";
import { AssistantLibraryBrowser } from "./AssistantLibraryBrowser";
import { AssistantLibraryResults } from "./AssistantLibraryResults";
import { AssistantLibrarySearch } from "./AssistantLibrarySearch";
import { AssistantMemoryPanel } from "./AssistantMemoryPanel";
import { AssistantJournalFeedPage, AssistantJournalLibrarySections } from "./AssistantJournal";

export type AssistantPageFocus =
  | { readonly target: "feed-prefs" | "library-memory"; readonly token: number }
  | {
      readonly target: "library-file";
      readonly path: string;
      readonly kind?: "file" | "directory";
      readonly readOnly?: boolean;
      readonly token: number;
    };

type LibrarySection = "files" | "spaces" | "media" | "results" | "allFiles";

interface Props {
  readonly session: AssistantSession;
  readonly tab: Exclude<AssistantTab, "chat">;
  readonly timestampFormat: TimestampFormat;
  readonly pageFocus?: AssistantPageFocus | null;
  readonly onConsumePageFocus?: (token: number) => void;
}
const noTasks: readonly PavraTaskSummary[] = [];
export function AssistantPages({
  tasksSupported,
  ...props
}: Props & { readonly tasksSupported: boolean }) {
  const focusKey =
    props.pageFocus && props.pageFocus.target !== "library-file"
      ? `${props.pageFocus.target}:${props.pageFocus.token}`
      : "none";
  return tasksSupported ? (
    <WithTasks {...props} />
  ) : (
    <TabContent key={`${props.tab}:${focusKey}`} {...props} tasks={noTasks} />
  );
}

function WithTasks(props: Props) {
  const progress = useAtomValue(projectEnvironment.pavraTasksAtom(props.session.threadRef));
  const focusKey =
    props.pageFocus && props.pageFocus.target !== "library-file"
      ? `${props.pageFocus.target}:${props.pageFocus.token}`
      : "none";
  return (
    <TabContent
      key={`${props.tab}:${focusKey}`}
      {...props}
      tasks={progress._tag === "Success" ? progress.value : noTasks}
    />
  );
}

function TabContent(props: Props & { readonly tasks: readonly PavraTaskSummary[] }) {
  if (props.session.journalSupported === true && (props.tab === "feed" || props.tab === "ideas")) {
    const openPrefs = props.tab === "feed" && props.pageFocus?.target === "feed-prefs";
    return (
      <AssistantJournalFeedPage
        session={props.session}
        tab={props.tab}
        timestampFormat={props.timestampFormat}
        tasks={props.tasks}
        initialPrefsOpen={openPrefs}
        {...(openPrefs && props.pageFocus ? { focusToken: props.pageFocus.token } : {})}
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
  pageFocus,
  onConsumePageFocus,
  tasks,
}: Props & { readonly tasks: readonly PavraTaskSummary[] }) {
  const gt = useGT();
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const pcopy = pavraProactiveCopy(m);
  const taskCopy = pavraTaskCopy(m);
  const tcopy = pavraTrackingCopy(m);
  const { workspace, edit, openSource } = session;
  const canRunMemoryCommand = useAtomValue(
    projectEnvironment.pavraMemoryCommand.permissionAtom(session.threadRef.environmentId),
  );
  const openMemory = tab === "library" && pageFocus?.target === "library-memory";
  const memoryFocusToken = openMemory ? (pageFocus?.token ?? 0) : 0;
  const revealLibraryFile =
    tab === "library" && pageFocus?.target === "library-file" ? pageFocus : null;
  const revealFileToken = revealLibraryFile?.token ?? 0;
  const isMainChat = session.threadRef.threadId === workspace.mainThreadId;
  const hasResults = workspace.results?.threadId === session.threadRef.threadId;
  const hasAllFiles =
    isMainChat &&
    session.museSupported === true &&
    session.memorySupported === true &&
    canRunMemoryCommand;
  const [section, setSection] = useState<LibrarySection>(() =>
    revealLibraryFile && hasAllFiles ? "allFiles" : "files",
  );
  const [prevMemoryFocusToken, setPrevMemoryFocusToken] = useState(memoryFocusToken);
  if (prevMemoryFocusToken !== memoryFocusToken) {
    setPrevMemoryFocusToken(memoryFocusToken);
    if (memoryFocusToken > 0) setSection("files");
  }
  const [prevRevealFileToken, setPrevRevealFileToken] = useState(revealFileToken);
  if (prevRevealFileToken !== revealFileToken) {
    setPrevRevealFileToken(revealFileToken);
    if (revealFileToken > 0 && hasAllFiles) setSection("allFiles");
  }
  const [layoutMode, setLayoutMode] = useState<"list" | "grid">("list");
  const [limit, setLimit] = useState(12);
  const [savedOnly, setSavedOnly] = useState(false);
  const goalCategoryStarters = goalStarterCategories(pcopy);
  const rows = useThreadVisibleTurnItems(tab === "goals" ? null : session.threadRef);
  const messages = assistantMessages(rows);
  const content = workspaceContent(session.threadRef.threadId, workspace, messages, tasks);
  const activeSection: LibrarySection =
    section === "results" && !hasResults
      ? "files"
      : section === "allFiles" && !hasAllFiles
        ? "files"
        : section;
  const sections: readonly LibrarySection[] = [
    "files",
    "spaces",
    "media",
    ...(hasResults ? (["results"] as const) : []),
    ...(hasAllFiles ? (["allFiles"] as const) : []),
  ];
  const sectionLabels = {
    files: copy.files,
    spaces: pcopy.librarySpaces,
    media: copy.media,
    results: tcopy.results,
    allFiles: pcopy.libraryAllFiles,
  } as const;
  const entries =
    tab === "ideas"
      ? content.ideas
      : savedOnly
        ? content.feed.filter((item) => item.saved)
        : content.feed;
  const media = activeSection === "media";
  const files = content.files.filter((file) => file.media === media);
  return (
    <section
      aria-label={copy[tab]}
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain scrollbar-gutter-both"
    >
      <div className="mx-auto w-full max-w-2xl px-5 pt-6 pb-10 sm:px-8 sm:pt-10">
        <div className="mb-5 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-2xl font-semibold tracking-tight">{copy[tab]}</h2>
          {tab === "goals" && (
            <Button
              size="sm"
              variant="outline"
              aria-label={copy.newGoal}
              onClick={() => edit({ type: "goal" })}
            >
              <PlusIcon />
              <span className="hidden sm:inline">{copy.newGoal}</span>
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
              <div className="my-6 flex flex-col gap-3 rounded-2xl border border-border/70 bg-muted/20 p-4">
                <div>
                  <p className="text-sm font-medium text-foreground">{pcopy.goalStartersTitle}</p>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                    {copy.emptyGoals} {pcopy.goalStartersHint}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {goalCategoryStarters.map((starter) => (
                    <Button
                      key={starter.id}
                      size="sm"
                      variant="outline"
                      onClick={() => edit({ type: "goal", starterId: starter.id })}
                    >
                      {starter.label}
                    </Button>
                  ))}
                </div>
                {session.draft && (
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <Button
                      size="xs"
                      variant="ghost-muted"
                      onClick={() => session.draft?.(pcopy.starterDiscussNeutral)}
                    >
                      <MessageCircleIcon aria-hidden />
                      {pcopy.discussWithAssistant}
                    </Button>
                  </div>
                )}
              </div>
            )}
            <AssistantGoals session={session} />
            {workspace.goals.length > 0 && (
              <div className="mt-4 flex flex-col gap-2 rounded-2xl border border-border/60 bg-muted/15 p-3">
                <div className="text-xs font-medium text-muted-foreground">
                  {pcopy.addAnotherGoal}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {goalCategoryStarters.map((starter) => (
                    <Button
                      key={starter.id}
                      size="xs"
                      variant="outline"
                      onClick={() => edit({ type: "goal", starterId: starter.id })}
                    >
                      {starter.label}
                    </Button>
                  ))}
                </div>
              </div>
            )}
            {tasks.length > 0 && (
              <div className="mt-7 border-t border-border pt-6">
                <h3 className="mb-2 font-semibold">{taskCopy.tasks}</h3>
                {tasks.map((task) => (
                  <div key={task.id} className="flex min-w-0 items-center gap-1">
                    <button
                      type="button"
                      className="flex min-h-12 min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-xl py-2 text-start outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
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
                    {!task.originChatId && (
                      <GoalTaskLinkMenu session={session} taskId={task.id} taskTitle={task.title} />
                    )}
                  </div>
                ))}
              </div>
            )}
          </>
        ) : tab === "library" ? (
          <AssistantLibrarySearch
            session={session}
            messages={messages}
            tasks={tasks}
            timestampFormat={timestampFormat}
            {...((openMemory || revealLibraryFile) && pageFocus
              ? { clearSearchToken: pageFocus.token }
              : {})}
          >
            <div className="mb-4 flex items-center gap-2">
              <div className="flex flex-1 overflow-x-auto rounded-full bg-muted p-1">
                {sections.map((value) => (
                  <button
                    type="button"
                    key={value}
                    aria-pressed={activeSection === value}
                    onClick={() => setSection(value)}
                    className={cn(
                      "min-h-10 min-w-0 flex-auto cursor-pointer truncate rounded-full px-2 text-sm font-medium motion-safe:transition-[background-color,color,box-shadow] motion-safe:duration-150",
                      activeSection === value
                        ? "bg-background shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {sectionLabels[value]}
                  </button>
                ))}
              </div>
              {activeSection !== "results" &&
                activeSection !== "allFiles" &&
                activeSection !== "spaces" && (
                  <Button
                    size="icon"
                    variant="outline"
                    aria-label={layoutMode === "list" ? gt`Grid view` : gt`List view`}
                    onClick={() =>
                      setLayoutMode((current) => (current === "list" ? "grid" : "list"))
                    }
                  >
                    {layoutMode === "list" ? (
                      <LayoutGridIcon aria-hidden />
                    ) : (
                      <ListIcon aria-hidden />
                    )}
                  </Button>
                )}
            </div>
            {activeSection === "results" ? (
              <AssistantLibraryResults
                session={session}
                messages={messages}
                timestampFormat={timestampFormat}
              />
            ) : activeSection === "allFiles" ? (
              <AssistantLibraryBrowser
                session={session}
                timestampFormat={timestampFormat}
                revealTarget={revealLibraryFile}
                onRevealConsumed={onConsumePageFocus}
              />
            ) : activeSection === "spaces" ? (
              workspace.spaces.length === 0 ? (
                <p className="mt-6 text-sm text-muted-foreground">{copy.emptyFiles}</p>
              ) : (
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
                ))
              )
            ) : (
              <>
                {activeSection === "files" && (
                  <AssistantMemoryPanel
                    session={session}
                    timestampFormat={timestampFormat}
                    initialExpanded={openMemory}
                    {...(openMemory && pageFocus ? { focusToken: pageFocus.token } : {})}
                  />
                )}
                {activeSection === "files" && session.journalSupported === true && (
                  <AssistantJournalLibrarySections
                    session={session}
                    timestampFormat={timestampFormat}
                    initialNotesOpen={openMemory}
                    {...(openMemory && pageFocus ? { focusToken: pageFocus.token } : {})}
                  />
                )}
                {activeSection === "files" &&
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
                {layoutMode === "grid" ? (
                  <div className="mt-2 grid grid-cols-2 gap-3 sm:grid-cols-3">
                    {files.slice(0, limit).map(({ attachment, source }) => (
                      <button
                        key={attachment.id}
                        type="button"
                        className="flex cursor-pointer flex-col gap-2 rounded-2xl border border-border/80 bg-card/70 p-3.5 text-start motion-safe:transition-colors hover:border-border hover:bg-accent/50"
                        onClick={() => openSource(source, attachment.name)}
                      >
                        {media ? (
                          <ImageIcon className="size-6 shrink-0 text-muted-foreground" />
                        ) : (
                          <FileTextIcon className="size-6 shrink-0 text-muted-foreground" />
                        )}
                        <span className="line-clamp-2 text-sm font-medium wrap-anywhere">
                          {attachment.name}
                        </span>
                        <span className="text-xs text-muted-foreground">{copy.attach}</span>
                      </button>
                    ))}
                  </div>
                ) : (
                  files.slice(0, limit).map(({ attachment, source }) => (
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
                  ))
                )}
                {files.length > limit && (
                  <Button variant="ghost-muted" onClick={() => setLimit(limit + 12)}>
                    {copy.more}
                  </Button>
                )}
                {files.length === 0 && (
                  <p className="mt-6 text-sm text-muted-foreground">{copy.emptyFiles}</p>
                )}
              </>
            )}
          </AssistantLibrarySearch>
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
      <div className="mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-xl">
        {item.task ? (
          <MonitorIcon className="size-4.5" />
        ) : ideas ? (
          <LightbulbIcon className="size-4.5" />
        ) : (
          <AssistantAvatar className="size-10" />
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
