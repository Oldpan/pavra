import { useAtomValue } from "@effect/atom-react";
import IconHeart from "@tabler/icons-react-native/IconHeart";
import IconBulb from "@tabler/icons-react-native/IconBulb";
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
import type { PavraTaskSummary } from "@t3tools/contracts";
import { pavraActivityCopy } from "@t3tools/shared/pavra/activityCopy";
import { pavraTaskCopy, pavraTaskStatusLabel } from "@t3tools/shared/pavra/taskProgressCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useMessages } from "gt-react-native";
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
import { AssistantLibrarySearch } from "./AssistantLibrarySearch";
import { usePersonalChatTheme } from "./PersonalChatTheme";

interface Props {
  readonly session: AssistantSession;
  readonly tab: Exclude<AssistantTab, "chat">;
  readonly tasksSupported: boolean;
}
const noTasks: readonly PavraTaskSummary[] = [];
export function AssistantPages(props: Props) {
  if (props.tasksSupported) return <WithTasks {...props} />;
  return <Pages {...props} tasks={noTasks} />;
}

function WithTasks(props: Props) {
  const { threadRef } = props.session;
  const progress = useAtomValue(projectEnvironment.pavraTasksAtom(threadRef));
  const tasks = progress._tag === "Success" ? progress.value : noTasks;
  return <Pages {...props} tasks={tasks} />;
}

interface PageProps {
  readonly session: AssistantSession;
  readonly tasks: readonly PavraTaskSummary[];
  readonly tasksSupported: boolean;
}
function Pages({ tab, session, tasks, tasksSupported }: PageProps & Pick<Props, "tab">) {
  const copy = pavraWorkspaceCopy(useMessages());
  const [saved, setSaved] = useState(false);
  const format = useMessageTimeFormatter();
  const [showPreferences, setShowPreferences] = useState(false);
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
  const activityCopy = pavraActivityCopy(m);
  const taskCopy = pavraTaskCopy(m);
  const format = useMessageTimeFormatter();
  const { workspace, edit, openSource, threadRef } = session;
  const [limit, setLimit] = useState(8);
  const [linkingBusy, setLinkingBusy] = useState(false);
  const linkInFlight = useRef(false);
  const mounted = useRef(false);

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
        <View className="mb-4">
          <Note>{copy.emptyGoals}</Note>
          <Button label={copy.newGoal} icon="plus" onPress={() => edit({ type: "goal" })} />
        </View>
      ) : null}
      <AssistantGoals session={session} tasksSupported={tasksSupported} tasks={tasks} />
      {tasksSupported && tasks.length ? (
        <View className="mt-3 border-t border-border-subtle pt-5">
          <Text accessibilityRole="header" className="mb-3 font-t3-semibold text-lg">
            {taskCopy.tasks}
          </Text>
          {tasks.slice(0, limit).map((task) => {
            const linkedGoalIds = new Set(
              links.flatMap((row) => (row.taskId === task.id ? [row.goalId] : [])),
            );
            const selectableGoals = hasActivity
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
  tab,
  saved,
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
      <AssistantLibrarySearch session={session} messages={messages} tasks={tasks}>
        <Library files={files} session={session} tasks={tasks} />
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

function Library({
  files,
  session,
  tasks,
}: {
  readonly files: readonly AssistantFile[];
  readonly session: AssistantSession;
  readonly tasks: readonly PavraTaskSummary[];
}) {
  const copy = pavraWorkspaceCopy(useMessages());
  const theme = usePersonalChatTheme();
  const [media, setMedia] = useState(false);
  const [limit, setLimit] = useState(24);
  const visible = files.filter((file) => file.media === media);
  return (
    <>
      <View
        className="mb-4 flex-row rounded-full p-1"
        style={{ backgroundColor: theme.controlFill }}
      >
        {[false, true].map((value) => (
          <Pressable
            key={String(value)}
            accessibilityRole="tab"
            accessibilityState={{ selected: media === value }}
            onPress={() => setMedia(value)}
            className="min-h-12 flex-1 items-center justify-center rounded-full active:opacity-60"
            style={{ backgroundColor: value === media ? theme.userBubble : "transparent" }}
          >
            <Text
              className={cn(
                "text-base",
                value === media ? "font-t3-semibold" : "text-foreground-secondary",
              )}
            >
              {value ? copy.media : copy.files}
            </Text>
          </Pressable>
        ))}
      </View>
      {!media && session.journalSupported === true ? (
        <AssistantJournalLibrarySections session={session} tasks={tasks} />
      ) : null}
      {!media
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
      {visible.slice(0, limit).map(({ attachment, source }) => (
        <Pressable
          key={attachment.id}
          accessibilityRole="button"
          className="min-h-16 flex-row items-center gap-4 py-2 active:opacity-60"
          onPress={() => session.openSource(source, attachment.name)}
        >
          <SymbolView
            name={media ? "photo" : "doc.text"}
            size={25}
            tintColorClassName="accent-foreground-secondary"
          />
          <View className="min-w-0 flex-1">
            <Text numberOfLines={1} className="font-t3-medium text-base">
              {attachment.name}
            </Text>
            <Text className="text-sm text-foreground-muted">{copy.attach}</Text>
          </View>
          <SymbolView name="chevron.right" size={14} tintColorClassName="accent-foreground-muted" />
        </Pressable>
      ))}
      {!visible.length ? <Note>{copy.emptyFiles}</Note> : null}
      {visible.length > limit ? (
        <Button label={copy.more} tone="text" onPress={() => setLimit(limit + 24)} />
      ) : null}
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
