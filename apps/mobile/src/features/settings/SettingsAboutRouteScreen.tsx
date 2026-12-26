import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import * as Application from "expo-application";
import Constants from "expo-constants";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { PAVRA, pavraAndroidRelease } from "@t3tools/shared/pavraIdentity";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { useRef, useState, useSyncExternalStore } from "react";
import { Platform, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { Progress } from "../../components/ui/Progress";
import { useDeadlinePassed } from "../../lib/clock";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useWorkspaceState } from "../../state/workspace";
import { storeUpdateAtom } from "../app-store/storeUpdate";
import { isUnpairedSavedFamilyMember } from "../pavra/familyChat.logic";
import { useFamilyPresence } from "../pavra/familySessionStore";
import { pavraApkUpdater } from "../updates/pavra-apk-client";
import {
  type AppUpdateCheckState,
  isAppUpdateCheckAvailable,
  registerHiddenUpdateTap,
  runAppUpdateCheck,
} from "../updates/app-updates";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsScreen } from "./components/SettingsScreen";

export function SettingsAboutRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();

  return (
    <SettingsScreen title={gt`About`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <AppSettingsSection />
      </ScrollView>
    </SettingsScreen>
  );
}

function PavraApkUpdates(props: { readonly version: string; readonly versionCode: number }) {
  const gt = useGT();
  const state = useSyncExternalStore(pavraApkUpdater.subscribe, pavraApkUpdater.snapshot);

  async function openRelease() {
    const url =
      "apk" in state ? pavraAndroidRelease(state.apk.version).page : `${PAVRA.releases}/latest`;
    if (!(await tryOpenExternalUrl(url))) Dialog.alert(gt`Could not open link`, url);
  }

  if (state.status === "downloading") {
    const percent = Math.floor((100 * state.bytes) / state.apk.size);
    const sourceSuffix = state.source ? ` · ${state.source}` : "";
    return (
      <>
        <ListRowLayout
          icon="arrow.down.circle"
          label={gt`Downloading Pavra ${{ version: state.apk.version }}`}
          description={`${percent}% · ${formatBytes(state.bytes)} / ${formatBytes(state.apk.size)}${sourceSuffix}`}
          meta={<Progress percent={percent} label={gt`Downloading…`} className="mt-1" />}
        />
        <ListActionRow
          icon="xmark.circle"
          label={gt`Cancel download`}
          onPress={pavraApkUpdater.cancel}
        />
      </>
    );
  }

  if (state.status === "verifying") {
    return <ListRowLayout icon="arrow.down.circle" label={gt`Verifying update…`} />;
  }

  if (state.status === "installing" || state.status === "authorizing") {
    return (
      <ListRowLayout
        icon="arrow.up.circle"
        label={state.status === "installing" ? gt`Installing update…` : gt`Allow installation`}
        description={gt`Confirm the update in Android.`}
      />
    );
  }

  const issue =
    state.status === "invalid"
      ? gt`Update verification failed. The file was deleted.`
      : state.status === "storage"
        ? gt`Free up space on your device and try again.`
        : state.status === "saveFailed"
          ? gt`Could not save pending state.`
          : state.status === "downloadFailed"
            ? gt`Download failed. Check your connection and try again.`
            : state.status === "installFailed"
              ? gt`Android could not install the update.`
              : null;

  const checkDescription =
    state.checkError === "timeout"
      ? gt`Update check timed out. Retry or switch networks.`
      : state.checkError === "unavailable"
        ? gt`Could not verify the latest release. Check your connection and try again.`
        : state.status === "current"
          ? gt`Up to date`
          : state.status === "checking"
            ? gt`Checking for updates…`
            : gt`GitHub Releases`;

  return (
    <>
      <ListActionRow
        icon="arrow.clockwise"
        label={gt`Check for updates`}
        description={checkDescription}
        loading={state.status === "checking"}
        onPress={() => void pavraApkUpdater.check(props.version, props.versionCode)}
      />
      {"apk" in state ? (
        <ListActionRow
          icon={
            state.status === "permission"
              ? "gearshape"
              : state.status === "ready"
                ? "arrow.up.circle"
                : "arrow.down.circle"
          }
          label={
            state.status === "permission"
              ? gt`Allow installation`
              : issue
                ? gt`Retry update`
                : state.status === "ready"
                  ? gt`Install Pavra ${{ version: state.apk.version }}`
                  : gt`Download ${{ name: `Pavra ${state.apk.version}` }}`
          }
          description={
            state.status === "permission"
              ? gt`Allow installs from Pavra in Android settings, then return here.`
              : state.status === "ready"
                ? gt`Verified. Confirm installation in Android.`
                : (issue ?? gt`${{ size: formatBytes(state.apk.size) }} · Download in Pavra`)
          }
          onPress={() => void pavraApkUpdater.update(state)}
        />
      ) : null}
      {(state.checkError && !("apk" in state)) ||
      state.status === "downloadFailed" ||
      state.status === "installFailed" ? (
        <SettingsRow
          icon="safari"
          label={gt`Open in browser`}
          value={gt`GitHub Releases`}
          onPress={() => void openRelease()}
        />
      ) : null}
    </>
  );
}

function AppSettingsSection() {
  const gt = useGT();
  const { state: catalogState } = useWorkspaceState();
  const familyPresence = useFamilyPresence();
  const familyMemberOnly = isUnpairedSavedFamilyMember({
    hasConnections: catalogState.hasConnections,
    familyPresence,
  });
  const [checkState, setCheckState] = useState<{
    readonly state: AppUpdateCheckState;
    // "Up to date" is a confirmation that fades back to idle.
    readonly settledUntil: number | null;
  }>({ state: "idle", settledUntil: null });
  const confirmationExpired = useDeadlinePassed(checkState.settledUntil);
  const updateState =
    checkState.state === "current" && confirmationExpired ? "idle" : checkState.state;
  const storeUpdate = useAtomValue(storeUpdateAtom);
  const updateInFlight = useRef(false);
  const hiddenUpdateTapCount = useRef(0);

  const version = Constants.expoConfig?.version ?? "0.0.0";
  // Match app.config.ts's production fallback to avoid mislabeling builds as development.
  const variant = (Constants.expoConfig?.extra?.appVariant as string | undefined) ?? "production";
  const variantLabel = variant === "production" ? "" : capitalize(variant);
  // EAS assigns build numbers remotely; only the installed binary knows its own.
  const build = Application.nativeBuildVersion;
  const versionWithBuild = build ? `${version} (${build})` : version;
  const versionLabel = variantLabel ? `${versionWithBuild} · ${variantLabel}` : versionWithBuild;
  const updateCheckAvailable = isAppUpdateCheckAvailable();
  const busy =
    updateState === "checking" || updateState === "downloading" || updateState === "restarting";

  async function checkForUpdate() {
    // disabled updates next render; the ref blocks same-frame double taps.
    if (updateInFlight.current) return;
    updateInFlight.current = true;
    // Failures arrive through onFailure; the settled result only matters for unlocking.
    await settlePromise(() =>
      runAppUpdateCheck({
        applyMode: "immediate",
        onFailure: (message) => Dialog.alert(gt`Update failed`, message),
        onStateChange: (state) =>
          setCheckState({
            state,
            settledUntil: state === "current" ? Date.now() + 3000 : null,
          }),
      }),
    );
    updateInFlight.current = false;
  }

  function handleVersionPress() {
    if (!updateCheckAvailable || updateInFlight.current) return;
    const tap = registerHiddenUpdateTap(hiddenUpdateTapCount.current);
    hiddenUpdateTapCount.current = tap.nextCount;
    if (tap.shouldCheck) {
      void checkForUpdate();
    }
  }

  const statusLabel =
    updateState === "checking"
      ? gt`Checking…`
      : updateState === "downloading"
        ? gt`Downloading…`
        : updateState === "ready"
          ? gt`Update ready`
          : updateState === "restarting"
            ? gt`Restarting…`
            : updateState === "current" && storeUpdate === null
              ? gt`Up to date`
              : null;

  const versionRow = (
    <View className="flex-row items-center gap-4 p-4">
      <SymbolView
        name="info.circle"
        size={22}
        tintColorClassName="accent-icon"
        type="monochrome"
        weight="regular"
      />
      <Text className="flex-1 text-lg text-foreground">
        <T>Version</T>
      </Text>
      <View className="items-end">
        <Text className="text-lg text-foreground-muted">{versionLabel}</Text>
        {statusLabel ? (
          <Text className="text-xs text-foreground-muted/70">{statusLabel}</Text>
        ) : null}
      </View>
    </View>
  );

  return (
    <SettingsSection title={gt({ context: "settings section about this mobile app" })`App`}>
      {!familyMemberOnly ? (
        <SettingsRow
          icon="internaldrive"
          label={gt`Client Storage`}
          target="SettingsClientStorage"
        />
      ) : null}
      <SettingsRow icon="stethoscope" label={gt`Diagnostics`} target="SettingsDiagnostics" />
      <SettingsRow
        icon="doc.on.doc"
        label={gt`Open source licenses`}
        target="SettingsOpenSourceLicenses"
      />
      <SettingsRow icon="doc.text" label={gt`Legal`} fullScreenTarget="SettingsLegal" />
      {updateCheckAvailable ? (
        <Pressable
          accessibilityLabel={gt`Version ${{ version: versionLabel }}`}
          accessibilityRole="text"
          disabled={busy}
          onPress={handleVersionPress}
        >
          {versionRow}
        </Pressable>
      ) : (
        versionRow
      )}
      {Platform.OS === "android" &&
      variant === "production" &&
      Application.applicationId === PAVRA.mobileId &&
      Number(build) > 0 ? (
        <PavraApkUpdates version={version} versionCode={Number(build)} />
      ) : null}
    </SettingsSection>
  );
}

function capitalize(value: string): string {
  return value.length > 0 ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}
