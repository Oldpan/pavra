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
import { formatProposalSchedule } from "@t3tools/client-runtime/pavra/planReview";
import {
  goalTrackingFor,
  watchTimeFields,
  watchTimeInstant,
} from "@t3tools/client-runtime/pavra/tracking";
import type { PavraGoalCheck, PavraGoalSchedule } from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { pavraTrackingCopy } from "@t3tools/shared/pavra/trackingCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useMessages } from "gt-react";
import {
  ActivityIcon,
  BellIcon,
  BotIcon,
  CheckSquare2Icon,
  ClockPlusIcon,
  EllipsisIcon,
  FolderIcon,
  SquareIcon,
} from "lucide-react";
import { useRef, useState } from "react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { cn } from "~/lib/utils";
import { GoalLinkedTasks } from "./AssistantGoalTasks";

const PROGRESS_BADGE_VARIANT = {
  onTrack: "success",
  atRisk: "warning",
  behind: "error",
} as const satisfies Record<PavraGoalCheck["progress"], "success" | "warning" | "error">;

export function GoalProgressBadge({ progress }: { readonly progress: PavraGoalCheck["progress"] }) {
  const tcopy = pavraTrackingCopy(useMessages());
  return (
    <Badge size="sm" variant={PROGRESS_BADGE_VARIANT[progress]}>
      {tcopy[progress]}
    </Badge>
  );
}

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
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const tcopy = pavraTrackingCopy(m);
  const locale = useFormattingLocale();
  const [pending, setPending] = useState(false);
  const inFlightRef = useRef(false);
  const actions = goalActions(session, goal);
  const hasTracking = session.workspace.tracking?.threadId === session.threadRef.threadId;
  const tracking = hasTracking ? goalTrackingFor(session, goal.id) : null;
  const watch = tracking?.watch ?? null;
  const latestCheck = goal.completed ? null : (tracking?.latest ?? null);
  const nextWatchLabel =
    watch && !watch.paused
      ? formatProposalSchedule(
          { ...watch.schedule, startAt: watch.nextAt },
          copy[watch.schedule.repeat],
          locale,
        )
      : null;
  const space = !goal.parentId && session.workspace.spaces.find((s) => s.id === goal.spaceId);
  const reminder = reminderLabel(goal, copy, locale);
  const reason = locked ? (goal.parentId ? copy.reopenParent : copy.finishChildren) : null;
  const source = goal.source;
  const openGoal = () => {
    if (session.openGoal) session.openGoal(goal.id);
    else session.edit({ type: "goal", goal });
  };
  const submit = async (action: (typeof actions)[number] | "toggle") => {
    if (inFlightRef.current || pending) return;
    inFlightRef.current = true;
    setPending(true);
    await Promise.resolve(
      action === "toggle"
        ? session.save(toggleGoal(goal))
        : applyGoalAction(session, goal, action, copy),
    );
    inFlightRef.current = false;
    setPending(false);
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
          onClick={openGoal}
        >
          <span
            dir="auto"
            className={cn(
              goal.parentId ? "text-sm" : "font-medium",
              goal.completed && "text-muted-foreground line-through",
            )}
          >
            {goal.title}
          </span>
          {goal.detail && (
            <span dir="auto" className="mt-1 line-clamp-3 text-sm/5 text-muted-foreground">
              {goal.detail}
            </span>
          )}
          {(space || progress || goal.suggested) && (
            <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
              {progress && <span className="tabular-nums">{progress}</span>}
              {space && (
                <span className="inline-flex min-w-0 items-center gap-1">
                  <FolderIcon aria-hidden className="size-3 shrink-0" />
                  <span className="truncate">{space.title}</span>
                </span>
              )}
              {goal.suggested && (
                <span className="inline-flex min-w-0 items-center gap-1 text-info-foreground">
                  <BotIcon className="size-3.5 shrink-0" aria-hidden />
                  <span className="wrap-anywhere">{tcopy.suggested}</span>
                </span>
              )}
            </span>
          )}
          {(latestCheck || watch) && (
            <span className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
              {latestCheck && <GoalProgressBadge progress={latestCheck.progress} />}
              {watch?.alertAt && !watch.paused && (
                <span className="inline-flex items-center gap-1 font-medium text-warning-foreground">
                  <ActivityIcon aria-hidden className="size-3 shrink-0" />
                  {tcopy.alerts}
                </span>
              )}
              {watch?.paused && <span className="text-muted-foreground">{tcopy.inactive}</span>}
              {!latestCheck && !watch?.alertAt && nextWatchLabel && (
                <span className="text-muted-foreground">
                  {tcopy.next} · {nextWatchLabel.repeatLabel} · {nextWatchLabel.formattedTime}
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
              <BellIcon aria-hidden className="size-3 shrink-0" />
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
          {session.openGoal && <MenuItem onClick={openGoal}>{tcopy.detail}</MenuItem>}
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

const DEFAULT_REPEATS = ["once", "daily", "weekly"] as const;

function WatchTimeFields({
  schedule,
  label,
  invalid,
  onChange,
}: {
  readonly schedule: PavraGoalSchedule;
  readonly label: string;
  readonly invalid: boolean;
  readonly onChange: (value: PavraGoalSchedule) => void;
}) {
  const copy = pavraWorkspaceCopy(useMessages());
  // A cleared field or a daylight saving gap must not erase the other half.
  const [partial, setPartial] = useState<{ date: string; time: string } | null>(null);
  const local = watchTimeFields(schedule);
  const date = local ? local.slice(0, 10) : (partial?.date ?? "");
  const time = local ? local.slice(11) : (partial?.time ?? "");
  const change = (date: string, time: string) => {
    const startAt = watchTimeInstant(date + "T" + time, schedule.timeZone);
    setPartial(startAt ? null : { date, time });
    onChange({ ...schedule, startAt });
  };
  return (
    <div role="group" aria-label={label} className="@container grid min-w-0 grid-cols-1 gap-2">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      <div className="grid min-w-0 grid-cols-1 gap-2 @min-[23rem]:grid-cols-2">
        <Input
          type="date"
          aria-label={copy.date}
          aria-invalid={invalid}
          value={date}
          onChange={(event) => change(event.currentTarget.value, time)}
        />
        <Input
          type="time"
          aria-label={copy.time}
          aria-invalid={invalid}
          value={time}
          onChange={(event) => change(date, event.currentTarget.value)}
        />
      </div>
    </div>
  );
}

export function GoalScheduleEditor({
  goal,
  schedule,
  onChange,
  invalid,
  repeats = DEFAULT_REPEATS,
  embedded = false,
  timeLabel,
}: {
  readonly goal: AssistantGoal | null;
  readonly schedule: PavraGoalSchedule | null;
  readonly onChange: (value: PavraGoalSchedule | null) => void;
  readonly invalid: boolean;
  readonly repeats?: readonly PavraGoalSchedule["repeat"][];
  readonly embedded?: boolean;
  readonly timeLabel?: string;
}) {
  const copy = pavraWorkspaceCopy(useMessages());
  const locale = useFormattingLocale();
  if (goal?.completed) return null;
  const label = !embedded && goal ? reminderLabel(goal, copy, locale) : null;
  const fieldLabel = timeLabel ?? copy.startAt;
  return (
    <div className="grid min-w-0 grid-cols-1 gap-2">
      {!embedded && !schedule && label && (
        <p className="text-sm text-muted-foreground wrap-anywhere">{label}</p>
      )}
      {!embedded && !goal?.followUpElsewhere && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {schedule ? (
            <>
              <span className="text-sm font-medium">{fieldLabel}</span>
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
          {embedded ? (
            <WatchTimeFields
              label={fieldLabel}
              schedule={schedule}
              invalid={invalid}
              onChange={onChange}
            />
          ) : (
            <Input
              type="datetime-local"
              aria-label={fieldLabel}
              aria-invalid={invalid}
              value={localGoalTime(schedule.startAt)}
              onChange={(e) =>
                onChange({ ...schedule, startAt: parseLocalGoalTime(e.currentTarget.value) })
              }
            />
          )}
          <div className="flex flex-wrap gap-1">
            {repeats.map((repeat) => (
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
            {schedule.timeZone}
            {!embedded && ` · ${copy.reminderHint}`}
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
  const inFlightRef = useRef(false);
  const respond = async (action: "snooze" | "acknowledge") => {
    if (inFlightRef.current || pending) return;
    inFlightRef.current = true;
    setPending(true);
    await Promise.resolve(applyGoalAction(session, goal, action, copy));
    inFlightRef.current = false;
    setPending(false);
  };
  return (
    <div className="@container flex min-w-0 flex-1 items-center gap-1">
      <button
        type="button"
        className="flex min-h-10 min-w-0 flex-1 cursor-pointer items-center gap-2 text-start text-sm"
        aria-live="polite"
        onClick={() => {
          if (session.openGoal) session.openGoal(goal.id);
          else session.edit({ type: "goal", goal });
        }}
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
