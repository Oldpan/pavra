import { useAtomValue } from "@effect/atom-react";
import type { AssistantSession } from "@t3tools/client-runtime/pavra/workspace";
import type { PavraChatSearchHit, PavraLibraryFileEntry } from "@t3tools/contracts/pavraMemory";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { Keyboard, Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import { useMessageTimeFormatter } from "../threads/useMessageTimeFormatter";
import { usePersonalChatTheme } from "./PersonalChatTheme";

export function AssistantQuickSearchSheet({
  session,
  onClose,
}: {
  readonly session: AssistantSession;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const pcopy = pavraProactiveCopy(m);
  const theme = usePersonalChatTheme();
  const format = useMessageTimeFormatter();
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
  // Gate Muse-only searchChats/listLibraryFiles RPCs strictly on session.museSupported === true.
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Debounced remote cross-chat search RPC keyed by query and memory privacy epoch.
  useEffect(() => {
    if (!canSearchChats || trimmed.length < 2) {
      reqSeqRef.current += 1;
      return;
    }
    const seq = ++reqSeqRef.current;
    const { environmentId, threadId } = session.threadRef;
    const timer = setTimeout(() => {
      runSearchQuery(environmentId, threadId, trimmed, isMainChat, memoryInvalidationKey, seq);
    }, 220);
    return () => clearTimeout(timer);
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
    <Sheet title={pcopy.searchPavra} onClose={onClose} androidInitiallyExpanded>
      <SheetScrollView
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        contentContainerStyle={{
          paddingHorizontal: 18,
          paddingTop: 14,
          paddingBottom: 28,
          gap: 16,
        }}
      >
        <View
          className="min-h-12 flex-row items-center gap-2 rounded-full border px-3.5"
          style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
        >
          <SymbolView
            name="magnifyingglass"
            size={16}
            tintColorClassName="accent-foreground-muted"
          />
          <AppTextInput
            autoFocus
            maxLength={200}
            returnKeyType="search"
            accessibilityLabel={pcopy.searchPavra}
            placeholder={pcopy.searchPavraPlaceholder}
            value={query}
            onChangeText={setQuery}
            className="min-h-11 flex-1 border-0 bg-transparent text-sm text-foreground"
          />
          {query.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={copy.close}
              hitSlop={6}
              onPress={() => setQuery("")}
              className="h-8 w-8 items-center justify-center rounded-full active:opacity-60"
            >
              <SymbolView name="xmark" size={14} tintColorClassName="accent-foreground-muted" />
            </Pressable>
          ) : null}
        </View>

        {matchingSpaces.length > 0 ? (
          <View className="gap-1">
            <Text className="font-t3-semibold text-xs text-foreground-muted">{copy.spaces}</Text>
            {matchingSpaces.map((space) => (
              <Pressable
                key={space.id}
                accessibilityRole="button"
                className="min-h-11 flex-row items-center gap-2.5 rounded-xl px-2.5 py-2 active:opacity-70"
                onPress={() => {
                  Keyboard.dismiss();
                  onClose();
                  session.openSpace(space.id);
                }}
              >
                <SymbolView name="folder" size={18} tintColorClassName="accent-foreground-muted" />
                <Text numberOfLines={1} className="min-w-0 flex-1 text-sm text-foreground">
                  {space.title}
                </Text>
                <SymbolView
                  name="chevron.right"
                  size={12}
                  tintColorClassName="accent-foreground-muted"
                />
              </Pressable>
            ))}
          </View>
        ) : null}

        {matchingGoals.length > 0 ? (
          <View className="gap-1">
            <Text className="font-t3-semibold text-xs text-foreground-muted">{copy.goals}</Text>
            {matchingGoals.map((goal) => (
              <Pressable
                key={goal.id}
                accessibilityRole="button"
                className="min-h-11 flex-row items-center gap-2.5 rounded-xl px-2.5 py-2 active:opacity-70"
                onPress={() => {
                  Keyboard.dismiss();
                  onClose();
                  if (session.openGoal) session.openGoal(goal.id);
                  else session.edit({ type: "goal", goal });
                }}
              >
                <SymbolView
                  name={goal.completed ? "checkmark.circle.fill" : "checkmark.circle"}
                  size={18}
                  tintColorClassName="accent-foreground-muted"
                />
                <Text numberOfLines={1} className="min-w-0 flex-1 text-sm text-foreground">
                  {goal.title}
                </Text>
                {goal.completed ? (
                  <View className="rounded-full bg-subtle px-2 py-0.5">
                    <Text className="text-2xs text-foreground-muted">{copy.done}</Text>
                  </View>
                ) : null}
              </Pressable>
            ))}
          </View>
        ) : null}

        {matchingChats.length > 0 ? (
          <View className="gap-1">
            <Text className="font-t3-semibold text-xs text-foreground-muted">{copy.sideChats}</Text>
            {matchingChats.map((chat) => (
              <Pressable
                key={chat.threadId}
                accessibilityRole="button"
                className="min-h-11 flex-row items-center gap-2.5 rounded-xl px-2.5 py-2 active:opacity-70"
                onPress={() => {
                  Keyboard.dismiss();
                  onClose();
                  session.openChat(chat.threadId);
                }}
              >
                <SymbolView
                  name="bubble.left"
                  size={18}
                  tintColorClassName="accent-foreground-muted"
                />
                <Text numberOfLines={1} className="min-w-0 flex-1 text-sm text-foreground">
                  {chat.title}
                </Text>
                {chat.archived ? (
                  <View className="rounded-full bg-subtle px-2 py-0.5">
                    <Text className="text-2xs text-foreground-muted">{copy.archived}</Text>
                  </View>
                ) : null}
              </Pressable>
            ))}
          </View>
        ) : null}

        {trimmed.length >= 2 && canSearchChats && matchingFiles.length > 0 ? (
          <View className="gap-1">
            <Text className="font-t3-semibold text-xs text-foreground-muted">{copy.library}</Text>
            {matchingFiles.map((entry) => (
              <Pressable
                key={entry.path}
                accessibilityRole="button"
                className="min-h-11 flex-row items-center gap-2.5 rounded-xl px-2.5 py-2 active:opacity-70"
                onPress={() => {
                  Keyboard.dismiss();
                  onClose();
                  session.openLibrary?.(entry.path, entry.kind, entry.readOnly);
                }}
              >
                <SymbolView
                  name={entry.kind === "directory" ? "folder" : "doc.text"}
                  size={18}
                  tintColorClassName="accent-foreground-muted"
                />
                <Text numberOfLines={1} className="min-w-0 flex-1 text-sm text-foreground">
                  {entry.path}
                </Text>
              </Pressable>
            ))}
          </View>
        ) : null}

        {trimmed.length >= 2 && canSearchChats ? (
          <View className="gap-2">
            <Text className="font-t3-semibold text-xs text-foreground-muted">
              {gt`Messages`}
              {loading ? ` · ${gt`Searching…`}` : hits.length > 0 ? ` · ${hits.length}` : ""}
            </Text>
            {hits.map((hit) => (
              <Pressable
                key={`${hit.threadId}:${hit.messageId}`}
                accessibilityRole="button"
                className="gap-1 rounded-2xl border px-3.5 py-2.5 active:opacity-70"
                style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
                onPress={() => {
                  Keyboard.dismiss();
                  onClose();
                  session.openSource(
                    { kind: "message", threadId: hit.threadId, messageId: hit.messageId },
                    trimmed,
                  );
                }}
              >
                <View className="flex-row items-center justify-between gap-2">
                  <Text
                    numberOfLines={1}
                    className="min-w-0 flex-1 font-t3-medium text-xs text-foreground"
                  >
                    {hit.threadTitle}
                  </Text>
                  <Text className="text-2xs text-foreground-muted tabular-nums">
                    {format(hit.updatedAt)}
                  </Text>
                </View>
                <Text
                  numberOfLines={2}
                  className="text-xs leading-relaxed text-foreground-secondary"
                >
                  {hit.excerpt}
                </Text>
              </Pressable>
            ))}
            {!loading && searchFailed ? (
              <Text accessibilityRole="alert" className="py-2 text-xs text-destructive">
                {copy.loadError}
              </Text>
            ) : null}
            {!loading && !searchFailed && hits.length === 0 ? (
              <Text className="py-2 text-xs text-foreground-muted">{copy.emptySearch}</Text>
            ) : null}
            {hasMore ? (
              <Button
                size="compact"
                tone="text"
                disabled={loading}
                label={copy.more}
                onPress={() => void loadMore()}
              />
            ) : null}
          </View>
        ) : null}
      </SheetScrollView>
    </Sheet>
  );
}
