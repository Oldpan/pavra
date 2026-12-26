import { useAtomValue } from "@effect/atom-react";
import { StackActions, useIsFocused, useNavigation } from "@react-navigation/native";
import {
  INITIAL_FAMILY_COORDINATOR_SELECTION,
  reconcileFamilyCoordinatorSelection,
  resolveFamilyCoordinators,
  resolveFamilyCoordinatorSelection,
  selectFamilyCoordinator,
} from "@t3tools/client-runtime/pavra/familyHosts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { pavraFamilyChatCopy } from "@t3tools/shared/pavra/familyChatCopy";
import * as Atom from "effect/reactivity/Atom";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useEffect, useMemo, useState } from "react";
import { AppState, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Chip } from "../../components/ui/Chip";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useDeadlinePassed } from "../../lib/clock";
import { resetRootStack } from "../../lib/root-stack-reset";
import { useEnvironments } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { useWorkspaceState } from "../../state/workspace";
import { useSuppressAndroidHomeFab } from "../home/FabScrollContext";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { resolveFamilyViewMode, type FamilyViewMode } from "./family.logic";
import { useOwnerFamilyChat } from "./familyChatRuntime";
import { FamilyMemberSection } from "./FamilyMemberSection";
import { FamilyOwnerSection, FamilyHostNotice } from "./FamilyOwnerSection";

const REFRESH_INDICATOR_MS = 350;

function useFamilyAdminPermissions(environmentIdsKey: string): ReadonlySet<EnvironmentId> {
  const permittedAtom = useMemo(() => {
    const ids = environmentIdsKey === "" ? [] : (environmentIdsKey.split("\n") as EnvironmentId[]);
    return Atom.make((get) => {
      const permitted = new Set<EnvironmentId>();
      for (const environmentId of ids) {
        if (get(projectEnvironment.pavraFamilyAdmin.permissionAtom(environmentId))) {
          permitted.add(environmentId);
        }
      }
      return permitted;
    });
  }, [environmentIdsKey]);
  return useAtomValue(permittedAtom);
}

export function SettingsFamilyRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const chatCopy = pavraFamilyChatCopy(m);
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const focused = useIsFocused();
  useSuppressAndroidHomeFab(focused);
  const { environments } = useEnvironments();
  const { state: catalogState } = useWorkspaceState();
  const environmentIdsKey = environments.map((entry) => entry.environmentId).join("\n");
  const permittedEnvironmentIds = useFamilyAdminPermissions(environmentIdsKey);

  const coordinators = useMemo(
    () =>
      resolveFamilyCoordinators(
        environments.map((entry) => ({
          environmentId: entry.environmentId,
          label: entry.label,
          connection: entry.connection,
          enabled: entry.entry.enabled,
          unsupportedReason: entry.entry.unsupportedReason,
          serverConfig: entry.serverConfig,
          canAdmin: permittedEnvironmentIds.has(entry.environmentId),
        })),
      ),
    [environments, permittedEnvironmentIds],
  );

  const [selection, setSelection] = useState(INITIAL_FAMILY_COORDINATOR_SELECTION);
  const next = reconcileFamilyCoordinatorSelection(selection, coordinators);
  if (next !== selection) setSelection(next);
  const hostView = resolveFamilyCoordinatorSelection(next, coordinators);
  const showOwner = hostView.kind !== "none-eligible";

  const [chosenMode, setChosenMode] = useState<FamilyViewMode | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const [refreshUntilMs, setRefreshUntilMs] = useState<number | null>(null);
  const [appState, setAppState] = useState<string>(() => AppState.currentState ?? "active");

  const screenActive = focused && appState === "active";
  const refreshIndicatorDone = useDeadlinePassed(screenActive ? refreshUntilMs : null);
  const pullRefreshing = screenActive && refreshUntilMs !== null && !refreshIndicatorDone;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Android also backgrounds the activity for its camera permission dialog. Pause work without discarding the in-progress form.
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (nextState) => {
      setAppState(nextState);
      if (nextState === "active") setRefreshToken((count) => count + 1);
    });
    return () => subscription.remove();
  }, []);

  const activeMode = resolveFamilyViewMode({
    hasEligibleCoordinator: showOwner,
    chosenMode,
  });

  const ownerChatEnvironmentId =
    focused && activeMode === "owner" && hostView.kind === "active" && hostView.chatSupported
      ? hostView.coordinator.environmentId
      : null;
  const ownerChat = useOwnerFamilyChat(ownerChatEnvironmentId, ownerChatEnvironmentId !== null);
  const ownerUnreadCount = ownerChat.snapshot?.totalUnreadCount ?? 0;

  const handleJoinedActive = () => {
    if (!catalogState.hasConnections) {
      resetRootStack(navigation, (state) => ({
        ...state,
        index: 0,
        routes: [{ name: "Home" }],
      }));
    }
  };

  const handleManualRefresh = () => {
    if (!screenActive) return;
    setRefreshUntilMs(Date.now() + REFRESH_INDICATOR_MS);
    setRefreshToken((count) => count + 1);
  };

  return (
    <SettingsScreen
      title={gt`Family`}
      refresh={{
        accessibilityLabel: gt`Refresh family status`,
        onPress: handleManualRefresh,
      }}
    >
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-4 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 20) + 24 }}
        refreshControl={
          <RefreshControl refreshing={pullRefreshing} onRefresh={handleManualRefresh} />
        }
      >
        {showOwner ? (
          <View className="flex-row flex-wrap gap-2">
            <Chip
              icon="server.rack"
              label={gt`Host management`}
              selected={activeMode === "owner"}
              onPress={() => setChosenMode("owner")}
            />
            <Chip
              icon="person.2"
              label={gt`Member profile`}
              selected={activeMode === "member"}
              onPress={() => setChosenMode("member")}
            />
          </View>
        ) : null}

        {!focused ? null : activeMode === "owner" ? (
          <>
            {ownerChatEnvironmentId !== null ? (
              <View className="overflow-hidden rounded-2xl border border-border bg-grouped-card">
                <ListActionRow
                  icon="bubble.left.and.bubble.right"
                  label={chatCopy.familyChats}
                  detail={
                    ownerUnreadCount > 0
                      ? gt`${plural(
                          { count: ownerUnreadCount },
                          {
                            one: part`${{ count: ownerUnreadCount }} unread`,
                            other: part`${{ count: ownerUnreadCount }} unread`,
                          },
                        )}`
                      : undefined
                  }
                  onPress={() => {
                    navigation.dispatch(
                      StackActions.push("FamilyChats", {
                        role: "owner",
                        environmentId: ownerChatEnvironmentId,
                      }),
                    );
                  }}
                />
              </View>
            ) : null}
            <FamilyOwnerSection
              view={hostView}
              screenActive={screenActive}
              onSelect={(id) => setSelection(selectFamilyCoordinator(coordinators, id))}
              refreshToken={refreshToken}
            />
          </>
        ) : (
          <>
            {hostView.kind === "none-eligible" ? (
              <FamilyHostNotice hosts={hostView.coordinators.all} />
            ) : null}
            <FamilyMemberSection
              screenActive={screenActive}
              refreshToken={refreshToken}
              onJoinedActive={handleJoinedActive}
            />
          </>
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}
