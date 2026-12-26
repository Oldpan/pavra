import { groupCompletedGoalsByMonth } from "@t3tools/client-runtime/pavra/pavraDateGrouping";
import {
  applyGoalAction,
  canNestGoal,
  canPromoteGoal,
  canReorderGoals,
  computeSiblingReorderTarget,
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
import type { PavraGoalCheck, PavraGoalSchedule } from "@t3tools/contracts/pavraWorkspace";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraTrackingCopy } from "@t3tools/shared/pavra/trackingCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useGT, useMessages } from "gt-react";
import {
  ActivityIcon,
  ArrowDownIcon,
  ArrowUpDownIcon,
  ArrowUpIcon,
  BellIcon,
  BotIcon,
  CheckCircle2Icon,
  CheckSquare2Icon,
  ChevronDownIcon,
  ClockPlusIcon,
  CornerDownRightIcon,
  CornerLeftUpIcon,
  EllipsisIcon,
  FolderIcon,
  GripVerticalIcon,
  SquareIcon,
} from "lucide-react";
import { useRef, useState, type DragEvent } from "react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "~/components/ui/menu";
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

type DropZone = "before" | "after" | "inside";

interface GoalDropIndicator {
  readonly targetId: string;
  readonly zone: DropZone;
}

export function AssistantGoals({ session }: { readonly session: AssistantSession }) {
  const gt = useGT();
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const pcopy = pavraProactiveCopy(m);
  const locale = useFormattingLocale();
  const [limit, setLimit] = useState(12);
  const [sortMode, setSortMode] = useState<"manual" | "recent">("manual");
  const [completedOpen, setCompletedOpen] = useState(false);
  const [collapsedParents, setCollapsedParents] = useState<ReadonlySet<string>>(() => new Set());
  const [draggedGoalId, setDraggedGoalId] = useState<string | null>(null);
  const [dropIndicator, setDropIndicator] = useState<GoalDropIndicator | null>(null);
  const [reordering, setReordering] = useState(false);

  const reorderAllowed = canReorderGoals(session) && !reordering && sortMode === "manual";

  const toggleParentCollapsed = (parentId: string) => {
    setCollapsedParents((current) => {
      const next = new Set(current);
      if (next.has(parentId)) next.delete(parentId);
      else next.add(parentId);
      return next;
    });
  };

  const commitReorder = async (id: string, parentId: string | null, beforeId: string | null) => {
    if (!canReorderGoals(session)) return;
    setReordering(true);
    await session.save({ action: "reorderGoal", id, parentId, beforeId }).catch(() => false);
    setReordering(false);
  };

  const commitSiblingStep = (
    orderedIds: readonly string[],
    fromIndex: number,
    toIndex: number,
    parentId: string | null,
  ) => {
    const id = orderedIds[fromIndex];
    if (!id) return;
    const target = computeSiblingReorderTarget(orderedIds, fromIndex, toIndex);
    if (!target) return;
    void commitReorder(id, parentId, target.beforeId);
  };

  const resolveDropZone = (
    event: DragEvent<HTMLDivElement>,
    targetGoal: AssistantGoal,
  ): DropZone | null => {
    if (!draggedGoalId || draggedGoalId === targetGoal.id) return null;
    const draggedGoal = session.workspace.goals.find((row) => row.id === draggedGoalId);
    if (!draggedGoal) return null;
    const rect = event.currentTarget.getBoundingClientRect();
    const ratio = rect.height > 0 ? (event.clientY - rect.top) / rect.height : 0.5;
    const allowNest =
      !targetGoal.parentId && canNestGoal(session.workspace, draggedGoalId, targetGoal.id);
    if (allowNest && ratio > 0.28 && ratio < 0.72) {
      return "inside";
    }
    const sameParent = (draggedGoal.parentId ?? null) === (targetGoal.parentId ?? null);
    const sameCompletion =
      targetGoal.parentId !== undefined || draggedGoal.completed === targetGoal.completed;
    const canMoveToTopLevel =
      !targetGoal.parentId && draggedGoal.parentId !== undefined && sameCompletion;
    const canMoveIntoTargetParent =
      targetGoal.parentId !== undefined &&
      canNestGoal(session.workspace, draggedGoalId, targetGoal.parentId);
    if (!sameParent && !canMoveToTopLevel && !canMoveIntoTargetParent) {
      return allowNest ? "inside" : null;
    }
    if (!sameCompletion && !targetGoal.parentId) {
      return allowNest ? "inside" : null;
    }
    return ratio < 0.5 ? "before" : "after";
  };

  const handleDropOnGoal = (
    event: DragEvent<HTMLDivElement>,
    targetGoal: AssistantGoal,
    siblingIds: readonly string[],
  ) => {
    event.preventDefault();
    const sourceId = draggedGoalId ?? event.dataTransfer.getData("text/plain");
    const zone = resolveDropZone(event, targetGoal);
    setDraggedGoalId(null);
    setDropIndicator(null);
    if (!sourceId || !zone || sourceId === targetGoal.id) return;
    if (zone === "inside") {
      void commitReorder(sourceId, targetGoal.id, null);
      return;
    }
    const targetParentId = targetGoal.parentId ?? null;
    const targetIdx = siblingIds.indexOf(targetGoal.id);
    if (zone === "before") {
      void commitReorder(sourceId, targetParentId, targetGoal.id);
    } else {
      const nextSibling = siblingIds
        .slice(targetIdx + 1)
        .find((siblingId) => siblingId !== sourceId);
      void commitReorder(sourceId, targetParentId, nextSibling ?? null);
    }
  };

  const activeGroupsRaw = goalGroups(session.workspace, false);
  const completedGroups = goalGroups(session.workspace, true);
  const sortActiveGroups = (list: typeof activeGroupsRaw) =>
    sortMode === "recent"
      ? [...list].sort(
          (a, b) =>
            (Date.parse(b.goal.lastEventAt ?? b.goal.updatedAt) || 0) -
            (Date.parse(a.goal.lastEventAt ?? a.goal.updatedAt) || 0),
        )
      : list;
  const userGoalGroups = sortActiveGroups(
    activeGroupsRaw.filter(({ goal }) => goal.origin !== "assistant_tracking"),
  );
  const trackingGoalGroups = sortActiveGroups(
    activeGroupsRaw.filter(({ goal }) => goal.origin === "assistant_tracking"),
  );
  const completedByMonth = groupCompletedGoalsByMonth(
    completedGroups,
    ({ goal }) => goal.completedAt ?? goal.updatedAt,
    { locale, undatedLabel: gt`Earlier` },
  );

  const renderSection = (
    key: string,
    title: string,
    groups: typeof activeGroupsRaw,
    completed: boolean,
    accentClass: string,
  ) => {
    if (!groups.length) return null;
    const visibleGroups = groups.slice(0, limit);
    const allTopIds = groups.map(({ goal }) => goal.id);
    const visibleTopIds = visibleGroups.map(({ goal }) => goal.id);
    return (
      <div key={key} className="mb-6">
        <h3 className={cn("mb-2 flex items-center gap-2 text-sm font-medium", accentClass)}>
          <span className="size-2 rounded-full bg-current" />
          {title}
          <span className="text-xs tabular-nums text-muted-foreground">{groups.length}</span>
        </h3>
        {visibleGroups.map(({ goal, subgoals, done, locked }, index) => {
          const isCollapsed = collapsedParents.has(goal.id);
          const subgoalIds = subgoals.map((child) => child.id);
          const indicator = dropIndicator?.targetId === goal.id ? dropIndicator.zone : null;
          return (
            <div key={goal.id}>
              <div
                draggable={reorderAllowed}
                onDragStart={(event) => {
                  if (!reorderAllowed) return;
                  event.dataTransfer.effectAllowed = "move";
                  event.dataTransfer.setData("text/plain", goal.id);
                  setDraggedGoalId(goal.id);
                }}
                onDragEnd={() => {
                  setDraggedGoalId(null);
                  setDropIndicator(null);
                }}
                onDragOver={(event) => {
                  if (!reorderAllowed || !draggedGoalId) return;
                  const zone = resolveDropZone(event, goal);
                  if (!zone) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "move";
                  if (dropIndicator?.targetId !== goal.id || dropIndicator.zone !== zone) {
                    setDropIndicator({ targetId: goal.id, zone });
                  }
                }}
                onDragLeave={(event) => {
                  if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                  if (dropIndicator?.targetId === goal.id) setDropIndicator(null);
                }}
                onDrop={(event) => handleDropOnGoal(event, goal, allTopIds)}
                className={cn(
                  "relative rounded-xl motion-safe:transition-[background-color,box-shadow,opacity] motion-safe:duration-150",
                  draggedGoalId === goal.id && "opacity-50",
                  indicator === "inside" && "bg-primary/5 ring-2 ring-inset ring-primary/50",
                )}
              >
                {indicator === "before" && (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-x-2 -top-0.5 h-0.5 rounded-full bg-primary"
                  />
                )}
                <GoalRow
                  session={session}
                  goal={goal}
                  locked={locked}
                  progress={null}
                  reorderEnabled={reorderAllowed}
                  canMoveUp={index > 0}
                  canMoveDown={index < visibleTopIds.length - 1}
                  onMoveUp={() => commitSiblingStep(allTopIds, index, index - 1, null)}
                  onMoveDown={() => commitSiblingStep(allTopIds, index, index + 1, null)}
                  onReparent={(parentId) => void commitReorder(goal.id, parentId, null)}
                />
                {indicator === "after" && (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-x-2 -bottom-0.5 h-0.5 rounded-full bg-primary"
                  />
                )}
              </div>
              {subgoals.length > 0 && (
                <div className="mb-2 ml-4">
                  <button
                    type="button"
                    aria-expanded={!isCollapsed}
                    aria-label={isCollapsed ? gt`Show subgoals` : gt`Hide subgoals`}
                    onClick={() => toggleParentCollapsed(goal.id)}
                    className="mb-1 inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    <ChevronDownIcon
                      aria-hidden="true"
                      className={cn(
                        "size-3.5 motion-safe:transition-transform motion-safe:duration-200",
                        isCollapsed ? "-rotate-90" : "rotate-0",
                      )}
                    />
                    <span className="tabular-nums">
                      {done} / {subgoals.length}
                    </span>
                  </button>
                  {!isCollapsed && (
                    <div className="border-l border-border pl-2">
                      {subgoals.map((child, childIndex) => {
                        const childIndicator =
                          dropIndicator?.targetId === child.id ? dropIndicator.zone : null;
                        return (
                          <div
                            key={child.id}
                            draggable={reorderAllowed}
                            onDragStart={(event) => {
                              if (!reorderAllowed) return;
                              event.stopPropagation();
                              event.dataTransfer.effectAllowed = "move";
                              event.dataTransfer.setData("text/plain", child.id);
                              setDraggedGoalId(child.id);
                            }}
                            onDragEnd={() => {
                              setDraggedGoalId(null);
                              setDropIndicator(null);
                            }}
                            onDragOver={(event) => {
                              if (!reorderAllowed || !draggedGoalId) return;
                              const zone = resolveDropZone(event, child);
                              if (!zone || zone === "inside") return;
                              event.preventDefault();
                              event.dataTransfer.dropEffect = "move";
                              if (
                                dropIndicator?.targetId !== child.id ||
                                dropIndicator.zone !== zone
                              ) {
                                setDropIndicator({ targetId: child.id, zone });
                              }
                            }}
                            onDragLeave={(event) => {
                              if (event.currentTarget.contains(event.relatedTarget as Node | null))
                                return;
                              if (dropIndicator?.targetId === child.id) setDropIndicator(null);
                            }}
                            onDrop={(event) => handleDropOnGoal(event, child, subgoalIds)}
                            className={cn(
                              "relative rounded-xl motion-safe:transition-opacity",
                              draggedGoalId === child.id && "opacity-50",
                            )}
                          >
                            {childIndicator === "before" && (
                              <div
                                aria-hidden="true"
                                className="pointer-events-none absolute inset-x-2 -top-0.5 h-0.5 rounded-full bg-primary"
                              />
                            )}
                            <GoalRow
                              session={session}
                              goal={child}
                              locked={completed}
                              progress={null}
                              reorderEnabled={reorderAllowed}
                              canMoveUp={childIndex > 0}
                              canMoveDown={childIndex < subgoalIds.length - 1}
                              onMoveUp={() =>
                                commitSiblingStep(subgoalIds, childIndex, childIndex - 1, goal.id)
                              }
                              onMoveDown={() =>
                                commitSiblingStep(subgoalIds, childIndex, childIndex + 1, goal.id)
                              }
                              onReparent={(parentId) =>
                                void commitReorder(child.id, parentId, null)
                              }
                            />
                            {childIndicator === "after" && (
                              <div
                                aria-hidden="true"
                                className="pointer-events-none absolute inset-x-2 -bottom-0.5 h-0.5 rounded-full bg-primary"
                              />
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {groups.length > limit && (
          <Button variant="ghost-muted" onClick={() => setLimit(limit + 12)}>
            {copy.more}
          </Button>
        )}
      </div>
    );
  };

  return (
    <>
      {(activeGroupsRaw.length > 1 || completedGroups.length > 0) && (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          {activeGroupsRaw.length > 1 ? (
            <Button
              size="xs"
              variant="ghost-muted"
              onClick={() => setSortMode((current) => (current === "manual" ? "recent" : "manual"))}
            >
              <ArrowUpDownIcon aria-hidden />
              {sortMode === "manual" ? pcopy.goalOrderManual : pcopy.goalOrderRecent}
            </Button>
          ) : (
            <span />
          )}
          {completedGroups.length > 0 && (
            <Button size="xs" variant="outline" onClick={() => setCompletedOpen(true)}>
              <CheckCircle2Icon aria-hidden />
              {pcopy.viewCompletedGoals}
              <span className="tabular-nums text-muted-foreground">({completedGroups.length})</span>
            </Button>
          )}
        </div>
      )}
      {renderSection(
        "user-goals",
        pcopy.goalsSectionTitle,
        userGoalGroups,
        false,
        "text-success-foreground",
      )}
      {renderSection(
        "assistant-tracking",
        pcopy.trackingSectionTitle,
        trackingGoalGroups,
        false,
        "text-info-foreground",
      )}
      {completedOpen && (
        <Dialog open onOpenChange={(open) => !open && setCompletedOpen(false)}>
          <DialogPopup className="sm:max-w-xl">
            <DialogHeader>
              <DialogTitle>{pcopy.completedGoalsTitle}</DialogTitle>
            </DialogHeader>
            <DialogPanel>
              {completedByMonth.length === 0 ? (
                <p className="py-6 text-center text-sm text-muted-foreground">
                  {pcopy.noCompletedGoals}
                </p>
              ) : (
                <div className="flex flex-col gap-5">
                  {completedByMonth.map((bucket) => (
                    <section key={bucket.key} className="flex flex-col gap-1">
                      <h4 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                        {bucket.label}
                      </h4>
                      <div className="divide-y divide-border/60">
                        {bucket.items.map(({ goal, subgoals, locked }) => (
                          <div key={goal.id}>
                            <GoalRow
                              session={session}
                              goal={goal}
                              locked={locked}
                              progress={null}
                            />
                            {subgoals.length > 0 && (
                              <div className="mb-2 ml-6 border-l border-border pl-2">
                                {subgoals.map((child) => (
                                  <GoalRow
                                    key={child.id}
                                    session={session}
                                    goal={child}
                                    locked
                                    progress={null}
                                  />
                                ))}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    </section>
                  ))}
                </div>
              )}
            </DialogPanel>
            <DialogFooter>
              <Button variant="outline" onClick={() => setCompletedOpen(false)}>
                {copy.close}
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      )}
    </>
  );
}

function GoalRow({
  session,
  goal,
  locked,
  progress,
  reorderEnabled = false,
  canMoveUp = false,
  canMoveDown = false,
  onMoveUp,
  onMoveDown,
  onReparent,
}: {
  readonly session: AssistantSession;
  readonly goal: AssistantGoal;
  readonly locked: boolean;
  readonly progress: string | null;
  readonly reorderEnabled?: boolean;
  readonly canMoveUp?: boolean;
  readonly canMoveDown?: boolean;
  readonly onMoveUp?: () => void;
  readonly onMoveDown?: () => void;
  readonly onReparent?: (parentId: string | null) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const tcopy = pavraTrackingCopy(m);
  const locale = useFormattingLocale();
  const [pending, setPending] = useState(false);
  const inFlightRef = useRef(false);
  const actions = goalActions(session, goal);
  const nestTargets =
    reorderEnabled && onReparent
      ? session.workspace.goals.filter((candidate) =>
          canNestGoal(session.workspace, goal.id, candidate.id),
        )
      : [];
  const showPromote = reorderEnabled && onReparent !== undefined && canPromoteGoal(goal);
  const hasReorderMenuItems =
    reorderEnabled && (canMoveUp || canMoveDown || showPromote || nestTargets.length > 0);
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
    <div className="group/goal flex items-start gap-1.5 py-2">
      {reorderEnabled && (
        <span
          aria-hidden="true"
          className="mt-2.5 flex size-5 shrink-0 cursor-grab items-center justify-center text-muted-foreground/45 opacity-0 motion-safe:transition-opacity group-hover/goal:opacity-100 group-focus-within/goal:opacity-100 pointer-coarse:opacity-100 active:cursor-grabbing"
        >
          <GripVerticalIcon className="size-4" />
        </span>
      )}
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
          {hasReorderMenuItems && (
            <>
              <MenuSeparator />
              {canMoveUp && onMoveUp && (
                <MenuItem onClick={onMoveUp}>
                  <ArrowUpIcon aria-hidden />
                  {gt`Move up`}
                </MenuItem>
              )}
              {canMoveDown && onMoveDown && (
                <MenuItem onClick={onMoveDown}>
                  <ArrowDownIcon aria-hidden />
                  {gt`Move down`}
                </MenuItem>
              )}
              {showPromote && onReparent && (
                <MenuItem onClick={() => onReparent(null)}>
                  <CornerLeftUpIcon aria-hidden />
                  {gt`Move to top level`}
                </MenuItem>
              )}
              {nestTargets.length > 0 && onReparent && (
                <MenuSub>
                  <MenuSubTrigger>
                    <CornerDownRightIcon aria-hidden />
                    {gt`Move into goal`}
                  </MenuSubTrigger>
                  <MenuSubPopup>
                    {nestTargets.map((target) => (
                      <MenuItem key={target.id} onClick={() => onReparent(target.id)}>
                        {target.title}
                      </MenuItem>
                    ))}
                  </MenuSubPopup>
                </MenuSub>
              )}
            </>
          )}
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
