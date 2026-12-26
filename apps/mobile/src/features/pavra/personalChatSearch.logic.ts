import type { AssistantTab } from "@t3tools/client-runtime/pavra/workspace";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2SearchThreadResult } from "@t3tools/contracts/orchestrationV2";
import { countThreadSearchOccurrences } from "@t3tools/shared/threadSearch";

export interface LocalSearchMessage {
  readonly id: string;
  readonly text: string;
}

export interface MobileSearchServerState {
  readonly _tag: "Initial" | "Success" | "Failure";
  readonly waiting?: boolean;
  readonly value?: OrchestrationV2SearchThreadResult;
}

export interface MobileChatSearchState {
  readonly query: string;
  readonly totalMatches: number;
  readonly activeIndex: number;
  readonly activeMessageId: MessageId | null;
  readonly activeSnippet: string | null;
  readonly searching: boolean;
  readonly source: "idle" | "server" | "local";
}

export function buildSearchSnippet(text: string, query: string): string {
  const clean = text.replace(/\s+/gu, " ").trim();
  const idx = clean.toLowerCase().indexOf(query.toLowerCase());
  if (idx < 0 || clean.length <= 120) return clean.slice(0, 120);
  const start = Math.max(0, idx - 32);
  const end = Math.min(clean.length, start + 120);
  return `${start > 0 ? "…" : ""}${clean.slice(start, end)}${end < clean.length ? "…" : ""}`;
}

export function stepMobileSearchIndex(
  currentIndex: number,
  delta: number,
  totalMatches: number,
): number {
  if (totalMatches <= 0) return 0;
  return (((currentIndex + delta) % totalMatches) + totalMatches) % totalMatches;
}

export function resolveMobileChatSearchState(input: {
  readonly query: string;
  readonly requestedIndex: number;
  readonly serverSupported: boolean;
  readonly serverState: MobileSearchServerState;
  readonly localMessages: readonly LocalSearchMessage[];
}): MobileChatSearchState {
  const trimmed = input.query.trim();
  if (!trimmed) {
    return {
      query: "",
      totalMatches: 0,
      activeIndex: 0,
      activeMessageId: null,
      activeSnippet: null,
      searching: false,
      source: "idle",
    };
  }

  const localById = new Map(input.localMessages.map((msg) => [msg.id, msg.text]));
  const localMatches = input.localMessages
    .filter((msg) => countThreadSearchOccurrences(msg.text, trimmed) > 0)
    .map((msg) => ({
      messageId: MessageId.make(msg.id),
      snippet: buildSearchSnippet(msg.text, trimmed),
    }));

  if (input.serverSupported && input.serverState._tag === "Success" && input.serverState.value) {
    const result = input.serverState.value;
    const totalMatches = result.totalMatches;
    const activeIndex = totalMatches > 0 ? Math.min(result.activeIndex, totalMatches - 1) : 0;
    const entryId = result.match?.entryId ?? null;
    const activeMessageId = entryId ? MessageId.make(entryId) : null;
    const loadedText = entryId ? localById.get(entryId) : undefined;
    return {
      query: trimmed,
      totalMatches,
      activeIndex,
      activeMessageId,
      activeSnippet: loadedText ? buildSearchSnippet(loadedText, trimmed) : null,
      searching: result.complete === false || input.serverState.waiting === true,
      source: "server",
    };
  }

  // While full-history server search is loading, never falsely report "No matches"
  // just because older messages have not been paged into memory yet.
  const waitingForServer = input.serverSupported && input.serverState._tag === "Initial";
  const boundedLocalIndex =
    localMatches.length > 0 ? Math.min(input.requestedIndex, localMatches.length - 1) : 0;
  const activeLocal = localMatches[boundedLocalIndex] ?? null;

  return {
    query: trimmed,
    totalMatches: localMatches.length,
    activeIndex: boundedLocalIndex,
    activeMessageId: activeLocal?.messageId ?? null,
    activeSnippet: activeLocal?.snippet ?? null,
    searching: waitingForServer,
    source: "local",
  };
}

export function shouldShowMobileHeaderSearch(tab: AssistantTab, hasHandler: boolean): boolean {
  return tab === "chat" && hasHandler;
}

export function resolveMobileHeaderLayout(input: {
  readonly showSearchButton: boolean;
  readonly slotSize: number;
  readonly circleSize: number;
}): {
  readonly leftWidth: number;
  readonly rightWidth: number;
  readonly showSearchInMenu: boolean;
} {
  // Keep left and right slot widths strictly symmetric so the centered frog avatar
  // never shifts off-center on narrow (e.g. 360dp) phones.
  const sideWidth = input.showSearchButton ? input.slotSize + input.circleSize + 4 : input.slotSize;
  return {
    leftWidth: sideWidth,
    rightWidth: sideWidth,
    showSearchInMenu: !input.showSearchButton,
  };
}
