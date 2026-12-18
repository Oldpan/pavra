import * as Haptics from "expo-haptics";
import { useAssistantActions } from "./AssistantActions";
import { AssistantAvatar } from "./AssistantAvatar";
import { PAVRA } from "@t3tools/shared/pavraIdentity";
import { pavraAssistantUiCopy } from "@t3tools/shared/pavra/assistantUiCopy";
import { useMessages } from "gt-react-native";
import { Pressable, ScrollView, View } from "react-native";
import Animated, { FadeInDown, ReduceMotion } from "react-native-reanimated";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";

export type AssistantWelcomeProps =
  | {
      readonly role: "personal";
      readonly showMachines: boolean;
      readonly onSelectStarter: (prompt: string) => void;
      readonly topInset: number;
      readonly bottomInset: number;
      readonly horizontalPadding: number;
    }
  | {
      readonly role: "supervisor";
      readonly machineName: string | null;
      readonly topInset: number;
      readonly bottomInset: number;
      readonly horizontalPadding: number;
    };

export function AssistantWelcome(props: AssistantWelcomeProps) {
  const m = useMessages();
  const actions = useAssistantActions();
  const copy = pavraAssistantUiCopy(m);

  if (props.role === "supervisor") {
    const machine = props.machineName?.trim() || null;
    const hasDistinctMachine = machine !== null && machine !== copy.supervisor;
    return (
      <ScrollView
        style={{ flex: 1 }}
        bounces={false}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          flexGrow: 1,
          alignItems: "center",
          justifyContent: "center",
          paddingTop: props.topInset + 16,
          paddingBottom: props.bottomInset + 16,
          paddingHorizontal: props.horizontalPadding + 16,
        }}
      >
        <View className="w-full max-w-[320px] items-center gap-3">
          <View
            accessible={false}
            className="h-11 w-11 items-center justify-center rounded-2xl border border-border-subtle bg-card"
          >
            <SymbolView name="server.rack" size={20} tintColorClassName="accent-icon-muted" />
          </View>
          <View className="items-center gap-1.5">
            {hasDistinctMachine ? (
              <Text textRole="label" className="font-t3-medium text-foreground-muted">
                {copy.supervisor}
              </Text>
            ) : null}
            <Text
              accessibilityRole="header"
              textRole="headline"
              className="text-center font-t3-semibold text-foreground"
            >
              {hasDistinctMachine ? machine : copy.supervisor}
            </Text>
            <Text
              textRole="footnote"
              className="text-center leading-normal text-foreground-secondary"
            >
              {copy.supervisorDescription}
            </Text>
          </View>
        </View>
      </ScrollView>
    );
  }

  const starters: ReadonlyArray<{
    readonly id: string;
    readonly icon: AppSymbolName;
    readonly label: string;
    readonly prompt: string;
  }> = [
    { id: "plan", icon: "calendar.badge.clock", label: copy.plan, prompt: copy.planPrompt },
    {
      id: "preferences",
      icon: "person.crop.circle",
      label: copy.preferences,
      prompt: copy.preferencesPrompt,
    },
    ...(props.showMachines
      ? [
          {
            id: "machines",
            icon: "server.rack" as const,
            label: copy.machines,
            prompt: copy.machinesPrompt,
          },
        ]
      : []),
  ];

  return (
    <ScrollView
      style={{ flex: 1 }}
      bounces={false}
      showsVerticalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{
        flexGrow: 1,
        alignItems: "center",
        justifyContent: "center",
        paddingTop: props.topInset + 16,
        paddingBottom: props.bottomInset + 16,
        paddingHorizontal: props.horizontalPadding + 16,
      }}
    >
      <View className="w-full max-w-[328px] items-center gap-4">
        <View className="items-center gap-2.5">
          {!actions ? <AssistantAvatar size={64} /> : null}
          <View className="items-center gap-1">
            {!actions ? (
              <Text textRole="label" className="font-t3-medium text-foreground-muted">
                {PAVRA.name}
              </Text>
            ) : null}
            <Text
              accessibilityRole="header"
              textRole="title"
              className="text-center font-t3-semibold text-foreground"
            >
              {copy.welcome}
            </Text>
          </View>
        </View>
        {/* Stop touch-end bubbling so tapping a starter does not blur the composer via ThreadDetailScreen. */}
        <View
          onTouchEnd={(event) => event.stopPropagation()}
          className="w-full flex-row flex-wrap justify-center gap-2"
        >
          {starters.map((item, index) => (
            <Animated.View
              key={item.id}
              entering={FadeInDown.delay(index * 45)
                .duration(200)
                .reduceMotion(ReduceMotion.System)}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={item.label}
                accessibilityHint={item.prompt}
                hitSlop={4}
                onPress={() => {
                  void Haptics.selectionAsync();
                  props.onSelectStarter(item.prompt);
                }}
                className="min-h-11 max-w-full flex-row items-center gap-1.5 rounded-full border border-border-subtle bg-card px-3.5 py-2 active:scale-95 active:opacity-70"
              >
                <SymbolView name={item.icon} size={15} tintColorClassName="accent-icon-muted" />
                <Text
                  textRole="footnote"
                  numberOfLines={1}
                  className="shrink font-t3-medium text-foreground"
                >
                  {item.label}
                </Text>
              </Pressable>
            </Animated.View>
          ))}
        </View>
      </View>
    </ScrollView>
  );
}
