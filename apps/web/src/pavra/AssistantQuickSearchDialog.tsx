import { useAtomValue } from "@effect/atom-react";
import type { AssistantSession } from "@t3tools/client-runtime/pavra/workspace";
import type { PavraChatSearchHit, PavraLibraryFileEntry } from "@t3tools/contracts/pavraMemory";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useGT, useMessages } from "gt-react";
import {
  FileTextIcon,
  FolderIcon,
  MessageCircleIcon,
  SearchIcon,
  SquareCheckBigIcon,
} from "lucide-react";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { TimelineRowTimestamp } from "~/components/chat/TimelineRowParts";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";

export function AssistantQuickSearchDialog({
  session,
  timestampFormat,
  onClose,
}: {
  readonly session: AssistantSession;
  readonly timestampFormat: TimestampFormat;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const pcopy = pavraProactiveCopy(m);
  const runMemory = useAtomCommand(projectEnvironment.pavraMemoryCommand, {
    reportFailure: false,
  });
  const hasMemoryPermission = useAtomValue(
    projectEnvironment.pavraMemoryCommand.permissionAtom(session.threadRef.environmentId),
  );
  const memoryProgress = useAtomValue(projectEnvironment.pavraMemoryAtom(session.threadRef));
  const liveMemorySnapshot =
    memoryProgress._tag === "Success" &&
    memoryProgress.value !== null &&
    memoryProgress.value.threadId === session.threadRef.threadId
      ? memoryProgress.value
      : null;
  const memoryInvalidationKey = liveMemorySnapshot
    ? `${liveMemorySnapshot.bindingId}:${liveMemorySnapshot.exclusionCount}:${liveMemorySnapshot.searchInvalidationEpoch ?? 0}:${liveMemorySnapshot.paused ? 1 : 0}`
    : "none";
  // Gate Muse-only searchChats/listLibraryFiles RPCs strictly on session.museSupported === true
  // so 2.16.0 servers safely use local search fallback without RPC errors.
  const canSearchChats =
    session.museSupported === true && session.memorySupported === true && hasMemoryPermission;
  const isMainChat = session.threadRef.threadId === session.workspace.mainThreadId;
  const [query, setQuery] = useState("");
  const [searchState, setSearchState] = useState<{
    readonly query: string;
    readonly invalidationKey: string;
    readonly hits: readonly PavraChatSearchHit[];
    readonly files: readonly PavraLibraryFileEntry[];
    readonly failed: boolean;
    readonly hasMore: boolean;
    readonly nextCursor: string | null;
  }>({
    query: "",
    invalidationKey: memoryInvalidationKey,
    hits: [],
    files: [],
    failed: false,
    hasMore: false,
    nextCursor: null,
  });
  const [loadingMore, setLoadingMore] = useState(false);
  const reqSeqRef = useRef(0);
  const memoryInvalidationKeyRef = useRef(memoryInvalidationKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronously invalidate in-flight Quick Search RPCs when binding, Forget exclusionCount, or pause state changes.
  useLayoutEffect(() => {
    if (memoryInvalidationKeyRef.current !== memoryInvalidationKey) {
      memoryInvalidationKeyRef.current = memoryInvalidationKey;
      reqSeqRef.current += 1;
    }
  }, [memoryInvalidationKey]);

  const trimmed = query.trim();
  const lower = trimmed.toLowerCase();
  const matchingSpaces = trimmed
    ? session.workspace.spaces.filter((s) => s.title.toLowerCase().includes(lower)).slice(0, 6)
    : session.workspace.spaces.slice(0, 4);
  const matchingGoals = trimmed
    ? session.workspace.goals
        .filter(
          (g) => g.title.toLowerCase().includes(lower) || g.detail.toLowerCase().includes(lower),
        )
        .slice(0, 6)
    : session.workspace.goals.filter((g) => !g.completed).slice(0, 4);
  const matchingChats = trimmed
    ? session.workspace.chats.filter((c) => c.title.toLowerCase().includes(lower)).slice(0, 6)
    : session.workspace.chats.filter((c) => !c.archived).slice(0, 4);

  const runSearchQuery = useEffectEvent(
    (
      environmentId: typeof session.threadRef.environmentId,
      threadId: typeof session.threadRef.threadId,
      searchTerm: string,
      includeFiles: boolean,
      invalidationKey: string,
      seq: number,
    ) => {
      const chatsPromise = runMemory({
        environmentId,
        input: {
          action: "searchChats",
          threadId,
          query: searchTerm.slice(0, 200),
          limit: 15,
          includeArchived: true,
        },
      });
      const filesPromise = includeFiles
        ? runMemory({
            environmentId,
            input: {
              action: "listLibraryFiles",
              threadId,
              query: searchTerm.slice(0, 120),
              limit: 8,
            },
          })
        : Promise.resolve(null);
      void Promise.all([chatsPromise, filesPromise]).then(([chatOutcome, fileOutcome]) => {
        if (seq !== reqSeqRef.current || invalidationKey !== memoryInvalidationKeyRef.current) {
          return;
        }
        const matchedFiles =
          fileOutcome && fileOutcome._tag === "Success" && fileOutcome.value.kind === "libraryFiles"
            ? fileOutcome.value.entries
            : [];
        if (chatOutcome._tag === "Success") {
          const value = chatOutcome.value;
          if (value.kind === "chatSearch") {
            setSearchState({
              query: searchTerm,
              invalidationKey,
              hits: value.hits,
              files: matchedFiles,
              failed: false,
              hasMore: value.hasMore,
              nextCursor: value.nextCursor,
            });
            return;
          }
        }
        setSearchState({
          query: searchTerm,
          invalidationKey,
          hits: [],
          files: matchedFiles,
          failed: true,
          hasMore: false,
          nextCursor: null,
        });
      });
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounced remote cross-chat search RPC keyed by query and memory privacy epoch
  useEffect(() => {
    if (!canSearchChats || trimmed.length < 2) {
      reqSeqRef.current += 1;
      return;
    }
    const seq = ++reqSeqRef.current;
    const { environmentId, threadId } = session.threadRef;
    const timer = window.setTimeout(() => {
      runSearchQuery(environmentId, threadId, trimmed, isMainChat, memoryInvalidationKey, seq);
    }, 220);
    return () => window.clearTimeout(timer);
  }, [canSearchChats, isMainChat, memoryInvalidationKey, session.threadRef, trimmed]);

  const activeSearch =
    canSearchChats &&
    trimmed.length >= 2 &&
    searchState.query === trimmed &&
    searchState.invalidationKey === memoryInvalidationKey
      ? searchState
      : null;
  const hits = activeSearch?.hits ?? [];
  const matchingFiles = activeSearch?.files ?? [];
  const searchFailed = activeSearch?.failed ?? false;
  const hasMore = activeSearch?.hasMore ?? false;
  const nextCursor = activeSearch?.nextCursor ?? null;
  const loading =
    loadingMore ||
    (canSearchChats &&
      trimmed.length >= 2 &&
      (searchState.query !== trimmed || searchState.invalidationKey !== memoryInvalidationKey));

  const loadMore = async () => {
    if (!nextCursor || loading || !canSearchChats) return;
    const startSeq = reqSeqRef.current;
    const startKey = memoryInvalidationKeyRef.current;
    setLoadingMore(true);
    const outcome = await runMemory({
      environmentId: session.threadRef.environmentId,
      input: {
        action: "searchChats",
        threadId: session.threadRef.threadId,
        query: trimmed.slice(0, 200),
        limit: 15,
        includeArchived: true,
        cursor: nextCursor,
      },
    });
    setLoadingMore(false);
    if (reqSeqRef.current !== startSeq || memoryInvalidationKeyRef.current !== startKey) {
      return;
    }
    if (outcome._tag === "Success") {
      const value = outcome.value;
      if (value.kind === "chatSearch") {
        setSearchState((prev) =>
          prev.query === trimmed && prev.invalidationKey === startKey
            ? {
                ...prev,
                query: trimmed,
                invalidationKey: startKey,
                hits: [...prev.hits, ...value.hits],
                failed: false,
                hasMore: value.hasMore,
                nextCursor: value.nextCursor,
              }
            : prev,
        );
      }
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <span className="inline-flex items-center gap-2">
              <SearchIcon aria-hidden className="size-4 text-muted-foreground" />
              {pcopy.searchPavra}
            </span>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            <Input
              autoFocus
              type="search"
              maxLength={200}
              placeholder={pcopy.searchPavraPlaceholder}
              aria-label={pcopy.searchPavra}
              value={query}
              onChange={(e) => setQuery(e.currentTarget.value)}
            />

            {matchingSpaces.length > 0 && (
              <section className="flex flex-col gap-1">
                <h3 className="text-xs font-medium text-muted-foreground">{copy.spaces}</h3>
                {matchingSpaces.map((space) => (
                  <button
                    key={space.id}
                    type="button"
                    className="flex min-h-9 cursor-pointer items-center gap-2 rounded-lg px-2.5 text-start text-sm hover:bg-accent"
                    onClick={() => {
                      onClose();
                      session.openSpace(space.id);
                    }}
                  >
                    <FolderIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                    <span className="truncate">{space.title}</span>
                  </button>
                ))}
              </section>
            )}

            {matchingGoals.length > 0 && (
              <section className="flex flex-col gap-1">
                <h3 className="text-xs font-medium text-muted-foreground">{copy.goals}</h3>
                {matchingGoals.map((goal) => (
                  <button
                    key={goal.id}
                    type="button"
                    className="flex min-h-9 cursor-pointer items-center gap-2 rounded-lg px-2.5 text-start text-sm hover:bg-accent"
                    onClick={() => {
                      onClose();
                      if (session.openGoal) session.openGoal(goal.id);
                      else session.edit({ type: "goal", goal });
                    }}
                  >
                    <SquareCheckBigIcon
                      aria-hidden
                      className="size-4 shrink-0 text-muted-foreground"
                    />
                    <span className="min-w-0 flex-1 truncate">{goal.title}</span>
                    {goal.completed && (
                      <Badge size="sm" variant="secondary">
                        {copy.done}
                      </Badge>
                    )}
                  </button>
                ))}
              </section>
            )}

            {matchingChats.length > 0 && (
              <section className="flex flex-col gap-1">
                <h3 className="text-xs font-medium text-muted-foreground">{copy.sideChats}</h3>
                {matchingChats.map((chat) => (
                  <button
                    key={chat.threadId}
                    type="button"
                    className="flex min-h-9 cursor-pointer items-center gap-2 rounded-lg px-2.5 text-start text-sm hover:bg-accent"
                    onClick={() => {
                      onClose();
                      session.openChat(chat.threadId);
                    }}
                  >
                    <MessageCircleIcon
                      aria-hidden
                      className="size-4 shrink-0 text-muted-foreground"
                    />
                    <span className="min-w-0 flex-1 truncate">{chat.title}</span>
                    {chat.archived && (
                      <Badge size="sm" variant="outline">
                        {copy.archived}
                      </Badge>
                    )}
                  </button>
                ))}
              </section>
            )}

            {trimmed.length >= 2 && canSearchChats && matchingFiles.length > 0 && (
              <section className="flex flex-col gap-1">
                <h3 className="text-xs font-medium text-muted-foreground">{copy.library}</h3>
                {matchingFiles.map((entry) => (
                  <button
                    key={entry.path}
                    type="button"
                    className="flex min-h-9 cursor-pointer items-center gap-2 rounded-lg px-2.5 text-start text-sm hover:bg-accent"
                    onClick={() => {
                      onClose();
                      session.openLibrary?.(entry.path, entry.kind, entry.readOnly);
                    }}
                  >
                    {entry.kind === "directory" ? (
                      <FolderIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                    ) : (
                      <FileTextIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                    )}
                    <span className="min-w-0 flex-1 truncate">{entry.path}</span>
                  </button>
                ))}
              </section>
            )}

            {trimmed.length >= 2 && canSearchChats && (
              <section className="flex flex-col gap-1.5">
                <h3 className="text-xs font-medium text-muted-foreground">
                  {gt`Messages`}
                  {loading ? ` · ${gt`Searching…`}` : hits.length > 0 ? ` · ${hits.length}` : ""}
                </h3>
                {hits.map((hit) => (
                  <button
                    key={`${hit.threadId}:${hit.messageId}`}
                    type="button"
                    className="flex flex-col gap-1 rounded-xl border border-border/70 bg-card/60 px-3 py-2 text-start hover:bg-accent/50"
                    onClick={() => {
                      onClose();
                      session.openSource(
                        { kind: "message", threadId: hit.threadId, messageId: hit.messageId },
                        trimmed,
                      );
                    }}
                  >
                    <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                      <span className="truncate font-medium text-foreground/85">
                        {hit.threadTitle}
                      </span>
                      <TimelineRowTimestamp
                        alwaysVisible
                        createdAt={hit.updatedAt}
                        timestampFormat={timestampFormat}
                      />
                    </div>
                    <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground wrap-anywhere">
                      {hit.excerpt}
                    </p>
                  </button>
                ))}
                {!loading && searchFailed && (
                  <p role="alert" className="text-xs text-destructive">
                    {copy.loadError}
                  </p>
                )}
                {!loading && !searchFailed && hits.length === 0 && (
                  <p className="text-xs text-muted-foreground">{copy.emptySearch}</p>
                )}
                {hasMore && (
                  <Button
                    size="xs"
                    variant="ghost-muted"
                    disabled={loading}
                    onClick={() => void loadMore()}
                  >
                    {copy.more}
                  </Button>
                )}
              </section>
            )}
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
