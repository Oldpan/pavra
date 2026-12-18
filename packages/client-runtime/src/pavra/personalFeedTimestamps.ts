export const PERSONAL_FEED_TIMESTAMP_GAP_MS = 30 * 60 * 1000;

export interface PersonalTimestampRowCandidate {
  readonly id: string;
  readonly createdAt: string;
  readonly isVisibleMessage: boolean;
}

/** Returns row IDs that begin a new centered time group (first message, day change, or 30m gap). */
export function computePersonalTimestampRowIds(
  rows: ReadonlyArray<PersonalTimestampRowCandidate>,
  options?: { readonly gapMs?: number; readonly timeZone?: string },
): ReadonlySet<string> {
  const gapMs = options?.gapMs ?? PERSONAL_FEED_TIMESTAMP_GAP_MS;
  const formatter = new Intl.DateTimeFormat("en-CA", { timeZone: options?.timeZone });
  const shown = new Set<string>();
  let previousMs: number | null = null;
  let previousDay: string | null = null;

  for (const row of rows) {
    if (!row.isVisibleMessage) continue;
    const ms = Date.parse(row.createdAt);
    if (!Number.isFinite(ms)) continue;
    const day = formatter.format(ms);
    if (previousMs === null || day !== previousDay || ms - previousMs >= gapMs) {
      shown.add(row.id);
    }
    previousMs = ms;
    previousDay = day;
  }

  return shown;
}
