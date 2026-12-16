import { T, useGT } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import * as Application from "expo-application";
import Constants from "expo-constants";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { PAVRA } from "@t3tools/shared/pavraIdentity";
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
    const url = `${PAVRA.androidReleases}/latest`;
    if (!(await tryOpenExternalUrl(url))) Dialog.alert(gt`Could not open link`, url);
  }

  if (state.status === "downloading") {
    const percent = Math.floor((100 * state.bytes) / state.apk.size);
    return (
      <>
        <ListRowLayout
          icon="arrow.down.circle"
          label={gt`Downloading Pavra ${{ version: state.apk.version }}`}
          description={`${percent}% · ${formatBytes(state.bytes)} / ${formatBytes(state.apk.size)}`}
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

  return (
    <>
      <ListActionRow
        icon="arrow.clockwise"
        label={gt`Check for updates`}
        description={
          state.status === "checkFailed"
            ? gt`Could not check for updates.`
            : state.status === "current"
              ? gt`Up to date`
              : gt`GitHub Releases`
        }
        loading={state.status === "checking"}
        onPress={() => void pavraApkUpdater.check(props.version, props.versionCode)}
      />
      {"apk" in state ? (
        <ListActionRow
          icon={state.status === "permission" ? "gearshape" : "arrow.down.circle"}
          label={
            state.status === "permission"
              ? gt`Allow installation`
              : issue
                ? gt`Retry update`
                : state.status === "ready"
                  ? gt`Install Now`
                  : gt`Update to ${{ version: state.apk.version }}`
          }
          description={
            state.status === "permission"
              ? gt`Allow installs from Pavra in Android settings, then return here.`
              : (issue ??
                gt`${{ size: formatBytes(state.apk.size) }} · Confirm the update in Android.`)
          }
          onPress={() => void pavraApkUpdater.update()}
        />
      ) : null}
      {state.status === "checkFailed" ||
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
  const [checkState, setCheckState] = useState<{
    readonly state: AppUpdateCheckState;
    // "Up to date" is a confirmation that fades back to idle.
    readonly settledUntil: number | null;
  }>({ state: "idle", settledUntil: null });
  const confirmationExpired = useDeadlinePassed(checkState.settledUntil);
  const updateState =
    checkState.state === "current" && confirmationExpired ? "idle" : checkState.state;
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
            : updateState === "current"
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
      <SettingsRow icon="internaldrive" label={gt`Client Storage`} target="SettingsClientStorage" />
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
