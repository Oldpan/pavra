import { useEffect, useState } from "react";

export const PERSONAL_PENDING_DIM_MS = 2_500;
export const PERSONAL_PENDING_LABEL_MS = 5_000;

export type PersonalPendingPhase = "fresh" | "dimmed" | "stillSending";

export function derivePendingPhase(elapsedMs: number): PersonalPendingPhase {
  if (elapsedMs >= PERSONAL_PENDING_LABEL_MS) return "stillSending";
  if (elapsedMs >= PERSONAL_PENDING_DIM_MS) return "dimmed";
  return "fresh";
}

function elapsedSince(createdAtIso: string): number {
  const startMs = Date.parse(createdAtIso);
  return Number.isFinite(startMs) ? Math.max(0, Date.now() - startMs) : 0;
}

/** Delays pending bubble feedback (dimmed at 2.5s, label at 5s); zero timers once settled. */
export function usePersonalPendingPhase(
  isPending: boolean,
  createdAtIso: string,
): PersonalPendingPhase {
  const [timed, setTimed] = useState<{
    readonly key: string;
    readonly phase: PersonalPendingPhase;
  }>(() => ({
    key: createdAtIso,
    phase: isPending ? derivePendingPhase(elapsedSince(createdAtIso)) : "fresh",
  }));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Syncs 2.5s and 5s delayed pending timers while a message is unacknowledged.
  useEffect(() => {
    if (!isPending) return;
    const elapsed = elapsedSince(createdAtIso);
    const timers: ReturnType<typeof setTimeout>[] = [];
    if (elapsed >= PERSONAL_PENDING_LABEL_MS) {
      timers.push(setTimeout(() => setTimed({ key: createdAtIso, phase: "stillSending" }), 0));
    } else {
      if (elapsed >= PERSONAL_PENDING_DIM_MS) {
        timers.push(setTimeout(() => setTimed({ key: createdAtIso, phase: "dimmed" }), 0));
      } else {
        timers.push(
          setTimeout(
            () => setTimed({ key: createdAtIso, phase: "dimmed" }),
            PERSONAL_PENDING_DIM_MS - elapsed,
          ),
        );
      }
      timers.push(
        setTimeout(
          () => setTimed({ key: createdAtIso, phase: "stillSending" }),
          PERSONAL_PENDING_LABEL_MS - elapsed,
        ),
      );
    }
    return () => {
      for (const timer of timers) clearTimeout(timer);
    };
  }, [createdAtIso, isPending]);

  if (!isPending) return "fresh";
  return timed.key === createdAtIso ? timed.phase : "fresh";
}
