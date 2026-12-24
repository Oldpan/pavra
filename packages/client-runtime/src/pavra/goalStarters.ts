import type { PavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";

export type GoalStarterId =
  | "health"
  | "career"
  | "finance"
  | "relationships"
  | "learning"
  | "productivity"
  | "custom";

export interface GoalStarterCategory {
  readonly id: GoalStarterId;
  readonly label: string;
  readonly title: string;
  readonly detail: string;
  readonly discussPrompt: string;
}

export function goalStarterCategories(copy: PavraProactiveCopy): readonly GoalStarterCategory[] {
  const promptFor = (label: string, detail: string) =>
    detail
      ? `${copy.starterDiscussTemplate} ${label}\n\n${detail}`
      : `${copy.starterDiscussTemplate} ${label}`;

  return [
    {
      id: "health",
      label: copy.starterHealth,
      title: copy.starterHealthTitle,
      detail: copy.starterHealthDetail,
      discussPrompt: promptFor(copy.starterHealth, copy.starterHealthDetail),
    },
    {
      id: "career",
      label: copy.starterCareer,
      title: copy.starterCareerTitle,
      detail: copy.starterCareerDetail,
      discussPrompt: promptFor(copy.starterCareer, copy.starterCareerDetail),
    },
    {
      id: "finance",
      label: copy.starterFinance,
      title: copy.starterFinanceTitle,
      detail: copy.starterFinanceDetail,
      discussPrompt: promptFor(copy.starterFinance, copy.starterFinanceDetail),
    },
    {
      id: "relationships",
      label: copy.starterRelationships,
      title: copy.starterRelationshipsTitle,
      detail: copy.starterRelationshipsDetail,
      discussPrompt: promptFor(copy.starterRelationships, copy.starterRelationshipsDetail),
    },
    {
      id: "learning",
      label: copy.starterLearning,
      title: copy.starterLearningTitle,
      detail: copy.starterLearningDetail,
      discussPrompt: promptFor(copy.starterLearning, copy.starterLearningDetail),
    },
    {
      id: "productivity",
      label: copy.starterProductivity,
      title: copy.starterProductivityTitle,
      detail: copy.starterProductivityDetail,
      discussPrompt: promptFor(copy.starterProductivity, copy.starterProductivityDetail),
    },
    {
      id: "custom",
      label: copy.starterCustom,
      title: "",
      detail: "",
      discussPrompt: promptFor(copy.starterCustom, ""),
    },
  ];
}
