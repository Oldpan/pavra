import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  clipped,
  type AssistantSession,
  type WorkDraft,
} from "@t3tools/client-runtime/pavra/workspace";
import type { PavraWorkOverview } from "@t3tools/contracts/pavraAssistant";
import type {
  PavraRoutine,
  PavraRoutineChange,
  PavraRoutineProposal,
  PavraRoutinesSnapshot,
} from "@t3tools/contracts/pavraRoutines";
import type { PavraDispatchTask } from "@t3tools/contracts/pavraWork";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { pavraWorkCopy } from "@t3tools/shared/pavra/workCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { PAVRA } from "@t3tools/shared/pavraIdentity";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT, useMessages } from "gt-react";
import { ChevronLeftIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { useNowAfter } from "~/hooks/useDeadline";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useClientSettings } from "~/hooks/useSettings";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { randomUUID } from "~/lib/utils";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  buildDispatchTaskInput,
  buildRoutineSaveChange,
  createWorkComposeForm,
  defaultRoutineSchedule,
  evaluateRoutineProposal,
  isScheduleInFuture,
  isSessionChatArchived,
  proposalSignature,
  resolveDispatchRequestId,
  resolveInitialWorkRoute,
  resolveRoutinesSnapshot,
  resolveValidMachine,
  routineSignature,
  sortRoutineProposals,
  validateWorkComposeForm,
  workDraftKey,
  type DispatchRequestState,
  type PavraWorkMachine,
  type RoutineRepeatChoice,
  type WorkRoute,
} from "./AssistantRoutineModel";
import {
  RoutineComposeStepView,
  RoutineDetailView,
  RoutineManagementListView,
  RoutineProposalReviewView,
  RoutineReviewStepView,
} from "./AssistantRoutineViews";

const noOverviewAtom: Atom.Atom<AsyncResult.AsyncResult<PavraWorkOverview, never>> = Atom.make(
  AsyncResult.initial(),
);
const noMachines: readonly PavraWorkMachine[] = [];

export function AssistantWorkDialog({
  session,
  draft,
  onClose,
}: {
  readonly session: AssistantSession;
  readonly draft: WorkDraft | null;
  readonly onClose: () => void;
}) {
  if (session.routinesSupported !== true) return null;
  const key = `${scopedThreadKey(session.threadRef)}:${workDraftKey(draft)}`;
  return <WorkDialogBody key={key} session={session} draft={draft} onClose={onClose} />;
}

function WorkDialogBody({
  session,
  draft,
  onClose,
}: {
  readonly session: AssistantSession;
  readonly draft: WorkDraft | null;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const copy = pavraWorkspaceCopy(m);
  const wcopy = pavraWorkCopy(m);
  const locale = useFormattingLocale();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);

  const threadKey = scopedThreadKey(session.threadRef);
  const canUpdate = useAtomValue(
    projectEnvironment.pavraUpdateRoutine.permissionAtom(session.threadRef.environmentId),
  );
  const canDispatch = useAtomValue(
    projectEnvironment.pavraDispatchTask.permissionAtom(session.threadRef.environmentId),
  );
  const canReadOverview = useAtomValue(
    projectEnvironment.pavraWorkOverview.permissionAtom(session.threadRef.environmentId),
  );

  const routinesAtom = projectEnvironment.pavraRoutinesAtom(session.threadRef);
  const overviewAtom = canReadOverview
    ? projectEnvironment.pavraWorkOverviewAtom(session.threadRef)
    : noOverviewAtom;
  const routinesProgress = useAtomValue(routinesAtom);
  const refreshRoutines = useAtomRefresh(routinesAtom);
  const overviewProgress = useAtomValue(overviewAtom);
  const refreshOverview = useAtomRefresh(overviewAtom);

  const updateRoutineCommand = useAtomCommand(projectEnvironment.pavraUpdateRoutine, {
    reportFailure: false,
  });
  const dispatchTaskCommand = useAtomCommand(projectEnvironment.pavraDispatchTask, {
    reportFailure: false,
  });

  const [route, setRoute] = useState<WorkRoute>(() => resolveInitialWorkRoute(draft));
  const [composeStep, setComposeStep] = useState<"edit" | "confirm">("edit");
  const [composeReviewRepeat, setComposeReviewRepeat] = useState<RoutineRepeatChoice>("once");
  const [returnedSnapshot, setReturnedSnapshot] = useState<PavraRoutinesSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState(false);
  const inFlightRef = useRef(false);
  const popupRef = useRef<HTMLDivElement>(null);
  const backButtonRef = useRef<HTMLButtonElement>(null);
  const previousViewKeyRef = useRef<string>(`${route.kind}:${composeStep}`);

  const viewKey = `${route.kind}:${route.kind === "compose" ? composeStep : "base"}`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Move keyboard focus to the subview header back control on view transitions.
  useLayoutEffect(() => {
    if (previousViewKeyRef.current !== viewKey && route.kind !== "list") {
      backButtonRef.current?.focus();
    }
    previousViewKeyRef.current = viewKey;
  }, [route.kind, viewKey]);

  const streamSnapshot = routinesProgress._tag === "Success" ? routinesProgress.value : null;
  const snapshot = resolveRoutinesSnapshot(
    streamSnapshot,
    returnedSnapshot,
    session.threadRef.threadId,
  );
  const routinesMismatch =
    routinesProgress._tag === "Success" &&
    routinesProgress.value.threadId !== session.threadRef.threadId;
  const routinesLoading = routinesProgress._tag === "Initial" || routinesProgress.waiting;
  const routinesError = routinesProgress._tag === "Failure" || routinesMismatch;

  const overview =
    canReadOverview &&
    overviewProgress._tag === "Success" &&
    overviewProgress.value.threadId === session.threadRef.threadId
      ? overviewProgress.value
      : null;
  const overviewMismatch =
    canReadOverview &&
    overviewProgress._tag === "Success" &&
    overviewProgress.value.threadId !== session.threadRef.threadId;
  const overviewLoading =
    canReadOverview && (overviewProgress._tag === "Initial" || overviewProgress.waiting);
  const overviewError =
    canReadOverview && (overviewProgress._tag === "Failure" || overviewMismatch);
  const overviewReady = overview !== null && !overviewError;
  const machines = overview?.machines ?? noMachines;

  const archived = isSessionChatArchived(session);
  const sideChat =
    session.workspace.chats.find((chat) => chat.threadId === session.threadRef.threadId) ?? null;
  const displayName = session.workspace.displayName.trim() || PAVRA.name;
  const subtitle = sideChat ? `${displayName} · ${sideChat.title}` : displayName;

  const openTask = (taskId: string, title: string) => {
    if (busy) return;
    onClose();
    session.openSource({ kind: "task", taskId }, clipped(title, 120));
  };

  const navigate = (next: WorkRoute) => {
    setActionError(false);
    setComposeStep("edit");
    setRoute(next);
  };

  const submitRoutineUpdate = async (
    change: PavraRoutineChange,
  ): Promise<PavraRoutinesSnapshot | null> => {
    if (inFlightRef.current || busy || !canUpdate || !snapshot) return null;
    inFlightRef.current = true;
    setBusy(true);
    setActionError(false);
    const outcome = await updateRoutineCommand({
      environmentId: session.threadRef.environmentId,
      input: {
        threadId: session.threadRef.threadId,
        revision: snapshot.revision,
        change,
      },
    });
    inFlightRef.current = false;
    if (!popupRef.current?.isConnected) return null;
    setBusy(false);
    if (outcome._tag === "Success" && outcome.value.threadId === session.threadRef.threadId) {
      setReturnedSnapshot(outcome.value);
      return outcome.value;
    }
    setActionError(true);
    refreshRoutines();
    return null;
  };

  const submitOneTimeDispatch = async (input: PavraDispatchTask): Promise<boolean> => {
    if (inFlightRef.current || busy || !canDispatch || archived) return false;
    inFlightRef.current = true;
    setBusy(true);
    setActionError(false);
    const outcome = await dispatchTaskCommand({
      environmentId: session.threadRef.environmentId,
      input,
    });
    inFlightRef.current = false;
    if (!popupRef.current?.isConnected) return false;
    setBusy(false);
    if (outcome._tag === "Success") return true;
    setActionError(true);
    return false;
  };

  const togglePauseResume = async (routine: PavraRoutine) => {
    if (archived || !canUpdate) return;
    await submitRoutineUpdate({
      action: routine.paused ? "resume" : "pause",
      id: routine.id,
    });
  };

  const runRoutineNow = async (routine: PavraRoutine) => {
    if (archived || !canUpdate || routine.paused || !session.museSupported) return;
    await submitRoutineUpdate({
      action: "runNow",
      id: routine.id,
    });
  };

  const stopRoutine = async (routine: PavraRoutine): Promise<boolean> => {
    if (archived || !canUpdate) return false;
    const next = await submitRoutineUpdate({ action: "remove", id: routine.id });
    if (next && route.kind === "routine" && route.routineId === routine.id) {
      navigate({ kind: "list" });
    }
    return next !== null;
  };

  const proposals = snapshot ? sortRoutineProposals(snapshot.proposals) : [];
  const activeProposalIndex =
    route.kind === "proposal" ? proposals.findIndex((item) => item.id === route.proposalId) : -1;
  const activeProposal = activeProposalIndex >= 0 ? proposals[activeProposalIndex]! : null;
  const activeRoutine =
    route.kind === "routine" || (route.kind === "compose" && route.routineId !== null)
      ? (snapshot?.items.find((item) => item.id === route.routineId) ?? null)
      : null;

  const showBack = route.kind !== "list";
  const headerTitle =
    route.kind === "proposal"
      ? wcopy.reviewSchedule
      : route.kind === "routine"
        ? wcopy.routines
        : route.kind === "compose"
          ? composeStep === "confirm"
            ? composeReviewRepeat === "once"
              ? wcopy.review
              : wcopy.reviewSchedule
            : route.routineId
              ? wcopy.edit
              : wcopy.newWork
          : wcopy.work;

  const handleHeaderBack = () => {
    if (busy) return;
    if (route.kind === "compose" && composeStep === "confirm") {
      setActionError(false);
      setComposeStep("edit");
      return;
    }
    if (route.kind === "compose" && route.routineId && activeRoutine) {
      navigate({ kind: "routine", routineId: route.routineId });
      return;
    }
    navigate({ kind: "list" });
  };

  const stepProposal = (delta: -1 | 1) => {
    if (proposals.length < 2 || busy || activeProposalIndex < 0) return;
    const next = proposals[(activeProposalIndex + delta + proposals.length) % proposals.length];
    if (next) navigate({ kind: "proposal", proposalId: next.id });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup ref={popupRef} showCloseButton={!busy} className="sm:max-w-xl">
        <DialogHeader>
          <div className="flex min-w-0 items-center gap-1.5 pe-7">
            {showBack && (
              <Button
                ref={backButtonRef}
                size="icon"
                variant="ghost-muted"
                disabled={busy}
                aria-label={wcopy.back}
                onClick={handleHeaderBack}
              >
                <ChevronLeftIcon aria-hidden />
              </Button>
            )}
            <div className="min-w-0">
              <DialogTitle>{headerTitle}</DialogTitle>
              <DialogDescription>
                <span className="block truncate text-xs">{subtitle}</span>
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        {route.kind === "proposal" ? (
          routinesLoading && !snapshot ? (
            <>
              <DialogPanel>
                <p role="status" className="py-6 text-center text-sm text-muted-foreground">
                  {gt`Loading…`}
                </p>
              </DialogPanel>
              <DialogFooter>
                <Button variant="outline" onClick={() => navigate({ kind: "list" })}>
                  {wcopy.back}
                </Button>
              </DialogFooter>
            </>
          ) : !activeProposal ? (
            <>
              <DialogPanel>
                <div className="flex flex-col gap-3 py-2">
                  <p role="status" className="text-sm text-muted-foreground">
                    {routinesError ? wcopy.error : copy.unavailable}
                  </p>
                  {routinesError && (
                    <div className="self-start">
                      <Button size="sm" variant="outline" onClick={refreshRoutines}>
                        {wcopy.retry}
                      </Button>
                    </div>
                  )}
                </div>
              </DialogPanel>
              <DialogFooter>
                <Button variant="outline" onClick={() => navigate({ kind: "list" })}>
                  {wcopy.back}
                </Button>
              </DialogFooter>
            </>
          ) : (
            <ProposalReviewPane
              key={activeProposal.id}
              proposal={activeProposal}
              goals={session.workspace.goals}
              proactiveOutreachSupported={session.proactiveOutreachSupported === true}
              proposalIndex={activeProposalIndex}
              proposalCount={proposals.length}
              itemsCount={snapshot?.items.length ?? 0}
              machines={machines}
              overviewReady={overviewReady}
              overviewError={overviewError}
              archived={archived}
              canUpdate={canUpdate}
              canReadOverview={canReadOverview}
              busy={busy}
              actionError={actionError}
              locale={locale}
              timestampFormat={timestampFormat}
              onStepProposal={stepProposal}
              onRetryOverview={refreshOverview}
              onDecide={async (decision) => {
                const updated = await submitRoutineUpdate({
                  action: "decide",
                  id: activeProposal.id,
                  decision,
                });
                if (!updated) return;
                const remaining = sortRoutineProposals(updated.proposals);
                const nextProposal = remaining[0];
                if (nextProposal) {
                  navigate({ kind: "proposal", proposalId: nextProposal.id });
                } else {
                  navigate({ kind: "list" });
                }
              }}
            />
          )
        ) : route.kind === "routine" ? (
          routinesLoading && !snapshot ? (
            <>
              <DialogPanel>
                <p role="status" className="py-6 text-center text-sm text-muted-foreground">
                  {gt`Loading…`}
                </p>
              </DialogPanel>
              <DialogFooter>
                <Button variant="outline" onClick={() => navigate({ kind: "list" })}>
                  {wcopy.back}
                </Button>
              </DialogFooter>
            </>
          ) : !activeRoutine ? (
            <>
              <DialogPanel>
                <div className="flex flex-col gap-3 py-2">
                  <p role="status" className="text-sm text-muted-foreground">
                    {routinesError ? wcopy.error : copy.unavailable}
                  </p>
                  {routinesError && (
                    <div className="self-start">
                      <Button size="sm" variant="outline" onClick={refreshRoutines}>
                        {wcopy.retry}
                      </Button>
                    </div>
                  )}
                </div>
              </DialogPanel>
              <DialogFooter>
                <Button variant="outline" onClick={() => navigate({ kind: "list" })}>
                  {wcopy.back}
                </Button>
              </DialogFooter>
            </>
          ) : (
            <>
              <DialogPanel>
                <RoutineDetailView
                  session={session}
                  routine={activeRoutine}
                  goals={session.workspace.goals}
                  liveMachine={
                    overviewReady ? resolveValidMachine(machines, activeRoutine.machineId) : null
                  }
                  overviewReady={overviewReady}
                  archived={archived}
                  canUpdate={canUpdate}
                  busy={busy}
                  actionError={actionError}
                  locale={locale}
                  timestampFormat={timestampFormat}
                  onEdit={() =>
                    navigate({ kind: "compose", routineId: activeRoutine.id, seed: null })
                  }
                  onPauseResume={() => void togglePauseResume(activeRoutine)}
                  {...(session.museSupported
                    ? { onRunNow: () => void runRoutineNow(activeRoutine) }
                    : {})}
                  onStop={() => stopRoutine(activeRoutine)}
                  onOpenTask={openTask}
                />
              </DialogPanel>
              <DialogFooter>
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={() => navigate({ kind: "list" })}
                >
                  {wcopy.back}
                </Button>
              </DialogFooter>
            </>
          )
        ) : route.kind === "compose" ? (
          route.routineId !== null && routinesLoading && !snapshot ? (
            <>
              <DialogPanel>
                <p role="status" className="py-6 text-center text-sm text-muted-foreground">
                  {gt`Loading…`}
                </p>
              </DialogPanel>
              <DialogFooter>
                <Button variant="outline" onClick={() => navigate({ kind: "list" })}>
                  {wcopy.back}
                </Button>
              </DialogFooter>
            </>
          ) : route.routineId !== null && !activeRoutine ? (
            <>
              <DialogPanel>
                <div className="flex flex-col gap-3 py-2">
                  <p role="status" className="text-sm text-muted-foreground">
                    {routinesError ? wcopy.error : copy.unavailable}
                  </p>
                  {routinesError && (
                    <div className="self-start">
                      <Button size="sm" variant="outline" onClick={refreshRoutines}>
                        {wcopy.retry}
                      </Button>
                    </div>
                  )}
                </div>
              </DialogPanel>
              <DialogFooter>
                <Button variant="outline" onClick={() => navigate({ kind: "list" })}>
                  {wcopy.back}
                </Button>
              </DialogFooter>
            </>
          ) : (
            <ComposePane
              key={`${route.routineId ?? "new"}:${workDraftKey(route.seed)}`}
              threadKey={threadKey}
              session={session}
              editingRoutine={activeRoutine}
              seed={route.seed}
              step={composeStep}
              snapshot={snapshot}
              machines={machines}
              overviewLoading={overviewLoading}
              overviewReady={overviewReady}
              overviewError={overviewError}
              routinesError={routinesError}
              archived={archived}
              canUpdate={canUpdate}
              canDispatch={canDispatch}
              canReadOverview={canReadOverview}
              busy={busy}
              actionError={actionError}
              locale={locale}
              timestampFormat={timestampFormat}
              onClearError={() => setActionError(false)}
              onStepChange={(nextStep, repeat) => {
                setComposeStep(nextStep);
                if (repeat) setComposeReviewRepeat(repeat);
              }}
              onRetryOverview={refreshOverview}
              onRetryRoutines={refreshRoutines}
              onCancel={handleHeaderBack}
              onDispatch={async (input) => {
                const ok = await submitOneTimeDispatch(input);
                if (ok) onClose();
                return ok;
              }}
              onSaveRoutine={async (change) => {
                const updated = await submitRoutineUpdate(change);
                if (updated) {
                  navigate({ kind: "routine", routineId: change.id });
                }
                return updated !== null;
              }}
            />
          )
        ) : (
          <>
            <DialogPanel>
              <RoutineManagementListView
                snapshot={snapshot}
                goals={session.workspace.goals}
                proactiveOutreachSupported={session.proactiveOutreachSupported === true}
                machines={machines}
                overviewReady={overviewReady}
                routinesLoading={routinesLoading}
                routinesError={routinesError}
                archived={archived}
                canUpdate={canUpdate}
                canDispatch={canDispatch}
                busy={busy}
                actionError={actionError}
                locale={locale}
                timestampFormat={timestampFormat}
                onRetryRoutines={refreshRoutines}
                onNewWork={() => navigate({ kind: "compose", routineId: null, seed: { text: "" } })}
                onSelectProposal={(proposalId) => navigate({ kind: "proposal", proposalId })}
                onSelectRoutine={(routineId) => navigate({ kind: "routine", routineId })}
                onEditRoutine={(routineId) => navigate({ kind: "compose", routineId, seed: null })}
                onPauseResume={(routine) => void togglePauseResume(routine)}
                {...(session.museSupported
                  ? { onRunNow: (routine) => void runRoutineNow(routine) }
                  : {})}
                onStopRoutine={stopRoutine}
              />
            </DialogPanel>
            <DialogFooter>
              <Button variant="outline" disabled={busy} onClick={onClose}>
                {copy.close}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogPopup>
    </Dialog>
  );
}

function ProposalReviewPane({
  proposal,
  goals,
  proactiveOutreachSupported,
  proposalIndex,
  proposalCount,
  itemsCount,
  machines,
  overviewReady,
  overviewError,
  archived,
  canUpdate,
  canReadOverview,
  busy,
  actionError,
  locale,
  timestampFormat,
  onStepProposal,
  onRetryOverview,
  onDecide,
}: {
  readonly proposal: PavraRoutineProposal;
  readonly goals: AssistantSession["workspace"]["goals"];
  readonly proactiveOutreachSupported: boolean;
  readonly proposalIndex: number;
  readonly proposalCount: number;
  readonly itemsCount: number;
  readonly machines: readonly PavraWorkMachine[];
  readonly overviewReady: boolean;
  readonly overviewError: boolean;
  readonly archived: boolean;
  readonly canUpdate: boolean;
  readonly canReadOverview: boolean;
  readonly busy: boolean;
  readonly actionError: boolean;
  readonly locale: string | undefined;
  readonly timestampFormat: TimestampFormat;
  readonly onStepProposal: (delta: -1 | 1) => void;
  readonly onRetryOverview: () => void;
  readonly onDecide: (decision: "accept" | "dismiss") => Promise<void>;
}) {
  const wcopy = pavraWorkCopy(useMessages());
  const [baseSignature, setBaseSignature] = useState(() => proposalSignature(proposal));
  const startAtMs = Date.parse(proposal.schedule.startAt);
  const nowMs = useNowAfter(Number.isFinite(startAtMs) ? startAtMs : null);
  const conflict = baseSignature !== proposalSignature(proposal);

  const evaluation = evaluateRoutineProposal(proposal, machines, {
    archived,
    canUpdate,
    canReadOverview,
    conflict,
    overviewReady,
    overviewError,
    nowMs,
    itemsCount,
  });

  const decide = (decision: "accept" | "dismiss") => {
    if (busy) return;
    if (decision === "dismiss") {
      if (!evaluation.canDismiss) return;
      void onDecide("dismiss");
      return;
    }
    if (!evaluation.canAccept || !isScheduleInFuture(proposal.schedule.startAt, Date.now())) {
      return;
    }
    void onDecide("accept");
  };

  return (
    <>
      <DialogPanel>
        <RoutineProposalReviewView
          proposal={proposal}
          goals={goals}
          proactiveOutreachSupported={proactiveOutreachSupported}
          proposalIndex={proposalIndex}
          proposalCount={proposalCount}
          evaluation={evaluation}
          busy={busy}
          actionError={actionError}
          locale={locale}
          timestampFormat={timestampFormat}
          onStepProposal={onStepProposal}
          onReloadProposal={() => setBaseSignature(proposalSignature(proposal))}
          onRetryOverview={onRetryOverview}
        />
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:flex-wrap sm:justify-end">
          <Button
            variant="outline"
            size="multiline"
            disabled={busy || !evaluation.canDismiss}
            onClick={() => decide("dismiss")}
          >
            {wcopy.dismiss}
          </Button>
          {evaluation.canAccept && (
            <Button
              variant="default"
              size="multiline"
              disabled={busy}
              onClick={() => decide("accept")}
            >
              {wcopy.confirm}
            </Button>
          )}
        </div>
      </DialogPanel>
    </>
  );
}

function ComposePane({
  threadKey,
  session,
  editingRoutine,
  seed,
  step,
  snapshot,
  machines,
  overviewLoading,
  overviewReady,
  overviewError,
  routinesError,
  archived,
  canUpdate,
  canDispatch,
  canReadOverview,
  busy,
  actionError,
  locale,
  timestampFormat,
  onClearError,
  onStepChange,
  onRetryOverview,
  onRetryRoutines,
  onCancel,
  onDispatch,
  onSaveRoutine,
}: {
  readonly threadKey: string;
  readonly session: AssistantSession;
  readonly editingRoutine: PavraRoutine | null;
  readonly seed: WorkDraft | null;
  readonly step: "edit" | "confirm";
  readonly snapshot: PavraRoutinesSnapshot | null;
  readonly machines: readonly PavraWorkMachine[];
  readonly overviewLoading: boolean;
  readonly overviewReady: boolean;
  readonly overviewError: boolean;
  readonly routinesError: boolean;
  readonly archived: boolean;
  readonly canUpdate: boolean;
  readonly canDispatch: boolean;
  readonly canReadOverview: boolean;
  readonly busy: boolean;
  readonly actionError: boolean;
  readonly locale: string | undefined;
  readonly timestampFormat: TimestampFormat;
  readonly onClearError: () => void;
  readonly onStepChange: (nextStep: "edit" | "confirm", repeat?: RoutineRepeatChoice) => void;
  readonly onRetryOverview: () => void;
  readonly onRetryRoutines: () => void;
  readonly onCancel: () => void;
  readonly onDispatch: (input: PavraDispatchTask) => Promise<boolean>;
  readonly onSaveRoutine: (
    change: Extract<PavraRoutineChange, { action: "save" }>,
  ) => Promise<boolean>;
}) {
  const wcopy = pavraWorkCopy(useMessages());
  const isEditing = editingRoutine !== null;
  const [routineId] = useState(() => editingRoutine?.id ?? randomUUID());
  const [baseSignature, setBaseSignature] = useState<string | null>(() =>
    editingRoutine ? routineSignature(editingRoutine) : null,
  );
  const [form, setForm] = useState(() => createWorkComposeForm(Date.now(), editingRoutine, seed));
  const [reloadToken, setReloadToken] = useState(0);
  const dispatchReqRef = useRef<DispatchRequestState | null>(null);

  const liveRoutine = isEditing
    ? (snapshot?.items.find((item) => item.id === routineId) ?? null)
    : null;
  const routineRemoved = isEditing && snapshot !== null && liveRoutine === null;
  const conflict =
    baseSignature !== null && routineSignature(liveRoutine ?? editingRoutine) !== baseSignature;

  const minuteMs = Date.parse(useNowMinute() + ":00Z");
  const startAtMs = form.repeat !== "once" ? Date.parse(form.schedule.startAt) : Number.NaN;
  const deadlineNowMs = useNowAfter(Number.isFinite(startAtMs) ? startAtMs : null);
  const nowMs = Math.max(minuteMs, deadlineNowMs);

  const validation = validateWorkComposeForm(form, machines, {
    isEditing,
    archived,
    canDispatch,
    canUpdate,
    canReadOverview,
    conflict: conflict || routineRemoved,
    overviewReady,
    overviewError,
    hasSnapshot: snapshot !== null,
    itemsCount: snapshot?.items.length ?? 0,
    nowMs,
  });

  const handleChangeForm = (next: typeof form) => {
    onClearError();
    setForm(next);
  };

  const handleChangeRepeat = (nextRepeat: RoutineRepeatChoice) => {
    onClearError();
    if (nextRepeat === "once") {
      setForm({ ...form, repeat: "once" });
      return;
    }
    const nextSchedule = isScheduleInFuture(form.schedule.startAt, Date.now())
      ? { ...form.schedule, repeat: nextRepeat }
      : defaultRoutineSchedule(Date.now(), liveRoutine ?? editingRoutine, nextRepeat);
    setForm({ ...form, repeat: nextRepeat, schedule: nextSchedule });
  };

  const handleReloadRoutine = () => {
    if (!liveRoutine) return;
    onClearError();
    setBaseSignature(routineSignature(liveRoutine));
    setForm(createWorkComposeForm(Date.now(), liveRoutine, null));
    setReloadToken((token) => token + 1);
    onStepChange("edit");
  };

  const enterReviewStep = () => {
    if (busy || !validation.canProceed) return;
    onClearError();
    onStepChange("confirm", form.repeat);
  };

  const confirmAndSubmit = async () => {
    if (busy || !validation.canProceed) return;
    if (form.repeat === "once") {
      const request = resolveDispatchRequestId(
        dispatchReqRef.current,
        { threadKey, machineId: form.machineId, text: form.text },
        randomUUID,
      );
      dispatchReqRef.current = request;
      const payload = buildDispatchTaskInput(session.threadRef.threadId, request.requestId, form);
      if (!payload) return;
      const ok = await onDispatch(payload);
      if (ok) dispatchReqRef.current = null;
      return;
    }
    if (!isScheduleInFuture(form.schedule.startAt, Date.now())) return;
    const change = buildRoutineSaveChange(routineId, form, liveRoutine ?? editingRoutine, {
      museSupported: session.museSupported === true,
      proactiveOutreachSupported: session.proactiveOutreachSupported === true,
    });
    if (!change) return;
    await onSaveRoutine(change);
  };

  return (
    <>
      <DialogPanel>
        {step === "edit" ? (
          <RoutineComposeStepView
            form={form}
            goals={session.workspace.goals}
            museSupported={session.museSupported === true}
            proactiveOutreachSupported={session.proactiveOutreachSupported === true}
            isEditing={isEditing}
            machines={machines}
            overviewLoading={overviewLoading}
            overviewError={overviewError}
            routinesError={routinesError}
            archived={archived}
            conflict={conflict || routineRemoved}
            routineRemoved={routineRemoved}
            validation={validation}
            busy={busy}
            reloadToken={reloadToken}
            onChange={handleChangeForm}
            onChangeRepeat={handleChangeRepeat}
            onRetryOverview={onRetryOverview}
            onRetryRoutines={onRetryRoutines}
            onReloadRoutine={handleReloadRoutine}
          />
        ) : (
          <RoutineReviewStepView
            timestampFormat={timestampFormat}
            form={form}
            goals={session.workspace.goals}
            museSupported={session.museSupported === true}
            proactiveOutreachSupported={session.proactiveOutreachSupported === true}
            validation={validation}
            archived={archived}
            conflict={conflict || routineRemoved}
            routineRemoved={routineRemoved}
            busy={busy}
            actionError={actionError}
            locale={locale}
            onReloadRoutine={handleReloadRoutine}
          />
        )}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:flex-wrap sm:justify-end">
          {step === "edit" ? (
            <>
              <Button variant="outline" disabled={busy} onClick={onCancel}>
                {wcopy.cancel}
              </Button>
              <Button
                variant="default"
                disabled={busy || !validation.canProceed}
                onClick={enterReviewStep}
              >
                {form.repeat === "once" ? wcopy.review : wcopy.reviewSchedule}
              </Button>
            </>
          ) : (
            <>
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => {
                  onClearError();
                  onStepChange("edit");
                }}
              >
                {wcopy.back}
              </Button>
              <Button
                variant="default"
                disabled={busy || !validation.canProceed}
                onClick={() => void confirmAndSubmit()}
              >
                {form.repeat === "once" ? wcopy.dispatch : wcopy.confirm}
              </Button>
            </>
          )}
        </div>
      </DialogPanel>
    </>
  );
}
