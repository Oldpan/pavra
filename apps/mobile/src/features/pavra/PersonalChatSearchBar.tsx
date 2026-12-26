import { useAtomValue } from "@effect/atom-react";
import { assistantMessages } from "@t3tools/client-runtime/pavra/workspace";
import { NonNegativeInt } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useEnvironmentServerConfig } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { environmentThreadDetails } from "../../state/threads";
import {
  clearThreadMessageHighlight,
  highlightThreadMessage,
  requestThreadMessageJump,
} from "@t3tools/client-runtime/thread-message-jump";
import { resolveMobileChatSearchState, stepMobileSearchIndex } from "./personalChatSearch.logic";
import { usePersonalChatTheme } from "./PersonalChatTheme";

const idleSearchAtom = Atom.make(AsyncResult.initial<never, never>());

export function PersonalChatSearchBar({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const pcopy = pavraProactiveCopy(m);
  const copy = pavraWorkspaceCopy(m);
  const theme = usePersonalChatTheme();
  const serverConfig = useEnvironmentServerConfig(threadRef.environmentId);
  const serverSupportsFind = serverConfig?.threadFind === true;
  const rows = useAtomValue(environmentThreadDetails.visibleTurnItemsAtom(threadRef));
  const messages = assistantMessages(rows);
  const threadKey = scopedThreadKey(threadRef.environmentId, threadRef.threadId);

  const [query, setQuery] = useState("");
  const [requestedIndex, setRequestedIndex] = useState(0);
  const lastJumpedKeyRef = useRef<string | null>(null);

  const trimmed = query.trim();
  const serverFindAtom =
    serverSupportsFind && trimmed.length > 0
      ? orchestrationEnvironment.threadFind({
          environmentId: threadRef.environmentId,
          input: {
            threadId: threadRef.threadId,
            query: trimmed.slice(0, 200),
            index: NonNegativeInt.make(Math.max(0, requestedIndex)),
          },
        })
      : idleSearchAtom;
  const serverFindResult = useAtomValue(serverFindAtom);

  const searchState = resolveMobileChatSearchState({
    query,
    requestedIndex,
    serverSupported: serverSupportsFind,
    serverState:
      serverFindResult._tag === "Success"
        ? {
            _tag: "Success",
            waiting: serverFindResult.waiting,
            value: serverFindResult.value,
          }
        : serverFindResult._tag === "Failure"
          ? { _tag: "Failure" }
          : { _tag: "Initial" },
    localMessages: messages,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Jump and highlight when the resolved active match changes, and clear highlight whenever the match disappears.
  useEffect(() => {
    const targetId = searchState.activeMessageId;
    if (!trimmed || !targetId) {
      lastJumpedKeyRef.current = null;
      clearThreadMessageHighlight(threadKey);
      return;
    }
    const jumpKey = `${trimmed}:${searchState.activeIndex}:${targetId}`;
    if (lastJumpedKeyRef.current === jumpKey) return;
    lastJumpedKeyRef.current = jumpKey;
    requestThreadMessageJump(threadKey, targetId);
    highlightThreadMessage(threadKey, targetId);
  }, [searchState.activeIndex, searchState.activeMessageId, threadKey, trimmed]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Clear active search highlight when closing search or switching threads.
  useEffect(() => {
    return () => {
      clearThreadMessageHighlight(threadKey);
    };
  }, [threadKey]);

  const jumpDelta = (delta: number) => {
    if (searchState.totalMatches === 0) return;
    const nextIndex = stepMobileSearchIndex(
      searchState.activeIndex,
      delta,
      searchState.totalMatches,
    );
    setRequestedIndex(nextIndex);
    // Even with a single match (nextIndex === activeIndex), re-jump and pulse highlight.
    if (nextIndex === searchState.activeIndex && searchState.activeMessageId) {
      requestThreadMessageJump(threadKey, searchState.activeMessageId);
      highlightThreadMessage(threadKey, searchState.activeMessageId);
    }
  };

  const handleClose = () => {
    clearThreadMessageHighlight(threadKey);
    onClose();
  };

  const hasMatches = searchState.totalMatches > 0;

  return (
    <View
      className="gap-1.5 border-b px-3 py-2"
      style={{
        backgroundColor: theme.header,
        borderBottomColor: theme.controlBorder,
      }}
    >
      <View className="flex-row items-center gap-1">
        <View
          className="min-h-11 flex-1 flex-row items-center gap-2 rounded-full border px-3"
          style={{
            backgroundColor: theme.controlFill,
            borderColor: theme.controlBorder,
          }}
        >
          <SymbolView
            name="magnifyingglass"
            size={15}
            tintColorClassName="accent-foreground-muted"
          />
          <AppTextInput
            autoFocus
            maxLength={200}
            returnKeyType="search"
            accessibilityLabel={pcopy.searchChat}
            placeholder={pcopy.searchChatPlaceholder}
            value={query}
            onChangeText={(next) => {
              setQuery(next);
              setRequestedIndex(0);
              lastJumpedKeyRef.current = null;
              if (!next.trim()) clearThreadMessageHighlight(threadKey);
            }}
            onSubmitEditing={() => jumpDelta(1)}
            className="min-h-10 flex-1 text-sm text-foreground"
          />
          {trimmed.length > 0 ? (
            <Text className="text-xs text-foreground-muted tabular-nums">
              {hasMatches
                ? `${searchState.activeIndex + 1} / ${searchState.totalMatches}`
                : searchState.searching
                  ? gt`Searching…`
                  : pcopy.searchNoMatches}
            </Text>
          ) : null}
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={pcopy.previousMatch}
          accessibilityState={{ disabled: !hasMatches }}
          disabled={!hasMatches}
          hitSlop={4}
          onPress={() => jumpDelta(-1)}
          className="h-11 w-11 items-center justify-center rounded-full active:opacity-60"
          style={{ opacity: hasMatches ? 1 : 0.35 }}
        >
          <SymbolView name="chevron.up" size={16} tintColorClassName="accent-foreground" />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={pcopy.nextMatch}
          accessibilityState={{ disabled: !hasMatches }}
          disabled={!hasMatches}
          hitSlop={4}
          onPress={() => jumpDelta(1)}
          className="h-11 w-11 items-center justify-center rounded-full active:opacity-60"
          style={{ opacity: hasMatches ? 1 : 0.35 }}
        >
          <SymbolView name="chevron.down" size={16} tintColorClassName="accent-foreground" />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={copy.close}
          hitSlop={4}
          onPress={handleClose}
          className="h-11 w-11 items-center justify-center rounded-full active:opacity-60"
        >
          <SymbolView name="xmark" size={16} tintColorClassName="accent-foreground-secondary" />
        </Pressable>
      </View>
      {searchState.activeSnippet && searchState.activeMessageId ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            if (!searchState.activeMessageId) return;
            requestThreadMessageJump(threadKey, searchState.activeMessageId);
            highlightThreadMessage(threadKey, searchState.activeMessageId);
          }}
          className="px-2 py-0.5 active:opacity-70"
        >
          <Text numberOfLines={1} className="text-xs text-foreground-secondary">
            {searchState.activeSnippet}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
