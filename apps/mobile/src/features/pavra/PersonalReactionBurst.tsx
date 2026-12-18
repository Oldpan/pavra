import { useEffect } from "react";
import { StyleSheet, View } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  ReduceMotion,
  runOnJS,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";

const BURST_PARTICLES = [
  { angle: -Math.PI * 0.85, distance: 20, size: 5, color: "#60A5FA" },
  { angle: -Math.PI * 0.5, distance: 23, size: 4, color: "#F472B6" },
  { angle: -Math.PI * 0.15, distance: 20, size: 5, color: "#FBBF24" },
  { angle: Math.PI * 0.2, distance: 18, size: 4, color: "#34D399" },
  { angle: Math.PI * 0.55, distance: 19, size: 4, color: "#A78BFA" },
  { angle: Math.PI * 0.88, distance: 18, size: 5, color: "#FB7185" },
] as const;

const BURST_DURATION_MS = 340;

function BurstParticle(props: {
  readonly progress: ReturnType<typeof useSharedValue<number>>;
  readonly angle: number;
  readonly distance: number;
  readonly size: number;
  readonly color: string;
}) {
  const { progress, angle, distance, size, color } = props;
  const dx = Math.cos(angle) * distance;
  const dy = Math.sin(angle) * distance;
  const animatedStyle = useAnimatedStyle(() => {
    const t = progress.value;
    return {
      opacity: t < 0.18 ? t / 0.18 : Math.max(0, 1 - (t - 0.18) / 0.82),
      transform: [{ translateX: dx * t }, { translateY: dy * t }, { scale: 1 - t * 0.72 }],
    };
  });
  return (
    <Animated.View
      pointerEvents="none"
      style={[
        {
          position: "absolute",
          width: size,
          height: size,
          borderRadius: size / 2,
          backgroundColor: color,
        },
        animatedStyle,
      ]}
    />
  );
}

/**
 * Lightweight one-shot radial burst played when a message reaction is newly added or swapped.
 * Automatically notifies `onComplete` so the parent unmounts it (zero idle repaint cost).
 */
export function PersonalReactionBurst(props: { readonly onComplete: () => void }) {
  const reducedMotion = useReducedMotion();
  const progress = useSharedValue(0);
  const { onComplete } = props;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Drives a one-shot 340ms Reanimated burst and unmounts via onComplete.
  useEffect(() => {
    if (reducedMotion) {
      onComplete();
      return;
    }
    progress.set(
      withTiming(
        1,
        {
          duration: BURST_DURATION_MS,
          easing: Easing.out(Easing.cubic),
          reduceMotion: ReduceMotion.System,
        },
        (finished) => {
          if (finished) runOnJS(onComplete)();
        },
      ),
    );
    return () => {
      cancelAnimation(progress);
    };
  }, [onComplete, progress, reducedMotion]);

  if (reducedMotion) return null;

  return (
    <View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.container]}>
      {BURST_PARTICLES.map((particle, index) => (
        <BurstParticle
          // oxlint-disable-next-line react/no-array-index-key -- Static fixed 6-particle burst layout.
          key={index}
          progress={progress}
          angle={particle.angle}
          distance={particle.distance}
          size={particle.size}
          color={particle.color}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    alignItems: "center",
    justifyContent: "center",
    overflow: "visible",
  },
});
