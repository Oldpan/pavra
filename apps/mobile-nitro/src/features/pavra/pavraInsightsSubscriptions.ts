import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PavraJournal } from "@t3tools/contracts/pavraJournal";
import type { PavraMemorySnapshot } from "@t3tools/contracts/pavraMemory";
import type {
  PavraGoalBookkeepingSnapshot,
  PavraWorkspace,
} from "@t3tools/contracts/pavraWorkspace";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

export const IDLE_JOURNAL_ATOM: Atom.Atom<AsyncResult.AsyncResult<PavraJournal, never>> = Atom.make(
  AsyncResult.initial(),
);
export const IDLE_WORKSPACE_ATOM: Atom.Atom<AsyncResult.AsyncResult<PavraWorkspace, never>> =
  Atom.make(AsyncResult.initial());
export const IDLE_BOOKKEEPING_ATOM: Atom.Atom<
  AsyncResult.AsyncResult<PavraGoalBookkeepingSnapshot, never>
> = Atom.make(AsyncResult.initial());
export const IDLE_MEMORY_ATOM: Atom.Atom<
  AsyncResult.AsyncResult<PavraMemorySnapshot | null, never>
> = Atom.make(AsyncResult.initial());

interface InsightsAtomSources<
  TJournal = Atom.Atom<AsyncResult.AsyncResult<PavraJournal, unknown>>,
  TWorkspace = Atom.Atom<AsyncResult.AsyncResult<PavraWorkspace, unknown>>,
  TBookkeeping = Atom.Atom<AsyncResult.AsyncResult<PavraGoalBookkeepingSnapshot, unknown>>,
  TMemory = Atom.Atom<AsyncResult.AsyncResult<PavraMemorySnapshot | null, unknown>>,
> {
  readonly pavraJournalAtom: (ref: ScopedThreadRef) => TJournal;
  readonly pavraWorkspaceAtom: (ref: ScopedThreadRef) => TWorkspace;
  readonly pavraGoalBookkeepingAtom: (ref: ScopedThreadRef) => TBookkeeping;
  readonly pavraMemoryAtom?: (ref: ScopedThreadRef) => TMemory;
}

/**
 * Selects only the live RPC subscription atoms advertised by the connected server, returning
 * idle fallback atoms for unsupported capabilities so partial or legacy hosts never error.
 */
export function selectInsightsSubscriptionAtoms<
  TJournal,
  TWorkspace,
  TBookkeeping,
  TMemory = Atom.Atom<AsyncResult.AsyncResult<PavraMemorySnapshot | null, unknown>>,
>(
  threadRef: ScopedThreadRef,
  support: {
    readonly ideasSupported: boolean;
    readonly bookkeepingSupported: boolean;
    readonly memorySupported?: boolean;
  },
  sources: InsightsAtomSources<TJournal, TWorkspace, TBookkeeping, TMemory>,
): {
  readonly journalAtom: TJournal | typeof IDLE_JOURNAL_ATOM;
  readonly workspaceAtom: TWorkspace | typeof IDLE_WORKSPACE_ATOM;
  readonly bookkeepingAtom: TBookkeeping | typeof IDLE_BOOKKEEPING_ATOM;
  readonly memoryAtom: TMemory | typeof IDLE_MEMORY_ATOM;
} {
  return {
    journalAtom: support.ideasSupported ? sources.pavraJournalAtom(threadRef) : IDLE_JOURNAL_ATOM,
    workspaceAtom: support.bookkeepingSupported
      ? sources.pavraWorkspaceAtom(threadRef)
      : IDLE_WORKSPACE_ATOM,
    bookkeepingAtom: support.bookkeepingSupported
      ? sources.pavraGoalBookkeepingAtom(threadRef)
      : IDLE_BOOKKEEPING_ATOM,
    memoryAtom:
      support.memorySupported === true && sources.pavraMemoryAtom
        ? sources.pavraMemoryAtom(threadRef)
        : IDLE_MEMORY_ATOM,
  };
}
