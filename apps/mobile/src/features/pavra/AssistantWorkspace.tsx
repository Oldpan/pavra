import { RegistryContext, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { StackActions, useIsFocused, useNavigation } from "@react-navigation/native";
import IconMessageCircle from "@tabler/icons-react-native/IconMessageCircle";
import IconNews from "@tabler/icons-react-native/IconNews";
import IconBulb from "@tabler/icons-react-native/IconBulb";
import IconCheckbox from "@tabler/icons-react-native/IconCheckbox";
import IconApps from "@tabler/icons-react-native/IconApps";
import { isPavraTaskProgressSupported } from "@t3tools/client-runtime/pavra/taskProgress";
import { visibleReminder, visibleGoalReminder } from "@t3tools/client-runtime/pavra/journal";
import {
  assistantTabs,
  saveWorkspaceChange,
  discussionPrompt,
  workspaceActions,
  workspaceHasChat,
  workspaceMatchesThread,
  type AssistantSession,
  type AssistantTab,
  type WorkspaceEditor,
} from "@t3tools/client-runtime/pavra/workspace";
import {
  MessageId,
  type PavraWorkspaceChange,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { pavraJournalCopy } from "@t3tools/shared/pavra/journalCopy";
import { useMessages } from "gt-react-native";
import { useContext, useState, type ReactNode } from "react";
import { Keyboard, Pressable, View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { useHardwareBack } from "../../lib/backHandler";
import { useNowMinuteMs } from "../../lib/clock";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import type { ThreadDetailScreenProps } from "../threads/ThreadDetailScreen";
import { requestThreadMessageJump } from "../threads/threadMessageJump";
import { linkedThreadStep } from "../../lib/android-workspace-navigation";
import {
  AssistantActionsContext,
  AssistantDraftContext,
  AssistantNameContext,
  AssistantSessionContext,
  useAssistantDraft,
} from "./AssistantActions";
import { AssistantActivitySheet, PlanProposalNotice } from "./AssistantActivity";
import { resolveProposalViewSelection, type ActivitySheetState } from "./AssistantActivity.logic";
import { AssistantDrawer, AssistantEditor } from "./AssistantDrawer";
import { GoalNotice } from "./AssistantGoals";
import { AssistantPages } from "./AssistantPages";
import { PavraTaskSheet } from "./PavraTaskProgressCard";
import { usePersonalChatTheme } from "./PersonalChatTheme";

interface Props {
  readonly screen: ThreadDetailScreenProps;
  readonly header: ReactNode;
  readonly children: ReactNode;
}

export function AssistantWorkspace(props: Props) {
  const allowed = useAtomValue(
    projectEnvironment.pavraUpdateWorkspace.permissionAtom(props.screen.environmentId),
  );
  if (!allowed)
    return (
      <>
        {props.header}
        <ScreenContent surface="canvas">{props.children}</ScreenContent>
      </>
    );
  return (
    <PersonalWorkspace
      key={`${props.screen.environmentId}:${props.screen.selectedThread.id}`}
      {...props}
    />
  );
}

const icons = {
  chat: IconMessageCircle,
  feed: IconNews,
  ideas: IconBulb,
  goals: IconCheckbox,
  library: IconApps,
};

function PersonalWorkspace({ header, children, screen }: Props) {
  const copy = pavraWorkspaceCopy(useMessages());
  const focused = useIsFocused();
  const navigation = useNavigation();
  const keyboard = useKeyboardState((state) => state.isVisible);
  const insets = useSafeAreaInsets();
  const { surface, foreground, timestampColor } = usePersonalChatTheme();
  const { environmentId, selectedThread } = screen;
  const threadId = selectedThread.id;
  const threadRef: ScopedThreadRef = { environmentId, threadId };
  const registry = useContext(RegistryContext);
  const atom = projectEnvironment.pavraWorkspaceAtom(threadRef);
  const state = useAtomValue(atom);
  const retry = useAtomRefresh(atom);
  const update = useAtomCommand(projectEnvironment.pavraUpdateWorkspace, { reportFailure: false });
  const canReadTasks = useAtomValue(
    projectEnvironment.pavraTaskDetails.permissionAtom(environmentId),
  );
  const canUseJournal = useAtomValue(
    projectEnvironment.pavraUpdateJournal.permissionAtom(environmentId),
  );
  const [tab, setTab] = useState<AssistantTab>("chat");
  const [drawer, setDrawer] = useState<{ spaceId: string | null } | null>(null);
  const [editor, edit] = useState<WorkspaceEditor | null>(null);
  const [selectedTask, setSelectedTask] = useState<{
    readonly id: string;
    readonly title?: string;
  } | null>(null);
  const [activitySheet, setActivitySheet] = useState<ActivitySheetState | null>(null);
  const { ref: draft, insert } = useAssistantDraft();
  const workspace =
    state._tag === "Success" && workspaceMatchesThread(state.value, threadId) ? state.value : null;
  const hasActivity = workspace !== null && workspace.activity?.threadId === threadId;
  const tasksSupported =
    canReadTasks &&
    workspace !== null &&
    isPavraTaskProgressSupported({
      threadId,
      serverConfig: screen.serverConfig,
    });
  const [prevTasksSupported, setPrevTasksSupported] = useState(tasksSupported);
  if (prevTasksSupported !== tasksSupported) {
    setPrevTasksSupported(tasksSupported);
    if (!tasksSupported) setSelectedTask(null);
  }
  const [prevHasActivity, setPrevHasActivity] = useState(hasActivity);
  if (prevHasActivity !== hasActivity) {
    setPrevHasActivity(hasActivity);
    if (!hasActivity) setActivitySheet(null);
  }
  const pendingProposals = hasActivity ? (workspace.activity?.proposals ?? []) : [];
  const resolvedActivitySheet =
    hasActivity && activitySheet
      ? resolveProposalViewSelection(pendingProposals, activitySheet)
      : null;
  if (hasActivity && activitySheet !== null && activitySheet !== resolvedActivitySheet) {
    setActivitySheet(resolvedActivitySheet);
  }
  const show = (next: AssistantTab) => {
    if (next !== "chat") Keyboard.dismiss();
    setTab(next);
    setSelectedTask(null);
    setActivitySheet(null);
  };
  useHardwareBack(
    tab !== "chat" && !drawer && !editor && !selectedTask && !resolvedActivitySheet,
    () => {
      show("chat");
      return true;
    },
  );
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
    if (!ok && navigation.isFocused()) Dialog.alert(copy.saveError);
    return ok && navigation.isFocused();
  };
  const openChat = (id: ThreadId) => {
    setDrawer(null);
    edit(null);
    setSelectedTask(null);
    setActivitySheet(null);
    show("chat");
    if (id === threadId) return;
    const target = { environmentId, threadId: id };
    const stack = navigation.getState();
    const step = stack ? linkedThreadStep(stack, target) : "push";
    if (step === "pop") navigation.dispatch(StackActions.pop());
    else if (step === "push") navigation.dispatch(StackActions.push("Thread", target));
  };
  const baseActions = workspace
    ? workspaceActions(
        threadId,
        workspace,
        () => {
          Keyboard.dismiss();
          setActivitySheet(null);
          setDrawer({ spaceId: null });
        },
        () => show("library"),
        save,
        edit,
      )
    : null;
  const actions =
    baseActions && hasActivity
      ? {
          ...baseActions,
          openActivity: () => {
            Keyboard.dismiss();
            setDrawer(null);
            edit(null);
            setSelectedTask(null);
            setActivitySheet({ mode: "status", tab: "activity", proposalId: null });
          },
        }
      : baseActions;
  const session: AssistantSession | null = workspace
    ? {
        threadRef,
        workspace,
        journalSupported: screen.serverConfig?.pavraJournal === true && canUseJournal,
        tasksSupported,
        save,
        openChat,
        edit,
        openSpace: (spaceId) => {
          setActivitySheet(null);
          setDrawer({ spaceId });
        },
        draft(text) {
          setDrawer(null);
          edit(null);
          setSelectedTask(null);
          setActivitySheet(null);
          show("chat");
          if (!insert(text)) Dialog.alert(copy.discuss, copy.draftBusy);
        },
        openSource(source, query) {
          if (source.kind === "task") {
            if (tasksSupported) {
              Keyboard.dismiss();
              setSelectedTask({ id: source.taskId, ...(query ? { title: query } : {}) });
            } else Dialog.alert(copy.unavailable);
            return;
          }
          if (!workspaceHasChat(workspace, source.threadId)) {
            Dialog.alert(copy.unavailable);
            return;
          }
          requestThreadMessageJump(
            scopedThreadKey(environmentId, source.threadId),
            MessageId.make(source.messageId),
          );
          openChat(source.threadId);
        },
        discuss(entry) {
          setDrawer(null);
          edit(null);
          setSelectedTask(null);
          setActivitySheet(null);
          show("chat");
          if (!insert(discussionPrompt(copy, entry, workspace)))
            Dialog.alert(copy.discuss, copy.draftBusy);
        },
      }
    : null;
  const reading = session !== null && tab !== "chat";
  const showTabs = session !== null && (!keyboard || reading);
  const review =
    session &&
    focused &&
    !keyboard &&
    tab === "chat" &&
    hasActivity &&
    pendingProposals.length > 0 ? (
      <PlanProposalNotice
        session={session}
        onOpenProposal={(proposalId) => {
          setDrawer(null);
          edit(null);
          setSelectedTask(null);
          setActivitySheet({ mode: "proposal", proposalId });
        }}
      />
    ) : null;
  const sessionBinding = session ? { session, tasksSupported, review } : null;
  return (
    <AssistantActionsContext value={actions}>
      <AssistantSessionContext value={sessionBinding}>
        {header}
        <View className="flex-1" style={{ backgroundColor: surface }}>
          {session?.journalSupported && focused && !keyboard && tab === "chat" ? (
            <JournalNotice
              session={session}
              onView={(id) => {
                if (!tasksSupported) return;
                Keyboard.dismiss();
                setSelectedTask({ id });
              }}
            />
          ) : null}
          {!session && state._tag !== "Initial" ? (
            <View className="flex-row items-center gap-2 px-4 py-1">
              <Text accessibilityRole="alert" className="flex-1 text-sm text-foreground-secondary">
                {copy.loadError}
              </Text>
              <Button size="compact" label={copy.reload} onPress={retry} />
            </View>
          ) : null}
          <View className="flex-1">
            <View
              className="flex-1"
              pointerEvents={reading ? "none" : "auto"}
              importantForAccessibility={reading ? "no-hide-descendants" : "auto"}
            >
              <AssistantDraftContext value={showTabs ? draft : null}>
                <AssistantNameContext value={actions?.displayName}>{children}</AssistantNameContext>
              </AssistantDraftContext>
            </View>
            {session && tab !== "chat" ? (
              <View
                className="absolute inset-0"
                style={{
                  backgroundColor: surface,
                  paddingLeft: insets.left,
                  paddingRight: insets.right,
                }}
              >
                <AssistantPages
                  key={tab}
                  tab={tab}
                  session={session}
                  tasksSupported={tasksSupported && focused}
                />
              </View>
            ) : null}
          </View>
          {showTabs ? (
            <View
              accessibilityRole="tablist"
              className="w-full max-w-[520px] flex-row items-center self-center"
              style={{
                paddingBottom: Math.max(6, insets.bottom),
                paddingLeft: Math.max(12, insets.left),
                paddingRight: Math.max(12, insets.right),
              }}
            >
              {assistantTabs.map((name) => {
                const Icon = icons[name];
                const selected = tab === name;
                const color = selected ? foreground : timestampColor;
                return (
                  <Pressable
                    key={name}
                    accessibilityRole="tab"
                    accessibilityState={{ selected }}
                    accessibilityLabel={copy[name]}
                    className="min-h-[52px] flex-1 items-center justify-center active:opacity-60"
                    onPress={() => show(name)}
                  >
                    <Icon
                      size={25}
                      color={color}
                      strokeWidth={selected ? 2.45 : 1.9}
                      fill={selected && (name === "chat" || name === "ideas") ? color : "none"}
                    />
                  </Pressable>
                );
              })}
            </View>
          ) : null}
        </View>
        {session && focused && drawer ? (
          <AssistantDrawer
            session={session}
            initialSpaceId={drawer.spaceId}
            visible={!editor && !selectedTask && !resolvedActivitySheet}
            onClose={() => setDrawer(null)}
            onSettings={() => {
              setDrawer(null);
              navigation.navigate("SettingsPersonalAssistant");
            }}
          />
        ) : null}
        {session && focused && editor ? (
          <AssistantEditor editor={editor} session={session} onClose={() => edit(null)} />
        ) : session && focused && selectedTask && tasksSupported ? (
          <WorkspaceTaskSheet
            key={`${environmentId}:${threadId}:${selectedTask.id}`}
            threadRef={threadRef}
            taskId={selectedTask.id}
            fallbackTitle={selectedTask.title}
            onClose={() => setSelectedTask(null)}
          />
        ) : session && focused && resolvedActivitySheet && actions ? (
          <AssistantActivitySheet
            key={`${environmentId}:${threadId}`}
            session={session}
            state={resolvedActivitySheet}
            thread={selectedThread}
            tasksSupported={tasksSupported}
            onChangeState={setActivitySheet}
            onEditIdentity={actions.editIdentity}
            onClose={() => setActivitySheet(null)}
          />
        ) : null}
      </AssistantSessionContext>
    </AssistantActionsContext>
  );
}

function WorkspaceTaskSheet({
  threadRef,
  taskId,
  fallbackTitle,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly taskId: string;
  readonly fallbackTitle?: string;
  readonly onClose: () => void;
}) {
  const progress = useAtomValue(projectEnvironment.pavraTasksAtom(threadRef));
  const task =
    progress._tag === "Success" ? progress.value.find((item) => item.id === taskId) : undefined;
  return (
    <PavraTaskSheet
      key={`${threadRef.environmentId}:${threadRef.threadId}:${taskId}`}
      threadRef={threadRef}
      task={task ?? taskId}
      fallbackTitle={fallbackTitle}
      onClose={onClose}
    />
  );
}

function JournalNotice({
  session,
  onView,
}: {
  readonly session: AssistantSession;
  readonly onView: (id: string) => void;
}) {
  const m = useMessages();
  const labels = pavraJournalCopy(m);
  const navigation = useNavigation();
  const { threadRef, workspace } = session;
  const progress = useAtomValue(projectEnvironment.pavraJournalAtom(threadRef));
  const update = useAtomCommand(projectEnvironment.pavraUpdateJournal, { reportFailure: false });
  const journal =
    progress._tag === "Success" && progress.value.threadId === threadRef.threadId
      ? progress.value
      : null;
  const now = new Date(
    useNowMinuteMs(
      !!journal?.reminders.length || workspace.goals.some((row) => row.followUp?.state === "due"),
    ),
  );
  const [pending, setPending] = useState(false);
  const spaceId = workspace.chats.find(
    (item) => item.threadId === threadRef.threadId && item.pageEditor,
  )?.spaceId;
  const localMinutes = now.getHours() * 60 + now.getMinutes();
  const goal = journal && visibleGoalReminder(workspace, journal, localMinutes);
  const item = !goal && journal && visibleReminder(journal, localMinutes);
  const acknowledge = async () => {
    if (!journal || !item || pending) return;
    setPending(true);
    const result = await update({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        revision: journal.revision,
        change: { action: "acknowledge", itemId: item.id },
      },
    });
    setPending(false);
    if (result._tag !== "Success" && navigation.isFocused())
      Dialog.alert(pavraWorkspaceCopy(m).saveError);
  };
  if (!spaceId && !item && !goal) return null;
  return (
    <View className="flex-row items-center justify-center gap-2 px-4 pb-1">
      {spaceId ? (
        <Button size="compact" label={labels.page} onPress={() => session.openSpace(spaceId)} />
      ) : null}
      {goal ? <GoalNotice key={goal.id} session={session} goal={goal} /> : null}
      {item ? (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityLiveRegion="polite"
            className="min-h-[44px] flex-1 justify-center active:opacity-60"
            onPress={() => {
              if (item.source.kind === "task") onView(item.source.taskId);
            }}
          >
            <Text className="text-sm font-medium text-foreground" numberOfLines={2}>
              {labels.important} · {item.title}
            </Text>
          </Pressable>
          <Button
            size="compact"
            disabled={pending}
            label={labels.acknowledge}
            onPress={() => void acknowledge()}
          />
        </>
      ) : null}
    </View>
  );
}
