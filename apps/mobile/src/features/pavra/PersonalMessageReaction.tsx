import * as Haptics from "expo-haptics";
import { clipped } from "@t3tools/client-runtime/pavra/workspace";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useGT, useMessages } from "gt-react-native";
import { useCallback, useRef, useState } from "react";
import { Pressable, Share, View, type ColorValue, type ViewInstance } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import Animated, {
  FadeIn,
  FadeInUp,
  FadeOutDown,
  ReduceMotion,
  ZoomIn,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { OverlayPortal } from "../../components/ui/OverlayPortal";
import { useHardwareBack } from "../../lib/backHandler";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";

import { useAssistantActions, useAssistantSession } from "./AssistantActions";
import { usePersonalChatTheme } from "./PersonalChatTheme";
import {
  deriveReactionTrayPlacement,
  nextPersonalReaction,
  PERSONAL_MESSAGE_REACTIONS,
  PERSONAL_REACTION_BUTTON_SIZE,
  PERSONAL_REACTION_TRAY_GAP,
  PERSONAL_REACTION_TRAY_PADDING_X,
  PERSONAL_REACTION_TRAY_PADDING_Y,
  PERSONAL_REACTION_TRAY_WIDTH,
} from "./PersonalMessageReaction.logic";
import { PersonalReactionBurst } from "./PersonalReactionBurst";

type Rect = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

const PILL_ENTERING = ZoomIn.duration(120).reduceMotion(ReduceMotion.System);
const EMOJI_ENTERING = FadeInUp.duration(100).reduceMotion(ReduceMotion.System);
const EMOJI_EXITING = FadeOutDown.duration(100).reduceMotion(ReduceMotion.System);
const TRAY_ENTERING = ZoomIn.duration(130).reduceMotion(ReduceMotion.System);
const BACKDROP_ENTERING = FadeIn.duration(120).reduceMotion(ReduceMotion.System);

const TRAY_HEADER_HEIGHT = 28;
const TRAY_ACTION_ROW_HEIGHT = 44;
const RECENT_BURST_TTL_MS = 1_500;
const recentReactionBursts = new Map<string, number>();

function recordRecentReactionBurst(messageId: string) {
  recentReactionBursts.set(messageId, Date.now());
}

function consumeRecentReactionBurst(messageId: string): boolean {
  const stampedAt = recentReactionBursts.get(messageId);
  if (stampedAt === undefined) return false;
  recentReactionBursts.delete(messageId);
  return Date.now() - stampedAt <= RECENT_BURST_TTL_MS;
}

interface TrayActionItem {
  readonly id: string;
  readonly label: string;
  readonly icon: AppSymbolName;
  readonly selected?: boolean;
  readonly onPress: () => void;
}

export function PersonalMessageReactionControl(props: {
  readonly messageId: string;
  readonly text: string;
  readonly align: "left" | "right";
  readonly showTrigger: boolean;
  readonly buttonSize: number;
  readonly iconSize: number;
  readonly iconColor: ColorValue;
  /** Exact formatted message timestamp displayed at the top of the floating menu. */
  readonly timestampLabel?: string;
  /** Render the active reaction pill overlapping the bottom corner of the bubble. */
  readonly overlapPill?: boolean;
  /** Render only the trigger button (when the active reaction pill is rendered separately on the bubble). */
  readonly triggerOnly?: boolean;
  /** Trigger icon style: smiley for reaction bar, ellipsis for compact message menu button. */
  readonly triggerIcon?: "face.smiling" | "ellipsis";
  /** Whether reactions, save excerpt, and share-to-family are allowed for this message. */
  readonly canReact?: boolean;
  /** Optional custom copy handler (e.g. composer context clipboard). */
  readonly onCopy?: () => void;
  /** Whether to include a Share action in the floating menu. */
  readonly allowShare?: boolean;
  /** Optional edit handler for unacknowledged pending messages. */
  readonly onEditPending?: () => void;
}) {
  const actions = useAssistantActions();
  const assistant = useAssistantSession();
  const gt = useGT();
  const copy = pavraWorkspaceCopy(useMessages());
  const personalTheme = usePersonalChatTheme();
  const insets = useSafeAreaInsets();
  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  const keyboardHeight = useKeyboardState((state) => state.height);
  const anchorRef = useRef<ViewInstance>(null);
  const overlayRef = useRef<ViewInstance>(null);
  const [anchor, setAnchor] = useState<Rect | null>(null);
  const [overlay, setOverlay] = useState<Rect | null>(null);

  const currentReaction = actions?.reactionFor(props.messageId) ?? null;
  const [burstKey, setBurstKey] = useState<number | null>(() =>
    currentReaction !== null &&
    props.triggerOnly !== true &&
    consumeRecentReactionBurst(props.messageId)
      ? 1
      : null,
  );

  const clearBurst = useCallback(() => {
    setBurstKey(null);
  }, []);

  const close = () => {
    setAnchor(null);
    setOverlay(null);
  };

  useHardwareBack(anchor !== null, () => {
    close();
    return true;
  });

  if (actions === null) return null;

  const saved = actions.isSaved(props.messageId);
  const trimmedText = props.text.trim();
  const hasText = trimmedText.length > 0;
  const canReactAllowed = props.canReact !== false && hasText;
  const canShareToFamily =
    assistant?.familyChatSupported === true &&
    assistant.openShareToFamily !== undefined &&
    canReactAllowed;
  const showActivePill = canReactAllowed && currentReaction !== null && props.triggerOnly !== true;
  const showMenuTrigger =
    props.showTrigger &&
    (props.triggerOnly === true || currentReaction === null || !canReactAllowed) &&
    (hasText || props.onEditPending !== undefined);

  if (!showActivePill && !showMenuTrigger) return null;

  const openPicker = () => {
    void Haptics.selectionAsync();
    anchorRef.current?.measureInWindow((x, y, width, height) => {
      setAnchor({ x, y, width, height });
    });
  };

  const measureOverlay = () => {
    overlayRef.current?.measureInWindow((x, y, width, height) => {
      setOverlay({ x, y, width, height });
    });
  };

  const selectReaction = (emoji: string) => {
    const next = nextPersonalReaction(currentReaction, emoji);
    if (next !== null && !canReactAllowed) return;
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    if (next !== null) {
      if (showActivePill) {
        setBurstKey((value) => (value ?? 0) + 1);
      } else {
        recordRecentReactionBurst(props.messageId);
      }
    }
    close();
    actions.react({
      messageId: props.messageId,
      reaction: next,
    });
  };

  const trayActions: TrayActionItem[] = [];
  if (hasText) {
    trayActions.push({
      id: "copy",
      label: gt`Copy`,
      icon: "doc.on.doc",
      onPress: () => {
        close();
        if (props.onCopy) {
          props.onCopy();
        } else {
          void copyTextWithHaptic(props.text);
        }
      },
    });
  }
  if (hasText && assistant?.session.draft !== undefined) {
    trayActions.push({
      id: "reply",
      label: gt`Quote reply`,
      icon: "quote.bubble",
      onPress: () => {
        close();
        const excerpt = clipped(trimmedText, 180).replaceAll("\n", "\n> ");
        assistant.session.draft?.(`> ${excerpt}\n\n`);
      },
    });
  }
  if (canReactAllowed) {
    trayActions.push({
      id: "save",
      label: saved ? copy.unlike : copy.saveExcerpt,
      icon: saved ? "star.fill" : "star",
      selected: saved,
      onPress: () => {
        close();
        actions.toggleSave(props.messageId, props.text);
      },
    });
  }
  if (hasText && props.allowShare) {
    trayActions.push({
      id: "share",
      label: gt`Share`,
      icon: "square.and.arrow.up",
      onPress: () => {
        close();
        void Share.share({ message: props.text }).catch((cause: unknown) =>
          console.error("Failed to share response.", cause),
        );
      },
    });
  }
  if (canShareToFamily) {
    trayActions.push({
      id: "share-family",
      label: gt`Share to family topic`,
      icon: "person.2",
      onPress: () => {
        close();
        assistant.openShareToFamily?.({ initialMessageId: props.messageId });
      },
    });
  }
  if (props.onEditPending !== undefined) {
    trayActions.push({
      id: "edit-pending",
      label: gt`Edit message`,
      icon: "pencil",
      onPress: () => {
        close();
        props.onEditPending?.();
      },
    });
  }

  const hasTimestampHeader = Boolean(
    props.timestampLabel && props.timestampLabel.trim().length > 0,
  );
  const computedTrayHeight =
    PERSONAL_REACTION_TRAY_PADDING_Y * 2 +
    (hasTimestampHeader ? TRAY_HEADER_HEIGHT : 0) +
    (canReactAllowed ? PERSONAL_REACTION_BUTTON_SIZE + PERSONAL_REACTION_TRAY_GAP : 0) +
    trayActions.length * TRAY_ACTION_ROW_HEIGHT;

  const placement =
    anchor === null || overlay === null
      ? null
      : deriveReactionTrayPlacement({
          anchorX: anchor.x - overlay.x,
          anchorY: anchor.y - overlay.y,
          anchorWidth: anchor.width,
          anchorHeight: anchor.height,
          overlayWidth: overlay.width,
          overlayHeight: overlay.height,
          topInset: insets.top,
          bottomInset: keyboardVisible ? keyboardHeight : insets.bottom,
          align: props.align,
          trayHeight: computedTrayHeight,
        });

  const overlapStyle =
    showActivePill && props.overlapPill
      ? {
          marginTop: -11,
          marginLeft: props.align === "left" ? 12 : 0,
          marginRight: props.align === "right" ? 12 : 0,
          zIndex: 2,
          alignSelf: props.align === "right" ? ("flex-end" as const) : ("flex-start" as const),
        }
      : showActivePill && !props.showTrigger
        ? { marginTop: 4 }
        : undefined;

  return (
    <>
      <View ref={anchorRef} collapsable={false} style={overlapStyle}>
        {showActivePill ? (
          <Animated.View entering={PILL_ENTERING} style={{ position: "relative" }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Reactions`}
              accessibilityHint={gt`Open message actions`}
              accessibilityValue={{ text: currentReaction }}
              hitSlop={6}
              onPress={openPicker}
              onLongPress={openPicker}
              className="flex-row items-center justify-center rounded-full active:opacity-75"
              style={{
                height: 28,
                minWidth: 38,
                paddingHorizontal: 9,
                backgroundColor: personalTheme.reactionPillBg,
                borderWidth: props.overlapPill ? 2 : 1,
                borderColor: props.overlapPill
                  ? personalTheme.surface
                  : personalTheme.reactionPillBorder,
                shadowColor: "#000000",
                shadowOpacity: personalTheme.isDark ? 0.3 : 0.1,
                shadowRadius: 4,
                shadowOffset: { width: 0, height: 1 },
                elevation: 2,
              }}
            >
              <Animated.View
                key={currentReaction}
                entering={EMOJI_ENTERING}
                exiting={EMOJI_EXITING}
              >
                <Text style={{ fontSize: 14, lineHeight: 18 }}>{currentReaction}</Text>
              </Animated.View>
            </Pressable>
            {burstKey !== null ? (
              <PersonalReactionBurst key={burstKey} onComplete={clearBurst} />
            ) : null}
          </Animated.View>
        ) : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              props.triggerIcon === "ellipsis" ? gt`Message actions` : gt`Add a reaction`
            }
            hitSlop={8}
            onPress={openPicker}
            onLongPress={openPicker}
            className="items-center justify-center rounded-full active:opacity-60"
            style={{
              width: props.buttonSize,
              height: props.buttonSize,
              opacity: props.triggerIcon === "ellipsis" ? 0.6 : 1,
            }}
          >
            <SymbolView
              name={props.triggerIcon ?? "face.smiling"}
              size={props.iconSize}
              tintColor={props.iconColor}
              type="monochrome"
            />
          </Pressable>
        )}
      </View>
      {anchor === null ? null : (
        <OverlayPortal>
          <View
            ref={overlayRef}
            collapsable={false}
            className="absolute inset-0"
            onLayout={measureOverlay}
          >
            <Animated.View entering={BACKDROP_ENTERING} className="absolute inset-0">
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Close`}
                className="flex-1"
                style={{
                  backgroundColor: personalTheme.isDark
                    ? "rgba(0, 0, 0, 0.34)"
                    : "rgba(0, 0, 0, 0.14)",
                }}
                onPress={close}
              />
            </Animated.View>
            {placement === null ? null : (
              <Animated.View
                entering={TRAY_ENTERING}
                accessibilityRole="menu"
                accessibilityLabel={gt`Message actions`}
                className="absolute items-center rounded-[22px]"
                style={{
                  left: placement.left,
                  top: placement.top,
                  width: PERSONAL_REACTION_TRAY_WIDTH,
                  paddingHorizontal: PERSONAL_REACTION_TRAY_PADDING_X,
                  paddingVertical: PERSONAL_REACTION_TRAY_PADDING_Y,
                  backgroundColor: personalTheme.reactionTray,
                  borderWidth: 1,
                  borderColor: personalTheme.controlBorder,
                  shadowColor: "#000000",
                  shadowOpacity: personalTheme.isDark ? 0.45 : 0.16,
                  shadowRadius: 16,
                  shadowOffset: { width: 0, height: 6 },
                  elevation: 10,
                }}
              >
                {hasTimestampHeader ? (
                  <View
                    className="w-full items-center justify-center"
                    style={{ height: TRAY_HEADER_HEIGHT }}
                  >
                    <Text
                      numberOfLines={1}
                      className="font-t3-medium text-2xs tabular-nums"
                      style={{ color: personalTheme.timestampColor }}
                    >
                      {props.timestampLabel}
                    </Text>
                  </View>
                ) : null}
                {canReactAllowed ? (
                  <View
                    className="flex-row items-center"
                    style={{
                      gap: PERSONAL_REACTION_TRAY_GAP,
                      marginBottom: trayActions.length > 0 ? PERSONAL_REACTION_TRAY_GAP : 0,
                    }}
                  >
                    {PERSONAL_MESSAGE_REACTIONS.map((emoji) => {
                      const selected = currentReaction === emoji;
                      return (
                        <Pressable
                          key={emoji}
                          accessibilityRole="button"
                          accessibilityLabel={selected ? gt`Remove ${{ emoji }}` : emoji}
                          accessibilityState={{ selected }}
                          onPress={() => selectReaction(emoji)}
                          className="items-center justify-center rounded-full active:scale-90"
                          style={{
                            width: PERSONAL_REACTION_BUTTON_SIZE,
                            height: PERSONAL_REACTION_BUTTON_SIZE,
                            backgroundColor: selected
                              ? personalTheme.reactionActiveBg
                              : "transparent",
                            borderWidth: selected ? 1 : 0,
                            borderColor: selected
                              ? personalTheme.reactionActiveBorder
                              : "transparent",
                          }}
                        >
                          <Text style={{ fontSize: 22, lineHeight: 26 }}>{emoji}</Text>
                        </Pressable>
                      );
                    })}
                  </View>
                ) : null}
                {trayActions.map((action) => (
                  <Pressable
                    key={action.id}
                    accessibilityRole="button"
                    accessibilityState={
                      action.selected !== undefined ? { selected: action.selected } : undefined
                    }
                    onPress={action.onPress}
                    className="w-full flex-row items-center justify-between border-t px-3 active:opacity-60"
                    style={{
                      height: TRAY_ACTION_ROW_HEIGHT,
                      borderColor: personalTheme.controlBorder,
                    }}
                  >
                    <Text
                      numberOfLines={1}
                      className="shrink text-sm font-medium"
                      style={{ color: personalTheme.foreground }}
                    >
                      {action.label}
                    </Text>
                    <SymbolView
                      name={action.icon}
                      size={16}
                      tintColor={personalTheme.secondary}
                      type="monochrome"
                    />
                  </Pressable>
                ))}
              </Animated.View>
            )}
          </View>
        </OverlayPortal>
      )}
    </>
  );
}
