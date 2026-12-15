import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import {
  evaluatePlanProposal,
  formatProposalSchedule,
} from "@t3tools/client-runtime/pavra/planReview";
import {
  activityForChat,
  applyGoalAction,
  chatActivityLabel,
  goalActions,
  reminderLabel,
  type AssistantGoal,
  type AssistantSession,
} from "@t3tools/client-runtime/pavra/workspace";
import type { PavraGoalEvent, PavraPlanProposal, PavraTaskSummary } from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { pavraActivityCopy } from "@t3tools/shared/pavra/activityCopy";
import { pavraTaskCopy } from "@t3tools/shared/pavra/taskProgressCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { PAVRA } from "@t3tools/shared/pavraIdentity";
import { useGT, useMessages } from "gt-react";
import {
  BellIcon,
  CheckSquare2Icon,
  ChevronLeftIcon,
  ChevronRightIcon,
  EllipsisIcon,
  FolderIcon,
  Link2Icon,
  MonitorIcon,
  PencilIcon,
  SquareCheckBigIcon,
} from "lucide-react";
import { useId, useRef, useState, type KeyboardEvent } from "react";
import { TimelineRowTimestamp } from "~/components/chat/TimelineRowParts";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useNowAfter } from "~/hooks/useDeadline";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { cn } from "~/lib/utils";
import { projectEnvironment } from "~/state/projects";
import { useThreadShell } from "~/state/entities";
import { textDirection } from "~/textDirection";
import { AssistantAvatar } from "./AssistantAvatar";
import { GoalTaskLinkMenu, hasSessionActivity } from "./AssistantGoalTasks";
import { PavraTaskIcon, PavraTaskMetadata } from "./PavraTaskProgress";

const noTasks: readonly PavraTaskSummary[] = [];
const noTasksAtom = Atom.make(AsyncResult.success(noTasks));

type ActivityTab = "activity" | "upcoming";

interface ActivityDialogProps {
  readonly session: AssistantSession;
  readonly tasksSupported: boolean;
  readonly timestampFormat: TimestampFormat;
  readonly editIdentity: () => void;
  readonly onClose: () => void;
}

export function AssistantActivityDialog(props: ActivityDialogProps) {
  if (!hasSessionActivity(props.session)) return null;
  return <ActivityDialogView {...props} />;
}

function ActivityDialogView({
  session,
  tasksSupported,
  timestampFormat,
  editIdentity,
  onClose,
}: ActivityDialogProps) {
  // Keep the active review mounted if task access changes mid-decision.
  const tasksAtom = tasksSupported
    ? projectEnvironment.pavraTasksAtom(session.threadRef)
    : noTasksAtom;
  const progress = useAtomValue(tasksAtom);
  const onRetryTasks = useAtomRefresh(tasksAtom);
  const tasks = tasksSupported && progress._tag === "Success" ? progress.value : noTasks;
  const tasksError = progress._tag === "Failure";
  const m = useMessages();
  const gt = useGT();
  const copy = pavraWorkspaceCopy(m);
  const acopy = pavraActivityCopy(m);
  const taskCopy = pavraTaskCopy(m);
  const idPrefix = useId();
  const [tab, setTab] = useState<ActivityTab>("activity");
  // Keep the reviewed suggestion stable across appends and remote decisions.
  const [selectedProposalId, setSelectedProposalId] = useState<string | null>(
    () => session.workspace.activity?.proposals[0]?.id ?? null,
  );
  const [submittingProposal, setSubmittingProposal] = useState(false);
  const [failedProposalId, setFailedProposalId] = useState<string | null>(null);
  const proposalInFlightRef = useRef(false);
  const activityTabRef = useRef<HTMLButtonElement>(null);
  const upcomingTabRef = useRef<HTMLButtonElement>(null);

  const { proposals, archived, attention, running, timeline, upcoming } = activityForChat(
    session,
    tasks,
  );
  const sideChat =
    session.workspace.chats.find((chat) => chat.threadId === session.threadRef.threadId) ?? null;
  const displayName = session.workspace.displayName.trim() || PAVRA.name;
  const localStatus = chatActivityLabel(useThreadShell(session.threadRef), m);
  const activeProposalIndex = proposals.findIndex((proposal) => proposal.id === selectedProposalId);
  const activeProposal = proposals[activeProposalIndex];
  const activityCount =
    proposals.length + attention.length + running.length + Number(!!localStatus);
  const emptyActivity =
    !localStatus &&
    proposals.length === 0 &&
    attention.length === 0 &&
    running.length === 0 &&
    timeline.length === 0 &&
    !tasksError;

  const activityTabId = `${idPrefix}-tab-activity`;
  const upcomingTabId = `${idPrefix}-tab-upcoming`;
  const activityPanelId = `${idPrefix}-panel-activity`;
  const upcomingPanelId = `${idPrefix}-panel-upcoming`;

  const switchTabByKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    let next: ActivityTab | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      next = tab === "activity" ? "upcoming" : "activity";
    } else if (event.key === "Home") {
      next = "activity";
    } else if (event.key === "End") {
      next = "upcoming";
    }
    if (!next) return;
    event.preventDefault();
    setTab(next);
    (next === "activity" ? activityTabRef : upcomingTabRef).current?.focus();
  };

  const openIdentityEditor = () => {
    onClose();
    editIdentity();
  };

  const openTask = (taskId: string, title: string) => {
    onClose();
    session.openSource({ kind: "task", taskId }, title);
  };

  const openGoal = (goal: AssistantGoal) => {
    onClose();
    session.edit({ type: "goal", goal });
  };

  const stepProposal = (delta: -1 | 1) => {
    if (proposals.length < 2 || submittingProposal) return;
    const nextIndex = (activeProposalIndex + delta + proposals.length) % proposals.length;
    const next = proposals[nextIndex];
    if (next) setSelectedProposalId(next.id);
  };

  const identityLabel = sideChat ? acopy.manageChat : acopy.identity;
  const decideProposal = async (proposalId: string, decision: "accept" | "dismiss") => {
    if (proposalInFlightRef.current || submittingProposal) return;
    proposalInFlightRef.current = true;
    setSubmittingProposal(true);
    setFailedProposalId(null);
    const ok = await session.save({ action: "decidePlan", proposalId, decision }).finally(() => {
      proposalInFlightRef.current = false;
      setSubmittingProposal(false);
    });
    if (!ok) setFailedProposalId(proposalId);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader className="@container">
          <div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 @max-[19rem]:gap-y-1">
            <AssistantAvatar className="size-10 @min-[19rem]:row-span-2" />
            <DialogTitle className="min-w-0">
              <span className="flex min-w-0 flex-col gap-x-1.5 @min-[19rem]:flex-row @min-[19rem]:items-baseline">
                <span className={cn("truncate", sideChat && "shrink-0 @min-[19rem]:max-w-[55%]")}>
                  {displayName}
                </span>
                {sideChat && (
                  <span
                    dir={textDirection(sideChat.title)}
                    className="min-w-0 truncate text-sm font-normal text-muted-foreground"
                  >
                    <span aria-hidden className="hidden @min-[19rem]:inline">
                      ·{" "}
                    </span>
                    {sideChat.title}
                  </span>
                )}
              </span>
            </DialogTitle>
            <SharedTooltipTrigger
              label={identityLabel}
              render={
                <Button
                  size="icon-sm"
                  variant="ghost-muted"
                  className="me-6 @min-[19rem]:row-span-2"
                  aria-label={identityLabel}
                  onClick={openIdentityEditor}
                />
              }
            >
              <PencilIcon aria-hidden />
            </SharedTooltipTrigger>
            <DialogDescription className="col-span-3 @min-[19rem]:col-span-1 @min-[19rem]:col-start-2">
              {acopy.scope}
            </DialogDescription>
          </div>

          <div role="tablist" aria-label={acopy.status} className="flex rounded-full bg-muted p-1">
            <button
              ref={activityTabRef}
              id={activityTabId}
              type="button"
              role="tab"
              aria-selected={tab === "activity"}
              aria-controls={activityPanelId}
              tabIndex={tab === "activity" ? 0 : -1}
              onClick={() => setTab("activity")}
              onKeyDown={switchTabByKey}
              className={cn(
                "flex min-h-11 min-w-0 flex-auto cursor-pointer items-center justify-center gap-1 rounded-full px-1 text-sm font-medium @min-[19rem]:flex-1 @min-[19rem]:px-2 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                tab === "activity"
                  ? "bg-background text-foreground shadow-xs dark:bg-white/12"
                  : "text-muted-foreground",
              )}
            >
              <span className="truncate">{acopy.activity}</span>
              {activityCount > 0 && (
                <span className="text-xs tabular-nums text-muted-foreground">{activityCount}</span>
              )}
            </button>
            <button
              ref={upcomingTabRef}
              id={upcomingTabId}
              type="button"
              role="tab"
              aria-selected={tab === "upcoming"}
              aria-controls={upcomingPanelId}
              tabIndex={tab === "upcoming" ? 0 : -1}
              onClick={() => setTab("upcoming")}
              onKeyDown={switchTabByKey}
              className={cn(
                "flex min-h-11 min-w-0 flex-auto cursor-pointer items-center justify-center gap-1 rounded-full px-1 text-sm font-medium @min-[19rem]:flex-1 @min-[19rem]:px-2 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                tab === "upcoming"
                  ? "bg-background text-foreground shadow-xs dark:bg-white/12"
                  : "text-muted-foreground",
              )}
            >
              <span className="truncate">{acopy.upcoming}</span>
              {upcoming.length > 0 && (
                <span className="text-xs tabular-nums text-muted-foreground">
                  {upcoming.length}
                </span>
              )}
            </button>
          </div>
        </DialogHeader>

        <DialogPanel>
          {tab === "activity" ? (
            <div
              id={activityPanelId}
              role="tabpanel"
              aria-labelledby={activityTabId}
              className="flex min-w-0 flex-col gap-5"
            >
              {localStatus && (
                <Button
                  variant="outline"
                  size="sm-touch"
                  className="justify-between"
                  onClick={() => session.openChat(session.threadRef.threadId)}
                >
                  <span className="min-w-0 truncate">
                    {copy.chat} · {localStatus}
                  </span>
                  <ChevronRightIcon aria-hidden />
                </Button>
              )}
              {tasksError && (
                <div
                  role="alert"
                  className="flex flex-wrap items-center gap-2 rounded-xl border border-border/80 bg-muted/25 px-3 py-2 text-xs"
                >
                  <span className="min-w-0 flex-1">{taskCopy.progressError}</span>
                  <Button size="xs" variant="outline" onClick={onRetryTasks}>
                    {taskCopy.retry}
                  </Button>
                </div>
              )}

              {!activeProposal && proposals.length > 0 && (
                <section aria-label={acopy.proposals} className="flex min-w-0 flex-col gap-2">
                  <h3 className="text-xs font-medium text-muted-foreground" aria-live="polite">
                    {acopy.proposals} · {proposals.length}
                  </h3>
                  {proposals.map((proposal) => (
                    <button
                      key={proposal.id}
                      type="button"
                      aria-label={
                        acopy.review +
                        " · " +
                        acopy.actions[proposal.action] +
                        " · " +
                        proposal.title
                      }
                      disabled={submittingProposal}
                      onClick={() => setSelectedProposalId(proposal.id)}
                      className="flex min-h-11 min-w-0 cursor-pointer items-center gap-2 rounded-2xl border border-border p-3 text-start hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-ring"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block text-xs text-muted-foreground">
                          {acopy.actions[proposal.action]}
                        </span>
                        <span className="block truncate text-sm font-medium" dir="auto">
                          {proposal.title}
                        </span>
                      </span>
                      <ChevronRightIcon
                        aria-hidden
                        className="size-4 shrink-0 text-muted-foreground"
                      />
                    </button>
                  ))}
                </section>
              )}
              {activeProposal && (
                <section aria-label={acopy.proposals} className="flex min-w-0 flex-col gap-2">
                  <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                    <h3 className="text-xs font-medium text-muted-foreground">{acopy.proposals}</h3>
                    {proposals.length > 1 && (
                      <div className="flex items-center gap-1">
                        <Button
                          size="icon-sm"
                          variant="ghost-muted"
                          disabled={submittingProposal}
                          aria-label={gt({
                            context: "button, previous suggestion",
                          })`Previous suggestion`}
                          onClick={() => stepProposal(-1)}
                        >
                          <ChevronLeftIcon aria-hidden />
                        </Button>
                        <span className="text-xs tabular-nums text-muted-foreground">
                          {activeProposalIndex + 1} / {proposals.length}
                        </span>
                        <Button
                          size="icon-sm"
                          variant="ghost-muted"
                          disabled={submittingProposal}
                          aria-label={gt({ context: "button, next suggestion" })`Next suggestion`}
                          onClick={() => stepProposal(1)}
                        >
                          <ChevronRightIcon aria-hidden />
                        </Button>
                      </div>
                    )}
                  </div>
                  <ProposalReviewCard
                    key={activeProposal.id}
                    session={session}
                    proposal={activeProposal}
                    tasksSupported={tasksSupported}
                    archived={archived}
                    submitting={submittingProposal}
                    failed={failedProposalId === activeProposal.id}
                    timestampFormat={timestampFormat}
                    onDecide={(decision) => void decideProposal(activeProposal.id, decision)}
                    onManageChat={sideChat ? openIdentityEditor : null}
                  />
                </section>
              )}

              {attention.length > 0 && (
                <section aria-label={acopy.attention} className="flex min-w-0 flex-col gap-2">
                  <div className="flex items-center gap-1.5">
                    <h3 className="text-xs font-medium text-warning-foreground">
                      {acopy.attention}
                    </h3>
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {attention.length}
                    </span>
                  </div>
                  <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                    {attention.map((task) => (
                      <ActivityTaskRow
                        key={task.id}
                        session={session}
                        task={task}
                        timestampFormat={timestampFormat}
                        onOpen={() => openTask(task.id, task.title)}
                      />
                    ))}
                  </ul>
                </section>
              )}

              {running.length > 0 && (
                <section aria-label={acopy.running} className="flex min-w-0 flex-col gap-2">
                  <div className="flex items-center gap-1.5">
                    <h3 className="text-xs font-medium text-muted-foreground">{acopy.running}</h3>
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {running.length}
                    </span>
                  </div>
                  <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                    {running.map((task) => (
                      <ActivityTaskRow
                        key={task.id}
                        session={session}
                        task={task}
                        timestampFormat={timestampFormat}
                        onOpen={() => openTask(task.id, task.title)}
                      />
                    ))}
                  </ul>
                </section>
              )}

              {timeline.length > 0 && (
                <section aria-label={acopy.recent} className="flex min-w-0 flex-col gap-2">
                  <h3 className="text-xs font-medium text-muted-foreground">{acopy.recent}</h3>
                  <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                    {timeline.map((entry) =>
                      entry.kind === "task" ? (
                        <ActivityTaskRow
                          key={`task:${entry.task.id}`}
                          session={session}
                          task={entry.task}
                          timestampFormat={timestampFormat}
                          onOpen={() => openTask(entry.task.id, entry.task.title)}
                        />
                      ) : (
                        <TimelineGoalRow
                          key={`goal:${entry.event.revision}:${entry.event.goalId}:${entry.event.action}:${entry.at}`}
                          goal={entry.goal}
                          event={entry.event}
                          timestampFormat={timestampFormat}
                          onOpen={() => openGoal(entry.goal)}
                        />
                      ),
                    )}
                  </ul>
                </section>
              )}

              {emptyActivity && (
                <p className="py-6 text-center text-sm text-muted-foreground">
                  {acopy.emptyActivity}
                </p>
              )}
            </div>
          ) : (
            <div
              id={upcomingPanelId}
              role="tabpanel"
              aria-labelledby={upcomingTabId}
              className="flex min-w-0 flex-col gap-2"
            >
              {upcoming.length === 0 ? (
                <p className="py-6 text-center text-sm text-muted-foreground">
                  {acopy.emptyUpcoming}
                </p>
              ) : (
                <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">
                  {upcoming.map((goal) => (
                    <UpcomingGoalRow
                      key={goal.id}
                      session={session}
                      goal={goal}
                      onCloseDialog={onClose}
                    />
                  ))}
                </ul>
              )}
            </div>
          )}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

function ProposalReviewCard({
  session,
  proposal,
  tasksSupported,
  archived,
  submitting,
  failed,
  timestampFormat,
  onDecide,
  onManageChat,
}: {
  readonly session: AssistantSession;
  readonly proposal: PavraPlanProposal;
  readonly tasksSupported: boolean;
  readonly archived: boolean;
  readonly submitting: boolean;
  readonly failed: boolean;
  readonly timestampFormat: TimestampFormat;
  readonly onDecide: (decision: "accept" | "dismiss") => void;
  readonly onManageChat: (() => void) | null;
}) {
  const m = useMessages();
  const gt = useGT();
  const copy = pavraWorkspaceCopy(m);
  const acopy = pavraActivityCopy(m);
  const locale = useFormattingLocale();
  const startAt = proposal.schedule ? Date.parse(proposal.schedule.startAt) : Number.NaN;
  const nowMs = useNowAfter(Number.isFinite(startAt) ? startAt : null);

  const result = evaluatePlanProposal(
    proposal,
    session.workspace,
    session.threadRef.threadId,
    archived,
    nowMs,
    tasksSupported,
  );
  const { currentGoal, parentGoal, space, titleChanged, blockReason } = result;
  const parentId = proposal.parentId ?? currentGoal?.parentId;
  const spaceId = proposal.spaceId ?? currentGoal?.spaceId;
  const taskTitle =
    tasksSupported && proposal.taskId ? (proposal.taskTitle ?? copy.unavailable) : undefined;
  const currentDetail = currentGoal?.detail ?? "";
  const clearsDetail = result.detailChange === "cleared";
  const detailChanged =
    proposal.action === "update" &&
    (result.detailChange === "updated" || result.detailChange === "added");
  const schedule = proposal.schedule
    ? formatProposalSchedule(proposal.schedule, copy[proposal.schedule.repeat], locale)
    : null;
  const currentReminder = currentGoal ? reminderLabel(currentGoal, copy, locale) : null;
  const showCurrentReminder =
    currentReminder !== null &&
    (proposal.action === "setReminder" ||
      proposal.action === "pause" ||
      proposal.action === "resume" ||
      proposal.action === "cancel" ||
      proposal.action === "snooze" ||
      proposal.action === "acknowledge" ||
      proposal.action === "complete");

  const proposedLabel = gt({ context: "label for proposed goal title or description" })`Proposed`;
  const parentLabel = gt({ context: "label for parent goal" })`Parent goal`;
  const spaceLabel = gt({ context: "label for assistant space" })`Space`;
  const taskLabel = gt({ context: "label for linked machine task" })`Task`;
  const reminderHeading = gt({ context: "label for reminder schedule" })`Reminder`;

  const decide = (decision: "accept" | "dismiss") => {
    if (submitting) return;
    if (
      decision === "accept" &&
      (!result.canAccept || (proposal.schedule && Date.now() >= startAt))
    )
      return;
    onDecide(decision);
  };

  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-2xl border border-border bg-muted/25 p-3.5">
      {blockReason && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-2 text-xs text-warning-foreground"
        >
          <span className="min-w-0 flex-1">
            {blockReason === "archived" ? acopy.locked : acopy.stale}
          </span>
          {blockReason === "archived" && onManageChat && (
            <Button size="xs" variant="outline" onClick={onManageChat}>
              {acopy.manageChat}
            </Button>
          )}
        </div>
      )}

      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-xs font-medium text-muted-foreground">
          {acopy.actions[proposal.action]}
        </span>
        <TimelineRowTimestamp
          alwaysVisible
          className="me-0 text-xs text-muted-foreground"
          createdAt={proposal.createdAt}
          timestampFormat={timestampFormat}
        />
      </div>

      <div className="flex min-w-0 flex-col gap-2">
        {titleChanged && currentGoal ? (
          <div className="grid gap-1.5 rounded-xl border border-border/70 bg-background/60 p-2.5 text-sm">
            <div className="min-w-0">
              <div className="text-xs text-muted-foreground">{acopy.previous}</div>
              <div dir="auto" className="text-muted-foreground line-through wrap-anywhere">
                {currentGoal.title}
              </div>
            </div>
            <div className="min-w-0">
              <div className="text-xs text-muted-foreground">{proposedLabel}</div>
              <div dir="auto" className="font-medium text-foreground wrap-anywhere">
                {proposal.title}
              </div>
            </div>
          </div>
        ) : (
          <p dir="auto" className="text-sm font-medium text-foreground wrap-anywhere">
            {proposal.title}
          </p>
        )}

        {clearsDetail ? (
          <div className="grid gap-1.5 rounded-xl border border-border/70 bg-background/60 p-2.5 text-xs">
            <div className="min-w-0">
              <div className="text-muted-foreground">{acopy.previous}</div>
              <p
                dir="auto"
                className="mt-0.5 text-muted-foreground whitespace-pre-wrap wrap-anywhere"
              >
                {currentDetail}
              </p>
            </div>
            <div className="font-medium text-warning-foreground">{acopy.clearDetail}</div>
          </div>
        ) : detailChanged ? (
          <div className="grid gap-1.5 rounded-xl border border-border/70 bg-background/60 p-2.5 text-xs">
            {currentDetail && (
              <div className="min-w-0">
                <div className="text-muted-foreground">{acopy.previous}</div>
                <p
                  dir="auto"
                  className="mt-0.5 text-muted-foreground whitespace-pre-wrap wrap-anywhere"
                >
                  {currentDetail}
                </p>
              </div>
            )}
            <div className="min-w-0">
              <div className="text-muted-foreground">{proposedLabel}</div>
              <p dir="auto" className="mt-0.5 text-foreground whitespace-pre-wrap wrap-anywhere">
                {proposal.detail}
              </p>
            </div>
          </div>
        ) : proposal.detail ? (
          <p
            dir="auto"
            className="text-xs/5 text-muted-foreground whitespace-pre-wrap wrap-anywhere"
          >
            {proposal.detail}
          </p>
        ) : currentDetail ? (
          <p
            dir="auto"
            className="line-clamp-4 text-xs/5 text-muted-foreground whitespace-pre-wrap wrap-anywhere"
          >
            {currentDetail}
          </p>
        ) : null}
      </div>

      {(parentId || spaceId || taskTitle || proposal.schedule || showCurrentReminder) && (
        <dl className="m-0 grid gap-1.5 text-xs">
          {parentId && (
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <dt className="shrink-0 text-muted-foreground">{parentLabel}</dt>
              <dd dir="auto" className="m-0 min-w-0 flex-1 text-foreground wrap-anywhere">
                {parentGoal?.title ?? copy.unavailable}
              </dd>
            </div>
          )}
          {spaceId && (
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <dt className="shrink-0 text-muted-foreground">{spaceLabel}</dt>
              <dd className="m-0 flex min-w-0 flex-1 flex-wrap items-center gap-1 text-foreground">
                <FolderIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
                <span className="wrap-anywhere">{space?.title ?? copy.unavailable}</span>
              </dd>
            </div>
          )}
          {taskTitle && (
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <dt className="shrink-0 text-muted-foreground">{taskLabel}</dt>
              <dd className="m-0 flex min-w-0 flex-1 items-center gap-1 text-foreground">
                <MonitorIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
                <span dir="auto" className="min-w-0 wrap-anywhere">
                  {taskTitle}
                </span>
              </dd>
            </div>
          )}
          {showCurrentReminder && (
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <dt className="shrink-0 text-muted-foreground">{acopy.previous}</dt>
              <dd className="m-0 flex min-w-0 flex-1 basis-36 items-baseline gap-1 text-muted-foreground wrap-anywhere">
                <BellIcon aria-hidden className="size-3 shrink-0" />
                <span>{currentReminder}</span>
              </dd>
            </div>
          )}
          {schedule && (
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <dt className="shrink-0 text-muted-foreground">{reminderHeading}</dt>
              <dd className="m-0 flex min-w-0 flex-1 basis-36 items-baseline gap-1 text-foreground wrap-anywhere">
                <BellIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
                <span>
                  {schedule.repeatLabel} · {schedule.formattedTime} · {schedule.timeZone}
                </span>
              </dd>
            </div>
          )}
        </dl>
      )}

      <div className="flex flex-col gap-1 text-xs leading-relaxed text-muted-foreground">
        <p>
          {proposal.action === "linkTask" || proposal.action === "unlinkTask"
            ? acopy.linkHint
            : acopy.sharedHint}
        </p>
        {proposal.action === "create" && proposal.taskId && <p>{acopy.linkHint}</p>}
        {proposal.action === "complete" && (
          <p className="text-warning-foreground">{acopy.completionHint}</p>
        )}
      </div>

      {failed && (
        <p role="alert" className="text-xs text-destructive-foreground">
          {copy.saveError}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button size="sm" variant="outline" disabled={submitting} onClick={() => decide("dismiss")}>
          {acopy.dismiss}
        </Button>
        {result.canAccept && (
          <Button
            size="sm"
            variant="default"
            disabled={submitting}
            onClick={() => decide("accept")}
          >
            {acopy.accept}
          </Button>
        )}
      </div>
    </div>
  );
}

function ActivityTaskRow({
  session,
  task,
  timestampFormat,
  onOpen,
}: {
  readonly session: AssistantSession;
  readonly task: PavraTaskSummary;
  readonly timestampFormat: TimestampFormat;
  readonly onOpen: () => void;
}) {
  const m = useMessages();
  const taskCopy = pavraTaskCopy(m);
  const acopy = pavraActivityCopy(m);
  return (
    <li className="rounded-xl border border-border/70 bg-muted/20 p-2">
      <div className="flex min-w-0 items-start gap-1">
        <button
          type="button"
          onClick={onOpen}
          className="flex min-h-10 min-w-0 flex-1 cursor-pointer items-start gap-2 rounded-lg p-1 text-start outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span className="mt-0.5 shrink-0">
            <PavraTaskIcon unreachable={task.unreachable} />
          </span>
          <span className="min-w-0 flex-1">
            <span dir="auto" className="block text-sm/5 font-medium text-foreground wrap-anywhere">
              {task.title}
            </span>
            <PavraTaskMetadata task={task} timestampFormat={timestampFormat} className="mt-1" />
            {task.unreachable && (
              <span className="mt-1 block text-xs text-warning-foreground">
                {taskCopy.unreachable}
              </span>
            )}
            {task.status === "waiting" && (
              <span className="mt-1 block text-xs text-muted-foreground">{acopy.taskHint}</span>
            )}
          </span>
        </button>
        <GoalTaskLinkMenu session={session} taskId={task.id} taskTitle={task.title} />
      </div>
    </li>
  );
}

function TimelineGoalRow({
  goal,
  event,
  timestampFormat,
  onOpen,
}: {
  readonly goal: AssistantGoal;
  readonly event: PavraGoalEvent;
  readonly timestampFormat: TimestampFormat;
  readonly onOpen: () => void;
}) {
  const acopy = pavraActivityCopy(useMessages());
  const Icon =
    event.action === "complete"
      ? CheckSquare2Icon
      : event.action === "linkTask" || event.action === "unlinkTask"
        ? Link2Icon
        : event.action === "setReminder" ||
            event.action === "pause" ||
            event.action === "resume" ||
            event.action === "cancel" ||
            event.action === "snooze" ||
            event.action === "acknowledge" ||
            event.action === "due"
          ? BellIcon
          : SquareCheckBigIcon;
  return (
    <li className="rounded-xl border border-border/70 bg-muted/20 p-1.5">
      <button
        type="button"
        onClick={onOpen}
        className="flex min-h-10 w-full min-w-0 cursor-pointer items-start gap-2 rounded-lg p-1.5 text-start outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1">
          <span
            dir="auto"
            className={cn(
              "block text-sm/5 font-medium wrap-anywhere",
              goal.completed && "text-muted-foreground line-through",
            )}
          >
            {goal.title}
          </span>
          <span className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
            <span>{acopy.events[event.action]}</span>
            <span aria-hidden>·</span>
            <TimelineRowTimestamp
              alwaysVisible
              className="me-0"
              createdAt={event.at}
              timestampFormat={timestampFormat}
            />
          </span>
        </span>
        <ChevronRightIcon aria-hidden className="mt-1 size-4 shrink-0 text-muted-foreground" />
      </button>
    </li>
  );
}

function UpcomingGoalRow({
  session,
  goal,
  onCloseDialog,
}: {
  readonly session: AssistantSession;
  readonly goal: AssistantGoal;
  readonly onCloseDialog: () => void;
}) {
  const copy = pavraWorkspaceCopy(useMessages());
  const locale = useFormattingLocale();
  const [pending, setPending] = useState(false);
  const inFlightRef = useRef(false);
  const actions = goalActions(session, goal);
  const reminder = reminderLabel(goal, copy, locale);
  const space = !goal.parentId
    ? session.workspace.spaces.find((item) => item.id === goal.spaceId)
    : undefined;

  const runAction = async (action: (typeof actions)[number]) => {
    if (inFlightRef.current || pending) return;
    if (action === "editGoal" || action === "newSubgoal" || action === "discuss") {
      onCloseDialog();
      applyGoalAction(session, goal, action, copy);
      return;
    }
    inFlightRef.current = true;
    setPending(true);
    await Promise.resolve(applyGoalAction(session, goal, action, copy));
    inFlightRef.current = false;
    setPending(false);
  };

  return (
    <li className="flex min-w-0 flex-col gap-2 py-3 first:pt-1 last:pb-1">
      <div className="flex min-w-0 items-start gap-1">
        <button
          type="button"
          className="min-w-0 flex-1 cursor-pointer rounded-lg p-1 text-start outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          onClick={() => void runAction("editGoal")}
        >
          <span dir="auto" className="block text-sm/5 font-medium text-foreground wrap-anywhere">
            {goal.title}
          </span>
          {goal.detail && (
            <span dir="auto" className="mt-0.5 line-clamp-2 block text-xs/5 text-muted-foreground">
              {goal.detail}
            </span>
          )}
          {space && (
            <span className="mt-1 inline-flex max-w-full items-center gap-1 text-xs text-muted-foreground">
              <FolderIcon aria-hidden className="size-3 shrink-0" />
              <span className="truncate">{space.title}</span>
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
              <span className="wrap-anywhere">{reminder}</span>
            </span>
          )}
        </button>
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="icon-sm"
                variant="ghost-muted"
                disabled={pending}
                aria-label={copy.goalActions + " · " + goal.title}
              />
            }
          >
            <EllipsisIcon aria-hidden />
          </MenuTrigger>
          <MenuPopup align="end">
            {actions.map((action) => (
              <MenuItem key={action} onClick={() => void runAction(action)}>
                {copy[action]}
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
      </div>
      {(actions.includes("acknowledge") ||
        actions.includes("snooze") ||
        actions.includes("resume")) && (
        <div className="flex flex-wrap items-center gap-1.5 ps-1">
          {actions.includes("acknowledge") && (
            <Button
              size="xs"
              variant="outline"
              disabled={pending}
              onClick={() => void runAction("acknowledge")}
            >
              {copy.acknowledge}
            </Button>
          )}
          {actions.includes("snooze") && (
            <Button
              size="xs"
              variant="ghost-muted"
              disabled={pending}
              onClick={() => void runAction("snooze")}
            >
              {copy.snooze}
            </Button>
          )}
          {actions.includes("resume") && (
            <Button
              size="xs"
              variant="outline"
              disabled={pending}
              onClick={() => void runAction("resume")}
            >
              {copy.resume}
            </Button>
          )}
        </div>
      )}
    </li>
  );
}
