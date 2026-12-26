import {
  PAVRA_FAMILY_INVOCABLE_MENTIONS_MAX,
  PAVRA_FAMILY_MENTIONS_MAX,
  PAVRA_FAMILY_SAFE_SINGLE_LINE_PATTERN,
  type PavraFamilyMention,
  type PavraFamilyMentionCandidate,
  type PavraFamilyMentionInput,
  type PavraFamilyMentionTarget,
} from "@t3tools/contracts/pavraFamilyChat";
import { isInsideMarkdownCode } from "@t3tools/shared/composerContextReferences";
import { detectComposerTrigger, replaceTextRange } from "@t3tools/shared/composerTrigger";

// Matches contract prefix rejection plus Windows backslash and repeated '@'.
const DISALLOWED_MENTION_PREFIX_CHAR = /[A-Za-z0-9._/%+@\\-]/;
const DISALLOWED_QUERY_CHAR = /[/@\\]/;
const GLUED_SUFFIX_CHAR = /[\p{L}\p{N}_]/u;

export interface FamilyMentionTrigger {
  readonly query: string;
  readonly rangeStart: number;
  readonly rangeEnd: number;
}

export interface FamilyComposerMention {
  readonly target: PavraFamilyMentionTarget;
  readonly displayLabel: string;
  readonly start: number;
  readonly end: number;
}

export interface FamilyComposerMentionDraft {
  readonly text: string;
  readonly mentions: readonly FamilyComposerMention[];
}

export type FamilyInsertMentionRejection =
  | "duplicate"
  | "max-invocable"
  | "max-mentions"
  | "invalid-position"
  | "invalid-label";

export type FamilyInsertMentionResult =
  | {
      readonly applied: true;
      readonly text: string;
      readonly cursor: number;
      readonly mentions: readonly FamilyComposerMention[];
      readonly replacedInvocableTarget?: PavraFamilyMentionTarget | undefined;
    }
  | {
      readonly applied: false;
      readonly reason: FamilyInsertMentionRejection;
      readonly text: string;
      readonly cursor: number;
      readonly mentions: readonly FamilyComposerMention[];
    };

export type FamilyPlainTextSegment =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "mention";
      readonly text: string;
      readonly mention: PavraFamilyMention;
    };

export function familyMentionTargetKey(target: PavraFamilyMentionTarget): string {
  switch (target.kind) {
    case "human":
      return `human:${target.actorId}`;
    case "pavra":
      return `pavra:${target.targetId}`;
    case "worker":
      return `worker:${target.workerId}`;
    case "machine":
      return `machine:${target.machineId}`;
  }
}

export function isInvocableMentionTarget(target: PavraFamilyMentionTarget): boolean {
  return target.kind !== "human";
}

function cloneTarget(target: PavraFamilyMentionTarget): PavraFamilyMentionTarget {
  switch (target.kind) {
    case "human":
      return { kind: "human", actorId: target.actorId };
    case "pavra":
      return { kind: "pavra", targetId: target.targetId };
    case "worker":
      return { kind: "worker", workerId: target.workerId };
    case "machine":
      return { kind: "machine", machineId: target.machineId };
  }
}

function clampCursor(text: string, cursor: number): number {
  if (!Number.isFinite(cursor)) return text.length;
  return Math.max(0, Math.min(text.length, Math.floor(cursor)));
}

function isRangeInsideMarkdownCode(text: string, start: number, end: number): boolean {
  if (!text.includes("`") && !text.includes("~")) return false;
  if (isInsideMarkdownCode(text, start)) return true;
  if (start + 1 <= end && isInsideMarkdownCode(text, start + 1)) return true;
  if (end > start + 1 && isInsideMarkdownCode(text, end - 1)) return true;
  return false;
}

function isTriggerInsideUnclosedInlineCode(
  text: string,
  rangeStart: number,
  cursor: number,
): boolean {
  const before = text.slice(0, rangeStart);
  if (!before.includes("`")) return false;
  const closedAtCursor = `${text.slice(0, cursor)}\`${text.slice(cursor)}`;
  return isInsideMarkdownCode(closedAtCursor, rangeStart + 1);
}

function hasValidPrefix(text: string, start: number): boolean {
  if (start <= 0) return true;
  const prev = text[start - 1];
  return prev === undefined || !DISALLOWED_MENTION_PREFIX_CHAR.test(prev);
}

function isValidMentionSpan(text: string, mention: FamilyComposerMention): boolean {
  if (
    !Number.isInteger(mention.start) ||
    !Number.isInteger(mention.end) ||
    mention.start < 0 ||
    mention.end > text.length ||
    mention.end - mention.start < 2
  ) {
    return false;
  }
  const expected = `@${mention.displayLabel}`;
  if (mention.end - mention.start !== expected.length) return false;
  if (text.slice(mention.start, mention.end) !== expected) return false;
  if (!hasValidPrefix(text, mention.start)) return false;
  if (isRangeInsideMarkdownCode(text, mention.start, mention.end)) return false;
  return true;
}

function normalizeMentions(
  text: string,
  mentions: ReadonlyArray<FamilyComposerMention>,
): readonly FamilyComposerMention[] {
  const sorted = [...mentions].sort((a, b) => a.start - b.start || a.end - b.end);
  const valid: Array<FamilyComposerMention> = [];
  const seenTargets = new Set<string>();
  let invocableCount = 0;
  let previousEnd = 0;

  for (const mention of sorted) {
    if (valid.length >= PAVRA_FAMILY_MENTIONS_MAX) break;
    if (mention.start < previousEnd) continue;
    if (!isValidMentionSpan(text, mention)) continue;
    const key = familyMentionTargetKey(mention.target);
    if (seenTargets.has(key)) continue;
    if (isInvocableMentionTarget(mention.target)) {
      if (invocableCount >= PAVRA_FAMILY_INVOCABLE_MENTIONS_MAX) continue;
      invocableCount += 1;
    }
    seenTargets.add(key);
    valid.push({
      target: cloneTarget(mention.target),
      displayLabel: mention.displayLabel,
      start: mention.start,
      end: mention.end,
    });
    previousEnd = mention.end;
  }

  return valid;
}

export function detectFamilyMentionTrigger(
  text: string,
  cursorInput: number,
  existingMentions?: ReadonlyArray<FamilyComposerMention>,
): FamilyMentionTrigger | null {
  const cursor = clampCursor(text, cursorInput);
  const trigger = detectComposerTrigger(text, cursor);
  if (trigger === null || trigger.kind !== "path") return null;
  if (text[trigger.rangeStart] !== "@") return null;
  if (DISALLOWED_QUERY_CHAR.test(trigger.query)) return null;
  if (!hasValidPrefix(text, trigger.rangeStart)) return null;
  if (
    isInsideMarkdownCode(text, cursor) ||
    isRangeInsideMarkdownCode(
      text,
      trigger.rangeStart,
      Math.max(trigger.rangeEnd, trigger.rangeStart + 1),
    ) ||
    isTriggerInsideUnclosedInlineCode(text, trigger.rangeStart, cursor)
  ) {
    return null;
  }
  if (
    existingMentions !== undefined &&
    existingMentions.some(
      (mention) => trigger.rangeStart < mention.end && trigger.rangeEnd > mention.start,
    )
  ) {
    return null;
  }
  return {
    query: trigger.query,
    rangeStart: trigger.rangeStart,
    rangeEnd: trigger.rangeEnd,
  };
}

export function filterFamilyMentionCandidates(
  candidates: ReadonlyArray<PavraFamilyMentionCandidate>,
  query: string,
): readonly PavraFamilyMentionCandidate[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (normalizedQuery.length === 0) return candidates;
  const prefixMatches: Array<PavraFamilyMentionCandidate> = [];
  const substringMatches: Array<PavraFamilyMentionCandidate> = [];
  for (const candidate of candidates) {
    const label = candidate.label.toLocaleLowerCase();
    if (label.startsWith(normalizedQuery)) {
      prefixMatches.push(candidate);
    } else if (label.includes(normalizedQuery)) {
      substringMatches.push(candidate);
    }
  }
  return [...prefixMatches, ...substringMatches];
}

export function insertFamilyMention(
  draft: FamilyComposerMentionDraft,
  trigger: FamilyMentionTrigger,
  candidate: Pick<PavraFamilyMentionCandidate, "target" | "label">,
  options?: { readonly replaceExistingInvocable?: boolean | undefined },
): FamilyInsertMentionResult {
  const label = candidate.label.trim();
  if (label.length === 0 || !PAVRA_FAMILY_SAFE_SINGLE_LINE_PATTERN.test(label)) {
    return {
      applied: false,
      reason: "invalid-label",
      text: draft.text,
      cursor: trigger.rangeEnd,
      mentions: draft.mentions,
    };
  }

  const safeStart = Math.max(0, Math.min(draft.text.length, Math.floor(trigger.rangeStart)));
  const safeEnd = Math.max(safeStart, Math.min(draft.text.length, Math.floor(trigger.rangeEnd)));
  if (
    draft.text[safeStart] !== "@" ||
    !hasValidPrefix(draft.text, safeStart) ||
    isRangeInsideMarkdownCode(draft.text, safeStart, Math.max(safeEnd, safeStart + 1)) ||
    isTriggerInsideUnclosedInlineCode(draft.text, safeStart, safeEnd)
  ) {
    return {
      applied: false,
      reason: "invalid-position",
      text: draft.text,
      cursor: safeEnd,
      mentions: draft.mentions,
    };
  }

  const normalizedExisting = normalizeMentions(draft.text, draft.mentions);
  const nonOverlapping = normalizedExisting.filter(
    (mention) => mention.end <= safeStart || mention.start >= safeEnd,
  );
  const candidateKey = familyMentionTargetKey(candidate.target);

  if (nonOverlapping.some((mention) => familyMentionTargetKey(mention.target) === candidateKey)) {
    return {
      applied: false,
      reason: "duplicate",
      text: draft.text,
      cursor: safeEnd,
      mentions: normalizedExisting,
    };
  }

  let kept = nonOverlapping;
  let replacedInvocableTarget: PavraFamilyMentionTarget | undefined;
  if (isInvocableMentionTarget(candidate.target)) {
    const existingInvocable = nonOverlapping.find((mention) =>
      isInvocableMentionTarget(mention.target),
    );
    if (existingInvocable !== undefined) {
      if (options?.replaceExistingInvocable !== true) {
        return {
          applied: false,
          reason: "max-invocable",
          text: draft.text,
          cursor: safeEnd,
          mentions: normalizedExisting,
        };
      }
      replacedInvocableTarget = cloneTarget(existingInvocable.target);
      kept = nonOverlapping.filter((mention) => mention !== existingInvocable);
    }
  }

  if (kept.length >= PAVRA_FAMILY_MENTIONS_MAX) {
    return {
      applied: false,
      reason: "max-mentions",
      text: draft.text,
      cursor: safeEnd,
      mentions: normalizedExisting,
    };
  }

  const replacement = `@${label} `;
  const replaced = replaceTextRange(draft.text, safeStart, safeEnd, replacement);
  const delta = replacement.length - (safeEnd - safeStart);
  const shifted: Array<FamilyComposerMention> = kept.map((mention) =>
    mention.start >= safeEnd
      ? {
          ...mention,
          start: mention.start + delta,
          end: mention.end + delta,
        }
      : mention,
  );
  shifted.push({
    target: cloneTarget(candidate.target),
    displayLabel: label,
    start: safeStart,
    end: safeStart + 1 + label.length,
  });

  const nextMentions = normalizeMentions(replaced.text, shifted);
  return {
    applied: true,
    text: replaced.text,
    cursor: replaced.cursor,
    mentions: nextMentions,
    ...(replacedInvocableTarget !== undefined ? { replacedInvocableTarget } : {}),
  };
}

export function reconcileFamilyMentionsOnTextChange(
  previousText: string,
  nextText: string,
  mentions: ReadonlyArray<FamilyComposerMention>,
): readonly FamilyComposerMention[] {
  if (mentions.length === 0) return [];
  if (previousText === nextText) {
    return normalizeMentions(nextText, mentions);
  }

  let prefixLen = 0;
  const minLen = Math.min(previousText.length, nextText.length);
  while (prefixLen < minLen && previousText[prefixLen] === nextText[prefixLen]) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    previousText[previousText.length - 1 - suffixLen] === nextText[nextText.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const prevStart = prefixLen;
  const prevEnd = previousText.length - suffixLen;
  const nextEnd = nextText.length - suffixLen;
  const delta = nextText.length - previousText.length;
  const inserted = nextText.slice(prevStart, nextEnd);

  const candidates: Array<FamilyComposerMention> = [];
  for (const mention of mentions) {
    if (prevStart >= mention.end) {
      // Typing a word character directly onto the end of a chip (e.g. `@Pavra` -> `@Pavrax`) breaks it.
      if (
        prevStart === mention.end &&
        prevEnd === mention.end &&
        inserted.length > 0 &&
        GLUED_SUFFIX_CHAR.test(inserted[0]!)
      ) {
        continue;
      }
      candidates.push(mention);
      continue;
    }

    if (prevEnd <= mention.start) {
      candidates.push({
        ...mention,
        start: mention.start + delta,
        end: mention.end + delta,
      });
      continue;
    }

    // Any edit overlapping or inside the span removes the explicit mention chip.
  }

  return normalizeMentions(nextText, candidates);
}

export function removeFamilyMention(
  draft: FamilyComposerMentionDraft,
  target: PavraFamilyMentionTarget,
  options?: { readonly removeText?: boolean | undefined },
): FamilyComposerMentionDraft {
  const key = familyMentionTargetKey(target);
  const index = draft.mentions.findIndex(
    (mention) => familyMentionTargetKey(mention.target) === key,
  );
  if (index === -1) return draft;

  const removed = draft.mentions[index]!;
  const remaining = draft.mentions.filter((_, itemIndex) => itemIndex !== index);
  if (options?.removeText !== true || !isValidMentionSpan(draft.text, removed)) {
    return {
      text: draft.text,
      mentions: normalizeMentions(draft.text, remaining),
    };
  }

  const removeEnd = draft.text[removed.end] === " " ? removed.end + 1 : removed.end;
  const delta = removeEnd - removed.start;
  const nextText = `${draft.text.slice(0, removed.start)}${draft.text.slice(removeEnd)}`;
  const shifted = remaining.map((mention) =>
    mention.start >= removeEnd
      ? {
          ...mention,
          start: mention.start - delta,
          end: mention.end - delta,
        }
      : mention,
  );
  return {
    text: nextText,
    mentions: normalizeMentions(nextText, shifted),
  };
}

export function buildFamilyMentionInputs(
  text: string,
  mentions: ReadonlyArray<FamilyComposerMention>,
): readonly PavraFamilyMentionInput[] {
  const valid = normalizeMentions(text, mentions);
  return valid.map((mention) => ({
    target: cloneTarget(mention.target),
    offset: mention.start,
    length: mention.end - mention.start,
  }));
}

export function splitPlainTextMentions(
  text: string,
  serverMentions: ReadonlyArray<PavraFamilyMention>,
): readonly FamilyPlainTextSegment[] {
  if (text.length === 0) return [];
  if (serverMentions.length === 0) return [{ kind: "text", text }];

  const positioned = serverMentions
    .filter(
      (
        mention,
      ): mention is PavraFamilyMention & { readonly offset: number; readonly length: number } =>
        mention.offset !== undefined &&
        mention.length !== undefined &&
        Number.isInteger(mention.offset) &&
        Number.isInteger(mention.length) &&
        mention.offset >= 0 &&
        mention.length >= 2 &&
        mention.offset + mention.length <= text.length &&
        text[mention.offset] === "@",
    )
    .sort((a, b) => a.offset - b.offset || a.length - b.length);

  if (positioned.length === 0) return [{ kind: "text", text }];

  const segments: Array<FamilyPlainTextSegment> = [];
  let cursor = 0;

  for (const mention of positioned) {
    if (mention.offset < cursor) continue;
    if (mention.offset > cursor) {
      segments.push({ kind: "text", text: text.slice(cursor, mention.offset) });
    }
    const end = mention.offset + mention.length;
    segments.push({
      kind: "mention",
      text: text.slice(mention.offset, end),
      mention,
    });
    cursor = end;
  }

  if (cursor < text.length) {
    segments.push({ kind: "text", text: text.slice(cursor) });
  }

  return segments;
}
