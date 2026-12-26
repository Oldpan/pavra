import { familyErrorCode } from "@t3tools/client-runtime/pavra/family";
import type {
  FamilyChatController,
  FamilyChatResolvedRoom,
  FamilyChatSnapshot,
} from "@t3tools/client-runtime/pavra/familyChatStore";
import type { PavraFamilyErrorCode } from "@t3tools/contracts/pavraFamily";
import {
  PAVRA_FAMILY_ROOM_TITLE_MAX,
  PAVRA_FAMILY_SEED_QUOTE_MAX_CHARS,
  type PavraFamilyDirectoryEntry,
  type PavraFamilyHumanActorId,
  type PavraFamilyMessage,
  type PavraFamilyRoomId,
} from "@t3tools/contracts/pavraFamilyChat";
import {
  pavraFamilyChatCopy,
  pavraFamilyChatErrorMessage,
} from "@t3tools/shared/pavra/familyChatCopy";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { Alert, AlertDescription } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Switch } from "~/components/ui/switch";
import { Textarea } from "~/components/ui/textarea";
import { textDirection } from "~/textDirection";
import { familyRoomTitleValidationMessage } from "./familyCopy";
import {
  sanitizeMultilineExcerptDraft,
  validateFamilyRoomTitle,
  validateFamilySeedQuote,
} from "./familyLogic";
import { FamilyAvatarBadge } from "./FamilySharedUi";

export type FamilyChatCreateDialogMode =
  | { readonly kind: "dm" }
  | { readonly kind: "group" }
  | {
      readonly kind: "topic";
      readonly sourceRoom: FamilyChatResolvedRoom;
      readonly seedMessage?: PavraFamilyMessage | undefined;
    };

type SettledRoomId =
  | { readonly ok: true; readonly roomId: PavraFamilyRoomId }
  | { readonly ok: false; readonly code: PavraFamilyErrorCode };

function settleCreateRoom(
  run: () => Promise<{ readonly room: { readonly id: PavraFamilyRoomId } }>,
): Promise<SettledRoomId> {
  return run().then(
    (result) => ({ ok: true as const, roomId: result.room.id }),
    (error: unknown) => ({ ok: false as const, code: familyErrorCode(error) }),
  );
}

export function FamilyChatCreateDialog({
  mode,
  role,
  controller,
  snapshot,
  onCreated,
  onClose,
}: {
  readonly mode: FamilyChatCreateDialogMode;
  readonly role: "member" | "owner";
  readonly controller: FamilyChatController;
  readonly snapshot: FamilyChatSnapshot;
  readonly onCreated: (roomId: PavraFamilyRoomId) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const copy = pavraFamilyChatCopy(m);
  const selfActorId = snapshot.selfActorId;
  const canCreateWorkerOnlyGroup =
    mode.kind === "group" && role === "owner" && snapshot.workersSupported;

  const selectablePeople: readonly PavraFamilyDirectoryEntry[] =
    mode.kind === "topic"
      ? mode.sourceRoom.participantIds
          .map((id) => snapshot.directoryById[id])
          .filter(
            (entry): entry is PavraFamilyDirectoryEntry =>
              entry !== undefined && entry.id !== selfActorId,
          )
      : snapshot.directory.filter((entry) => entry.id !== selfActorId);

  const [title, setTitle] = useState("");
  const [selectedIds, setSelectedIds] = useState<readonly PavraFamilyHumanActorId[]>(() =>
    mode.kind === "topic" ? selectablePeople.map((person) => person.id) : [],
  );
  const [includeSeedQuote, setIncludeSeedQuote] = useState(
    mode.kind === "topic" && mode.seedMessage !== undefined,
  );
  const [seedQuoteText, setSeedQuoteText] = useState(() =>
    mode.kind === "topic" && mode.seedMessage !== undefined
      ? sanitizeMultilineExcerptDraft(mode.seedMessage.text, PAVRA_FAMILY_SEED_QUOTE_MAX_CHARS)
      : "",
  );
  const [assistantEnabled, setAssistantEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const toggleParticipant = (actorId: PavraFamilyHumanActorId, checked: boolean) => {
    setSelectedIds((current) => {
      if (checked) {
        return current.includes(actorId) ? current : [...current, actorId];
      }
      return current.filter((id) => id !== actorId);
    });
  };

  const handleStartDm = async (peerActorId: PavraFamilyHumanActorId) => {
    if (busy) return;
    setBusy(true);
    setErrorText(null);
    const outcome = await settleCreateRoom(() => controller.createDm(peerActorId));
    setBusy(false);
    if (!outcome.ok) {
      setErrorText(pavraFamilyChatErrorMessage(outcome.code, m));
      return;
    }
    onCreated(outcome.roomId);
    onClose();
  };

  const handleSubmitGroupOrTopic = async () => {
    if (busy || mode.kind === "dm") return;
    const validatedTitle = validateFamilyRoomTitle(title);
    if (!validatedTitle.ok) {
      setErrorText(familyRoomTitleValidationMessage(validatedTitle.reason, m));
      return;
    }
    const participantIds: Array<PavraFamilyHumanActorId> =
      selfActorId !== null && !selectedIds.includes(selfActorId)
        ? [selfActorId, ...selectedIds]
        : [...selectedIds];
    if (mode.kind === "group" && !canCreateWorkerOnlyGroup && participantIds.length < 2) {
      setErrorText(gt`Choose at least one other family member for the group.`);
      return;
    }

    let validatedQuote: string | undefined;
    if (mode.kind === "topic" && includeSeedQuote) {
      const checkedQuote = validateFamilySeedQuote(seedQuoteText);
      if (!checkedQuote.ok) {
        setErrorText(
          gt`Keep the quoted message within 500 characters without hidden control characters.`,
        );
        return;
      }
      validatedQuote = checkedQuote.value;
    }

    setBusy(true);
    setErrorText(null);

    const outcome =
      mode.kind === "group"
        ? await settleCreateRoom(() =>
            controller.createGroup({
              title: validatedTitle.value,
              participantIds,
            }),
          )
        : await settleCreateRoom(() =>
            controller.createTopic({
              sourceRoomId: mode.sourceRoom.id,
              title: validatedTitle.value,
              participantIds,
              ...(includeSeedQuote && mode.seedMessage !== undefined
                ? { seedMessageId: mode.seedMessage.id }
                : {}),
              ...(validatedQuote !== undefined ? { seedQuote: validatedQuote } : {}),
              ...(role === "owner" ? { assistantEnabled } : {}),
            }),
          );

    setBusy(false);
    if (!outcome.ok) {
      setErrorText(pavraFamilyChatErrorMessage(outcome.code, m));
      return;
    }
    onCreated(outcome.roomId);
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {mode.kind === "dm" ? (
              <T>New direct message</T>
            ) : mode.kind === "group" ? (
              <T>New family group</T>
            ) : (
              <T>Start a topic</T>
            )}
          </DialogTitle>
          <DialogDescription>
            {mode.kind === "dm" ? (
              <T>Start a private 1:1 conversation with a family member.</T>
            ) : mode.kind === "group" ? (
              canCreateWorkerOnlyGroup ? (
                <T>
                  Create a family group or a private collaboration room for named workers. Pavra
                  stays off unless you enable it.
                </T>
              ) : (
                <T>
                  Create a group chat for family members. Pavra stays off unless the host owner
                  enables it.
                </T>
              )
            ) : (
              <T>
                Create a focused topic with selected participants from this room. Full room history
                is not copied.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="grid gap-4">
            {errorText ? (
              <Alert variant="error">
                <AlertDescription>{errorText}</AlertDescription>
              </Alert>
            ) : null}

            {mode.kind === "dm" ? (
              selectablePeople.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  <T>No other family members are available to message yet.</T>
                </p>
              ) : (
                <ul className="divide-y divide-border/70 rounded-xl border border-border/80">
                  {selectablePeople.map((person) => (
                    <li key={person.id}>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleStartDm(person.id)}
                        className="flex min-h-12 w-full cursor-pointer items-center gap-3 px-3 py-2 text-start transition-colors hover:bg-accent/50 disabled:pointer-events-none disabled:opacity-50"
                      >
                        <FamilyAvatarBadge avatar={person.avatar} size="sm" />
                        <span
                          className="min-w-0 flex-1 truncate text-sm font-medium text-foreground"
                          dir={textDirection(person.name)}
                        >
                          {person.name}
                        </span>
                        {person.kind === "owner" ? (
                          <Badge size="sm" variant="secondary">
                            {copy.ownerBadge}
                          </Badge>
                        ) : null}
                      </button>
                    </li>
                  ))}
                </ul>
              )
            ) : (
              <>
                <label className="grid gap-1.5 text-sm">
                  <span className="font-medium text-foreground">
                    {mode.kind === "group" ? <T>Group name</T> : <T>Topic title</T>}
                  </span>
                  <Input
                    autoFocus
                    disabled={busy}
                    maxLength={PAVRA_FAMILY_ROOM_TITLE_MAX}
                    value={title}
                    placeholder={
                      mode.kind === "group" ? gt`e.g. Weekend plans` : gt`e.g. Summer trip budget`
                    }
                    onChange={(event) => {
                      setTitle(event.target.value);
                      setErrorText(null);
                    }}
                  />
                </label>

                <div className="grid gap-2">
                  <span className="text-sm font-medium text-foreground">
                    <T>Participants</T>
                  </span>
                  {canCreateWorkerOnlyGroup ? (
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      {copy.ownerCollabGroupHint}
                    </p>
                  ) : null}
                  {selectablePeople.length === 0 ? (
                    <p className="text-xs text-muted-foreground">
                      {canCreateWorkerOnlyGroup ? (
                        <T>
                          No family members yet. You can still create a private room and add named
                          workers inside Room info.
                        </T>
                      ) : (
                        <T>No other participants available.</T>
                      )}
                    </p>
                  ) : (
                    <ul className="divide-y divide-border/70 rounded-xl border border-border/80">
                      {selectablePeople.map((person) => {
                        const checked = selectedIds.includes(person.id);
                        return (
                          <li key={person.id} className="px-3 py-2">
                            <label className="flex cursor-pointer items-center gap-2.5">
                              <Checkbox
                                checked={checked}
                                disabled={busy}
                                onCheckedChange={(next) =>
                                  toggleParticipant(person.id, next === true)
                                }
                              />
                              <FamilyAvatarBadge avatar={person.avatar} size="sm" />
                              <span
                                className="min-w-0 flex-1 truncate text-sm text-foreground"
                                dir={textDirection(person.name)}
                              >
                                {person.name}
                              </span>
                              {person.kind === "owner" ? (
                                <Badge size="sm" variant="secondary">
                                  {copy.ownerBadge}
                                </Badge>
                              ) : null}
                            </label>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>

                {mode.kind === "topic" && mode.seedMessage !== undefined ? (
                  <div className="grid gap-2 rounded-xl border border-border/70 bg-muted/20 p-3">
                    <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-foreground">
                      <Checkbox
                        checked={includeSeedQuote}
                        disabled={busy}
                        onCheckedChange={(next) => setIncludeSeedQuote(next === true)}
                      />
                      <T>Include selected message as topic quote</T>
                    </label>
                    {includeSeedQuote ? (
                      <Textarea
                        rows={3}
                        disabled={busy}
                        maxLength={PAVRA_FAMILY_SEED_QUOTE_MAX_CHARS}
                        value={seedQuoteText}
                        aria-label={gt`Topic seed quote`}
                        onChange={(event) => setSeedQuoteText(event.target.value)}
                      />
                    ) : null}
                  </div>
                ) : null}

                {mode.kind === "topic" && role === "owner" ? (
                  <div className="flex items-start justify-between gap-3 rounded-xl border border-border/70 bg-muted/20 p-3">
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <p className="text-sm font-medium text-foreground">
                        {copy.allowPavraInGroup}
                      </p>
                      <p className="text-xs text-muted-foreground">{copy.allowPavraInGroupHint}</p>
                    </div>
                    <Switch
                      checked={assistantEnabled}
                      disabled={busy}
                      aria-label={copy.allowPavraInGroup}
                      onCheckedChange={setAssistantEnabled}
                    />
                  </div>
                ) : null}
              </>
            )}
          </div>
        </DialogPanel>

        <DialogFooter>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          {mode.kind !== "dm" ? (
            <Button
              type="button"
              size="sm"
              disabled={busy || title.trim().length === 0}
              aria-busy={busy}
              onClick={() => void handleSubmitGroupOrTopic()}
            >
              {mode.kind === "group" ? <T>Create group</T> : <T>Create topic</T>}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
