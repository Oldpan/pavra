import * as Haptics from "expo-haptics";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import IconHeart from "@tabler/icons-react-native/IconHeart";
import IconBulb from "@tabler/icons-react-native/IconBulb";
import { goalStarterCategories } from "@t3tools/client-runtime/pavra/goalStarters";
import {
  assistantMessages,
  ideaPreview,
  workspaceContent,
  sourceKey,
  saveChange,
  type AssistantActivity,
  type AssistantTab,
  type AssistantSession,
  type AssistantFile,
} from "@t3tools/client-runtime/pavra/workspace";
import type { PavraTaskSummary } from "@t3tools/contracts/pavraAssistant";
import { pavraActivityCopy } from "@t3tools/shared/pavra/activityCopy";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraTaskCopy, pavraTaskStatusLabel } from "@t3tools/shared/pavra/taskProgressCopy";
import { pavraTrackingCopy } from "@t3tools/shared/pavra/trackingCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { View, ScrollView, Pressable } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import { Menu } from "../../components/ui/Menu";
import { cn } from "../../lib/cn";
import { projectEnvironment } from "../../state/projects";
import { environmentThreadDetails } from "../../state/threads";
import { useMessageTimeFormatter } from "../threads/useMessageTimeFormatter";
import {
  AssistantJournalLibrarySections,
  AssistantJournalPreferencesToggle,
  AssistantJournalStream,
} from "./AssistantJournal";
import { AssistantAvatar } from "./AssistantAvatar";
import { AssistantGoals } from "./AssistantGoals";
import { AssistantLibraryBrowser, type LibraryRevealTarget } from "./AssistantLibraryBrowser";
import { AssistantLibrarySearch } from "./AssistantLibrarySearch";
import { AssistantMemorySection } from "./AssistantMemorySection";
import { AssistantResults } from "./AssistantResults";
import { usePersonalChatTheme } from "./PersonalChatTheme";

interface Props {
  readonly session: AssistantSession;
  readonly tab: Exclude<AssistantTab, "chat">;
  readonly tasksSupported: boolean;
  readonly openPreferencesNonce?: number;
  readonly openMemoryNonce?: number;
  readonly libraryReveal?: LibraryRevealTarget | null;
  readonly onConsumeLibraryReveal?: (token: number) => void;
}
const noTasks: readonly PavraTaskSummary[] = [];
const noTasksAtom = Atom.make(AsyncResult.success(noTasks));
export function AssistantPages(props: Props) {
  const { threadRef } = props.session;
  const tasksAtom = props.tasksSupported
    ? projectEnvironment.pavraTasksAtom(threadRef)
    : noTasksAtom;
  const progress = useAtomValue(tasksAtom);
  const tasks = props.tasksSupported && progress._tag === "Success" ? progress.value : noTasks;
  return <Pages {...props} tasks={tasks} />;
}

interface PageProps {
  readonly session: AssistantSession;
  readonly tasks: readonly PavraTaskSummary[];
  readonly tasksSupported: boolean;
  readonly openPreferencesNonce?: number;
  readonly openMemoryNonce?: number;
  readonly libraryReveal?: LibraryRevealTarget | null;
  readonly onConsumeLibraryReveal?: (token: number) => void;
}
function Pages({
  tab,
  session,
  tasks,
  tasksSupported,
  openPreferencesNonce = 0,
  openMemoryNonce = 0,
  libraryReveal = null,
  onConsumeLibraryReveal,
}: PageProps & Pick<Props, "tab">) {
  const copy = pavraWorkspaceCopy(useMessages());
  const [saved, setSaved] = useState(false);
  const format = useMessageTimeFormatter();
  const [showPreferences, setShowPreferences] = useState(
    () => tab === "feed" && openPreferencesNonce > 0,
  );
  const [prevPreferencesNonce, setPrevPreferencesNonce] = useState(openPreferencesNonce);
  if (prevPreferencesNonce !== openPreferencesNonce) {
    setPrevPreferencesNonce(openPreferencesNonce);
    if (tab === "feed" && openPreferencesNonce > 0) setShowPreferences(true);
  }
  const foreground = usePersonalChatTheme().foreground;
  return (
    <ScrollView
      style={{ flex: 1 }}
      contentContainerStyle={{ paddingHorizontal: 18, paddingTop: 18, paddingBottom: 26 }}
      keyboardShouldPersistTaps="handled"
    >
      <View className="mx-auto w-full max-w-[640px]">
        {tab !== "library" ? (
          <View className="mb-2 flex-row items-center justify-between gap-3">
            <Text accessibilityRole="header" className="min-w-0 flex-1 font-t3-semibold text-2xl">
              {copy[tab]}
            </Text>
            {tab === "feed" ? (
              <View className="flex-row items-center">
                {session.journalSupported === true ? (
                  <AssistantJournalPreferencesToggle
                    session={session}
                    expanded={showPreferences}
                    onToggle={() => setShowPreferences(!showPreferences)}
                  />
                ) : null}
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={copy.saved}
                  accessibilityState={{ selected: saved }}
                  className="h-12 w-12 items-center justify-center active:opacity-60"
                  onPress={() => setSaved(!saved)}
                >
                  <IconHeart color={foreground} fill={saved ? foreground : "none"} size={24} />
                </Pressable>
              </View>
            ) : null}
            {tab === "goals" ? (
              <IconButton
                icon="plus"
                label={copy.newGoal}
                onPress={() => session.edit({ type: "goal" })}
              />
            ) : null}
          </View>
        ) : null}
        {tab === "goals" ? (
          <Goals session={session} tasks={tasks} tasksSupported={tasksSupported} />
        ) : session.journalSupported && tab !== "library" ? (
          <AssistantJournalStream
            tab={tab}
            session={session}
            tasks={tasks}
            saved={saved}
            showPreferences={showPreferences}
            renderSaved={(entry) => (
              <Activity
                key={sourceKey(entry.source)}
                item={entry}
                session={session}
                ideas={false}
                time={entry.updatedAt ? format(entry.updatedAt) : null}
              />
            )}
          />
        ) : (
          <Content
            tab={tab}
            session={session}
            tasks={tasks}
            tasksSupported={tasksSupported}
            saved={saved}
            openMemoryNonce={openMemoryNonce}
            libraryReveal={libraryReveal}
            onConsumeLibraryReveal={onConsumeLibraryReveal}
          />
        )}
      </View>
    </ScrollView>
  );
}

function IconButton({
  icon,
  label,
  onPress,
}: {
  readonly icon: AppSymbolName;
  readonly label: string;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      className="h-12 w-12 items-center justify-center active:opacity-60"
    >
      <SymbolView name={icon} size={21} tintColorClassName="accent-foreground-secondary" />
    </Pressable>
  );
}

function Note({ children }: { readonly children: ReactNode }) {
  return <Text className="my-5 text-base leading-relaxed text-foreground-muted">{children}</Text>;
}

function Goals({ session, tasks, tasksSupported }: PageProps) {
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const pCopy = pavraProactiveCopy(m);
  const activityCopy = pavraActivityCopy(m);
  const taskCopy = pavraTaskCopy(m);
  const theme = usePersonalChatTheme();
  const format = useMessageTimeFormatter();
  const { workspace, edit, openSource, threadRef } = session;
  const [limit, setLimit] = useState(8);
  const [linkingBusy, setLinkingBusy] = useState(false);
  const linkInFlight = useRef(false);
  const mounted = useRef(false);

  const goalCategoryStarters = goalStarterCategories(pCopy);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Ignore async save completions after leaving the goals tab.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const hasActivity = workspace.activity?.threadId === threadRef.threadId;
  const archived = workspace.chats.some(
    (row) => row.threadId === threadRef.threadId && row.archived,
  );
  const links = hasActivity && tasksSupported ? (workspace.activity?.links ?? []) : [];

  const toggleGoalTask = async (goalId: string, taskId: string, linked: boolean) => {
    if (!tasksSupported || !hasActivity || linkInFlight.current || (linked && archived)) return;
    linkInFlight.current = true;
    setLinkingBusy(true);
    await session
      .save({ action: "goalTask", goalId, taskId, linked })
      .catch(() => false)
      .finally(() => {
        linkInFlight.current = false;
        if (mounted.current) setLinkingBusy(false);
      });
  };

  return (
    <>
      {!workspace.goals.length ? (
        <View className="mb-4 gap-3">
          <Note>{copy.emptyGoals}</Note>
          <Text className="text-xs leading-relaxed text-foreground-secondary">
            {pCopy.goalStartersHint}
          </Text>
          <View className="flex-row flex-wrap gap-2">
            {goalCategoryStarters.map((starter) => (
              <Pressable
                key={starter.id}
                accessibilityRole="button"
                accessibilityLabel={starter.label}
                accessibilityState={{ selected: false }}
                onPress={() => {
                  void Haptics.selectionAsync();
                  edit({ type: "goal", starterId: starter.id });
                }}
                className="min-h-11 items-center justify-center rounded-full border px-3.5 py-2 active:opacity-70"
                style={{
                  backgroundColor: theme.controlFill,
                  borderColor: theme.controlBorder,
                }}
              >
                <Text className="font-t3-medium text-sm text-foreground">{starter.label}</Text>
              </Pressable>
            ))}
          </View>
          <View className="flex-row flex-wrap gap-2">
            <Button label={copy.newGoal} icon="plus" onPress={() => edit({ type: "goal" })} />
            {session.draft ? (
              <Button
                tone="secondary"
                label={pCopy.discussWithAssistant}
                onPress={() => session.draft?.(pCopy.starterDiscussNeutral)}
              />
            ) : null}
          </View>
        </View>
      ) : null}
      <AssistantGoals session={session} tasksSupported={tasksSupported} tasks={tasks} />
      {workspace.goals.length > 0 ? (
        <View className="mt-3 gap-2 border-t border-border-subtle pt-4">
          <Text className="font-t3-medium text-xs text-foreground-muted">
            {pCopy.addAnotherGoal}
          </Text>
          <View className="flex-row flex-wrap gap-1.5">
            {goalCategoryStarters.map((starter) => (
              <Pressable
                key={starter.id}
                accessibilityRole="button"
                accessibilityLabel={starter.label}
                onPress={() => {
                  void Haptics.selectionAsync();
                  edit({ type: "goal", starterId: starter.id });
                }}
                className="min-h-9 items-center justify-center rounded-full border px-3 py-1.5 active:opacity-70"
                style={{
                  backgroundColor: theme.controlFill,
                  borderColor: theme.controlBorder,
                }}
              >
                <Text className="font-t3-medium text-xs text-foreground">{starter.label}</Text>
              </Pressable>
            ))}
          </View>
        </View>
      ) : null}
      {tasksSupported && tasks.length ? (
        <View className="mt-3 border-t border-border-subtle pt-5">
          <Text accessibilityRole="header" className="mb-3 font-t3-semibold text-lg">
            {taskCopy.tasks}
          </Text>
          {tasks.slice(0, limit).map((task) => {
            const linkedGoalIds = new Set(
              links.flatMap((row) => (row.taskId === task.id ? [row.goalId] : [])),
            );
            const selectableGoals =
              hasActivity && !task.originChatId
                ? workspace.goals.filter((goal) => !archived || linkedGoalIds.has(goal.id))
                : [];
            return (
              <View key={task.id} className="flex-row items-center">
                <Pressable
                  accessibilityRole="button"
                  className="min-h-16 min-w-0 flex-1 flex-row items-center gap-4 py-2 active:opacity-60"
                  onPress={() => openSource({ kind: "task", taskId: task.id }, task.title)}
                >
                  <SymbolView
                    name="server.rack"
                    size={23}
                    tintColorClassName="accent-foreground-muted"
                  />
                  <View className="min-w-0 flex-1 gap-1">
                    <Text numberOfLines={2} className="font-t3-medium text-base">
                      {task.title}
                    </Text>
                    <Text className="text-sm text-foreground-secondary">
                      {[
                        task.machineName ?? taskCopy.unknownMachine,
                        pavraTaskStatusLabel(task.status, m),
                        task.updatedAt ? format(task.updatedAt) : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </Text>
                    {task.unreachable ? (
                      <Text className="text-sm text-warning-foreground">
                        {taskCopy.unreachable}
                      </Text>
                    ) : null}
                  </View>
                  <SymbolView
                    name="chevron.right"
                    size={14}
                    tintColorClassName="accent-foreground-muted"
                  />
                </Pressable>
                {selectableGoals.length > 0 ? (
                  <Menu
                    accessibilityLabel={`${activityCopy.link} · ${task.title}`}
                    title={activityCopy.chooseGoal}
                    actions={selectableGoals.map((goal) => ({
                      id: goal.id,
                      title: goal.title,
                      state: linkedGoalIds.has(goal.id) ? "on" : "off",
                    }))}
                    onPressAction={({ nativeEvent: { event } }) => {
                      if (selectableGoals.some((goal) => goal.id === event)) {
                        void toggleGoalTask(event, task.id, !linkedGoalIds.has(event));
                      }
                    }}
                  >
                    <View
                      className={cn(
                        "h-12 w-11 items-center justify-center",
                        linkingBusy && "opacity-40",
                      )}
                    >
                      <SymbolView
                        name="link"
                        size={19}
                        tintColorClassName={
                          linkedGoalIds.size > 0
                            ? "accent-primary-text"
                            : "accent-foreground-secondary"
                        }
                      />
                    </View>
                  </Menu>
                ) : null}
              </View>
            );
          })}
          {hasActivity && workspace.goals.length > 0 ? (
            <Text className="mt-2 text-xs leading-relaxed text-foreground-muted">
              {activityCopy.linkHint}
            </Text>
          ) : null}
          {tasks.length > limit ? (
            <Button tone="text" label={copy.more} onPress={() => setLimit(limit + 12)} />
          ) : null}
        </View>
      ) : null}
    </>
  );
}

function Content({
  session,
  tasks,
  tasksSupported,
  tab,
  saved,
  openMemoryNonce = 0,
  libraryReveal = null,
  onConsumeLibraryReveal,
}: PageProps & {
  readonly tab: "feed" | "ideas" | "library";
  readonly saved: boolean;
}) {
  const copy = pavraWorkspaceCopy(useMessages());
  const rows = useAtomValue(environmentThreadDetails.visibleTurnItemsAtom(session.threadRef));
  const messages = assistantMessages(rows);
  const { files, feed, ideas } = workspaceContent(
    session.threadRef.threadId,
    session.workspace,
    messages,
    tasks,
  );
  const [limit, setLimit] = useState(12);
  const format = useMessageTimeFormatter();
  if (tab === "library")
    return (
      <AssistantLibrarySearch
        session={session}
        messages={messages}
        tasks={tasks}
        clearToken={openMemoryNonce + (libraryReveal?.token ?? 0)}
      >
        <Library
          files={files}
          messages={messages}
          session={session}
          tasks={tasks}
          tasksSupported={tasksSupported}
          openMemoryNonce={openMemoryNonce}
          libraryReveal={libraryReveal}
          onConsumeLibraryReveal={onConsumeLibraryReveal}
        />
      </AssistantLibrarySearch>
    );
  const entries = tab === "ideas" ? ideas : saved ? feed.filter((item) => item.saved) : feed;
  return (
    <>
      {!entries.length ? (
        <Note>{tab === "ideas" || saved ? copy.emptyIdeas : copy.emptyFeed}</Note>
      ) : null}
      {entries.slice(0, limit).map((entry) => (
        <Activity
          key={sourceKey(entry.source)}
          item={entry}
          session={session}
          ideas={tab === "ideas"}
          time={entry.updatedAt ? format(entry.updatedAt) : null}
        />
      ))}
      {entries.length > limit ? (
        <Button tone="text" label={copy.more} onPress={() => setLimit(limit + 12)} />
      ) : null}
    </>
  );
}

type LibrarySegment = "files" | "media" | "results" | "allFiles";

function Library({
  files,
  messages,
  session,
  tasks,
  tasksSupported,
  openMemoryNonce,
  libraryReveal,
  onConsumeLibraryReveal,
}: {
  readonly files: readonly AssistantFile[];
  readonly messages: ReturnType<typeof assistantMessages>;
  readonly session: AssistantSession;
  readonly tasks: readonly PavraTaskSummary[];
  readonly tasksSupported: boolean;
  readonly openMemoryNonce: number;
  readonly libraryReveal: LibraryRevealTarget | null;
  readonly onConsumeLibraryReveal?: ((token: number) => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const pCopy = pavraProactiveCopy(m);
  const tCopy = pavraTrackingCopy(m);
  const theme = usePersonalChatTheme();
  const canRunMemoryCommand = useAtomValue(
    projectEnvironment.pavraMemoryCommand.permissionAtom(session.threadRef.environmentId),
  );
  const hasResults = session.workspace.results?.threadId === session.threadRef.threadId;
  const hasAllFiles =
    session.museSupported === true &&
    session.memorySupported === true &&
    canRunMemoryCommand &&
    session.threadRef.threadId === session.workspace.mainThreadId;
  const revealToken = libraryReveal?.token ?? 0;
  const [segment, setSegment] = useState<LibrarySegment>(() =>
    libraryReveal && hasAllFiles ? "allFiles" : "files",
  );
  const [layoutMode, setLayoutMode] = useState<"list" | "grid">("list");
  const [prevMemoryNonce, setPrevMemoryNonce] = useState(openMemoryNonce);
  const [prevRevealToken, setPrevRevealToken] = useState(revealToken);
  const [limit, setLimit] = useState(24);
  if (prevMemoryNonce !== openMemoryNonce) {
    setPrevMemoryNonce(openMemoryNonce);
    if (openMemoryNonce > 0) setSegment("files");
  }
  if (prevRevealToken !== revealToken) {
    setPrevRevealToken(revealToken);
    if (revealToken > 0 && hasAllFiles) setSegment("allFiles");
  }
  const activeSegment: LibrarySegment =
    (segment === "results" && !hasResults) || (segment === "allFiles" && !hasAllFiles)
      ? "files"
      : segment;
  const segments: readonly LibrarySegment[] = [
    "files",
    "media",
    ...(hasResults ? (["results"] as const) : []),
    ...(hasAllFiles ? (["allFiles"] as const) : []),
  ];
  const segmentLabels: Record<LibrarySegment, string> = {
    files: copy.files,
    media: copy.media,
    results: tCopy.results,
    allFiles: pCopy.libraryAllFiles,
  };
  const isMedia = activeSegment === "media";
  const visible = files.filter((file) => file.media === isMedia);
  return (
    <>
      <View className="mb-4 flex-row items-center gap-2">
        <View
          accessibilityRole="tablist"
          className="flex-1 flex-row rounded-full p-1"
          style={{ backgroundColor: theme.controlFill }}
        >
          {segments.map((value) => {
            const selected = activeSegment === value;
            return (
              <Pressable
                key={value}
                accessibilityRole="tab"
                accessibilityState={{ selected }}
                onPress={() => {
                  void Haptics.selectionAsync();
                  setSegment(value);
                }}
                className="min-h-12 flex-1 items-center justify-center rounded-full px-2 active:opacity-60"
                style={{ backgroundColor: selected ? theme.userBubble : "transparent" }}
              >
                <Text
                  numberOfLines={1}
                  className={cn(
                    segments.length > 2 ? "text-xs" : "text-base",
                    selected ? "font-t3-semibold text-foreground" : "text-foreground-secondary",
                  )}
                >
                  {segmentLabels[value]}
                </Text>
              </Pressable>
            );
          })}
        </View>
        {activeSegment !== "results" && activeSegment !== "allFiles" ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={layoutMode === "list" ? gt`Grid view` : gt`List view`}
            onPress={() => {
              void Haptics.selectionAsync();
              setLayoutMode((current) => (current === "list" ? "grid" : "list"));
            }}
            className="h-12 w-12 items-center justify-center rounded-full border active:opacity-70"
            style={{
              backgroundColor: theme.controlFill,
              borderColor: theme.controlBorder,
            }}
          >
            <SymbolView
              name={layoutMode === "list" ? "square.grid.2x2" : "line.3.horizontal"}
              size={18}
              tintColorClassName="accent-foreground"
            />
          </Pressable>
        ) : null}
      </View>
      {activeSegment === "results" ? (
        <AssistantResults session={session} messages={messages} tasksSupported={tasksSupported} />
      ) : activeSegment === "allFiles" ? (
        <AssistantLibraryBrowser
          session={session}
          revealTarget={libraryReveal}
          onRevealConsumed={onConsumeLibraryReveal}
        />
      ) : (
        <>
          {activeSegment === "files" ? (
            <AssistantMemorySection session={session} expandNonce={openMemoryNonce} />
          ) : null}
          {activeSegment === "files" && session.journalSupported === true ? (
            <AssistantJournalLibrarySections
              session={session}
              tasks={tasks}
              expandNotesNonce={openMemoryNonce}
            />
          ) : null}
          {activeSegment === "files"
            ? session.workspace.spaces.map((space) => (
                <View key={space.id} className="flex-row items-center">
                  <Pressable
                    accessibilityRole="button"
                    className="min-h-16 min-w-0 flex-1 flex-row items-center gap-4 py-2 active:opacity-60"
                    onPress={() => session.openSpace(space.id)}
                  >
                    <SymbolView
                      name="folder"
                      size={25}
                      tintColorClassName="accent-foreground-secondary"
                    />
                    <View className="min-w-0 flex-1">
                      <Text numberOfLines={1} className="font-t3-medium text-base">
                        {space.title}
                      </Text>
                      <Text className="text-sm text-foreground-muted">{copy.spaces}</Text>
                    </View>
                  </Pressable>
                  <IconButton
                    icon="ellipsis"
                    label={copy.editSpace + " · " + space.title}
                    onPress={() => session.edit({ type: "space", space })}
                  />
                </View>
              ))
            : null}
          {layoutMode === "grid" ? (
            <View className="mt-1 flex-row flex-wrap gap-2.5">
              {visible.slice(0, limit).map(({ attachment, source }) => (
                <Pressable
                  key={attachment.id}
                  accessibilityRole="button"
                  accessibilityLabel={attachment.name}
                  className="min-w-[46%] flex-1 gap-2 rounded-2xl border p-3.5 active:opacity-70"
                  style={{
                    backgroundColor: theme.assistantBubble,
                    borderColor: theme.assistantBubbleBorder,
                  }}
                  onPress={() => session.openSource(source, attachment.name)}
                >
                  <SymbolView
                    name={isMedia ? "photo" : "doc.text"}
                    size={26}
                    tintColorClassName="accent-foreground-secondary"
                  />
                  <Text numberOfLines={2} className="font-t3-medium text-sm text-foreground">
                    {attachment.name}
                  </Text>
                  <Text numberOfLines={1} className="text-xs text-foreground-muted">
                    {copy.attach}
                  </Text>
                </Pressable>
              ))}
            </View>
          ) : (
            visible.slice(0, limit).map(({ attachment, source }) => (
              <Pressable
                key={attachment.id}
                accessibilityRole="button"
                className="min-h-16 flex-row items-center gap-4 py-2 active:opacity-60"
                onPress={() => session.openSource(source, attachment.name)}
              >
                <SymbolView
                  name={isMedia ? "photo" : "doc.text"}
                  size={25}
                  tintColorClassName="accent-foreground-secondary"
                />
                <View className="min-w-0 flex-1">
                  <Text numberOfLines={1} className="font-t3-medium text-base">
                    {attachment.name}
                  </Text>
                  <Text className="text-sm text-foreground-muted">{copy.attach}</Text>
                </View>
                <SymbolView
                  name="chevron.right"
                  size={14}
                  tintColorClassName="accent-foreground-muted"
                />
              </Pressable>
            ))
          )}
          {!visible.length ? <Note>{copy.emptyFiles}</Note> : null}
          {visible.length > limit ? (
            <Button label={copy.more} tone="text" onPress={() => setLimit(limit + 24)} />
          ) : null}
        </>
      )}
    </>
  );
}

function Activity({
  item,
  session,
  ideas,
  time,
}: {
  readonly item: AssistantActivity;
  readonly session: AssistantSession;
  readonly ideas: boolean;
  readonly time: string | null;
}) {
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const taskCopy = pavraTaskCopy(m);
  const theme = usePersonalChatTheme();
  const source = item.source;
  const preview = ideas ? ideaPreview(item, copy) : null;
  const label =
    source.kind === "task"
      ? item.task
        ? (item.task.machineName ?? taskCopy.unknownMachine) +
          " · " +
          pavraTaskStatusLabel(item.task.status, m)
        : copy.savedExcerpt
      : source.threadId === session.workspace.mainThreadId
        ? session.workspace.displayName
        : (session.workspace.chats.find((chat) => chat.threadId === source.threadId)?.title ??
          copy.savedExcerpt);
  const open = () => session.openSource(source, item.text);
  const toggle = () => {
    void session.save(saveChange(source, item.text, item.saved));
  };
  return (
    <View className="flex-row items-start gap-3 border-b border-border-subtle pt-4 pb-2">
      <View className="h-10 w-10 items-center justify-center">
        {item.task ? (
          <SymbolView
            name="server.rack"
            size={25}
            tintColorClassName="accent-foreground-secondary"
          />
        ) : ideas ? (
          <IconBulb color={theme.secondary} size={26} />
        ) : (
          <AssistantAvatar size={40} />
        )}
      </View>
      <View className="min-w-0 flex-1">
        <Pressable
          accessibilityRole="button"
          accessibilityHint={copy.source}
          onPress={open}
          className="gap-1.5 active:opacity-60"
        >
          {preview ? (
            <Text className="font-t3-semibold text-lg" numberOfLines={3}>
              {preview.title}
            </Text>
          ) : null}
          <View className="flex-row flex-wrap items-baseline justify-between gap-x-2">
            <Text
              className={cn(
                "min-w-0 shrink",
                ideas ? "text-sm text-foreground-muted" : "font-t3-semibold text-base",
              )}
              numberOfLines={2}
            >
              {label}
            </Text>
            {time ? <Text className="text-xs text-foreground-muted">{time}</Text> : null}
          </View>
          {!preview || preview.detail ? (
            <Text
              className={cn("text-base leading-relaxed", ideas && "text-foreground-secondary")}
              numberOfLines={ideas ? 4 : 6}
            >
              {preview?.detail ?? item.text}
            </Text>
          ) : null}
          {item.task?.unreachable ? (
            <Text className="text-sm text-warning-foreground">{taskCopy.unreachable}</Text>
          ) : null}
        </Pressable>
        <View className="mt-1 flex-row items-center">
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: item.saved }}
            accessibilityLabel={item.saved ? copy.unlike : copy.like}
            onPress={toggle}
            className="h-12 w-12 justify-center active:opacity-60"
          >
            <IconHeart
              color={theme.foreground}
              fill={item.saved ? theme.foreground : "none"}
              size={22}
            />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={copy.discuss}
            onPress={() => session.discuss(item)}
            className="min-h-12 min-w-0 flex-1 flex-row items-center gap-1.5 active:opacity-60"
          >
            <SymbolView name="bubble.left" size={20} tintColorClassName="accent-foreground" />
            <Text numberOfLines={1} className="shrink font-t3-medium text-sm">
              {copy.discuss}
            </Text>
          </Pressable>
          <IconButton
            icon="plus"
            label={copy.newGoal}
            onPress={() => session.edit({ type: "goal", activity: item })}
          />
          <IconButton icon="info.circle" label={copy.source} onPress={open} />
        </View>
      </View>
    </View>
  );
}
