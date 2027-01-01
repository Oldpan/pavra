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
  resolveNitroGoalActionPermissions,
  resolveNitroIdeaActionMode,
  resolveNitroSpaceProposalActionMode,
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

  it("subscribes ONLY to spaceProposals atom when interactiveSpacesSupported AND spaceProposalsAllowed are true", () => {
    const { calls, liveSpaceProposals, sources } = makeSources();
    const selected = selectInsightsSubscriptionAtoms(
      threadRef,
      {
        ideasSupported: false,
        bookkeepingSupported: false,
        memorySupported: false,
        interactiveSpacesSupported: true,
        spaceProposalsAllowed: true,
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

  it("blocks pavraSpaceProposalsAtom subscription when spaceProposalsAllowed is false or omitted even if interactiveSpacesSupported is true", () => {
    const denied = makeSources();
    const selectedDenied = selectInsightsSubscriptionAtoms(
      threadRef,
      {
        ideasSupported: false,
        bookkeepingSupported: false,
        memorySupported: false,
        interactiveSpacesSupported: true,
        spaceProposalsAllowed: false,
      },
      denied.sources,
    );
    expect(denied.calls.spaceProposals).toBe(0);
    expect(selectedDenied.spaceProposalsAtom).toBe(IDLE_SPACE_PROPOSALS_ATOM);

    const omitted = makeSources();
    const selectedOmitted = selectInsightsSubscriptionAtoms(
      threadRef,
      {
        ideasSupported: false,
        bookkeepingSupported: false,
        memorySupported: false,
        interactiveSpacesSupported: true,
      },
      omitted.sources,
    );
    expect(omitted.calls.spaceProposals).toBe(0);
    expect(selectedOmitted.spaceProposalsAtom).toBe(IDLE_SPACE_PROPOSALS_ATOM);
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
        spaceProposalsAllowed: true,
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

describe("resolveNitroSpaceProposalActionMode", () => {
  it("never falls back to Build/Dismiss actions when a proposal is ready without editorThreadId", () => {
    expect(
      resolveNitroSpaceProposalActionMode({
        status: "ready",
        spaceId: "11111111-1111-4111-8111-111111111111",
        editorThreadId: ThreadId.make("pavra-side-22222222-2222-4222-8222-222222222222"),
      }),
    ).toBe("ready_open_editor");

    expect(
      resolveNitroSpaceProposalActionMode({
        status: "ready",
        spaceId: "11111111-1111-4111-8111-111111111111",
      }),
    ).toBe("ready_without_editor");

    expect(resolveNitroSpaceProposalActionMode({ status: "ready" })).toBe("ready_without_editor");

    expect(resolveNitroSpaceProposalActionMode({ status: "building" })).toBe("building");
    expect(resolveNitroSpaceProposalActionMode({ status: "proposed" }, { busy: true })).toBe(
      "building",
    );
    expect(resolveNitroSpaceProposalActionMode({ status: "proposed" })).toBe("actionable");
    expect(resolveNitroSpaceProposalActionMode({ status: "failed" })).toBe("actionable");
  });
});

describe("read-only permission gates for Mobile-Nitro Ideas & Goals detail views", () => {
  it("hides Execute/Retry actions in read-only sessions while preserving ready navigation and building status", () => {
    expect(resolveNitroIdeaActionMode({}, { canExecute: false })).toBe("read_only");
    expect(resolveNitroIdeaActionMode({ buildStatus: "failed" }, { canExecute: false })).toBe(
      "read_only",
    );
    expect(resolveNitroIdeaActionMode({ buildStatus: "in_progress" }, { canExecute: false })).toBe(
      "building",
    );
    expect(
      resolveNitroIdeaActionMode(
        {
          buildStatus: "ready",
          resultRef: {
            kind: "side_chat",
            threadId: ThreadId.make("pavra-side-22222222-2222-4222-8222-222222222222"),
          },
        },
        { canExecute: false },
      ),
    ).toBe("ready");
    expect(resolveNitroIdeaActionMode({}, { canExecute: true })).toBe("execute");
    expect(resolveNitroIdeaActionMode({ buildStatus: "failed" }, { canExecute: true })).toBe(
      "execute",
    );
  });

  it("gates Study now and suggestion Accept/Dismiss independently on their RPC permissions", () => {
    expect(
      resolveNitroGoalActionPermissions({ canStudyGoal: false, canDecideSuggestion: false }),
    ).toEqual({ showStudyNow: false, showSuggestionActions: false });
    expect(
      resolveNitroGoalActionPermissions({ canStudyGoal: true, canDecideSuggestion: false }),
    ).toEqual({ showStudyNow: true, showSuggestionActions: false });
    expect(
      resolveNitroGoalActionPermissions({ canStudyGoal: false, canDecideSuggestion: true }),
    ).toEqual({ showStudyNow: false, showSuggestionActions: true });
    expect(
      resolveNitroGoalActionPermissions({ canStudyGoal: true, canDecideSuggestion: true }),
    ).toEqual({ showStudyNow: true, showSuggestionActions: true });
  });
});
