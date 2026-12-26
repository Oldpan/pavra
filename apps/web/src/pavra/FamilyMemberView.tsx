import { familyErrorCode, type PavraFamilyLocation } from "@t3tools/client-runtime/pavra/family";
import type {
  PavraFamilyAction,
  PavraFamilyErrorCode,
  PavraFamilyInvitation,
  PavraFamilySession,
} from "@t3tools/contracts/pavraFamily";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import { LaptopIcon, LogOutIcon, PencilIcon, ShieldAlertIcon, Trash2Icon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";

import { Alert, AlertAction, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { Spinner } from "~/components/ui/spinner";
import { toastManager } from "~/components/ui/toast";
import { useClientSettings } from "~/hooks/useSettings";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { textDirection } from "~/textDirection";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { usePavraFamilyRuntime } from "./FamilyContext";
import { familyErrorMessage } from "./familyCopy";
import {
  FamilyJoinPanel,
  type FamilyJoinSubmitInput,
  type FamilySignedOutNotice,
} from "./FamilyJoinPanel";
import {
  canRevokeMemberDevice,
  familyLocationKey,
  isIsoExpired,
  isLastMemberDevice,
  isRevealedInvitationStillActive,
} from "./familyLogic";
import {
  EditProfileDialog,
  FamilyAddDeviceSection,
  FamilyPendingPanel,
  FamilySharedModelsSection,
  MemberConfirmDialog,
  type MemberConfirmAction,
} from "./FamilyMemberPanels";
import { FamilyAvatarBadge, FamilyOriginSummary } from "./FamilySharedUi";
import { useFamilyGatewaySyncState } from "./useFamilyGatewaySync";

type ActiveSession = Extract<PavraFamilySession, { readonly state: "active" }>;
type StoredActiveSession = Omit<ActiveSession, "invitation">;
type PendingSession = Extract<PavraFamilySession, { readonly state: "pending" }>;
type DeviceCommand = Exclude<PavraFamilyAction, { readonly action: "join" | "claim" }>;

type MemberViewState =
  | { readonly kind: "booting" }
  | {
      readonly kind: "restoreError";
      readonly code: PavraFamilyErrorCode;
      readonly origin: string | null;
      readonly deviceId: string | null;
    }
  | { readonly kind: "signedOut"; readonly notice: FamilySignedOutNotice | null }
  | {
      readonly kind: "pending";
      readonly session: PendingSession;
      readonly origin: string | null;
    }
  | {
      readonly kind: "active";
      readonly session: StoredActiveSession;
      readonly origin: string | null;
      readonly revealedInvitation: PavraFamilyInvitation | null;
    };

type SettledSession =
  | { readonly ok: true; readonly session: PavraFamilySession }
  | { readonly ok: false; readonly code: PavraFamilyErrorCode };

type SettledVoid =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: PavraFamilyErrorCode };

function settleSession(run: () => Promise<PavraFamilySession>): Promise<SettledSession> {
  return run().then(
    (session) => ({ ok: true as const, session }),
    (error: unknown) => ({ ok: false as const, code: familyErrorCode(error) }),
  );
}

function settleVoid(run: () => Promise<void>): Promise<SettledVoid> {
  return run().then(
    () => ({ ok: true as const }),
    (error: unknown) => ({ ok: false as const, code: familyErrorCode(error) }),
  );
}

function viewLocationKey(view: MemberViewState): string | null {
  if (view.kind === "active" || view.kind === "pending") {
    return familyLocationKey({ origin: view.origin, deviceId: view.session.deviceId });
  }
  if (view.kind === "restoreError" && view.deviceId !== null) {
    return familyLocationKey({ origin: view.origin, deviceId: view.deviceId });
  }
  return null;
}

export type FamilyMemberViewState = MemberViewState;

export interface FamilyMemberSessionController {
  readonly view: MemberViewState;
  readonly transientError: string | null;
  readonly logoutError: string | null;
  readonly busyAction: string | null;
  readonly confirmAction: MemberConfirmAction | null;
  readonly editProfileOpen: boolean;
  readonly setConfirmAction: (action: MemberConfirmAction | null) => void;
  readonly setEditProfileOpen: (open: boolean) => void;
  readonly dismissSignedOutNotice: () => void;
  readonly hideRevealedInvitation: () => void;
  readonly retryRestore: () => void;
  readonly refresh: () => void;
  readonly markRevoked: () => void;
  readonly submitJoinOrClaim: (
    invitation: PavraFamilyInvitation,
    input: FamilyJoinSubmitInput,
  ) => Promise<string | null>;
  readonly sendDeviceCommand: (options: {
    readonly actionKey: string;
    readonly command: DeviceCommand;
    readonly signedOutNotice: FamilySignedOutNotice;
    readonly successToast?: string;
    readonly inlineError?: boolean;
  }) => Promise<string | null>;
  readonly confirmDestructiveAction: () => void;
  readonly revokedNotice: () => FamilySignedOutNotice;
}

export function useFamilyMemberSession(): FamilyMemberSessionController {
  const gt = useGT();
  const m = useMessages();
  const ownerWindow = useOwnerWindow();
  const { familyApi, readStoredLocation, subscribeStoredLocation, pendingPollIntervalMs } =
    usePavraFamilyRuntime();

  const [view, setView] = useState<MemberViewState>({ kind: "booting" });
  const [transientError, setTransientError] = useState<string | null>(null);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<MemberConfirmAction | null>(null);
  const [editProfileOpen, setEditProfileOpen] = useState(false);

  const viewRef = useRef<MemberViewState>({ kind: "booting" });
  const generationRef = useRef(0);
  const mountedRef = useRef(true);
  const mutationInFlightRef = useRef(false);
  const refreshInFlightRef = useRef(false);
  const pendingStorageSyncRef = useRef(false);
  const expiredCheckedRef = useRef<string | null>(null);

  const commitView = (next: MemberViewState) => {
    viewRef.current = next;
    setView(next);
  };

  const revokedNotice = (): FamilySignedOutNotice => ({
    variant: "warning",
    text: gt`Access on this device was revoked. Ask for a new invitation to join again.`,
  });

  const applySignedOut = (notice: FamilySignedOutNotice | null) => {
    commitView({ kind: "signedOut", notice });
    setTransientError(null);
    setLogoutError(null);
    setConfirmAction(null);
    setEditProfileOpen(false);
    expiredCheckedRef.current = null;
  };

  const applySessionResult = (
    next: PavraFamilySession,
    originHint: string | null,
    signedOutNotice: FamilySignedOutNotice | null,
    previousRevealed: PavraFamilyInvitation | null,
  ) => {
    const origin = originHint ?? readStoredLocation()?.origin ?? null;
    if (next.state === "signedOut") {
      applySignedOut(signedOutNotice);
      return;
    }
    if (next.state === "pending") {
      setTransientError(null);
      setLogoutError(null);
      setEditProfileOpen(false);
      commitView({ kind: "pending", session: next, origin });
      return;
    }
    // Strip the one-time raw invitation from view.session so hiding revealedInvitation leaves no copy in state.
    const { invitation: freshInvitation, ...sanitizedSession } = next;
    const nextRevealed =
      freshInvitation ??
      (isRevealedInvitationStillActive(previousRevealed, next.invites) ? previousRevealed : null);
    setTransientError(null);
    setLogoutError(null);
    expiredCheckedRef.current = null;
    commitView({
      kind: "active",
      session: sanitizedSession,
      origin,
      revealedInvitation: nextRevealed,
    });
  };

  const fetchRestoredSession = async (gen: number, initialSaved: PavraFamilyLocation | null) => {
    let saved = initialSaved;
    for (let pass = 0; pass < 3; pass += 1) {
      refreshInFlightRef.current = true;
      const outcome = await settleSession(() => familyApi.restore());
      if (!mountedRef.current || gen !== generationRef.current) return;
      refreshInFlightRef.current = false;

      if (!outcome.ok) {
        if (outcome.code === "revoked") {
          applySignedOut(revokedNotice());
        } else {
          const current = saved ?? readStoredLocation();
          commitView({
            kind: "restoreError",
            code: outcome.code,
            origin: current?.origin ?? null,
            deviceId: current?.deviceId ?? null,
          });
        }
      } else if (outcome.session.state === "signedOut") {
        applySignedOut(
          saved !== null
            ? {
                variant: "warning",
                text: gt`This device is no longer signed in to the family. Request a new invitation to join again.`,
              }
            : null,
        );
      } else {
        applySessionResult(outcome.session, saved?.origin ?? null, null, null);
      }

      if (!pendingStorageSyncRef.current) return;
      pendingStorageSyncRef.current = false;
      const latest = readStoredLocation();
      if (familyLocationKey(latest) === viewLocationKey(viewRef.current)) return;
      if (latest === null) {
        applySignedOut({
          variant: "info",
          text: gt`This device is no longer signed in to the family. Request a new invitation to join again.`,
        });
        return;
      }
      saved = latest;
    }
  };

  const startRestore = (saved: PavraFamilyLocation | null) => {
    if (mutationInFlightRef.current) return;
    const gen = ++generationRef.current;
    refreshInFlightRef.current = false;
    setBusyAction(null);
    setTransientError(null);
    setLogoutError(null);
    setConfirmAction(null);
    setEditProfileOpen(false);
    commitView({ kind: "booting" });
    void fetchRestoredSession(gen, saved);
  };

  const syncFromStorage = () => {
    const stored = readStoredLocation();
    const currentView = viewRef.current;
    if (familyLocationKey(stored) === viewLocationKey(currentView)) return;

    if (stored === null) {
      if (currentView.kind === "signedOut") return;
      generationRef.current += 1;
      refreshInFlightRef.current = false;
      setBusyAction(null);
      applySignedOut({
        variant: "info",
        text: gt`This device is no longer signed in to the family. Request a new invitation to join again.`,
      });
      return;
    }

    startRestore(stored);
  };

  const finishPendingStorageSync = () => {
    if (!pendingStorageSyncRef.current) return;
    pendingStorageSyncRef.current = false;
    syncFromStorage();
  };

  const onStorageChanged = useEffectEvent(() => {
    if (mutationInFlightRef.current || refreshInFlightRef.current) {
      pendingStorageSyncRef.current = true;
      return;
    }
    syncFromStorage();
  });

  const restoreOnMount = useEffectEvent(() => {
    const gen = ++generationRef.current;
    void fetchRestoredSession(gen, readStoredLocation());
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores any persisted family device session on mount and cancels stale callbacks on unmount
  useEffect(() => {
    mountedRef.current = true;
    restoreOnMount();
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reconciles sign-out or sign-in performed in another tab via storage events
  useEffect(() => subscribeStoredLocation(() => onStorageChanged()), [subscribeStoredLocation]);

  const fetchStatus = async (clearManualBusy: boolean) => {
    const currentView = viewRef.current;
    if (currentView.kind !== "active" && currentView.kind !== "pending") return;
    if (mutationInFlightRef.current || refreshInFlightRef.current) return;
    const gen = generationRef.current;
    refreshInFlightRef.current = true;

    const outcome = await settleSession(() =>
      familyApi.send({ action: "status", deviceId: currentView.session.deviceId }),
    );

    if (!mountedRef.current || gen !== generationRef.current) return;
    refreshInFlightRef.current = false;
    if (clearManualBusy) setBusyAction(null);

    if (!outcome.ok) {
      if (outcome.code === "revoked") {
        applySignedOut(revokedNotice());
        finishPendingStorageSync();
        return;
      }
      if (outcome.code === "invalid" || outcome.code === "conflict") {
        const stored = readStoredLocation();
        if (
          stored === null ||
          stored.deviceId !== currentView.session.deviceId ||
          (currentView.origin !== null && stored.origin !== currentView.origin)
        ) {
          pendingStorageSyncRef.current = false;
          syncFromStorage();
          return;
        }
      }
      setTransientError(familyErrorMessage(outcome.code, m));
      finishPendingStorageSync();
      return;
    }

    if (currentView.kind === "pending" && outcome.session.state === "active") {
      toastManager.add({ type: "success", title: gt`Device confirmed` });
    }

    const signedOutNotice: FamilySignedOutNotice =
      currentView.kind === "pending"
        ? {
            variant: "warning",
            text: gt`This pending device request was cancelled or expired.`,
          }
        : revokedNotice();

    applySessionResult(
      outcome.session,
      currentView.origin,
      signedOutNotice,
      currentView.kind === "active" ? currentView.revealedInvitation : null,
    );
    finishPendingStorageSync();
  };

  const handleManualRefresh = () => {
    if (mutationInFlightRef.current || refreshInFlightRef.current) return;
    setBusyAction("refresh");
    void fetchStatus(true);
  };

  const triggerBackgroundRefresh = useEffectEvent(() => {
    void fetchStatus(false);
  });

  const needsFocusRecheck = view.kind === "active" || view.kind === "pending";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- rechecks family access and revocation whenever the owning window regains focus or visibility
  useEffect(() => {
    if (!needsFocusRecheck) return;
    const onFocus = () => triggerBackgroundRefresh();
    const onVisibility = () => {
      if (ownerWindow.document.visibilityState === "visible") {
        triggerBackgroundRefresh();
      }
    };
    ownerWindow.addEventListener("focus", onFocus);
    ownerWindow.document.addEventListener("visibilitychange", onVisibility);
    return () => {
      ownerWindow.removeEventListener("focus", onFocus);
      ownerWindow.document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [needsFocusRecheck, ownerWindow]);

  const pendingExpiresAt = view.kind === "pending" ? view.session.expiresAt : null;
  const pendingDeviceId = view.kind === "pending" ? view.session.deviceId : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls pending device confirmation status until settled or expired
  useEffect(() => {
    if (pendingExpiresAt === null || pendingDeviceId === null) return;
    const timer = ownerWindow.setInterval(() => {
      if (ownerWindow.document.visibilityState === "hidden") return;
      if (isIsoExpired(pendingExpiresAt, Date.now())) {
        if (expiredCheckedRef.current === pendingDeviceId) return;
        expiredCheckedRef.current = pendingDeviceId;
      }
      triggerBackgroundRefresh();
    }, pendingPollIntervalMs);
    return () => ownerWindow.clearInterval(timer);
  }, [ownerWindow, pendingDeviceId, pendingExpiresAt, pendingPollIntervalMs]);

  const runJoinOrClaim = async (
    invitation: PavraFamilyInvitation,
    input: FamilyJoinSubmitInput,
  ): Promise<string | null> => {
    if (mutationInFlightRef.current) return null;
    const gen = ++generationRef.current;
    refreshInFlightRef.current = false;
    mutationInFlightRef.current = true;
    setBusyAction(input.kind);

    const outcome = await settleSession(() =>
      input.kind === "join"
        ? familyApi.join(invitation, {
            name: input.name,
            avatar: input.avatar,
            label: input.label,
          })
        : familyApi.claim(invitation, input.label),
    );

    mutationInFlightRef.current = false;
    if (!mountedRef.current || gen !== generationRef.current) return null;
    setBusyAction(null);

    if (!outcome.ok) {
      finishPendingStorageSync();
      return familyErrorMessage(outcome.code, m);
    }

    applySessionResult(outcome.session, invitation.origin, null, null);
    if (outcome.session.state === "active") {
      toastManager.add({ type: "success", title: gt`Joined family` });
    }
    finishPendingStorageSync();
    return null;
  };

  const runDeviceCommand = async (options: {
    readonly actionKey: string;
    readonly command: DeviceCommand;
    readonly signedOutNotice: FamilySignedOutNotice;
    readonly successToast?: string;
    readonly inlineError?: boolean;
  }): Promise<string | null> => {
    const currentView = viewRef.current;
    if (currentView.kind !== "active" && currentView.kind !== "pending") return null;
    if (mutationInFlightRef.current) return null;

    const gen = ++generationRef.current;
    refreshInFlightRef.current = false;
    mutationInFlightRef.current = true;
    setBusyAction(options.actionKey);
    if (options.command.action === "logout") {
      setLogoutError(null);
    } else if (!options.inlineError) {
      setTransientError(null);
    }

    const outcome = await settleSession(() => familyApi.send(options.command));

    if (!mountedRef.current || gen !== generationRef.current) {
      mutationInFlightRef.current = false;
      return null;
    }

    if (!outcome.ok) {
      // Server returns "denied" on mutations when this device was revoked; probe status to clear cleanly.
      if (outcome.code === "denied" && options.command.action !== "logout") {
        const probe = await settleSession(() =>
          familyApi.send({ action: "status", deviceId: options.command.deviceId }),
        );
        mutationInFlightRef.current = false;
        if (!mountedRef.current || gen !== generationRef.current) return null;
        setBusyAction(null);
        setConfirmAction(null);
        if (
          (probe.ok && probe.session.state === "signedOut") ||
          (!probe.ok && probe.code === "revoked")
        ) {
          applySignedOut(revokedNotice());
          finishPendingStorageSync();
          return null;
        }
        const message = familyErrorMessage("denied", m);
        if (!options.inlineError) setTransientError(message);
        finishPendingStorageSync();
        return message;
      }

      mutationInFlightRef.current = false;
      setBusyAction(null);
      setConfirmAction(null);

      if (outcome.code === "revoked") {
        applySignedOut(
          options.command.action === "logout" ? options.signedOutNotice : revokedNotice(),
        );
        finishPendingStorageSync();
        return null;
      }
      if (outcome.code === "invalid" || outcome.code === "conflict") {
        const stored = readStoredLocation();
        if (
          stored === null ||
          stored.deviceId !== currentView.session.deviceId ||
          (currentView.origin !== null && stored.origin !== currentView.origin)
        ) {
          pendingStorageSyncRef.current = false;
          syncFromStorage();
          return null;
        }
      }
      const message = familyErrorMessage(outcome.code, m);
      if (options.command.action === "logout") {
        setLogoutError(message);
      } else if (!options.inlineError) {
        setTransientError(message);
      }
      finishPendingStorageSync();
      return message;
    }

    mutationInFlightRef.current = false;
    setBusyAction(null);
    setConfirmAction(null);

    applySessionResult(
      outcome.session,
      currentView.origin,
      options.signedOutNotice,
      currentView.kind === "active" ? currentView.revealedInvitation : null,
    );
    if (outcome.session.state === "active" && options.successToast !== undefined) {
      toastManager.add({ type: "success", title: options.successToast });
    }
    finishPendingStorageSync();
    return null;
  };

  const runForgetLocal = async (expectedLocationKey: string | null) => {
    if (mutationInFlightRef.current) return;
    const stored = readStoredLocation();
    if (stored !== null && familyLocationKey(stored) !== expectedLocationKey) {
      setConfirmAction(null);
      pendingStorageSyncRef.current = false;
      syncFromStorage();
      return;
    }

    const gen = ++generationRef.current;
    refreshInFlightRef.current = false;
    mutationInFlightRef.current = true;
    setBusyAction("forgetLocal");
    if (viewRef.current.kind === "restoreError") {
      setTransientError(null);
    } else {
      setLogoutError(null);
    }

    const outcome = await settleVoid(() => familyApi.forgetLocal());

    mutationInFlightRef.current = false;
    if (!mountedRef.current || gen !== generationRef.current) return;
    setBusyAction(null);
    setConfirmAction(null);

    if (!outcome.ok) {
      if (outcome.code === "conflict") {
        const latestStored = readStoredLocation();
        if (familyLocationKey(latestStored) !== viewLocationKey(viewRef.current)) {
          pendingStorageSyncRef.current = false;
          syncFromStorage();
          return;
        }
      }
      const message = gt`Could not clear the saved family on this device. Try again.`;
      if (viewRef.current.kind === "restoreError") {
        setTransientError(message);
      } else {
        setLogoutError(message);
      }
      finishPendingStorageSync();
      return;
    }

    applySignedOut({
      variant: "warning",
      text: gt`Cleared the saved family on this device. This did not revoke your registration on the host. Use another signed-in device or ask the host owner to remove the old registration.`,
    });
    finishPendingStorageSync();
  };

  const handleConfirmDestructiveAction = () => {
    if (confirmAction === null) return;
    if (confirmAction.kind === "forgetLocal") {
      void runForgetLocal(confirmAction.locationKey);
      return;
    }
    if (view.kind !== "active") return;
    if (confirmAction.kind === "revokeDevice") {
      void runDeviceCommand({
        actionKey: "revokeDevice",
        command: {
          action: "revokeDevice",
          deviceId: view.session.deviceId,
          targetId: confirmAction.device.id,
        },
        signedOutNotice: revokedNotice(),
        successToast: gt`Device removed`,
      });
      return;
    }
    if (confirmAction.kind === "revokeInvite") {
      void runDeviceCommand({
        actionKey: "revokeInvite",
        command: {
          action: "revokeInvite",
          deviceId: view.session.deviceId,
          inviteId: confirmAction.inviteId,
        },
        signedOutNotice: revokedNotice(),
        successToast: gt`Device invitation revoked`,
      });
      return;
    }
    void runDeviceCommand({
      actionKey: "logout",
      command: { action: "logout", deviceId: view.session.deviceId },
      signedOutNotice: {
        variant: "info",
        text: confirmAction.isLastDevice
          ? gt`Signed out and removed your family membership on this host.`
          : gt`You signed out of the family on this device.`,
      },
    });
  };

  const markRevoked = () => {
    const revokedLocationKey = viewLocationKey(viewRef.current);
    generationRef.current += 1;
    refreshInFlightRef.current = false;
    mutationInFlightRef.current = false;
    setBusyAction(null);
    applySignedOut(revokedNotice());
    if (
      revokedLocationKey !== null &&
      familyLocationKey(readStoredLocation()) === revokedLocationKey
    ) {
      void familyApi.forgetLocal().catch(() => undefined);
    }
  };

  return {
    view,
    transientError,
    logoutError,
    busyAction,
    confirmAction,
    editProfileOpen,
    setConfirmAction,
    setEditProfileOpen,
    dismissSignedOutNotice: () => commitView({ kind: "signedOut", notice: null }),
    hideRevealedInvitation: () => {
      const current = viewRef.current;
      if (current.kind === "active") {
        commitView({ ...current, revealedInvitation: null });
      }
    },
    retryRestore: () => startRestore(readStoredLocation()),
    refresh: handleManualRefresh,
    markRevoked,
    submitJoinOrClaim: runJoinOrClaim,
    sendDeviceCommand: runDeviceCommand,
    confirmDestructiveAction: handleConfirmDestructiveAction,
    revokedNotice,
  };
}

export function FamilyMemberSessionBody({
  controller,
  embedded = false,
  footer,
}: {
  readonly controller: FamilyMemberSessionController;
  readonly embedded?: boolean;
  readonly footer?: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const gatewaySync = useFamilyGatewaySyncState();
  const {
    view,
    transientError,
    logoutError,
    busyAction,
    confirmAction,
    editProfileOpen,
    setConfirmAction,
    setEditProfileOpen,
    dismissSignedOutNotice,
    hideRevealedInvitation,
    retryRestore,
    refresh,
    submitJoinOrClaim,
    sendDeviceCommand,
    confirmDestructiveAction,
    revokedNotice,
  } = controller;

  if (view.kind === "booting") {
    return (
      <div
        role="status"
        className="flex items-center justify-center gap-2.5 py-10 text-sm text-muted-foreground"
      >
        <Spinner className="size-4" />
        <T>Checking family membership…</T>
      </div>
    );
  }

  if (view.kind === "restoreError") {
    const busy = busyAction !== null;
    return (
      <>
        <div className="grid gap-4">
          <Alert variant="error">
            <ShieldAlertIcon aria-hidden />
            <AlertTitle>
              <T>Could not restore family session</T>
            </AlertTitle>
            <AlertDescription>{familyErrorMessage(view.code, m)}</AlertDescription>
          </Alert>
          {transientError ? (
            <Alert variant="error">
              <AlertDescription>{transientError}</AlertDescription>
            </Alert>
          ) : null}
          {view.origin ? <FamilyOriginSummary origin={view.origin} /> : null}
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" disabled={busy} onClick={retryRestore}>
              <RefreshIcon size="md" />
              <T>Try again</T>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive-outline"
              disabled={busy}
              aria-busy={busyAction === "forgetLocal"}
              onClick={() =>
                setConfirmAction({
                  kind: "forgetLocal",
                  locationKey: viewLocationKey(view),
                })
              }
            >
              <Trash2Icon aria-hidden />
              <T>Remove from this device</T>
            </Button>
          </div>
        </div>
        <MemberConfirmDialog
          action={confirmAction}
          busy={busy}
          onConfirm={confirmDestructiveAction}
          onClose={() => setConfirmAction(null)}
        />
      </>
    );
  }

  if (view.kind === "signedOut") {
    return (
      <FamilyJoinPanel
        embedded={embedded}
        notice={view.notice}
        busy={busyAction !== null}
        onDismissNotice={dismissSignedOutNotice}
        onSubmit={submitJoinOrClaim}
      />
    );
  }

  if (view.kind === "pending") {
    const busy = busyAction !== null;
    return (
      <>
        <FamilyPendingPanel
          session={view.session}
          origin={view.origin}
          transientError={transientError}
          logoutError={logoutError}
          refreshing={busyAction === "refresh"}
          cancelling={busyAction === "cancelPending"}
          forgetting={busyAction === "forgetLocal"}
          onCheckStatus={refresh}
          onCancel={() =>
            void sendDeviceCommand({
              actionKey: "cancelPending",
              command: { action: "logout", deviceId: view.session.deviceId },
              signedOutNotice: { variant: "info", text: gt`Pending device setup cancelled.` },
            })
          }
          onRequestForgetLocal={() =>
            setConfirmAction({
              kind: "forgetLocal",
              locationKey: viewLocationKey(view),
            })
          }
        />
        <MemberConfirmDialog
          action={confirmAction}
          busy={busy}
          onConfirm={confirmDestructiveAction}
          onClose={() => setConfirmAction(null)}
        />
      </>
    );
  }

  const { session, origin, revealedInvitation } = view;
  const { member, invites } = session;
  const isLastDevice = isLastMemberDevice(member);
  const busy = busyAction !== null;

  return (
    <div className="grid gap-5">
      {transientError ? (
        <Alert variant="warning">
          <AlertTitle>
            <T>Connection issue</T>
          </AlertTitle>
          <AlertDescription>{transientError}</AlertDescription>
          <AlertAction>
            <Button type="button" size="xs" variant="outline" disabled={busy} onClick={refresh}>
              <T>Retry</T>
            </Button>
          </AlertAction>
        </Alert>
      ) : null}

      <section className="grid gap-3 rounded-xl border border-border/80 bg-card/40 p-4">
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <FamilyAvatarBadge avatar={member.avatar} size="lg" />
            <div className="min-w-0 space-y-1">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <h2
                  className="truncate text-base font-semibold text-foreground"
                  dir={textDirection(member.name)}
                >
                  {member.name}
                </h2>
                <Badge size="sm" variant="secondary">
                  <T>Family member</T>
                </Badge>
              </div>
              <p className="text-xs text-muted-foreground">
                <T>
                  Joined <Var>{formatDateTimeTimestamp(member.joinedAt, timestampFormat)}</Var>
                </T>
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              aria-busy={busyAction === "refresh"}
              onClick={refresh}
            >
              <RefreshIcon refreshing={busyAction === "refresh"} size="md" />
              <T>Refresh</T>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => setEditProfileOpen(true)}
            >
              <PencilIcon aria-hidden />
              <T>Edit profile</T>
            </Button>
          </div>
        </div>

        {origin ? <FamilyOriginSummary origin={origin} compact /> : null}

        <p className="text-xs leading-relaxed text-muted-foreground">
          <T>
            This is a Pavra family membership on this device. The host owner can view and intervene
            in tasks run through the family service.
          </T>
        </p>
      </section>

      <FamilySharedModelsSection
        snapshot={gatewaySync.snapshot}
        onSyncNow={() => void gatewaySync.syncNow()}
      />

      <FamilyAddDeviceSection
        invites={invites}
        revealedInvitation={revealedInvitation}
        busyAction={busyAction}
        onCreateDeviceInvite={() =>
          void sendDeviceCommand({
            actionKey: "inviteDevice",
            command: { action: "inviteDevice", deviceId: session.deviceId },
            signedOutNotice: revokedNotice(),
          })
        }
        onHideRevealed={hideRevealedInvitation}
        onRequestRevokeInvite={(inviteId) => setConfirmAction({ kind: "revokeInvite", inviteId })}
        onConfirmCode={(code) =>
          sendDeviceCommand({
            actionKey: "confirm",
            command: { action: "confirm", deviceId: session.deviceId, code },
            signedOutNotice: revokedNotice(),
            successToast: gt`New device confirmed`,
            inlineError: true,
          })
        }
      />

      <section className="grid gap-3 rounded-xl border border-border/80 bg-card/40 p-4">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-medium text-foreground">
            <T>Your devices</T>
          </h3>
          <span className="text-xs text-muted-foreground">
            {gt`${plural(
              { count: member.devices.length },
              {
                one: part`${{ count: member.devices.length }} device`,
                other: part`${{ count: member.devices.length }} devices`,
              },
            )}`}
          </span>
        </div>

        <ul className="divide-y divide-border/70 rounded-lg border border-border/70 bg-background/60">
          {member.devices.map((device) => {
            const isCurrent = device.id === session.deviceId;
            return (
              <li
                key={device.id}
                className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-3 py-2.5"
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <LaptopIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                  <div className="min-w-0">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span
                        className="truncate text-sm font-medium text-foreground"
                        dir={textDirection(device.label)}
                      >
                        {device.label}
                      </span>
                      {isCurrent ? (
                        <Badge size="sm" variant="info">
                          <T>This device</T>
                        </Badge>
                      ) : null}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      <T>
                        Added <Var>{formatDateTimeTimestamp(device.addedAt, timestampFormat)}</Var>
                      </T>
                    </p>
                  </div>
                </div>
                {canRevokeMemberDevice(session.deviceId, device.id) ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="destructive-outline"
                    disabled={busy}
                    onClick={() => setConfirmAction({ kind: "revokeDevice", device })}
                  >
                    <Trash2Icon aria-hidden />
                    <T context="verb, revokes another signed-in device">Remove</T>
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      </section>

      <section className="grid gap-3 rounded-xl border border-border/80 bg-card/40 p-4">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <h3 className="text-sm font-medium text-foreground">
              <T>Sign out on this device</T>
            </h3>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {isLastDevice ? (
                <T>
                  This is your last signed-in device. Signing out will remove your family membership
                  and revoke any pending device invitations.
                </T>
              ) : (
                <T>
                  Signing out removes this device immediately while keeping your other devices
                  signed in.
                </T>
              )}
            </p>
          </div>
          <Button
            type="button"
            size="sm"
            variant="destructive-outline"
            disabled={busy}
            onClick={() => setConfirmAction({ kind: "logout", isLastDevice })}
          >
            <LogOutIcon aria-hidden />
            <T>Sign out</T>
          </Button>
        </div>
        {logoutError ? (
          <Alert variant="warning">
            <AlertDescription>{logoutError}</AlertDescription>
            <AlertAction>
              <Button
                type="button"
                size="xs"
                variant="destructive-outline"
                disabled={busy}
                aria-busy={busyAction === "forgetLocal"}
                onClick={() =>
                  setConfirmAction({
                    kind: "forgetLocal",
                    locationKey: viewLocationKey(view),
                  })
                }
              >
                <T>Remove from this device</T>
              </Button>
            </AlertAction>
          </Alert>
        ) : null}
      </section>

      {footer}

      {editProfileOpen ? (
        <EditProfileDialog
          initialName={member.name}
          initialAvatar={member.avatar}
          busy={busyAction === "profile"}
          onClose={() => {
            if (busyAction !== "profile") setEditProfileOpen(false);
          }}
          onSave={async (name, avatar) => {
            const error = await sendDeviceCommand({
              actionKey: "profile",
              command: { action: "profile", deviceId: session.deviceId, name, avatar },
              signedOutNotice: revokedNotice(),
              successToast: gt`Profile updated`,
              inlineError: true,
            });
            if (error === null) setEditProfileOpen(false);
            return error;
          }}
        />
      ) : null}

      <MemberConfirmDialog
        action={confirmAction}
        busy={busy}
        onConfirm={confirmDestructiveAction}
        onClose={() => setConfirmAction(null)}
      />
    </div>
  );
}

export function FamilyMemberView({ embedded = false }: { readonly embedded?: boolean }) {
  const controller = useFamilyMemberSession();
  return <FamilyMemberSessionBody controller={controller} embedded={embedded} />;
}
