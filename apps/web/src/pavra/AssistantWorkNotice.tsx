import {
  type AssistantSession,
  type routineFailures,
} from "@t3tools/client-runtime/pavra/workspace";
import { pavraJournalCopy } from "@t3tools/shared/pavra/journalCopy";
import { pavraWorkCopy } from "@t3tools/shared/pavra/workCopy";
import { useMessages } from "gt-react";
import { useState, useRef } from "react";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "~/components/ui/button";

export function AssistantWorkNotice({
  session,
  issue,
  revision,
}: {
  readonly session: AssistantSession;
  readonly issue: ReturnType<typeof routineFailures>[number];
  readonly revision: number;
}) {
  const m = useMessages();
  const copy = pavraJournalCopy(m);
  const work = pavraWorkCopy(m);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const busy = useRef(false);
  const update = useAtomCommand(projectEnvironment.pavraUpdateRoutine, { reportFailure: false });
  const { routine, at } = issue;
  const open = () => session.openWork?.({ text: "", routineId: routine.id });
  const title = work.failed + " · " + routine.machineName + " · " + routine.text;
  const acknowledge = async () => {
    if (busy.current || !session.routinesSupported) return;
    busy.current = true;
    setPending(true);
    const result = await update({
      environmentId: session.threadRef.environmentId,
      input: {
        threadId: session.threadRef.threadId,
        revision,
        change: { action: "acknowledge", id: routine.id, at },
      },
    });
    setError(result._tag !== "Success");
    busy.current = false;
    setPending(false);
  };
  return (
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2">
      <button
        type="button"
        onClick={open}
        className="min-h-11 min-w-0 flex-1 basis-36 cursor-pointer text-start text-sm font-medium text-warning-foreground"
      >
        <span className="line-clamp-2 wrap-anywhere" dir="auto">
          {title}
        </span>
      </button>
      <Button variant="ghost-muted" size="sm" disabled={pending} onClick={() => void acknowledge()}>
        {copy.acknowledge}
      </Button>
      {error && (
        <p role="alert" className="w-full text-xs text-destructive-foreground">
          {work.error}
        </p>
      )}
    </div>
  );
}
