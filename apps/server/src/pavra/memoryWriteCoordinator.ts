// oxlint-disable effecttsgo/node-builtin-import -- Shared process-wide per-binding FIFO mutexes for memory and task handoff sidecar mutations.
// Strict acyclic lock rank order (caller rank MUST be < callee rank):
// 1a (Memory/Heartbeat/GoalBookkeeping/journalSchedule) -> 1b (Proactive) -> 2 (Journal.pageSerial)
// -> 3 (Assistant.serial) -> 4 (memoryLock -> revocationWrite) -> 5 (Journal.serial)
// -> 6a (proactiveEditions / TaskEngine.serial) -> 6b (remaining per-binding leaf locks).
import * as NodeAsyncHooks from "node:async_hooks";
import * as NodePath from "node:path";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";

function createKeyedMutex() {
  const tails = new Map<string, Promise<void>>();
  const heldStorage = new NodeAsyncHooks.AsyncLocalStorage<ReadonlySet<string>>();

  const isHeld = (key: string): boolean => heldStorage.getStore()?.has(key) === true;

  const withLock = async function withLock<A>(key: string, fn: () => Promise<A>): Promise<A> {
    const held = heldStorage.getStore();
    if (held?.has(key)) {
      return fn();
    }

    const previous = tails.get(key);
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous ? previous.then(() => current) : current;
    tails.set(key, tail);

    if (previous) {
      await previous;
    }
    const nextHeld = new Set(held ?? []);
    nextHeld.add(key);
    try {
      return await heldStorage.run(nextHeld, fn);
    } finally {
      release();
      if (tails.get(key) === tail) {
        tails.delete(key);
      }
    }
  };

  return { withLock, isHeld };
}

const memoryLock = createKeyedMutex();
const handoffLock = createKeyedMutex();
const hubLock = createKeyedMutex();
const chatHubLock = createKeyedMutex();
const backgroundBudgetLock = createKeyedMutex();
const heartbeatLock = createKeyedMutex();
const proactiveOutreachLock = createKeyedMutex();
const proactiveEditionsLock = createKeyedMutex();
const routineReportLock = createKeyedMutex();
const ideaExecutionsLock = createKeyedMutex();
const goalBookkeepingLock = createKeyedMutex();
const feedTasteLock = createKeyedMutex();
const spaceAppsLock = createKeyedMutex();
const spaceStateLock = createKeyedMutex();
const spaceProposalsLock = createKeyedMutex();

const goalBookkeepingChangeListeners = new Map<string, Set<() => void>>();
const feedTasteChangeListeners = new Map<string, Set<() => void>>();
const spaceAppsChangeListeners = new Map<string, Set<() => void>>();
const spaceStateChangeListeners = new Map<string, Set<() => void>>();
const spaceProposalsChangeListeners = new Map<string, Set<() => void>>();
type SideChatRetiredListener = (bindingId: string, threadId: ThreadId) => void;
const sideChatRetiredListeners = new Map<string, Set<SideChatRetiredListener>>();

function subscribeStateDirListeners(
  registry: Map<string, Set<() => void>>,
  stateDir: string,
  listener: () => void,
): () => void {
  const key = NodePath.resolve(stateDir);
  let set = registry.get(key);
  if (!set) {
    set = new Set();
    registry.set(key, set);
  }
  set.add(listener);
  return () => {
    const current = registry.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0 && registry.get(key) === current) {
      registry.delete(key);
    }
  };
}

function emitStateDirListeners(registry: Map<string, Set<() => void>>, stateDir: string): void {
  const set = registry.get(NodePath.resolve(stateDir));
  if (!set || set.size === 0) return;
  for (const listener of Array.from(set)) {
    try {
      listener();
    } catch {
      // Never let one listener failure block other subscribers.
    }
  }
}

const revocationGenerations = new Map<string, number>();
const activeRevocationWrites = new Map<string, Set<Promise<void>>>();
const heldRevocationStorage = new NodeAsyncHooks.AsyncLocalStorage<ReadonlySet<Promise<void>>>();

function bindingKey(stateDir: string, bindingId: string): string {
  return `${NodePath.resolve(stateDir)}::${bindingId}`;
}

function stateDirKey(stateDir: string): string {
  return `${NodePath.resolve(stateDir)}::*`;
}

function bumpKeyGeneration(key: string): number {
  const next = (revocationGenerations.get(key) ?? 0) + 1;
  revocationGenerations.set(key, next);
  return next;
}

async function runTrackedRevocation<A>(key: string, fn: () => Promise<A>): Promise<A> {
  bumpKeyGeneration(key);
  let resolveDone!: () => void;
  const donePromise = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  let set = activeRevocationWrites.get(key);
  if (!set) {
    set = new Set();
    activeRevocationWrites.set(key, set);
  }
  set.add(donePromise);
  const nextHeld = new Set(heldRevocationStorage.getStore() ?? []);
  nextHeld.add(donePromise);
  try {
    return await heldRevocationStorage.run(nextHeld, fn);
  } finally {
    bumpKeyGeneration(key);
    set.delete(donePromise);
    if (set.size === 0 && activeRevocationWrites.get(key) === set) {
      activeRevocationWrites.delete(key);
    }
    resolveDone();
  }
}

/**
 * Shared per-binding write lock used by ALL memory writers:
 * legacy PavraAssistant memory save, PavraMemoryService commands, Dreaming, Forget,
 * and retrieval config/health updates. Re-entrant within the same async execution context.
 */
export function withBindingMemoryLock<A>(
  stateDir: string,
  bindingId: string,
  fn: () => Promise<A>,
): Promise<A> {
  return memoryLock.withLock(bindingKey(stateDir, bindingId), fn);
}

/**
 * Coordinates revocation/policy writers (retrieval config, workspace archive/delete, chat pins,
 * manifest pause, Forget/exclusions) with outbound retrieval authorization. Must be nested
 * INSIDE `withBindingMemoryLock` whenever a writer also acquires the memory lock.
 */
export function withBindingRevocationWrite<A>(
  stateDir: string,
  bindingId: string,
  fn: () => Promise<A>,
): Promise<A> {
  return runTrackedRevocation(bindingKey(stateDir, bindingId), fn);
}

/** Coordinates stateDir-wide binding replacements with all binding retrieval authorizations. */
export function withStateDirRevocationWrite<A>(stateDir: string, fn: () => Promise<A>): Promise<A> {
  return runTrackedRevocation(stateDirKey(stateDir), fn);
}

export function getBindingRevocationGeneration(stateDir: string, bindingId: string): number {
  return (
    (revocationGenerations.get(bindingKey(stateDir, bindingId)) ?? 0) +
    (revocationGenerations.get(stateDirKey(stateDir)) ?? 0)
  );
}

export function hasInFlightBindingRevocation(stateDir: string, bindingId: string): boolean {
  const held = heldRevocationStorage.getStore();
  for (const key of [bindingKey(stateDir, bindingId), stateDirKey(stateDir)]) {
    const set = activeRevocationWrites.get(key);
    if (!set) continue;
    for (const promise of set) {
      if (!held?.has(promise)) return true;
    }
  }
  return false;
}

/**
 * Awaits active revocation writes outside the caller's own async context before taking an
 * authorization snapshot. Skips waiting if the caller already holds `withBindingMemoryLock` to
 * preserve a strictly acyclic wait graph.
 */
export async function waitForBindingRevocations(
  stateDir: string,
  bindingId: string,
): Promise<void> {
  const bKey = bindingKey(stateDir, bindingId);
  if (memoryLock.isHeld(bKey)) return;
  const sKey = stateDirKey(stateDir);
  const held = heldRevocationStorage.getStore();
  for (let round = 0; round < 8; round += 1) {
    const pending: Promise<void>[] = [];
    for (const key of [bKey, sKey]) {
      const set = activeRevocationWrites.get(key);
      if (!set) continue;
      for (const promise of set) {
        if (!held?.has(promise)) pending.push(promise);
      }
    }
    if (pending.length === 0) return;
    await Promise.allSettled(pending);
  }
}

/**
 * Shared per-binding write lock used by BOTH PavraTaskEngine and PavraAssistant
 * for task-prefs/<bindingId>.json mutations (default mode, per-task mode, batch queue).
 */
export function withBindingHandoffLock<A>(
  stateDir: string,
  bindingId: string,
  fn: () => Promise<A>,
): Promise<A> {
  return handoffLock.withLock(bindingKey(stateDir, bindingId), fn);
}

/**
 * Shared per-binding write lock for task-hub/<bindingId>.json mutations (idempotent main-chat
 * hub briefings for side-chat tasks).
 */
export function withBindingHubLock<A>(
  stateDir: string,
  bindingId: string,
  fn: () => Promise<A>,
): Promise<A> {
  return hubLock.withLock(bindingKey(stateDir, bindingId), fn);
}

/**
 * Shared per-binding write lock for chat-hub/<bindingId>.json mutations (Main Chat side-chat
 * reports, idle summary handoffs, and idempotency records).
 */
export function withBindingChatHubLock<A>(
  stateDir: string,
  bindingId: string,
  fn: () => Promise<A>,
): Promise<A> {
  return chatHubLock.withLock(bindingKey(stateDir, bindingId), fn);
}

/**
 * Shared per-binding FIFO write lock for background-budget/<bindingId>.json mutations across
 * concurrent objectives and runner fibers.
 */
export function withBindingBackgroundBudgetLock<A>(
  stateDir: string,
  bindingId: string,
  fn: () => Promise<A>,
): Promise<A> {
  return backgroundBudgetLock.withLock(bindingKey(stateDir, bindingId), fn);
}

/**
 * Shared per-binding FIFO write lock for heartbeat/<bindingId>.json mutations across
 * PavraHeartbeatService, PavraProactiveService, PavraJournalService, PavraAssistant, and memoryForget.
 */
export function withBindingHeartbeatLock<A>(
  stateDir: string,
  bindingId: string,
  fn: () => Promise<A>,
): Promise<A> {
  return heartbeatLock.withLock(bindingKey(stateDir, bindingId), fn);
}

/**
 * Shared per-binding FIFO write lock for proactive-outreach/<bindingId>.json mutations across
 * PavraProactiveService, PavraJournalService, PavraAssistant, and memoryForget.
 */
export function withBindingProactiveOutreachLock<A>(
  stateDir: string,
  bindingId: string,
  fn: () => Promise<A>,
): Promise<A> {
  return proactiveOutreachLock.withLock(bindingKey(stateDir, bindingId), fn);
}

/**
 * Shared per-binding FIFO write lock for proactive-editions*.json and pending marker mutations
 * across PavraProactiveService, PavraJournalService, journalSchedule, memoryForget, and cleanup.
 */
export function withBindingProactiveEditionsLock<A>(
  stateDir: string,
  bindingId: string,
  fn: () => Promise<A>,
): Promise<A> {
  return proactiveEditionsLock.withLock(bindingKey(stateDir, bindingId), fn);
}

/**
 * Shared per-binding FIFO write lock for routines/<bindingId>.report-mode.json mutations across
 * PavraRoutines, PavraTaskEngine, PavraAssistant, PavraHeartbeatService, and PavraProactiveService.
 */
export function withBindingRoutineReportLock<A>(
  stateDir: string,
  bindingId: string,
  fn: () => Promise<A>,
): Promise<A> {
  return routineReportLock.withLock(bindingKey(stateDir, bindingId), fn);
}

/**
 * Shared per-binding FIFO write lock for idea-executions/<bindingId>.json mutations across
 * PavraJournalService, journalSchedule, idea discovery, and memoryForget.
 */
export function withBindingIdeaExecutionsLock<A>(
  stateDir: string,
  bindingId: string,
  fn: () => Promise<A>,
): Promise<A> {
  return ideaExecutionsLock.withLock(bindingKey(stateDir, bindingId), fn);
}

/**
 * Shared per-binding FIFO write lock for goal-bookkeeping/<bindingId>.json mutations across
 * PavraGoalBookkeepingService, PavraAssistant, and memoryForget.
 */
export function withBindingGoalBookkeepingLock<A>(
  stateDir: string,
  bindingId: string,
  fn: () => Promise<A>,
): Promise<A> {
  return goalBookkeepingLock.withLock(bindingKey(stateDir, bindingId), fn);
}

/**
 * Shared per-binding FIFO write lock for feed-taste-*.json mutations across
 * PavraJournalService, journalSchedule, proactiveEditions, and memoryForget.
 */
export function withBindingFeedTasteLock<A>(
  stateDir: string,
  bindingId: string,
  fn: () => Promise<A>,
): Promise<A> {
  return feedTasteLock.withLock(bindingKey(stateDir, bindingId), fn);
}

export function onGoalBookkeepingStoreChanged(stateDir: string, listener: () => void): () => void {
  return subscribeStateDirListeners(goalBookkeepingChangeListeners, stateDir, listener);
}

export function emitGoalBookkeepingStoreChanged(stateDir: string): void {
  emitStateDirListeners(goalBookkeepingChangeListeners, stateDir);
}

export function onFeedTasteStoreChanged(stateDir: string, listener: () => void): () => void {
  return subscribeStateDirListeners(feedTasteChangeListeners, stateDir, listener);
}

export function emitFeedTasteStoreChanged(stateDir: string): void {
  emitStateDirListeners(feedTasteChangeListeners, stateDir);
}

/**
 * Shared per-binding FIFO write lock for space-apps/<bindingId>.json mutations across
 * PavraSpaceService, PavraJournalService, PavraAssistant, and memoryForget.
 */
export function withBindingSpaceAppsLock<A>(
  stateDir: string,
  bindingId: string,
  fn: () => Promise<A>,
): Promise<A> {
  return spaceAppsLock.withLock(bindingKey(stateDir, bindingId), fn);
}

/**
 * Shared per-binding FIFO write lock for space-state/<bindingId>/<spaceId>.json mutations across
 * PavraSpaceService, PavraAssistant, and memoryForget.
 */
export function withBindingSpaceStateLock<A>(
  stateDir: string,
  bindingId: string,
  fn: () => Promise<A>,
): Promise<A> {
  return spaceStateLock.withLock(bindingKey(stateDir, bindingId), fn);
}

/**
 * Shared per-binding FIFO write lock for space-proposals/<bindingId>.json mutations across
 * PavraSpaceService, PavraAssistant, and memoryForget.
 */
export function withBindingSpaceProposalsLock<A>(
  stateDir: string,
  bindingId: string,
  fn: () => Promise<A>,
): Promise<A> {
  return spaceProposalsLock.withLock(bindingKey(stateDir, bindingId), fn);
}

export function onSpaceAppsStoreChanged(stateDir: string, listener: () => void): () => void {
  return subscribeStateDirListeners(spaceAppsChangeListeners, stateDir, listener);
}

export function emitSpaceAppsStoreChanged(stateDir: string): void {
  emitStateDirListeners(spaceAppsChangeListeners, stateDir);
}

export function onSpaceStateStoreChanged(stateDir: string, listener: () => void): () => void {
  return subscribeStateDirListeners(spaceStateChangeListeners, stateDir, listener);
}

export function emitSpaceStateStoreChanged(stateDir: string): void {
  emitStateDirListeners(spaceStateChangeListeners, stateDir);
}

export function onSpaceProposalsStoreChanged(stateDir: string, listener: () => void): () => void {
  return subscribeStateDirListeners(spaceProposalsChangeListeners, stateDir, listener);
}

export function emitSpaceProposalsStoreChanged(stateDir: string): void {
  emitStateDirListeners(spaceProposalsChangeListeners, stateDir);
}

/**
 * Registers a scoped listener notified immediately when a side chat is archived or deleted,
 * allowing PavraMemoryService to abort any in-flight side-chat Dreaming / reflective LLM call
 * without introducing a circular Effect layer dependency with PavraAssistant.
 */
export function onSideChatRetired(stateDir: string, listener: SideChatRetiredListener): () => void {
  const key = NodePath.resolve(stateDir);
  let set = sideChatRetiredListeners.get(key);
  if (!set) {
    set = new Set();
    sideChatRetiredListeners.set(key, set);
  }
  set.add(listener);
  return () => {
    const current = sideChatRetiredListeners.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0 && sideChatRetiredListeners.get(key) === current) {
      sideChatRetiredListeners.delete(key);
    }
  };
}

export function emitSideChatRetired(stateDir: string, bindingId: string, threadId: ThreadId): void {
  const set = sideChatRetiredListeners.get(NodePath.resolve(stateDir));
  if (!set || set.size === 0) return;
  for (const listener of Array.from(set)) {
    try {
      listener(bindingId, threadId);
    } catch {
      // Never let one cancellation listener block archival/deletion cleanup.
    }
  }
}
