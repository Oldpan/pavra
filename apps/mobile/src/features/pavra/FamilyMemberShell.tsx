import { nativeLanguageName } from "@t3tools/client-runtime/locales";
import type { PavraFamilyRoomId } from "@t3tools/contracts/pavraFamilyChat";
import { pavraFamilyChatCopy } from "@t3tools/shared/pavra/familyChatCopy";
import { StackActions, useIsFocused, useNavigation } from "@react-navigation/native";
import IconCheckbox from "@tabler/icons-react-native/IconCheckbox";
import IconMessageCircle from "@tabler/icons-react-native/IconMessageCircle";
import IconUserCircle from "@tabler/icons-react-native/IconUserCircle";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { AppState, Keyboard, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useLanguagePreference } from "../../i18n/I18nProvider";
import { SUPPORTED_LOCALES } from "../../i18n/locales";
import { useHardwareBack } from "../../lib/backHandler";
import { useDeadlinePassed } from "../../lib/clock";
import { useSoftKeyboardShowing } from "../keyboard/useSoftKeyboardShowing";
import { SettingsSection } from "../settings/components/SettingsSection";
import { resolveDirectPavraRoom, shouldShowFamilyMemberTabs } from "./familyChat.logic";
import { useMemberFamilyChat } from "./familyChatRuntime";
import { FamilyChatsView } from "./FamilyChatsScreen";
import { FamilyMemberSection } from "./FamilyMemberSection";
import { useFamilySessionState } from "./familySessionStore";
import { FamilyTasksTab } from "./FamilyTasksTab";
import { usePersonalChatTheme } from "./PersonalChatTheme";

export type FamilyMemberTab = "chats" | "tasks" | "me";

const MEMBER_TABS: readonly FamilyMemberTab[] = ["chats", "tasks", "me"];
const TAB_BAR_MIN_HEIGHT = 56;
const REFRESH_INDICATOR_MS = 350;

const TAB_ICONS = {
  chats: IconMessageCircle,
  tasks: IconCheckbox,
  me: IconUserCircle,
} as const;

type FamilyPreferencesRoute = "SettingsLanguage" | "SettingsAppearance" | "SettingsAbout";

function FamilyPreferencesSection(props: {
  readonly onOpenRoute: (route: FamilyPreferencesRoute) => void;
}) {
  const gt = useGT();
  const language = useLanguagePreference();
  const languageLabel = SUPPORTED_LOCALES.includes(language)
    ? nativeLanguageName(language)
    : gt`System default`;

  return (
    <SettingsSection title={gt`Preferences`}>
      <ListActionRow
        icon="globe"
        label={gt`Language`}
        detail={languageLabel}
        onPress={() => props.onOpenRoute("SettingsLanguage")}
      />
      <ListActionRow
        icon="paintbrush"
        label={gt`Appearance`}
        onPress={() => props.onOpenRoute("SettingsAppearance")}
      />
      <ListActionRow
        icon="info.circle"
        label={gt`About`}
        onPress={() => props.onOpenRoute("SettingsAbout")}
      />
    </SettingsSection>
  );
}

export function FamilyMemberShell() {
  const gt = useGT();
  const m = useMessages();
  const copy = pavraFamilyChatCopy(m);
  const navigation = useNavigation();
  const focused = useIsFocused();
  const insets = useSafeAreaInsets();
  const keyboardShowing = useSoftKeyboardShowing();
  const { foreground, timestampColor, controlFill, surface, controlBorder } =
    usePersonalChatTheme();

  const [tab, setTab] = useState<FamilyMemberTab>("chats");
  const [meRefreshToken, setMeRefreshToken] = useState(0);
  const [meRefreshUntilMs, setMeRefreshUntilMs] = useState<number | null>(null);
  const [appState, setAppState] = useState<string>(() => AppState.currentState ?? "active");
  const [openingDirectPavra, setOpeningDirectPavra] = useState(false);

  const sessionState = useFamilySessionState();
  const showTabs = shouldShowFamilyMemberTabs(sessionState);

  // Only dial /ws/pavra-family once Phase 2 restore confirms this device is active (never while pending/unknown/offline).
  const { controller, snapshot } = useMemberFamilyChat(showTabs);

  const screenActive = focused && appState === "active";
  const meRefreshDone = useDeadlinePassed(screenActive ? meRefreshUntilMs : null);
  const mePullRefreshing = screenActive && meRefreshUntilMs !== null && !meRefreshDone;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Track foreground state so the Me tab rechecks revocation and pauses polling in background.
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (nextState) => {
      setAppState(nextState);
      if (nextState === "active") {
        setMeRefreshToken((count) => count + 1);
      }
    });
    return () => subscription.remove();
  }, []);

  useHardwareBack(showTabs && tab !== "chats", () => {
    setTab("chats");
    return true;
  });

  const rooms = snapshot
    ? snapshot.roomIds
        .map((id) => snapshot.roomsById[id])
        .filter((room): room is NonNullable<typeof room> => room !== undefined)
    : [];
  const directPavraRoom = resolveDirectPavraRoom(rooms);
  const totalUnreadCount = snapshot?.totalUnreadCount ?? 0;
  const chatSupported = snapshot?.chatSupported ?? true;

  const bottomPadding = Math.max(8, insets.bottom);
  const bottomClearance = keyboardShowing ? 0 : TAB_BAR_MIN_HEIGHT + bottomPadding;

  const openRoom = (roomId: PavraFamilyRoomId) => {
    navigation.dispatch(StackActions.push("FamilyRoom", { roomId, role: "member" }));
  };

  const handleAskPavra = async () => {
    if (directPavraRoom !== null) {
      openRoom(directPavraRoom.id);
      return;
    }
    if (controller === null || openingDirectPavra) {
      setTab("chats");
      return;
    }
    setOpeningDirectPavra(true);
    const synced = await controller.sync();
    setOpeningDirectPavra(false);
    const direct = synced?.rooms.find((room) => room.kind === "direct-pavra") ?? null;
    if (direct !== null) {
      openRoom(direct.id);
    } else {
      setTab("chats");
    }
  };

  const handleMeRefresh = () => {
    if (!screenActive) return;
    setMeRefreshUntilMs(Date.now() + REFRESH_INDICATOR_MS);
    setMeRefreshToken((count) => count + 1);
  };

  const openPreferencesRoute = (route: FamilyPreferencesRoute) => {
    Keyboard.dismiss();
    switch (route) {
      case "SettingsLanguage":
        navigation.navigate("SettingsLanguage");
        break;
      case "SettingsAppearance":
        navigation.navigate("SettingsAppearance");
        break;
      case "SettingsAbout":
        navigation.navigate("SettingsAbout");
        break;
    }
  };

  const tabLabels: Record<FamilyMemberTab, string> = {
    chats: copy.chatsTab,
    tasks: copy.tasksTab,
    me: copy.meTab,
  };

  if (!showTabs) {
    return (
      <View className="flex-1 bg-screen">
        <AppBar
          title={gt`Family`}
          refresh={{
            accessibilityLabel: gt`Refresh family status`,
            onPress: handleMeRefresh,
          }}
        />
        <ScreenScrollView
          contentInsetAdjustmentBehavior="automatic"
          automaticallyAdjustKeyboardInsets
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          className="flex-1"
          contentContainerClassName="gap-5 px-4 pt-4"
          contentContainerStyle={{ paddingBottom: Math.max(20, insets.bottom) + 24 }}
          refreshControl={
            <RefreshControl refreshing={mePullRefreshing} onRefresh={handleMeRefresh} />
          }
        >
          <FamilyMemberSection screenActive={screenActive} refreshToken={meRefreshToken} />
          <FamilyPreferencesSection onOpenRoute={openPreferencesRoute} />
          <SettingsSection
            title={gt`Connected environments`}
            footer={gt`Optional: pair your own computer only if you want full T3 workspace access.`}
          >
            <ListActionRow
              icon="plus"
              label={gt`Add environment`}
              description={gt`Pair a computer with a QR code or address`}
              onPress={() => {
                Keyboard.dismiss();
                navigation.navigate("ConnectionsNew");
              }}
            />
          </SettingsSection>
        </ScreenScrollView>
      </View>
    );
  }

  return (
    <View className="flex-1 bg-screen">
      <View className="flex-1">
        {tab === "chats" ? (
          <FamilyChatsView
            role="member"
            title={copy.chatsTab}
            controller={controller}
            snapshot={snapshot}
            bottomClearance={bottomClearance}
            onOpenRoom={openRoom}
          />
        ) : tab === "tasks" ? (
          <FamilyTasksTab
            chatSupported={chatSupported}
            busy={openingDirectPavra}
            bottomClearance={bottomClearance}
            onAskPavra={() => void handleAskPavra()}
          />
        ) : (
          <View className="flex-1 bg-screen">
            <AppBar
              title={copy.meTab}
              refresh={{
                accessibilityLabel: gt`Refresh family status`,
                onPress: handleMeRefresh,
              }}
            />
            <ScreenScrollView
              contentInsetAdjustmentBehavior="automatic"
              automaticallyAdjustKeyboardInsets
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
              className="flex-1"
              contentContainerClassName="gap-5 px-4 pt-4"
              contentContainerStyle={{ paddingBottom: bottomClearance + 24 }}
              refreshControl={
                <RefreshControl refreshing={mePullRefreshing} onRefresh={handleMeRefresh} />
              }
            >
              <FamilyMemberSection
                screenActive={screenActive && tab === "me"}
                refreshToken={meRefreshToken}
              />
              <FamilyPreferencesSection onOpenRoute={openPreferencesRoute} />
              <SettingsSection
                title={gt`Connected environments`}
                footer={gt`Optional: pair your own computer only if you want full T3 workspace access.`}
              >
                <ListActionRow
                  icon="plus"
                  label={gt`Add environment`}
                  description={gt`Pair a computer with a QR code or address`}
                  onPress={() => {
                    Keyboard.dismiss();
                    navigation.navigate("ConnectionsNew");
                  }}
                />
              </SettingsSection>
            </ScreenScrollView>
          </View>
        )}
      </View>

      {!keyboardShowing ? (
        <View
          accessibilityRole="tablist"
          className="w-full flex-row items-center border-t"
          style={{
            backgroundColor: surface,
            borderTopColor: controlBorder,
            paddingTop: 6,
            paddingBottom: bottomPadding,
            paddingLeft: Math.max(8, insets.left),
            paddingRight: Math.max(8, insets.right),
          }}
        >
          {MEMBER_TABS.map((name) => {
            const Icon = TAB_ICONS[name];
            const selected = tab === name;
            const color = selected ? foreground : timestampColor;
            const label = tabLabels[name];
            return (
              <Pressable
                key={name}
                accessibilityRole="tab"
                accessibilityState={{ selected }}
                accessibilityLabel={label}
                className="min-h-[56px] flex-1 items-center justify-center gap-1 active:opacity-65"
                onPress={() => {
                  Keyboard.dismiss();
                  setTab(name);
                }}
              >
                <View
                  className="h-8 w-16 items-center justify-center rounded-full"
                  style={{ backgroundColor: selected ? controlFill : undefined }}
                >
                  <Icon
                    size={22}
                    color={color}
                    strokeWidth={selected ? 2.3 : 1.9}
                    fill={selected && name === "chats" ? color : "none"}
                  />
                  {name === "chats" && totalUnreadCount > 0 ? (
                    <View className="absolute -right-1 -top-1 min-h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1">
                      <Text
                        className="font-t3-semibold text-primary-foreground"
                        style={{ fontSize: 10, lineHeight: 12 }}
                        maxFontSizeMultiplier={1.2}
                      >
                        {totalUnreadCount > 99 ? "99+" : totalUnreadCount}
                      </Text>
                    </View>
                  ) : null}
                </View>
                <Text
                  numberOfLines={1}
                  maxFontSizeMultiplier={1.2}
                  className={selected ? "font-t3-semibold" : "font-t3-medium"}
                  style={{ fontSize: 12, lineHeight: 15, color }}
                >
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}
