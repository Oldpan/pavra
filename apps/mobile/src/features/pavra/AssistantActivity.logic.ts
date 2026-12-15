import type { AssistantGoal } from "@t3tools/client-runtime/pavra/workspace";
import type { PavraGoalTaskLink, PavraPlanProposal } from "@t3tools/contracts";

export type ActivitySheetTab = "activity" | "upcoming";

export type ActivitySheetState =
  | {
      readonly mode: "status";
      readonly tab: ActivitySheetTab;
      readonly proposalId: string | null;
    }
  | {
      readonly mode: "proposal";
      readonly proposalId: string;
    };

export function resolveProposalViewSelection(
  proposals: readonly PavraPlanProposal[],
  state: ActivitySheetState,
): ActivitySheetState | null {
  if (state.mode === "proposal") {
    if (proposals.some((item) => item.id === state.proposalId)) return state;
    // A review that was resolved elsewhere must never switch the confirmation target.
    return proposals.length ? { mode: "status", tab: "activity", proposalId: null } : null;
  }
  if (state.proposalId !== null && !proposals.some((item) => item.id === state.proposalId)) {
    return { ...state, proposalId: null };
  }
  return state;
}

export function linkedTasksForGoal(
  links: readonly PavraGoalTaskLink[],
  goalId: string,
): readonly PavraGoalTaskLink[] {
  return links.filter((link) => link.goalId === goalId);
}

export function linkedGoalsForTask(
  links: readonly PavraGoalTaskLink[],
  goals: readonly AssistantGoal[],
  taskId: string,
): readonly AssistantGoal[] {
  const goalIds = new Set(links.flatMap((link) => (link.taskId === taskId ? [link.goalId] : [])));
  return goals.filter((goal) => goalIds.has(goal.id));
}

export function unlinkedGoalsForTask(
  links: readonly PavraGoalTaskLink[],
  goals: readonly AssistantGoal[],
  taskId: string,
): readonly AssistantGoal[] {
  const goalIds = new Set(links.flatMap((link) => (link.taskId === taskId ? [link.goalId] : [])));
  return goals.filter((goal) => !goalIds.has(goal.id));
}
