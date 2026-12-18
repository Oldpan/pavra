const PERSONAL_BUBBLE_GROUP_GAP_MS = 2 * 60 * 1000;
export const PERSONAL_BUBBLE_BASE_RADIUS = 22;
export const PERSONAL_BUBBLE_GROUP_RADIUS = 6;
export const PERSONAL_BUBBLE_GROUP_GAP_PX = 4;
export const PERSONAL_BUBBLE_TURN_GAP_PX = 16;
export const PERSONAL_BUBBLE_REACTION_CLEARANCE_PX = 18;

export type PersonalBubbleSide = "user" | "assistant";
export type PersonalBubbleGroupPosition = "single" | "first" | "middle" | "last";

export interface PersonalBubbleRadii {
  readonly topLeft: number;
  readonly topRight: number;
  readonly bottomLeft: number;
  readonly bottomRight: number;
}

export interface PersonalBubbleCandidate {
  readonly id: string;
  readonly side: PersonalBubbleSide | null;
  readonly createdAt: string;
  readonly isGroupable?: boolean;
  readonly hasTimestampBefore?: boolean;
  readonly hasReaction?: boolean;
  readonly isReply?: boolean;
  readonly senderKey?: string;
}

export interface PersonalBubbleLayout {
  readonly groupedWithPrevious: boolean;
  readonly groupedWithNext: boolean;
  readonly groupPosition: PersonalBubbleGroupPosition;
  readonly radii: PersonalBubbleRadii;
  readonly marginBottomPx: number;
}

function resolvePersonalBubbleRadii(input: {
  readonly side: PersonalBubbleSide;
  readonly groupedWithPrevious: boolean;
  readonly groupedWithNext: boolean;
}): PersonalBubbleRadii {
  const base = PERSONAL_BUBBLE_BASE_RADIUS;
  const tight = PERSONAL_BUBBLE_GROUP_RADIUS;
  if (input.side === "user") {
    return {
      topLeft: base,
      topRight: input.groupedWithPrevious ? tight : base,
      bottomLeft: base,
      bottomRight: input.groupedWithNext ? tight : base,
    };
  }
  return {
    topLeft: input.groupedWithPrevious ? tight : base,
    topRight: base,
    bottomLeft: input.groupedWithNext ? tight : base,
    bottomRight: base,
  };
}

function canGroupAdjacent(
  previous: PersonalBubbleCandidate,
  next: PersonalBubbleCandidate,
  gapMs: number,
): boolean {
  if (previous.side === null || next.side === null || previous.side !== next.side) return false;
  if (previous.isGroupable === false || next.isGroupable === false) return false;
  if (next.hasTimestampBefore === true) return false;
  if (previous.hasReaction === true) return false;
  if (next.isReply === true) return false;
  if (
    (previous.senderKey !== undefined || next.senderKey !== undefined) &&
    previous.senderKey !== next.senderKey
  ) {
    return false;
  }
  const prevMs = Date.parse(previous.createdAt);
  const nextMs = Date.parse(next.createdAt);
  if (!Number.isFinite(prevMs) || !Number.isFinite(nextMs)) return false;
  const delta = nextMs - prevMs;
  return delta >= 0 && delta < gapMs;
}

/** Computes symmetric 22px bubbles that taper adjacent corners to 6px inside 2-minute same-sender runs. */
export function computePersonalBubbleLayout(
  rows: ReadonlyArray<PersonalBubbleCandidate>,
  options?: { readonly gapMs?: number; readonly turnGapPx?: number },
): ReadonlyMap<string, PersonalBubbleLayout> {
  const gapMs = options?.gapMs ?? PERSONAL_BUBBLE_GROUP_GAP_MS;
  const turnGapPx = options?.turnGapPx ?? PERSONAL_BUBBLE_TURN_GAP_PX;
  const result = new Map<string, PersonalBubbleLayout>();
  const groupedPrev = rows.map((row, index) => {
    const previous = index > 0 ? rows[index - 1] : undefined;
    return previous !== undefined && canGroupAdjacent(previous, row, gapMs);
  });

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    if (row.side === null) continue;
    const groupedWithPrevious = groupedPrev[index] === true;
    const groupedWithNext = index + 1 < rows.length && groupedPrev[index + 1] === true;
    const groupPosition: PersonalBubbleGroupPosition =
      groupedWithPrevious && groupedWithNext
        ? "middle"
        : groupedWithPrevious
          ? "last"
          : groupedWithNext
            ? "first"
            : "single";
    const baseMargin = groupedWithNext ? PERSONAL_BUBBLE_GROUP_GAP_PX : turnGapPx;
    const marginBottomPx =
      row.hasReaction === true
        ? Math.max(baseMargin, PERSONAL_BUBBLE_REACTION_CLEARANCE_PX)
        : baseMargin;
    result.set(row.id, {
      groupedWithPrevious,
      groupedWithNext,
      groupPosition,
      radii: resolvePersonalBubbleRadii({
        side: row.side,
        groupedWithPrevious,
        groupedWithNext,
      }),
      marginBottomPx,
    });
  }

  return result;
}
