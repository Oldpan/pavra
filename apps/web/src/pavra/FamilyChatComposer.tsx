import type { FamilyChatResolvedRoom } from "@t3tools/client-runtime/pavra/familyChatStore";
import {
  buildFamilyMentionInputs,
  detectFamilyMentionTrigger,
  familyMentionTargetKey,
  filterFamilyMentionCandidates,
  insertFamilyMention,
  isInvocableMentionTarget,
  reconcileFamilyMentionsOnTextChange,
  removeFamilyMention,
  type FamilyComposerMention,
} from "@t3tools/client-runtime/pavra/familyMentions";
import {
  PAVRA_FAMILY_MESSAGE_MAX_CHARS,
  type PavraFamilyMentionCandidate,
  type PavraFamilyMentionInput,
  type PavraFamilyMessage,
  type PavraFamilyMessageId,
} from "@t3tools/contracts/pavraFamilyChat";
import { pavraFamilyChatCopy } from "@t3tools/shared/pavra/familyChatCopy";
import { T, useGT, useMessages, Var } from "gt-react";
import { AtSignIcon, BotIcon, CpuIcon, SendHorizontalIcon, XIcon } from "lucide-react";
import { useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Textarea } from "~/components/ui/textarea";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { AssistantAvatar } from "./AssistantAvatar";
import { familyMessageValidationMessage } from "./familyCopy";
import { validateFamilyMessageText } from "./familyLogic";
import { FamilyAvatarBadge } from "./FamilySharedUi";

export interface FamilyChatComposerProps {
  readonly role: "member" | "owner";
  readonly room: FamilyChatResolvedRoom;
  readonly mentionCandidates: readonly PavraFamilyMentionCandidate[];
  readonly replyToMessage: PavraFamilyMessage | null;
  readonly disabled?: boolean;
  readonly onClearReply: () => void;
  readonly onSend: (input: {
    readonly text: string;
    readonly mentions: readonly PavraFamilyMentionInput[];
    readonly replyToMessageId?: PavraFamilyMessageId | undefined;
  }) => void;
}

function permittedCandidatesForRoom(
  room: Pick<FamilyChatResolvedRoom, "kind" | "assistantEnabled" | "readOnly">,
  candidates: readonly PavraFamilyMentionCandidate[],
): readonly PavraFamilyMentionCandidate[] {
  if (room.readOnly) return [];
  const allowPavra =
    room.kind === "direct-pavra" ||
    ((room.kind === "group" || room.kind === "topic") && room.assistantEnabled);
  const allowWorkers = room.kind === "group" || room.kind === "topic";
  return candidates.filter((candidate) => {
    if (candidate.target.kind === "machine") return false;
    if (candidate.target.kind === "pavra") return allowPavra;
    if (candidate.target.kind === "worker") return allowWorkers && candidate.invocable;
    return true;
  });
}

export function FamilyChatComposer({
  role,
  room,
  mentionCandidates,
  replyToMessage,
  disabled = false,
  onClearReply,
  onSend,
}: FamilyChatComposerProps) {
  const gt = useGT();
  const m = useMessages();
  const copy = pavraFamilyChatCopy(m);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const composingRef = useRef(false);

  const [text, setText] = useState("");
  const [cursor, setCursor] = useState(0);
  const [mentions, setMentions] = useState<readonly FamilyComposerMention[]>([]);
  const [pickerDismissedAt, setPickerDismissedAt] = useState<number | null>(null);
  const [activeCandidateIndex, setActiveCandidateIndex] = useState(0);
  const [composerHint, setComposerHint] = useState<string | null>(null);

  if (room.readOnly) {
    return (
      <div
        role="status"
        className="border-t border-border/80 bg-muted/30 px-4 py-3 text-center text-xs text-muted-foreground"
      >
        {copy.readOnlyDm}
      </div>
    );
  }

  const permittedCandidates = permittedCandidatesForRoom(room, mentionCandidates);
  const permittedTargetKeys = new Set(
    permittedCandidates.map((candidate) => familyMentionTargetKey(candidate.target)),
  );
  const activeMentions = mentions.filter((mention) =>
    permittedTargetKeys.has(familyMentionTargetKey(mention.target)),
  );
  const detectedTrigger = detectFamilyMentionTrigger(text, cursor, activeMentions);
  const trigger =
    detectedTrigger !== null && detectedTrigger.rangeStart !== pickerDismissedAt
      ? detectedTrigger
      : null;
  const filteredCandidates =
    trigger !== null ? filterFamilyMentionCandidates(permittedCandidates, trigger.query) : [];
  const showOwnerPavraHint =
    role === "owner" && (room.kind === "group" || room.kind === "topic") && !room.assistantEnabled;
  const pickerOpen = trigger !== null && (filteredCandidates.length > 0 || showOwnerPavraHint);
  const boundedIndex =
    filteredCandidates.length > 0
      ? Math.max(0, Math.min(activeCandidateIndex, filteredCandidates.length - 1))
      : 0;

  const focusTextareaAt = (nextCursor: number) => {
    const target = textareaRef.current;
    if (target === null) return;
    target.focus();
    target.setSelectionRange(nextCursor, nextCursor);
  };

  const handleTextChange = (nextText: string, nextCursor: number) => {
    const nextMentions = reconcileFamilyMentionsOnTextChange(text, nextText, activeMentions);
    setText(nextText);
    setCursor(nextCursor);
    setMentions(nextMentions);
    setPickerDismissedAt(null);
    setActiveCandidateIndex(0);
    setComposerHint(null);
  };

  const handleSelectCandidate = (candidate: PavraFamilyMentionCandidate) => {
    if (trigger === null) return;
    const outcome = insertFamilyMention({ text, mentions: activeMentions }, trigger, candidate, {
      replaceExistingInvocable: false,
    });
    if (!outcome.applied) {
      if (outcome.reason === "max-invocable") {
        setComposerHint(gt`You can mention at most one assistant per message.`);
      } else if (outcome.reason === "duplicate") {
        setComposerHint(gt`${{ name: candidate.label }} is already mentioned.`);
      } else if (outcome.reason === "max-mentions") {
        setComposerHint(gt`You have reached the mention limit for this message.`);
      }
      setPickerDismissedAt(trigger.rangeStart);
      return;
    }
    setText(outcome.text);
    setCursor(outcome.cursor);
    setMentions(outcome.mentions);
    setPickerDismissedAt(null);
    setActiveCandidateIndex(0);
    setComposerHint(null);
    queueMicrotask(() => focusTextareaAt(outcome.cursor));
  };

  const handleRemoveChip = (mention: FamilyComposerMention) => {
    const next = removeFamilyMention({ text, mentions: activeMentions }, mention.target, {
      removeText: true,
    });
    setText(next.text);
    setMentions(next.mentions);
    setCursor(Math.min(cursor, next.text.length));
    setComposerHint(null);
  };

  const handleInsertTriggerButton = () => {
    const element = textareaRef.current;
    const selectionStart = element?.selectionStart ?? text.length;
    const selectionEnd = element?.selectionEnd ?? selectionStart;
    const prevChar = selectionStart > 0 ? text[selectionStart - 1] : undefined;
    const needsSpace = prevChar !== undefined && !/\s/.test(prevChar);
    const inserted = needsSpace ? " @" : "@";
    const nextText = `${text.slice(0, selectionStart)}${inserted}${text.slice(selectionEnd)}`;
    const nextCursor = selectionStart + inserted.length;
    handleTextChange(nextText, nextCursor);
    queueMicrotask(() => focusTextareaAt(nextCursor));
  };

  const handleSubmit = () => {
    if (disabled) return;
    const validated = validateFamilyMessageText(text);
    if (!validated.ok) {
      if (validated.reason !== "empty") {
        setComposerHint(familyMessageValidationMessage(validated.reason, m));
      }
      return;
    }
    const structuredMentions = buildFamilyMentionInputs(validated.value, activeMentions);
    onSend({
      text: validated.value,
      mentions: structuredMentions,
      ...(replyToMessage !== null ? { replyToMessageId: replyToMessage.id } : {}),
    });
    setText("");
    setCursor(0);
    setMentions([]);
    setPickerDismissedAt(null);
    setActiveCandidateIndex(0);
    setComposerHint(null);
    onClearReply();
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (pickerOpen) {
      if (event.key === "ArrowDown" && filteredCandidates.length > 0) {
        event.preventDefault();
        setActiveCandidateIndex((boundedIndex + 1) % filteredCandidates.length);
        return;
      }
      if (event.key === "ArrowUp" && filteredCandidates.length > 0) {
        event.preventDefault();
        setActiveCandidateIndex(
          (boundedIndex - 1 + filteredCandidates.length) % filteredCandidates.length,
        );
        return;
      }
      if ((event.key === "Enter" || event.key === "Tab") && filteredCandidates.length > 0) {
        event.preventDefault();
        const chosen = filteredCandidates[boundedIndex];
        if (chosen !== undefined) handleSelectCandidate(chosen);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        if (trigger !== null) setPickerDismissedAt(trigger.rangeStart);
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      handleSubmit();
    }
  };

  const canSend = !disabled && text.trim().length > 0;
  const hasInvocableWorkers = permittedCandidates.some(
    (candidate) => candidate.target.kind === "worker",
  );
  const placeholderText =
    room.kind === "direct-pavra"
      ? gt`Message Pavra…`
      : room.assistantEnabled || hasInvocableWorkers
        ? gt`Write a message, or use @ to mention someone or an agent…`
        : gt`Write a message…`;

  return (
    <div className="relative border-t border-border/80 bg-background px-3 py-2.5 sm:px-4">
      {pickerOpen ? (
        <div
          role="listbox"
          aria-label={gt`Mention someone in this room`}
          className="absolute inset-x-3 bottom-full z-20 mb-1.5 max-h-60 overflow-y-auto rounded-xl border border-border bg-popover p-1 text-popover-foreground shadow-lg sm:inset-x-4"
        >
          {filteredCandidates.map((candidate, index) => {
            const key = familyMentionTargetKey(candidate.target);
            const active = index === boundedIndex;
            const isAi = isInvocableMentionTarget(candidate.target);
            return (
              <button
                key={key}
                type="button"
                role="option"
                aria-selected={active}
                onMouseDown={(event) => {
                  // Keep focus on the textarea when clicking a candidate.
                  event.preventDefault();
                }}
                onClick={() => handleSelectCandidate(candidate)}
                className={cn(
                  "flex min-h-10 w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-start text-sm transition-colors outline-none",
                  active ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
                )}
              >
                {candidate.target.kind === "pavra" ? (
                  <AssistantAvatar className="size-7 shrink-0 rounded-full" />
                ) : candidate.target.kind === "worker" ? (
                  <span
                    aria-hidden
                    className="inline-flex size-7 shrink-0 items-center justify-center rounded-full border border-info/30 bg-info/10 text-info-foreground"
                  >
                    <CpuIcon className="size-3.5" />
                  </span>
                ) : (
                  <FamilyAvatarBadge avatar={candidate.avatar} size="sm" />
                )}
                <div className="min-w-0 flex-1">
                  <span className="block truncate font-medium" dir={textDirection(candidate.label)}>
                    {candidate.label}
                  </span>
                  {candidate.target.kind === "worker" && candidate.machineName ? (
                    <span className="block truncate text-2xs text-muted-foreground">
                      {candidate.machineName}
                    </span>
                  ) : null}
                </div>
                {candidate.target.kind === "worker" ? (
                  <Badge size="sm" variant="info">
                    <CpuIcon aria-hidden />
                    {copy.workerBadge}
                  </Badge>
                ) : isAi ? (
                  <Badge size="sm" variant="info">
                    <BotIcon aria-hidden />
                    <T context="badge indicating an AI mention target that triggers a reply">
                      AI reply
                    </T>
                  </Badge>
                ) : null}
              </button>
            );
          })}
          {showOwnerPavraHint ? (
            <p className="border-t border-border/60 px-2.5 py-2 text-xs text-muted-foreground">
              <T>Pavra is off in this room. Enable Pavra in Room info to allow @Pavra replies.</T>
            </p>
          ) : null}
        </div>
      ) : null}

      <div className="grid gap-2">
        {replyToMessage !== null ? (
          <div className="flex min-w-0 items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/40 px-2.5 py-1.5 text-xs">
            <div className="min-w-0 flex-1">
              <span className="font-medium text-foreground">
                <T>
                  Replying to <Var>{replyToMessage.author.name}</Var>
                </T>
              </span>
              <p
                className="truncate text-muted-foreground"
                dir={textDirection(replyToMessage.text)}
              >
                {replyToMessage.text}
              </p>
            </div>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Cancel reply`}
              onClick={onClearReply}
            >
              <XIcon aria-hidden />
            </Button>
          </div>
        ) : null}

        {activeMentions.length > 0 ? (
          <div
            aria-label={copy.mentioning}
            className="flex flex-wrap items-center gap-1.5"
            data-family-mention-chips="true"
          >
            <span className="text-xs font-medium text-muted-foreground">{copy.mentioning}:</span>
            {activeMentions.map((mention) => {
              const isAi = isInvocableMentionTarget(mention.target);
              return (
                <Badge
                  key={familyMentionTargetKey(mention.target)}
                  size="default"
                  variant={isAi ? "info" : "secondary"}
                >
                  {mention.target.kind === "worker" ? (
                    <CpuIcon aria-hidden />
                  ) : isAi ? (
                    <BotIcon aria-hidden />
                  ) : null}
                  <span>@{mention.displayLabel}</span>
                  <button
                    type="button"
                    aria-label={gt`Remove mention ${{ name: mention.displayLabel }}`}
                    onClick={() => handleRemoveChip(mention)}
                    className="ms-0.5 inline-flex size-4 cursor-pointer items-center justify-center rounded-full hover:bg-foreground/10 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <XIcon aria-hidden className="size-3" />
                  </button>
                </Badge>
              );
            })}
          </div>
        ) : null}

        {composerHint ? (
          <p role="alert" className="text-xs text-destructive">
            {composerHint}
          </p>
        ) : null}

        <div className="flex items-end gap-2">
          {permittedCandidates.length > 0 || showOwnerPavraHint ? (
            <div className="shrink-0 pb-0.5">
              <Button
                type="button"
                size="icon"
                variant="outline"
                disabled={disabled}
                aria-label={gt`Mention someone`}
                title={gt`Mention someone`}
                onClick={handleInsertTriggerButton}
              >
                <AtSignIcon aria-hidden />
              </Button>
            </div>
          ) : null}

          <div className="min-w-0 flex-1">
            <Textarea
              ref={textareaRef}
              rows={1}
              value={text}
              disabled={disabled}
              maxLength={PAVRA_FAMILY_MESSAGE_MAX_CHARS}
              placeholder={placeholderText}
              aria-label={gt`Family chat message`}
              onCompositionStart={() => {
                composingRef.current = true;
              }}
              onCompositionEnd={(event) => {
                composingRef.current = false;
                setCursor(event.currentTarget.selectionStart ?? event.currentTarget.value.length);
              }}
              onChange={(event) => {
                const nextValue = event.target.value;
                const nextPos = event.target.selectionStart ?? nextValue.length;
                handleTextChange(nextValue, nextPos);
              }}
              onSelect={(event) => {
                setCursor(event.currentTarget.selectionStart ?? event.currentTarget.value.length);
              }}
              onKeyDown={handleKeyDown}
            />
          </div>

          <div className="shrink-0 pb-0.5">
            <Button
              type="button"
              size="icon"
              disabled={!canSend}
              aria-label={gt({ context: "verb, sends a family chat message" })`Send`}
              onClick={handleSubmit}
            >
              <SendHorizontalIcon aria-hidden />
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
