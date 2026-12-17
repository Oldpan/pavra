import {
  pavraFamilyChatConnectionLabel,
  pavraFamilyChatCopy,
} from "@t3tools/shared/pavra/familyChatCopy";
import { T, useMessages } from "gt-react";
import { BotIcon, ListChecksIcon } from "lucide-react";

import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";

export function FamilyTasksPlaceholder({
  chatSupported,
  onAskPavra,
}: {
  readonly chatSupported: boolean;
  readonly onAskPavra: () => void;
}) {
  const m = useMessages();
  const copy = pavraFamilyChatCopy(m);

  return (
    <div className="scrollbar-gutter-both flex min-h-0 flex-1 items-center justify-center overflow-y-auto p-6">
      <div className="grid w-full max-w-md justify-items-center gap-4 text-center">
        <span
          aria-hidden
          className="inline-flex size-12 items-center justify-center rounded-2xl border border-border/80 bg-muted/40 text-muted-foreground"
        >
          <ListChecksIcon className="size-6" />
        </span>
        <div className="space-y-1.5">
          <h2 className="text-base font-semibold text-foreground">{copy.tasksTab}</h2>
          <p className="text-sm leading-relaxed text-muted-foreground">{copy.tasksComingSoon}</p>
        </div>

        {!chatSupported ? (
          <div className="w-full text-start">
            <Alert variant="info">
              <AlertDescription>
                {pavraFamilyChatConnectionLabel("unsupported", m)}
              </AlertDescription>
            </Alert>
          </div>
        ) : null}

        <Button type="button" size="sm" disabled={!chatSupported} onClick={onAskPavra}>
          <BotIcon aria-hidden />
          {copy.askPavra}
        </Button>

        <p className="text-xs text-muted-foreground">
          <T>Start a direct chat with Pavra anytime while shared task tracking rolls out.</T>
        </p>
      </div>
    </div>
  );
}
