import { Image } from "expo-image";
import { View, type StyleProp, type ViewStyle } from "react-native";

import { PAVRA_ASSISTANT_SOURCE } from "../../components/brandAssets";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

const IMAGE_OFFSET_X_RATIO = 0.01;
const RADIUS_RATIO = 0.28;

export function AssistantAvatar({
  size,
  style,
}: {
  readonly size: number;
  readonly style?: StyleProp<ViewStyle>;
}) {
  const { themeAppearance } = useAppearancePreferences();
  const isDark = themeAppearance === "dark";
  const borderRadius = Math.round(size * RADIUS_RATIO);
  const offsetX = Math.round(size * IMAGE_OFFSET_X_RATIO);

  return (
    <View
      accessible={false}
      style={[
        {
          width: size,
          height: size,
          borderRadius,
          overflow: "hidden",
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: isDark ? "#cdd1ca" : "#f3f4f2",
          borderWidth: 1,
          borderColor: isDark ? "rgba(255, 255, 255, 0.14)" : "rgba(0, 0, 0, 0.08)",
        },
        style,
      ]}
    >
      <Image
        source={PAVRA_ASSISTANT_SOURCE}
        contentFit="contain"
        accessible={false}
        accessibilityIgnoresInvertColors
        style={{
          width: size,
          height: size,
          ...(offsetX > 0 ? { transform: [{ translateX: offsetX }] } : {}),
        }}
      />
    </View>
  );
}
