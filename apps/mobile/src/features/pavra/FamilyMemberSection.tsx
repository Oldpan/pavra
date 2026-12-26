import { useFormattingLocale } from "../../i18n/formattingLocale";
import {
  encodeFamilyCode,
  familyErrorCode,
  parseFamilyCode,
  parseFamilyKey,
  PAVRA_FAMILY_KEY_PREFIX,
} from "@t3tools/client-runtime/pavra/family";
import {
  PAVRA_FAMILY_NAME_MAX,
  type PavraFamilyAvatar,
  type PavraFamilyDevice,
  type PavraFamilyInvitation,
  type PavraFamilyInviteInfo,
  type PavraFamilySession,
} from "@t3tools/contracts/pavraFamily";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { part, plural, T, useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { Keyboard, Platform, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { Notice } from "../../components/ui/Notice";
import { useDeadlinePassed, useNowMinuteMs } from "../../lib/clock";
import { SettingsSection } from "../settings/components/SettingsSection";
import {
  createFamilyAsyncGuard,
  defaultMobileFamilyDeviceLabel,
  describeFamilyTarget,
  familyErrorMessage,
  familyNameErrorMessage,
  formatFamilyCodeDisplay,
  formatFamilyTimestamp,
  isIsoExpired,
  isLastFamilyDevice,
  otherFamilyDevices,
  parseStoredFamilyLocation,
  shortIdentifier,
  validateFamilyName,
} from "./family.logic";
import { FamilyInvitationSheet } from "./FamilyInvitationSheet";
import {
  FamilyAvatarPicker,
  FamilyConfirmDeviceSheet,
  FamilyEditProfileSheet,
} from "./FamilyMemberSheets";
import { FamilyQrCode } from "./FamilyQrCode";
import { FamilyQrScanner } from "./FamilyQrScanner";
import { resetMemberFamilyChatRuntime } from "./familyChatRuntime";
import {
  getMobileFamilyClient,
  getMobileFamilySessionState,
  readMobileFamilyLocation,
  setMobileFamilySessionState,
} from "./familySessionStore";

const PENDING_POLL_MS = 4_000;
const MAX_PENDING_POLL_ATTEMPTS = 180;

type SettledCall<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: unknown };

async function settleCall<T>(run: () => Promise<T>): Promise<SettledCall<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return { ok: false, error };
  }
}

function encodePendingQrCode(code: string): string | null {
  try {
    return encodeFamilyCode(code);
  } catch {
    return null;
  }
}

function parseDeadlineMs(iso: string | null): number | null {
  if (iso === null) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

type MemberPhase =
  | { readonly kind: "loading" }
  | {
      readonly kind: "offline";
      readonly origin: string | null;
      readonly message: string;
      readonly canClearLocal: boolean;
    }
  | { readonly kind: "signedOut" }
  | {
      readonly kind: "pending";
      readonly origin: string | null;
      readonly session: Extract<PavraFamilySession, { readonly state: "pending" }>;
    }
  | {
      readonly kind: "active";
      readonly origin: string | null;
      readonly session: Extract<PavraFamilySession, { readonly state: "active" }>;
    };

type StatusBanner = {
  readonly tone: "default" | "danger";
  readonly message: string;
};

/** Mounted only while the Family route is focused and in the foreground; unmounting clears sensitive state and invalidates open dialogs. */
export function FamilyMemberSection(props: {
  readonly screenActive: boolean;
  readonly refreshToken: number;
  readonly onJoinedActive?: () => void;
  readonly onSignedOut?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const familyService = getMobileFamilyClient();
  const deviceLabel = defaultMobileFamilyDeviceLabel(Platform.OS);

  const [phase, setPhase] = useState<MemberPhase>({ kind: "loading" });
  const [banner, setBanner] = useState<StatusBanner | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // Join / claim input state (strictly in memory; never written to disk or logs).
  const [rawKeyInput, setRawKeyInput] = useState("");
  const [parsedInvitation, setParsedInvitation] = useState<PavraFamilyInvitation | null>(null);
  const [joinName, setJoinName] = useState("");
  const [joinAvatar, setJoinAvatar] = useState<PavraFamilyAvatar>(null);
  const [joinError, setJoinError] = useState<string | null>(null);

  // Active member sheets & transient errors.
  const [editProfileOpen, setEditProfileOpen] = useState(false);
  const [editProfileError, setEditProfileError] = useState<string | null>(null);
  const [deviceInvite, setDeviceInvite] = useState<PavraFamilyInvitation | null>(null);
  const [confirmDeviceOpen, setConfirmDeviceOpen] = useState(false);
  const [confirmDeviceError, setConfirmDeviceError] = useState<string | null>(null);

  const activeInvitesCount = phase.kind === "active" ? phase.session.invites.length : 0;
  const nowMs = useNowMinuteMs(props.screenActive && activeInvitesCount > 0);

  const pendingSession = phase.kind === "pending" ? phase.session : null;
  const pendingDeviceId = pendingSession?.deviceId ?? null;
  const pendingDeadlineMs = parseDeadlineMs(pendingSession?.expiresAt ?? null);
  const pendingExpired = useDeadlinePassed(pendingDeadlineMs);

  const parsedDeadlineMs = parseDeadlineMs(parsedInvitation?.expiresAt ?? null);
  const parsedExpired = useDeadlinePassed(parsedDeadlineMs);

  const guardRef = useRef(createFamilyAsyncGuard());
  const activeMutationTokenRef = useRef<number | null>(null);
  const pollInFlightRef = useRef(false);
  const phaseRef = useRef<MemberPhase>(phase);
  const restoredOnceRef = useRef(false);
  const liveRef = useRef({ mounted: true, screenActive: props.screenActive });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep latest active flag in a ref for async callbacks and confirmation dialogs.
  useEffect(() => {
    liveRef.current = { mounted: true, screenActive: props.screenActive };
  }, [props.screenActive]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Invalidate in-flight checks and open dialogs on unmount (blur/background/tab switch).
  useEffect(() => {
    liveRef.current = { ...liveRef.current, mounted: true };
    return () => {
      liveRef.current = { ...liveRef.current, mounted: false };
      activeMutationTokenRef.current = null;
      pollInFlightRef.current = false;
      guardRef.current.invalidate();
    };
  }, []);

  const updatePhase = (next: MemberPhase) => {
    phaseRef.current = next;
    setPhase(next);
    if (next.kind === "active") {
      setMobileFamilySessionState("active");
    } else if (next.kind === "pending") {
      setMobileFamilySessionState("pending");
    } else if (next.kind === "signedOut") {
      setMobileFamilySessionState("signedOut");
    } else if (next.kind === "offline" && getMobileFamilySessionState() !== "active") {
      setMobileFamilySessionState("offline");
    }
  };

  const resetActiveSheets = () => {
    setEditProfileOpen(false);
    setEditProfileError(null);
    setDeviceInvite(null);
    setConfirmDeviceOpen(false);
    setConfirmDeviceError(null);
  };

  const clearRawInvitationInput = () => {
    setRawKeyInput("");
    setParsedInvitation(null);
    setJoinError(null);
  };

  const isMutating = () =>
    activeMutationTokenRef.current !== null &&
    guardRef.current.isCurrent(activeMutationTokenRef.current);

  const enterOffline = (origin: string | null, message: string, canClearLocal: boolean) => {
    resetActiveSheets();
    setBanner(null);
    updatePhase({ kind: "offline", origin, message, canClearLocal });
  };

  const applySignedOut = (notice: StatusBanner | null) => {
    resetMemberFamilyChatRuntime();
    resetActiveSheets();
    clearRawInvitationInput();
    updatePhase({ kind: "signedOut" });
    setBanner(notice);
    props.onSignedOut?.();
  };

  const applySession = (
    session: PavraFamilySession,
    origin: string | null,
    options?: {
      readonly hadSession?: boolean;
      readonly fromCancel?: boolean;
      readonly fromJoin?: boolean;
    },
  ) => {
    if (session.state === "signedOut") {
      applySignedOut(
        options?.hadSession && !options.fromCancel
          ? {
              tone: "danger",
              message: gt`Your family access ended or this device was removed.`,
            }
          : null,
      );
      return;
    }
    setBanner(null);
    clearRawInvitationInput();
    if (session.state === "pending") {
      resetActiveSheets();
      updatePhase({ kind: "pending", origin, session });
    } else {
      const becameActiveFromPending = phaseRef.current.kind === "pending";
      if (becameActiveFromPending) {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      }
      const { invitation, ...profile } = session;
      updatePhase({ kind: "active", origin, session: profile });
      if (invitation && liveRef.current.screenActive) {
        setDeviceInvite(invitation);
      } else if (!session.invites.some((invite) => invite.kind === "device")) {
        setDeviceInvite(null);
      }
      if (options?.fromJoin === true || becameActiveFromPending) {
        props.onJoinedActive?.();
      }
    }
  };

  const runRestoreOrRecheck = async (mode: "initial" | "recheck"): Promise<boolean> => {
    if (!liveRef.current.screenActive || isMutating() || pollInFlightRef.current) return false;
    pollInFlightRef.current = true;
    const token = guardRef.current.current();
    const currentPhase = phaseRef.current;

    const readOutcome = await settleCall(readMobileFamilyLocation);
    if (!liveRef.current.mounted || !guardRef.current.isCurrent(token)) {
      pollInFlightRef.current = false;
      return false;
    }
    if (!readOutcome.ok) {
      // Never default a failed storage read to signedOut (would allow overwriting existing identity).
      pollInFlightRef.current = false;
      enterOffline(null, familyErrorMessage("unavailable", m), false);
      return false;
    }

    const storedRaw = readOutcome.value;
    if (storedRaw === null) {
      pollInFlightRef.current = false;
      const hadSession = currentPhase.kind === "active" || currentPhase.kind === "pending";
      if (mode === "initial" || currentPhase.kind !== "signedOut" || hadSession) {
        applySignedOut(
          hadSession
            ? {
                tone: "danger",
                message: gt`Your family access ended or this device was removed.`,
              }
            : null,
        );
      }
      return false;
    }

    const storedOrigin = parseStoredFamilyLocation(storedRaw)?.origin ?? null;
    const hadStoredSession =
      storedOrigin !== null || currentPhase.kind === "active" || currentPhase.kind === "pending";

    const outcome = await settleCall(() => familyService.restore());
    pollInFlightRef.current = false;
    if (!liveRef.current.mounted || !guardRef.current.isCurrent(token)) return false;

    if (!outcome.ok) {
      const code = familyErrorCode(outcome.error);
      if (code === "revoked") {
        guardRef.current.invalidate();
        applySignedOut({ tone: "danger", message: familyErrorMessage("revoked", m) });
        return false;
      }
      enterOffline(storedOrigin, familyErrorMessage(code, m), storedOrigin !== null);
      return false;
    }

    applySession(outcome.value, storedOrigin, { hadSession: hadStoredSession });
    return outcome.value.state === "pending";
  };

  const onActiveOrRefresh = useEffectEvent((_refreshToken: number) => {
    const needsInitial =
      !restoredOnceRef.current ||
      phaseRef.current.kind === "loading" ||
      phaseRef.current.kind === "offline";
    restoredOnceRef.current = true;
    void runRestoreOrRecheck(needsInitial ? "initial" : "recheck");
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Restore saved family location on mount and recheck revocation on focus, resume, or manual refresh.
  useEffect(() => {
    if (!props.screenActive) return;
    onActiveOrRefresh(props.refreshToken);
  }, [props.screenActive, props.refreshToken]);

  const pollPendingOnce = useEffectEvent(async (): Promise<boolean> => {
    if (pendingDeadlineMs !== null && Date.now() >= pendingDeadlineMs) return false;
    return await runRestoreOrRecheck("recheck");
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Bounded sequential polling for pending device confirmation while visible and active.
  useEffect(() => {
    if (pendingDeviceId === null || !props.screenActive || pendingExpired) return;
    let cancelled = false;
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const scheduleNext = () => {
      if (cancelled || attempts >= MAX_PENDING_POLL_ATTEMPTS) return;
      timer = setTimeout(() => {
        timer = null;
        if (cancelled) return;
        attempts += 1;
        void pollPendingOnce().then((keepPolling) => {
          if (!cancelled && keepPolling) scheduleNext();
        });
      }, PENDING_POLL_MS);
    };

    scheduleNext();
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [pendingDeviceId, props.screenActive, pendingExpired]);

  const applyParsedInput = (raw: string): boolean => {
    const trimmed = raw.trim();
    if (!trimmed) {
      setParsedInvitation(null);
      setJoinError(null);
      return false;
    }
    const invitation = parseFamilyKey(trimmed);
    if (invitation !== null) {
      setRawKeyInput("");
      setParsedInvitation(invitation);
      setJoinError(
        isIsoExpired(invitation.expiresAt, Date.now())
          ? gt`This invitation has expired. Ask for a new one.`
          : null,
      );
      return true;
    }
    if (parseFamilyCode(trimmed) !== null) {
      setParsedInvitation(null);
      setJoinError(
        gt`That is an 8-digit device confirmation code. Scan or paste a family invitation key first.`,
      );
      return false;
    }
    setParsedInvitation(null);
    setJoinError(gt`This is not a valid Pavra family invitation key.`);
    return false;
  };

  const handlePasteKey = async () => {
    Keyboard.dismiss();
    const outcome = await settleCall(() => Clipboard.getStringAsync());
    if (!liveRef.current.mounted || !liveRef.current.screenActive) return;
    if (!outcome.ok) {
      setJoinError(gt`Could not read from clipboard.`);
      return;
    }
    const value = outcome.value.trim();
    if (!value) {
      setJoinError(gt`Clipboard is empty.`);
      return;
    }
    applyParsedInput(value);
  };

  const handleSubmitJoinOrClaim = async () => {
    if (parsedInvitation === null || !liveRef.current.screenActive || isMutating()) return;
    Keyboard.dismiss();
    if (isIsoExpired(parsedInvitation.expiresAt, Date.now())) {
      setJoinError(gt`This invitation has expired. Ask for a new one.`);
      return;
    }

    let request: () => Promise<PavraFamilySession>;
    let actionName: "join" | "claim";
    if (parsedInvitation.kind === "join") {
      const checked = validateFamilyName(joinName);
      if (!checked.ok) {
        setJoinError(
          checked.reason === "empty"
            ? gt`Enter a nickname to join.`
            : familyNameErrorMessage(checked.reason, m),
        );
        return;
      }
      actionName = "join";
      const invitation = parsedInvitation;
      const profile = { name: checked.value, avatar: joinAvatar, label: deviceLabel };
      request = () => familyService.join(invitation, profile);
    } else {
      actionName = "claim";
      const invitation = parsedInvitation;
      request = () => familyService.claim(invitation, deviceLabel);
    }

    const origin = parsedInvitation.origin;
    const token = guardRef.current.begin();
    activeMutationTokenRef.current = token;
    setBusyAction(actionName);
    setJoinError(null);

    const outcome = await settleCall(request);
    if (activeMutationTokenRef.current === token) activeMutationTokenRef.current = null;
    if (!liveRef.current.mounted || !guardRef.current.isCurrent(token)) return;
    setBusyAction(null);
    if (!outcome.ok) {
      setJoinError(familyErrorMessage(familyErrorCode(outcome.error), m));
      return;
    }
    applySession(outcome.value, origin, { fromJoin: actionName === "join" });
  };

  const handleMemberCommand = async (
    actionName: string,
    run: () => Promise<PavraFamilySession>,
    options?: {
      readonly onFailure?: (message: string) => void;
      readonly isLogout?: boolean;
    },
  ): Promise<boolean> => {
    if (!liveRef.current.mounted || isMutating()) return false;
    const token = guardRef.current.begin();
    activeMutationTokenRef.current = token;
    setBusyAction(actionName);
    if (!options?.onFailure) setBanner(null);

    const currentOrigin =
      phaseRef.current.kind === "active" || phaseRef.current.kind === "pending"
        ? phaseRef.current.origin
        : null;

    const outcome = await settleCall(run);
    if (!liveRef.current.mounted || !guardRef.current.isCurrent(token)) return false;
    const failure = outcome.ok ? null : familyErrorCode(outcome.error);
    // Keep the mutation locked while a status check distinguishes a denied action from revocation.
    const recheck =
      failure === "denied" || (options?.isLogout && failure === "invalid")
        ? await settleCall(() => familyService.restore())
        : null;
    if (activeMutationTokenRef.current === token) activeMutationTokenRef.current = null;
    if (!liveRef.current.mounted || !guardRef.current.isCurrent(token)) return false;
    setBusyAction(null);

    if (!outcome.ok) {
      const code = failure ?? "unavailable";
      if (code === "revoked") {
        guardRef.current.invalidate();
        applySignedOut(
          options?.isLogout ? null : { tone: "danger", message: familyErrorMessage("revoked", m) },
        );
        return false;
      }

      if (recheck !== null) {
        if (!recheck.ok) {
          const recheckCode = familyErrorCode(recheck.error);
          if (recheckCode === "revoked") {
            guardRef.current.invalidate();
            applySignedOut(
              options?.isLogout
                ? null
                : { tone: "danger", message: familyErrorMessage("revoked", m) },
            );
            return false;
          }
          enterOffline(currentOrigin, familyErrorMessage(recheckCode, m), currentOrigin !== null);
          return false;
        }
        if (recheck.value.state === "signedOut") {
          applySignedOut(
            options?.isLogout
              ? null
              : {
                  tone: "danger",
                  message: gt`Your family access ended or this device was removed.`,
                },
          );
          return false;
        }
        applySession(recheck.value, currentOrigin, { hadSession: true });
      }

      const message = familyErrorMessage(code, m);
      if (options?.onFailure) {
        options.onFailure(message);
      } else if (code === "unavailable") {
        enterOffline(currentOrigin, message, currentOrigin !== null);
      } else {
        setBanner({ tone: "danger", message });
      }
      return false;
    }

    applySession(outcome.value, currentOrigin, {
      hadSession: true,
      fromCancel: options?.isLogout === true,
    });
    return true;
  };

  const confirmMemberAction = (options: {
    readonly title: string;
    readonly message: string;
    readonly confirmText: string;
    readonly onConfirm: () => void;
  }) => {
    const dialogToken = guardRef.current.current();
    const expectedKind = phase.kind;
    const expectedDeviceId =
      phase.kind === "active" || phase.kind === "pending" ? phase.session.deviceId : null;
    Keyboard.dismiss();
    void Dialog.confirm({
      title: options.title,
      message: options.message,
      confirmText: options.confirmText,
      destructive: true,
      onConfirm: () => {
        const current = phaseRef.current;
        const currentDeviceId =
          current.kind === "active" || current.kind === "pending" ? current.session.deviceId : null;
        if (
          !liveRef.current.mounted ||
          !guardRef.current.isCurrent(dialogToken) ||
          current.kind !== expectedKind ||
          currentDeviceId !== expectedDeviceId
        ) {
          return;
        }
        options.onConfirm();
      },
    });
  };

  const handleCancelPending = () => {
    if (phase.kind !== "pending") return;
    const deviceId = phase.session.deviceId;
    confirmMemberAction({
      title: gt`Cancel device sign-in?`,
      message: gt`This confirmation code will stop working and you will need a new device invitation to add this device.`,
      confirmText: gt`Cancel sign-in`,
      onConfirm: () => {
        void handleMemberCommand(
          "logout",
          () => familyService.send({ action: "logout", deviceId }),
          { isLogout: true },
        );
      },
    });
  };

  const handleRevokeOwnInvite = (invite: PavraFamilyInviteInfo) => {
    if (phase.kind !== "active") return;
    const deviceId = phase.session.deviceId;
    confirmMemberAction({
      title: gt`Revoke device invitation?`,
      message: gt`This invitation key will stop working immediately.`,
      confirmText: gt({ context: "verb, revoke an invitation" })`Revoke`,
      onConfirm: () => {
        void handleMemberCommand(`revokeInvite:${invite.id}`, () =>
          familyService.send({ action: "revokeInvite", deviceId, inviteId: invite.id }),
        );
      },
    });
  };

  const handleRevokeOtherDevice = (device: PavraFamilyDevice) => {
    if (phase.kind !== "active") return;
    const deviceId = phase.session.deviceId;
    confirmMemberAction({
      title: gt`Remove ${{ device: device.label }}?`,
      message: gt`${{ device: device.label }} will immediately lose access to your family profile.`,
      confirmText: gt({ context: "verb, remove a device" })`Remove`,
      onConfirm: () => {
        void handleMemberCommand(`revokeDevice:${device.id}`, () =>
          familyService.send({ action: "revokeDevice", deviceId, targetId: device.id }),
        );
      },
    });
  };

  const handleSignOut = () => {
    if (phase.kind !== "active") return;
    const { deviceId, member } = phase.session;
    const lastDevice = isLastFamilyDevice(member, deviceId);
    confirmMemberAction({
      title: lastDevice ? gt`Sign out and leave family?` : gt`Sign out this device?`,
      message: lastDevice
        ? gt`This is your only registered device. Signing out will remove your family profile and cancel any pending device invitations. You will need a new invitation from the host to rejoin.`
        : gt`This device will lose access immediately. Your other registered devices will stay signed in.`,
      confirmText: lastDevice ? gt`Sign out and leave` : gt`Sign out`,
      onConfirm: () => {
        void handleMemberCommand(
          "logout",
          () => familyService.send({ action: "logout", deviceId }),
          { isLogout: true },
        );
      },
    });
  };

  const handleForgetOfflineSession = () => {
    if (phase.kind !== "offline" || !phase.canClearLocal) return;
    const offlineOrigin = phase.origin;
    confirmMemberAction({
      title: gt`Clear saved family host?`,
      message: gt`This clears the saved family on this device only. To revoke its registration, remove it from another signed-in device or ask the host to remove it.`,
      confirmText: gt`Clear on this device`,
      onConfirm: () => {
        const token = guardRef.current.begin();
        activeMutationTokenRef.current = token;
        setBusyAction("clearLocal");
        void settleCall(() => familyService.forgetLocal()).then((outcome) => {
          if (activeMutationTokenRef.current === token) activeMutationTokenRef.current = null;
          if (!liveRef.current.mounted || !guardRef.current.isCurrent(token)) return;
          setBusyAction(null);
          if (!outcome.ok) {
            enterOffline(offlineOrigin, familyErrorMessage("unavailable", m), true);
            return;
          }
          // Clearing local storage never revokes on the host, so do not show a revoked banner.
          applySignedOut(null);
        });
      },
    });
  };

  const pendingQrValue = useMemo(
    () => (phase.kind === "pending" ? encodePendingQrCode(phase.session.code) : null),
    [phase],
  );

  const parsedTarget = useMemo(
    () => (parsedInvitation ? describeFamilyTarget(parsedInvitation.origin) : null),
    [parsedInvitation],
  );

  if (phase.kind === "loading") {
    return (
      <View className="items-center gap-3 py-10">
        <AppActivityIndicator />
        <Text textRole="footnote" className="text-foreground-muted">
          <T>Checking family profile…</T>
        </Text>
      </View>
    );
  }

  if (phase.kind === "offline") {
    const target = phase.origin ? describeFamilyTarget(phase.origin) : null;
    return (
      <View className="gap-4">
        <Notice tone="danger" icon="exclamationmark.triangle" message={phase.message} />
        {target ? (
          <View className="gap-1 rounded-2xl border border-border bg-card p-4">
            <Text textRole="footnote" className="font-t3-medium text-foreground">
              <T>Saved family host</T>
            </Text>
            <Text textRole="caption" className="font-mono text-foreground-muted">
              {gt`Host ${{ hostId: target.shortHostId }}`}
            </Text>
            <Text textRole="caption" className="text-foreground-muted">
              {target.relayHost}
            </Text>
          </View>
        ) : null}
        <Button
          fullWidth
          tone="primary"
          icon="arrow.clockwise"
          label={gt`Retry connection`}
          disabled={busyAction !== null}
          onPress={() => {
            updatePhase({ kind: "loading" });
            void runRestoreOrRecheck("initial");
          }}
        />
        {phase.canClearLocal ? (
          <Button
            fullWidth
            tone="secondary"
            label={gt`Clear saved host on this device`}
            loading={busyAction === "clearLocal"}
            disabled={busyAction !== null && busyAction !== "clearLocal"}
            onPress={handleForgetOfflineSession}
          />
        ) : null}
      </View>
    );
  }

  if (phase.kind === "pending") {
    const target = phase.origin ? describeFamilyTarget(phase.origin) : null;
    return (
      <View className="gap-5">
        {banner ? (
          <Notice tone={banner.tone} icon="exclamationmark.triangle" message={banner.message} />
        ) : null}

        <View className="gap-4 rounded-2xl border border-border bg-card p-4">
          <View className="gap-1">
            <Text textRole="headline" className="font-t3-bold text-foreground">
              <T>Waiting for confirmation</T>
            </Text>
            <Text textRole="footnote" className="text-foreground-muted">
              <T>
                On a device already signed into your family profile, open Settings → Family and scan
                this QR code or enter the 8-digit code.
              </T>
            </Text>
          </View>

          {pendingExpired ? (
            <Notice
              tone="danger"
              icon="clock"
              message={gt`This confirmation code expired. Cancel and claim a new device invitation.`}
            />
          ) : props.screenActive ? (
            <>
              {pendingQrValue ? (
                <FamilyQrCode
                  value={pendingQrValue}
                  size={200}
                  accessibilityLabel={gt`QR code for device confirmation`}
                />
              ) : null}
              <View className="items-center gap-1 rounded-2xl bg-subtle px-4 py-3">
                <Text textRole="caption" className="text-foreground-muted">
                  <T>Confirmation code</T>
                </Text>
                <Text
                  accessibilityLabel={gt`Confirmation code ${{ code: formatFamilyCodeDisplay(phase.session.code) }}`}
                  className="font-mono text-2xl font-t3-bold tracking-widest text-foreground"
                >
                  {formatFamilyCodeDisplay(phase.session.code)}
                </Text>
                <Text textRole="caption" className="text-foreground-muted">
                  {gt`Expires ${{ time: formatFamilyTimestamp(phase.session.expiresAt, locale) }} · Refreshes automatically`}
                </Text>
              </View>
            </>
          ) : null}

          {target ? (
            <Text textRole="caption" className="font-mono text-foreground-muted">
              {gt`Host ${{ hostId: target.shortHostId }} · ${{ relay: target.relayHost }}`}
            </Text>
          ) : null}
        </View>

        <View className="gap-3">
          {!pendingExpired ? (
            <Button
              fullWidth
              tone="secondary"
              icon="arrow.clockwise"
              label={gt`Check status now`}
              disabled={busyAction !== null}
              onPress={() => void runRestoreOrRecheck("recheck")}
            />
          ) : null}
          <Button
            fullWidth
            tone="danger"
            icon="xmark"
            label={gt`Cancel request`}
            loading={busyAction === "logout"}
            disabled={busyAction !== null && busyAction !== "logout"}
            onPress={handleCancelPending}
          />
        </View>
      </View>
    );
  }

  if (phase.kind === "active") {
    const { deviceId, member, invites } = phase.session;
    const target = phase.origin ? describeFamilyTarget(phase.origin) : null;
    const otherDevices = otherFamilyDevices(member, deviceId);
    const currentDevice = member.devices.find((device) => device.id === deviceId);
    const isLast = isLastFamilyDevice(member, deviceId);
    const deviceCount = member.devices.length;

    return (
      <View className="gap-5">
        {banner ? (
          <Notice
            tone={banner.tone}
            icon="exclamationmark.triangle"
            message={banner.message}
            onDismiss={() => setBanner(null)}
          />
        ) : null}

        <View className="gap-3.5 rounded-2xl border border-border bg-card p-4">
          <View className="flex-row items-center gap-3.5">
            <View className="size-13 items-center justify-center rounded-full bg-subtle">
              {member.avatar ? (
                <Text style={{ fontSize: 28 }}>{member.avatar}</Text>
              ) : (
                <SymbolView name="person.crop.circle" size={28} tintColorClassName="accent-icon" />
              )}
            </View>
            <View className="min-w-0 flex-1 gap-0.5">
              <Text textRole="headline" className="font-t3-bold text-foreground" numberOfLines={1}>
                {member.name}
              </Text>
              <Text textRole="caption" className="text-foreground-muted">
                {gt`Family member · Joined ${{ date: formatFamilyTimestamp(member.joinedAt, locale) }}`}
              </Text>
              {target ? (
                <Text
                  textRole="caption"
                  className="font-mono text-foreground-muted"
                  numberOfLines={1}
                >
                  {gt`Host ${{ hostId: target.shortHostId }}`}
                </Text>
              ) : null}
            </View>
          </View>

          <View className="rounded-xl bg-subtle px-3 py-2.5">
            <Text textRole="caption" className="text-foreground-muted">
              <T>
                Family identity only. No host T3 environment access is required or granted. The host
                owner can view and intervene in tasks run through the family service.
              </T>
            </Text>
          </View>

          <Button
            fullWidth
            tone="secondary"
            icon="pencil"
            label={gt`Edit profile`}
            disabled={busyAction !== null}
            onPress={() => {
              setEditProfileError(null);
              setEditProfileOpen(true);
            }}
          />
        </View>

        <SettingsSection
          title={gt`${plural(
            { count: deviceCount },
            {
              one: part`My devices (${{ count: deviceCount }})`,
              other: part`My devices (${{ count: deviceCount }})`,
            },
          )}`}
          footer={gt`Add another phone or computer, then confirm its 8-digit code from an active device.`}
        >
          {currentDevice ? (
            <View className="flex-row items-center justify-between gap-3 px-4 py-3">
              <View className="min-w-0 flex-1 flex-row items-center gap-3">
                <SymbolView name="iphone" size={20} tintColorClassName="accent-primary-text" />
                <View className="min-w-0 flex-1 gap-0.5">
                  <Text
                    textRole="body"
                    className="font-t3-medium text-foreground"
                    numberOfLines={1}
                  >
                    {gt`${{ device: currentDevice.label }} · This device`}
                  </Text>
                  <Text textRole="caption" className="text-foreground-muted">
                    {gt`Added ${{ date: formatFamilyTimestamp(currentDevice.addedAt, locale) }} · #${{ id: shortIdentifier(currentDevice.id) }}`}
                  </Text>
                </View>
              </View>
            </View>
          ) : null}

          {otherDevices.map((device) => {
            const actionId = `revokeDevice:${device.id}`;
            return (
              <View
                key={device.id}
                className="flex-row items-center justify-between gap-3 px-4 py-3"
              >
                <View className="min-w-0 flex-1 flex-row items-center gap-3">
                  <SymbolView name="iphone" size={20} tintColorClassName="accent-icon-muted" />
                  <View className="min-w-0 flex-1 gap-0.5">
                    <Text textRole="body" className="text-foreground" numberOfLines={1}>
                      {device.label}
                    </Text>
                    <Text textRole="caption" className="text-foreground-muted">
                      {gt`Added ${{ date: formatFamilyTimestamp(device.addedAt, locale) }} · #${{ id: shortIdentifier(device.id) }}`}
                    </Text>
                  </View>
                </View>
                <Button
                  size="compact"
                  tone="danger"
                  label={gt({ context: "verb, remove a device" })`Remove`}
                  loading={busyAction === actionId}
                  disabled={busyAction !== null && busyAction !== actionId}
                  onPress={() => handleRevokeOtherDevice(device)}
                />
              </View>
            );
          })}

          <ListActionRow
            icon="plus"
            label={gt`Invite another device`}
            description={gt`Creates a 10-minute key to add another device`}
            loading={busyAction === "inviteDevice"}
            disabled={busyAction !== null && busyAction !== "inviteDevice"}
            onPress={() => {
              Keyboard.dismiss();
              void handleMemberCommand("inviteDevice", () =>
                familyService.send({ action: "inviteDevice", deviceId }),
              );
            }}
          />

          <ListActionRow
            icon="qrcode.viewfinder"
            label={gt`Confirm new device`}
            description={gt`Scan QR code or enter the 8-digit code shown on your new device`}
            disabled={busyAction !== null}
            onPress={() => {
              Keyboard.dismiss();
              setConfirmDeviceError(null);
              setConfirmDeviceOpen(true);
            }}
          />
        </SettingsSection>

        {invites.length > 0 ? (
          <SettingsSection
            title={gt`Pending device invitations`}
            footer={gt`Only one active device invitation is kept at a time.`}
          >
            {invites.map((invite) => {
              const expired = isIsoExpired(invite.expiresAt, nowMs);
              const actionId = `revokeInvite:${invite.id}`;
              return (
                <View
                  key={invite.id}
                  className="flex-row items-center justify-between gap-3 px-4 py-3"
                >
                  <View className="min-w-0 flex-1 gap-0.5">
                    <Text textRole="body" className="text-foreground">
                      <T>Device invitation</T>
                    </Text>
                    <Text textRole="caption" className="text-foreground-muted">
                      {expired
                        ? gt`Expired · #${{ id: shortIdentifier(invite.id) }}`
                        : gt`Expires ${{ time: formatFamilyTimestamp(invite.expiresAt, locale) }} · #${{ id: shortIdentifier(invite.id) }}`}
                    </Text>
                  </View>
                  <Button
                    size="compact"
                    tone="danger"
                    label={gt({ context: "verb, revoke an invitation" })`Revoke`}
                    loading={busyAction === actionId}
                    disabled={busyAction !== null && busyAction !== actionId}
                    onPress={() => handleRevokeOwnInvite(invite)}
                  />
                </View>
              );
            })}
          </SettingsSection>
        ) : null}

        <View className="gap-2">
          <Button
            fullWidth
            tone="danger"
            label={isLast ? gt`Sign out and leave family` : gt`Sign out this device`}
            loading={busyAction === "logout"}
            disabled={busyAction !== null && busyAction !== "logout"}
            onPress={handleSignOut}
          />
          {isLast ? (
            <Text textRole="caption" className="px-1 text-center text-foreground-muted">
              <T>
                This is your last registered device. Signing out removes your family profile until
                you receive a new invitation.
              </T>
            </Text>
          ) : null}
        </View>

        {editProfileOpen ? (
          <FamilyEditProfileSheet
            initialName={member.name}
            initialAvatar={member.avatar}
            busy={busyAction === "profile"}
            error={editProfileError}
            onSave={(profile) =>
              handleMemberCommand(
                "profile",
                () =>
                  familyService.send({
                    action: "profile",
                    deviceId,
                    name: profile.name,
                    avatar: profile.avatar,
                  }),
                { onFailure: setEditProfileError },
              )
            }
            onClose={() => {
              setEditProfileOpen(false);
              setEditProfileError(null);
            }}
          />
        ) : null}

        {deviceInvite && props.screenActive ? (
          <FamilyInvitationSheet
            invitation={deviceInvite}
            onClose={() => {
              setDeviceInvite(null);
              void runRestoreOrRecheck("recheck");
            }}
          />
        ) : null}

        {confirmDeviceOpen ? (
          <FamilyConfirmDeviceSheet
            active={props.screenActive}
            busy={busyAction === "confirm"}
            error={confirmDeviceError}
            onConfirm={(code) =>
              handleMemberCommand(
                "confirm",
                () => familyService.send({ action: "confirm", deviceId, code }),
                { onFailure: setConfirmDeviceError },
              )
            }
            onClose={() => {
              setConfirmDeviceOpen(false);
              setConfirmDeviceError(null);
            }}
          />
        ) : null}
      </View>
    );
  }

  // Signed-out flow: scan or paste invitation key -> review target & permissions -> join or claim.
  const joinNameValidation = validateFamilyName(joinName);

  return (
    <View className="gap-5">
      {banner ? (
        <Notice
          tone={banner.tone}
          icon="exclamationmark.triangle"
          message={banner.message}
          onDismiss={() => setBanner(null)}
        />
      ) : null}

      {parsedInvitation === null ? (
        <>
          <View className="gap-1 px-1">
            <Text textRole="headline" className="font-t3-bold text-foreground">
              <T>Join a Pavra family</T>
            </Text>
            <Text textRole="footnote" className="text-foreground-muted">
              <T>Scan or paste a family invitation key. No T3 environment pairing is required.</T>
            </Text>
          </View>

          <FamilyQrScanner
            active={props.screenActive && busyAction === null}
            scanLabel={gt`Scan family invitation QR code`}
            hint={gt`Scan a family invitation or device invitation QR code.`}
            onScanData={applyParsedInput}
          />

          <View className="gap-2.5">
            <View className="flex-row items-center justify-between gap-2 px-1">
              <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                <T>Or paste invitation key</T>
              </Text>
              <Button
                size="compact"
                tone="text"
                icon="doc.on.doc"
                label={gt`Paste`}
                onPress={() => void handlePasteKey()}
              />
            </View>
            <AppTextInput
              accessibilityLabel={gt`Family invitation key`}
              placeholder={`${PAVRA_FAMILY_KEY_PREFIX}…`}
              secureTextEntry
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="go"
              value={rawKeyInput}
              onChangeText={(next) => {
                setRawKeyInput(next);
                if (joinError) setJoinError(null);
              }}
              onSubmitEditing={() => applyParsedInput(rawKeyInput)}
            />
            {joinError ? (
              <Notice tone="danger" icon="exclamationmark.triangle" message={joinError} />
            ) : null}
            <Button
              fullWidth
              tone="primary"
              label={gt`Review invitation`}
              disabled={rawKeyInput.trim().length === 0}
              onPress={() => {
                Keyboard.dismiss();
                applyParsedInput(rawKeyInput);
              }}
            />
          </View>
        </>
      ) : (
        <View className="gap-4">
          <View className="gap-2.5 rounded-2xl border border-border bg-card p-4">
            <View className="flex-row items-center justify-between gap-2">
              <Text textRole="headline" className="font-t3-bold text-foreground">
                {parsedInvitation.kind === "join"
                  ? gt`Family invitation`
                  : gt`Add this device to your family`}
              </Text>
              <Button
                size="compact"
                tone="text"
                label={gt`Change`}
                disabled={busyAction !== null}
                onPress={clearRawInvitationInput}
              />
            </View>

            {parsedTarget ? (
              <View className="gap-0.5 rounded-xl bg-subtle px-3 py-2.5">
                <Text textRole="caption" className="font-t3-medium text-foreground">
                  {gt`Target host ${{ hostId: parsedTarget.shortHostId }}`}
                </Text>
                <Text textRole="caption" className="font-mono text-foreground-muted">
                  {parsedTarget.relayHost}
                </Text>
                <Text textRole="caption" className="text-foreground-muted">
                  {parsedExpired
                    ? gt`Expired`
                    : gt`Expires ${{ time: formatFamilyTimestamp(parsedInvitation.expiresAt, locale) }}`}
                </Text>
              </View>
            ) : null}

            <View className="gap-1.5 rounded-xl border border-border bg-grouped-card px-3 py-2.5">
              <View className="flex-row items-center gap-2">
                <SymbolView
                  name="exclamationmark.shield"
                  size={16}
                  tintColorClassName="accent-icon"
                />
                <Text textRole="footnote" className="font-t3-medium text-foreground">
                  <T>Permissions & visibility</T>
                </Text>
              </View>
              <Text textRole="caption" className="leading-relaxed text-foreground-muted">
                {parsedInvitation.kind === "join"
                  ? gt`You are joining as a family member only. This does not pair a T3 environment or grant access to the host's private chats, memory, or machine controls. The host owner can view and intervene in tasks run through the family service.`
                  : gt`After continuing, an already signed-in device must confirm this device with an 8-digit code. Only your family identity is linked, with no host T3 environment access.`}
              </Text>
            </View>
          </View>

          {parsedInvitation.kind === "join" ? (
            <View className="gap-4 rounded-2xl border border-border bg-card p-4">
              <View className="gap-2">
                <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                  <T>Nickname</T>
                </Text>
                <AppTextInput
                  accessibilityLabel={gt`Nickname`}
                  placeholder={gt`How the family should see you`}
                  maxLength={PAVRA_FAMILY_NAME_MAX}
                  returnKeyType="done"
                  editable={busyAction === null}
                  value={joinName}
                  onChangeText={(next) => {
                    setJoinName(next);
                    if (joinError) setJoinError(null);
                  }}
                  onSubmitEditing={() => {
                    if (joinNameValidation.ok && !parsedExpired) void handleSubmitJoinOrClaim();
                  }}
                />
              </View>

              <FamilyAvatarPicker
                value={joinAvatar}
                disabled={busyAction !== null}
                onChange={setJoinAvatar}
              />
            </View>
          ) : null}

          {joinError ? (
            <Notice tone="danger" icon="exclamationmark.triangle" message={joinError} />
          ) : null}

          <Button
            fullWidth
            tone="primary"
            icon={parsedInvitation.kind === "join" ? "person.fill.checkmark" : "iphone"}
            label={parsedInvitation.kind === "join" ? gt`Join family` : gt`Continue on this device`}
            loading={busyAction === "join" || busyAction === "claim"}
            disabled={
              busyAction !== null ||
              parsedExpired ||
              (parsedInvitation.kind === "join" && !joinNameValidation.ok)
            }
            onPress={() => void handleSubmitJoinOrClaim()}
          />
        </View>
      )}
    </View>
  );
}
