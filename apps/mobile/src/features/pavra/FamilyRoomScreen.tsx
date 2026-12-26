import { familyErrorCode } from "@t3tools/client-runtime/pavra/family";
import type { FamilyChatOutboxEntry } from "@t3tools/client-runtime/pavra/familyChatStore";
import { splitPlainTextMentions } from "@t3tools/client-runtime/pavra/familyMentions";
import { computePersonalBubbleLayout } from "@t3tools/client-runtime/pavra/personalBubbleLayout";
import { computePersonalTimestampRowIds } from "@t3tools/client-runtime/pavra/personalFeedTimestamps";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PavraFamilyDirectoryEntry,
  PavraFamilyInvocation,
  PavraFamilyMessage,
  PavraFamilyRoomId,
  PavraFamilySharedFile,
} from "@t3tools/contracts/pavraFamilyChat";
import { formatBytes } from "@t3tools/shared/formatBytes";
import {
  pavraFamilyChatConnectionLabel,
  pavraFamilyChatCopy,
  pavraFamilyChatErrorMessage,
  pavraFamilyChatInvocationStatusText,
  pavraFamilyOutboxStatusLabel,
} from "@t3tools/shared/pavra/familyChatCopy";
import {
  StackActions,
  useFocusEffect,
  useIsFocused,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import * as Clipboard from "expo-clipboard";
import { part, plural, T, useGT, useMessages } from "gt-react-native";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Pressable, ScrollView, View, type ScrollViewInstance } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Notice } from "../../components/ui/Notice";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { shareGeneratedAttachment } from "../../lib/attachmentDownload";
import { cn } from "../../lib/cn";
import { resetRootStack } from "../../lib/root-stack-reset";
import { NativeScrollViewMarker as ScrollViewMarker } from "../../native/NativeScrollViewMarker";
import { useSuppressAndroidHomeFab } from "../home/FabScrollContext";
import { AssistantAvatar } from "./AssistantAvatar";
import { formatFamilyTimestamp } from "./family.logic";
import {
  canStartTopicFromRoom,
  computeLatestSelfReadReceipt,
  computeNewMessagesBoundarySeq,
  normalizeSafeDownloadMimeType,
  resolveRoomDisplayTitle,
} from "./familyChat.logic";
import { useFamilyChatSession } from "./familyChatRuntime";
import { FamilyComposer } from "./FamilyComposer";
import { FamilyCreateRoomSheet } from "./FamilyCreateRoomSheet";
import { useFamilyRevokedNotice } from "./familySessionStore";
import { usePersonalChatTheme } from "./PersonalChatTheme";
import { PersonalSwipeTimestampRow, PersonalSwipeTimestampScope } from "./PersonalSwipeTimestamp";
import { formatSwipeClockTime } from "./PersonalSwipeTimestamp.logic";
import { useSystem24HourClock } from "../threads/useMessageTimeFormatter";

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

export type FamilyRoomRouteProps = StaticScreenProps<{
  readonly roomId: PavraFamilyRoomId;
  readonly role: "member" | "owner";
  readonly environmentId?: EnvironmentId;
}>;

export function FamilyRoomScreen({ route }: FamilyRoomRouteProps) {
  const gt = useGT();
  const m = useMessages();
  const copy = pavraFamilyChatCopy(m);
  const locale = useFormattingLocale();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const focused = useIsFocused();
  useSuppressAndroidHomeFab(focused);
  const theme = usePersonalChatTheme();
  const is24Hour = useSystem24HourClock();

  const { roomId, role, environmentId } = route.params;
  const session = useFamilyChatSession({ role, environmentId: environmentId ?? null });
  const { controller, snapshot } = session;

  const [trackedRoomId, setTrackedRoomId] = useState<PavraFamilyRoomId>(roomId);
  const [appState, setAppState] = useState<string>(() => AppState.currentState ?? "active");
  const [replyToMessage, setReplyToMessage] = useState<PavraFamilyMessage | null>(null);
  const [actionMessage, setActionMessage] = useState<PavraFamilyMessage | null>(null);
  const [topicSeedMessage, setTopicSeedMessage] = useState<PavraFamilyMessage | null>(null);
  const [readersOpen, setReadersOpen] = useState(false);
  const [downloadingFileId, setDownloadingFileId] = useState<string | null>(null);
  const [roomError, setRoomError] = useState<string | null>(null);
  const [initialReadSeq, setInitialReadSeq] = useState<number | null>(null);

  if (trackedRoomId !== roomId) {
    setTrackedRoomId(roomId);
    setReplyToMessage(null);
    setActionMessage(null);
    setTopicSeedMessage(null);
    setReadersOpen(false);
    setDownloadingFileId(null);
    setRoomError(null);
    setInitialReadSeq(null);
  }

  const scrollRef = useRef<ScrollViewInstance>(null);
  const downloadAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const lastOpenedKeyRef = useRef<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Track unmount state for async handlers.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Track AppState foreground/background for read-receipt gating, background flush, and download abort on room switch/unmount.
  useEffect(() => {
    const sub = AppState.addEventListener("change", (next) => {
      setAppState(next);
      if (next !== "active" && controller !== null) {
        void controller.flushReadReceipts(roomId);
      }
    });
    return () => {
      sub.remove();
      downloadAbortRef.current?.abort();
      downloadAbortRef.current = null;
    };
  }, [controller, roomId]);

  const flushOnBlur = useCallback(() => {
    return () => {
      if (controller !== null) {
        void controller.flushReadReceipts(roomId);
      }
    };
  }, [controller, roomId]);
  useFocusEffect(flushOnBlur);

  const revokedNotice = useFamilyRevokedNotice();
  const connectionState = snapshot?.connectionState ?? "connecting";
  const isRevoked = connectionState === "revoked" || (role === "member" && revokedNotice);
  const roomSummary = snapshot?.roomsById[roomId] ?? null;
  const roomDetail = snapshot?.roomDetailsById[roomId] ?? null;
  const pagination = snapshot?.paginationByRoomId[roomId] ?? null;
  const messages = snapshot?.messagesByRoomId[roomId] ?? [];
  const outbox = snapshot?.outboxByRoomId[roomId] ?? [];
  const selfActorId = snapshot?.selfActorId ?? null;
  const directoryById = snapshot?.directoryById ?? {};

  const currentSelfReadSeq = snapshot?.selfReadSeqByRoomId[roomId] ?? 0;
  if (initialReadSeq === null && snapshot?.synced === true && roomSummary !== null) {
    setInitialReadSeq(currentSelfReadSeq);
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Load room detail and recent messages once connected for this room.
  useEffect(() => {
    if (controller === null || connectionState !== "connected" || isRevoked) return;
    const openKey = `${roomId}:${connectionState}`;
    if (lastOpenedKeyRef.current === openKey && pagination?.loaded === true) return;
    lastOpenedKeyRef.current = openKey;
    void settleAsync(() => controller.openRoom(roomId)).then((outcome) => {
      if (!mountedRef.current) return;
      if (!outcome.ok) {
        setRoomError(pavraFamilyChatErrorMessage(familyErrorCode(outcome.error), m));
      } else {
        setRoomError(null);
      }
    });
  }, [controller, connectionState, isRevoked, m, pagination?.loaded, roomId]);

  const latestSeq =
    messages.length > 0 ? messages[messages.length - 1]!.seq : (roomSummary?.lastSeq ?? 0);
  const canMarkRead =
    focused &&
    appState === "active" &&
    controller !== null &&
    connectionState === "connected" &&
    !isRevoked &&
    latestSeq > currentSelfReadSeq;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Sync debounced monotonic read cursor while room is focused and foregrounded.
  useEffect(() => {
    if (!canMarkRead || controller === null) return;
    controller.markRoomRead(roomId, latestSeq);
  }, [canMarkRead, controller, latestSeq, roomId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Immediately abort in-flight file downloads on revocation.
  useEffect(() => {
    if (!isRevoked) return;
    downloadAbortRef.current?.abort();
    downloadAbortRef.current = null;
  }, [isRevoked]);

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
        <AppBar title={copy.familyChats} onBack={resetHomeAfterRevocation} />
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

  const activeRoom = roomDetail ?? roomSummary;
  if (snapshot?.synced === true && activeRoom === null) {
    return (
      <View className="flex-1 bg-screen">
        <AppBar title={copy.familyChats} onBack={() => navigation.goBack()} />
        <View className="flex-1 items-center justify-center gap-4 px-6">
          <Text textRole="body" className="text-center text-foreground-muted">
            <T>This room is no longer available.</T>
          </Text>
          <Button tone="secondary" label={gt`Go back`} onPress={() => navigation.goBack()} />
        </View>
      </View>
    );
  }

  const displayTitle = activeRoom
    ? resolveRoomDisplayTitle(activeRoom, directoryById, selfActorId)
    : copy.familyChats;

  const isOfflineOrReconnecting =
    connectionState === "offline" ||
    connectionState === "reconnecting" ||
    connectionState === "connecting";

  const roomSubtitle = isOfflineOrReconnecting
    ? pavraFamilyChatConnectionLabel(connectionState, m)
    : activeRoom?.kind === "direct-pavra"
      ? gt`Isolated family assistant`
      : activeRoom && (activeRoom.kind === "group" || activeRoom.kind === "topic")
        ? activeRoom.assistantEnabled
          ? gt`Pavra enabled`
          : gt`${plural(
              { count: activeRoom.participantIds.length },
              {
                one: part`${{ count: activeRoom.participantIds.length }} participant`,
                other: part`${{ count: activeRoom.participantIds.length }} participants`,
              },
            )}`
        : null;

  const messagesById = new Map<string, PavraFamilyMessage>();
  for (const msg of messages) {
    messagesById.set(msg.id, msg);
  }

  const invocationByTriggerId = new Map<string, PavraFamilyInvocation>();
  if (snapshot !== null) {
    for (const invocation of Object.values(snapshot.invocationsById)) {
      if (invocation.roomId === roomId) {
        invocationByTriggerId.set(invocation.triggerMessageId, invocation);
      }
    }
  }

  const newMessagesBoundarySeq =
    initialReadSeq !== null
      ? computeNewMessagesBoundarySeq(messages, initialReadSeq, selfActorId)
      : null;

  const latestReadReceipt = computeLatestSelfReadReceipt(
    messages,
    roomDetail,
    selfActorId,
    directoryById,
  );

  const familyTimestampRowIds = computePersonalTimestampRowIds(
    messages.map((message) => ({
      id: message.id,
      createdAt: message.createdAt,
      isVisibleMessage: true,
    })),
  );
  const familyBubbleLayouts = computePersonalBubbleLayout(
    messages.map((message) => {
      const isSelf = selfActorId !== null && message.author.id === selfActorId;
      return {
        id: message.id,
        side: isSelf ? "user" : "assistant",
        createdAt: message.createdAt,
        hasTimestampBefore:
          familyTimestampRowIds.has(message.id) || newMessagesBoundarySeq === message.seq,
        isReply: message.replyToMessageId !== null,
        senderKey: message.author.id,
      };
    }),
    { turnGapPx: 14 },
  );

  const handleLoadOlder = async () => {
    if (!controller || pagination?.loadingMore) return;
    const outcome = await settleAsync(() => controller.loadOlderMessages(roomId));
    if (!mountedRef.current) return;
    if (!outcome.ok) {
      setRoomError(pavraFamilyChatErrorMessage(familyErrorCode(outcome.error), m));
    }
  };

  const handleDownloadFile = async (file: PavraFamilySharedFile) => {
    if (!controller || downloadingFileId !== null) return;
    downloadAbortRef.current?.abort();
    const abort = new AbortController();
    downloadAbortRef.current = abort;
    setDownloadingFileId(file.id);
    setRoomError(null);

    const outcome = await settleAsync(async () => {
      const downloaded = await controller.downloadFile({
        roomId,
        fileId: file.id,
        expectedSha256: file.sha256,
        signal: abort.signal,
      });
      if (abort.signal.aborted) return false;
      return await shareGeneratedAttachment({
        bytes: downloaded.bytes,
        attachment: {
          name: downloaded.filename ?? file.name,
          mimeType: normalizeSafeDownloadMimeType(downloaded.mimeType),
        },
        signal: abort.signal,
      });
    });

    if (downloadAbortRef.current === abort) downloadAbortRef.current = null;
    if (!mountedRef.current) return;
    setDownloadingFileId(null);
    if (!outcome.ok) {
      Dialog.alert(
        gt`Could not download file`,
        pavraFamilyChatErrorMessage(familyErrorCode(outcome.error), m),
      );
    }
  };

  const handleCopyMessage = async (message: PavraFamilyMessage) => {
    setActionMessage(null);
    await Clipboard.setStringAsync(message.text);
  };

  const openInfoSheet = () => {
    navigation.navigate("FamilyRoomInfo", {
      roomId,
      role,
      ...(session.coordinator
        ? { environmentId: session.coordinator.environmentId }
        : environmentId !== undefined
          ? { environmentId }
          : {}),
    });
  };

  const renderPlainTextBody = (message: PavraFamilyMessage, isSelf: boolean) => {
    const segments = splitPlainTextMentions(message.text, message.mentions);
    let offset = 0;
    const keyedSegments = segments.map((segment) => {
      const start = offset;
      offset += segment.text.length;
      return { key: `${message.id}:${start}:${segment.kind}`, segment };
    });
    return (
      <Text selectable textRole="body" className="leading-relaxed text-foreground">
        {keyedSegments.map(({ key, segment }) =>
          segment.kind === "mention" ? (
            <Text
              key={key}
              textRole="body"
              className={cn(
                "font-t3-semibold",
                segment.mention.target.kind !== "human"
                  ? "text-primary-text"
                  : isSelf
                    ? "text-foreground underline"
                    : "text-primary-text",
              )}
            >
              {segment.text}
            </Text>
          ) : (
            segment.text
          ),
        )}
      </Text>
    );
  };

  const renderOutboxBubble = (entry: FamilyChatOutboxEntry) => {
    const isFailed = entry.status === "failed";
    return (
      <View key={entry.clientMessageId} className="mb-3 items-end gap-1">
        <View
          className="max-w-[84%] rounded-2xl px-3.5 py-2.5 opacity-80"
          style={{ backgroundColor: theme.userBubble }}
        >
          <Text textRole="body" className="leading-relaxed text-foreground">
            {entry.text}
          </Text>
        </View>
        <View className="flex-row items-center gap-2 px-1">
          <Text
            textRole="caption"
            className={isFailed ? "text-danger-foreground" : "text-foreground-muted"}
          >
            {isFailed && entry.errorCode !== null
              ? pavraFamilyChatErrorMessage(entry.errorCode, m)
              : pavraFamilyOutboxStatusLabel(entry.status, m)}
          </Text>
        </View>
        {isFailed && controller !== null ? (
          <View className="flex-row items-center gap-2">
            <Button
              size="compact"
              tone="secondary"
              label={copy.retry}
              onPress={() => controller.retryOutboxMessage(entry.clientMessageId)}
            />
            <Button
              size="compact"
              tone="text"
              label={copy.deleteDraft}
              onPress={() => controller.discardOutboxMessage(entry.clientMessageId)}
            />
          </View>
        ) : null}
      </View>
    );
  };

  return (
    <KeyboardAvoidingView
      automaticOffset
      behavior="padding"
      className="flex-1 bg-screen"
      style={{ backgroundColor: theme.surface }}
    >
      <AppBar
        title={displayTitle}
        subtitle={roomSubtitle}
        onBack={() => navigation.goBack()}
        actions={
          activeRoom !== null
            ? [
                {
                  accessibilityLabel: gt`Room info`,
                  icon: "info.circle",
                  onPress: openInfoSheet,
                },
              ]
            : []
        }
      />

      {isOfflineOrReconnecting ? (
        <View className="flex-row items-center justify-between gap-2 border-b border-border-subtle bg-card px-4 py-2">
          <View className="min-w-0 flex-1 flex-row items-center gap-2">
            <SymbolView
              name={connectionState === "offline" ? "wifi.slash" : "arrow.triangle.2.circlepath"}
              size={14}
              tintColorClassName="accent-icon-muted"
            />
            <Text textRole="caption" className="shrink text-foreground-muted" numberOfLines={1}>
              {pavraFamilyChatConnectionLabel(connectionState, m)}
            </Text>
          </View>
          {connectionState === "offline" && controller !== null ? (
            <Button
              size="compact"
              tone="text"
              label={copy.retry}
              onPress={() => controller.reconnect()}
            />
          ) : null}
        </View>
      ) : null}

      <PersonalSwipeTimestampScope enabled>
        <ScrollViewMarker style={{ flex: 1 }}>
          <ScrollView
            ref={scrollRef}
            className="flex-1"
            contentInsetAdjustmentBehavior="automatic"
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="interactive"
            showsVerticalScrollIndicator={false}
            contentContainerClassName="px-4 py-3"
            contentContainerStyle={{ paddingBottom: 16 }}
          >
            {roomError ? (
              <View className="mb-3">
                <Notice
                  tone="danger"
                  icon="exclamationmark.triangle"
                  message={roomError}
                  onDismiss={() => setRoomError(null)}
                />
              </View>
            ) : null}

            {pagination?.hasMore ? (
              <View className="items-center py-1">
                <Button
                  size="compact"
                  tone="secondary"
                  label={gt`Load older messages`}
                  loading={pagination.loadingMore}
                  disabled={pagination.loadingMore}
                  onPress={() => void handleLoadOlder()}
                />
              </View>
            ) : null}

            {roomDetail?.origin ? (
              <View className="mb-3 gap-2.5 rounded-2xl border border-border bg-card p-3.5">
                {roomDetail.origin.kind === "room-topic" ? (
                  <>
                    <View className="flex-row items-center gap-1.5">
                      <SymbolView
                        name="quote.bubble"
                        size={14}
                        tintColorClassName="accent-icon-muted"
                      />
                      <Text textRole="caption" className="font-t3-semibold text-foreground-muted">
                        {gt`Topic from ${{ room: roomDetail.origin.sourceRoomTitle }}`}
                      </Text>
                    </View>
                    {roomDetail.origin.seedQuote ? (
                      <View className="rounded-xl border-l-2 border-primary bg-subtle px-3 py-2">
                        <Text selectable textRole="footnote" className="text-foreground">
                          {roomDetail.origin.seedQuote}
                        </Text>
                      </View>
                    ) : null}
                  </>
                ) : (
                  <>
                    <View className="flex-row items-center gap-1.5">
                      <SymbolView
                        name="square.and.arrow.up"
                        size={14}
                        tintColorClassName="accent-icon-muted"
                      />
                      <Text textRole="caption" className="font-t3-semibold text-foreground-muted">
                        <T>Shared excerpts</T>
                      </Text>
                    </View>
                    {roomDetail.origin.excerpts.map((excerpt) => (
                      <View
                        key={excerpt.id}
                        className="gap-1 rounded-xl border border-border-subtle bg-subtle px-3 py-2.5"
                      >
                        <Text textRole="caption" className="font-t3-semibold text-foreground-muted">
                          {excerpt.label}
                        </Text>
                        <Text
                          selectable
                          textRole="footnote"
                          className="leading-relaxed text-foreground"
                        >
                          {excerpt.text}
                        </Text>
                      </View>
                    ))}
                    {roomDetail.origin.files.length > 0 ? (
                      <View className="gap-2">
                        {roomDetail.origin.files.map((file) => (
                          <View
                            key={file.id}
                            className="flex-row items-center justify-between gap-2 rounded-xl border border-border-subtle bg-grouped-card px-3 py-2.5"
                          >
                            <View className="min-w-0 flex-1 flex-row items-center gap-2">
                              <SymbolView
                                name="doc.text"
                                size={17}
                                tintColorClassName="accent-icon"
                              />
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
                            <Button
                              size="compact"
                              tone="secondary"
                              icon="tray.and.arrow.down"
                              label={gt`Download`}
                              loading={downloadingFileId === file.id}
                              disabled={downloadingFileId !== null && downloadingFileId !== file.id}
                              onPress={() => void handleDownloadFile(file)}
                            />
                          </View>
                        ))}
                      </View>
                    ) : null}
                  </>
                )}
              </View>
            ) : null}

            {pagination?.loading && messages.length === 0 ? (
              <View className="items-center py-10">
                <AppActivityIndicator />
              </View>
            ) : messages.length === 0 && outbox.length === 0 ? (
              <View className="items-center py-10">
                <Text textRole="footnote" className="text-center text-foreground-muted">
                  {activeRoom?.kind === "direct-pavra" ? (
                    <T>Ask Pavra anything. Replies here stay private to this chat.</T>
                  ) : (
                    <T>No messages yet. Say hello to start the conversation.</T>
                  )}
                </Text>
              </View>
            ) : null}

            {messages.map((message, index) => {
              const isSelf = selfActorId !== null && message.author.id === selfActorId;
              const isPavra = message.author.kind === "pavra";
              const isWorker = message.author.kind === "worker";
              const isOwnerAuthor = message.author.kind === "owner";
              const workerMachineName = isWorker
                ? (message.author.machineName ??
                  activeRoom?.workers?.find((w) => w.workerId === message.author.id)?.machineName)
                : undefined;
              const replied =
                message.replyToMessageId !== null
                  ? messagesById.get(message.replyToMessageId)
                  : undefined;
              const invocation = invocationByTriggerId.get(message.id);
              const showNewDivider = newMessagesBoundarySeq === message.seq;
              const showTimestampDivider = familyTimestampRowIds.has(message.id);
              const bubbleLayout = familyBubbleLayouts.get(message.id);
              const isLatestSelf = latestReadReceipt?.messageId === message.id;
              const showAuthorHeader = !isSelf && bubbleLayout?.groupedWithPrevious !== true;

              return (
                <View key={message.id} style={{ marginBottom: bubbleLayout?.marginBottomPx ?? 14 }}>
                  {showNewDivider ? (
                    <View className="my-2 flex-row items-center gap-3">
                      <View className="h-px flex-1 bg-primary/40" />
                      <Text textRole="caption" className="font-t3-semibold text-primary-text">
                        {copy.newMessages}
                      </Text>
                      <View className="h-px flex-1 bg-primary/40" />
                    </View>
                  ) : null}

                  {showTimestampDivider ? (
                    <View
                      className={index === 0 ? "mb-3 mt-1 items-center" : "mb-3 mt-4 items-center"}
                    >
                      <Text
                        className="font-t3-medium text-2xs tabular-nums"
                        style={{ color: theme.timestampColor }}
                      >
                        {formatFamilyTimestamp(message.createdAt, locale)}
                      </Text>
                    </View>
                  ) : null}

                  <PersonalSwipeTimestampRow
                    timestampLabel={formatSwipeClockTime(message.createdAt, locale, is24Hour)}
                    timestampColor={theme.timestampColor}
                  >
                    <View className={cn("gap-1", isSelf ? "items-end" : "items-start")}>
                      {showAuthorHeader ? (
                        <View className="flex-row items-center gap-1.5 px-1">
                          <View className="size-6 items-center justify-center rounded-full bg-subtle">
                            {isPavra ? (
                              <AssistantAvatar size={22} />
                            ) : isWorker ? (
                              <SymbolView
                                name="terminal"
                                size={14}
                                tintColorClassName="accent-primary-text"
                              />
                            ) : message.author.avatar ? (
                              <Text style={{ fontSize: 13 }}>{message.author.avatar}</Text>
                            ) : (
                              <SymbolView
                                name="person.crop.circle"
                                size={15}
                                tintColorClassName="accent-icon"
                              />
                            )}
                          </View>
                          <Text
                            textRole="caption"
                            className="font-t3-semibold text-foreground-muted"
                            numberOfLines={1}
                          >
                            {isWorker ? `@${message.author.name}` : message.author.name}
                          </Text>
                          {isOwnerAuthor ? (
                            <View className="rounded-full bg-subtle px-1.5 py-0.5">
                              <Text textRole="caption" className="text-foreground-muted">
                                {copy.ownerBadge}
                              </Text>
                            </View>
                          ) : isPavra ? (
                            <View className="rounded-full bg-primary/15 px-1.5 py-0.5">
                              <Text
                                textRole="caption"
                                className="font-t3-semibold text-primary-text"
                              >
                                <T>AI</T>
                              </Text>
                            </View>
                          ) : isWorker ? (
                            <>
                              <View className="rounded-full bg-primary/15 px-1.5 py-0.5">
                                <Text
                                  textRole="caption"
                                  className="font-t3-semibold text-primary-text"
                                >
                                  {copy.workerBadge}
                                </Text>
                              </View>
                              {workerMachineName ? (
                                <Text
                                  textRole="caption"
                                  className="text-foreground-muted"
                                  numberOfLines={1}
                                >
                                  {workerMachineName}
                                </Text>
                              ) : null}
                            </>
                          ) : null}
                        </View>
                      ) : null}

                      <Pressable
                        accessibilityRole="button"
                        accessibilityHint={gt`Open message actions`}
                        onLongPress={() => setActionMessage(message)}
                        className="max-w-[84%] border px-3.5 py-2.5 active:opacity-85"
                        style={{
                          borderTopLeftRadius: bubbleLayout?.radii.topLeft ?? 22,
                          borderTopRightRadius: bubbleLayout?.radii.topRight ?? 22,
                          borderBottomLeftRadius: bubbleLayout?.radii.bottomLeft ?? 22,
                          borderBottomRightRadius: bubbleLayout?.radii.bottomRight ?? 22,
                          backgroundColor: isSelf ? theme.userBubble : theme.assistantBubble,
                          borderColor: isSelf ? "transparent" : theme.assistantBubbleBorder,
                        }}
                      >
                        {replied ? (
                          <View className="mb-1.5 rounded-lg border-l-2 border-primary bg-subtle/80 px-2.5 py-1.5">
                            <Text
                              textRole="caption"
                              className="font-t3-semibold text-foreground-muted"
                              numberOfLines={1}
                            >
                              {replied.author.name}
                            </Text>
                            <Text
                              textRole="caption"
                              className="text-foreground-muted"
                              numberOfLines={2}
                            >
                              {replied.text}
                            </Text>
                          </View>
                        ) : null}
                        {renderPlainTextBody(message, isSelf)}
                      </Pressable>

                      {isSelf && isLatestSelf && latestReadReceipt !== null ? (
                        <View className="flex-row items-center gap-2 px-1">
                          {activeRoom?.kind === "group" || activeRoom?.kind === "topic" ? (
                            latestReadReceipt.readers.length > 0 ? (
                              <Pressable
                                accessibilityRole="button"
                                onPress={() => setReadersOpen(true)}
                                className="active:opacity-65"
                              >
                                <Text
                                  textRole="caption"
                                  className="font-t3-medium text-primary-text"
                                >
                                  {gt`Read by ${{ count: latestReadReceipt.readers.length }}`}
                                </Text>
                              </Pressable>
                            ) : (
                              <Text textRole="caption" className="text-foreground-muted">
                                {copy.sentReceipt}
                              </Text>
                            )
                          ) : (
                            <Text textRole="caption" className="text-foreground-muted">
                              {latestReadReceipt.readByOther ? copy.readReceipt : copy.sentReceipt}
                            </Text>
                          )}
                        </View>
                      ) : null}

                      {invocation && invocation.status !== "completed" ? (
                        <View className="flex-row items-center gap-1.5 px-1 pt-0.5">
                          {invocation.status === "queued" || invocation.status === "running" ? (
                            <AppActivityIndicator size="small" />
                          ) : (
                            <SymbolView
                              name="exclamationmark.triangle"
                              size={13}
                              tintColorClassName="accent-danger-foreground"
                            />
                          )}
                          <Text
                            textRole="caption"
                            className={
                              invocation.status === "failed"
                                ? "text-danger-foreground"
                                : "text-foreground-muted"
                            }
                          >
                            {invocation.status === "failed" && invocation.errorCode !== null
                              ? `${pavraFamilyChatInvocationStatusText(invocation, m)} · ${pavraFamilyChatErrorMessage(invocation.errorCode, m)}`
                              : pavraFamilyChatInvocationStatusText(invocation, m)}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                  </PersonalSwipeTimestampRow>
                </View>
              );
            })}

            {outbox.map(renderOutboxBubble)}
          </ScrollView>
        </ScrollViewMarker>
      </PersonalSwipeTimestampScope>

      <FamilyComposer
        key={roomId}
        role={role}
        roomKind={activeRoom?.kind ?? "dm"}
        assistantEnabled={activeRoom?.assistantEnabled === true}
        readOnly={activeRoom?.readOnly === true}
        disabled={controller === null || isRevoked}
        mentionCandidates={roomDetail?.mentionCandidates ?? []}
        replyToMessage={replyToMessage}
        onCancelReply={() => setReplyToMessage(null)}
        onSubmit={(payload) => {
          if (controller === null) return;
          controller.sendMessage({
            roomId,
            text: payload.text,
            mentions: payload.mentions,
            ...(payload.replyToMessageId !== undefined
              ? { replyToMessageId: payload.replyToMessageId }
              : {}),
          });
          setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 50);
        }}
      />

      {actionMessage !== null ? (
        <Sheet title={gt`Message actions`} onClose={() => setActionMessage(null)}>
          <SheetScrollView
            contentContainerStyle={{
              paddingHorizontal: 20,
              paddingTop: 12,
              paddingBottom: Math.max(16, insets.bottom) + 12,
              gap: 10,
            }}
          >
            {!activeRoom?.readOnly ? (
              <Button
                fullWidth
                tone="secondary"
                icon="arrow.uturn.backward"
                label={gt`Reply`}
                onPress={() => {
                  setReplyToMessage(actionMessage);
                  setActionMessage(null);
                }}
              />
            ) : null}
            {roomDetail !== null && canStartTopicFromRoom(activeRoom) ? (
              <Button
                fullWidth
                tone="secondary"
                icon="quote.bubble"
                label={gt`Start topic`}
                onPress={() => {
                  setTopicSeedMessage(actionMessage);
                  setActionMessage(null);
                }}
              />
            ) : null}
            <Button
              fullWidth
              tone="secondary"
              icon="doc.on.doc"
              label={gt`Copy text`}
              onPress={() => void handleCopyMessage(actionMessage)}
            />
          </SheetScrollView>
        </Sheet>
      ) : null}

      {topicSeedMessage !== null &&
      roomDetail !== null &&
      controller !== null &&
      snapshot !== null ? (
        <FamilyCreateRoomSheet
          mode={{
            kind: "topic",
            sourceRoom: roomDetail,
            seedMessage: topicSeedMessage,
          }}
          role={role}
          workersSupported={snapshot.workersSupported}
          controller={controller}
          selfActorId={snapshot.selfActorId}
          directory={snapshot.directory}
          onCreated={(created) => {
            setTopicSeedMessage(null);
            navigation.dispatch(
              StackActions.push("FamilyRoom", {
                roomId: created.id,
                role,
                ...(session.coordinator
                  ? { environmentId: session.coordinator.environmentId }
                  : environmentId !== undefined
                    ? { environmentId }
                    : {}),
              }),
            );
          }}
          onClose={() => setTopicSeedMessage(null)}
        />
      ) : null}

      {readersOpen && latestReadReceipt !== null ? (
        <Sheet title={gt`Read by`} onClose={() => setReadersOpen(false)}>
          <SheetScrollView
            contentContainerStyle={{
              paddingHorizontal: 20,
              paddingTop: 12,
              paddingBottom: Math.max(16, insets.bottom) + 12,
              gap: 8,
            }}
          >
            {latestReadReceipt.readers.map((reader: PavraFamilyDirectoryEntry) => (
              <View
                key={reader.id}
                className="flex-row items-center gap-3 rounded-2xl border border-border bg-grouped-card px-3.5 py-3"
              >
                <View className="size-8 items-center justify-center rounded-full bg-subtle">
                  {reader.avatar ? (
                    <Text style={{ fontSize: 16 }}>{reader.avatar}</Text>
                  ) : (
                    <SymbolView
                      name="person.crop.circle"
                      size={18}
                      tintColorClassName="accent-icon"
                    />
                  )}
                </View>
                <Text textRole="body" className="min-w-0 flex-1 font-t3-medium text-foreground">
                  {reader.name}
                </Text>
                {reader.kind === "owner" ? (
                  <View className="rounded-full bg-subtle px-2 py-0.5">
                    <Text textRole="caption" className="text-foreground-muted">
                      {copy.ownerBadge}
                    </Text>
                  </View>
                ) : null}
              </View>
            ))}
          </SheetScrollView>
        </Sheet>
      ) : null}
    </KeyboardAvoidingView>
  );
}
