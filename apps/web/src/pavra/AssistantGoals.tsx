import {
  applyGoalAction,
  defaultGoalSchedule,
  goalActions,
  goalGroups,
  localGoalTime,
  parseLocalGoalTime,
  reminderLabel,
  toggleGoal,
  type AssistantGoal,
  type AssistantSession,
} from "@t3tools/client-runtime/pavra/workspace";
import type { PavraGoalSchedule } from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useMessages } from "gt-react";
import {
  BellIcon,
  CheckSquare2Icon,
  ClockPlusIcon,
  EllipsisIcon,
  FolderIcon,
  SquareIcon,
} from "lucide-react";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { cn } from "~/lib/utils";
import { GoalLinkedTasks } from "./AssistantGoalTasks";

export function AssistantGoals({ session }: { readonly session: AssistantSession }) {
  const copy = pavraWorkspaceCopy(useMessages());
  const [limit, setLimit] = useState(12);
  return [false, true].map((completed) => {
    const groups = goalGroups(session.workspace, completed);
    if (!groups.length) return null;
    return (
      <div key={String(completed)} className="mb-6">
        <h3
          className={cn(
            "mb-2 flex items-center gap-2 text-sm font-medium",
            completed ? "text-muted-foreground" : "text-success-foreground",
          )}
        >
          <span className="size-2 rounded-full bg-current" />
          {completed ? copy.done : copy.tracking}
          <span className="text-xs tabular-nums text-muted-foreground">{groups.length}</span>
        </h3>
        {groups.slice(0, limit).map(({ goal, subgoals, done, locked }) => (
          <div key={goal.id}>
            <GoalRow
              session={session}
              goal={goal}
              locked={locked}
              progress={subgoals.length ? done + " / " + subgoals.length : null}
            />
            {subgoals.length > 0 && (
              <div className="mb-2 ml-4 border-l border-border pl-2">
                {subgoals.map((child) => (
                  <GoalRow
                    key={child.id}
                    session={session}
                    goal={child}
                    locked={completed}
                    progress={null}
                  />
                ))}
              </div>
            )}
          </div>
        ))}
        {groups.length > limit && (
          <Button variant="ghost-muted" onClick={() => setLimit(limit + 12)}>
            {copy.more}
          </Button>
        )}
      </div>
    );
  });
}

function GoalRow({
  session,
  goal,
  locked,
  progress,
}: {
  readonly session: AssistantSession;
  readonly goal: AssistantGoal;
  readonly locked: boolean;
  readonly progress: string | null;
}) {
  const copy = pavraWorkspaceCopy(useMessages());
  const locale = useFormattingLocale();
  const [pending, setPending] = useState(false);
  const actions = goalActions(session, goal);
  const space = !goal.parentId && session.workspace.spaces.find((s) => s.id === goal.spaceId);
  const reminder = reminderLabel(goal, copy, locale);
  const reason = locked ? (goal.parentId ? copy.reopenParent : copy.finishChildren) : null;
  const source = goal.source;
  const submit = async (action: (typeof actions)[number] | "toggle") => {
    if (pending) return;
    setPending(true);
    await Promise.resolve(
      action === "toggle"
        ? session.save(toggleGoal(goal))
        : applyGoalAction(session, goal, action, copy),
    ).finally(() => setPending(false));
  };
  return (
    <div className="flex items-start gap-2 py-2">
      <Button
        size="icon"
        variant="ghost-muted"
        disabled={locked || pending}
        aria-label={(reason ?? (goal.completed ? copy.reopen : copy.markDone)) + " · " + goal.title}
        onClick={() => void submit("toggle")}
      >
        {goal.completed ? <CheckSquare2Icon /> : <SquareIcon />}
      </Button>
      <div className="min-w-0 flex-1 pt-1">
        <button
          type="button"
          className="block w-full cursor-pointer text-start wrap-anywhere"
          onClick={() => session.edit({ type: "goal", goal })}
        >
          <span
            className={cn(
              goal.parentId ? "text-sm" : "font-medium",
              goal.completed && "text-muted-foreground line-through",
            )}
          >
            {goal.title}
          </span>
          {goal.detail && (
            <span className="mt-1 line-clamp-3 text-sm/5 text-muted-foreground">{goal.detail}</span>
          )}
          {(space || progress) && (
            <span className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              {progress && <span className="tabular-nums">{progress}</span>}
              {space && (
                <span className="inline-flex min-w-0 items-center gap-1">
                  <FolderIcon className="size-3 shrink-0" />
                  <span className="truncate">{space.title}</span>
                </span>
              )}
            </span>
          )}
          {reminder && (
            <span
              className={cn(
                "mt-1 flex items-baseline gap-1 text-xs/5",
                goal.followUp?.state === "due"
                  ? "text-warning-foreground"
                  : "text-muted-foreground",
              )}
            >
              <BellIcon className="size-3 shrink-0" />
              {reminder}
            </span>
          )}
        </button>
        {source && (
          <Button
            size="xs"
            variant="link"
            onClick={() => session.openSource(source, goal.detail || goal.title)}
          >
            {copy.source}
          </Button>
        )}
        <GoalLinkedTasks session={session} goalId={goal.id} />
      </div>
      <Menu>
        <MenuTrigger
          render={
            <Button
              size="icon"
              variant="ghost-muted"
              disabled={pending}
              aria-label={copy.goalActions + " · " + goal.title}
            />
          }
        >
          <EllipsisIcon />
        </MenuTrigger>
        <MenuPopup align="end">
          {actions.map((action) => (
            <MenuItem key={action} onClick={() => void submit(action)}>
              {copy[action]}
            </MenuItem>
          ))}
        </MenuPopup>
      </Menu>
    </div>
  );
}

export function GoalScheduleEditor({
  goal,
  schedule,
  onChange,
  invalid,
}: {
  readonly goal: AssistantGoal | null;
  readonly schedule: PavraGoalSchedule | null;
  readonly onChange: (value: PavraGoalSchedule | null) => void;
  readonly invalid: boolean;
}) {
  const copy = pavraWorkspaceCopy(useMessages());
  const locale = useFormattingLocale();
  if (goal?.completed) return null;
  const label = goal && reminderLabel(goal, copy, locale);
  return (
    <div className="grid min-w-0 gap-2">
      {!schedule && label && <p className="text-sm text-muted-foreground wrap-anywhere">{label}</p>}
      {!goal?.followUpElsewhere && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {schedule ? (
            <>
              <span className="text-sm font-medium">{copy.startAt}</span>
              <Button size="sm" variant="ghost-muted" onClick={() => onChange(null)}>
                {copy.undoSchedule}
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              variant="outline"
              onClick={() => onChange(defaultGoalSchedule(Date.now(), goal?.followUp))}
            >
              <BellIcon />
              {goal?.followUp ? copy.reschedule : copy.schedule}
            </Button>
          )}
        </div>
      )}
      {schedule && (
        <>
          <Input
            type="datetime-local"
            aria-label={copy.startAt}
            aria-invalid={invalid}
            value={localGoalTime(schedule.startAt)}
            onChange={(e) =>
              onChange({ ...schedule, startAt: parseLocalGoalTime(e.currentTarget.value) })
            }
          />
          <div className="flex flex-wrap gap-1">
            {(["once", "daily", "weekly"] as const).map((repeat) => (
              <Button
                key={repeat}
                variant={schedule.repeat === repeat ? "outline" : "ghost-muted"}
                size="sm-touch"
                aria-pressed={schedule.repeat === repeat}
                onClick={() => onChange({ ...schedule, repeat })}
              >
                {copy[repeat]}
              </Button>
            ))}
          </div>
          {invalid && (
            <p role="alert" className="text-sm text-destructive-foreground">
              {copy.futureTime}
            </p>
          )}
          <p className="text-xs leading-relaxed text-muted-foreground">
            {schedule.timeZone} · {copy.reminderHint}
          </p>
        </>
      )}
    </div>
  );
}

export function GoalNotice({
  session,
  goal,
}: {
  readonly session: AssistantSession;
  readonly goal: AssistantGoal;
}) {
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const [pending, setPending] = useState(false);
  const respond = async (action: "snooze" | "acknowledge") => {
    if (pending) return;
    setPending(true);
    await Promise.resolve(applyGoalAction(session, goal, action, copy)).finally(() =>
      setPending(false),
    );
  };
  return (
    <div className="@container flex min-w-0 flex-1 items-center gap-1">
      <button
        type="button"
        className="flex min-h-10 min-w-0 flex-1 cursor-pointer items-center gap-2 text-start text-sm"
        aria-live="polite"
        onClick={() => session.edit({ type: "goal", goal })}
      >
        <BellIcon className="size-4 shrink-0 text-warning-foreground" />
        <span className="truncate">
          <span className="hidden @md:inline">{copy.due} · </span>
          {goal.title}
        </span>
      </button>
      <SharedTooltipTrigger
        label={copy.snooze}
        render={
          <Button
            variant="ghost-muted"
            size="sm"
            disabled={pending}
            aria-label={copy.snooze}
            onClick={() => void respond("snooze")}
          />
        }
      >
        <ClockPlusIcon />
        <span className="@md:hidden">{formatDuration(3_600_000, m)}</span>
        <span className="hidden @md:inline">{copy.snooze}</span>
      </SharedTooltipTrigger>
      <Button
        variant="outline"
        size="sm"
        disabled={pending}
        onClick={() => void respond("acknowledge")}
      >
        {copy.acknowledge}
      </Button>
    </div>
  );
}
