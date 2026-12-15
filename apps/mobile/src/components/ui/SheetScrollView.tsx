import { useState, type ComponentProps } from "react";
import { Platform } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";

export function SheetScrollView(
  props: Omit<ComponentProps<typeof NativeScrollView>, "contentInsetAdjustmentBehavior">,
) {
  const insets = useSafeAreaInsets();
  // Android gives selectable text focus while its sheet still measures 0 × 0.
  // Following that transient focus opens long sheets halfway through the text.
  const [measured, setMeasured] = useState(Platform.OS !== "android");
  return (
    <NativeScrollView
      nestedScrollEnabled
      {...props}
      scrollsChildToFocus={measured && (props.scrollsChildToFocus ?? true)}
      onLayout={
        measured
          ? props.onLayout
          : (event) => {
              const { width, height } = event.nativeEvent.layout;
              if (width > 0 && height > 0) setMeasured(true);
              props.onLayout?.(event);
            }
      }
      contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
      contentContainerStyle={[
        props.contentContainerStyle,
        { paddingBottom: Math.max(20, insets.bottom) },
      ]}
    />
  );
}
