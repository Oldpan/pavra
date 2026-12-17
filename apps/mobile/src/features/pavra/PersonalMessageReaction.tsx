import * as Haptics from "expo-haptics";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, View, type ColorValue, type ViewInstance } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { OverlayPortal } from "../../components/ui/OverlayPortal";
import { useHardwareBack } from "../../lib/backHandler";

import { useAssistantActions, useAssistantSession } from "./AssistantActions";
import { usePersonalChatTheme } from "./PersonalChatTheme";
import {
  deriveReactionTrayPlacement,
  nextPersonalReaction,
  PERSONAL_MESSAGE_REACTIONS,
  PERSONAL_REACTION_BUTTON_SIZE,
  PERSONAL_REACTION_TRAY_GAP,
  PERSONAL_REACTION_TRAY_HEIGHT,
  PERSONAL_REACTION_TRAY_PADDING_X,
  PERSONAL_REACTION_TRAY_PADDING_Y,
  PERSONAL_REACTION_TRAY_WIDTH,
} from "./PersonalMessageReaction.logic";

type Rect = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

export function PersonalMessageReactionControl(props: {
  readonly messageId: string;
  readonly text: string;
  readonly align: "left" | "right";
  readonly showTrigger: boolean;
  readonly buttonSize: number;
  readonly iconSize: number;
  readonly iconColor: ColorValue;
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
  const currentReaction = actions.reactionFor(props.messageId);
  const canAddReaction = props.text.trim().length > 0;
  const canShareToFamily =
    assistant?.familyChatSupported === true &&
    assistant.openShareToFamily !== undefined &&
    canAddReaction;
  if (currentReaction === null && (!props.showTrigger || !canAddReaction)) return null;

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
    if (next !== null && !canAddReaction) return;
    void Haptics.selectionAsync();
    close();
    actions.react({
      messageId: props.messageId,
      reaction: next,
    });
  };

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
          trayHeight: PERSONAL_REACTION_TRAY_HEIGHT + (canShareToFamily ? 46 : 0),
        });

  return (
    <>
      <View
        ref={anchorRef}
        collapsable={false}
        style={currentReaction !== null && !props.showTrigger ? { marginTop: 4 } : undefined}
      >
        {currentReaction !== null ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Reactions`}
            accessibilityHint={gt`Add a reaction`}
            accessibilityValue={{ text: currentReaction }}
            hitSlop={6}
            onPress={openPicker}
            onLongPress={openPicker}
            className="flex-row items-center justify-center rounded-full active:opacity-70"
            style={{
              minHeight: 28,
              minWidth: 36,
              paddingHorizontal: 9,
              paddingVertical: 3,
              backgroundColor: personalTheme.reactionPillBg,
              borderWidth: 1,
              borderColor: personalTheme.reactionPillBorder,
            }}
          >
            <Text style={{ fontSize: 14, lineHeight: 18 }}>{currentReaction}</Text>
          </Pressable>
        ) : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Add a reaction`}
            hitSlop={6}
            onPress={openPicker}
            onLongPress={openPicker}
            className="items-center justify-center active:opacity-60"
            style={{ width: props.buttonSize, height: props.buttonSize }}
          >
            <SymbolView
              name="face.smiling"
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
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Close`}
              className="absolute inset-0"
              onPress={close}
            />
            {placement === null ? null : (
              <View
                accessibilityRole="menu"
                accessibilityLabel={gt`Reactions`}
                className="absolute items-center rounded-[22px]"
                style={{
                  left: placement.left,
                  top: placement.top,
                  width: PERSONAL_REACTION_TRAY_WIDTH,
                  paddingHorizontal: PERSONAL_REACTION_TRAY_PADDING_X,
                  paddingVertical: PERSONAL_REACTION_TRAY_PADDING_Y,
                  gap: PERSONAL_REACTION_TRAY_GAP,
                  backgroundColor: personalTheme.reactionTray,
                  borderWidth: 1,
                  borderColor: personalTheme.controlBorder,
                  elevation: 8,
                }}
              >
                <View className="flex-row items-center" style={{ gap: PERSONAL_REACTION_TRAY_GAP }}>
                  {PERSONAL_MESSAGE_REACTIONS.map((emoji) => {
                    const selected = currentReaction === emoji;
                    return (
                      <Pressable
                        key={emoji}
                        accessibilityRole="button"
                        accessibilityLabel={selected ? gt`Remove ${{ emoji }}` : emoji}
                        accessibilityState={{ selected }}
                        onPress={() => selectReaction(emoji)}
                        className="items-center justify-center rounded-full active:opacity-70"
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
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ selected: saved }}
                  onPress={() => {
                    close();
                    actions.toggleSave(props.messageId, props.text);
                  }}
                  className="h-11 w-full items-center justify-center border-t active:opacity-60"
                  style={{ borderColor: personalTheme.controlBorder }}
                >
                  <Text numberOfLines={2} className="text-center text-sm font-medium">
                    {saved ? copy.unlike : copy.saveExcerpt}
                  </Text>
                </Pressable>
                {canShareToFamily ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => {
                      close();
                      assistant.openShareToFamily?.({ initialMessageId: props.messageId });
                    }}
                    className="h-11 w-full items-center justify-center border-t active:opacity-60"
                    style={{ borderColor: personalTheme.controlBorder }}
                  >
                    <Text numberOfLines={2} className="text-center text-sm font-medium">
                      {gt`Share to family topic`}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            )}
          </View>
        </OverlayPortal>
      )}
    </>
  );
}
