import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  FadeIn,
  FadeOut,
  ReduceMotion,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withDelay,
  withRepeat,
  withSequence,
  withTiming,
} from "react-native-reanimated";

import { usePersonalChatTheme } from "./PersonalChatTheme";

const TYPING_SHOW_DELAY_MS = 180;
const DOT_PULSE_MS = 460;
const DOT_STAGGER_MS = 160;

function BreathingDot(props: {
  readonly index: number;
  readonly color: string;
  readonly reducedMotion: boolean;
}) {
  const { index, color, reducedMotion } = props;
  const phase = useSharedValue(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Drives compositor-only breathing dots while the assistant is actively thinking; cancelled immediately on unmount.
  useEffect(() => {
    if (reducedMotion) {
      phase.set(0);
      return;
    }
    phase.set(
      withDelay(
        index * DOT_STAGGER_MS,
        withRepeat(
          withSequence(
            withTiming(1, {
              duration: DOT_PULSE_MS,
              easing: Easing.inOut(Easing.ease),
              reduceMotion: ReduceMotion.System,
            }),
            withTiming(0, {
              duration: DOT_PULSE_MS,
              easing: Easing.inOut(Easing.ease),
              reduceMotion: ReduceMotion.System,
            }),
          ),
          -1,
          false,
        ),
      ),
    );
    return () => {
      cancelAnimation(phase);
    };
  }, [index, phase, reducedMotion]);

  const animatedStyle = useAnimatedStyle(() => {
    if (reducedMotion) {
      return { opacity: index === 1 ? 0.72 : 0.44 };
    }
    return {
      opacity: 0.32 + phase.value * 0.62,
      transform: [{ translateY: -phase.value * 2.5 }],
    };
  });

  return <Animated.View style={[styles.dot, { backgroundColor: color }, animatedStyle]} />;
}

/**
 * Left-aligned soft assistant typing bubble with 180ms anti-flash delay and 3 staggered
 * breathing dots. Mounted only while the personal assistant is actively thinking.
 */
export function PersonalTypingBubble(props: { readonly label?: string }) {
  const gt = useGT();
  const theme = usePersonalChatTheme();
  const reducedMotion = Boolean(useReducedMotion());
  const [visible, setVisible] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Avoids flashing the typing bubble on ultra-fast responses (<180ms).
  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), TYPING_SHOW_DELAY_MS);
    return () => clearTimeout(timer);
  }, []);

  if (!visible) return null;

  return (
    <Animated.View
      entering={FadeIn.duration(160).reduceMotion(ReduceMotion.System)}
      exiting={FadeOut.duration(120).reduceMotion(ReduceMotion.System)}
      className="mb-3 items-start"
    >
      <View
        accessible
        accessibilityRole="progressbar"
        accessibilityLabel={props.label ?? gt`Thinking`}
        style={[
          styles.bubble,
          {
            backgroundColor: theme.assistantBubble,
            borderColor: theme.assistantBubbleBorder,
          },
        ]}
      >
        <BreathingDot index={0} color={theme.secondary} reducedMotion={reducedMotion} />
        <BreathingDot index={1} color={theme.secondary} reducedMotion={reducedMotion} />
        <BreathingDot index={2} color={theme.secondary} reducedMotion={reducedMotion} />
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  bubble: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderRadius: 22,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 15,
    paddingVertical: 13,
  },
  dot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
});
