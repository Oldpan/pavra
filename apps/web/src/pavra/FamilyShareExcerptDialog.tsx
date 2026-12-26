import { familyErrorCode } from "@t3tools/client-runtime/pavra/family";
import type { FamilyChatController } from "@t3tools/client-runtime/pavra/familyChatStore";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import type { PavraFamilyErrorCode } from "@t3tools/contracts/pavraFamily";
import {
  PAVRA_FAMILY_EXCERPT_LABEL_MAX_CHARS,
  PAVRA_FAMILY_EXCERPT_MAX_CHARS,
  PAVRA_FAMILY_ROOM_TITLE_MAX,
  PAVRA_FAMILY_SHARED_EXCERPTS_MAX,
  PAVRA_FAMILY_SHARED_FILES_MAX,
  type PavraFamilyHumanActorId,
  type PavraFamilyRoomId,
  type PavraFamilySharedExcerptInput,
  type PavraFamilyShareFileRef,
} from "@t3tools/contracts/pavraFamilyChat";
import {
  pavraFamilyChatCopy,
  pavraFamilyChatErrorMessage,
} from "@t3tools/shared/pavra/familyChatCopy";
import { PAVRA } from "@t3tools/shared/pavraIdentity";
import { T, useGT, useMessages, Var } from "gt-react";
import { FileTextIcon, ShieldCheckIcon } from "lucide-react";
import { createContext, useContext, useState } from "react";

import { Alert, AlertDescription } from "~/components/ui/alert";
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
import { Spinner } from "~/components/ui/spinner";
import { Switch } from "~/components/ui/switch";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { useThreadVisibleTurnItems } from "~/state/entities";
import { textDirection } from "~/textDirection";
import {
  useFamilyChatSnapshot,
  useFamilyCoordinatorHosts,
  useOwnerFamilyChatController,
} from "./familyChatClient";
import { familyExcerptValidationMessage, familyRoomTitleValidationMessage } from "./familyCopy";
import {
  extractShareableSideChatItems,
  formatFamilyByteSize,
  sanitizeMultilineExcerptDraft,
  validateFamilyExcerptLabel,
  validateFamilyExcerptText,
  validateFamilyRoomTitle,
  type ShareableSideChatExcerpt,
} from "./familyLogic";
import { FamilyAvatarBadge } from "./FamilySharedUi";

export interface FamilyShareTriggerRequest {
  readonly threadId: ThreadId;
  readonly initialTitle?: string | undefined;
  readonly initialMessageId?: string | undefined;
  readonly initialExcerptText?: string | undefined;
}

export const FamilyShareActionContext = createContext<
  ((request: FamilyShareTriggerRequest) => void) | null
>(null);

export function useFamilyShareAction(): ((request: FamilyShareTriggerRequest) => void) | null {
  return useContext(FamilyShareActionContext);
}

type SettledShare =
  | { readonly ok: true; readonly roomId: PavraFamilyRoomId }
  | { readonly ok: false; readonly code: PavraFamilyErrorCode };

function settleShare(
  run: () => Promise<{ readonly room: { readonly id: PavraFamilyRoomId } }>,
): Promise<SettledShare> {
  return run().then(
    (result) => ({ ok: true as const, roomId: result.room.id }),
    (error: unknown) => ({ ok: false as const, code: familyErrorCode(error) }),
  );
}

interface EditableExcerptState {
  readonly selected: boolean;
  readonly label: string;
  readonly text: string;
}

export interface FamilyShareExcerptDialogProps {
  readonly environmentId: EnvironmentId;
  readonly sourceThreadId: ThreadId;
  readonly initialTitle?: string | undefined;
  readonly initialMessageId?: string | undefined;
  readonly initialExcerptText?: string | undefined;
  readonly assistantDisplayName?: string | undefined;
  readonly itemsOverride?: ReadonlyArray<OrchestrationV2ProjectedTurnItem> | undefined;
  readonly controllerOverride?: FamilyChatController | null | undefined;
  readonly onShared: (result: {
    readonly roomId: PavraFamilyRoomId;
    readonly environmentId: EnvironmentId;
  }) => void;
  readonly onClose: () => void;
}

export function FamilyShareExcerptDialog({
  environmentId,
  sourceThreadId,
  initialTitle,
  initialMessageId,
  initialExcerptText,
  assistantDisplayName,
  itemsOverride,
  controllerOverride,
  onShared,
  onClose,
}: FamilyShareExcerptDialogProps) {
  const gt = useGT();
  const m = useMessages();
  const copy = pavraFamilyChatCopy(m);
  const { coordinators } = useFamilyCoordinatorHosts();
  const host =
    coordinators.chatEligible.find((item) => item.environmentId === environmentId) ?? null;

  const acquiredController = useOwnerFamilyChatController({
    environmentId: controllerOverride === undefined ? (host?.environmentId ?? null) : null,
    hostId: controllerOverride === undefined ? (host?.hostId ?? null) : null,
    chatSupported: host?.chatSupported ?? false,
    enabled: controllerOverride === undefined && host !== null,
  });
  const controller = controllerOverride !== undefined ? controllerOverride : acquiredController;
  const snapshot = useFamilyChatSnapshot(controller);

  const liveItems = useThreadVisibleTurnItems(
    itemsOverride === undefined ? { environmentId, threadId: sourceThreadId } : null,
  );
  const turnItems = itemsOverride ?? liveItems;

  const extracted = extractShareableSideChatItems(turnItems, {
    sourceThreadId,
    ownerLabel: copy.ownerBadge,
    assistantLabel: assistantDisplayName?.trim() || PAVRA.name,
  });

  const excerpts: readonly ShareableSideChatExcerpt[] =
    extracted.excerpts.length > 0
      ? extracted.excerpts
      : initialMessageId !== undefined && initialExcerptText !== undefined
        ? [
            {
              id: initialMessageId,
              messageId: initialMessageId,
              role: "assistant" as const,
              label: assistantDisplayName?.trim() || PAVRA.name,
              text: sanitizeMultilineExcerptDraft(
                initialExcerptText,
                PAVRA_FAMILY_EXCERPT_MAX_CHARS,
              ),
            },
          ].filter((item) => item.text.length > 0)
        : [];

  const [title, setTitle] = useState(() =>
    (initialTitle ?? "").trim().slice(0, PAVRA_FAMILY_ROOM_TITLE_MAX),
  );
  // Pre-check ONLY the tapped message (never select-all); files ALWAYS default unchecked.
  const [excerptEdits, setExcerptEdits] = useState<Readonly<Record<string, EditableExcerptState>>>(
    () => {
      const initial: Record<string, EditableExcerptState> = {};
      for (const excerpt of excerpts) {
        const preChecked =
          initialMessageId !== undefined &&
          (excerpt.messageId === initialMessageId || excerpt.id === initialMessageId);
        initial[excerpt.id] = {
          selected: preChecked,
          label: excerpt.label,
          text: excerpt.text,
        };
      }
      return initial;
    },
  );
  const [selectedFileKeys, setSelectedFileKeys] = useState<readonly string[]>([]);
  const [selectedMemberIds, setSelectedMemberIds] = useState<readonly PavraFamilyHumanActorId[]>(
    [],
  );
  const [assistantEnabled, setAssistantEnabled] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const familyMembers = snapshot.directory.filter((entry) => entry.kind === "member");

  const getExcerptState = (excerpt: ShareableSideChatExcerpt): EditableExcerptState =>
    excerptEdits[excerpt.id] ?? {
      selected: false,
      label: excerpt.label,
      text: excerpt.text,
    };

  const selectedExcerpts = excerpts.filter((excerpt) => getExcerptState(excerpt).selected);

  const updateExcerptState = (
    excerpt: ShareableSideChatExcerpt,
    patch: Partial<EditableExcerptState>,
  ) => {
    setExcerptEdits((current) => {
      const prev = current[excerpt.id] ?? {
        selected: false,
        label: excerpt.label,
        text: excerpt.text,
      };
      return {
        ...current,
        [excerpt.id]: { ...prev, ...patch },
      };
    });
    setConfirmed(false);
    setErrorText(null);
  };

  const toggleFile = (fileKey: string, checked: boolean) => {
    setSelectedFileKeys((current) => {
      if (checked) {
        if (current.includes(fileKey) || current.length >= PAVRA_FAMILY_SHARED_FILES_MAX) {
          return current;
        }
        return [...current, fileKey];
      }
      return current.filter((key) => key !== fileKey);
    });
    setConfirmed(false);
    setErrorText(null);
  };

  const toggleMember = (memberId: PavraFamilyHumanActorId, checked: boolean) => {
    setSelectedMemberIds((current) =>
      checked
        ? current.includes(memberId)
          ? current
          : [...current, memberId]
        : current.filter((id) => id !== memberId),
    );
    setConfirmed(false);
    setErrorText(null);
  };

  const handleSubmit = async () => {
    if (busy || controller === null || !confirmed) return;
    const validatedTitle = validateFamilyRoomTitle(title);
    if (!validatedTitle.ok) {
      setErrorText(familyRoomTitleValidationMessage(validatedTitle.reason, m));
      return;
    }

    if (selectedExcerpts.length > PAVRA_FAMILY_SHARED_EXCERPTS_MAX) {
      setErrorText(
        gt`Select at most ${{ count: PAVRA_FAMILY_SHARED_EXCERPTS_MAX }} excerpts to share.`,
      );
      return;
    }

    const preparedExcerpts: Array<PavraFamilySharedExcerptInput> = [];
    for (const excerpt of selectedExcerpts) {
      const draft = getExcerptState(excerpt);
      const checkedLabel = validateFamilyExcerptLabel(draft.label);
      if (!checkedLabel.ok) {
        setErrorText(gt`Provide a valid label for every selected excerpt.`);
        return;
      }
      const checkedText = validateFamilyExcerptText(draft.text);
      if (!checkedText.ok) {
        setErrorText(familyExcerptValidationMessage(checkedText.reason, m));
        return;
      }
      preparedExcerpts.push({ label: checkedLabel.value, text: checkedText.value });
    }

    const preparedFiles: Array<PavraFamilyShareFileRef> = extracted.files
      .filter((file) => selectedFileKeys.includes(file.key))
      .slice(0, PAVRA_FAMILY_SHARED_FILES_MAX)
      .map((file) => ({
        itemId: file.itemId,
        attachmentId: file.attachmentId,
      }));

    if (preparedExcerpts.length + preparedFiles.length === 0) {
      setErrorText(gt`Select at least one excerpt or file to share.`);
      return;
    }

    if (selectedMemberIds.length === 0) {
      setErrorText(gt`Choose at least one family member to share this topic with.`);
      return;
    }

    const participantIds: readonly PavraFamilyHumanActorId[] = ["owner", ...selectedMemberIds];

    setBusy(true);
    setErrorText(null);
    const outcome = await settleShare(() =>
      controller.shareSideChat({
        sourceThreadId,
        title: validatedTitle.value,
        participantIds,
        excerpts: preparedExcerpts,
        files: preparedFiles,
        assistantEnabled,
        confirmed: true,
      }),
    );
    setBusy(false);

    if (!outcome.ok) {
      setErrorText(pavraFamilyChatErrorMessage(outcome.code, m));
      return;
    }

    toastManager.add({ type: "success", title: gt`Shared to a new family topic` });
    onShared({ roomId: outcome.roomId, environmentId });
    onClose();
  };

  const canSubmit =
    !busy &&
    controller !== null &&
    confirmed &&
    title.trim().length > 0 &&
    selectedMemberIds.length > 0 &&
    selectedExcerpts.length + selectedFileKeys.length > 0;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <T>Share to a new family topic</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Choose the exact plain-text excerpts and allowlisted files to copy into a brand-new
              family topic room.
            </T>
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="grid gap-4">
            <Alert variant="info">
              <ShieldCheckIcon aria-hidden />
              <AlertDescription>{copy.shareSideChatNotice}</AlertDescription>
            </Alert>

            {errorText ? (
              <Alert variant="error">
                <AlertDescription>{errorText}</AlertDescription>
              </Alert>
            ) : null}

            <label className="grid gap-1.5 text-sm">
              <span className="font-medium text-foreground">
                <T>New topic title</T>
              </span>
              <Input
                autoFocus
                disabled={busy}
                maxLength={PAVRA_FAMILY_ROOM_TITLE_MAX}
                value={title}
                placeholder={gt`e.g. Travel itinerary notes`}
                onChange={(event) => {
                  setTitle(event.target.value);
                  setErrorText(null);
                }}
              />
            </label>

            <section className="grid gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium text-foreground">
                  <T>Family participants</T>
                </span>
                <span className="text-xs text-muted-foreground">
                  <T>Owner is included automatically</T>
                </span>
              </div>
              {!snapshot.synced && snapshot.syncing ? (
                <div
                  role="status"
                  className="flex items-center gap-2 py-2 text-xs text-muted-foreground"
                >
                  <Spinner className="size-3.5" />
                  <T>Loading family directory…</T>
                </div>
              ) : familyMembers.length === 0 ? (
                <p className="rounded-lg border border-border/70 bg-muted/20 px-3 py-2.5 text-xs text-muted-foreground">
                  <T>No active family members found on this coordinator.</T>
                </p>
              ) : (
                <ul className="divide-y divide-border/70 rounded-xl border border-border/80">
                  {familyMembers.map((member) => {
                    const checked = selectedMemberIds.includes(member.id);
                    return (
                      <li key={member.id} className="px-3 py-2">
                        <label className="flex cursor-pointer items-center gap-2.5">
                          <Checkbox
                            checked={checked}
                            disabled={busy}
                            onCheckedChange={(next) => toggleMember(member.id, next === true)}
                          />
                          <FamilyAvatarBadge avatar={member.avatar} size="sm" />
                          <span
                            className="min-w-0 flex-1 truncate text-sm text-foreground"
                            dir={textDirection(member.name)}
                          >
                            {member.name}
                          </span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            <section className="grid gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium text-foreground">
                  <T>Selected plain-text excerpts</T>
                </span>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {selectedExcerpts.length} / {PAVRA_FAMILY_SHARED_EXCERPTS_MAX}
                </span>
              </div>
              {excerpts.length === 0 ? (
                <p className="rounded-lg border border-border/70 bg-muted/20 px-3 py-2.5 text-xs text-muted-foreground">
                  <T>No completed messages are available to excerpt in this chat.</T>
                </p>
              ) : (
                <div className="grid max-h-60 gap-2 overflow-y-auto rounded-xl border border-border/80 p-2.5">
                  {excerpts.map((excerpt) => {
                    const draft = getExcerptState(excerpt);
                    const limitReached =
                      !draft.selected &&
                      selectedExcerpts.length >= PAVRA_FAMILY_SHARED_EXCERPTS_MAX;
                    return (
                      <div
                        key={excerpt.id}
                        className="grid gap-2 rounded-lg border border-border/70 bg-muted/15 p-2.5"
                      >
                        <label className="flex cursor-pointer items-start gap-2.5">
                          <Checkbox
                            checked={draft.selected}
                            disabled={busy || limitReached}
                            onCheckedChange={(next) =>
                              updateExcerptState(excerpt, { selected: next === true })
                            }
                          />
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <span className="block text-xs font-medium text-foreground">
                              {draft.label}
                            </span>
                            {!draft.selected ? (
                              <p
                                className="line-clamp-2 text-xs text-muted-foreground"
                                dir={textDirection(draft.text)}
                              >
                                {draft.text}
                              </p>
                            ) : null}
                          </div>
                        </label>
                        {draft.selected ? (
                          <div className="grid gap-2 ps-6">
                            <Input
                              disabled={busy}
                              maxLength={PAVRA_FAMILY_EXCERPT_LABEL_MAX_CHARS}
                              value={draft.label}
                              aria-label={gt`Excerpt label`}
                              onChange={(event) =>
                                updateExcerptState(excerpt, { label: event.target.value })
                              }
                            />
                            <Textarea
                              rows={3}
                              disabled={busy}
                              maxLength={PAVRA_FAMILY_EXCERPT_MAX_CHARS}
                              value={draft.text}
                              aria-label={gt`Editable excerpt text`}
                              onChange={(event) =>
                                updateExcerptState(excerpt, { text: event.target.value })
                              }
                            />
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {extracted.files.length > 0 ? (
              <section className="grid gap-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-medium text-foreground">
                    <T>Optional file copies (2 MiB max each)</T>
                  </span>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {selectedFileKeys.length} / {PAVRA_FAMILY_SHARED_FILES_MAX}
                  </span>
                </div>
                <ul className="divide-y divide-border/70 rounded-xl border border-border/80">
                  {extracted.files.map((file) => {
                    const checked = selectedFileKeys.includes(file.key);
                    const limitReached =
                      !checked && selectedFileKeys.length >= PAVRA_FAMILY_SHARED_FILES_MAX;
                    return (
                      <li key={file.key} className="px-3 py-2">
                        <label className="flex cursor-pointer items-center gap-2.5">
                          <Checkbox
                            checked={checked}
                            disabled={busy || limitReached}
                            onCheckedChange={(next) => toggleFile(file.key, next === true)}
                          />
                          <FileTextIcon
                            aria-hidden
                            className="size-4 shrink-0 text-muted-foreground"
                          />
                          <div className="min-w-0 flex-1">
                            <p
                              className="truncate text-xs font-medium text-foreground"
                              dir={textDirection(file.name)}
                            >
                              {file.name}
                            </p>
                            <p className="text-2xs text-muted-foreground">
                              {file.mimeType} · {formatFamilyByteSize(file.sizeBytes)}
                            </p>
                          </div>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ) : null}

            <div className="flex items-start justify-between gap-3 rounded-xl border border-border/70 bg-muted/20 p-3">
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="text-sm font-medium text-foreground">{copy.allowPavraInGroup}</p>
                <p className="text-xs text-muted-foreground">{copy.allowPavraInGroupHint}</p>
              </div>
              <Switch
                checked={assistantEnabled}
                disabled={busy}
                aria-label={copy.allowPavraInGroup}
                onCheckedChange={(next) => {
                  setAssistantEnabled(next);
                  setConfirmed(false);
                  setErrorText(null);
                }}
              />
            </div>

            <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-border/80 bg-card/40 p-3 text-xs text-foreground">
              <Checkbox
                checked={confirmed}
                disabled={busy}
                onCheckedChange={(next) => {
                  setConfirmed(next === true);
                  setErrorText(null);
                }}
              />
              <span>
                <T>
                  I have reviewed the <Var>{selectedExcerpts.length}</Var> excerpt(s) and{" "}
                  <Var>{selectedFileKeys.length}</Var> file(s) above and confirm only these items
                  will be copied into a new family topic.
                </T>
              </span>
            </label>
          </div>
        </DialogPanel>

        <DialogFooter>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!canSubmit}
            aria-busy={busy}
            onClick={() => void handleSubmit()}
          >
            <T>Share to family topic</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
