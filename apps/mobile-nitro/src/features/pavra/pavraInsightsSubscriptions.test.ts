import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it } from "vite-plus/test";

import {
  IDLE_BOOKKEEPING_ATOM,
  IDLE_JOURNAL_ATOM,
  IDLE_MEMORY_ATOM,
  IDLE_SPACE_PROPOSALS_ATOM,
  IDLE_WORKSPACE_ATOM,
  selectInsightsSubscriptionAtoms,
} from "./pavraInsightsSubscriptions.ts";

describe("selectInsightsSubscriptionAtoms", () => {
  const threadRef = {
    environmentId: EnvironmentId.make("env-1"),
    threadId: ThreadId.make("pavra-assistant-main"),
  };

  function makeSources() {
    const calls = { journal: 0, workspace: 0, bookkeeping: 0, memory: 0, spaceProposals: 0 };
    const liveJournal = Atom.make(AsyncResult.initial());
    const liveWorkspace = Atom.make(AsyncResult.initial());
    const liveBookkeeping = Atom.make(AsyncResult.initial());
    const liveMemory = Atom.make(AsyncResult.initial());
    const liveSpaceProposals = Atom.make(AsyncResult.initial());
    return {
      calls,
      liveJournal,
      liveWorkspace,
      liveBookkeeping,
      liveMemory,
      liveSpaceProposals,
      sources: {
        pavraJournalAtom: () => {
          calls.journal += 1;
          return liveJournal;
        },
        pavraWorkspaceAtom: () => {
          calls.workspace += 1;
          return liveWorkspace;
        },
        pavraGoalBookkeepingAtom: () => {
          calls.bookkeeping += 1;
          return liveBookkeeping;
        },
        pavraMemoryAtom: () => {
          calls.memory += 1;
          return liveMemory;
        },
        pavraSpaceProposalsAtom: () => {
          calls.spaceProposals += 1;
          return liveSpaceProposals;
        },
      },
    };
  }

  it("subscribes ONLY to journal atom when ideas are supported but bookkeeping is not", () => {
    const { calls, liveJournal, sources } = makeSources();
    const selected = selectInsightsSubscriptionAtoms(
      threadRef,
      { ideasSupported: true, bookkeepingSupported: false },
      sources,
    );
    expect(calls).toEqual({
      journal: 1,
      workspace: 0,
      bookkeeping: 0,
      memory: 0,
      spaceProposals: 0,
    });
    expect(selected.journalAtom).toBe(liveJournal);
    expect(selected.workspaceAtom).toBe(IDLE_WORKSPACE_ATOM);
    expect(selected.bookkeepingAtom).toBe(IDLE_BOOKKEEPING_ATOM);
    expect(selected.memoryAtom).toBe(IDLE_MEMORY_ATOM);
    expect(selected.spaceProposalsAtom).toBe(IDLE_SPACE_PROPOSALS_ATOM);
  });

  it("subscribes ONLY to workspace + bookkeeping atoms when bookkeeping is supported but ideas are not", () => {
    const { calls, liveWorkspace, liveBookkeeping, sources } = makeSources();
    const selected = selectInsightsSubscriptionAtoms(
      threadRef,
      { ideasSupported: false, bookkeepingSupported: true },
      sources,
    );
    expect(calls).toEqual({
      journal: 0,
      workspace: 1,
      bookkeeping: 1,
      memory: 0,
      spaceProposals: 0,
    });
    expect(selected.journalAtom).toBe(IDLE_JOURNAL_ATOM);
    expect(selected.workspaceAtom).toBe(liveWorkspace);
    expect(selected.bookkeepingAtom).toBe(liveBookkeeping);
    expect(selected.memoryAtom).toBe(IDLE_MEMORY_ATOM);
    expect(selected.spaceProposalsAtom).toBe(IDLE_SPACE_PROPOSALS_ATOM);
  });

  it("subscribes ONLY to memory atom when memory is supported and ideas/bookkeeping are not", () => {
    const { calls, liveMemory, sources } = makeSources();
    const selected = selectInsightsSubscriptionAtoms(
      threadRef,
      { ideasSupported: false, bookkeepingSupported: false, memorySupported: true },
      sources,
    );
    expect(calls).toEqual({
      journal: 0,
      workspace: 0,
      bookkeeping: 0,
      memory: 1,
      spaceProposals: 0,
    });
    expect(selected.journalAtom).toBe(IDLE_JOURNAL_ATOM);
    expect(selected.workspaceAtom).toBe(IDLE_WORKSPACE_ATOM);
    expect(selected.bookkeepingAtom).toBe(IDLE_BOOKKEEPING_ATOM);
    expect(selected.memoryAtom).toBe(liveMemory);
    expect(selected.spaceProposalsAtom).toBe(IDLE_SPACE_PROPOSALS_ATOM);
  });

  it("subscribes ONLY to spaceProposals atom when interactiveSpacesSupported is true", () => {
    const { calls, liveSpaceProposals, sources } = makeSources();
    const selected = selectInsightsSubscriptionAtoms(
      threadRef,
      {
        ideasSupported: false,
        bookkeepingSupported: false,
        memorySupported: false,
        interactiveSpacesSupported: true,
      },
      sources,
    );
    expect(calls).toEqual({
      journal: 0,
      workspace: 0,
      bookkeeping: 0,
      memory: 0,
      spaceProposals: 1,
    });
    expect(selected.journalAtom).toBe(IDLE_JOURNAL_ATOM);
    expect(selected.workspaceAtom).toBe(IDLE_WORKSPACE_ATOM);
    expect(selected.bookkeepingAtom).toBe(IDLE_BOOKKEEPING_ATOM);
    expect(selected.memoryAtom).toBe(IDLE_MEMORY_ATOM);
    expect(selected.spaceProposalsAtom).toBe(liveSpaceProposals);
  });

  it("subscribes to zero live RPC atoms when no capability is supported (v2.18.1 or member host)", () => {
    const { calls, sources } = makeSources();
    const selected = selectInsightsSubscriptionAtoms(
      threadRef,
      {
        ideasSupported: false,
        bookkeepingSupported: false,
        memorySupported: false,
        interactiveSpacesSupported: false,
      },
      sources,
    );
    expect(calls).toEqual({
      journal: 0,
      workspace: 0,
      bookkeeping: 0,
      memory: 0,
      spaceProposals: 0,
    });
    expect(selected.journalAtom).toBe(IDLE_JOURNAL_ATOM);
    expect(selected.workspaceAtom).toBe(IDLE_WORKSPACE_ATOM);
    expect(selected.bookkeepingAtom).toBe(IDLE_BOOKKEEPING_ATOM);
    expect(selected.memoryAtom).toBe(IDLE_MEMORY_ATOM);
    expect(selected.spaceProposalsAtom).toBe(IDLE_SPACE_PROPOSALS_ATOM);
  });
});
