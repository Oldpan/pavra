import { useMemo } from "react";
import { View } from "react-native";
import Svg, { Path, Rect } from "react-native-svg";

import { buildFamilyQrSvgModel } from "./family.logic";

export function FamilyQrCode(props: {
  readonly value: string;
  readonly size?: number;
  readonly accessibilityLabel: string;
}) {
  const size = props.size ?? 204;
  const model = useMemo(() => buildFamilyQrSvgModel(props.value, 4), [props.value]);
  if (model === null) return null;

  return (
    <View
      accessible
      accessibilityRole="image"
      accessibilityLabel={props.accessibilityLabel}
      className="self-center rounded-2xl border border-border bg-white p-3"
    >
      <Svg
        accessibilityElementsHidden
        viewBox={`0 0 ${model.viewBoxSize} ${model.viewBoxSize}`}
        width={size}
        height={size}
      >
        <Rect width={model.viewBoxSize} height={model.viewBoxSize} fill="#ffffff" />
        <Path d={model.pathData} fill="#000000" />
      </Svg>
    </View>
  );
}
