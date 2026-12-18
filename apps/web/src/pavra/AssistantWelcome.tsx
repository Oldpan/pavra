import { pavraAssistantUiCopy } from "@t3tools/shared/pavra/assistantUiCopy";
import { useMessages } from "gt-react";
import { CalendarDaysIcon, MonitorIcon, UserRoundIcon } from "lucide-react";

import { AssistantAvatar } from "./AssistantAvatar";
import { useAssistantActions } from "./AssistantActions";
import { Button } from "~/components/ui/button";
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from "~/components/ui/empty";

export interface AssistantWelcomeProps {
  readonly showMachines: boolean;
  readonly onPickPrompt: (prompt: string) => void;
}

export function AssistantWelcome({ showMachines, onPickPrompt }: AssistantWelcomeProps) {
  const m = useMessages();
  const copy = pavraAssistantUiCopy(m);
  const actions = useAssistantActions();
  const starters = [
    { key: "plan", icon: CalendarDaysIcon, label: copy.plan, prompt: copy.planPrompt },
    {
      key: "preferences",
      icon: UserRoundIcon,
      label: copy.preferences,
      prompt: copy.preferencesPrompt,
    },
    ...(showMachines
      ? [{ key: "machines", icon: MonitorIcon, label: copy.machines, prompt: copy.machinesPrompt }]
      : []),
  ];

  return (
    <Empty size="compact">
      {!actions && (
        <EmptyMedia>
          <AssistantAvatar className="size-16 rounded-2xl" />
        </EmptyMedia>
      )}
      <EmptyHeader>
        <EmptyTitle>{copy.welcome}</EmptyTitle>
      </EmptyHeader>
      <EmptyContent className="max-w-lg">
        <div className="flex w-full flex-wrap items-center justify-center gap-2">
          {starters.map((starter, index) => (
            <div
              key={starter.key}
              data-pavra-page-enter=""
              style={{ animationDelay: `${index * 45}ms` }}
            >
              <Button
                size="sm-multiline"
                variant="outline"
                onClick={() => onPickPrompt(starter.prompt)}
              >
                <starter.icon aria-hidden />
                <span>{starter.label}</span>
              </Button>
            </div>
          ))}
        </div>
      </EmptyContent>
    </Empty>
  );
}
