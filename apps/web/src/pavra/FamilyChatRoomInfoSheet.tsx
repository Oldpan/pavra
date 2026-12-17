import { familyErrorCode } from "@t3tools/client-runtime/pavra/family";
import type {
  FamilyChatController,
  FamilyChatResolvedRoom,
  FamilyChatSnapshot,
} from "@t3tools/client-runtime/pavra/familyChatStore";
import type {
  PavraFamilyErrorCode,
  PavraFamilyHumanActorId,
  PavraFamilyRoomDetail,
  PavraFamilyRoomId,
} from "@t3tools/contracts";
import {
  pavraFamilyChatCopy,
  pavraFamilyChatErrorMessage,
  pavraFamilyChatRoomKindLabel,
} from "@t3tools/shared/pavra/familyChatCopy";
import { T, useGT, useMessages, Var } from "gt-react";
import { BotIcon, HashIcon, LogOutIcon, UserPlusIcon } from "lucide-react";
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
  const [confirmLeave, setConfirmLeave] = useState(false);

  const displayTitle = resolveFamilyRoomDisplayTitle(
    room,
    snapshot.selfActorId,
    snapshot.directoryById,
  );
  const canToggleAssistant =
    role === "owner" && (room.kind === "group" || room.kind === "topic") && !room.readOnly;
  const canEditParticipants = role === "owner" && room.kind === "group" && !room.readOnly;
  const canLeave = room.kind === "group" || room.kind === "topic";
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
    if (nextIds.length < 2) {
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
