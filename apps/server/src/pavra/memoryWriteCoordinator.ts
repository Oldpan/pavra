// oxlint-disable effecttsgo/node-builtin-import -- Shared process-wide per-binding FIFO mutexes for memory and task handoff sidecar mutations.
import * as NodeAsyncHooks from "node:async_hooks";
import * as NodePath from "node:path";

function createKeyedMutex() {
  const tails = new Map<string, Promise<void>>();
  const heldStorage = new NodeAsyncHooks.AsyncLocalStorage<ReadonlySet<string>>();

  return async function withLock<A>(key: string, fn: () => Promise<A>): Promise<A> {
    const held = heldStorage.getStore();
    if (held?.has(key)) {
      return fn();
    }

    const previous = tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    tails.set(key, tail);

    await previous;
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
}

const runMemoryLock = createKeyedMutex();
const runHandoffLock = createKeyedMutex();
const runHubLock = createKeyedMutex();

function bindingKey(stateDir: string, bindingId: string): string {
  return `${NodePath.resolve(stateDir)}::${bindingId}`;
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
  return runMemoryLock(bindingKey(stateDir, bindingId), fn);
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
  return runHandoffLock(bindingKey(stateDir, bindingId), fn);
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
  return runHubLock(bindingKey(stateDir, bindingId), fn);
}
