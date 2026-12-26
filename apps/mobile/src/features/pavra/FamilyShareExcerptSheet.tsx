import { useAtomValue } from "@effect/atom-react";
import { familyErrorCode } from "@t3tools/client-runtime/pavra/family";
import {
  assistantMessages,
  isLocalWorkspaceMessage,
} from "@t3tools/client-runtime/pavra/workspace";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isPavraPersonalThread } from "@t3tools/contracts/pavraAssistant";
import {
  PAVRA_FAMILY_EXCERPT_MAX_CHARS,
  PAVRA_FAMILY_ROOM_TITLE_MAX,
  PAVRA_FAMILY_SHARED_EXCERPTS_MAX,
  PAVRA_FAMILY_SHARED_FILES_MAX,
  type PavraFamilyHumanActorId,
} from "@t3tools/contracts/pavraFamilyChat";
import { formatBytes } from "@t3tools/shared/formatBytes";
import {
  pavraFamilyChatCopy,
  pavraFamilyChatErrorMessage,
} from "@t3tools/shared/pavra/familyChatCopy";
import { PAVRA } from "@t3tools/shared/pavraIdentity";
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
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { Notice } from "../../components/ui/Notice";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { cn } from "../../lib/cn";
import { environmentThreadDetails } from "../../state/threads";
import { useSuppressAndroidHomeFab } from "../home/FabScrollContext";
import { extractShareableSideChatItems, validateShareSideChatDraft } from "./familyChat.logic";
import { useFamilyChatSession } from "./familyChatRuntime";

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

export type FamilyShareExcerptRouteProps = StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly sourceThreadId: ThreadId;
  readonly initialMessageId?: string;
}>;

export function FamilyShareExcerptSheet({ route }: FamilyShareExcerptRouteProps) {
  const gt = useGT();
  const m = useMessages();
  const copy = pavraFamilyChatCopy(m);
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const focused = useIsFocused();
  useSuppressAndroidHomeFab(focused);

  const { environmentId, sourceThreadId, initialMessageId } = route.params;
  const isPersonal = isPavraPersonalThread(sourceThreadId);

  const rows = useAtomValue(
    environmentThreadDetails.visibleTurnItemsAtom({ environmentId, threadId: sourceThreadId }),
  );
  const localRows = rows.filter((row) => isLocalWorkspaceMessage(row, sourceThreadId));
  const messages = assistantMessages(localRows);
  const shareable = extractShareableSideChatItems(messages, {
    userLabel: gt`You`,
    assistantLabel: PAVRA.name,
    sourceThreadId,
  });

  const session = useFamilyChatSession({ role: "owner", environmentId });
  const { controller, snapshot, coordinator } = session;

  // Pre-check ONLY the tapped message (or 0 messages when opened from header/drawer) — never select-all.
  const [selectedExcerptIds, setSelectedExcerptIds] = useState<readonly string[]>(() =>
    initialMessageId && shareable.excerpts.some((item) => item.messageId === initialMessageId)
      ? [initialMessageId]
      : [],
  );
  const [editedExcerptTextById, setEditedExcerptTextById] = useState<
    Readonly<Record<string, string>>
  >({});
  // Files ALWAYS default unchecked; owner explicitly opts into each file snapshot.
  const [selectedFileKeys, setSelectedFileKeys] = useState<readonly string[]>([]);
  const [title, setTitle] = useState("");
  const [selectedParticipantIds, setSelectedParticipantIds] = useState<
    readonly PavraFamilyHumanActorId[]
  >([]);
  const [assistantEnabled, setAssistantEnabled] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const mountedRef = useRef(true);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Avoid state updates after sheet dismissal during shareSideChat RPC.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  if (!isPersonal || coordinator === null || !coordinator.chatSupported) {
    return (
      <View className="flex-1 bg-screen">
        <AppBar title={gt`Share to family topic`} onClose={() => navigation.goBack()} />
        <View className="flex-1 justify-center px-5">
          <Notice
            icon="info.circle"
            message={gt`Sharing excerpts to a family topic is available only for personal assistant chats on a coordinator that supports family chat.`}
          />
        </View>
      </View>
    );
  }

  const members = (snapshot?.directory ?? []).filter((entry) => entry.id !== "owner");

  const toggleExcerpt = (messageId: string) => {
    setErrorMessage(null);
    setConfirmed(false);
    setSelectedExcerptIds((current) => {
      if (current.includes(messageId)) {
        return current.filter((id) => id !== messageId);
      }
      if (current.length >= PAVRA_FAMILY_SHARED_EXCERPTS_MAX) {
        setErrorMessage(gt`Select at most ${{ max: PAVRA_FAMILY_SHARED_EXCERPTS_MAX }} excerpts.`);
        return current;
      }
      return [...current, messageId];
    });
  };

  const toggleFile = (fileKey: string) => {
    setErrorMessage(null);
    setConfirmed(false);
    setSelectedFileKeys((current) => {
      if (current.includes(fileKey)) {
        return current.filter((key) => key !== fileKey);
      }
      if (current.length >= PAVRA_FAMILY_SHARED_FILES_MAX) {
        setErrorMessage(gt`Select at most ${{ max: PAVRA_FAMILY_SHARED_FILES_MAX }} files.`);
        return current;
      }
      return [...current, fileKey];
    });
  };

  const toggleParticipant = (actorId: PavraFamilyHumanActorId) => {
    setErrorMessage(null);
    setConfirmed(false);
    setSelectedParticipantIds((current) =>
      current.includes(actorId) ? current.filter((id) => id !== actorId) : [...current, actorId],
    );
  };

  const handleConfirmShare = async () => {
    if (!controller || busy || !confirmed) return;
    Keyboard.dismiss();

    const chosenExcerpts = shareable.excerpts
      .filter((item) => selectedExcerptIds.includes(item.messageId))
      .map((item) => ({
        label: item.defaultLabel,
        text: editedExcerptTextById[item.messageId] ?? item.text,
      }));
    const chosenFiles = shareable.files
      .filter((file) => selectedFileKeys.includes(file.key))
      .map((file) => ({
        itemId: file.itemId,
        attachmentId: file.attachmentId,
      }));

    const validated = validateShareSideChatDraft({
      title,
      participantIds: selectedParticipantIds,
      excerpts: chosenExcerpts,
      files: chosenFiles,
    });

    if (!validated.ok) {
      switch (validated.reason) {
        case "title-invalid":
          setErrorMessage(gt`Enter a valid topic title within 80 characters.`);
          return;
        case "no-participants":
          setErrorMessage(gt`Select at least one family member to share with.`);
          return;
        case "nothing-selected":
          setErrorMessage(gt`Select at least one excerpt or file to share.`);
          return;
        case "too-many-excerpts":
          setErrorMessage(
            gt`Select at most ${{ max: PAVRA_FAMILY_SHARED_EXCERPTS_MAX }} excerpts.`,
          );
          return;
        case "too-many-files":
          setErrorMessage(gt`Select at most ${{ max: PAVRA_FAMILY_SHARED_FILES_MAX }} files.`);
          return;
        case "excerpt-invalid":
          setErrorMessage(
            gt`Each selected excerpt must be non-empty plain text within 2,000 characters.`,
          );
          return;
      }
    }

    setBusy(true);
    setErrorMessage(null);
    const outcome = await settleAsync(() =>
      controller.shareSideChat({
        sourceThreadId,
        title: validated.title,
        participantIds: validated.participantIds,
        excerpts: validated.excerpts,
        files: validated.files,
        assistantEnabled,
        confirmed: true,
      }),
    );
    if (!mountedRef.current) return;
    setBusy(false);
    if (!outcome.ok) {
      setErrorMessage(pavraFamilyChatErrorMessage(familyErrorCode(outcome.error), m));
      return;
    }

    navigation.dispatch(
      StackActions.replace("FamilyRoom", {
        roomId: outcome.value.room.id,
        role: "owner",
        environmentId,
      }),
    );
  };

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={gt`Share to family topic`}
        onClose={() => {
          if (!busy) navigation.goBack();
        }}
      />

      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-4 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(20, insets.bottom) + 28 }}
      >
        <Notice icon="exclamationmark.shield" message={copy.shareSideChatNotice} />

        <View className="gap-2">
          <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
            <T>New topic title</T>
          </Text>
          <AppTextInput
            accessibilityLabel={gt`New topic title`}
            placeholder={gt`Trip itinerary`}
            maxLength={PAVRA_FAMILY_ROOM_TITLE_MAX}
            editable={!busy}
            value={title}
            onChangeText={(next) => {
              setTitle(next);
              setConfirmed(false);
              if (errorMessage) setErrorMessage(null);
            }}
          />
        </View>

        <View className="gap-2">
          <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
            <T>Share with</T>
          </Text>
          {snapshot === null || (!snapshot.synced && snapshot.syncing) ? (
            <View className="items-center py-6">
              <AppActivityIndicator />
            </View>
          ) : members.length === 0 ? (
            <View className="rounded-2xl border border-border bg-card px-4 py-3.5">
              <Text textRole="footnote" className="text-foreground-muted">
                <T>No family members have joined yet.</T>
              </Text>
            </View>
          ) : (
            <View className="overflow-hidden rounded-2xl border border-border bg-grouped-card">
              {members.map((member, index) => {
                const selected = selectedParticipantIds.includes(member.id);
                return (
                  <Pressable
                    key={member.id}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: selected, disabled: busy }}
                    disabled={busy}
                    onPress={() => toggleParticipant(member.id)}
                    className={cn(
                      "min-h-[52px] flex-row items-center justify-between gap-3 px-4 py-2.5 active:opacity-70",
                      index > 0 && "border-t border-border-subtle",
                    )}
                  >
                    <View className="min-w-0 flex-1 flex-row items-center gap-3">
                      <View className="size-8 items-center justify-center rounded-full bg-subtle">
                        {member.avatar ? (
                          <Text style={{ fontSize: 16 }}>{member.avatar}</Text>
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
                        {member.name}
                      </Text>
                    </View>
                    <SymbolView
                      name={selected ? "checkmark.circle.fill" : "circle"}
                      size={22}
                      tintColorClassName={selected ? "accent-primary" : "accent-icon-muted"}
                    />
                  </Pressable>
                );
              })}
            </View>
          )}
        </View>

        <View className="overflow-hidden rounded-2xl border border-border bg-grouped-card">
          <ListToggleRow
            icon="robot"
            label={copy.allowPavraInGroup}
            description={copy.allowPavraInGroupHint}
            value={assistantEnabled}
            disabled={busy}
            onValueChange={(next) => {
              setAssistantEnabled(next);
              setConfirmed(false);
            }}
          />
        </View>

        <View className="gap-2">
          <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
            {gt`Select excerpts (${{ count: selectedExcerptIds.length }}/${{ max: PAVRA_FAMILY_SHARED_EXCERPTS_MAX }})`}
          </Text>
          {shareable.excerpts.length === 0 ? (
            <View className="rounded-2xl border border-border bg-card px-4 py-3.5">
              <Text textRole="footnote" className="text-foreground-muted">
                <T>No text messages are loaded in this chat yet.</T>
              </Text>
            </View>
          ) : (
            <View className="gap-2.5">
              {shareable.excerpts.map((item) => {
                const selected = selectedExcerptIds.includes(item.messageId);
                const draftText = editedExcerptTextById[item.messageId] ?? item.text;
                return (
                  <View
                    key={item.messageId}
                    className={cn(
                      "gap-2 rounded-2xl border p-3",
                      selected ? "border-primary bg-card" : "border-border bg-grouped-card",
                    )}
                  >
                    <Pressable
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked: selected, disabled: busy }}
                      disabled={busy}
                      onPress={() => toggleExcerpt(item.messageId)}
                      className="flex-row items-center justify-between gap-2 active:opacity-70"
                    >
                      <Text textRole="caption" className="font-t3-semibold text-foreground-muted">
                        {item.defaultLabel}
                      </Text>
                      <SymbolView
                        name={selected ? "checkmark.circle.fill" : "circle"}
                        size={20}
                        tintColorClassName={selected ? "accent-primary" : "accent-icon-muted"}
                      />
                    </Pressable>
                    {selected ? (
                      <AppTextInput
                        multiline
                        className="min-h-20 max-h-40"
                        textAlignVertical="top"
                        maxLength={PAVRA_FAMILY_EXCERPT_MAX_CHARS}
                        editable={!busy}
                        accessibilityLabel={gt`Edit shared excerpt`}
                        value={draftText}
                        onChangeText={(next) => {
                          setConfirmed(false);
                          setEditedExcerptTextById((prev) => ({
                            ...prev,
                            [item.messageId]: next,
                          }));
                        }}
                      />
                    ) : (
                      <Text textRole="footnote" className="text-foreground" numberOfLines={3}>
                        {item.text}
                      </Text>
                    )}
                  </View>
                );
              })}
            </View>
          )}
        </View>

        {shareable.files.length > 0 ? (
          <View className="gap-2">
            <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
              {gt`Optional files (${{ count: selectedFileKeys.length }}/${{ max: PAVRA_FAMILY_SHARED_FILES_MAX }})`}
            </Text>
            <View className="overflow-hidden rounded-2xl border border-border bg-grouped-card">
              {shareable.files.map((file, index) => {
                const selected = selectedFileKeys.includes(file.key);
                return (
                  <Pressable
                    key={file.key}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: selected, disabled: busy }}
                    disabled={busy}
                    onPress={() => toggleFile(file.key)}
                    className={cn(
                      "min-h-[52px] flex-row items-center justify-between gap-3 px-4 py-2.5 active:opacity-70",
                      index > 0 && "border-t border-border-subtle",
                    )}
                  >
                    <View className="min-w-0 flex-1 flex-row items-center gap-2.5">
                      <SymbolView name="doc.text" size={18} tintColorClassName="accent-icon" />
                      <View className="min-w-0 flex-1">
                        <Text
                          textRole="footnote"
                          className="font-t3-medium text-foreground"
                          numberOfLines={1}
                        >
                          {file.name}
                        </Text>
                        <Text textRole="caption" className="text-foreground-muted">
                          {formatBytes(file.sizeBytes)}
                        </Text>
                      </View>
                    </View>
                    <SymbolView
                      name={selected ? "checkmark.circle.fill" : "circle"}
                      size={20}
                      tintColorClassName={selected ? "accent-primary" : "accent-icon-muted"}
                    />
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}

        <Pressable
          accessibilityRole="checkbox"
          accessibilityState={{
            checked: confirmed,
            disabled: busy || selectedExcerptIds.length + selectedFileKeys.length === 0,
          }}
          disabled={busy || selectedExcerptIds.length + selectedFileKeys.length === 0}
          onPress={() => {
            setErrorMessage(null);
            setConfirmed((current) => !current);
          }}
          className={cn(
            "min-h-[52px] flex-row items-start gap-3 rounded-2xl border px-4 py-3 active:opacity-70",
            confirmed ? "border-primary bg-card" : "border-border bg-grouped-card",
            (busy || selectedExcerptIds.length + selectedFileKeys.length === 0) && "opacity-50",
          )}
        >
          <SymbolView
            name={confirmed ? "checkmark.circle.fill" : "circle"}
            size={22}
            tintColorClassName={confirmed ? "accent-primary" : "accent-icon-muted"}
          />
          <Text textRole="footnote" className="min-w-0 flex-1 leading-relaxed text-foreground">
            {gt`I confirm copying ${plural(
              { excerptCount: selectedExcerptIds.length },
              {
                one: part`${{ excerptCount: selectedExcerptIds.length }} excerpt`,
                other: part`${{ excerptCount: selectedExcerptIds.length }} excerpts`,
              },
            )} and ${plural(
              { fileCount: selectedFileKeys.length },
              {
                one: part`${{ fileCount: selectedFileKeys.length }} file`,
                other: part`${{ fileCount: selectedFileKeys.length }} files`,
              },
            )} from this private chat into a new family topic.`}
          </Text>
        </Pressable>

        {errorMessage ? (
          <Notice tone="danger" icon="exclamationmark.triangle" message={errorMessage} />
        ) : null}

        <Button
          fullWidth
          tone="primary"
          icon="square.and.arrow.up"
          label={gt`Create clean family topic`}
          loading={busy}
          disabled={
            busy ||
            controller === null ||
            !confirmed ||
            title.trim().length === 0 ||
            selectedParticipantIds.length === 0 ||
            selectedExcerptIds.length + selectedFileKeys.length === 0
          }
          onPress={() => void handleConfirmShare()}
        />
      </ScreenScrollView>
    </View>
  );
}
