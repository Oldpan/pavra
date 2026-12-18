import * as Haptics from "expo-haptics";
import { part, plural, useGT } from "gt-react-native";
import { Pressable, StyleSheet, View } from "react-native";
import Animated, {
  FadeInDown,
  FadeOutDown,
  ReduceMotion,
  useAnimatedStyle,
  type SharedValue,
} from "react-native-reanimated";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { usePersonalChatTheme } from "./PersonalChatTheme";

const PILL_ENTERING = FadeInDown.duration(150).reduceMotion(ReduceMotion.System);
const PILL_EXITING = FadeOutDown.duration(120).reduceMotion(ReduceMotion.System);

/**
 * Centered floating scroll-to-latest pill for personal assistant conversations.
 * Displays an unread count when new messages arrived while scrolled up, or "Jump to latest".
 */
export function PersonalScrollToLatestPill(props: {
  readonly visible: boolean;
  readonly unreadCount: number;
  readonly onPress: () => void;
  readonly lift?: SharedValue<number>;
}) {
  const gt = useGT();
  const theme = usePersonalChatTheme();
  const { lift } = props;
  const liftStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: lift ? -lift.value : 0 }],
  }));

  if (!props.visible) return null;

  const label =
    props.unreadCount > 0
      ? gt`${plural(
          { count: props.unreadCount },
          {
            one: part`${{ count: props.unreadCount }} more message`,
            other: part`${{ count: props.unreadCount }} more messages`,
          },
        )}`
      : gt`Jump to latest`;

  return (
    <Animated.View
      entering={PILL_ENTERING}
      exiting={PILL_EXITING}
      pointerEvents="box-none"
      style={[styles.wrapper, liftStyle]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        onPress={() => {
          void Haptics.selectionAsync();
          props.onPress();
        }}
        className="active:opacity-80"
        style={[
          styles.pill,
          {
            backgroundColor: theme.userBubble,
            borderColor: theme.controlBorder,
          },
        ]}
      >
        <View style={styles.inner}>
          <Text
            numberOfLines={1}
            className="font-t3-medium text-xs"
            style={{ color: theme.foreground }}
          >
            {label}
          </Text>
          <SymbolView
            name="chevron.down"
            size={12}
            tintColor={theme.foreground}
            type="monochrome"
          />
        </View>
      </Pressable>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  wrapper: {
    position: "absolute",
    left: 0,
    right: 0,
    top: -42,
    zIndex: 5,
    alignItems: "center",
  },
  pill: {
    minHeight: 34,
    borderRadius: 17,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    paddingVertical: 7,
    justifyContent: "center",
    shadowColor: "#000000",
    shadowOpacity: 0.14,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 3 },
    elevation: 4,
  },
  inner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
});
