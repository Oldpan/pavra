import { useIsFocused } from "@react-navigation/native";
import { CameraView, useCameraPermissions } from "expo-camera";
import * as Haptics from "expo-haptics";
import { T, useGT } from "gt-react-native";
import { useEffect, useId, useRef, useState } from "react";
import { AppState, Keyboard, Linking, Pressable, StyleSheet, View } from "react-native";
import Svg, { Defs, RadialGradient, Rect, Stop } from "react-native-svg";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { FrostedCutout } from "../../components/ui/FrostedCutout";
import { cn } from "../../lib/cn";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

const SCAN_CARD_HEIGHT = 232;
const SCAN_RETICLE_SIZE = 144;
const SCAN_RETICLE_TOP = 26;
const SCAN_RETICLE_RADIUS = 24;
const REJECT_COOLDOWN_MS = 650;
const SCAN_IDLE_TIMEOUT_MS = 60_000;

export function FamilyQrScanner(props: {
  readonly active?: boolean;
  readonly hint: string;
  readonly scanLabel: string;
  readonly onScanData: (raw: string) => boolean;
}) {
  const gt = useGT();
  const gradientId = useId();
  const light = useAppearancePreferences().themeAppearance === "light";
  const screenFocused = useIsFocused();
  const [appState, setAppState] = useState<string>(() => AppState.currentState ?? "active");
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const [scanning, setScanning] = useState(false);
  const [requestingPermission, setRequestingPermission] = useState(false);

  const mountedRef = useRef(true);
  const lockedRef = useRef(false);
  const cooldownRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const liveRef = useRef({ active: props.active !== false, screenFocused });

  const canScan = props.active !== false && screenFocused && appState === "active";

  // Pause scanning immediately when blurring, backgrounding, or deactivating so camera never auto-resumes.
  const [lastCanScan, setLastCanScan] = useState(canScan);
  if (lastCanScan !== canScan) {
    setLastCanScan(canScan);
    if (!canScan && (!requestingPermission || appState === "background" || !screenFocused)) {
      setScanning(false);
    }
  }

  const cameraActive = canScan && cameraPermission?.granted === true && scanning;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep focus and active props synced for async camera permission callbacks.
  useEffect(() => {
    liveRef.current = { active: props.active !== false, screenFocused };
  }, [props.active, screenFocused]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Track AppState and clean up timers on unmount so camera scanning never runs in the background.
  useEffect(() => {
    mountedRef.current = true;
    const subscription = AppState.addEventListener("change", (nextState) => {
      setAppState(nextState);
    });
    return () => {
      mountedRef.current = false;
      subscription.remove();
      if (cooldownRef.current !== null) {
        clearTimeout(cooldownRef.current);
        cooldownRef.current = null;
      }
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Clear pending reject-cooldown timer whenever scanning cannot run.
  useEffect(() => {
    if (canScan) return;
    if (cooldownRef.current !== null) {
      clearTimeout(cooldownRef.current);
      cooldownRef.current = null;
    }
    lockedRef.current = false;
  }, [canScan]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Auto-pause an idle camera preview so scanning never runs indefinitely.
  useEffect(() => {
    if (!cameraActive) return;
    const idleTimer = setTimeout(() => {
      setScanning(false);
    }, SCAN_IDLE_TIMEOUT_MS);
    return () => clearTimeout(idleTimer);
  }, [cameraActive]);

  const handleStartScan = async () => {
    if (!canScan || requestingPermission) return;
    Keyboard.dismiss();
    setRequestingPermission(true);
    const permission = await requestCameraPermission().catch(() => null);
    if (!mountedRef.current) return;
    setRequestingPermission(false);
    if (permission === null) return;
    if (!liveRef.current.active || !liveRef.current.screenFocused) return;
    if (AppState.currentState === "background") return;

    if (permission.granted) {
      lockedRef.current = false;
      setScanning(true);
      return;
    }
    if (permission.canAskAgain) return;
    Dialog.alert(
      gt`Camera access needed`,
      gt`Camera access was denied for this app. Open Settings to enable it.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        { text: gt`Open Settings`, onPress: () => void Linking.openSettings() },
      ],
    );
  };

  const handleBarcodeScanned = ({ data }: { readonly data: string }) => {
    if (lockedRef.current || !cameraActive) return;
    lockedRef.current = true;
    const accepted = props.onScanData(data);
    if (accepted) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setScanning(false);
      lockedRef.current = false;
      return;
    }
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    if (cooldownRef.current !== null) clearTimeout(cooldownRef.current);
    cooldownRef.current = setTimeout(() => {
      cooldownRef.current = null;
      lockedRef.current = false;
    }, REJECT_COOLDOWN_MS);
  };

  return (
    <Pressable
      accessibilityRole={cameraActive ? undefined : "button"}
      accessibilityLabel={cameraActive ? undefined : props.scanLabel}
      disabled={cameraActive}
      onPress={() => void handleStartScan()}
      className={cn(
        "overflow-hidden rounded-[24px] border-continuous",
        light ? "bg-white" : "bg-black",
      )}
      style={{ height: SCAN_CARD_HEIGHT }}
    >
      <Svg accessibilityElementsHidden height="100%" style={StyleSheet.absoluteFill} width="100%">
        <Defs>
          <RadialGradient id={gradientId} cx="50%" cy="50%" r="50%">
            <Stop offset="0%" stopColor={light ? "#f4f4f5" : "#2e2e2e"} />
            <Stop offset="100%" stopColor={light ? "#d9d9dc" : "#0e0e0e"} />
          </RadialGradient>
        </Defs>
        <Rect fill={`url(#${gradientId})`} height="100%" width="100%" />
      </Svg>

      {cameraActive ? (
        <>
          <CameraView
            active
            barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
            onBarcodeScanned={handleBarcodeScanned}
            style={StyleSheet.absoluteFill}
          />
          <FrostedCutout
            cutoutTop={SCAN_RETICLE_TOP}
            cutoutWidth={SCAN_RETICLE_SIZE}
            cutoutHeight={SCAN_RETICLE_SIZE}
            cutoutRadius={SCAN_RETICLE_RADIUS}
            appearance={light ? "light" : "dark"}
          />
        </>
      ) : null}

      <View
        pointerEvents="none"
        className="absolute inset-x-0 items-center gap-3 px-4"
        style={{ top: SCAN_RETICLE_TOP }}
      >
        <View
          className={cn(
            "items-center justify-center gap-2 border-continuous border-[3px]",
            light ? "border-black/70" : "border-white/80",
          )}
          style={{
            borderRadius: SCAN_RETICLE_RADIUS,
            height: SCAN_RETICLE_SIZE,
            width: SCAN_RETICLE_SIZE,
          }}
        >
          {cameraActive ? null : (
            <>
              <SymbolView
                name="qrcode.viewfinder"
                size={40}
                tintColorClassName={light ? "accent-black/60" : "accent-white/70"}
                type="monochrome"
                weight="light"
              />
              <Text
                className={cn("font-t3-medium text-sm", light ? "text-black/70" : "text-white/80")}
              >
                <T>Tap to scan</T>
              </Text>
            </>
          )}
        </View>
        <Text
          numberOfLines={2}
          className={cn("text-center text-xs", light ? "text-black/70" : "text-white/80")}
        >
          {props.hint}
        </Text>
      </View>

      {cameraActive ? (
        <View className="absolute top-3 right-3">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Pause camera`}
            onPress={() => setScanning(false)}
            className="rounded-full bg-black/60 px-3 py-1.5 active:opacity-70"
          >
            <Text className="text-xs font-t3-medium text-white">
              <T>Stop</T>
            </Text>
          </Pressable>
        </View>
      ) : null}
    </Pressable>
  );
}
