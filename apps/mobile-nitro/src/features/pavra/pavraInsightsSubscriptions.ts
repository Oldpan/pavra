import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PavraJournal } from "@t3tools/contracts/pavraJournal";
import type { PavraMemorySnapshot } from "@t3tools/contracts/pavraMemory";
import type { PavraSpaceProposalsSnapshot } from "@t3tools/contracts/pavraSpace";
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
export const IDLE_SPACE_PROPOSALS_ATOM: Atom.Atom<
  AsyncResult.AsyncResult<PavraSpaceProposalsSnapshot, never>
> = Atom.make(AsyncResult.initial());

interface InsightsAtomSources<
  TJournal = Atom.Atom<AsyncResult.AsyncResult<PavraJournal, unknown>>,
  TWorkspace = Atom.Atom<AsyncResult.AsyncResult<PavraWorkspace, unknown>>,
  TBookkeeping = Atom.Atom<AsyncResult.AsyncResult<PavraGoalBookkeepingSnapshot, unknown>>,
  TMemory = Atom.Atom<AsyncResult.AsyncResult<PavraMemorySnapshot | null, unknown>>,
  TSpaceProposals = Atom.Atom<AsyncResult.AsyncResult<PavraSpaceProposalsSnapshot, unknown>>,
> {
  readonly pavraJournalAtom: (ref: ScopedThreadRef) => TJournal;
  readonly pavraWorkspaceAtom: (ref: ScopedThreadRef) => TWorkspace;
  readonly pavraGoalBookkeepingAtom: (ref: ScopedThreadRef) => TBookkeeping;
  readonly pavraMemoryAtom?: (ref: ScopedThreadRef) => TMemory;
  readonly pavraSpaceProposalsAtom?: (ref: ScopedThreadRef) => TSpaceProposals;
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
  TSpaceProposals = Atom.Atom<AsyncResult.AsyncResult<PavraSpaceProposalsSnapshot, unknown>>,
>(
  threadRef: ScopedThreadRef,
  support: {
    readonly ideasSupported: boolean;
    readonly bookkeepingSupported: boolean;
    readonly memorySupported?: boolean;
    readonly interactiveSpacesSupported?: boolean;
  },
  sources: InsightsAtomSources<TJournal, TWorkspace, TBookkeeping, TMemory, TSpaceProposals>,
): {
  readonly journalAtom: TJournal | typeof IDLE_JOURNAL_ATOM;
  readonly workspaceAtom: TWorkspace | typeof IDLE_WORKSPACE_ATOM;
  readonly bookkeepingAtom: TBookkeeping | typeof IDLE_BOOKKEEPING_ATOM;
  readonly memoryAtom: TMemory | typeof IDLE_MEMORY_ATOM;
  readonly spaceProposalsAtom: TSpaceProposals | typeof IDLE_SPACE_PROPOSALS_ATOM;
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
    spaceProposalsAtom:
      support.interactiveSpacesSupported === true && sources.pavraSpaceProposalsAtom
        ? sources.pavraSpaceProposalsAtom(threadRef)
        : IDLE_SPACE_PROPOSALS_ATOM,
  };
}
