import { useAtomValue } from "@effect/atom-react";
import { assistantMessages } from "@t3tools/client-runtime/pavra/workspace";
import { MessageId, type ScopedThreadRef } from "@t3tools/contracts";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { countThreadSearchOccurrences } from "@t3tools/shared/threadSearch";
import { useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { environmentThreadDetails } from "../../state/threads";
import { requestThreadMessageJump } from "../threads/threadMessageJump";
import { usePersonalChatTheme } from "./PersonalChatTheme";

interface SearchMatch {
  readonly messageId: MessageId;
  readonly snippet: string;
}

function buildSnippet(text: string, query: string): string {
  const clean = text.replace(/\s+/gu, " ").trim();
  const idx = clean.toLowerCase().indexOf(query.toLowerCase());
  if (idx < 0 || clean.length <= 120) return clean.slice(0, 120);
  const start = Math.max(0, idx - 32);
  const end = Math.min(clean.length, start + 120);
  return `${start > 0 ? "…" : ""}${clean.slice(start, end)}${end < clean.length ? "…" : ""}`;
}

export function PersonalChatSearchBar({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const pcopy = pavraProactiveCopy(m);
  const copy = pavraWorkspaceCopy(m);
  const theme = usePersonalChatTheme();
  const rows = useAtomValue(environmentThreadDetails.visibleTurnItemsAtom(threadRef));
  const messages = assistantMessages(rows);
  const threadKey = scopedThreadKey(threadRef.environmentId, threadRef.threadId);

  const [query, setQuery] = useState("");
  const [matchIndex, setMatchIndex] = useState(0);

  const trimmed = query.trim();
  const matches: SearchMatch[] = trimmed
    ? messages
        .filter((msg) => countThreadSearchOccurrences(msg.text, trimmed) > 0)
        .map((msg) => ({
          messageId: MessageId.make(msg.id),
          snippet: buildSnippet(msg.text, trimmed),
        }))
    : [];

  const boundedIndex = matches.length > 0 ? Math.min(matchIndex, matches.length - 1) : 0;
  const activeMatch = matches[boundedIndex] ?? null;

  const jumpTo = (nextIndex: number) => {
    if (matches.length === 0) return;
    const wrapped = (nextIndex + matches.length) % matches.length;
    setMatchIndex(wrapped);
    const target = matches[wrapped];
    if (target) {
      requestThreadMessageJump(threadKey, target.messageId);
    }
  };

  return (
    <View
      className="gap-1.5 border-b px-3 py-2"
      style={{
        backgroundColor: theme.header,
        borderBottomColor: theme.controlBorder,
      }}
    >
      <View className="flex-row items-center gap-2">
        <View
          className="min-h-10 flex-1 flex-row items-center gap-2 rounded-full border px-3"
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
            returnKeyType="search"
            accessibilityLabel={pcopy.searchChat}
            placeholder={pcopy.searchChatPlaceholder}
            value={query}
            onChangeText={(next) => {
              setQuery(next);
              setMatchIndex(0);
              const q = next.trim();
              if (!q) return;
              const first = messages.find((msg) => countThreadSearchOccurrences(msg.text, q) > 0);
              if (first) requestThreadMessageJump(threadKey, MessageId.make(first.id));
            }}
            onSubmitEditing={() => jumpTo(boundedIndex + 1)}
            className="min-h-9 flex-1 text-sm text-foreground"
          />
          {trimmed.length > 0 ? (
            <Text className="text-xs text-foreground-muted tabular-nums">
              {matches.length > 0
                ? `${boundedIndex + 1} / ${matches.length}`
                : pcopy.searchNoMatches}
            </Text>
          ) : null}
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={pcopy.previousMatch}
          disabled={matches.length < 2}
          onPress={() => jumpTo(boundedIndex - 1)}
          className="h-9 w-9 items-center justify-center rounded-full active:opacity-60"
          style={{ opacity: matches.length < 2 ? 0.35 : 1 }}
        >
          <SymbolView name="chevron.up" size={15} tintColorClassName="accent-foreground" />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={pcopy.nextMatch}
          disabled={matches.length < 2}
          onPress={() => jumpTo(boundedIndex + 1)}
          className="h-9 w-9 items-center justify-center rounded-full active:opacity-60"
          style={{ opacity: matches.length < 2 ? 0.35 : 1 }}
        >
          <SymbolView name="chevron.down" size={15} tintColorClassName="accent-foreground" />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={copy.close}
          onPress={onClose}
          className="h-9 w-9 items-center justify-center rounded-full active:opacity-60"
        >
          <SymbolView name="xmark" size={15} tintColorClassName="accent-foreground-secondary" />
        </Pressable>
      </View>
      {activeMatch ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => requestThreadMessageJump(threadKey, activeMatch.messageId)}
          className="px-2 py-0.5 active:opacity-70"
        >
          <Text numberOfLines={1} className="text-xs text-foreground-secondary">
            {activeMatch.snippet}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
