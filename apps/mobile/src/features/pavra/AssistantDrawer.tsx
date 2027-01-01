import { RegistryContext } from "@effect/atom-react";
import type { MenuAction } from "@react-native-menu/menu";
import {
  applyGoalStarterToDraft,
  goalStarterCategories,
} from "@t3tools/client-runtime/pavra/goalStarters";
import {
  buildStarterDiscussPrompt,
  canScheduleGoal,
  createdChatId,
  editorHeading,
  formChange,
  initialWorkspaceForm,
  partitionedSidebarChats,
  projectChoices,
  validGoalTime,
  workspaceDrawerRows,
  workspaceEditAction,
  workspaceEditConflict,
  type AssistantSession,
  type WorkspaceEditor,
} from "@t3tools/client-runtime/pavra/workspace";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { PAVRA_PREFERENCE_CHARS, type PavraGoalSchedule } from "@t3tools/contracts/pavraWorkspace";
import { pavraJournalCopy } from "@t3tools/shared/pavra/journalCopy";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import * as Haptics from "expo-haptics";
import { useGT, useMessages } from "gt-react-native";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { Keyboard, Modal, Pressable, ScrollView, useWindowDimensions, View } from "react-native";
import {
  GestureDetector,
  GestureHandlerRootView,
  usePanGesture,
} from "react-native-gesture-handler";
import Animated, {
  cancelAnimation,
  Easing,
  ReduceMotion,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { cn } from "../../lib/cn";
import { uuidv4 } from "../../lib/uuid";
import { useProjects } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { projectEnvironment } from "../../state/projects";
import { AssistantSpacePageDrawerSection, AssistantSpacePageSheet } from "./AssistantSpacePage";
import { usePersonalChatTheme } from "./PersonalChatTheme";
import { GoalScheduleEditor } from "./AssistantGoals";
import { useNowMinuteMs } from "../../lib/clock";

type CommonProps = { readonly session: AssistantSession; readonly onClose: () => void };
function Action({
  icon,
  label,
  onPress,
  active = false,
}: {
  readonly icon: AppSymbolName;
  readonly label: string;
  readonly onPress: () => void;
  readonly active?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      className={cn(
        "h-12 w-12 items-center justify-center rounded-full active:opacity-60",
        active && "bg-subtle",
      )}
    >
      <SymbolView
        name={icon}
        size={21}
        tintColorClassName={active ? "accent-foreground" : "accent-foreground-secondary"}
      />
    </Pressable>
  );
}

export function AssistantDrawer({
  session,
  visible,
  initialSpaceId,
  initialPageOpen = false,
  onClose,
  onSettings,
  onShareChat,
}: CommonProps & {
  readonly visible: boolean;
  readonly initialSpaceId: string | null;
  readonly initialPageOpen?: boolean;
  readonly onSettings: () => void;
  readonly onShareChat?: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const pcopy = pavraProactiveCopy(m);
  const registry = useContext(RegistryContext);
  const { workspace, openChat, threadRef } = session;
  const liveDeleteGuardRef = useRef({
    mounted: true,
    museSupported: session.museSupported === true,
    workspace,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep latest capability and workspace state for native destructive confirmation callbacks that outlive the drawer render.
  useEffect(() => {
    liveDeleteGuardRef.current = {
      mounted: true,
      museSupported: session.museSupported === true,
      workspace,
    };
    return () => {
      liveDeleteGuardRef.current = {
        ...liveDeleteGuardRef.current,
        mounted: false,
      };
    };
  }, [session.museSupported, workspace]);
  const theme = usePersonalChatTheme();
  const { width: windowWidth } = useWindowDimensions();
  const drawerWidth = Math.min(400, Math.round(windowWidth * 0.84));
  const [search, setSearch] = useState("");
  const [spaceId, selectSpace] = useState(initialSpaceId);
  const [pageOpen, setPageOpen] = useState(initialPageOpen && initialSpaceId !== null);
  const [showArchived, showArchive] = useState(false);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [limit, setLimit] = useState(24);
  const {
    space,
    spaces,
    chats,
    goals,
    hasArchive,
    archived,
    unreadChatCount,
    unreadOnly: activeUnreadOnly,
    emptySearch,
  } = workspaceDrawerRows(workspace, spaceId, search, showArchived, unreadOnly);
  if (unreadOnly && unreadChatCount === 0) {
    setUnreadOnly(false);
  }
  const inSideChat = threadRef.threadId !== workspace.mainThreadId;
  const edit = (editor: WorkspaceEditor) => {
    Keyboard.dismiss();
    session.edit(editor);
  };
  const changeSpace = (id: string | null) => {
    void Haptics.selectionAsync();
    setSearch("");
    setPageOpen(false);
    selectSpace(id);
    showArchive(false);
    setLimit(24);
  };
  const create = () => edit({ type: "chat", ...(space ? { spaceId: space.id } : {}) });
  const showPage = visible && session.journalSupported === true && space !== undefined && pageOpen;
  const drawerOpen = visible && !showPage;
  const translateX = useSharedValue(-drawerWidth);
  const drawerWidthShared = useSharedValue(drawerWidth);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Sync drawer width shared value for pan-to-close threshold calculations.
  useEffect(() => {
    drawerWidthShared.set(drawerWidth);
  }, [drawerWidth, drawerWidthShared]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Animate drawer slide-in when opened and cancel spring on unmount.
  useEffect(() => {
    if (drawerOpen) {
      translateX.set(-drawerWidthShared.value);
      translateX.set(
        withSpring(0, {
          damping: 26,
          stiffness: 280,
          mass: 0.85,
          reduceMotion: ReduceMotion.System,
        }),
      );
    }
    return () => {
      cancelAnimation(translateX);
    };
  }, [drawerOpen, drawerWidthShared, translateX]);

  const finishClose = useCallback(() => {
    Keyboard.dismiss();
    onClose();
  }, [onClose]);

  const animateClose = useCallback(() => {
    Keyboard.dismiss();
    void Haptics.selectionAsync();
    translateX.set(
      withTiming(
        -drawerWidthShared.value,
        { duration: 190, easing: Easing.out(Easing.cubic), reduceMotion: ReduceMotion.System },
        (finished) => {
          if (finished) runOnJS(finishClose)();
        },
      ),
    );
  }, [drawerWidthShared, finishClose, translateX]);

  const panToClose = usePanGesture({
    activeOffsetX: [-12, 9999],
    failOffsetY: [-14, 14],
    onUpdate: (event) => {
      const clamped = Math.min(0, Math.max(-drawerWidthShared.value, event.translationX));
      translateX.set(clamped);
    },
    onDeactivate: (event) => {
      const w = drawerWidthShared.value;
      const shouldClose =
        !event.canceled && (event.translationX < -w * 0.28 || event.velocityX < -600);
      if (shouldClose) {
        translateX.set(
          withTiming(
            -w,
            { duration: 170, easing: Easing.out(Easing.cubic), reduceMotion: ReduceMotion.System },
            (finished) => {
              if (finished) runOnJS(finishClose)();
            },
          ),
        );
      } else {
        translateX.set(
          withSpring(0, {
            damping: 26,
            stiffness: 280,
            mass: 0.85,
            reduceMotion: ReduceMotion.System,
          }),
        );
      }
    },
  });

  const panelAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: translateX.value }],
  }));

  const backdropAnimatedStyle = useAnimatedStyle(() => {
    const w = drawerWidthShared.value || 1;
    const openProgress = Math.max(0, Math.min(1, 1 + translateX.value / w));
    return {
      opacity: openProgress * 0.5,
    };
  });

  return (
    <>
      <Modal
        visible={drawerOpen}
        animationType="none"
        statusBarTranslucent
        navigationBarTranslucent
        transparent
        onRequestClose={animateClose}
      >
        <GestureHandlerRootView style={{ flex: 1 }}>
          <SafeAreaProvider>
            <View className="flex-1 flex-row">
              <Animated.View
                pointerEvents="none"
                style={[
                  {
                    position: "absolute",
                    top: 0,
                    right: 0,
                    bottom: 0,
                    left: 0,
                    backgroundColor: "#000000",
                  },
                  backdropAnimatedStyle,
                ]}
              />
              <GestureDetector gesture={panToClose}>
                <Animated.View
                  style={[
                    { width: drawerWidth, backgroundColor: theme.surface },
                    panelAnimatedStyle,
                  ]}
                >
                  <SafeAreaView edges={["top", "left", "bottom"]} style={{ flex: 1 }}>
                    <View className="flex-row items-center gap-2 px-4 pt-4 pb-2">
                      <Text
                        accessibilityRole="header"
                        numberOfLines={1}
                        className="min-w-0 flex-1 font-t3-semibold text-2xl"
                      >
                        {space?.title ?? workspace.displayName}
                      </Text>
                      <Action
                        label={space ? copy.editSpace : copy.rename}
                        icon="pencil"
                        onPress={() => edit(space ? { type: "space", space } : { type: "rename" })}
                      />
                    </View>
                    <ScrollView
                      keyboardShouldPersistTaps="handled"
                      keyboardDismissMode="on-drag"
                      style={{ flex: 1 }}
                      contentContainerStyle={{ paddingHorizontal: 10, paddingBottom: 16 }}
                    >
                      {session.openQuickSearch ? (
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={pcopy.searchPavra}
                          className="mb-1 min-h-11 flex-row items-center gap-3 rounded-full border px-3.5 active:opacity-60"
                          style={{
                            backgroundColor: theme.controlFill,
                            borderColor: theme.controlBorder,
                          }}
                          onPress={() => {
                            Keyboard.dismiss();
                            session.openQuickSearch?.();
                          }}
                        >
                          <SymbolView
                            name="magnifyingglass"
                            size={17}
                            tintColorClassName="accent-foreground-secondary"
                          />
                          <Text
                            numberOfLines={1}
                            className="shrink text-sm text-foreground-secondary"
                          >
                            {pcopy.searchPavra}
                          </Text>
                        </Pressable>
                      ) : null}
                      {space ? (
                        <Button
                          tone="text"
                          icon="arrow.left"
                          label={copy.allSpaces}
                          onPress={() => changeSpace(null)}
                        />
                      ) : null}
                      <Pressable
                        accessibilityRole="button"
                        accessibilityState={{
                          selected: !inSideChat,
                        }}
                        className="min-h-12 flex-row items-center gap-3 rounded-full px-3 active:opacity-60"
                        style={{
                          backgroundColor: !inSideChat ? theme.controlFill : "transparent",
                        }}
                        onPress={() => openChat(workspace.mainThreadId)}
                      >
                        <SymbolView
                          name={inSideChat ? "arrow.left" : "bubble.left"}
                          size={21}
                          tintColorClassName="accent-foreground"
                        />
                        <Text numberOfLines={1} className="shrink font-t3-medium text-base">
                          {inSideChat ? pcopy.backToMainChat : copy.main}
                        </Text>
                      </Pressable>
                      {space ? (
                        <>
                          {session.journalSupported === true && !search ? (
                            <AssistantSpacePageDrawerSection
                              session={session}
                              space={space}
                              onOpenPage={() => {
                                Keyboard.dismiss();
                                setPageOpen(true);
                              }}
                            />
                          ) : null}
                          <View className="mt-3 flex-row items-center justify-between pl-3">
                            <Text className="font-t3-medium text-sm text-foreground-muted">
                              {copy.goals}
                            </Text>
                            <Action
                              icon="plus"
                              label={copy.newGoal}
                              onPress={() => edit({ type: "goal", spaceId: space.id })}
                            />
                          </View>
                          {goals.slice(0, limit).map((goal) => (
                            <Pressable
                              key={goal.id}
                              accessibilityRole="button"
                              className="min-h-12 justify-center px-3 active:opacity-60"
                              onPress={() => {
                                if (session.openGoal) {
                                  Keyboard.dismiss();
                                  session.openGoal(goal.id);
                                } else {
                                  edit({ type: "goal", goal });
                                }
                              }}
                            >
                              <Text
                                numberOfLines={2}
                                className={cn(
                                  "text-base",
                                  goal.completed && "text-foreground-muted line-through",
                                )}
                              >
                                {goal.title}
                              </Text>
                            </Pressable>
                          ))}
                        </>
                      ) : (
                        <>
                          <Text className="mt-6 mb-2 px-3 font-t3-medium text-sm text-foreground-muted">
                            {copy.spaces}
                          </Text>
                          {spaces.map((item) => (
                            <View className="flex-row items-center" key={item.id}>
                              <Pressable
                                accessibilityRole="button"
                                onPress={() => changeSpace(item.id)}
                                className="min-h-12 min-w-0 flex-1 flex-row items-center gap-3 px-3 active:opacity-60"
                              >
                                <SymbolView
                                  name="folder"
                                  size={21}
                                  tintColorClassName="accent-foreground-secondary"
                                />
                                <Text numberOfLines={1} className="shrink font-t3-medium text-base">
                                  {item.title}
                                </Text>
                              </Pressable>
                              <Action
                                icon="ellipsis"
                                label={copy.editSpace + " · " + item.title}
                                onPress={() => edit({ type: "space", space: item })}
                              />
                            </View>
                          ))}
                          {!search ? (
                            <Pressable
                              accessibilityRole="button"
                              className="min-h-12 flex-row items-center gap-3 px-3 active:opacity-60"
                              onPress={() => edit({ type: "space" })}
                            >
                              <SymbolView
                                name="plus"
                                size={22}
                                tintColorClassName="accent-foreground-muted"
                              />
                              <Text className="shrink text-base text-foreground-muted">
                                {copy.newSpace}
                              </Text>
                            </Pressable>
                          ) : null}
                        </>
                      )}
                      <View className="mt-3 min-h-14 flex-row items-center justify-between gap-2 border-t border-border-subtle pl-3">
                        <View className="min-w-0 flex-1 flex-row items-center gap-2">
                          <Text className="shrink font-t3-medium text-sm text-foreground-muted">
                            {archived ? copy.archived : copy.sideChats}
                          </Text>
                          {!archived && unreadChatCount > 0 ? (
                            <Pressable
                              accessibilityRole="button"
                              accessibilityState={{ selected: activeUnreadOnly }}
                              hitSlop={10}
                              onPress={() => setUnreadOnly(!activeUnreadOnly)}
                              className="min-h-8 flex-row items-center gap-1 rounded-full border px-2.5 py-1 active:opacity-70"
                              style={{
                                borderColor: activeUnreadOnly
                                  ? theme.foreground
                                  : theme.controlBorder,
                                backgroundColor: activeUnreadOnly
                                  ? theme.controlFill
                                  : "transparent",
                              }}
                            >
                              <View className="h-1.5 w-1.5 rounded-full bg-primary" />
                              <Text className="text-xs font-t3-medium text-foreground">
                                {pcopy.unreadFilter} {unreadChatCount}
                              </Text>
                            </Pressable>
                          ) : null}
                        </View>
                        {hasArchive ? (
                          <Action
                            icon="archivebox"
                            label={archived ? copy.sideChats : copy.archived}
                            active={archived}
                            onPress={() => {
                              setUnreadOnly(false);
                              showArchive(!archived);
                            }}
                          />
                        ) : null}
                      </View>
                      {(() => {
                        const partitioned = archived
                          ? { pinned: [] as typeof chats, active: chats }
                          : partitionedSidebarChats(chats);
                        const pinnedChats = partitioned.pinned;
                        const unpinnedChats = partitioned.active.slice(0, limit);
                        const hasMoreRows =
                          partitioned.active.length > limit || goals.length > limit;
                        const sections =
                          pinnedChats.length > 0
                            ? [
                                { key: "pinned", label: pcopy.pinnedSection, rows: pinnedChats },
                                { key: "recent", label: pcopy.recentsSection, rows: unpinnedChats },
                              ]
                            : [{ key: "all", label: null as string | null, rows: unpinnedChats }];
                        const movePinnedChat = (pinnedIndex: number, delta: -1 | 1) => {
                          if (session.museSupported !== true) return;
                          const target = pinnedChats[pinnedIndex];
                          const nextIndex = pinnedIndex + delta;
                          if (!target || nextIndex < 0 || nextIndex >= pinnedChats.length) return;
                          const remaining = pinnedChats.filter((_, i) => i !== pinnedIndex);
                          const beforeThreadId = remaining[nextIndex]?.threadId ?? null;
                          void session.save({
                            action: "pinChat",
                            targetThreadId: target.threadId,
                            pinned: true,
                            beforeThreadId,
                          });
                        };
                        return (
                          <>
                            {sections.map((section) =>
                              section.rows.length === 0 ? null : (
                                <View key={section.key}>
                                  {section.label ? (
                                    <Text className="mt-2 mb-1 px-3 font-t3-medium text-xs text-foreground-muted">
                                      {section.label}
                                    </Text>
                                  ) : null}
                                  {section.rows.map((chat, rowIndex) => {
                                    const isPinnedRow = section.key === "pinned";
                                    const chatMenuActions: MenuAction[] = [
                                      { id: "edit", title: copy.editChat, image: "pencil" },
                                      ...(session.museSupported === true && !archived
                                        ? [
                                            {
                                              id: "toggle-pin",
                                              title: chat.pinned ? pcopy.unpinChat : pcopy.pinChat,
                                              image: chat.pinned ? "pin.slash" : "pin",
                                            },
                                          ]
                                        : []),
                                      ...(session.museSupported === true &&
                                      isPinnedRow &&
                                      rowIndex > 0
                                        ? [
                                            {
                                              id: "pin-move-up",
                                              title: pcopy.moveUp,
                                              image: "arrow.up",
                                            },
                                          ]
                                        : []),
                                      ...(session.museSupported === true &&
                                      isPinnedRow &&
                                      rowIndex < pinnedChats.length - 1
                                        ? [
                                            {
                                              id: "pin-move-down",
                                              title: pcopy.moveDown,
                                              image: "arrow.down",
                                            },
                                          ]
                                        : []),
                                      ...(onShareChat && !archived
                                        ? [
                                            {
                                              id: "share-family",
                                              title: gt`Share to family topic`,
                                              image: "square.and.arrow.up",
                                            },
                                          ]
                                        : []),
                                      ...(session.museSupported === true && !chat.pageEditor
                                        ? [
                                            {
                                              id: "delete-chat",
                                              title: pcopy.deleteChat,
                                              image: "trash",
                                              attributes: { destructive: true },
                                            },
                                          ]
                                        : []),
                                    ];
                                    return (
                                      <View
                                        key={chat.threadId}
                                        style={{
                                          backgroundColor:
                                            threadRef.threadId === chat.threadId
                                              ? theme.controlFill
                                              : "transparent",
                                        }}
                                        className="flex-row items-center rounded-full"
                                      >
                                        <Pressable
                                          accessibilityRole="button"
                                          accessibilityState={{
                                            selected: threadRef.threadId === chat.threadId,
                                          }}
                                          onPress={() =>
                                            archived
                                              ? edit({ type: "chat", chat })
                                              : openChat(chat.threadId)
                                          }
                                          className="min-h-12 min-w-0 flex-1 flex-row items-center gap-2 px-3 active:opacity-60"
                                        >
                                          {!archived && chat.unread === true ? (
                                            <View className="h-2 w-2 shrink-0 rounded-full bg-primary" />
                                          ) : null}
                                          {!archived && chat.pinned === true ? (
                                            <SymbolView
                                              name="pin"
                                              size={13}
                                              tintColorClassName="accent-foreground-muted"
                                            />
                                          ) : null}
                                          <Text
                                            numberOfLines={1}
                                            className="min-w-0 flex-1 text-base"
                                          >
                                            {chat.title}
                                          </Text>
                                          {!archived && chat.unread === true && chat.unreadCount ? (
                                            <View className="rounded-full bg-primary px-1.5 py-0.5">
                                              <Text className="text-2xs font-t3-semibold text-primary-foreground tabular-nums">
                                                {chat.unreadCount}
                                              </Text>
                                            </View>
                                          ) : null}
                                        </Pressable>
                                        {chatMenuActions.length > 1 ? (
                                          <Menu
                                            accessibilityLabel={copy.editChat + " · " + chat.title}
                                            actions={chatMenuActions}
                                            onPressAction={({ nativeEvent }) => {
                                              if (nativeEvent.event === "share-family") {
                                                onShareChat?.(chat.threadId);
                                              } else if (nativeEvent.event === "toggle-pin") {
                                                void session.save({
                                                  action: "pinChat",
                                                  targetThreadId: chat.threadId,
                                                  pinned: chat.pinned !== true,
                                                });
                                              } else if (nativeEvent.event === "pin-move-up") {
                                                movePinnedChat(rowIndex, -1);
                                              } else if (nativeEvent.event === "pin-move-down") {
                                                movePinnedChat(rowIndex, 1);
                                              } else if (
                                                nativeEvent.event === "delete-chat" &&
                                                !chat.pageEditor
                                              ) {
                                                void Dialog.confirm({
                                                  title: pcopy.deleteChatConfirmTitle,
                                                  message: pcopy.deleteChatConfirmBody,
                                                  confirmText: pcopy.deleteChat,
                                                  cancelText: copy.cancel,
                                                  destructive: true,
                                                  onConfirm: () => {
                                                    if (
                                                      !liveDeleteGuardRef.current.mounted ||
                                                      !liveDeleteGuardRef.current.museSupported
                                                    ) {
                                                      return;
                                                    }
                                                    const presentation = registry
                                                      .get(
                                                        environmentPresentations.presentationsAtom,
                                                      )
                                                      .get(threadRef.environmentId);
                                                    if (
                                                      presentation &&
                                                      presentation.serverConfig?.pavraMuse !== true
                                                    ) {
                                                      return;
                                                    }
                                                    if (
                                                      !registry.get(
                                                        projectEnvironment.pavraUpdateWorkspace.permissionAtom(
                                                          threadRef.environmentId,
                                                        ),
                                                      )
                                                    ) {
                                                      return;
                                                    }
                                                    const wsResult = registry.get(
                                                      projectEnvironment.pavraWorkspaceAtom(
                                                        threadRef,
                                                      ),
                                                    );
                                                    const liveWs =
                                                      wsResult._tag === "Success" &&
                                                      wsResult.value.mainThreadId ===
                                                        liveDeleteGuardRef.current.workspace
                                                          .mainThreadId
                                                        ? wsResult.value
                                                        : liveDeleteGuardRef.current.workspace;
                                                    const liveTarget = liveWs.chats.find(
                                                      (item) => item.threadId === chat.threadId,
                                                    );
                                                    if (!liveTarget || liveTarget.pageEditor) {
                                                      return;
                                                    }
                                                    void session
                                                      .save({
                                                        action: "deleteChat",
                                                        targetThreadId: chat.threadId,
                                                      })
                                                      .then((ok) => {
                                                        if (
                                                          ok &&
                                                          chat.threadId === threadRef.threadId
                                                        ) {
                                                          openChat(liveWs.mainThreadId);
                                                        }
                                                      });
                                                  },
                                                });
                                              } else {
                                                edit({ type: "chat", chat });
                                              }
                                            }}
                                          >
                                            <View className="h-12 w-12 items-center justify-center rounded-full active:opacity-60">
                                              <SymbolView
                                                name="ellipsis"
                                                size={21}
                                                tintColorClassName="accent-foreground-secondary"
                                              />
                                            </View>
                                          </Menu>
                                        ) : (
                                          <Action
                                            icon="ellipsis"
                                            label={copy.editChat + " · " + chat.title}
                                            onPress={() => edit({ type: "chat", chat })}
                                          />
                                        )}
                                      </View>
                                    );
                                  })}
                                </View>
                              ),
                            )}
                            {emptySearch ? (
                              <Text className="p-3 text-foreground-muted">{copy.emptySearch}</Text>
                            ) : null}
                            {hasMoreRows ? (
                              <Button
                                tone="text"
                                label={copy.more}
                                onPress={() => setLimit(limit + 24)}
                              />
                            ) : null}
                          </>
                        );
                      })()}
                    </ScrollView>
                    <View className="flex-row items-center gap-2 px-3 py-3">
                      <Action active icon="gearshape" label={copy.settings} onPress={onSettings} />
                      <AppTextInput
                        accessibilityLabel={copy.search}
                        placeholder={copy.search}
                        value={search}
                        onChangeText={setSearch}
                        className="min-h-12 min-w-0 flex-1 rounded-full border-0 px-4 py-2"
                        style={{ backgroundColor: theme.controlFill }}
                        returnKeyType="search"
                      />
                      <Action
                        active
                        icon="square.and.pencil"
                        label={copy.newChat}
                        onPress={create}
                      />
                    </View>
                  </SafeAreaView>
                </Animated.View>
              </GestureDetector>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={copy.close}
                onPress={animateClose}
                className="flex-1"
              />
            </View>
          </SafeAreaProvider>
        </GestureHandlerRootView>
      </Modal>
      {showPage ? (
        <AssistantSpacePageSheet
          session={session}
          space={space}
          onClose={() => setPageOpen(false)}
        />
      ) : null}
    </>
  );
}

export function AssistantEditor({
  session,
  editor,
  onClose,
}: CommonProps & { readonly editor: WorkspaceEditor }) {
  const messages = useMessages();
  const copy = pavraWorkspaceCopy(messages);
  const jCopy = pavraJournalCopy(messages);
  const pcopy = pavraProactiveCopy(messages);
  const starters = goalStarterCategories(pcopy);
  const { workspace } = session;
  const initialStarter =
    editor.type === "goal" && !editor.goal && editor.starterId
      ? (starters.find((item) => item.id === editor.starterId) ?? null)
      : null;
  const [form, setForm] = useState(() => {
    const base = initialWorkspaceForm(workspace, editor);
    if (initialStarter) {
      return applyGoalStarterToDraft(base, initialStarter, null).nextForm;
    }
    return base;
  });
  const [selectedStarterId, setSelectedStarterId] = useState<string | null>(
    () => initialStarter?.id ?? null,
  );
  const [appliedTemplate, setAppliedTemplate] = useState<{
    readonly title: string;
    readonly detail: string;
  } | null>(() =>
    initialStarter && initialStarter.title
      ? { title: initialStarter.title, detail: initialStarter.detail }
      : null,
  );
  const [schedule, setSchedule] = useState<PavraGoalSchedule | null>(null);
  const canSchedule = editor.type === "goal" && canScheduleGoal(session);
  const invalidTime = !validGoalTime(schedule, useNowMinuteMs(!!schedule));
  const [initialProfile, setInitialProfile] = useState({
    displayName: workspace.displayName,
    preferences: workspace.preferences,
  });
  const conflict = workspaceEditConflict(workspace, editor, initialProfile);
  const [id] = useState(uuidv4);
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState(false);
  const projects = projectChoices(session.threadRef.environmentId, useProjects());
  const isSpace = editor.type === "space";
  const options = isSpace ? projects : workspace.spaces;
  const selected = isSpace ? form.projectId : form.spaceId;
  const empty = isSpace ? copy.noProject : copy.noSpace;
  const label = isSpace ? copy.project : copy.spaces;
  const archive = workspaceEditAction(editor, "archive");
  const remove = workspaceEditAction(editor, "remove");
  const chat = editor.type === "chat" ? editor.chat : null;
  const goal = editor.type === "goal" ? editor.goal : null;
  const parent =
    editor.type === "goal"
      ? (editor.parent ?? workspace.goals.find((row) => row.id === goal?.parentId))
      : null;
  const hasChildren = goal && workspace.goals.some((row) => row.parentId === goal.id);
  const reload = () => {
    if (!conflict || conflict === "missing") return;
    session.edit(conflict);
    setInitialProfile({ displayName: workspace.displayName, preferences: workspace.preferences });
    setForm(initialWorkspaceForm(workspace, conflict));
    setSchedule(null);
    setRemoving(false);
  };
  const submit = async (action: "save" | "archive" | "remove") => {
    if (busy || conflict) return;
    const goalMeta =
      action === "save" &&
      editor.type === "goal" &&
      !goal &&
      session.museSupported === true &&
      selectedStarterId &&
      selectedStarterId !== "custom"
        ? { origin: "user_goal" as const, category: selectedStarterId }
        : undefined;
    const change =
      action === "archive"
        ? archive
        : action === "remove"
          ? remove
          : formChange(editor, form, id, schedule, goalMeta);
    if (!change) return;
    setBusy(true);
    if (await session.save(change)) {
      if (
        action === "save" &&
        session.museSupported === true &&
        ((editor.type === "goal" && !goal) || (editor.type === "space" && !editor.space))
      ) {
        void editor.onSaved?.();
      }
      onClose();
      const created = createdChatId(change);
      if (created) session.openChat(created);
      else if (
        action === "archive" &&
        chat?.threadId === session.threadRef.threadId &&
        !chat.archived
      )
        session.openChat(workspace.mainThreadId);
    } else setBusy(false);
  };
  const showGoalStarters =
    editor.type === "goal" && !goal && !parent && !editor.activity && !removing;
  const activeStarter = starters.find((item) => item.id === selectedStarterId) ?? null;
  return (
    <Sheet title={copy[editorHeading(editor)]} dismissDisabled={busy} onClose={onClose}>
      <SheetScrollView
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        contentContainerStyle={{ paddingHorizontal: 18, paddingTop: 16, gap: 14 }}
      >
        {removing ? (
          <Text className="text-base">
            {isSpace
              ? session.journalSupported === true
                ? jCopy.deleteSpace
                : copy.removeSpace
              : hasChildren
                ? copy.keepChildren
                : copy.removeGoal}
          </Text>
        ) : (
          <>
            {showGoalStarters ? (
              <View className="gap-2 rounded-2xl bg-subtle p-3">
                <Text className="text-xs font-t3-medium text-foreground">
                  {pcopy.goalStartersTitle}
                </Text>
                <View className="flex-row flex-wrap gap-1.5">
                  {starters.map((starter) => (
                    <Button
                      key={starter.id}
                      size="compact"
                      tone={selectedStarterId === starter.id ? "contrast" : "secondary"}
                      selected={selectedStarterId === starter.id}
                      label={starter.label}
                      onPress={() => {
                        setSelectedStarterId(starter.id);
                        const { nextForm, nextTemplate } = applyGoalStarterToDraft(
                          form,
                          starter,
                          appliedTemplate,
                        );
                        setForm(nextForm);
                        setAppliedTemplate(nextTemplate);
                      }}
                    />
                  ))}
                </View>
                {session.draft ? (
                  <Button
                    size="compact"
                    tone="text"
                    label={pcopy.discussWithAssistant}
                    onPress={() => {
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
                      if (session.draft?.(prompt) !== false) onClose();
                    }}
                  />
                ) : null}
              </View>
            ) : null}
            {parent ? (
              <Text className="text-sm text-foreground-secondary">{parent.title}</Text>
            ) : null}
            <AppTextInput
              accessibilityLabel={copy.name}
              placeholder={copy.name}
              value={form.title}
              onChangeText={(title) => setForm({ ...form, title })}
              maxLength={editor.type === "rename" ? 40 : 120}
              editable={!busy}
            />
            {editor.type === "rename" ? (
              <View className="gap-2">
                <Text className="text-sm font-medium">{copy.preferences}</Text>
                <AppTextInput
                  accessibilityLabel={copy.preferences}
                  value={form.detail}
                  multiline
                  maxLength={PAVRA_PREFERENCE_CHARS}
                  textAlignVertical="top"
                  className="min-h-24"
                  onChangeText={(detail) => setForm({ ...form, detail })}
                  editable={!busy}
                />
                <Text className="text-sm text-foreground-secondary">{copy.preferencesHint}</Text>
              </View>
            ) : null}
            {editor.type === "goal" ? (
              <AppTextInput
                accessibilityLabel={copy.detail}
                placeholder={copy.detail}
                value={form.detail}
                multiline
                maxLength={500}
                textAlignVertical="top"
                className="min-h-24"
                onChangeText={(detail) => setForm({ ...form, detail })}
                editable={!busy}
              />
            ) : null}
            {editor.type === "goal" && editor.activity && !form.detail ? (
              <Button
                size="compact"
                label={copy.quote}
                onPress={() => setForm({ ...form, detail: editor.activity?.text ?? "" })}
              />
            ) : null}
            {canSchedule ? (
              <GoalScheduleEditor
                goal={goal ?? null}
                schedule={schedule}
                onChange={setSchedule}
                invalid={invalidTime}
              />
            ) : null}
            {schedule && !canSchedule ? (
              <Text accessibilityRole="alert">{copy.unavailable}</Text>
            ) : null}
            {editor.type !== "rename" && !chat?.pageEditor && !parent ? (
              <View className="gap-2">
                <Text className="text-sm text-foreground-secondary">{label}</Text>
                <Menu
                  accessibilityLabel={label}
                  actions={[
                    { id: "none", title: empty, state: selected === null ? "on" : "off" },
                    ...options.map(({ id, title }) => ({
                      id,
                      title,
                      state: selected === id ? ("on" as const) : ("off" as const),
                    })),
                  ]}
                  onPressAction={({ nativeEvent: { event } }) => {
                    if (isSpace)
                      setForm({
                        ...form,
                        projectId: projects.find((item) => item.id === event)?.id ?? null,
                      });
                    else setForm({ ...form, spaceId: event === "none" ? null : event });
                  }}
                >
                  <View className="min-h-12 flex-row items-center justify-between gap-3 rounded-2xl bg-subtle px-4">
                    <Text numberOfLines={1} className="min-w-0 flex-1 text-base">
                      {selected
                        ? (options.find((item) => item.id === selected)?.title ?? copy.unavailable)
                        : empty}
                    </Text>
                    <SymbolView
                      name="chevron.down"
                      size={14}
                      tintColorClassName="accent-foreground-muted"
                    />
                  </View>
                </Menu>
                {isSpace || editor.type === "goal" || !chat ? (
                  <Text className="text-sm text-foreground-muted">
                    {isSpace
                      ? copy.linkHint
                      : editor.type === "goal"
                        ? copy.hint
                        : copy.newChatHint}
                  </Text>
                ) : null}
              </View>
            ) : null}
          </>
        )}
        {!busy && conflict ? (
          <View className="flex-row items-center gap-2">
            {/* With the keyboard open, a trailing Reload would replace Save under the user's finger. */}
            {conflict !== "missing" ? (
              <Button size="compact" label={copy.reload} onPress={reload} />
            ) : null}
            <Text accessibilityRole="alert" className="flex-1 text-sm text-foreground-secondary">
              {conflict === "missing" ? copy.unavailable : copy.saveError}
            </Text>
          </View>
        ) : null}
        <View className="flex-row flex-wrap justify-end gap-2">
          <Button
            label={copy.cancel}
            disabled={busy}
            onPress={() => (removing ? setRemoving(false) : onClose())}
          />
          <Button
            label={removing ? copy.remove : copy.save}
            tone={removing ? "danger" : "contrast"}
            loading={busy}
            disabled={
              !!conflict ||
              (!removing && (!form.title.trim() || invalidTime || (!!schedule && !canSchedule)))
            }
            onPress={() => void submit(removing ? "remove" : "save")}
          />
        </View>
        {!conflict && chat ? (
          <Button
            fullWidth
            tone="secondary"
            label={chat.archived ? copy.unarchive : copy.archive}
            disabled={busy}
            onPress={() => void submit("archive")}
          />
        ) : null}
        {!conflict && remove && !removing ? (
          <Button
            fullWidth
            tone="danger"
            label={copy.remove}
            disabled={busy}
            onPress={() => setRemoving(true)}
          />
        ) : null}
      </SheetScrollView>
    </Sheet>
  );
}
