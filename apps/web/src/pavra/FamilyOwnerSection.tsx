import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { encodeFamilyKey } from "@t3tools/client-runtime/pavra/family";
import {
  extractFamilyOwnerRoster,
  familyAdminErrorCode,
  INITIAL_FAMILY_COORDINATOR_SELECTION,
  reconcileFamilyCoordinatorSelection,
  resolveFamilyCoordinators,
  resolveFamilyCoordinatorSelection,
  selectFamilyCoordinator,
  type FamilyCoordinatorHost,
  type FamilyCoordinatorSelectionSnapshot,
  type FamilyCoordinatorSelectionState,
  type FamilyCoordinatorUnavailableReason,
  type FamilyOwnerRosterState,
  type ResolvedFamilyCoordinators,
} from "@t3tools/client-runtime/pavra/familyHosts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PavraFamilyAdminInput,
  PavraFamilyAdminResult,
  PavraFamilyDevice,
  PavraFamilyInvitation,
  PavraFamilyInviteInfo,
  PavraFamilyMember,
} from "@t3tools/contracts/pavraFamily";
import { Link } from "@tanstack/react-router";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import {
  KeyRoundIcon,
  LaptopIcon,
  MessagesSquareIcon,
  PlusIcon,
  ShieldAlertIcon,
  Trash2Icon,
  UserMinusIcon,
} from "lucide-react";
import { useContext, useEffect, useEffectEvent, useRef, useState } from "react";

import { SettingsSection } from "~/components/settings/settingsLayout";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Spinner } from "~/components/ui/spinner";
import { toastManager } from "~/components/ui/toast";
import { useNowSecond } from "~/hooks/useNowSecond";
import { useClientSettings } from "~/hooks/useSettings";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { useEnvironments } from "~/state/environments";
import { projectEnvironment } from "~/state/projects";
import { textDirection } from "~/textDirection";
import { formatExpiresInLabel } from "@t3tools/client-runtime/relative-time";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import {
  familyAdminEnvironmentIdsKey,
  familyAdminPermissionsAtom,
  runPavraFamilyAdmin,
} from "./familyClient";
import { familyErrorMessage } from "./familyCopy";
import { isIsoExpired, isLastMemberDevice, isRevealedInvitationStillActive } from "./familyLogic";
import { FAMILY_CHATS_PAGE_PATH } from "./familyRoutes";
import { FamilyGatewayAdminSection } from "./FamilyGatewayAdminSection";
import { FamilyAvatarBadge, FamilyConfirmAlertDialog, FamilyQrCodeCard } from "./FamilySharedUi";

type OwnerConfirmAction =
  | { readonly kind: "revokeInvite"; readonly invite: PavraFamilyInviteInfo }
  | { readonly kind: "revokeMember"; readonly member: PavraFamilyMember }
  | {
      readonly kind: "revokeDevice";
      readonly member: PavraFamilyMember;
      readonly device: PavraFamilyDevice;
    };

export function FamilyOwnerSection() {
  const gt = useGT();
  const { environments } = useEnvironments();
  const idsKey = familyAdminEnvironmentIdsKey(environments);
  const permissions = useAtomValue(familyAdminPermissionsAtom(idsKey));
  const coordinators = resolveFamilyCoordinators(
    environments.map((environment, index) => ({
      environmentId: environment.environmentId,
      label: environment.label,
      connection: environment.connection,
      serverConfig: environment.serverConfig,
      canAdmin: permissions[index] === true,
      enabled: environment.entry.enabled,
      unsupportedReason: environment.entry.unsupportedReason,
    })),
  );
  const [selectionState, setSelectionState] = useState<FamilyCoordinatorSelectionState>(() =>
    reconcileFamilyCoordinatorSelection(INITIAL_FAMILY_COORDINATOR_SELECTION, coordinators),
  );
  const nextSelectionState = reconcileFamilyCoordinatorSelection(selectionState, coordinators);
  if (nextSelectionState !== selectionState) {
    setSelectionState(nextSelectionState);
  }
  const selectionView = resolveFamilyCoordinatorSelection(nextSelectionState, coordinators);

  if (!coordinators.hasAnyCoordinator && selectionView.kind !== "unavailable") {
    return null;
  }

  const handleSelectCoordinator = (environmentId: EnvironmentId) => {
    setSelectionState(selectFamilyCoordinator(coordinators, environmentId));
  };

  const titleAction =
    selectionView.kind === "active" ? (
      selectionView.eligible.length > 1 ? (
        <Select
          value={selectionView.coordinator.environmentId}
          onValueChange={(next) => {
            if (next !== null) handleSelectCoordinator(next);
          }}
        >
          <SelectTrigger
            size="sm"
            className="w-auto max-w-64"
            aria-label={gt`Family coordinator host`}
          >
            <SelectValue>
              {(value: EnvironmentId) => {
                const target = selectionView.eligible.find((item) => item.environmentId === value);
                if (!target) return null;
                return (
                  <span className="truncate" dir={textDirection(target.displayName)}>
                    {target.displayName}
                  </span>
                );
              }}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {selectionView.eligible.map((target) => (
              <SelectItem key={target.environmentId} value={target.environmentId}>
                <span className="truncate" dir={textDirection(target.displayName)}>
                  {target.displayName}
                </span>
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      ) : (
        <Badge size="sm" variant="secondary">
          <span
            className="max-w-64 truncate"
            dir={textDirection(selectionView.coordinator.displayName)}
          >
            {selectionView.coordinator.displayName}
          </span>
        </Badge>
      )
    ) : selectionView.kind === "unavailable" ? (
      <Badge size="sm" variant="secondary">
        <span className="max-w-64 truncate" dir={textDirection(selectionView.selected.displayName)}>
          {selectionView.selected.displayName}
        </span>
      </Badge>
    ) : undefined;

  return (
    <SettingsSection
      id="family-management"
      title={gt`Family management`}
      description={gt`Invite family members, review active devices, and revoke access on your coordinator host.`}
      titleAction={titleAction}
      variant="plain"
    >
      {selectionView.kind === "active" ? (
        // Keyed by coordinator id so invitations, members, and confirmations never bleed across hosts.
        <FamilyOwnerCoordinatorPanel
          key={selectionView.coordinator.environmentId}
          coordinator={selectionView.coordinator}
        />
      ) : selectionView.kind === "choose" ? (
        <OwnerChooseCoordinatorPanel
          coordinators={selectionView.eligible}
          onSelect={handleSelectCoordinator}
        />
      ) : selectionView.kind === "unavailable" ? (
        <OwnerSelectedUnavailableNotice
          reason={selectionView.reason}
          selected={selectionView.selected}
          alternatives={selectionView.alternatives}
          onSelectAlternative={handleSelectCoordinator}
        />
      ) : (
        <OwnerUnavailableNotice coordinators={selectionView.coordinators} />
      )}
    </SettingsSection>
  );
}

function OwnerChooseCoordinatorPanel({
  coordinators,
  onSelect,
}: {
  readonly coordinators: readonly FamilyCoordinatorHost[];
  readonly onSelect: (environmentId: EnvironmentId) => void;
}) {
  return (
    <div className="grid gap-3 rounded-xl border border-border/80 bg-card/40 p-4">
      <p className="text-sm text-foreground">
        <T>Choose a coordinator host to manage its family members and invitations.</T>
      </p>
      <div className="flex flex-wrap items-center gap-2">
        {coordinators.map((target) => (
          <Button
            key={target.environmentId}
            type="button"
            size="sm"
            variant="outline"
            onClick={() => onSelect(target.environmentId)}
          >
            <span className="max-w-64 truncate" dir={textDirection(target.displayName)}>
              {target.displayName}
            </span>
          </Button>
        ))}
      </div>
    </div>
  );
}

function OwnerSelectedUnavailableNotice({
  reason,
  selected,
  alternatives,
  onSelectAlternative,
}: {
  readonly reason: FamilyCoordinatorUnavailableReason;
  readonly selected: FamilyCoordinatorSelectionSnapshot;
  readonly alternatives: readonly FamilyCoordinatorHost[];
  readonly onSelectAlternative: (environmentId: EnvironmentId) => void;
}) {
  return (
    <div className="grid gap-3">
      {reason === "denied" ? (
        <Alert variant="warning">
          <ShieldAlertIcon aria-hidden />
          <AlertDescription>
            <T>
              This connection does not have access-management permissions on{" "}
              <Var>{selected.displayName}</Var>.
            </T>
          </AlertDescription>
        </Alert>
      ) : reason === "unsupported" ? (
        <Alert variant="info">
          <AlertDescription>
            <T>
              Update <Var>{selected.displayName}</Var> to enable family member management.
            </T>
          </AlertDescription>
        </Alert>
      ) : reason === "removed" ? (
        <Alert variant="warning">
          <ShieldAlertIcon aria-hidden />
          <AlertDescription>
            <T>
              <Var>{selected.displayName}</Var> is no longer available.
            </T>
          </AlertDescription>
        </Alert>
      ) : (
        <Alert variant="info">
          <AlertDescription>
            <T>
              Reconnect <Var>{selected.displayName}</Var> to invite or manage family members.
            </T>
          </AlertDescription>
        </Alert>
      )}

      {alternatives.length > 0 ? (
        <div className="grid gap-2.5 rounded-xl border border-border/80 bg-card/40 p-3.5">
          <p className="text-xs leading-relaxed text-muted-foreground">
            {reason === "removed" ? (
              <T>Choose another connected coordinator host to continue.</T>
            ) : (
              <T>
                Stay on this host to resume automatically when it becomes available again, or choose
                another coordinator host.
              </T>
            )}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {alternatives.map((target) => (
              <Button
                key={target.environmentId}
                type="button"
                size="sm"
                variant="outline"
                onClick={() => onSelectAlternative(target.environmentId)}
              >
                <span className="max-w-64 truncate" dir={textDirection(target.displayName)}>
                  {target.displayName}
                </span>
              </Button>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function OwnerUnavailableNotice({
  coordinators,
}: {
  readonly coordinators: ResolvedFamilyCoordinators;
}) {
  const firstDenied = coordinators.denied[0];
  if (firstDenied) {
    return (
      <Alert variant="warning">
        <ShieldAlertIcon aria-hidden />
        <AlertDescription>
          <T>
            This connection does not have access-management permissions on{" "}
            <Var>{firstDenied.displayName}</Var>.
          </T>
        </AlertDescription>
      </Alert>
    );
  }
  const firstUnsupported = coordinators.unsupported[0];
  if (firstUnsupported) {
    return (
      <Alert variant="info">
        <AlertDescription>
          <T>
            Update <Var>{firstUnsupported.displayName}</Var> to enable family member management.
          </T>
        </AlertDescription>
      </Alert>
    );
  }
  const firstOffline = coordinators.offline[0];
  if (!firstOffline) return null;
  return (
    <Alert variant="info">
      <AlertDescription>
        <T>
          Reconnect <Var>{firstOffline.displayName}</Var> to invite or manage family members.
        </T>
      </AlertDescription>
    </Alert>
  );
}

function FamilyOwnerCoordinatorPanel({
  coordinator,
}: {
  readonly coordinator: FamilyCoordinatorHost;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const ownerWindow = useOwnerWindow();
  const nowMs = useNowSecond();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);

  const [data, setData] = useState<FamilyOwnerRosterState | null>(null);
  const [revealedInvitation, setRevealedInvitation] = useState<PavraFamilyInvitation | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<OwnerConfirmAction | null>(null);

  const generationRef = useRef(0);
  const mountedRef = useRef(true);
  const mutationInFlightRef = useRef(false);
  const refreshInFlightRef = useRef(false);
  const abortControllerRef = useRef<AbortController | null>(null);

  const describeAdminFailure = (cause: unknown): string => {
    const code = familyAdminErrorCode(cause);
    if (code !== null) return familyErrorMessage(code, m);
    return (
      thrownErrorMessage(cause, m) ?? gt`Could not reach the coordinator to update family settings.`
    );
  };

  const applyAdminResult = (next: PavraFamilyAdminResult) => {
    setData(extractFamilyOwnerRoster(next));
    setErrorMessage(null);
    setRevealedInvitation((previous) => {
      if (next.invitation !== undefined) return next.invitation;
      return isRevealedInvitationStillActive(previous, next.invites) ? previous : null;
    });
  };

  const clearRestrictedState = () => {
    setData(null);
    setRevealedInvitation(null);
    setConfirmAction(null);
  };

  const onRosterSettled = useEffectEvent(
    (
      gen: number,
      clearManualBusy: boolean,
      result: Awaited<ReturnType<typeof runPavraFamilyAdmin>>,
    ) => {
      if (!mountedRef.current || gen !== generationRef.current) return;
      refreshInFlightRef.current = false;
      setLoading(false);
      if (clearManualBusy) setBusyAction(null);

      if (result._tag === "Success") {
        applyAdminResult(result.value);
        return;
      }
      if (isAtomCommandInterrupted(result)) return;
      const cause = squashAtomCommandFailure(result);
      if (familyAdminErrorCode(cause) === "denied") {
        clearRestrictedState();
      }
      setErrorMessage(describeAdminFailure(cause));
    },
  );

  const fetchRoster = (clearManualBusy: boolean) => {
    if (mutationInFlightRef.current || refreshInFlightRef.current) return;
    if (
      !registry.get(projectEnvironment.pavraFamilyAdmin.permissionAtom(coordinator.environmentId))
    ) {
      return;
    }
    const gen = generationRef.current;
    refreshInFlightRef.current = true;
    void runPavraFamilyAdmin(
      registry,
      coordinator.environmentId,
      { action: "list" },
      abortControllerRef.current?.signal,
    ).then((result) => onRosterSettled(gen, clearManualBusy, result));
  };

  const handleManualRefresh = () => {
    if (mutationInFlightRef.current || refreshInFlightRef.current) return;
    if (
      !registry.get(projectEnvironment.pavraFamilyAdmin.permissionAtom(coordinator.environmentId))
    ) {
      clearRestrictedState();
      setErrorMessage(familyErrorMessage("denied", m));
      return;
    }
    setBusyAction("refresh");
    fetchRoster(true);
  };

  const startRefresh = useEffectEvent(() => {
    fetchRoster(false);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the coordinator family roster on mount and aborts in-flight RPCs on unmount
  useEffect(() => {
    mountedRef.current = true;
    const controller = new AbortController();
    abortControllerRef.current = controller;
    startRefresh();
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
      refreshInFlightRef.current = false;
      mutationInFlightRef.current = false;
      controller.abort();
      if (abortControllerRef.current === controller) abortControllerRef.current = null;
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes family members and invites when the owning window regains focus
  useEffect(() => {
    const onFocus = () => startRefresh();
    const onVisibility = () => {
      if (ownerWindow.document.visibilityState === "visible") startRefresh();
    };
    ownerWindow.addEventListener("focus", onFocus);
    ownerWindow.document.addEventListener("visibilitychange", onVisibility);
    return () => {
      ownerWindow.removeEventListener("focus", onFocus);
      ownerWindow.document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [ownerWindow]);

  const runMutation = async (
    actionKey: string,
    input: PavraFamilyAdminInput,
    successToast: string | null,
  ) => {
    if (mutationInFlightRef.current) return;
    if (
      !registry.get(projectEnvironment.pavraFamilyAdmin.permissionAtom(coordinator.environmentId))
    ) {
      clearRestrictedState();
      setErrorMessage(familyErrorMessage("denied", m));
      return;
    }
    const gen = ++generationRef.current;
    refreshInFlightRef.current = false;
    mutationInFlightRef.current = true;
    setBusyAction(actionKey);
    setErrorMessage(null);

    const result = await runPavraFamilyAdmin(
      registry,
      coordinator.environmentId,
      input,
      abortControllerRef.current?.signal,
    );

    if (!mountedRef.current || gen !== generationRef.current) return;
    mutationInFlightRef.current = false;
    setBusyAction(null);
    setConfirmAction(null);

    if (result._tag === "Success") {
      applyAdminResult(result.value);
      if (successToast !== null) {
        toastManager.add({ type: "success", title: successToast });
      }
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const cause = squashAtomCommandFailure(result);
    if (familyAdminErrorCode(cause) === "denied") {
      clearRestrictedState();
    }
    setErrorMessage(describeAdminFailure(cause));
  };

  const handleConfirmDestructive = () => {
    if (confirmAction === null) return;
    if (confirmAction.kind === "revokeInvite") {
      void runMutation(
        `revokeInvite:${confirmAction.invite.id}`,
        { action: "revokeInvite", inviteId: confirmAction.invite.id },
        gt`Invitation revoked`,
      );
      return;
    }
    if (confirmAction.kind === "revokeMember") {
      void runMutation(
        `revokeMember:${confirmAction.member.id}`,
        { action: "revokeMember", memberId: confirmAction.member.id },
        gt`Family member removed`,
      );
      return;
    }
    void runMutation(
      `revokeDevice:${confirmAction.device.id}`,
      {
        action: "revokeDevice",
        memberId: confirmAction.member.id,
        deviceId: confirmAction.device.id,
      },
      gt`Device revoked`,
    );
  };

  const busy = busyAction !== null;
  const members = data?.members ?? [];
  const invites = data?.invites ?? [];
  const memberNameById = new Map(members.map((member) => [member.id, member.name] as const));
  const revealedKey = revealedInvitation ? encodeFamilyKey(revealedInvitation) : null;

  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            disabled={busy || loading}
            aria-busy={busyAction === "invite"}
            onClick={() => void runMutation("invite", { action: "invite" }, null)}
          >
            <PlusIcon aria-hidden />
            <T>Create one-time invitation</T>
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            aria-busy={busyAction === "refresh"}
            onClick={handleManualRefresh}
          >
            <RefreshIcon refreshing={busyAction === "refresh"} size="md" />
            <T>Refresh</T>
          </Button>
          {coordinator.chatSupported ? (
            <Button
              size="sm"
              variant="outline"
              render={
                <Link
                  to={FAMILY_CHATS_PAGE_PATH}
                  search={{ environmentId: coordinator.environmentId }}
                />
              }
            >
              <MessagesSquareIcon aria-hidden />
              <T>Open family chats</T>
            </Button>
          ) : null}
        </div>
        {data ? (
          <span className="text-xs text-muted-foreground">
            {gt`${plural(
              { count: members.length },
              {
                one: part`${{ count: members.length }} member`,
                other: part`${{ count: members.length }} members`,
              },
            )}`}
          </span>
        ) : null}
      </div>

      {errorMessage ? (
        <Alert variant="error">
          <AlertTitle>
            <T>Family management error</T>
          </AlertTitle>
          <AlertDescription>{errorMessage}</AlertDescription>
          <AlertAction>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={handleManualRefresh}
            >
              <T>Retry</T>
            </Button>
          </AlertAction>
        </Alert>
      ) : null}

      {revealedInvitation && revealedKey ? (
        <FamilyQrCodeCard
          value={revealedKey}
          origin={revealedInvitation.origin}
          expiresAt={revealedInvitation.expiresAt}
          qrTitle={gt`Family member invitation QR code`}
          heading={<T>One-time family invitation</T>}
          description={
            <T>
              Share this QR code or key privately with one family member. It can only be claimed
              once.
            </T>
          }
          copyLabel={gt`Copy invitation key`}
          copyTargetName="family-member-invitation-key"
          revealTitle={gt`Family invitation key`}
          revealDescription={gt`Share this one-time key with your family member over a trusted channel.`}
          footerActions={
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setRevealedInvitation(null)}
            >
              <T>Hide</T>
            </Button>
          }
        />
      ) : null}

      {loading && data === null ? (
        <div
          role="status"
          className="flex items-center gap-2 rounded-xl border border-border/70 px-4 py-6 text-sm text-muted-foreground"
        >
          <Spinner className="size-4" />
          <T>Loading family roster…</T>
        </div>
      ) : null}

      {data !== null ? (
        <>
          <div className="grid gap-2">
            <h3 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
              <T>Members</T>
            </h3>
            {members.length === 0 ? (
              <p className="rounded-xl border border-border/70 bg-muted/15 px-4 py-4 text-sm text-muted-foreground">
                <T>No family members yet. Create a one-time invitation to add someone.</T>
              </p>
            ) : (
              <div className="grid gap-3">
                {members.map((member) => (
                  <div
                    key={member.id}
                    className="grid gap-3 rounded-xl border border-border/80 bg-card/40 p-4"
                  >
                    <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-3">
                        <FamilyAvatarBadge avatar={member.avatar} size="md" />
                        <div className="min-w-0">
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <span
                              className="truncate text-sm font-medium text-foreground"
                              dir={textDirection(member.name)}
                            >
                              {member.name}
                            </span>
                            <Badge size="sm" variant="secondary">
                              {gt`${plural(
                                { count: member.devices.length },
                                {
                                  one: part`${{ count: member.devices.length }} device`,
                                  other: part`${{ count: member.devices.length }} devices`,
                                },
                              )}`}
                            </Badge>
                          </div>
                          <p className="text-xs text-muted-foreground">
                            <T>
                              Joined{" "}
                              <Var>{formatDateTimeTimestamp(member.joinedAt, timestampFormat)}</Var>
                            </T>
                          </p>
                        </div>
                      </div>
                      <Button
                        type="button"
                        size="xs"
                        variant="destructive-outline"
                        disabled={busy}
                        onClick={() => setConfirmAction({ kind: "revokeMember", member })}
                      >
                        <UserMinusIcon aria-hidden />
                        <T>Remove member</T>
                      </Button>
                    </div>

                    {member.devices.length > 0 ? (
                      <ul className="divide-y divide-border/70 rounded-lg border border-border/70 bg-background/60">
                        {member.devices.map((device) => (
                          <li
                            key={device.id}
                            className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-3 py-2"
                          >
                            <div className="flex min-w-0 items-center gap-2">
                              <LaptopIcon
                                aria-hidden
                                className="size-3.5 shrink-0 text-muted-foreground"
                              />
                              <div className="min-w-0">
                                <p
                                  className="truncate text-xs font-medium text-foreground"
                                  dir={textDirection(device.label)}
                                >
                                  {device.label}
                                </p>
                                <p className="text-2xs text-muted-foreground">
                                  <T>
                                    Added{" "}
                                    <Var>
                                      {formatDateTimeTimestamp(device.addedAt, timestampFormat)}
                                    </Var>
                                  </T>
                                </p>
                              </div>
                            </div>
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost-destructive"
                              disabled={busy}
                              aria-label={gt`Revoke device ${{ device: device.label }} for ${{ member: member.name }}`}
                              onClick={() =>
                                setConfirmAction({ kind: "revokeDevice", member, device })
                              }
                            >
                              <Trash2Icon aria-hidden />
                              <T context="verb, revokes a member device">Revoke</T>
                            </Button>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="grid gap-2">
            <h3 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
              <T>Pending invitations</T>
            </h3>
            {invites.length === 0 ? (
              <p className="rounded-xl border border-border/70 bg-muted/15 px-4 py-3 text-xs text-muted-foreground">
                <T>No active invitations.</T>
              </p>
            ) : (
              <ul className="divide-y divide-border/70 rounded-xl border border-border/80 bg-card/40">
                {invites.map((invite) => {
                  const expired = isIsoExpired(invite.expiresAt, nowMs);
                  const ownerName =
                    invite.memberId !== null ? (memberNameById.get(invite.memberId) ?? null) : null;
                  return (
                    <li
                      key={invite.id}
                      className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-3.5 py-2.5"
                    >
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <KeyRoundIcon
                          aria-hidden
                          className="size-3.5 shrink-0 text-muted-foreground"
                        />
                        <span className="text-xs font-medium text-foreground">
                          {invite.kind === "join" ? (
                            <T>Member invitation</T>
                          ) : ownerName ? (
                            <T>
                              Device invitation for <Var>{ownerName}</Var>
                            </T>
                          ) : (
                            <T>Device invitation</T>
                          )}
                        </span>
                        <Badge size="sm" variant={expired ? "error" : "secondary"}>
                          {formatExpiresInLabel(invite.expiresAt, nowMs, m)}
                        </Badge>
                      </div>
                      <Button
                        type="button"
                        size="xs"
                        variant="destructive-outline"
                        disabled={busy}
                        onClick={() => setConfirmAction({ kind: "revokeInvite", invite })}
                      >
                        <T context="verb, revokes a pending invitation">Revoke</T>
                      </Button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
          {coordinator.gatewaySupported ? (
            <FamilyGatewayAdminSection coordinator={coordinator} members={members} />
          ) : null}
        </>
      ) : null}

      <OwnerConfirmDialog
        action={confirmAction}
        busy={busy}
        onConfirm={handleConfirmDestructive}
        onClose={() => setConfirmAction(null)}
      />
    </div>
  );
}

function OwnerConfirmDialog({
  action,
  busy,
  onConfirm,
  onClose,
}: {
  readonly action: OwnerConfirmAction | null;
  readonly busy: boolean;
  readonly onConfirm: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  if (action === null) return null;

  if (action.kind === "revokeInvite") {
    return (
      <FamilyConfirmAlertDialog
        open
        title={gt`Revoke this invitation?`}
        description={gt`Anyone holding this invitation key will no longer be able to join or add a device with it.`}
        confirmLabel={gt`Revoke invitation`}
        busy={busy}
        onConfirm={onConfirm}
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
      />
    );
  }

  if (action.kind === "revokeMember") {
    return (
      <FamilyConfirmAlertDialog
        open
        title={gt`Remove ${{ member: action.member.name }} from the family?`}
        description={gt`All of ${{ member: action.member.name }}'s signed-in devices and pending invitations will lose access immediately.`}
        confirmLabel={gt`Remove member`}
        busy={busy}
        onConfirm={onConfirm}
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
      />
    );
  }

  const lastDevice = isLastMemberDevice(action.member);
  return (
    <FamilyConfirmAlertDialog
      open
      title={gt`Revoke ${{ device: action.device.label }}?`}
      description={
        lastDevice
          ? gt`This is ${{ member: action.member.name }}'s last signed-in device. Revoking it will also remove ${{ member: action.member.name }} from the family and cancel their pending invitations.`
          : gt`${{ device: action.device.label }} will lose family access immediately. ${{ member: action.member.name }}'s other devices will stay signed in.`
      }
      confirmLabel={lastDevice ? gt`Revoke and remove member` : gt`Revoke device`}
      busy={busy}
      onConfirm={onConfirm}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    />
  );
}
