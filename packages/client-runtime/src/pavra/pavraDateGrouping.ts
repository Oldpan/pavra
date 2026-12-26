import * as DateTime from "effect/DateTime";

export interface DateGroup<T> {
  readonly key: string;
  readonly label: string;
  readonly items: readonly T[];
}

export interface DateGroupLabels {
  readonly today: string;
  readonly yesterday: string;
  readonly undated: string;
}

function localDayKey(
  ms: number,
  timeZone?: string,
): { readonly key: string; readonly year: number; readonly dayIndex: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(ms);
  const year = Number(parts.find((part) => part.type === "year")?.value ?? "0");
  const month = Number(parts.find((part) => part.type === "month")?.value ?? "1");
  const day = Number(parts.find((part) => part.type === "day")?.value ?? "1");
  const key = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const dayIndex = Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
  return { key, year, dayIndex };
}

function formatDayLabel(
  ms: number,
  info: { readonly year: number; readonly dayIndex: number },
  today: { readonly year: number; readonly dayIndex: number },
  options: {
    readonly locale?: string | undefined;
    readonly timeZone?: string | undefined;
    readonly labels: DateGroupLabels;
  },
): string {
  if (info.dayIndex === today.dayIndex) return options.labels.today;
  if (info.dayIndex === today.dayIndex - 1) return options.labels.yesterday;
  try {
    return new Intl.DateTimeFormat(options.locale, {
      timeZone: options.timeZone,
      month: "short",
      day: "numeric",
      ...(info.year !== today.year ? { year: "numeric" } : {}),
    }).format(ms);
  } catch {
    return DateTime.formatIso(DateTime.makeUnsafe(ms)).slice(0, 10);
  }
}

export function groupEntriesByDate<T>(
  entries: ReadonlyArray<T>,
  getIso: (entry: T) => string | null | undefined,
  options: {
    readonly nowMs?: number | undefined;
    readonly locale?: string | undefined;
    readonly timeZone?: string | undefined;
    readonly labels: DateGroupLabels;
  },
): readonly DateGroup<T>[] {
  const nowMs = options.nowMs ?? DateTime.toEpochMillis(DateTime.nowUnsafe());
  const today = localDayKey(nowMs, options.timeZone);
  const buckets = new Map<string, { label: string; latestMs: number; items: T[] }>();
  const undated: T[] = [];

  for (const entry of entries) {
    const raw = getIso(entry);
    const ms = raw ? Date.parse(raw) : Number.NaN;
    if (!Number.isFinite(ms)) {
      undated.push(entry);
      continue;
    }
    const info = localDayKey(ms, options.timeZone);
    const existing = buckets.get(info.key);
    if (existing) {
      existing.items.push(entry);
      if (ms > existing.latestMs) existing.latestMs = ms;
    } else {
      buckets.set(info.key, {
        label: formatDayLabel(ms, info, today, options),
        latestMs: ms,
        items: [entry],
      });
    }
  }

  const groups: DateGroup<T>[] = [...buckets.entries()]
    .sort(([, left], [, right]) => right.latestMs - left.latestMs)
    .map(([key, bucket]) => ({
      key,
      label: bucket.label,
      items: bucket.items,
    }));

  if (undated.length > 0) {
    groups.push({ key: "undated", label: options.labels.undated, items: undated });
  }
  return groups;
}

/**
 * Muse 16.1 `hatchGoalDateGrouping`: groups completed goals by local calendar month (newest first).
 */
export function groupCompletedGoalsByMonth<T>(
  entries: ReadonlyArray<T>,
  getIso: (entry: T) => string | null | undefined,
  options: {
    readonly locale?: string | undefined;
    readonly timeZone?: string | undefined;
    readonly undatedLabel: string;
  },
): readonly DateGroup<T>[] {
  const buckets = new Map<string, { label: string; latestMs: number; items: T[] }>();
  const undated: T[] = [];

  for (const entry of entries) {
    const raw = getIso(entry);
    const ms = raw ? Date.parse(raw) : Number.NaN;
    if (!Number.isFinite(ms)) {
      undated.push(entry);
      continue;
    }
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: options.timeZone,
      year: "numeric",
      month: "2-digit",
    }).formatToParts(ms);
    const year = Number(parts.find((p) => p.type === "year")?.value ?? "0");
    const month = Number(parts.find((p) => p.type === "month")?.value ?? "1");
    const key = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`;
    let label: string;
    try {
      label = new Intl.DateTimeFormat(options.locale, {
        timeZone: options.timeZone,
        year: "numeric",
        month: "long",
      }).format(ms);
    } catch {
      label = key;
    }
    const existing = buckets.get(key);
    if (existing) {
      existing.items.push(entry);
      if (ms > existing.latestMs) existing.latestMs = ms;
    } else {
      buckets.set(key, { label, latestMs: ms, items: [entry] });
    }
  }

  const groups: DateGroup<T>[] = [...buckets.entries()]
    .sort(([leftKey], [rightKey]) => rightKey.localeCompare(leftKey))
    .map(([key, bucket]) => ({
      key,
      label: bucket.label,
      items: bucket.items,
    }));

  if (undated.length > 0) {
    groups.push({ key: "undated", label: options.undatedLabel, items: undated });
  }
  return groups;
}
