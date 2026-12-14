import { useAtomValue } from "@effect/atom-react";
import IconHeart from "@tabler/icons-react-native/IconHeart";
import IconBulb from "@tabler/icons-react-native/IconBulb";
import IconSquare from "@tabler/icons-react-native/IconSquare";
import IconCheckbox from "@tabler/icons-react-native/IconCheckbox";
import {
  assistantMessages,
  ideaPreview,
  workspaceContent,
  sourceKey,
  saveChange,
  toggleGoal,
  type AssistantActivity,
  type AssistantTab,
  type AssistantSession,
  type AssistantFile,
} from "@t3tools/client-runtime/pavra/workspace";
import type { PavraTaskSummary } from "@t3tools/contracts";
import { pavraTaskCopy, pavraTaskStatusLabel } from "@t3tools/shared/pavra/taskProgressCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { Image } from "expo-image";
import { useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { View, ScrollView, Pressable } from "react-native";

import { PAVRA_ASSISTANT_SOURCE } from "../../components/brandAssets";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import { cn } from "../../lib/cn";
import { projectEnvironment } from "../../state/projects";
import { environmentThreadDetails } from "../../state/threads";
import { useMessageTimeFormatter } from "../threads/useMessageTimeFormatter";
import {
  AssistantJournalLibrarySections,
  AssistantJournalPreferencesToggle,
  AssistantJournalStream,
} from "./AssistantJournal";
import { PavraTaskSheet } from "./PavraTaskProgressCard";
import { usePersonalChatTheme } from "./PersonalChatTheme";

interface Props {
  readonly session: AssistantSession;
  readonly tab: Exclude<AssistantTab, "chat">;
  readonly tasksSupported: boolean;
  readonly taskId: string | null;
  readonly onCloseTask: () => void;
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
  const task = tasks.find((item) => item.id === props.taskId);
  const format = useMessageTimeFormatter();
  return (
    <>
      <Pages {...props} tasks={tasks} />
      {props.taskId ? (
        <PavraTaskSheet
          key={`${threadRef.environmentId}:${threadRef.threadId}:${props.taskId}`}
          threadRef={threadRef}
          task={task ?? props.taskId}
          time={task?.updatedAt ? format(task.updatedAt) : null}
          onClose={props.onCloseTask}
        />
      ) : null}
    </>
  );
}

interface PageProps {
  readonly session: AssistantSession;
  readonly tasks: readonly PavraTaskSummary[];
}
function Pages({ tab, session, tasks }: PageProps & Pick<Props, "tab">) {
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
          <Goals session={session} tasks={tasks} />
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
          <Content tab={tab} session={session} tasks={tasks} saved={saved} />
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

function Goals({ session, tasks }: PageProps) {
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const taskCopy = pavraTaskCopy(m);
  const format = useMessageTimeFormatter();
  const { workspace, edit, openSource } = session;
  const theme = usePersonalChatTheme();
  const [limit, setLimit] = useState(8);
  return (
    <>
      {!workspace.goals.length ? (
        <View className="mb-4">
          <Note>{copy.emptyGoals}</Note>
          <Button label={copy.newGoal} icon="plus" onPress={() => edit({ type: "goal" })} />
        </View>
      ) : null}
      {[false, true].map((done) => {
        const goals = workspace.goals.filter((goal) => goal.completed === done);
        if (!goals.length) return null;
        return (
          <View key={String(done)} className="mb-4">
            <View className="mb-2 min-h-11 flex-row items-center gap-2">
              <View
                className={cn(
                  "h-2 w-2 rounded-full",
                  done ? "bg-foreground-muted" : "bg-adaptive-emerald-600-400",
                )}
              />
              <Text
                className={cn(
                  "font-t3-medium text-base",
                  done ? "text-foreground-muted" : "text-adaptive-emerald-600-400",
                )}
              >
                {done ? copy.done : copy.tracking}
              </Text>
              <Text className="text-sm text-foreground-muted">{goals.length}</Text>
            </View>
            {goals.slice(0, limit).map((goal) => {
              const source = goal.source;
              const space = workspace.spaces.find((item) => item.id === goal.spaceId);
              const Check = done ? IconCheckbox : IconSquare;
              return (
                <View key={goal.id} className="mb-3 flex-row items-start">
                  <Pressable
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: done }}
                    accessibilityLabel={goal.title}
                    accessibilityHint={done ? copy.reopen : copy.markDone}
                    className="min-h-12 w-12 pt-2 active:opacity-60"
                    onPress={() => void session.save(toggleGoal(goal))}
                  >
                    <Check color={theme.timestampColor} size={24} />
                  </Pressable>
                  <View className="min-w-0 flex-1">
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => edit({ type: "goal", goal })}
                      className="min-h-12 gap-1 pt-2 active:opacity-60"
                    >
                      <Text
                        className={cn(
                          "font-t3-medium text-base",
                          done && "text-foreground-muted line-through",
                        )}
                      >
                        {goal.title}
                      </Text>
                      {goal.detail ? (
                        <Text
                          numberOfLines={3}
                          className="text-sm leading-relaxed text-foreground-secondary"
                        >
                          {goal.detail}
                        </Text>
                      ) : null}
                      {space ? (
                        <Text numberOfLines={1} className="text-xs text-foreground-muted">
                          {space.title}
                        </Text>
                      ) : null}
                    </Pressable>
                    {source ? (
                      <Pressable
                        accessibilityRole="button"
                        className="min-h-11 justify-center active:opacity-60"
                        onPress={() => openSource(source, goal.detail || goal.title)}
                      >
                        <Text className="text-sm text-primary-text">{copy.source}</Text>
                      </Pressable>
                    ) : null}
                  </View>
                  <IconButton
                    icon="ellipsis"
                    label={copy.editGoal + " · " + goal.title}
                    onPress={() => edit({ type: "goal", goal })}
                  />
                </View>
              );
            })}
            {goals.length > limit ? (
              <Button tone="text" label={copy.more} onPress={() => setLimit(limit + 12)} />
            ) : null}
          </View>
        );
      })}
      {tasks.length ? (
        <View className="mt-3 border-t border-border-subtle pt-5">
          <Text accessibilityRole="header" className="mb-3 font-t3-semibold text-lg">
            {taskCopy.tasks}
          </Text>
          {tasks.slice(0, limit).map((task) => (
            <Pressable
              key={task.id}
              accessibilityRole="button"
              className="min-h-16 flex-row items-center gap-4 py-2 active:opacity-60"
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
                  <Text className="text-sm text-warning-foreground">{taskCopy.unreachable}</Text>
                ) : null}
              </View>
              <SymbolView
                name="chevron.right"
                size={14}
                tintColorClassName="accent-foreground-muted"
              />
            </Pressable>
          ))}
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
  const { files, feed, ideas } = workspaceContent(
    session.threadRef.threadId,
    session.workspace,
    assistantMessages(rows),
    tasks,
  );
  const [limit, setLimit] = useState(12);
  const format = useMessageTimeFormatter();
  if (tab === "library") return <Library files={files} session={session} tasks={tasks} />;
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
          <Image
            source={PAVRA_ASSISTANT_SOURCE}
            accessible={false}
            style={{ width: 38, height: 38 }}
          />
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
