export const SWIPE_TIMESTAMP_FULL_WIDTH = 60;
export const SWIPE_TIMESTAMP_MAX_DRAG = 84;
export const SWIPE_TIMESTAMP_HAPTIC_THRESHOLD = -48;
export const SWIPE_TIMESTAMP_GUTTER_WIDTH = 68;
export const SWIPE_TIMESTAMP_RESISTANCE = 0.25;

/**
 * Clamp and damp horizontal drag for the swipe timestamp reveal.
 * Tracks 1:1 up to -60dp, then applies soft rubber-band resistance up to -84dp.
 */
export function clampSwipeTimestampDrag(translationX: number): number {
  "worklet";
  if (translationX >= 0) return 0;
  if (translationX >= -SWIPE_TIMESTAMP_FULL_WIDTH) return translationX;
  const extra = translationX + SWIPE_TIMESTAMP_FULL_WIDTH;
  return Math.max(
    -SWIPE_TIMESTAMP_MAX_DRAG,
    -SWIPE_TIMESTAMP_FULL_WIDTH + extra * SWIPE_TIMESTAMP_RESISTANCE,
  );
}

/** Reveal progress in [0, 1] for fading/sliding the edge timestamp label into view. */
export function swipeTimestampRevealProgress(dragX: number): number {
  "worklet";
  if (dragX >= 0) return 0;
  return Math.min(1, -dragX / 52);
}

const clockFormatterCache = new Map<string, Intl.DateTimeFormat>();

/** Format a compact clock timestamp (e.g. "14:23" or "2:23 PM") matching the system 24h setting. */
export function formatSwipeClockTime(input: string, locale?: string, is24Hour?: boolean): string {
  const ms = Date.parse(input);
  if (!Number.isFinite(ms)) return "";
  const key = `${locale ?? ""}:${is24Hour === undefined ? "auto" : String(is24Hour)}`;
  let formatter = clockFormatterCache.get(key);
  if (!formatter) {
    const options: Intl.DateTimeFormatOptions = {
      hour: "numeric",
      minute: "2-digit",
      ...(is24Hour !== undefined ? { hour12: !is24Hour } : {}),
    };
    try {
      formatter = new Intl.DateTimeFormat(locale, options);
    } catch {
      formatter = new Intl.DateTimeFormat(undefined, options);
    }
    clockFormatterCache.set(key, formatter);
  }
  return formatter.format(ms);
}
