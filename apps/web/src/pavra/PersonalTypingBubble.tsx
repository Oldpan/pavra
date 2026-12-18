import { useGT } from "gt-react";
import { useEffect, useState } from "react";

const TYPING_SHOW_DELAY_MS = 180;

/**
 * Left-aligned personal assistant typing bubble with a 180ms anti-flash delay and
 * three compositor-animated breathing dots. Only mounts while actively working.
 */
export function PersonalTypingBubble() {
  const gt = useGT();
  const [visible, setVisible] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Avoid flashing the typing indicator for sub-180ms responses.
  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(true), TYPING_SHOW_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, []);

  if (!visible) return null;

  return (
    <div className="flex items-start px-0.5 py-1 sm:px-1" data-pavra-typing-bubble="true">
      <div
        role="status"
        aria-label={gt`Thinking`}
        className="inline-flex items-center gap-1.5 rounded-3xl bg-card px-4 py-3 text-muted-foreground shadow-2xs ring-1 ring-inset ring-border/75 dark:bg-foreground/12 dark:shadow-none dark:ring-0"
      >
        <span
          aria-hidden="true"
          data-pavra-typing-dot=""
          className="size-1.5 rounded-full bg-current"
          style={{ animationDelay: "0ms" }}
        />
        <span
          aria-hidden="true"
          data-pavra-typing-dot=""
          className="size-1.5 rounded-full bg-current"
          style={{ animationDelay: "160ms" }}
        />
        <span
          aria-hidden="true"
          data-pavra-typing-dot=""
          className="size-1.5 rounded-full bg-current"
          style={{ animationDelay: "320ms" }}
        />
      </div>
    </div>
  );
}
