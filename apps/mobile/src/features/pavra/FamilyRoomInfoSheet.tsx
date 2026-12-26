import { familyErrorCode } from "@t3tools/client-runtime/pavra/family";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_FAMILY_ROOM_WORKERS_MAX,
  type PavraFamilyAttachableWorker,
  type PavraFamilyHumanActorId,
  type PavraFamilyRoomId,
} from "@t3tools/contracts/pavraFamilyChat";
import {
  pavraFamilyAllowMemberMentionsConfirm,
  pavraFamilyChatConnectionLabel,
  pavraFamilyChatCopy,
  pavraFamilyChatErrorMessage,
  pavraFamilyChatRoomKindLabel,
} from "@t3tools/shared/pavra/familyChatCopy";
import {
  StackActions,
  useIsFocused,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import { part, plural, T, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Keyboard, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { Notice } from "../../components/ui/Notice";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { cn } from "../../lib/cn";
import { resetRootStack } from "../../lib/root-stack-reset";
import { useSuppressAndroidHomeFab } from "../home/FabScrollContext";
import { SettingsSection } from "../settings/components/SettingsSection";
import { AssistantAvatar } from "./AssistantAvatar";
import { canStartTopicFromRoom, resolveRoomDisplayTitle } from "./familyChat.logic";
import { useFamilyChatSession } from "./familyChatRuntime";
import { FamilyCreateRoomSheet } from "./FamilyCreateRoomSheet";
import { useFamilyRevokedNotice } from "./familySessionStore";

type SettledResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: unknown };

async function settleAsync<T>(run: () => Promise<T>): Promise<SettledResult<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return { ok: false, error };
  }
}

export type FamilyRoomInfoRouteProps = StaticScreenProps<{
  readonly roomId: PavraFamilyRoomId;
  readonly role: "member" | "owner";
  readonly environmentId?: EnvironmentId;
}>;

export function FamilyRoomInfoSheet({ route }: FamilyRoomInfoRouteProps) {
  const gt = useGT();
  const m = useMessages();
  const copy = pavraFamilyChatCopy(m);
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const focused = useIsFocused();
  useSuppressAndroidHomeFab(focused);

  const { roomId, role, environmentId } = route.params;
  const session = useFamilyChatSession({ role, environmentId: environmentId ?? null });
  const { controller, snapshot } = session;
  const revokedNotice = useFamilyRevokedNotice();
  const isRevoked = snapshot?.connectionState === "revoked" || (role === "member" && revokedNotice);
  const room = snapshot?.roomDetailsById[roomId] ?? null;
  const summary = snapshot?.roomsById[roomId] ?? null;

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [editingParticipants, setEditingParticipants] = useState(false);
  const [draftParticipantIds, setDraftParticipantIds] = useState<
    readonly PavraFamilyHumanActorId[]
  >([]);
  const [workerPickerOpen, setWorkerPickerOpen] = useState(false);
  const [loadingWorkers, setLoadingWorkers] = useState(false);
  const [attachableWorkers, setAttachableWorkers] = useState<
    readonly PavraFamilyAttachableWorker[]
  >([]);
  const [topicSheetOpen, setTopicSheetOpen] = useState(false);
  const mountedRef = useRef(true);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Avoid state updates after sheet dismissal during async mutations.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const resetHomeAfterRevocation = () => {
    resetRootStack(navigation, (state) => ({
      ...state,
      index: 0,
      routes: [{ name: "Home" }],
    }));
  };

  if (isRevoked) {
    return (
      <View className="flex-1 bg-screen">
        <AppBar title={gt`Room info`} onClose={resetHomeAfterRevocation} />
        <View className="flex-1 justify-center gap-4 px-5">
          <Notice
            tone="danger"
            icon="exclamationmark.triangle"
            message={pavraFamilyChatConnectionLabel("revoked", m)}
          />
          <Button fullWidth tone="primary" label={gt`Done`} onPress={resetHomeAfterRevocation} />
        </View>
      </View>
    );
  }

  if (snapshot === null || (room === null && summary === null)) {
    return (
      <View className="flex-1 bg-screen">
        <AppBar title={gt`Room info`} onClose={() => navigation.goBack()} />
        <View className="flex-1 items-center justify-center px-6">
          <Text textRole="footnote" className="text-center text-foreground-muted">
            <T>This room is no longer available.</T>
          </Text>
        </View>
      </View>
    );
  }

  const activeRoom = room ?? summary!;
  const displayTitle = resolveRoomDisplayTitle(
    activeRoom,
    snapshot.directoryById,
    snapshot.selfActorId,
  );
  const isGroupOrTopic = activeRoom.kind === "group" || activeRoom.kind === "topic";
  const attachedWorkers = activeRoom.workers ?? [];
  const hasFamilyMembers = activeRoom.participantIds.some((id) => id !== "owner");
  const canToggleAssistant =
    role === "owner" &&
    isGroupOrTopic &&
    activeRoom.participantIds.includes("owner") &&
    controller !== null;
  const canManageWorkers =
    role === "owner" &&
    isGroupOrTopic &&
    !activeRoom.readOnly &&
    activeRoom.participantIds.includes("owner") &&
    snapshot.workersSupported &&
    controller !== null;
  const canManageParticipants =
    role === "owner" &&
    activeRoom.kind === "group" &&
    activeRoom.participantIds.includes("owner") &&
    controller !== null;
  const canLeave = isGroupOrTopic && controller !== null;

  const handleToggleAssistant = async (enabled: boolean) => {
    if (!controller || busyAction !== null) return;
    setBusyAction("assistant");
    setErrorMessage(null);
    const outcome = await settleAsync(() => controller.setAssistantEnabled(roomId, enabled));
    if (!mountedRef.current) return;
    setBusyAction(null);
    if (!outcome.ok) {
      setErrorMessage(pavraFamilyChatErrorMessage(familyErrorCode(outcome.error), m));
    }
  };

  const startEditingParticipants = () => {
    setDraftParticipantIds([...activeRoom.participantIds]);
    setEditingParticipants(true);
    setErrorMessage(null);
  };

  const toggleDraftParticipant = (actorId: PavraFamilyHumanActorId) => {
    if (actorId === "owner") return;
    setDraftParticipantIds((current) =>
      current.includes(actorId) ? current.filter((id) => id !== actorId) : [...current, actorId],
    );
  };

  const handleSaveParticipants = async () => {
    if (!controller || busyAction !== null) return;
    const nextIds: PavraFamilyHumanActorId[] = draftParticipantIds.includes("owner")
      ? [...draftParticipantIds]
      : ["owner", ...draftParticipantIds];
    if (role !== "owner" && nextIds.length < 2) {
      setErrorMessage(gt`Keep at least one other family member in the group.`);
      return;
    }
    Keyboard.dismiss();
    setBusyAction("participants");
    setErrorMessage(null);
    const outcome = await settleAsync(() => controller.updateGroupParticipants(roomId, nextIds));
    if (!mountedRef.current) return;
    setBusyAction(null);
    if (!outcome.ok) {
      setErrorMessage(pavraFamilyChatErrorMessage(familyErrorCode(outcome.error), m));
      return;
    }
    setEditingParticipants(false);
    if (outcome.value.room === null) {
      navigation.dispatch(StackActions.pop(2));
    }
  };

  const handleOpenWorkerPicker = async () => {
    if (!controller || busyAction !== null || loadingWorkers) return;
    setWorkerPickerOpen(true);
    setLoadingWorkers(true);
    setErrorMessage(null);
    const outcome = await settleAsync(() => controller.listAttachableWorkers());
    if (!mountedRef.current) return;
    setLoadingWorkers(false);
    if (!outcome.ok) {
      setErrorMessage(pavraFamilyChatErrorMessage(familyErrorCode(outcome.error), m));
      return;
    }
    setAttachableWorkers(outcome.value.workers);
  };

  const handleAddWorker = async (workerId: string) => {
    if (!controller || busyAction !== null) return;
    setBusyAction(`add-worker:${workerId}`);
    setErrorMessage(null);
    const outcome = await settleAsync(() =>
      controller.addRoomWorker({ roomId, workerId, allowMemberMentions: false }),
    );
    if (!mountedRef.current) return;
    setBusyAction(null);
    if (!outcome.ok) {
      setErrorMessage(pavraFamilyChatErrorMessage(familyErrorCode(outcome.error), m));
      return;
    }
    setWorkerPickerOpen(false);
  };

  const handleRemoveWorker = async (workerId: string) => {
    if (!controller || busyAction !== null) return;
    setBusyAction(`remove-worker:${workerId}`);
    setErrorMessage(null);
    const outcome = await settleAsync(() => controller.removeRoomWorker(roomId, workerId));
    if (!mountedRef.current) return;
    setBusyAction(null);
    if (!outcome.ok) {
      setErrorMessage(pavraFamilyChatErrorMessage(familyErrorCode(outcome.error), m));
    }
  };

  const handleToggleWorkerMemberMentions = async (
    workerId: string,
    allowMemberMentions: boolean,
  ) => {
    if (!controller || busyAction !== null) return;
    setBusyAction(`perm-worker:${workerId}`);
    setErrorMessage(null);
    const outcome = await settleAsync(() =>
      controller.setRoomWorkerPermissions(roomId, workerId, allowMemberMentions),
    );
    if (!mountedRef.current) return;
    setBusyAction(null);
    if (!outcome.ok) {
      setErrorMessage(pavraFamilyChatErrorMessage(familyErrorCode(outcome.error), m));
    }
  };

  const handleLeaveRoom = () => {
    if (!controller || busyAction !== null) return;
    void Dialog.confirm({
      title: gt`Leave ${{ title: displayTitle }}?`,
      message: gt`You will stop receiving messages in this room unless added again.`,
      confirmText: gt({ context: "verb, leave a family chat room" })`Leave`,
      destructive: true,
      onConfirm: () => {
        setBusyAction("leave");
        setErrorMessage(null);
        void settleAsync(() => controller.leaveRoom(roomId)).then((outcome) => {
          if (!mountedRef.current) return;
          setBusyAction(null);
          if (!outcome.ok) {
            setErrorMessage(pavraFamilyChatErrorMessage(familyErrorCode(outcome.error), m));
            return;
          }
          navigation.dispatch(StackActions.pop(2));
        });
      },
    });
  };

  const participantEntries = activeRoom.participantIds
    .map((id) => snapshot.directoryById[id])
    .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);
  const participantCount = activeRoom.participantIds.length;

  return (
    <View className="flex-1 bg-screen">
      <AppBar title={gt`Room info`} onClose={() => navigation.goBack()} />

      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-4 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(20, insets.bottom) + 24 }}
      >
        <View className="gap-2 rounded-2xl border border-border bg-card p-4">
          <View className="flex-row items-center gap-3">
            <View className="size-12 items-center justify-center rounded-full bg-subtle">
              {activeRoom.kind === "direct-pavra" ? (
                <AssistantAvatar size={42} />
              ) : activeRoom.kind === "group" ? (
                <SymbolView name="person.2" size={22} tintColorClassName="accent-icon" />
              ) : activeRoom.kind === "topic" ? (
                <SymbolView name="quote.bubble" size={22} tintColorClassName="accent-icon" />
              ) : (
                <SymbolView name="person.crop.circle" size={24} tintColorClassName="accent-icon" />
              )}
            </View>
            <View className="min-w-0 flex-1 gap-0.5">
              <Text textRole="headline" className="font-t3-bold text-foreground" numberOfLines={2}>
                {displayTitle}
              </Text>
              <Text textRole="caption" className="text-foreground-muted">
                {pavraFamilyChatRoomKindLabel(activeRoom.kind, m)}
                {" · "}
                {gt`${plural(
                  { count: participantCount },
                  {
                    one: part`${{ count: participantCount }} participant`,
                    other: part`${{ count: participantCount }} participants`,
                  },
                )}`}
              </Text>
            </View>
          </View>
        </View>

        {errorMessage ? (
          <Notice tone="danger" icon="exclamationmark.triangle" message={errorMessage} />
        ) : null}

        {activeRoom.kind === "group" || activeRoom.kind === "topic" ? (
          <SettingsSection title={gt`Pavra assistant`} footer={copy.allowPavraInGroupHint}>
            {canToggleAssistant ? (
              <ListToggleRow
                icon="robot"
                label={copy.allowPavraInGroup}
                value={activeRoom.assistantEnabled}
                disabled={busyAction !== null}
                onValueChange={(next) => void handleToggleAssistant(next)}
              />
            ) : (
              <View className="flex-row items-center justify-between gap-3 px-4 py-3.5">
                <Text textRole="body" className="text-foreground">
                  {activeRoom.assistantEnabled
                    ? gt`Pavra can reply when mentioned`
                    : gt`Pavra is turned off in this room`}
                </Text>
                <Text textRole="caption" className="text-foreground-muted">
                  {activeRoom.assistantEnabled ? gt`On` : gt`Off`}
                </Text>
              </View>
            )}
          </SettingsSection>
        ) : null}

        {isGroupOrTopic && (canManageWorkers || attachedWorkers.length > 0) ? (
          <SettingsSection title={copy.namedWorkers} footer={copy.roomWorkersHint}>
            {attachedWorkers.length === 0 ? (
              <View className="px-4 py-3">
                <Text textRole="footnote" className="text-foreground-muted">
                  {copy.noRoomWorkers}
                </Text>
              </View>
            ) : (
              attachedWorkers.map((worker, index) => (
                <View
                  key={worker.workerId}
                  className={cn("gap-2 px-4 py-3", index > 0 && "border-t border-border-subtle")}
                >
                  <View className="flex-row items-center justify-between gap-3">
                    <View className="min-w-0 flex-1 flex-row items-center gap-3">
                      <View className="size-8 items-center justify-center rounded-full bg-primary/15">
                        <SymbolView
                          name="terminal"
                          size={16}
                          tintColorClassName="accent-primary-text"
                        />
                      </View>
                      <View className="min-w-0 flex-1">
                        <Text
                          textRole="body"
                          className="font-t3-medium text-foreground"
                          numberOfLines={1}
                        >
                          @{worker.workerName}
                        </Text>
                        {worker.machineName ? (
                          <Text
                            textRole="caption"
                            className="text-foreground-muted"
                            numberOfLines={1}
                          >
                            {worker.machineName}
                          </Text>
                        ) : null}
                      </View>
                    </View>
                    {canManageWorkers ? (
                      <Button
                        size="compact"
                        tone="text"
                        label={copy.removeWorker}
                        loading={busyAction === `remove-worker:${worker.workerId}`}
                        disabled={busyAction !== null}
                        onPress={() => void handleRemoveWorker(worker.workerId)}
                      />
                    ) : (
                      <View className="rounded-full bg-subtle px-2 py-0.5">
                        <Text textRole="caption" className="text-foreground-muted">
                          {worker.allowMemberMentions
                            ? copy.membersCanMention
                            : copy.ownerOnlyTrigger}
                        </Text>
                      </View>
                    )}
                  </View>
                  {canManageWorkers && hasFamilyMembers ? (
                    <View className="border-t border-border-subtle pt-1">
                      <ListToggleRow
                        icon="person.2"
                        label={copy.allowMemberMentions}
                        value={worker.allowMemberMentions}
                        disabled={busyAction !== null}
                        onValueChange={(next) => {
                          if (!next) {
                            void handleToggleWorkerMemberMentions(worker.workerId, false);
                            return;
                          }
                          const confirmCopy = pavraFamilyAllowMemberMentionsConfirm(
                            worker.workerName,
                            m,
                          );
                          void Dialog.confirm({
                            title: confirmCopy.title,
                            message: confirmCopy.description,
                            confirmText: confirmCopy.confirmLabel,
                            onConfirm: () => {
                              void handleToggleWorkerMemberMentions(worker.workerId, true);
                            },
                          });
                        }}
                      />
                    </View>
                  ) : null}
                </View>
              ))
            )}
            {canManageWorkers ? (
              <ListActionRow
                icon="plus"
                label={copy.addWorker}
                disabled={
                  busyAction !== null || attachedWorkers.length >= PAVRA_FAMILY_ROOM_WORKERS_MAX
                }
                onPress={() => void handleOpenWorkerPicker()}
              />
            ) : null}
          </SettingsSection>
        ) : null}

        <SettingsSection
          title={gt`Participants`}
          footer={
            canManageParticipants
              ? gt`Only the host owner can add or remove group participants.`
              : undefined
          }
        >
          {editingParticipants ? (
            <View>
              {snapshot.directory.map((person, index) => {
                const isOwner = person.id === "owner";
                const checked = isOwner || draftParticipantIds.includes(person.id);
                return (
                  <Pressable
                    key={person.id}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked, disabled: isOwner || busyAction !== null }}
                    disabled={isOwner || busyAction !== null}
                    onPress={() => toggleDraftParticipant(person.id)}
                    className={cn(
                      "min-h-[52px] flex-row items-center justify-between gap-3 px-4 py-2.5 active:opacity-70",
                      index > 0 && "border-t border-border-subtle",
                    )}
                  >
                    <View className="min-w-0 flex-1 flex-row items-center gap-3">
                      <View className="size-8 items-center justify-center rounded-full bg-subtle">
                        {person.avatar ? (
                          <Text style={{ fontSize: 16 }}>{person.avatar}</Text>
                        ) : (
                          <SymbolView
                            name="person.crop.circle"
                            size={18}
                            tintColorClassName="accent-icon"
                          />
                        )}
                      </View>
                      <Text textRole="body" className="shrink text-foreground" numberOfLines={1}>
                        {person.name}
                      </Text>
                      {person.kind === "owner" ? (
                        <View className="rounded-full bg-subtle px-2 py-0.5">
                          <Text textRole="caption" className="text-foreground-muted">
                            {copy.ownerBadge}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                    <SymbolView
                      name={checked ? "checkmark.circle.fill" : "circle"}
                      size={22}
                      tintColorClassName={checked ? "accent-primary" : "accent-icon-muted"}
                    />
                  </Pressable>
                );
              })}
              <View className="flex-row gap-2 border-t border-border-subtle p-3">
                <Button
                  size="compact"
                  tone="secondary"
                  label={gt`Cancel`}
                  disabled={busyAction !== null}
                  onPress={() => setEditingParticipants(false)}
                />
                <Button
                  size="compact"
                  tone="primary"
                  label={gt`Save participants`}
                  loading={busyAction === "participants"}
                  disabled={busyAction !== null}
                  onPress={() => void handleSaveParticipants()}
                />
              </View>
            </View>
          ) : (
            <>
              {participantEntries.map((person, index) => (
                <View
                  key={person.id}
                  className={cn(
                    "min-h-[52px] flex-row items-center gap-3 px-4 py-2.5",
                    index > 0 && "border-t border-border-subtle",
                  )}
                >
                  <View className="size-8 items-center justify-center rounded-full bg-subtle">
                    {person.avatar ? (
                      <Text style={{ fontSize: 16 }}>{person.avatar}</Text>
                    ) : (
                      <SymbolView
                        name="person.crop.circle"
                        size={18}
                        tintColorClassName="accent-icon"
                      />
                    )}
                  </View>
                  <Text
                    textRole="body"
                    className="min-w-0 flex-1 font-t3-medium text-foreground"
                    numberOfLines={1}
                  >
                    {person.name}
                  </Text>
                  {person.kind === "owner" ? (
                    <View className="rounded-full bg-subtle px-2 py-0.5">
                      <Text textRole="caption" className="text-foreground-muted">
                        {copy.ownerBadge}
                      </Text>
                    </View>
                  ) : null}
                </View>
              ))}
              {canManageParticipants ? (
                <ListActionRow
                  icon="person.badge.plus"
                  label={gt`Manage participants`}
                  disabled={busyAction !== null}
                  onPress={startEditingParticipants}
                />
              ) : null}
            </>
          )}
        </SettingsSection>

        {(room !== null && canStartTopicFromRoom(activeRoom) && controller !== null) || canLeave ? (
          <SettingsSection title={gt`Actions`}>
            {room !== null && canStartTopicFromRoom(activeRoom) && controller !== null ? (
              <ListActionRow
                icon="quote.bubble"
                label={gt`Start topic from this room`}
                disabled={busyAction !== null}
                onPress={() => setTopicSheetOpen(true)}
              />
            ) : null}
            {canLeave ? (
              <ListActionRow
                icon="xmark.circle"
                tone="danger"
                label={gt`Leave room`}
                loading={busyAction === "leave"}
                disabled={busyAction !== null && busyAction !== "leave"}
                onPress={handleLeaveRoom}
              />
            ) : null}
          </SettingsSection>
        ) : null}
      </ScreenScrollView>

      {workerPickerOpen ? (
        <Sheet
          title={copy.addWorker}
          dismissDisabled={busyAction !== null}
          onClose={() => setWorkerPickerOpen(false)}
          androidInitiallyExpanded
        >
          <SheetScrollView
            contentContainerStyle={{
              paddingHorizontal: 20,
              paddingTop: 12,
              paddingBottom: Math.max(20, insets.bottom) + 12,
              gap: 12,
            }}
          >
            {loadingWorkers ? (
              <View className="items-center gap-2 py-8">
                <AppActivityIndicator />
                <Text textRole="footnote" className="text-foreground-muted">
                  <T>Loading named workers…</T>
                </Text>
              </View>
            ) : (
              (() => {
                const attachedIds = new Set(attachedWorkers.map((w) => w.workerId));
                const available = attachableWorkers.filter((w) => !attachedIds.has(w.workerId));
                return available.length === 0 ? (
                  <Text textRole="footnote" className="py-4 text-center text-foreground-muted">
                    {copy.noAttachableWorkers}
                  </Text>
                ) : (
                  <View className="overflow-hidden rounded-2xl border border-border bg-grouped-card">
                    {available.map((worker, index) => (
                      <Pressable
                        key={worker.workerId}
                        accessibilityRole="button"
                        disabled={busyAction !== null}
                        onPress={() => void handleAddWorker(worker.workerId)}
                        className={cn(
                          "min-h-[54px] flex-row items-center justify-between gap-3 px-4 py-2.5 active:opacity-70",
                          index > 0 && "border-t border-border-subtle",
                        )}
                      >
                        <View className="min-w-0 flex-1 flex-row items-center gap-3">
                          <View className="size-8 items-center justify-center rounded-full bg-subtle">
                            <SymbolView
                              name="terminal"
                              size={16}
                              tintColorClassName="accent-icon"
                            />
                          </View>
                          <View className="min-w-0 flex-1">
                            <Text
                              textRole="body"
                              className="font-t3-medium text-foreground"
                              numberOfLines={1}
                            >
                              @{worker.workerName}
                            </Text>
                            <Text
                              textRole="caption"
                              className="text-foreground-muted"
                              numberOfLines={1}
                            >
                              {worker.machineName}
                            </Text>
                          </View>
                        </View>
                        <SymbolView name="plus" size={16} tintColorClassName="accent-primary" />
                      </Pressable>
                    ))}
                  </View>
                );
              })()
            )}
          </SheetScrollView>
        </Sheet>
      ) : null}

      {topicSheetOpen && room !== null && controller !== null ? (
        <FamilyCreateRoomSheet
          mode={{ kind: "topic", sourceRoom: room }}
          role={role}
          workersSupported={snapshot.workersSupported}
          controller={controller}
          selfActorId={snapshot.selfActorId}
          directory={snapshot.directory}
          onCreated={(created) => {
            setTopicSheetOpen(false);
            navigation.dispatch(
              StackActions.replace("FamilyRoom", {
                roomId: created.id,
                role,
                ...(environmentId !== undefined ? { environmentId } : {}),
              }),
            );
          }}
          onClose={() => setTopicSheetOpen(false)}
        />
      ) : null}
    </View>
  );
}
