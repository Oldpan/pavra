import { useAtomValue } from "@effect/atom-react";
import { useIsFocused } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useEffect, useMemo, useState } from "react";
import { AppState, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Chip } from "../../components/ui/Chip";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useDeadlinePassed } from "../../lib/clock";
import { useEnvironments } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { useSuppressAndroidHomeFab } from "../home/FabScrollContext";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import {
  resolveEligibleFamilyCoordinators,
  resolveFamilyViewMode,
  type FamilyViewMode,
} from "./family.logic";
import { FamilyMemberSection } from "./FamilyMemberSection";
import { FamilyOwnerSection } from "./FamilyOwnerSection";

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
  const insets = useSafeAreaInsets();
  const focused = useIsFocused();
  useSuppressAndroidHomeFab(focused);
  const { environments } = useEnvironments();
  const environmentIdsKey = environments.map((entry) => entry.environmentId).join("\n");
  const permittedEnvironmentIds = useFamilyAdminPermissions(environmentIdsKey);

  const eligibleCoordinators = useMemo(
    () =>
      resolveEligibleFamilyCoordinators(
        environments.map((entry) => ({
          environmentId: entry.environmentId,
          label: entry.label,
          connection: entry.connection,
          serverConfig: entry.serverConfig,
          canAdmin: permittedEnvironmentIds.has(entry.environmentId),
        })),
      ),
    [environments, permittedEnvironmentIds],
  );

  const hasEligibleCoordinator = eligibleCoordinators.length > 0;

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
    hasEligibleCoordinator,
    chosenMode,
  });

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
        {hasEligibleCoordinator ? (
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
          <FamilyOwnerSection eligible={eligibleCoordinators} refreshToken={refreshToken} />
        ) : (
          <FamilyMemberSection screenActive={screenActive} refreshToken={refreshToken} />
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}
