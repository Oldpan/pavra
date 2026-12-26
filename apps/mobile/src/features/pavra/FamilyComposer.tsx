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
  type PavraFamilyRoomKind,
} from "@t3tools/contracts/pavraFamilyChat";
import { pavraFamilyChatCopy } from "@t3tools/shared/pavra/familyChatCopy";
import { T, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import {
  Pressable,
  ScrollView,
  View,
  type TextInputInstance,
  type TextInputSelectionChangeEvent,
} from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { AssistantAvatar } from "./AssistantAvatar";
import {
  applyManualFamilyMentionPick,
  filterPermittedFamilyMentionCandidates,
  pruneDisallowedFamilyMentions,
  validateFamilyMessageDraft,
} from "./familyChat.logic";
import { usePersonalChatTheme } from "./PersonalChatTheme";

export interface FamilyComposerSubmitPayload {
  readonly text: string;
  readonly mentions: readonly PavraFamilyMentionInput[];
  readonly replyToMessageId?: string | undefined;
}

export function FamilyComposer(props: {
  readonly role: "member" | "owner";
  readonly roomKind: PavraFamilyRoomKind;
  readonly assistantEnabled: boolean;
  readonly readOnly: boolean;
  readonly disabled: boolean;
  readonly mentionCandidates: readonly PavraFamilyMentionCandidate[];
  readonly replyToMessage: PavraFamilyMessage | null;
  readonly onCancelReply: () => void;
  readonly onSubmit: (payload: FamilyComposerSubmitPayload) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const copy = pavraFamilyChatCopy(m);
  const insets = useSafeAreaInsets();
  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  const theme = usePersonalChatTheme();
  const inputRef = useRef<TextInputInstance>(null);

  const [text, setText] = useState("");
  const [cursor, setCursor] = useState(0);
  const [mentions, setMentions] = useState<readonly FamilyComposerMention[]>([]);
  const [manualPickerOpen, setManualPickerOpen] = useState(false);
  const [warning, setWarning] = useState<string | null>(null);

  if (props.readOnly) {
    return (
      <View
        className="border-t px-4 py-3"
        style={{
          backgroundColor: theme.surface,
          borderTopColor: theme.controlBorder,
          paddingBottom: Math.max(12, insets.bottom),
        }}
      >
        <Text textRole="footnote" className="text-center text-foreground-muted">
          {copy.readOnlyDm}
        </Text>
      </View>
    );
  }

  const permittedCandidates = filterPermittedFamilyMentionCandidates(props.mentionCandidates, {
    roomKind: props.roomKind,
    assistantEnabled: props.assistantEnabled,
    readOnly: props.readOnly,
  });
  const activeMentions = pruneDisallowedFamilyMentions(mentions, permittedCandidates);

  const trigger = detectFamilyMentionTrigger(text, cursor, activeMentions);
  const showPicker =
    !props.disabled &&
    (trigger !== null || manualPickerOpen) &&
    (permittedCandidates.length > 0 ||
      (props.role === "owner" &&
        (props.roomKind === "group" || props.roomKind === "topic") &&
        !props.assistantEnabled));

  const visibleCandidates = filterFamilyMentionCandidates(
    permittedCandidates,
    trigger?.query ?? "",
  );

  const handleChangeText = (nextText: string) => {
    const nextMentions = reconcileFamilyMentionsOnTextChange(text, nextText, activeMentions);
    setText(nextText);
    setMentions(nextMentions);
    setWarning(null);
    if (nextText.length < cursor) {
      setCursor(nextText.length);
    }
  };

  const handleSelectionChange = (event: TextInputSelectionChangeEvent) => {
    setCursor(event.nativeEvent.selection.end);
  };

  const handlePickCandidate = (candidate: PavraFamilyMentionCandidate) => {
    const draft = { text, mentions: activeMentions };
    const result =
      trigger !== null
        ? insertFamilyMention(draft, trigger, candidate, { replaceExistingInvocable: false })
        : applyManualFamilyMentionPick(draft, cursor, candidate);

    setManualPickerOpen(false);
    if (!result.applied) {
      if (result.reason === "max-invocable") {
        setWarning(gt`You can mention at most one AI target per message.`);
      } else if (result.reason === "max-mentions") {
        setWarning(gt`You reached the maximum number of mentions for this message.`);
      } else if (result.reason === "invalid-position") {
        setWarning(gt`Move the cursor outside code or words to insert a mention.`);
      }
      return;
    }

    setWarning(null);
    setText(result.text);
    setMentions(result.mentions);
    setCursor(result.cursor);
    inputRef.current?.focus();
  };

  const handleRemoveChip = (mention: FamilyComposerMention) => {
    const next = removeFamilyMention({ text, mentions: activeMentions }, mention.target, {
      removeText: true,
    });
    setText(next.text);
    setMentions(next.mentions);
    setCursor(Math.min(cursor, next.text.length));
    setWarning(null);
  };

  const validation = validateFamilyMessageDraft(text);
  const canSend = !props.disabled && validation.ok;

  const handleSend = () => {
    if (props.disabled) return;
    const checked = validateFamilyMessageDraft(text);
    if (!checked.ok) {
      if (checked.reason === "tooLong") {
        setWarning(gt`Keep messages within 8,000 characters.`);
      } else if (checked.reason === "invalidChars") {
        setWarning(gt`Remove unsupported control or formatting characters.`);
      }
      return;
    }
    const mentionInputs = buildFamilyMentionInputs(checked.text, activeMentions);
    props.onSubmit({
      text: checked.text,
      mentions: mentionInputs,
      ...(props.replyToMessage ? { replyToMessageId: props.replyToMessage.id } : {}),
    });
    setText("");
    setCursor(0);
    setMentions([]);
    setManualPickerOpen(false);
    setWarning(null);
    if (props.replyToMessage) {
      props.onCancelReply();
    }
  };

  const showOwnerAssistantHint =
    props.role === "owner" &&
    (props.roomKind === "group" || props.roomKind === "topic") &&
    !props.assistantEnabled;

  return (
    <View
      className="border-t px-3 pt-2"
      style={{
        backgroundColor: theme.surface,
        borderTopColor: theme.controlBorder,
        paddingBottom: keyboardVisible ? 8 : Math.max(10, insets.bottom),
      }}
    >
      {props.replyToMessage ? (
        <View
          className="mb-2 flex-row items-center gap-2 rounded-xl border px-3 py-2"
          style={{
            backgroundColor: theme.controlFill,
            borderColor: theme.controlBorder,
          }}
        >
          <SymbolView
            name="arrow.uturn.backward"
            size={14}
            tintColorClassName="accent-icon-muted"
          />
          <View className="min-w-0 flex-1">
            <Text textRole="caption" className="font-t3-semibold text-foreground" numberOfLines={1}>
              {gt`Replying to ${{ name: props.replyToMessage.author.name }}`}
            </Text>
            <Text textRole="caption" className="text-foreground-muted" numberOfLines={1}>
              {props.replyToMessage.text}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Cancel reply`}
            hitSlop={8}
            onPress={props.onCancelReply}
            className="size-7 items-center justify-center rounded-full active:opacity-60"
          >
            <SymbolView name="xmark" size={14} tintColorClassName="accent-icon-muted" />
          </Pressable>
        </View>
      ) : null}

      {showPicker ? (
        <View
          className="mb-2 overflow-hidden rounded-2xl border"
          style={{
            backgroundColor: theme.reactionTray,
            borderColor: theme.controlBorder,
          }}
        >
          <View className="flex-row items-center justify-between border-b border-border-subtle px-3 py-2">
            <Text textRole="caption" className="font-t3-semibold text-foreground-muted">
              <T>Mention someone</T>
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Close mention picker`}
              hitSlop={8}
              onPress={() => setManualPickerOpen(false)}
              className="size-6 items-center justify-center active:opacity-60"
            >
              <SymbolView name="xmark" size={13} tintColorClassName="accent-icon-muted" />
            </Pressable>
          </View>
          <ScrollView
            keyboardShouldPersistTaps="always"
            style={{ maxHeight: 196 }}
            showsVerticalScrollIndicator={false}
          >
            {visibleCandidates.length === 0 ? (
              <View className="px-3 py-3">
                <Text textRole="footnote" className="text-foreground-muted">
                  <T>No matching room participants.</T>
                </Text>
              </View>
            ) : (
              visibleCandidates.map((candidate, index) => {
                const key = familyMentionTargetKey(candidate.target);
                const isAi = isInvocableMentionTarget(candidate.target);
                const alreadyMentioned = activeMentions.some(
                  (item) => familyMentionTargetKey(item.target) === key,
                );
                return (
                  <Pressable
                    key={key}
                    accessibilityRole="button"
                    accessibilityLabel={candidate.label}
                    accessibilityState={{ selected: alreadyMentioned }}
                    onPress={() => handlePickCandidate(candidate)}
                    className={cn(
                      "min-h-[46px] flex-row items-center justify-between gap-2.5 px-3 py-2 active:opacity-70",
                      index > 0 && "border-t border-border-subtle",
                    )}
                  >
                    <View className="min-w-0 flex-1 flex-row items-center gap-2.5">
                      <View className="size-7 items-center justify-center rounded-full bg-subtle">
                        {candidate.target.kind === "pavra" ? (
                          <AssistantAvatar size={24} />
                        ) : candidate.target.kind === "worker" ? (
                          <SymbolView
                            name="terminal"
                            size={15}
                            tintColorClassName="accent-primary-text"
                          />
                        ) : candidate.avatar ? (
                          <Text style={{ fontSize: 15 }}>{candidate.avatar}</Text>
                        ) : (
                          <SymbolView
                            name="person.crop.circle"
                            size={18}
                            tintColorClassName="accent-icon"
                          />
                        )}
                      </View>
                      <View className="min-w-0 flex-1">
                        <Text
                          textRole="footnote"
                          className="shrink font-t3-medium text-foreground"
                          numberOfLines={1}
                        >
                          {candidate.label}
                        </Text>
                        {candidate.target.kind === "worker" && candidate.machineName ? (
                          <Text
                            textRole="caption"
                            className="text-foreground-muted"
                            numberOfLines={1}
                          >
                            {candidate.machineName}
                          </Text>
                        ) : null}
                      </View>
                    </View>
                    {candidate.target.kind === "worker" ? (
                      <View className="rounded-full bg-primary/15 px-2 py-0.5">
                        <Text textRole="caption" className="font-t3-semibold text-primary-text">
                          {copy.workerBadge}
                        </Text>
                      </View>
                    ) : isAi ? (
                      <View className="rounded-full bg-primary/15 px-2 py-0.5">
                        <Text textRole="caption" className="font-t3-semibold text-primary-text">
                          <T>Replies here</T>
                        </Text>
                      </View>
                    ) : null}
                  </Pressable>
                );
              })
            )}
            {showOwnerAssistantHint ? (
              <View className="border-t border-border-subtle px-3 py-2">
                <Text textRole="caption" className="text-foreground-muted">
                  <T>Enable Pavra in room info to allow mentioning Pavra here.</T>
                </Text>
              </View>
            ) : null}
          </ScrollView>
        </View>
      ) : null}

      {activeMentions.length > 0 ? (
        <View className="mb-2 flex-row items-center gap-2">
          <Text textRole="caption" className="shrink-0 font-t3-medium text-foreground-muted">
            {copy.mentioning}
          </Text>
          <ScrollView
            horizontal
            keyboardShouldPersistTaps="always"
            showsHorizontalScrollIndicator={false}
            contentContainerClassName="flex-row items-center gap-1.5"
          >
            {activeMentions.map((mention) => {
              const key = familyMentionTargetKey(mention.target);
              const isAi = isInvocableMentionTarget(mention.target);
              return (
                <Pressable
                  key={key}
                  accessibilityRole="button"
                  accessibilityLabel={gt`Remove mention ${{ name: mention.displayLabel }}`}
                  onPress={() => handleRemoveChip(mention)}
                  className={cn(
                    "min-h-8 flex-row items-center gap-1 rounded-full border px-2.5 py-1 active:opacity-70",
                    isAi ? "border-primary bg-primary/15" : "border-border bg-subtle",
                  )}
                >
                  <Text
                    textRole="caption"
                    className={cn(
                      "font-t3-semibold",
                      isAi ? "text-primary-text" : "text-foreground",
                    )}
                    numberOfLines={1}
                  >
                    @{mention.displayLabel}
                  </Text>
                  <SymbolView
                    name="xmark"
                    size={11}
                    tintColorClassName={isAi ? "accent-primary-text" : "accent-icon-muted"}
                  />
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      ) : null}

      {warning ? (
        <Text textRole="caption" className="mb-1.5 px-1 text-danger-foreground">
          {warning}
        </Text>
      ) : null}

      <View
        className="flex-row items-end gap-2 rounded-3xl border px-2.5 py-1.5"
        style={{
          backgroundColor: theme.composerSurface,
          borderColor: theme.composerBorder,
        }}
      >
        {permittedCandidates.length > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Mention someone`}
            accessibilityState={{ expanded: showPicker, disabled: props.disabled }}
            disabled={props.disabled}
            onPress={() => {
              setWarning(null);
              setManualPickerOpen((open) => !open);
            }}
            className={cn(
              "size-10 items-center justify-center rounded-full active:opacity-65",
              showPicker && "bg-subtle",
              props.disabled && "opacity-40",
            )}
          >
            <Text className="font-t3-bold text-foreground" style={{ fontSize: 18 }}>
              @
            </Text>
          </Pressable>
        ) : null}

        <AppTextInput
          ref={inputRef}
          multiline
          editable={!props.disabled}
          value={text}
          maxLength={PAVRA_FAMILY_MESSAGE_MAX_CHARS}
          onChangeText={handleChangeText}
          onSelectionChange={handleSelectionChange}
          placeholder={
            props.roomKind === "direct-pavra"
              ? gt`Ask Pavra…`
              : props.assistantEnabled ||
                  permittedCandidates.some((candidate) => candidate.target.kind === "worker")
                ? gt`Message or tap @ to mention…`
                : gt`Message…`
          }
          accessibilityLabel={gt`Message input`}
          textAlignVertical="center"
          className="max-h-32 min-h-[40px] flex-1 border-0 bg-transparent px-1 py-2 text-base"
        />

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Send message`}
          accessibilityState={{ disabled: !canSend }}
          disabled={!canSend}
          onPress={handleSend}
          className={cn(
            "size-10 items-center justify-center rounded-full active:opacity-75",
            canSend ? "bg-primary" : "bg-subtle opacity-50",
          )}
        >
          <SymbolView
            name="arrow.up"
            size={18}
            tintColorClassName={canSend ? "accent-primary-foreground" : "accent-icon-muted"}
          />
        </Pressable>
      </View>
    </View>
  );
}
