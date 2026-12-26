import { familyErrorCode } from "@t3tools/client-runtime/pavra/family";
import type {
  FamilyChatController,
  FamilyChatOutboxEntry,
  FamilyChatResolvedRoom,
  FamilyChatSnapshot,
} from "@t3tools/client-runtime/pavra/familyChatStore";
import { splitPlainTextMentions } from "@t3tools/client-runtime/pavra/familyMentions";
import type { PavraFamilyErrorCode } from "@t3tools/contracts/pavraFamily";
import type {
  PavraFamilyInvocation,
  PavraFamilyMessage,
  PavraFamilyRoomDetail,
  PavraFamilyRoomOrigin,
  PavraFamilySharedFile,
} from "@t3tools/contracts/pavraFamilyChat";
import {
  pavraFamilyChatConnectionLabel,
  pavraFamilyChatCopy,
  pavraFamilyChatErrorMessage,
  pavraFamilyChatInvocationStatusText,
  pavraFamilyOutboxStatusLabel,
} from "@t3tools/shared/pavra/familyChatCopy";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import {
  AlertCircleIcon,
  ArrowLeftIcon,
  BotIcon,
  CheckCheckIcon,
  CheckIcon,
  CpuIcon,
  DownloadIcon,
  FileTextIcon,
  HashIcon,
  InfoIcon,
  ReplyIcon,
  RotateCwIcon,
  Trash2Icon,
  WifiOffIcon,
} from "lucide-react";
import { Fragment, useEffect, useRef, useState } from "react";

import { Alert, AlertAction, AlertDescription } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { Spinner } from "~/components/ui/spinner";
import { useClientSettings } from "~/hooks/useSettings";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { formatDayAwareTimestamp } from "~/timestampFormat";
import { AssistantAvatar } from "./AssistantAvatar";
import { saveDownloadedFamilyFile } from "./familyChatClient";
import { FamilyChatComposer } from "./FamilyChatComposer";
import {
  computeMessageReadStatus,
  findFirstUnreadMessageId,
  formatFamilyByteSize,
  resolveFamilyRoomDisplayTitle,
} from "./familyLogic";
import { FamilyAvatarBadge } from "./FamilySharedUi";

type SettledOperation =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: PavraFamilyErrorCode };

function settleOperation(run: () => Promise<unknown>): Promise<SettledOperation> {
  return run().then(
    () => ({ ok: true as const }),
    (error: unknown) => ({ ok: false as const, code: familyErrorCode(error) }),
  );
}

function keyPlainTextSegments(text: string, mentions: PavraFamilyMessage["mentions"]) {
  const segments = splitPlainTextMentions(text, mentions);
  let cursorOffset = 0;
  return segments.map((segment) => {
    const start = cursorOffset;
    cursorOffset += segment.text.length;
    return { segment, key: `${segment.kind}:${start}` };
  });
}

function PlainTextWithMentions({
  text,
  mentions,
  isSelf,
}: {
  readonly text: string;
  readonly mentions: PavraFamilyMessage["mentions"];
  readonly isSelf: boolean;
}) {
  const keyedSegments = keyPlainTextSegments(text, mentions);
  return (
    <p
      className="whitespace-pre-wrap wrap-anywhere text-sm leading-relaxed"
      dir={textDirection(text)}
    >
      {keyedSegments.map(({ segment, key }) => {
        if (segment.kind === "text") {
          return <Fragment key={key}>{segment.text}</Fragment>;
        }
        const isAi = segment.mention.target.kind !== "human";
        return (
          <span
            key={key}
            data-family-mention={segment.mention.target.kind}
            className={cn(
              "inline rounded px-1 py-0.5 font-medium",
              isSelf
                ? "bg-primary-foreground/20 text-primary-foreground"
                : isAi
                  ? "bg-info/15 text-info-foreground"
                  : "bg-accent text-accent-foreground",
            )}
          >
            {segment.text}
          </span>
        );
      })}
    </p>
  );
}

function RoomOriginCard({
  origin,
  downloadingFileId,
  downloadError,
  onDownloadFile,
}: {
  readonly origin: NonNullable<PavraFamilyRoomOrigin>;
  readonly downloadingFileId: string | null;
  readonly downloadError: string | null;
  readonly onDownloadFile: (file: PavraFamilySharedFile) => void;
}) {
  const gt = useGT();
  if (origin.kind === "room-topic") {
    return (
      <div
        data-family-origin-card="room-topic"
        className="mx-auto grid w-full max-w-2xl gap-2 rounded-xl border border-border/80 bg-muted/25 p-3.5 text-xs"
      >
        <div className="flex items-center gap-1.5 font-medium text-foreground">
          <HashIcon aria-hidden className="size-3.5 text-muted-foreground" />
          <T>
            Topic started from <Var>{origin.sourceRoomTitle}</Var>
          </T>
        </div>
        {origin.seedQuote ? (
          <blockquote
            className="border-s-2 border-border ps-3 whitespace-pre-wrap wrap-anywhere text-muted-foreground"
            dir={textDirection(origin.seedQuote)}
          >
            {origin.seedQuote}
          </blockquote>
        ) : null}
      </div>
    );
  }

  return (
    <div
      data-family-origin-card="owner-excerpt"
      className="mx-auto grid w-full max-w-2xl gap-3 rounded-xl border border-border/80 bg-muted/25 p-3.5"
    >
      <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
        <FileTextIcon aria-hidden className="size-3.5 text-muted-foreground" />
        <T>Shared excerpts</T>
      </div>

      {origin.excerpts.length > 0 ? (
        <div className="grid gap-2">
          {origin.excerpts.map((excerpt) => (
            <div
              key={excerpt.id}
              className="grid gap-1 rounded-lg border border-border/70 bg-background/80 p-3"
            >
              <span
                className="text-xs font-medium text-muted-foreground"
                dir={textDirection(excerpt.label)}
              >
                {excerpt.label}
              </span>
              <p
                className="whitespace-pre-wrap wrap-anywhere text-sm leading-relaxed text-foreground"
                dir={textDirection(excerpt.text)}
              >
                {excerpt.text}
              </p>
            </div>
          ))}
        </div>
      ) : null}

      {origin.files.length > 0 ? (
        <div className="grid gap-1.5">
          <span className="text-xs font-medium text-muted-foreground">
            <T>Shared files</T>
          </span>
          <ul className="divide-y divide-border/70 rounded-lg border border-border/70 bg-background/80">
            {origin.files.map((file) => {
              const busy = downloadingFileId === file.id;
              return (
                <li
                  key={file.id}
                  className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-3 py-2"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <FileTextIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                    <div className="min-w-0">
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
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={downloadingFileId !== null}
                    aria-busy={busy}
                    aria-label={gt`Download ${{ file: file.name }}`}
                    onClick={() => onDownloadFile(file)}
                  >
                    {busy ? <Spinner className="size-3" /> : <DownloadIcon aria-hidden />}
                    <T context="verb, downloads a shared family file">Download</T>
                  </Button>
                </li>
              );
            })}
          </ul>
          {downloadError ? (
            <Alert variant="error">
              <AlertDescription>{downloadError}</AlertDescription>
            </Alert>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function OutboxBubble({
  entry,
  onRetry,
  onDiscard,
}: {
  readonly entry: FamilyChatOutboxEntry;
  readonly onRetry: () => void;
  readonly onDiscard: () => void;
}) {
  const m = useMessages();
  const copy = pavraFamilyChatCopy(m);
  const failed = entry.status === "failed";
  const statusLabel = pavraFamilyOutboxStatusLabel(entry.status, m);
  const errorMessage =
    entry.errorCode !== null ? pavraFamilyChatErrorMessage(entry.errorCode, m) : null;

  return (
    <div className="flex flex-col items-end gap-1" data-family-outbox-status={entry.status}>
      <div
        className={cn(
          "max-w-[85%] rounded-2xl rounded-br-md border px-3.5 py-2.5 text-sm sm:max-w-[75%]",
          failed
            ? "border-destructive/50 bg-destructive/10 text-foreground"
            : "border-border/70 bg-primary/75 text-primary-foreground opacity-85",
        )}
      >
        <p
          className="whitespace-pre-wrap wrap-anywhere leading-relaxed"
          dir={textDirection(entry.text)}
        >
          {entry.text}
        </p>
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2 text-xs text-muted-foreground">
        {entry.status === "sending" || entry.status === "retrying" ? (
          <Spinner className="size-3" />
        ) : failed ? (
          <AlertCircleIcon aria-hidden className="size-3.5 text-destructive" />
        ) : null}
        <span className={failed ? "text-destructive" : undefined}>
          {failed && errorMessage ? errorMessage : statusLabel}
        </span>
        {failed ? (
          <>
            <Button type="button" size="xs" variant="outline" onClick={onRetry}>
              <RotateCwIcon aria-hidden />
              {copy.retry}
            </Button>
            <Button type="button" size="xs" variant="ghost-destructive" onClick={onDiscard}>
              <Trash2Icon aria-hidden />
              {copy.deleteDraft}
            </Button>
          </>
        ) : null}
      </div>
    </div>
  );
}

export interface FamilyChatRoomViewProps {
  readonly role: "member" | "owner";
  readonly room: FamilyChatResolvedRoom;
  readonly detail: PavraFamilyRoomDetail | undefined;
  readonly controller: FamilyChatController;
  readonly snapshot: FamilyChatSnapshot;
  readonly showMobileBack?: boolean;
  readonly onBack?: () => void;
  readonly onOpenInfo: () => void;
  readonly onStartTopicFromMessage: (message: PavraFamilyMessage) => void;
}

export function FamilyChatRoomView({
  role,
  room,
  detail,
  controller,
  snapshot,
  showMobileBack = false,
  onBack,
  onOpenInfo,
  onStartTopicFromMessage,
}: FamilyChatRoomViewProps) {
  const gt = useGT();
  const m = useMessages();
  const copy = pavraFamilyChatCopy(m);
  const ownerWindow = useOwnerWindow();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);

  const [initialReadSeq] = useState(() => room.selfLastReadSeq);
  const [replyToMessage, setReplyToMessage] = useState<PavraFamilyMessage | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [downloadingFileId, setDownloadingFileId] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const scrollEndRef = useRef<HTMLDivElement | null>(null);
  const loadedRoomRef = useRef<string | null>(null);

  const messages = snapshot.messagesByRoomId[room.id] ?? [];
  const pagination = snapshot.paginationByRoomId[room.id];
  const outboxEntries = snapshot.outboxByRoomId[room.id] ?? [];
  const displayTitle = resolveFamilyRoomDisplayTitle(
    room,
    snapshot.selfActorId,
    snapshot.directoryById,
  );
  const roomId = room.id;
  const connected = snapshot.connectionState === "connected";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads room detail/history when opening a room and flushes monotonic read receipts on exit
  useEffect(() => {
    if (connected && loadedRoomRef.current !== roomId) {
      loadedRoomRef.current = roomId;
      void settleOperation(() => controller.openRoom(roomId)).then((outcome) => {
        if (!outcome.ok) {
          loadedRoomRef.current = null;
          setLoadError(pavraFamilyChatErrorMessage(outcome.code, m));
        } else {
          setLoadError(null);
        }
      });
    }
    return () => {
      void controller.flushReadReceipts(roomId);
    };
  }, [connected, controller, m, roomId]);

  const latestMessage = messages[messages.length - 1] ?? null;
  const latestSeq = latestMessage?.seq ?? room.lastSeq;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- advances monotonic read cursor while the active room is loaded and foregrounded
  useEffect(() => {
    if (!connected || latestSeq <= 0 || pagination?.loaded !== true) return;
    if (ownerWindow.document.visibilityState === "visible") {
      controller.markRoomRead(roomId, latestSeq);
    }
    const onVisibleOrFocus = () => {
      if (ownerWindow.document.visibilityState === "visible") {
        controller.markRoomRead(roomId, latestSeq);
      }
    };
    ownerWindow.addEventListener("focus", onVisibleOrFocus);
    ownerWindow.document.addEventListener("visibilitychange", onVisibleOrFocus);
    return () => {
      ownerWindow.removeEventListener("focus", onVisibleOrFocus);
      ownerWindow.document.removeEventListener("visibilitychange", onVisibleOrFocus);
    };
  }, [connected, controller, latestSeq, ownerWindow, pagination?.loaded, roomId]);

  const lastSelfMessage = messages.findLast(
    (message) => snapshot.selfActorId !== null && message.author.id === snapshot.selfActorId,
  );
  const firstUnreadMessageId = findFirstUnreadMessageId(
    messages,
    initialReadSeq,
    snapshot.selfActorId,
  );

  const messagesById = new Map<string, PavraFamilyMessage>();
  for (const message of messages) {
    messagesById.set(message.id, message);
  }

  const invocationsByTriggerId = new Map<string, PavraFamilyInvocation>();
  for (const invocation of Object.values(snapshot.invocationsById)) {
    if (invocation.roomId === room.id) {
      invocationsByTriggerId.set(invocation.triggerMessageId, invocation);
    }
  }

  const handleLoadOlder = async () => {
    const outcome = await settleOperation(() => controller.loadOlderMessages(room.id));
    if (!outcome.ok) {
      setLoadError(pavraFamilyChatErrorMessage(outcome.code, m));
    }
  };

  const handleRetryLoad = () => {
    loadedRoomRef.current = room.id;
    setLoadError(null);
    void settleOperation(() => controller.openRoom(room.id)).then((outcome) => {
      if (!outcome.ok) {
        loadedRoomRef.current = null;
        setLoadError(pavraFamilyChatErrorMessage(outcome.code, m));
      }
    });
  };

  const handleDownloadFile = async (file: PavraFamilySharedFile) => {
    if (downloadingFileId !== null) return;
    setDownloadingFileId(file.id);
    setDownloadError(null);
    const outcome = await controller
      .downloadFile({
        roomId: room.id,
        fileId: file.id,
        expectedSha256: file.sha256,
      })
      .then(
        (downloaded) => ({ ok: true as const, downloaded }),
        (error: unknown) => ({ ok: false as const, code: familyErrorCode(error) }),
      );
    setDownloadingFileId(null);
    if (!outcome.ok) {
      setDownloadError(pavraFamilyChatErrorMessage(outcome.code, m));
      return;
    }
    saveDownloadedFamilyFile(outcome.downloaded, file.name, ownerWindow);
  };

  const handleSendMessage = (input: {
    readonly text: string;
    readonly mentions: Parameters<FamilyChatController["sendMessage"]>[0]["mentions"];
    readonly replyToMessageId?: Parameters<
      FamilyChatController["sendMessage"]
    >[0]["replyToMessageId"];
  }) => {
    controller.sendMessage({
      roomId: room.id,
      text: input.text,
      mentions: input.mentions,
      ...(input.replyToMessageId !== undefined ? { replyToMessageId: input.replyToMessageId } : {}),
    });
    queueMicrotask(() => {
      scrollEndRef.current?.scrollIntoView({ block: "end" });
    });
  };

  const mentionCandidates = detail?.mentionCandidates ?? [];
  const showOfflineBanner =
    snapshot.connectionState === "reconnecting" || snapshot.connectionState === "offline";
  const canStartTopic = !room.readOnly && room.kind !== "direct-pavra";

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <header className="flex items-center justify-between gap-2 border-b border-border/80 px-3 py-2.5 sm:px-4">
        <div className="flex min-w-0 items-center gap-2.5">
          {showMobileBack && onBack ? (
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              className="md:hidden"
              aria-label={gt({ context: "verb, returns to the family chat list" })`Back`}
              onClick={onBack}
            >
              <ArrowLeftIcon aria-hidden />
            </Button>
          ) : null}
          {room.kind === "direct-pavra" ? (
            <AssistantAvatar className="size-8 shrink-0 rounded-full" />
          ) : room.kind === "dm" ? (
            <FamilyAvatarBadge
              avatar={
                room.participants.find((entry) => entry.id !== snapshot.selfActorId)?.avatar ?? null
              }
              size="sm"
            />
          ) : (
            <span
              aria-hidden
              className="inline-flex size-8 shrink-0 items-center justify-center rounded-full border border-border/70 bg-muted/60 text-muted-foreground"
            >
              {room.kind === "topic" ? <HashIcon className="size-4" /> : null}
              {room.kind === "group" ? <InfoIcon className="size-4" /> : null}
            </span>
          )}
          <div className="min-w-0">
            <div className="flex min-w-0 items-center gap-1.5">
              <h2
                className="truncate text-sm font-semibold text-foreground"
                dir={textDirection(displayTitle)}
              >
                {displayTitle}
              </h2>
              {(room.kind === "group" || room.kind === "topic") && room.assistantEnabled ? (
                <Badge size="sm" variant="info">
                  <BotIcon aria-hidden />
                  <T>Pavra</T>
                </Badge>
              ) : null}
              {(room.kind === "group" || room.kind === "topic") &&
              (room.workers?.length ?? 0) > 0 ? (
                <Badge size="sm" variant="secondary">
                  <CpuIcon aria-hidden />
                  <span>{room.workers?.length}</span>
                </Badge>
              ) : null}
              {room.readOnly ? (
                <Badge size="sm" variant="warning">
                  <T>Read-only</T>
                </Badge>
              ) : null}
            </div>
            <p className="truncate text-xs text-muted-foreground">
              {room.kind === "direct-pavra" ? (
                <T>Private chat with isolated family Pavra</T>
              ) : room.kind === "dm" ? (
                <T>Direct message</T>
              ) : (
                gt`${plural(
                  { count: room.participantIds.length },
                  {
                    one: part`${{ count: room.participantIds.length }} participant`,
                    other: part`${{ count: room.participantIds.length }} participants`,
                  },
                )}`
              )}
            </p>
          </div>
        </div>

        <Button
          type="button"
          size="icon-sm"
          variant="ghost-muted"
          aria-label={gt`Room info`}
          title={gt`Room info`}
          onClick={onOpenInfo}
        >
          <InfoIcon aria-hidden />
        </Button>
      </header>

      {showOfflineBanner ? (
        <div
          role="status"
          className="flex items-center justify-between gap-2 border-b border-warning/30 bg-warning-surface px-3 py-1.5 text-xs text-warning-foreground sm:px-4"
        >
          <span className="flex items-center gap-1.5">
            <WifiOffIcon aria-hidden className="size-3.5 shrink-0" />
            {pavraFamilyChatConnectionLabel(snapshot.connectionState, m)}
          </span>
          <Button type="button" size="xs" variant="outline" onClick={() => controller.reconnect()}>
            <T>Reconnect</T>
          </Button>
        </div>
      ) : null}

      <div className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto px-3 py-4 sm:px-4">
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-3">
          {pagination?.hasMore ? (
            <div className="flex justify-center">
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={pagination.loadingMore}
                aria-busy={pagination.loadingMore}
                onClick={() => void handleLoadOlder()}
              >
                {pagination.loadingMore ? <Spinner className="size-3" /> : null}
                <T>Load older messages</T>
              </Button>
            </div>
          ) : null}

          {detail?.origin ? (
            <RoomOriginCard
              origin={detail.origin}
              downloadingFileId={downloadingFileId}
              downloadError={downloadError}
              onDownloadFile={(file) => void handleDownloadFile(file)}
            />
          ) : null}

          {loadError ? (
            <Alert variant="error">
              <AlertDescription>{loadError}</AlertDescription>
              <AlertAction>
                <Button type="button" size="xs" variant="outline" onClick={handleRetryLoad}>
                  {copy.retry}
                </Button>
              </AlertAction>
            </Alert>
          ) : null}

          {pagination?.loading && messages.length === 0 ? (
            <div
              role="status"
              className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground"
            >
              <Spinner className="size-4" />
              <T>Loading messages…</T>
            </div>
          ) : null}

          {pagination?.loaded && messages.length === 0 && outboxEntries.length === 0 ? (
            <div className="py-10 text-center text-sm text-muted-foreground">
              {room.kind === "direct-pavra" ? (
                <T>Ask Pavra anything. This conversation is private to you.</T>
              ) : (
                <T>No messages yet. Say hello to start the conversation.</T>
              )}
            </div>
          ) : null}

          {messages.map((message) => {
            const isSelf =
              snapshot.selfActorId !== null && message.author.id === snapshot.selfActorId;
            const isPavra = message.author.kind === "pavra";
            const isWorker = message.author.kind === "worker";
            const workerMachineName = isWorker
              ? (message.author.machineName ??
                room.workers?.find((w) => w.workerId === message.author.id)?.machineName)
              : undefined;
            const replyTarget =
              message.replyToMessageId !== null
                ? (messagesById.get(message.replyToMessageId) ?? null)
                : null;
            const invocation = invocationsByTriggerId.get(message.id) ?? null;
            const showReceipt = isSelf && lastSelfMessage?.id === message.id;
            const readStatus = showReceipt
              ? computeMessageReadStatus({
                  room,
                  detail,
                  message,
                  messages,
                  selfActorId: snapshot.selfActorId,
                  directoryById: snapshot.directoryById,
                })
              : null;

            return (
              <Fragment key={message.id}>
                {firstUnreadMessageId === message.id ? (
                  <div
                    role="separator"
                    aria-label={copy.newMessages}
                    className="my-1 flex items-center gap-3 text-xs font-medium text-primary"
                  >
                    <span className="h-px flex-1 bg-primary/30" />
                    <span>{copy.newMessages}</span>
                    <span className="h-px flex-1 bg-primary/30" />
                  </div>
                ) : null}

                <article
                  className={cn("group flex gap-2.5", isSelf ? "flex-row-reverse" : "flex-row")}
                  data-family-message-id={message.id}
                >
                  {!isSelf ? (
                    <div className="shrink-0 pt-0.5">
                      {isPavra ? (
                        <AssistantAvatar className="size-8 rounded-full" />
                      ) : isWorker ? (
                        <span
                          aria-hidden
                          className="inline-flex size-8 items-center justify-center rounded-full border border-info/30 bg-info/10 text-info-foreground"
                        >
                          <CpuIcon className="size-4" />
                        </span>
                      ) : (
                        <FamilyAvatarBadge avatar={message.author.avatar} size="sm" />
                      )}
                    </div>
                  ) : null}

                  <div
                    className={cn(
                      "flex min-w-0 max-w-[85%] flex-col gap-1 sm:max-w-[75%]",
                      isSelf ? "items-end" : "items-start",
                    )}
                  >
                    <div
                      className={cn(
                        "flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground",
                        isSelf && "flex-row-reverse",
                      )}
                    >
                      <span
                        className="font-medium text-foreground"
                        dir={textDirection(message.author.name)}
                      >
                        {isWorker ? `@${message.author.name}` : message.author.name}
                      </span>
                      {message.author.kind === "owner" ? (
                        <Badge size="sm" variant="secondary">
                          {copy.ownerBadge}
                        </Badge>
                      ) : null}
                      {isPavra ? (
                        <Badge size="sm" variant="info">
                          <BotIcon aria-hidden />
                          <T>Pavra</T>
                        </Badge>
                      ) : null}
                      {isWorker ? (
                        <>
                          <Badge size="sm" variant="info">
                            <CpuIcon aria-hidden />
                            {copy.workerBadge}
                          </Badge>
                          {workerMachineName ? (
                            <span className="text-2xs text-muted-foreground">
                              {workerMachineName}
                            </span>
                          ) : null}
                        </>
                      ) : null}
                      <time className="text-2xs tabular-nums">
                        {formatDayAwareTimestamp(message.createdAt, timestampFormat)}
                      </time>
                    </div>

                    {message.replyToMessageId !== null ? (
                      <div className="max-w-full rounded-lg border border-border/70 bg-muted/35 px-2.5 py-1 text-xs text-muted-foreground">
                        {replyTarget !== null ? (
                          <p className="truncate" dir={textDirection(replyTarget.text)}>
                            <span className="font-medium text-foreground">
                              {replyTarget.author.name}:
                            </span>{" "}
                            {replyTarget.text}
                          </p>
                        ) : (
                          <span>
                            <T>Replied to an earlier message</T>
                          </span>
                        )}
                      </div>
                    ) : null}

                    <div
                      className={cn(
                        "rounded-2xl px-3.5 py-2.5",
                        isSelf
                          ? "rounded-br-md bg-primary text-primary-foreground"
                          : isPavra || isWorker
                            ? "rounded-bl-md border border-info/25 bg-card text-foreground"
                            : "rounded-bl-md border border-border/75 bg-card text-foreground",
                      )}
                    >
                      <PlainTextWithMentions
                        text={message.text}
                        mentions={message.mentions}
                        isSelf={isSelf}
                      />
                    </div>

                    {!room.readOnly ? (
                      <div
                        className={cn(
                          "flex items-center gap-1 opacity-100 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100",
                          isSelf && "flex-row-reverse",
                        )}
                      >
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost-muted"
                          onClick={() => setReplyToMessage(message)}
                        >
                          <ReplyIcon aria-hidden />
                          <T context="verb, replies to a family chat message">Reply</T>
                        </Button>
                        {canStartTopic ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost-muted"
                            onClick={() => onStartTopicFromMessage(message)}
                          >
                            <HashIcon aria-hidden />
                            <T>Start topic</T>
                          </Button>
                        ) : null}
                      </div>
                    ) : null}

                    {invocation !== null && invocation.status !== "completed" ? (
                      <div
                        role="status"
                        className={cn(
                          "flex items-center gap-1.5 text-xs",
                          invocation.status === "failed"
                            ? "text-destructive"
                            : "text-muted-foreground",
                        )}
                      >
                        {invocation.status === "queued" || invocation.status === "running" ? (
                          <Spinner className="size-3" />
                        ) : (
                          <AlertCircleIcon aria-hidden className="size-3.5" />
                        )}
                        <span>{pavraFamilyChatInvocationStatusText(invocation, m)}</span>
                        {invocation.status === "failed" && invocation.errorCode !== null ? (
                          <span>· {pavraFamilyChatErrorMessage(invocation.errorCode, m)}</span>
                        ) : null}
                      </div>
                    ) : null}

                    {readStatus !== null ? (
                      <div className="flex items-center gap-1 text-2xs text-muted-foreground">
                        {readStatus.kind === "direct" ? (
                          <>
                            {readStatus.read ? (
                              <CheckCheckIcon aria-hidden className="size-3.5 text-primary" />
                            ) : (
                              <CheckIcon aria-hidden className="size-3.5" />
                            )}
                            <span>{readStatus.read ? copy.readReceipt : copy.sentReceipt}</span>
                          </>
                        ) : readStatus.readers.length === 0 ? (
                          <>
                            <CheckIcon aria-hidden className="size-3.5" />
                            <span>{copy.sentReceipt}</span>
                          </>
                        ) : (
                          <Popover>
                            <PopoverTrigger
                              render={
                                <button
                                  type="button"
                                  className="inline-flex cursor-pointer items-center gap-1 rounded px-1 py-0.5 text-2xs text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                                />
                              }
                            >
                              <CheckCheckIcon aria-hidden className="size-3.5 text-primary" />
                              <span>{gt`Read by ${{ count: readStatus.readers.length }}`}</span>
                            </PopoverTrigger>
                            <PopoverPopup align="end" side="top" padding="compact" width="sm">
                              <div className="grid gap-1.5">
                                <p className="text-xs font-medium text-foreground">
                                  <T>Read by</T>
                                </p>
                                <ul className="grid gap-1.5">
                                  {readStatus.readers.map((reader) => (
                                    <li
                                      key={reader.id}
                                      className="flex items-center gap-2 text-xs text-foreground"
                                    >
                                      <FamilyAvatarBadge avatar={reader.avatar} size="sm" />
                                      <span className="truncate" dir={textDirection(reader.name)}>
                                        {reader.name}
                                      </span>
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            </PopoverPopup>
                          </Popover>
                        )}
                      </div>
                    ) : null}
                  </div>
                </article>
              </Fragment>
            );
          })}

          {outboxEntries.map((entry) => (
            <OutboxBubble
              key={entry.clientMessageId}
              entry={entry}
              onRetry={() => controller.retryOutboxMessage(entry.clientMessageId)}
              onDiscard={() => controller.discardOutboxMessage(entry.clientMessageId)}
            />
          ))}

          <div ref={scrollEndRef} />
        </div>
      </div>

      <FamilyChatComposer
        key={room.id}
        role={role}
        room={room}
        mentionCandidates={mentionCandidates}
        replyToMessage={replyToMessage}
        disabled={snapshot.connectionState === "revoked" || !snapshot.chatSupported}
        onClearReply={() => setReplyToMessage(null)}
        onSend={handleSendMessage}
      />
    </div>
  );
}
