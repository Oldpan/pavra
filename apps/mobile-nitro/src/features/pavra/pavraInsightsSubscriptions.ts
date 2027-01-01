import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PavraJournal } from "@t3tools/contracts/pavraJournal";
import type { PavraMemorySnapshot } from "@t3tools/contracts/pavraMemory";
import type {
  PavraSpaceProposal,
  PavraSpaceProposalsSnapshot,
} from "@t3tools/contracts/pavraSpace";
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

export type NitroSpaceProposalActionMode =
  | "building"
  | "ready_open_editor"
  | "ready_without_editor"
  | "actionable";

export type NitroIdeaActionMode = "building" | "ready" | "execute" | "read_only";

/**
 * Computes the action UI mode for an Idea row in Mobile-Nitro, hiding mutating Execute/Retry
 * controls in read-only sessions (`canExecute === false`) while keeping navigation for ready items.
 */
export function resolveNitroIdeaActionMode(
  item: Pick<PavraJournal["ideas"][number], "buildStatus" | "resultRef">,
  options: { readonly busy?: boolean; readonly canExecute: boolean },
): NitroIdeaActionMode {
  if (options.busy === true || item.buildStatus === "in_progress") {
    return "building";
  }
  if (item.buildStatus === "ready" && item.resultRef !== undefined) {
    return "ready";
  }
  return options.canExecute ? "execute" : "read_only";
}

/**
 * Computes which mutating Goal Detail controls are permitted in Mobile-Nitro.
 */
export function resolveNitroGoalActionPermissions(input: {
  readonly canStudyGoal: boolean;
  readonly canDecideSuggestion: boolean;
}): {
  readonly showStudyNow: boolean;
  readonly showSuggestionActions: boolean;
} {
  return {
    showStudyNow: input.canStudyGoal,
    showSuggestionActions: input.canDecideSuggestion,
  };
}

/**
 * Computes the action UI mode for a Space proposal card in Mobile-Nitro so a ready proposal
 * NEVER falls back to Build/Dismiss buttons when `editorThreadId` is absent.
 */
export function resolveNitroSpaceProposalActionMode(
  proposal: Pick<PavraSpaceProposal, "status" | "spaceId" | "editorThreadId">,
  options?: { readonly busy?: boolean },
): NitroSpaceProposalActionMode {
  if (options?.busy === true || proposal.status === "building") {
    return "building";
  }
  if (proposal.status === "ready") {
    return proposal.editorThreadId ? "ready_open_editor" : "ready_without_editor";
  }
  return "actionable";
}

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
 * Selects only the live RPC subscription atoms advertised by the connected server and permitted
 * by client authorization scopes, returning idle fallback atoms otherwise so partial, legacy, or
 * restricted sessions never error.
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
    readonly spaceProposalsAllowed?: boolean;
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
      support.interactiveSpacesSupported === true &&
      support.spaceProposalsAllowed === true &&
      sources.pavraSpaceProposalsAtom
        ? sources.pavraSpaceProposalsAtom(threadRef)
        : IDLE_SPACE_PROPOSALS_ATOM,
  };
}
