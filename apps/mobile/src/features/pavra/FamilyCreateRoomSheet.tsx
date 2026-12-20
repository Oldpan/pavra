import type { FamilyChatController } from "@t3tools/client-runtime/pavra/familyChatStore";
import { familyErrorCode } from "@t3tools/client-runtime/pavra/family";
import {
  PAVRA_FAMILY_ROOM_TITLE_MAX,
  PAVRA_FAMILY_SEED_QUOTE_MAX_CHARS,
  type PavraFamilyDirectoryEntry,
  type PavraFamilyHumanActorId,
  type PavraFamilyMessage,
  type PavraFamilyRoomDetail,
} from "@t3tools/contracts";
import {
  pavraFamilyChatCopy,
  pavraFamilyChatErrorMessage,
} from "@t3tools/shared/pavra/familyChatCopy";
import { T, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Keyboard, Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { Notice } from "../../components/ui/Notice";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { cn } from "../../lib/cn";
import {
  familyRoomTitleErrorMessage,
  sanitizeFamilySeedQuote,
  validateFamilyRoomTitle,
} from "./familyChat.logic";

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

export type FamilyCreateRoomSheetMode =
  | { readonly kind: "dm" }
  | { readonly kind: "group" }
  | {
      readonly kind: "topic";
      readonly sourceRoom: PavraFamilyRoomDetail;
      readonly seedMessage?: PavraFamilyMessage | undefined;
    };

export function FamilyCreateRoomSheet(props: {
  readonly mode: FamilyCreateRoomSheetMode;
  readonly role: "member" | "owner";
  readonly controller: FamilyChatController;
  readonly selfActorId: PavraFamilyHumanActorId | null;
  readonly directory: readonly PavraFamilyDirectoryEntry[];
  readonly onCreated: (room: PavraFamilyRoomDetail) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const copy = pavraFamilyChatCopy(m);
  const mountedRef = useRef(true);

  const [title, setTitle] = useState("");
  const [selectedIds, setSelectedIds] = useState<readonly PavraFamilyHumanActorId[]>(() => {
    if (props.mode.kind === "topic") {
      return props.mode.sourceRoom.participantIds.filter((id) => id !== props.selfActorId);
    }
    return [];
  });
  const [includeSeedQuote, setIncludeSeedQuote] = useState(
    props.mode.kind === "topic" && props.mode.seedMessage !== undefined,
  );
  const [seedQuoteText, setSeedQuoteText] = useState(() =>
    props.mode.kind === "topic" && props.mode.seedMessage !== undefined
      ? (sanitizeFamilySeedQuote(props.mode.seedMessage.text) ?? "")
      : "",
  );
  const [assistantEnabled, setAssistantEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Avoid state updates after the sheet unmounts during an async room mutation.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const topicSourceRoom = props.mode.kind === "topic" ? props.mode.sourceRoom : null;
  const eligiblePeople =
    topicSourceRoom !== null
      ? props.directory.filter(
          (entry) =>
            entry.id !== props.selfActorId && topicSourceRoom.participantIds.includes(entry.id),
        )
      : props.directory.filter((entry) => entry.id !== props.selfActorId);

  const toggleParticipant = (actorId: PavraFamilyHumanActorId) => {
    setErrorMessage(null);
    setSelectedIds((current) =>
      current.includes(actorId) ? current.filter((id) => id !== actorId) : [...current, actorId],
    );
  };

  const handleCreateDm = async (peerActorId: PavraFamilyHumanActorId) => {
    if (busy) return;
    Keyboard.dismiss();
    setBusy(true);
    setErrorMessage(null);
    const outcome = await settleAsync(() => props.controller.createDm(peerActorId));
    if (!mountedRef.current) return;
    setBusy(false);
    if (!outcome.ok) {
      setErrorMessage(pavraFamilyChatErrorMessage(familyErrorCode(outcome.error), m));
      return;
    }
    props.onCreated(outcome.value.room);
  };

  const handleSubmitGroupOrTopic = async () => {
    if (busy || props.mode.kind === "dm") return;
    Keyboard.dismiss();
    const checkedTitle = validateFamilyRoomTitle(title);
    if (!checkedTitle.ok) {
      setErrorMessage(familyRoomTitleErrorMessage(checkedTitle.reason, m));
      return;
    }
    const allowEmptyMembers = props.mode.kind === "group" && props.role === "owner";
    if (selectedIds.length === 0 && !allowEmptyMembers) {
      setErrorMessage(gt`Select at least one other person.`);
      return;
    }
    const participantIds: PavraFamilyHumanActorId[] =
      props.selfActorId !== null && !selectedIds.includes(props.selfActorId)
        ? [props.selfActorId, ...selectedIds]
        : [...selectedIds];

    setBusy(true);
    setErrorMessage(null);

    if (props.mode.kind === "group") {
      const outcome = await settleAsync(() =>
        props.controller.createGroup({
          title: checkedTitle.value,
          participantIds,
        }),
      );
      if (!mountedRef.current) return;
      setBusy(false);
      if (!outcome.ok) {
        setErrorMessage(pavraFamilyChatErrorMessage(familyErrorCode(outcome.error), m));
        return;
      }
      props.onCreated(outcome.value.room);
      return;
    }

    const topicMode = props.mode;
    const cleanedQuote =
      includeSeedQuote && topicMode.seedMessage !== undefined
        ? sanitizeFamilySeedQuote(seedQuoteText)
        : null;
    const outcome = await settleAsync(() =>
      props.controller.createTopic({
        sourceRoomId: topicMode.sourceRoom.id,
        title: checkedTitle.value,
        participantIds,
        ...(includeSeedQuote && topicMode.seedMessage !== undefined
          ? {
              seedMessageId: topicMode.seedMessage.id,
              ...(cleanedQuote !== null ? { seedQuote: cleanedQuote } : {}),
            }
          : {}),
        ...(props.role === "owner" ? { assistantEnabled } : {}),
      }),
    );
    if (!mountedRef.current) return;
    setBusy(false);
    if (!outcome.ok) {
      setErrorMessage(pavraFamilyChatErrorMessage(familyErrorCode(outcome.error), m));
      return;
    }
    props.onCreated(outcome.value.room);
  };

  const sheetTitle =
    props.mode.kind === "dm"
      ? gt`New direct message`
      : props.mode.kind === "group"
        ? gt({ context: "create a new family chat group" })`New group`
        : gt`Start topic`;

  return (
    <Sheet
      title={sheetTitle}
      dismissDisabled={busy}
      onClose={props.onClose}
      androidInitiallyExpanded
    >
      <SheetScrollView
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 12, gap: 16 }}
      >
        {props.mode.kind !== "dm" ? (
          <View className="gap-2">
            <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
              {props.mode.kind === "group" ? <T>Group name</T> : <T>Topic title</T>}
            </Text>
            <AppTextInput
              accessibilityLabel={props.mode.kind === "group" ? gt`Group name` : gt`Topic title`}
              placeholder={
                props.mode.kind === "group" ? gt`Weekend plans` : gt`Discuss this thread`
              }
              maxLength={PAVRA_FAMILY_ROOM_TITLE_MAX}
              editable={!busy}
              value={title}
              onChangeText={(next) => {
                setTitle(next);
                if (errorMessage) setErrorMessage(null);
              }}
            />
          </View>
        ) : null}

        <View className="gap-2">
          <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
            {props.mode.kind === "dm" ? <T>Choose a family member</T> : <T>Participants</T>}
          </Text>
          {props.mode.kind === "group" && props.role === "owner" ? (
            <Text textRole="caption" className="text-foreground-muted">
              {copy.ownerCollabGroupHint}
            </Text>
          ) : null}
          {eligiblePeople.length === 0 ? (
            <View className="rounded-2xl border border-border bg-card px-4 py-3.5">
              <Text textRole="footnote" className="text-foreground-muted">
                {props.mode.kind === "group" && props.role === "owner" ? (
                  <T>
                    No family members yet. You can still create a private room and add named workers
                    inside Room info.
                  </T>
                ) : (
                  <T>No other family members are available yet.</T>
                )}
              </Text>
            </View>
          ) : (
            <View className="overflow-hidden rounded-2xl border border-border bg-grouped-card">
              {eligiblePeople.map((person, index) => {
                const selected = selectedIds.includes(person.id);
                return (
                  <Pressable
                    key={person.id}
                    accessibilityRole={props.mode.kind === "dm" ? "button" : "checkbox"}
                    accessibilityState={
                      props.mode.kind === "dm"
                        ? { disabled: busy }
                        : { checked: selected, disabled: busy }
                    }
                    disabled={busy}
                    onPress={() => {
                      if (props.mode.kind === "dm") {
                        void handleCreateDm(person.id);
                      } else {
                        toggleParticipant(person.id);
                      }
                    }}
                    className={cn(
                      "min-h-[54px] flex-row items-center justify-between gap-3 px-4 py-2.5 active:opacity-70",
                      index > 0 && "border-t border-border-subtle",
                    )}
                  >
                    <View className="min-w-0 flex-1 flex-row items-center gap-3">
                      <View className="size-9 items-center justify-center rounded-full bg-subtle">
                        {person.avatar ? (
                          <Text style={{ fontSize: 18 }}>{person.avatar}</Text>
                        ) : (
                          <SymbolView
                            name="person.crop.circle"
                            size={20}
                            tintColorClassName="accent-icon"
                          />
                        )}
                      </View>
                      <View className="min-w-0 flex-1 flex-row items-center gap-2">
                        <Text
                          textRole="body"
                          className="shrink font-t3-medium text-foreground"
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
                    </View>
                    {props.mode.kind === "dm" ? (
                      <SymbolView
                        name="chevron.right"
                        size={14}
                        tintColorClassName="accent-icon-muted"
                      />
                    ) : (
                      <SymbolView
                        name={selected ? "checkmark.circle.fill" : "circle"}
                        size={22}
                        tintColorClassName={selected ? "accent-primary" : "accent-icon-muted"}
                      />
                    )}
                  </Pressable>
                );
              })}
            </View>
          )}
        </View>

        {props.mode.kind === "topic" && props.mode.seedMessage !== undefined ? (
          <View className="gap-2">
            <View className="overflow-hidden rounded-2xl border border-border bg-grouped-card">
              <ListToggleRow
                icon="quote.bubble"
                label={gt`Include quoted message`}
                description={gt`Copies only this excerpt into the new topic.`}
                value={includeSeedQuote}
                disabled={busy}
                onValueChange={setIncludeSeedQuote}
              />
            </View>
            {includeSeedQuote ? (
              <AppTextInput
                multiline
                className="min-h-20 max-h-36"
                textAlignVertical="top"
                maxLength={PAVRA_FAMILY_SEED_QUOTE_MAX_CHARS}
                editable={!busy}
                accessibilityLabel={gt`Seed quote`}
                value={seedQuoteText}
                onChangeText={setSeedQuoteText}
              />
            ) : null}
          </View>
        ) : null}

        {props.mode.kind === "topic" && props.role === "owner" ? (
          <View className="overflow-hidden rounded-2xl border border-border bg-grouped-card">
            <ListToggleRow
              icon="robot"
              label={copy.allowPavraInGroup}
              description={copy.allowPavraInGroupHint}
              value={assistantEnabled}
              disabled={busy}
              onValueChange={setAssistantEnabled}
            />
          </View>
        ) : null}

        {errorMessage ? (
          <Notice tone="danger" icon="exclamationmark.triangle" message={errorMessage} />
        ) : null}

        {props.mode.kind !== "dm" ? (
          <Button
            fullWidth
            tone="primary"
            label={props.mode.kind === "group" ? gt`Create group` : gt`Create topic`}
            loading={busy}
            disabled={
              busy ||
              title.trim().length === 0 ||
              (selectedIds.length === 0 && !(props.mode.kind === "group" && props.role === "owner"))
            }
            onPress={() => void handleSubmitGroupOrTopic()}
          />
        ) : null}
      </SheetScrollView>
    </Sheet>
  );
}
