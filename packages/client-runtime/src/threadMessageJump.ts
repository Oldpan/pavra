// oxlint-disable effecttsgo/global-date -- Clients call this from React handlers and store snapshots, outside an Effect runtime.
import type { MessageId } from "@t3tools/contracts/baseSchemas";

import {
  messageFoldRunId,
  threadFeedEntryMatchesSource,
  type ThreadFeedEntry,
  type ThreadFeedLatestRun,
} from "./work-log/threadFeed.ts";

// A palette message result opens its thread at that message. The thread
// screen reads the request while it shows that thread, and finishes it once
// the feed is there or the message cannot be found. A request whose thread
// never showed lapses, so a later plain open does not jump, as on web.
const PENDING_JUMP_MS = 30_000;
let pending: {
  readonly threadKey: string;
  readonly messageId: MessageId;
  readonly at: number;
} | null = null;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function requestThreadMessageJump(threadKey: string, messageId: MessageId): void {
  pending = { threadKey, messageId, at: Date.now() };
  notify();
}

/** The message this thread should open at, if a palette pick asked for one. */
export function pendingThreadMessageJump(threadKey: string): MessageId | null {
  return pending?.threadKey === threadKey && Date.now() - pending.at < PENDING_JUMP_MS
    ? pending.messageId
    : null;
}

export function finishThreadMessageJump(threadKey: string): void {
  if (pending?.threadKey !== threadKey) return;
  pending = null;
  notify();
}

export function subscribeThreadMessageJump(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// Temporary visual highlight pulse for jumped / searched messages so users
// can immediately spot the active match in the thread feed.
const DEFAULT_HIGHLIGHT_MS = 2_400;
let activeHighlight: {
  readonly threadKey: string;
  readonly messageId: MessageId;
  readonly expiresAt: number;
} | null = null;
let highlightTimer: ReturnType<typeof setTimeout> | null = null;
const highlightListeners = new Set<() => void>();

function notifyHighlight() {
  for (const listener of highlightListeners) listener();
}

export function highlightThreadMessage(
  threadKey: string,
  messageId: MessageId,
  durationMs = DEFAULT_HIGHLIGHT_MS,
): void {
  if (highlightTimer !== null) {
    clearTimeout(highlightTimer);
    highlightTimer = null;
  }
  activeHighlight = { threadKey, messageId, expiresAt: Date.now() + durationMs };
  notifyHighlight();
  if (durationMs > 0) {
    // oxlint-disable-next-line effecttsgo/global-timers -- UI highlight timeout for thread search jump
    highlightTimer = setTimeout(() => {
      if (activeHighlight?.threadKey === threadKey && activeHighlight.messageId === messageId) {
        activeHighlight = null;
        highlightTimer = null;
        notifyHighlight();
      }
    }, durationMs);
  }
}

export function clearThreadMessageHighlight(threadKey?: string): void {
  if (!activeHighlight) return;
  if (threadKey !== undefined && activeHighlight.threadKey !== threadKey) return;
  if (highlightTimer !== null) {
    clearTimeout(highlightTimer);
    highlightTimer = null;
  }
  activeHighlight = null;
  notifyHighlight();
}

export function highlightedThreadMessage(threadKey: string): MessageId | null {
  if (!activeHighlight || activeHighlight.threadKey !== threadKey) return null;
  if (Date.now() >= activeHighlight.expiresAt) return null;
  return activeHighlight.messageId;
}

export function subscribeThreadMessageHighlight(listener: () => void): () => void {
  highlightListeners.add(listener);
  return () => {
    highlightListeners.delete(listener);
  };
}

/** What a timeline does next to show the message or tool item a jump names. */
export function threadMessageJumpStep(input: {
  readonly sourceId: string;
  readonly feed: ReadonlyArray<ThreadFeedEntry>;
  readonly presented: ReadonlyArray<ThreadFeedEntry>;
  readonly latestRun: ThreadFeedLatestRun | null;
}) {
  const { sourceId, feed, presented, latestRun } = input;
  const entry = presented.find((row) => threadFeedEntryMatchesSource(row, sourceId));
  if (entry) return { _tag: "show", entry } as const;
  if (!feed.some((row) => threadFeedEntryMatchesSource(row, sourceId))) {
    return { _tag: "load" } as const;
  }
  const runId = messageFoldRunId(feed, sourceId, presented, latestRun);
  const fold = presented.find(
    (row): row is Extract<ThreadFeedEntry, { type: "run-fold" }> =>
      row.type === "run-fold" && row.runId === runId && !row.expanded,
  );
  return fold ? ({ _tag: "unfold", fold } as const) : ({ _tag: "hidden" } as const);
}
