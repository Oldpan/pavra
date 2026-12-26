import type { MenuAction } from "@react-native-menu/menu";
import * as Haptics from "expo-haptics";
import { PAVRA } from "@t3tools/shared/pavraIdentity";
import { useGT, useMessages } from "gt-react-native";
import { pavraActivityCopy } from "@t3tools/shared/pavra/activityCopy";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { use, type ReactNode } from "react";
import { Pressable, View, useWindowDimensions } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import Animated, { LinearTransition, ReduceMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import type { AppBarMenu } from "../../components/ui/AppBar.types";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import {
  findAppBarMenuItem,
  menuActionsFromAppBarItems,
} from "../../components/ui/menuActionItems";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { useToolbarLayout } from "../../components/ui/useToolbarLayout";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { InspectorCloseContext } from "../layout/inspector-bar-store";
import { useSidebarToggle } from "../layout/useSidebarToggle";

import { useAssistantActions, useAssistantSession } from "./AssistantActions";
import { useAssistantAttention } from "./useAssistantAttention";
import { AssistantAvatar } from "./AssistantAvatar";
import type { MobilePavraThreadMemoryTarget } from "./assistantTargets.logic";
import { resolveMobileHeaderLayout } from "./personalChatSearch.logic";
import { usePersonalChatTheme } from "./PersonalChatTheme";

export interface PersonalHeaderDevinAction {
  readonly title: string;
  readonly subtitle: string;
  readonly disabled: boolean;
  readonly onPress: () => Promise<void>;
}

export function PersonalAssistantHeader(props: {
  readonly fallbackTitle: string;
  readonly memoryTarget: MobilePavraThreadMemoryTarget | null;
  readonly memoryBusy: boolean;
  readonly onOpenMemory: () => Promise<void>;
  readonly hasThreadCwd: boolean;
  readonly canOpenFiles: boolean;
  readonly filesVisible: boolean;
  readonly onToggleFiles: () => void;
  readonly onBackToList: () => void;
  readonly onReturnToThread?: () => void;
  readonly gitMenu: AppBarMenu | null;
  readonly terminalMenu: AppBarMenu | null;
  readonly openInDevin: PersonalHeaderDevinAction | null;
  readonly fallback: ReactNode;
}) {
  const actions = useAssistantActions();
  const assistant = useAssistantSession();
  const closeInspector = use(InspectorCloseContext);
  const gt = useGT();
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const pcopy = pavraProactiveCopy(m);
  const attention = useAssistantAttention();
  const isSideChat =
    assistant !== null &&
    assistant.session.threadRef.threadId !== assistant.session.workspace.mainThreadId;
  const activityCopy = pavraActivityCopy(m);
  const insets = useSafeAreaInsets();
  const keyboard = useKeyboardState((state) => state.isVisible);
  const { height, width, fontScale } = useWindowDimensions();
  const toolbar = useToolbarLayout();
  const personalTheme = usePersonalChatTheme();
  const { layout } = useAdaptiveWorkspaceLayout();
  const sidebarToggle = useSidebarToggle();
  const { scale } = useAndroidControlSizing();

  if (actions === null || closeInspector !== null) {
    return props.fallback;
  }

  const displayName = actions.displayName.trim() || props.fallbackTitle.trim() || PAVRA.name;
  const circleSize = Math.round((keyboard || height < 640 ? 40 : 48) * scale);
  const slotSize = Math.max(44, circleSize + 4);
  const iconSize = Math.round(19 * scale);
  const compact = keyboard || height < 560 || actions.compactHeader === true;
  const showChatTitle =
    actions.chatTitle &&
    (!compact || (actions.compactHeader === true && width >= 360 && fontScale <= 1.2));
  const badge = attention > 0 && (
    <View
      className="absolute -right-2 -top-1.5 min-h-5 min-w-5 items-center justify-center rounded-full border-2 bg-foreground px-1"
      style={{ borderColor: personalTheme.header }}
    >
      <Text
        className="text-xs font-semibold"
        style={{ color: personalTheme.header }}
        maxFontSizeMultiplier={1.3}
      >
        {attention > 99 ? "99+" : attention}
      </Text>
    </View>
  );
  const brandSize = Math.round((compact ? 32 : width < 360 ? 48 : 60) * scale);

  const developerSubactions: MenuAction[] = [];
  if (props.gitMenu && props.gitMenu.items.length > 0) {
    developerSubactions.push({
      id: "pavra-header-dev-git",
      title: props.gitMenu.title,
      image: typeof props.gitMenu.icon === "string" ? props.gitMenu.icon : undefined,
      subactions: menuActionsFromAppBarItems(props.gitMenu.items),
    });
  }
  if (props.terminalMenu && props.terminalMenu.items.length > 0) {
    developerSubactions.push({
      id: "pavra-header-dev-terminal",
      title: props.terminalMenu.title,
      image: typeof props.terminalMenu.icon === "string" ? props.terminalMenu.icon : undefined,
      subactions: menuActionsFromAppBarItems(props.terminalMenu.items),
    });
  }
  if (props.openInDevin) {
    developerSubactions.push({
      id: "pavra-header-dev-devin",
      title: props.openInDevin.title,
      subtitle: props.openInDevin.subtitle,
      image: "desktopcomputer",
      attributes: props.openInDevin.disabled ? { disabled: true } : undefined,
    });
  }

  const showSearchButton =
    assistant?.showChatSearchButton === true && assistant.onToggleChatSearch !== undefined;
  const headerLayout = resolveMobileHeaderLayout({
    showSearchButton,
    slotSize,
    circleSize,
  });

  const menuActions: MenuAction[] = [];
  if (isSideChat && assistant) {
    menuActions.push({
      id: "pavra-header-back-main",
      title: pcopy.backToMainChat,
      image: "arrow.left",
    });
  }
  if (headerLayout.showSearchInMenu && assistant?.onToggleChatSearch) {
    menuActions.push({
      id: "pavra-header-search-chat",
      title: pcopy.searchChat,
      image: "magnifyingglass",
    });
  }
  if (actions.openQuickSearch) {
    menuActions.push({
      id: "pavra-header-quick-search",
      title: pcopy.searchPavra,
      image: "magnifyingglass",
    });
  }
  if (props.memoryTarget) {
    menuActions.push({
      id: "pavra-header-memory",
      title: gt`Assistant memory`,
      image: "brain",
      attributes: props.memoryBusy ? { disabled: true } : undefined,
    });
  }
  menuActions.push({
    id: "pavra-header-library",
    title: gt`Library`,
    image: "square.grid.2x2",
  });
  if (assistant?.familyChatSupported === true && assistant.openShareToFamily !== undefined) {
    menuActions.push({
      id: "pavra-header-share-family",
      title: gt`Share to family topic`,
      image: "square.and.arrow.up",
    });
  }
  if (props.hasThreadCwd) {
    menuActions.push({
      id: "pavra-header-files",
      title: props.filesVisible ? gt`Close files` : gt`Open files`,
      image: "folder",
      state: props.filesVisible ? "on" : undefined,
      attributes: !props.canOpenFiles ? { disabled: true } : undefined,
    });
  }
  if (props.onReturnToThread) {
    menuActions.push({
      id: "pavra-header-return",
      title: gt`Return to chat`,
      image: "chevron.left",
    });
  }
  if (sidebarToggle) {
    menuActions.push({
      id: "pavra-header-sidebar",
      title: sidebarToggle.accessibilityLabel,
      image: sidebarToggle.icon,
    });
  }
  if (!layout.usesSplitView) {
    menuActions.push({
      id: "pavra-header-back",
      title: gt`Projects` + " · " + gt`Threads`,
      image: "arrow.left",
    });
  }
  if (developerSubactions.length > 0) {
    menuActions.push({
      id: "pavra-header-dev",
      title: gt`Developer tools`,
      image: "wrench.and.screwdriver",
      subactions: developerSubactions,
    });
  }

  const handleMenuAction = (eventId: string) => {
    switch (eventId) {
      case "pavra-header-back-main":
        assistant?.session.openChat(assistant.session.workspace.mainThreadId);
        return;
      case "pavra-header-search-chat":
        assistant?.onToggleChatSearch?.();
        return;
      case "pavra-header-quick-search":
        actions.openQuickSearch?.();
        return;
      case "pavra-header-memory":
        if (!props.memoryBusy) void props.onOpenMemory();
        return;
      case "pavra-header-library":
        actions.openLibrary();
        return;
      case "pavra-header-share-family":
        assistant?.openShareToFamily?.();
        return;
      case "pavra-header-files":
        if (props.canOpenFiles) props.onToggleFiles();
        return;
      case "pavra-header-return":
        props.onReturnToThread?.();
        return;
      case "pavra-header-sidebar":
        sidebarToggle?.onPress();
        return;
      case "pavra-header-back":
        props.onBackToList();
        return;
      case "pavra-header-dev-devin":
        if (props.openInDevin && !props.openInDevin.disabled) void props.openInDevin.onPress();
        return;
    }
    const gitAction = props.gitMenu ? findAppBarMenuItem(props.gitMenu.items, eventId) : undefined;
    if (gitAction && !gitAction.disabled) {
      gitAction.onPress();
      return;
    }
    const terminalAction = props.terminalMenu
      ? findAppBarMenuItem(props.terminalMenu.items, eventId)
      : undefined;
    if (terminalAction && !terminalAction.disabled) {
      terminalAction.onPress();
    }
  };

  return (
    <>
      <NativeStackScreenOptions
        options={{
          headerShown: false,
          title: displayName,
        }}
      />
      <View
        style={{
          backgroundColor: personalTheme.header,
          paddingTop: toolbar.paddingTop + (compact ? 0 : 6),
          paddingBottom: toolbar.paddingBottom + (compact ? 0 : 8),
          paddingLeft: Math.max(14, insets.left),
          paddingRight: Math.max(14, insets.right),
        }}
      >
        <View
          className="flex-row items-center justify-between"
          style={{ minHeight: toolbar.height }}
        >
          <View
            className="flex-row items-center justify-start gap-1"
            style={{
              width: headerLayout.leftWidth,
              height: slotSize,
              alignSelf: compact ? "center" : "flex-start",
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Open menu`}
              hitSlop={4}
              onPress={() => {
                void Haptics.selectionAsync();
                actions.openDrawer();
              }}
              className="items-center justify-center active:scale-95 active:opacity-70"
              style={{ width: slotSize, height: slotSize }}
            >
              <View
                className="items-center justify-center rounded-full"
                style={{
                  width: circleSize,
                  height: circleSize,
                  backgroundColor: personalTheme.controlFill,
                  borderWidth: 1,
                  borderColor: personalTheme.controlBorder,
                }}
              >
                <SymbolView
                  name="line.3.horizontal"
                  size={iconSize}
                  tintColorClassName="accent-foreground"
                  type="monochrome"
                />
              </View>
            </Pressable>
            {showSearchButton && isSideChat && assistant ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={pcopy.backToMainChat}
                hitSlop={4}
                onPress={() => {
                  void Haptics.selectionAsync();
                  assistant.session.openChat(assistant.session.workspace.mainThreadId);
                }}
                className="items-center justify-center active:scale-95 active:opacity-70"
                style={{ width: circleSize, height: circleSize }}
              >
                <View
                  className="items-center justify-center rounded-full"
                  style={{
                    width: circleSize,
                    height: circleSize,
                    backgroundColor: personalTheme.controlFill,
                    borderWidth: 1,
                    borderColor: personalTheme.controlBorder,
                  }}
                >
                  <SymbolView
                    name="arrow.left"
                    size={Math.max(15, iconSize - 2)}
                    tintColorClassName="accent-foreground"
                    type="monochrome"
                  />
                </View>
              </Pressable>
            ) : null}
          </View>

          <Animated.View
            layout={LinearTransition.duration(200).reduceMotion(ReduceMotion.System)}
            className="min-w-0 flex-1 items-center justify-center px-2"
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                actions.chatTitle ? displayName + " · " + actions.chatTitle : displayName
              }
              accessibilityValue={
                attention ? { text: gt`Needs review (${{ count: attention }})` } : undefined
              }
              accessibilityHint={
                actions.openActivity
                  ? activityCopy.status
                  : actions.chatTitle
                    ? copy.editChat
                    : copy.rename
              }
              hitSlop={4}
              onPress={() => {
                void Haptics.selectionAsync();
                (actions.openActivity ?? actions.editIdentity)();
              }}
              className="max-w-full items-center justify-center active:scale-95 active:opacity-75"
              style={{
                minHeight: slotSize,
                flexDirection: compact ? "row" : "column",
                gap: compact ? 6 : 0,
              }}
            >
              <Animated.View
                layout={LinearTransition.duration(200).reduceMotion(ReduceMotion.System)}
              >
                <AssistantAvatar size={brandSize} />
                {!compact && badge}
              </Animated.View>
              <Animated.View
                layout={LinearTransition.duration(200).reduceMotion(ReduceMotion.System)}
                className="max-w-full shrink flex-row items-center justify-center rounded-full px-3"
                style={{
                  backgroundColor: personalTheme.controlFill,
                  marginTop: compact ? 0 : -2,
                  paddingEnd: compact && attention > 0 ? 16 : 12,
                  paddingTop: 4,
                  paddingBottom: 4,
                }}
              >
                <Text
                  numberOfLines={1}
                  textRole="footnote"
                  className="font-t3-semibold text-foreground"
                  style={showChatTitle ? { maxWidth: "55%", flexShrink: 0 } : { flexShrink: 1 }}
                >
                  {displayName}
                </Text>
                {showChatTitle ? (
                  <Text
                    numberOfLines={1}
                    textRole="footnote"
                    className="shrink text-foreground-secondary"
                  >
                    {" · " + actions.chatTitle}
                  </Text>
                ) : null}
                {compact && badge}
              </Animated.View>
            </Pressable>
          </Animated.View>

          <View
            className="flex-row items-center justify-end gap-1"
            style={{
              width: headerLayout.rightWidth,
              height: slotSize,
              alignSelf: compact ? "center" : "flex-start",
            }}
          >
            {showSearchButton && assistant?.onToggleChatSearch ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={pcopy.searchChat}
                hitSlop={4}
                onPress={() => {
                  void Haptics.selectionAsync();
                  assistant.onToggleChatSearch?.();
                }}
                className="items-center justify-center active:scale-95 active:opacity-70"
                style={{ width: circleSize, height: circleSize }}
              >
                <View
                  className="items-center justify-center rounded-full"
                  style={{
                    width: circleSize,
                    height: circleSize,
                    backgroundColor: assistant.chatSearchOpen
                      ? personalTheme.foreground
                      : personalTheme.controlFill,
                    borderWidth: 1,
                    borderColor: personalTheme.controlBorder,
                  }}
                >
                  <SymbolView
                    name="magnifyingglass"
                    size={Math.max(15, iconSize - 2)}
                    tintColor={
                      assistant.chatSearchOpen ? personalTheme.surface : personalTheme.foreground
                    }
                    type="monochrome"
                  />
                </View>
              </Pressable>
            ) : null}
            <Menu
              accessibilityLabel={gt`More actions`}
              actions={menuActions}
              className="active:opacity-70"
              onPressAction={({ nativeEvent }) => handleMenuAction(nativeEvent.event)}
            >
              <View
                className="items-center justify-center"
                style={{ width: slotSize, height: slotSize }}
              >
                <View
                  className="items-center justify-center rounded-full"
                  style={{
                    width: circleSize,
                    height: circleSize,
                    backgroundColor: personalTheme.controlFill,
                    borderWidth: 1,
                    borderColor: personalTheme.controlBorder,
                  }}
                >
                  <SymbolView
                    name="ellipsis"
                    size={iconSize}
                    tintColorClassName="accent-foreground"
                    type="monochrome"
                  />
                </View>
              </View>
            </Menu>
          </View>
        </View>
      </View>
    </>
  );
}
