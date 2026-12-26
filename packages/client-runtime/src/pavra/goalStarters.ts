import type { PavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";

// Exact Muse 16.1 7 goal starter categories in order:
// Health, Relationships, Finance, Career, Interests, Productivity, Something else.
export type GoalStarterId =
  | "health"
  | "relationships"
  | "finance"
  | "career"
  | "interests"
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
      id: "relationships",
      label: copy.starterRelationships,
      title: copy.starterRelationshipsTitle,
      detail: copy.starterRelationshipsDetail,
      discussPrompt: promptFor(copy.starterRelationships, copy.starterRelationshipsDetail),
    },
    {
      id: "finance",
      label: copy.starterFinance,
      title: copy.starterFinanceTitle,
      detail: copy.starterFinanceDetail,
      discussPrompt: promptFor(copy.starterFinance, copy.starterFinanceDetail),
    },
    {
      id: "career",
      label: copy.starterCareer,
      title: copy.starterCareerTitle,
      detail: copy.starterCareerDetail,
      discussPrompt: promptFor(copy.starterCareer, copy.starterCareerDetail),
    },
    {
      id: "interests",
      label: copy.starterInterests,
      title: copy.starterInterestsTitle,
      detail: copy.starterInterestsDetail,
      discussPrompt: promptFor(copy.starterInterests, copy.starterInterestsDetail),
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

export function findGoalStarter(
  copy: PavraProactiveCopy,
  starterId: GoalStarterId | null | undefined,
): GoalStarterCategory | null {
  if (!starterId) return null;
  return goalStarterCategories(copy).find((item) => item.id === starterId) ?? null;
}

/**
 * Applies a goal starter category without EVER clobbering user-typed text:
 * only prefills fields that are currently empty or match the previously applied starter template.
 */
export function applyGoalStarterToDraft<
  T extends { readonly title: string; readonly detail: string },
>(
  form: T,
  starter: GoalStarterCategory,
  previousTemplate: { readonly title: string; readonly detail: string } | null,
): {
  readonly nextForm: T;
  readonly nextTemplate: { readonly title: string; readonly detail: string } | null;
} {
  const titleUntouched =
    form.title.trim() === "" ||
    (previousTemplate !== null && form.title === previousTemplate.title);
  const detailUntouched =
    form.detail.trim() === "" ||
    (previousTemplate !== null && form.detail === previousTemplate.detail);

  if (starter.id === "custom") {
    return {
      nextForm: {
        ...form,
        title: titleUntouched ? "" : form.title,
        detail: detailUntouched ? "" : form.detail,
      },
      nextTemplate: null,
    };
  }

  return {
    nextForm: {
      ...form,
      title: titleUntouched ? starter.title : form.title,
      detail: detailUntouched ? starter.detail : form.detail,
    },
    nextTemplate: { title: starter.title, detail: starter.detail },
  };
}
