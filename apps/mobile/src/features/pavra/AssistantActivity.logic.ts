import type { AssistantGoal } from "@t3tools/client-runtime/pavra/workspace";
import {
  isPavraTaskSettled,
  type PavraTaskSummary,
  type PavraWorkOverview,
} from "@t3tools/contracts/pavraAssistant";
import type { PavraGoalTaskLink, PavraPlanReview } from "@t3tools/contracts/pavraWorkspace";

export type ActivitySheetTab = "activity" | "approvals" | "upcoming" | "machines" | "profile";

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

export function resolveActivitySheetTab(
  tab: ActivitySheetTab,
  canShowMachines: boolean,
): ActivitySheetTab {
  return tab === "machines" && !canShowMachines ? "activity" : tab;
}

export type WorkMachine = PavraWorkOverview["machines"][number];

export interface MachineTaskGroup {
  readonly machine: WorkMachine;
  readonly active: readonly PavraTaskSummary[];
  readonly attentionCount: number;
}

export function activeTasksByMachine(
  machines: readonly WorkMachine[],
  tasks: readonly PavraTaskSummary[],
): {
  readonly groups: readonly MachineTaskGroup[];
  readonly unassignedActive: readonly PavraTaskSummary[];
  readonly totalActive: number;
} {
  const byMachine = new Map<string, PavraTaskSummary[]>();
  const knownIds = new Set(machines.map((machine) => machine.id));
  const unassignedActive: PavraTaskSummary[] = [];
  let totalActive = 0;

  for (const task of tasks) {
    if (isPavraTaskSettled(task.status)) continue;
    totalActive += 1;
    if (knownIds.has(task.machineId)) {
      const list = byMachine.get(task.machineId) ?? [];
      list.push(task);
      byMachine.set(task.machineId, list);
    } else {
      unassignedActive.push(task);
    }
  }

  const groups = machines.map((machine) => {
    const active = byMachine.get(machine.id) ?? [];
    const attentionCount = active.filter(
      (task) => task.status === "waiting" || task.unreachable,
    ).length;
    return { machine, active, attentionCount };
  });

  return { groups, unassignedActive, totalActive };
}

export function resolveProposalViewSelection(
  proposals: readonly PavraPlanReview[],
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
