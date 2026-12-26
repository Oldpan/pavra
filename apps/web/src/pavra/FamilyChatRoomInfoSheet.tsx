import { familyErrorCode } from "@t3tools/client-runtime/pavra/family";
import type {
  FamilyChatController,
  FamilyChatResolvedRoom,
  FamilyChatSnapshot,
} from "@t3tools/client-runtime/pavra/familyChatStore";
import type { PavraFamilyErrorCode } from "@t3tools/contracts/pavraFamily";
import {
  PAVRA_FAMILY_ROOM_WORKERS_MAX,
  type PavraFamilyAttachableWorker,
  type PavraFamilyHumanActorId,
  type PavraFamilyRoomDetail,
  type PavraFamilyRoomId,
} from "@t3tools/contracts/pavraFamilyChat";
import {
  pavraFamilyAllowMemberMentionsConfirm,
  pavraFamilyChatCopy,
  pavraFamilyChatErrorMessage,
  pavraFamilyChatRoomKindLabel,
} from "@t3tools/shared/pavra/familyChatCopy";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  BotIcon,
  CpuIcon,
  HashIcon,
  LogOutIcon,
  PlusIcon,
  Trash2Icon,
  UserPlusIcon,
} from "lucide-react";
import { useState } from "react";

import { Alert, AlertDescription } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import {
  Sheet,
  SheetDescription,
  SheetHeader,
  SheetPopup,
  SheetTitle,
} from "~/components/ui/sheet";
import { Spinner } from "~/components/ui/spinner";
import { Switch } from "~/components/ui/switch";
import { textDirection } from "~/textDirection";
import { resolveFamilyRoomDisplayTitle } from "./familyLogic";
import { FamilyAvatarBadge, FamilyConfirmAlertDialog } from "./FamilySharedUi";

type SettledAction =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: PavraFamilyErrorCode };

function settleAction(run: () => Promise<unknown>): Promise<SettledAction> {
  return run().then(
    () => ({ ok: true as const }),
    (error: unknown) => ({ ok: false as const, code: familyErrorCode(error) }),
  );
}

export function FamilyChatRoomInfoSheet({
  open,
  role,
  room,
  detail,
  controller,
  snapshot,
  onStartTopic,
  onSelectRoom,
  onLeftRoom,
  onClose,
}: {
  readonly open: boolean;
  readonly role: "member" | "owner";
  readonly room: FamilyChatResolvedRoom;
  readonly detail: PavraFamilyRoomDetail | undefined;
  readonly controller: FamilyChatController;
  readonly snapshot: FamilyChatSnapshot;
  readonly onStartTopic: () => void;
  readonly onSelectRoom: (roomId: PavraFamilyRoomId) => void;
  readonly onLeftRoom: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const copy = pavraFamilyChatCopy(m);

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [editingParticipants, setEditingParticipants] = useState(false);
  const [draftParticipantIds, setDraftParticipantIds] = useState<
    readonly PavraFamilyHumanActorId[]
  >(room.participantIds);
  const [addingWorker, setAddingWorker] = useState(false);
  const [attachableWorkers, setAttachableWorkers] = useState<
    readonly PavraFamilyAttachableWorker[]
  >([]);
  const [loadingWorkers, setLoadingWorkers] = useState(false);
  const [confirmAllowMemberWorker, setConfirmAllowMemberWorker] = useState<{
    readonly workerId: string;
    readonly workerName: string;
  } | null>(null);
  const [confirmLeave, setConfirmLeave] = useState(false);

  const displayTitle = resolveFamilyRoomDisplayTitle(
    room,
    snapshot.selfActorId,
    snapshot.directoryById,
  );
  const isGroupOrTopic = room.kind === "group" || room.kind === "topic";
  const attachedWorkers = room.workers ?? [];
  const hasFamilyMembers = room.participantIds.some((id) => id !== "owner");
  const canToggleAssistant = role === "owner" && isGroupOrTopic && !room.readOnly;
  const canManageWorkers =
    role === "owner" && isGroupOrTopic && !room.readOnly && snapshot.workersSupported;
  const canEditParticipants = role === "owner" && room.kind === "group" && !room.readOnly;
  const canLeave = isGroupOrTopic;
  const canCreateTopic = !room.readOnly && room.kind !== "direct-pavra";
  const relatedTopics = snapshot.roomIds
    .map((id) => snapshot.roomsById[id])
    .filter(
      (candidate): candidate is FamilyChatResolvedRoom =>
        candidate !== undefined &&
        candidate.kind === "topic" &&
        candidate.id !== room.id &&
        candidate.originSummary?.kind === "room-topic" &&
        candidate.originSummary.sourceRoomTitle === room.title,
    );

  const handleToggleAssistant = async (enabled: boolean) => {
    if (busyAction !== null) return;
    setBusyAction("assistant");
    setErrorText(null);
    const outcome = await settleAction(() => controller.setAssistantEnabled(room.id, enabled));
    setBusyAction(null);
    if (!outcome.ok) {
      setErrorText(pavraFamilyChatErrorMessage(outcome.code, m));
    }
  };

  const handleOpenParticipantEditor = () => {
    setDraftParticipantIds(room.participantIds);
    setEditingParticipants(true);
    setErrorText(null);
  };

  const handleSaveParticipants = async () => {
    if (busyAction !== null) return;
    const nextIds: Array<PavraFamilyHumanActorId> =
      snapshot.selfActorId !== null && !draftParticipantIds.includes(snapshot.selfActorId)
        ? [snapshot.selfActorId, ...draftParticipantIds]
        : [...draftParticipantIds];
    if (role !== "owner" && nextIds.length < 2) {
      setErrorText(gt`Keep at least one other member in the group.`);
      return;
    }
    setBusyAction("participants");
    setErrorText(null);
    const outcome = await settleAction(() => controller.updateGroupParticipants(room.id, nextIds));
    setBusyAction(null);
    if (!outcome.ok) {
      setErrorText(pavraFamilyChatErrorMessage(outcome.code, m));
      return;
    }
    setEditingParticipants(false);
  };

  const handleOpenWorkerPicker = async () => {
    if (busyAction !== null || loadingWorkers) return;
    setAddingWorker(true);
    setLoadingWorkers(true);
    setErrorText(null);
    const outcome = await controller.listAttachableWorkers().then(
      (result) => ({ ok: true as const, workers: result.workers }),
      (error: unknown) => ({ ok: false as const, code: familyErrorCode(error) }),
    );
    setLoadingWorkers(false);
    if (!outcome.ok) {
      setErrorText(pavraFamilyChatErrorMessage(outcome.code, m));
      return;
    }
    setAttachableWorkers(outcome.workers);
  };

  const handleAddWorker = async (workerId: string) => {
    if (busyAction !== null) return;
    setBusyAction(`add-worker:${workerId}`);
    setErrorText(null);
    const outcome = await settleAction(() =>
      controller.addRoomWorker({ roomId: room.id, workerId, allowMemberMentions: false }),
    );
    setBusyAction(null);
    if (!outcome.ok) {
      setErrorText(pavraFamilyChatErrorMessage(outcome.code, m));
      return;
    }
    setAddingWorker(false);
  };

  const handleRemoveWorker = async (workerId: string) => {
    if (busyAction !== null) return;
    setBusyAction(`remove-worker:${workerId}`);
    setErrorText(null);
    const outcome = await settleAction(() => controller.removeRoomWorker(room.id, workerId));
    setBusyAction(null);
    if (!outcome.ok) {
      setErrorText(pavraFamilyChatErrorMessage(outcome.code, m));
    }
  };

  const handleToggleWorkerMemberMentions = async (
    workerId: string,
    allowMemberMentions: boolean,
  ) => {
    if (busyAction !== null) return;
    setBusyAction(`perm-worker:${workerId}`);
    setErrorText(null);
    const outcome = await settleAction(() =>
      controller.setRoomWorkerPermissions(room.id, workerId, allowMemberMentions),
    );
    setBusyAction(null);
    setConfirmAllowMemberWorker(null);
    if (!outcome.ok) {
      setErrorText(pavraFamilyChatErrorMessage(outcome.code, m));
    }
  };

  const handleConfirmLeave = async () => {
    if (busyAction !== null) return;
    setBusyAction("leave");
    setErrorText(null);
    const outcome = await settleAction(() => controller.leaveRoom(room.id));
    setBusyAction(null);
    setConfirmLeave(false);
    if (!outcome.ok) {
      setErrorText(pavraFamilyChatErrorMessage(outcome.code, m));
      return;
    }
    onLeftRoom();
    onClose();
  };

  const busy = busyAction !== null;

  return (
    <>
      <Sheet
        open={open}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !busy) {
            setEditingParticipants(false);
            setAddingWorker(false);
            onClose();
          }
        }}
      >
        <SheetPopup side="right">
          <SheetHeader>
            <SheetTitle>
              <span className="block truncate pe-8" dir={textDirection(displayTitle)}>
                {displayTitle}
              </span>
            </SheetTitle>
            <SheetDescription>
              <span className="inline-flex items-center gap-2">
                <Badge size="sm" variant="secondary">
                  {pavraFamilyChatRoomKindLabel(room.kind, m)}
                </Badge>
                {room.readOnly ? (
                  <Badge size="sm" variant="warning">
                    <T>Read-only</T>
                  </Badge>
                ) : null}
              </span>
            </SheetDescription>
          </SheetHeader>

          <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-6 pb-6">
            {errorText ? (
              <Alert variant="error">
                <AlertDescription>{errorText}</AlertDescription>
              </Alert>
            ) : null}

            {canToggleAssistant ? (
              <section className="grid gap-2 rounded-xl border border-border/80 bg-card/40 p-3.5">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                      <BotIcon aria-hidden className="size-4 text-info-foreground" />
                      <span>{copy.allowPavraInGroup}</span>
                    </div>
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      {copy.allowPavraInGroupHint}
                    </p>
                  </div>
                  <Switch
                    checked={room.assistantEnabled}
                    disabled={busy}
                    aria-label={copy.allowPavraInGroup}
                    onCheckedChange={(checked) => void handleToggleAssistant(checked)}
                  />
                </div>
              </section>
            ) : room.kind === "group" || room.kind === "topic" ? (
              <section className="flex items-center justify-between gap-2 rounded-xl border border-border/80 bg-muted/20 px-3.5 py-2.5 text-xs">
                <span className="flex items-center gap-1.5 font-medium text-foreground">
                  <BotIcon aria-hidden className="size-3.5 text-muted-foreground" />
                  <T>Pavra assistant</T>
                </span>
                <Badge size="sm" variant={room.assistantEnabled ? "info" : "secondary"}>
                  {room.assistantEnabled ? (
                    <T context="room setting state meaning Pavra replies are enabled">Enabled</T>
                  ) : (
                    <T context="room setting state meaning Pavra replies are off">Off</T>
                  )}
                </Badge>
              </section>
            ) : null}

            {isGroupOrTopic && (canManageWorkers || attachedWorkers.length > 0) ? (
              <section className="grid gap-2" data-family-room-workers="true">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
                    {copy.namedWorkers}
                  </h3>
                  {canManageWorkers && !addingWorker ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={busy || attachedWorkers.length >= PAVRA_FAMILY_ROOM_WORKERS_MAX}
                      onClick={() => void handleOpenWorkerPicker()}
                    >
                      <PlusIcon aria-hidden />
                      {copy.addWorker}
                    </Button>
                  ) : null}
                </div>

                {addingWorker ? (
                  <div className="grid gap-2.5 rounded-xl border border-border/80 bg-card/40 p-3">
                    {loadingWorkers ? (
                      <div className="flex items-center justify-center gap-2 py-4 text-xs text-muted-foreground">
                        <Spinner className="size-3.5" />
                        <T>Loading named workers…</T>
                      </div>
                    ) : (
                      (() => {
                        const attachedIds = new Set(attachedWorkers.map((w) => w.workerId));
                        const available = attachableWorkers.filter(
                          (worker) => !attachedIds.has(worker.workerId),
                        );
                        return available.length === 0 ? (
                          <p className="text-xs leading-relaxed text-muted-foreground">
                            {copy.noAttachableWorkers}
                          </p>
                        ) : (
                          <ul className="divide-y divide-border/70">
                            {available.map((worker) => (
                              <li
                                key={worker.workerId}
                                className="flex min-w-0 items-center justify-between gap-2 py-2 first:pt-0 last:pb-0"
                              >
                                <div className="flex min-w-0 items-center gap-2">
                                  <span
                                    aria-hidden
                                    className="inline-flex size-7 shrink-0 items-center justify-center rounded-full border border-border/70 bg-muted/60 text-muted-foreground"
                                  >
                                    <CpuIcon className="size-3.5" />
                                  </span>
                                  <div className="min-w-0">
                                    <p
                                      className="truncate text-sm font-medium text-foreground"
                                      dir={textDirection(worker.workerName)}
                                    >
                                      @{worker.workerName}
                                    </p>
                                    <p className="truncate text-2xs text-muted-foreground">
                                      {worker.machineName}
                                    </p>
                                  </div>
                                </div>
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="outline"
                                  disabled={busy}
                                  aria-busy={busyAction === `add-worker:${worker.workerId}`}
                                  onClick={() => void handleAddWorker(worker.workerId)}
                                >
                                  <PlusIcon aria-hidden />
                                  <T context="verb, adds a worker to a room">Add</T>
                                </Button>
                              </li>
                            ))}
                          </ul>
                        );
                      })()
                    )}
                    <div className="flex justify-end">
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        onClick={() => setAddingWorker(false)}
                      >
                        <T>Cancel</T>
                      </Button>
                    </div>
                  </div>
                ) : null}

                {attachedWorkers.length === 0 ? (
                  <p className="text-xs text-muted-foreground">{copy.noRoomWorkers}</p>
                ) : (
                  <ul className="divide-y divide-border/70 rounded-xl border border-border/80 bg-card/40">
                    {attachedWorkers.map((worker) => (
                      <li key={worker.workerId} className="grid gap-2 px-3 py-2.5">
                        <div className="flex min-w-0 items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2.5">
                            <span
                              aria-hidden
                              className="inline-flex size-7 shrink-0 items-center justify-center rounded-full border border-info/30 bg-info/10 text-info-foreground"
                            >
                              <CpuIcon className="size-3.5" />
                            </span>
                            <div className="min-w-0">
                              <div className="flex min-w-0 items-center gap-1.5">
                                <span
                                  className="truncate text-sm font-medium text-foreground"
                                  dir={textDirection(worker.workerName)}
                                >
                                  @{worker.workerName}
                                </span>
                                {worker.machineName ? (
                                  <Badge size="sm" variant="secondary">
                                    {worker.machineName}
                                  </Badge>
                                ) : null}
                              </div>
                            </div>
                          </div>
                          {canManageWorkers ? (
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost-destructive"
                              disabled={busy}
                              aria-busy={busyAction === `remove-worker:${worker.workerId}`}
                              aria-label={gt`Remove ${{ name: worker.workerName }}`}
                              onClick={() => void handleRemoveWorker(worker.workerId)}
                            >
                              <Trash2Icon aria-hidden />
                              {copy.removeWorker}
                            </Button>
                          ) : (
                            <Badge
                              size="sm"
                              variant={worker.allowMemberMentions ? "info" : "secondary"}
                            >
                              {worker.allowMemberMentions
                                ? copy.membersCanMention
                                : copy.ownerOnlyTrigger}
                            </Badge>
                          )}
                        </div>
                        {canManageWorkers && hasFamilyMembers ? (
                          <div className="flex items-center justify-between gap-2 border-t border-border/50 pt-2 text-xs">
                            <span className="text-muted-foreground">
                              {copy.allowMemberMentions}
                            </span>
                            <Switch
                              checked={worker.allowMemberMentions}
                              disabled={busy}
                              aria-label={gt`Allow members to mention ${{ name: worker.workerName }}`}
                              onCheckedChange={(checked) => {
                                if (checked) {
                                  setConfirmAllowMemberWorker({
                                    workerId: worker.workerId,
                                    workerName: worker.workerName,
                                  });
                                  return;
                                }
                                void handleToggleWorkerMemberMentions(worker.workerId, false);
                              }}
                            />
                          </div>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
                <p className="text-2xs leading-relaxed text-muted-foreground">
                  {copy.roomWorkersHint}
                </p>
              </section>
            ) : null}

            {detail?.origin?.kind === "room-topic" ? (
              <section className="grid gap-1.5 rounded-xl border border-border/70 bg-muted/20 p-3 text-xs">
                <span className="font-medium text-foreground">
                  <T>
                    Topic from <Var>{detail.origin.sourceRoomTitle}</Var>
                  </T>
                </span>
                {detail.origin.seedQuote ? (
                  <p
                    className="whitespace-pre-wrap wrap-anywhere text-muted-foreground"
                    dir={textDirection(detail.origin.seedQuote)}
                  >
                    {detail.origin.seedQuote}
                  </p>
                ) : null}
              </section>
            ) : null}

            <section className="grid gap-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
                  <T>Participants</T>
                </h3>
                {canEditParticipants && !editingParticipants ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={handleOpenParticipantEditor}
                  >
                    <UserPlusIcon aria-hidden />
                    <T>Manage</T>
                  </Button>
                ) : null}
              </div>

              {editingParticipants ? (
                <div className="grid gap-2.5 rounded-xl border border-border/80 p-3">
                  <ul className="divide-y divide-border/70">
                    {snapshot.directory
                      .filter((entry) => entry.id !== snapshot.selfActorId)
                      .map((entry) => {
                        const checked = draftParticipantIds.includes(entry.id);
                        return (
                          <li key={entry.id} className="py-2 first:pt-0 last:pb-0">
                            <label className="flex cursor-pointer items-center gap-2.5">
                              <Checkbox
                                checked={checked}
                                disabled={busy}
                                onCheckedChange={(next) => {
                                  setDraftParticipantIds((current) =>
                                    next === true
                                      ? current.includes(entry.id)
                                        ? current
                                        : [...current, entry.id]
                                      : current.filter((id) => id !== entry.id),
                                  );
                                }}
                              />
                              <FamilyAvatarBadge avatar={entry.avatar} size="sm" />
                              <span
                                className="min-w-0 flex-1 truncate text-sm text-foreground"
                                dir={textDirection(entry.name)}
                              >
                                {entry.name}
                              </span>
                            </label>
                          </li>
                        );
                      })}
                  </ul>
                  <div className="flex items-center justify-end gap-2">
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      onClick={() => setEditingParticipants(false)}
                    >
                      <T>Cancel</T>
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      disabled={busy}
                      aria-busy={busyAction === "participants"}
                      onClick={() => void handleSaveParticipants()}
                    >
                      <T>Save participants</T>
                    </Button>
                  </div>
                </div>
              ) : (
                <ul className="divide-y divide-border/70 rounded-xl border border-border/80 bg-card/40">
                  {room.participants.map((person) => (
                    <li
                      key={person.id}
                      className="flex min-w-0 items-center justify-between gap-2 px-3 py-2"
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <FamilyAvatarBadge avatar={person.avatar} size="sm" />
                        <span
                          className="truncate text-sm text-foreground"
                          dir={textDirection(person.name)}
                        >
                          {person.name}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        {person.kind === "owner" ? (
                          <Badge size="sm" variant="secondary">
                            {copy.ownerBadge}
                          </Badge>
                        ) : null}
                        {person.id === snapshot.selfActorId ? (
                          <Badge size="sm" variant="info">
                            <T context="badge identifying the current user in a participant list">
                              You
                            </T>
                          </Badge>
                        ) : null}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {canCreateTopic || relatedTopics.length > 0 ? (
              <section className="grid gap-2">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
                    <T>Topics</T>
                  </h3>
                  {canCreateTopic ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      onClick={() => {
                        onClose();
                        onStartTopic();
                      }}
                    >
                      <HashIcon aria-hidden />
                      <T>Start topic</T>
                    </Button>
                  ) : null}
                </div>
                {relatedTopics.length > 0 ? (
                  <ul className="divide-y divide-border/70 rounded-xl border border-border/80">
                    {relatedTopics.map((topic) => (
                      <li key={topic.id}>
                        <button
                          type="button"
                          onClick={() => {
                            onClose();
                            onSelectRoom(topic.id);
                          }}
                          className="flex min-h-10 w-full cursor-pointer items-center gap-2 px-3 py-2 text-start text-sm hover:bg-accent/50"
                        >
                          <HashIcon
                            aria-hidden
                            className="size-3.5 shrink-0 text-muted-foreground"
                          />
                          <span
                            className="min-w-0 flex-1 truncate text-foreground"
                            dir={textDirection(topic.title)}
                          >
                            {topic.title}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    <T>Start a topic to branch off a focused discussion with selected members.</T>
                  </p>
                )}
              </section>
            ) : null}

            {canLeave ? (
              <section className="border-t border-border/70 pt-4">
                <Button
                  type="button"
                  size="sm"
                  variant="destructive-outline"
                  disabled={busy}
                  onClick={() => setConfirmLeave(true)}
                >
                  <LogOutIcon aria-hidden />
                  <T>Leave room</T>
                </Button>
              </section>
            ) : null}
          </div>
        </SheetPopup>
      </Sheet>

      {confirmAllowMemberWorker !== null
        ? (() => {
            const confirmCopy = pavraFamilyAllowMemberMentionsConfirm(
              confirmAllowMemberWorker.workerName,
              m,
            );
            return (
              <FamilyConfirmAlertDialog
                open
                title={confirmCopy.title}
                description={confirmCopy.description}
                confirmLabel={confirmCopy.confirmLabel}
                destructive={false}
                busy={busyAction === `perm-worker:${confirmAllowMemberWorker.workerId}`}
                onConfirm={() =>
                  void handleToggleWorkerMemberMentions(confirmAllowMemberWorker.workerId, true)
                }
                onOpenChange={(nextOpen) => {
                  if (!nextOpen) setConfirmAllowMemberWorker(null);
                }}
              />
            );
          })()
        : null}

      <FamilyConfirmAlertDialog
        open={confirmLeave}
        title={gt`Leave this room?`}
        description={gt`You will stop receiving messages in "${{ room: displayTitle }}".`}
        confirmLabel={gt({ context: "verb, leaves a family chat room" })`Leave`}
        busy={busyAction === "leave"}
        onConfirm={() => void handleConfirmLeave()}
        onOpenChange={setConfirmLeave}
      />
    </>
  );
}
