import { togglePageRow } from "@t3tools/shared/pavra/spacePage";
import { PAVRA_PAGE_CHARS, type PavraSpacePage } from "@t3tools/contracts/pavraJournal";

export function normalizePageContent(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > PAVRA_PAGE_CHARS || trimmed.includes("\u0000")) return null;
  return trimmed;
}

export interface SpacePageDraft {
  readonly baseRevision: string;
  readonly content: string;
  readonly previewing: boolean;
}

export interface SpacePageDraftEvaluation {
  readonly normalized: string | null;
  readonly conflict: boolean;
  readonly unchanged: boolean;
  readonly canSave: boolean;
}

export function evaluateSpacePageDraft(
  draft: SpacePageDraft,
  page: PavraSpacePage,
): SpacePageDraftEvaluation {
  const normalized = normalizePageContent(draft.content);
  const conflict = page.revision !== draft.baseRevision;
  const currentContent = page.versions[0]?.content ?? null;
  const unchanged = normalized !== null && normalized === currentContent && page.proposal === null;
  return {
    normalized,
    conflict,
    unchanged,
    canSave: !conflict && normalized !== null && !unchanged,
  };
}

export function toggleSpacePageChecklist(
  page: PavraSpacePage,
  rowIndex: number,
): { readonly revision: string; readonly content: string } | null {
  const current = page.versions[0];
  if (!current) return null;
  const toggled = togglePageRow(current.content, rowIndex);
  const normalized = normalizePageContent(toggled);
  if (!normalized || normalized === current.content) return null;
  return { revision: page.revision, content: normalized };
}

export interface RestoreVersionConfirmation {
  readonly version: number;
  readonly baseRevision: string;
}

export function canConfirmSpacePageRestore(
  confirmation: RestoreVersionConfirmation,
  page: PavraSpacePage,
): { readonly conflict: boolean; readonly allowed: boolean } {
  const conflict = page.revision !== confirmation.baseRevision;
  const exists = page.versions.some((entry) => entry.version === confirmation.version);
  const isCurrent = page.versions[0]?.version === confirmation.version;
  return {
    conflict,
    allowed: !conflict && exists && !isCurrent,
  };
}

export function canExportSpaceHtml(input: {
  readonly canExportHtml: boolean;
  readonly hasMarkdownVersion: boolean;
  readonly hasInteractiveApp: boolean;
  readonly exportingHtml: boolean;
}): boolean {
  return (
    input.canExportHtml &&
    (input.hasMarkdownVersion || input.hasInteractiveApp) &&
    !input.exportingHtml
  );
}

export function shouldShowSpaceDrawerPreview(input: {
  readonly hasMarkdownVersion: boolean;
  readonly hasInteractiveApp: boolean;
  readonly hasMarkdownProposal: boolean;
  readonly hasAppProposal: boolean;
}): boolean {
  return (
    input.hasMarkdownVersion ||
    input.hasInteractiveApp ||
    input.hasMarkdownProposal ||
    input.hasAppProposal
  );
}
