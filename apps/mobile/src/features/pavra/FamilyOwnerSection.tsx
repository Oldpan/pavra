import { useFormattingLocale } from "../../i18n/formattingLocale";
import { RegistryContext } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  extractFamilyOwnerRoster,
  familyAdminErrorCode,
  type FamilyCoordinatorHost,
  type FamilyCoordinatorSelectionView,
  type FamilyCoordinatorUnavailableReason,
  type FamilyOwnerRosterState,
} from "@t3tools/client-runtime/pavra/familyHosts";
import { familyErrorCode } from "@t3tools/client-runtime/pavra/family";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PavraFamilyAdminInput,
  PavraFamilyDevice,
  PavraFamilyInvitation,
  PavraFamilyInviteInfo,
  PavraFamilyMember,
} from "@t3tools/contracts/pavraFamily";
import { part, plural, T, useGT, useMessages } from "gt-react-native";
import { useContext, useEffect, useEffectEvent, useRef, useState } from "react";
import { Keyboard, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { Notice } from "../../components/ui/Notice";
import { useNowMinuteMs } from "../../lib/clock";
import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/components/SettingsSection";
import {
  createFamilyAsyncGuard,
  familyErrorMessage,
  formatFamilyTimestamp,
  isIsoExpired,
  shortIdentifier,
} from "./family.logic";
import { FamilyInvitationSheet } from "./FamilyInvitationSheet";

function HostStatus(props: { name: string; reason: FamilyCoordinatorUnavailableReason }) {
  const gt = useGT();
  const host = props.name;
  const message =
    props.reason === "offline"
      ? gt`${{ host }} is offline. Reconnect to manage family access.`
      : props.reason === "denied"
        ? gt`This device does not have permission to manage family access on ${{ host }}.`
        : props.reason === "removed"
          ? gt`${{ host }} is no longer paired.`
          : gt`Update ${{ host }} to manage family members.`;
  return <Notice icon="info.circle" message={message} />;
}

export function FamilyHostNotice({ hosts }: { readonly hosts: readonly FamilyCoordinatorHost[] }) {
  return (
    <>
      {hosts.map((host) =>
        host.status === "eligible" ? null : (
          <HostStatus key={host.environmentId} name={host.displayName} reason={host.status} />
        ),
      )}
    </>
  );
}

export function FamilyOwnerSection(props: {
  readonly view: FamilyCoordinatorSelectionView;
  readonly onSelect: (id: EnvironmentId) => void;
  readonly refreshToken: number;
  readonly screenActive: boolean;
}) {
  const { view } = props;
  if (view.kind === "none-eligible") return null;
  const selected = view.kind === "active" ? view.coordinator : null;
  const options = view.kind === "unavailable" ? view.alternatives : view.eligible;
  return (
    <View className="gap-5">
      {view.kind === "unavailable" ? (
        <HostStatus name={view.selected.displayName} reason={view.reason} />
      ) : null}
      {options.length > 1 || (!selected && options.length > 0) ? (
        <View className="gap-2">
          <Text textRole="footnote" className="px-1 font-t3-medium text-foreground-muted">
            <T>Coordinator host</T>
          </Text>
          <View className="flex-row flex-wrap gap-2">
            {options.map((entry) => (
              <Chip
                key={entry.environmentId}
                icon="server.rack"
                label={entry.displayName}
                selected={entry.environmentId === selected?.environmentId}
                onPress={() => {
                  Keyboard.dismiss();
                  props.onSelect(entry.environmentId);
                }}
              />
            ))}
          </View>
        </View>
      ) : null}
      {selected ? (
        <FamilyOwnerHostPanel
          key={selected.environmentId}
          host={selected}
          refreshToken={props.refreshToken}
          screenActive={props.screenActive}
        />
      ) : null}
    </View>
  );
}

/** Mounted per selected eligible host while active; unmounts immediately on switch, blur, disconnect, or permission loss. */
function FamilyOwnerHostPanel(props: {
  readonly host: FamilyCoordinatorHost;
  readonly refreshToken: number;
  readonly screenActive: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const registry = useContext(RegistryContext);
  const runAdmin = useAtomCommand(projectEnvironment.pavraFamilyAdmin, { reportFailure: false });
  const environmentId = props.host.environmentId;

  const [data, setData] = useState<FamilyOwnerRosterState | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [activeInvitation, setActiveInvitation] = useState<PavraFamilyInvitation | null>(null);

  const invites = data?.invites ?? [];
  const members = data?.members ?? [];
  const nowMs = useNowMinuteMs(invites.length > 0);

  const guardRef = useRef(createFamilyAsyncGuard());
  const abortRef = useRef<AbortController | null>(null);
  const activeMutationTokenRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Abort in-flight admin RPCs and invalidate open dialogs on unmount.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
      activeMutationTokenRef.current = null;
      guardRef.current.invalidate();
    };
  }, []);

  const describeAdminFailure = (cause: unknown): string => {
    const code = familyAdminErrorCode(cause);
    if (code !== null) return familyErrorMessage(code, m);
    return thrownErrorMessage(cause, m) ?? familyErrorMessage(familyErrorCode(cause), m);
  };

  const hasLivePermission = (): boolean =>
    mountedRef.current &&
    registry.get(projectEnvironment.pavraFamilyAdmin.permissionAtom(environmentId));

  const applyAdminResult = (
    input: PavraFamilyAdminInput,
    result: Awaited<ReturnType<typeof runAdmin>>,
  ) => {
    if (result._tag === "Success") {
      const nextData = result.value;
      setData(extractFamilyOwnerRoster(nextData));
      setErrorMessage(null);
      if (input.action === "invite" && nextData.invitation) {
        setActiveInvitation(nextData.invitation);
      } else if (
        input.action === "revokeInvite" ||
        !nextData.invites.some((invite) => invite.kind === "join")
      ) {
        setActiveInvitation(null);
      }
      return;
    }

    if (!isAtomCommandInterrupted(result)) {
      const cause = squashAtomCommandFailure(result);
      if (input.action === "list" || familyAdminErrorCode(cause) === "denied") {
        guardRef.current.invalidate();
        setData(null);
        setActiveInvitation(null);
      }
      setErrorMessage(describeAdminFailure(cause));
    }
  };

  const executeMutation = async (input: PavraFamilyAdminInput, actionKey: string) => {
    if (!hasLivePermission()) {
      guardRef.current.invalidate();
      setData(null);
      setActiveInvitation(null);
      setErrorMessage(familyErrorMessage("denied", m));
      return;
    }
    if (
      activeMutationTokenRef.current !== null &&
      guardRef.current.isCurrent(activeMutationTokenRef.current)
    ) {
      return;
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const token = guardRef.current.begin();
    activeMutationTokenRef.current = token;
    setBusyKey(actionKey);
    setErrorMessage(null);

    const result = await runAdmin({ environmentId, input }, { signal: controller.signal });

    if (abortRef.current === controller) abortRef.current = null;
    if (activeMutationTokenRef.current === token) activeMutationTokenRef.current = null;
    if (!hasLivePermission() || !guardRef.current.isCurrent(token)) return;
    setBusyKey(null);
    applyAdminResult(input, result);
  };

  const refreshList = async () => {
    if (!hasLivePermission() || activeMutationTokenRef.current !== null) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const token = guardRef.current.current();
    const result = await runAdmin(
      { environmentId, input: { action: "list" } },
      { signal: controller.signal },
    );
    if (abortRef.current === controller) abortRef.current = null;
    if (controller.signal.aborted || !hasLivePermission() || !guardRef.current.isCurrent(token))
      return;
    applyAdminResult({ action: "list" }, result);
  };

  const fetchList = useEffectEvent((_refreshToken: number) => refreshList());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fetch the host family list on mount and explicit pull-to-refresh.
  useEffect(() => {
    if (props.screenActive) void fetchList(props.refreshToken);
  }, [props.refreshToken, props.screenActive]);

  const confirmAdminAction = (options: {
    readonly title: string;
    readonly message: string;
    readonly confirmText: string;
    readonly input: PavraFamilyAdminInput;
    readonly actionKey: string;
  }) => {
    const dialogToken = guardRef.current.current();
    Keyboard.dismiss();
    void Dialog.confirm({
      title: options.title,
      message: options.message,
      confirmText: options.confirmText,
      destructive: true,
      onConfirm: () => {
        if (!hasLivePermission() || !guardRef.current.isCurrent(dialogToken)) return;
        void executeMutation(options.input, options.actionKey);
      },
    });
  };

  const confirmRevokeInvite = (invite: PavraFamilyInviteInfo) => {
    confirmAdminAction({
      title: gt`Revoke invitation?`,
      message: gt`This invitation will stop working immediately and cannot be restored.`,
      confirmText: gt({ context: "verb, revoke an invitation" })`Revoke`,
      input: { action: "revokeInvite", inviteId: invite.id },
      actionKey: `revokeInvite:${invite.id}`,
    });
  };

  const confirmRevokeMember = (member: PavraFamilyMember) => {
    confirmAdminAction({
      title: gt`Remove ${{ name: member.name }}?`,
      message: gt`All of ${{ name: member.name }}'s registered devices and pending device invitations will be revoked immediately.`,
      confirmText: gt({ context: "verb, remove a family member" })`Remove`,
      input: { action: "revokeMember", memberId: member.id },
      actionKey: `revokeMember:${member.id}`,
    });
  };

  const confirmRevokeDevice = (member: PavraFamilyMember, device: PavraFamilyDevice) => {
    const isLast = member.devices.length <= 1;
    confirmAdminAction({
      title: gt`Revoke ${{ device: device.label }}?`,
      message: isLast
        ? gt`This is ${{ name: member.name }}'s only device. Revoking it will also remove ${{ name: member.name }} and cancel their pending invitations.`
        : gt`${{ device: device.label }} will immediately lose family access. ${{ name: member.name }}'s other devices will stay active.`,
      confirmText: gt({ context: "verb, revoke a device" })`Revoke`,
      input: { action: "revokeDevice", memberId: member.id, deviceId: device.id },
      actionKey: `revokeDevice:${member.id}:${device.id}`,
    });
  };

  const memberNameById = new Map<string, string>();
  for (const member of members) {
    memberNameById.set(member.id, member.name);
  }

  return (
    <>
      <View className="gap-3 rounded-2xl border border-border bg-card p-4">
        <View className="flex-row items-center justify-between gap-3">
          <View className="min-w-0 flex-1 flex-row items-center gap-2.5">
            <View className="size-9 items-center justify-center rounded-full bg-subtle">
              <SymbolView name="server.rack" size={18} tintColorClassName="accent-foreground" />
            </View>
            <View className="min-w-0 flex-1">
              <Text textRole="headline" className="font-t3-bold text-foreground" numberOfLines={1}>
                {props.host.displayName}
              </Text>
              <Text textRole="caption" className="text-foreground-muted">
                <T>Family members never receive host T3 environment access.</T>
              </Text>
            </View>
          </View>
        </View>
        <Button
          fullWidth
          tone="primary"
          icon="person.badge.plus"
          label={gt`Create invitation`}
          loading={busyKey === "invite"}
          disabled={busyKey !== null && busyKey !== "invite"}
          onPress={() => {
            Keyboard.dismiss();
            void executeMutation({ action: "invite" }, "invite");
          }}
        />
      </View>

      {errorMessage ? (
        <View className="gap-2">
          <Notice tone="danger" icon="exclamationmark.triangle" message={errorMessage} />
          <Button
            size="compact"
            tone="secondary"
            icon="arrow.clockwise"
            label={gt`Retry`}
            onPress={() => {
              setErrorMessage(null);
              void executeMutation({ action: "list" }, "list");
            }}
          />
        </View>
      ) : null}

      {data === null && errorMessage === null ? (
        <View className="items-center py-8">
          <AppActivityIndicator />
        </View>
      ) : data !== null ? (
        <>
          <SettingsSection
            title={gt`Invitations`}
            footer={gt`Single-use invitations expire automatically. Revoking ends an unused invitation immediately.`}
          >
            {invites.length === 0 ? (
              <View className="px-4 py-3.5">
                <Text textRole="footnote" className="text-foreground-muted">
                  <T>No active invitations.</T>
                </Text>
              </View>
            ) : (
              invites.map((invite) => {
                const expired = isIsoExpired(invite.expiresAt, nowMs);
                const ownerName =
                  invite.memberId !== null ? memberNameById.get(invite.memberId) : undefined;
                const actionId = `revokeInvite:${invite.id}`;
                return (
                  <View
                    key={invite.id}
                    className="flex-row items-center justify-between gap-3 px-4 py-3"
                  >
                    <View className="min-w-0 flex-1 gap-0.5">
                      <Text textRole="body" className="text-foreground" numberOfLines={2}>
                        {invite.kind === "join"
                          ? gt`Member invitation`
                          : ownerName
                            ? gt`Device invitation · ${{ name: ownerName }}`
                            : gt`Device invitation`}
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
                      loading={busyKey === actionId}
                      disabled={busyKey !== null && busyKey !== actionId}
                      onPress={() => confirmRevokeInvite(invite)}
                    />
                  </View>
                );
              })
            )}
          </SettingsSection>

          <View className="gap-3">
            <Text textRole="footnote" className="px-1 font-t3-medium text-foreground-muted">
              {gt`${plural(
                { count: members.length },
                {
                  one: part`${{ count: members.length }} family member`,
                  other: part`${{ count: members.length }} family members`,
                },
              )}`}
            </Text>
            {members.length === 0 ? (
              <EmptyState
                title={gt`No family members yet`}
                detail={gt`Create an invitation to let someone join this host with their own device.`}
              />
            ) : (
              members.map((member) => {
                const removeMemberKey = `revokeMember:${member.id}`;
                const deviceCount = member.devices.length;
                return (
                  <View
                    key={member.id}
                    className="overflow-hidden rounded-2xl border border-border bg-grouped-card"
                  >
                    <View className="flex-row items-center justify-between gap-3 px-4 py-3.5">
                      <View className="min-w-0 flex-1 flex-row items-center gap-3">
                        <View className="size-10 items-center justify-center rounded-full bg-subtle">
                          {member.avatar ? (
                            <Text style={{ fontSize: 20 }}>{member.avatar}</Text>
                          ) : (
                            <SymbolView
                              name="person.crop.circle"
                              size={22}
                              tintColorClassName="accent-icon"
                            />
                          )}
                        </View>
                        <View className="min-w-0 flex-1 gap-0.5">
                          <Text
                            textRole="body"
                            className="font-t3-medium text-foreground"
                            numberOfLines={1}
                          >
                            {member.name}
                          </Text>
                          <Text textRole="caption" className="text-foreground-muted">
                            {gt`Joined ${{ date: formatFamilyTimestamp(member.joinedAt, locale) }} · ${plural(
                              { count: deviceCount },
                              {
                                one: part`${{ count: deviceCount }} device`,
                                other: part`${{ count: deviceCount }} devices`,
                              },
                            )}`}
                          </Text>
                        </View>
                      </View>
                      <Button
                        size="compact"
                        tone="danger"
                        label={gt({ context: "verb, remove a family member" })`Remove`}
                        loading={busyKey === removeMemberKey}
                        disabled={busyKey !== null && busyKey !== removeMemberKey}
                        onPress={() => confirmRevokeMember(member)}
                      />
                    </View>

                    {member.devices.map((device) => {
                      const revokeDeviceKey = `revokeDevice:${member.id}:${device.id}`;
                      return (
                        <View
                          key={device.id}
                          className="flex-row items-center justify-between gap-3 border-t border-border-subtle px-4 py-2.5"
                        >
                          <View className="min-w-0 flex-1 flex-row items-center gap-2.5">
                            <SymbolView
                              name="iphone"
                              size={18}
                              tintColorClassName="accent-icon-muted"
                            />
                            <View className="min-w-0 flex-1">
                              <Text
                                textRole="footnote"
                                className="text-foreground"
                                numberOfLines={1}
                              >
                                {device.label}
                              </Text>
                              <Text textRole="caption" className="text-foreground-muted">
                                {gt`Added ${{ date: formatFamilyTimestamp(device.addedAt, locale) }} · #${{ id: shortIdentifier(device.id) }}`}
                              </Text>
                            </View>
                          </View>
                          <Button
                            size="compact"
                            tone="secondary"
                            label={gt({ context: "verb, revoke a device" })`Revoke`}
                            loading={busyKey === revokeDeviceKey}
                            disabled={busyKey !== null && busyKey !== revokeDeviceKey}
                            onPress={() => confirmRevokeDevice(member, device)}
                          />
                        </View>
                      );
                    })}
                  </View>
                );
              })
            )}
          </View>
        </>
      ) : null}

      {activeInvitation && props.screenActive ? (
        <FamilyInvitationSheet
          invitation={activeInvitation}
          onClose={() => {
            setActiveInvitation(null);
            void refreshList();
          }}
        />
      ) : null}
    </>
  );
}
