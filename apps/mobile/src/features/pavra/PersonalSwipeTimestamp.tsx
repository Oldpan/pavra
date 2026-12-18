import * as Haptics from "expo-haptics";
import { createContext, useContext, useLayoutEffect, useMemo, type ReactNode } from "react";
import { I18nManager, StyleSheet, View, type ColorValue } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, {
  cancelAnimation,
  ReduceMotion,
  runOnJS,
  type SharedValue,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from "react-native-reanimated";

import { AppText as Text } from "../../components/ui/AppText";
import {
  clampSwipeTimestampDrag,
  SWIPE_TIMESTAMP_GUTTER_WIDTH,
  SWIPE_TIMESTAMP_HAPTIC_THRESHOLD,
  swipeTimestampRevealProgress,
} from "./PersonalSwipeTimestamp.logic";

const PersonalSwipeTimestampContext = createContext<SharedValue<number> | null>(null);

const SPRING_BACK_CONFIG = {
  damping: 24,
  stiffness: 320,
  mass: 0.7,
  reduceMotion: ReduceMotion.System,
} as const;

function triggerSwipeTimestampHaptic() {
  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
}

/**
 * Provides a synchronized leftward-swipe gesture over a chat feed so dragging left
 * smoothly reveals exact per-message clock times on the right edge without fighting
 * vertical scrolling, text selection, or system edge-back navigation.
 */
export function PersonalSwipeTimestampScope(props: {
  readonly enabled: boolean;
  readonly children: ReactNode;
}) {
  if (!props.enabled) {
    return <>{props.children}</>;
  }
  return <PersonalSwipeTimestampActiveScope>{props.children}</PersonalSwipeTimestampActiveScope>;
}

function PersonalSwipeTimestampActiveScope(props: { readonly children: ReactNode }) {
  const isRTL = I18nManager.isRTL;
  const dragX = useSharedValue(0);
  const hapticFired = useSharedValue(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancel Reanimated spring when leaving the personal chat screen.
  useLayoutEffect(
    () => () => {
      cancelAnimation(dragX);
    },
    [dragX],
  );

  const gesture = usePanGesture({
    activeOffsetX: isRTL ? [-9999, 14] : [-14, 9999],
    failOffsetY: [-10, 10],
    onUpdate: (event) => {
      const normalized = isRTL ? -event.translationX : event.translationX;
      const next = clampSwipeTimestampDrag(normalized);
      dragX.set(next);
      if (!hapticFired.value && next <= SWIPE_TIMESTAMP_HAPTIC_THRESHOLD) {
        hapticFired.set(true);
        runOnJS(triggerSwipeTimestampHaptic)();
      }
    },
    onDeactivate: () => {
      hapticFired.set(false);
      dragX.set(withSpring(0, SPRING_BACK_CONFIG));
    },
  });

  const value = useMemo(() => dragX, [dragX]);

  return (
    <PersonalSwipeTimestampContext value={value}>
      <GestureDetector gesture={gesture}>
        <View collapsable={false} style={{ flex: 1 }}>
          {props.children}
        </View>
      </GestureDetector>
    </PersonalSwipeTimestampContext>
  );
}

/**
 * Wraps an individual message row inside `PersonalSwipeTimestampScope`.
 * Shifts the bubble content left in sync with the shared gesture and reveals
 * the message's compact clock timestamp in the right gutter.
 */
export function PersonalSwipeTimestampRow(props: {
  readonly timestampLabel: string;
  readonly timestampColor: ColorValue;
  readonly children: ReactNode;
}) {
  const dragX = useContext(PersonalSwipeTimestampContext);
  if (dragX === null || props.timestampLabel.length === 0) {
    return <>{props.children}</>;
  }
  return (
    <PersonalSwipeTimestampAnimatedRow
      dragX={dragX}
      timestampLabel={props.timestampLabel}
      timestampColor={props.timestampColor}
    >
      {props.children}
    </PersonalSwipeTimestampAnimatedRow>
  );
}

function PersonalSwipeTimestampAnimatedRow(props: {
  readonly dragX: SharedValue<number>;
  readonly timestampLabel: string;
  readonly timestampColor: ColorValue;
  readonly children: ReactNode;
}) {
  const { dragX } = props;
  const isRTL = I18nManager.isRTL;
  const contentStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: isRTL ? -dragX.value : dragX.value }],
  }));
  const timestampStyle = useAnimatedStyle(() => {
    const progress = swipeTimestampRevealProgress(dragX.value);
    const offset = (1 - progress) * 20;
    return {
      opacity: progress,
      transform: [{ translateX: isRTL ? -offset : offset }],
    };
  });

  return (
    <View style={styles.row}>
      <Animated.View style={contentStyle}>{props.children}</Animated.View>
      <Animated.View
        pointerEvents="none"
        style={[styles.gutter, isRTL ? styles.gutterRtl : styles.gutterLtr, timestampStyle]}
      >
        <Text
          numberOfLines={1}
          className="font-t3-medium text-2xs tabular-nums"
          style={{ color: props.timestampColor, textAlign: isRTL ? "left" : "right" }}
        >
          {props.timestampLabel}
        </Text>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    position: "relative",
    overflow: "visible",
  },
  gutter: {
    position: "absolute",
    top: 0,
    bottom: 0,
    width: SWIPE_TIMESTAMP_GUTTER_WIDTH,
    justifyContent: "center",
  },
  gutterLtr: {
    right: 0,
    alignItems: "flex-end",
  },
  gutterRtl: {
    left: 0,
    alignItems: "flex-start",
  },
});
