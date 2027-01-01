import { RegistryContext, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  clipped,
  type AssistantSession,
  type WorkDraft,
} from "@t3tools/client-runtime/pavra/workspace";
import type { PavraWorkerHandoffMode } from "@t3tools/contracts/pavraAssistant";
import type {
  PavraRoutine,
  PavraRoutineProposal,
  PavraRoutinesSnapshot,
} from "@t3tools/contracts/pavraRoutines";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraWorkCopy } from "@t3tools/shared/pavra/workCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useMessages } from "gt-react-native";
import { useContext, useEffect, useRef, useState } from "react";
import { Keyboard, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { useNowAfter, useNowMinuteMs } from "../../lib/clock";
import { uuidv4 } from "../../lib/uuid";
import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import { matchingWorkOverview } from "./AssistantResults.logic";
import {
  RoutineDetailView,
  RoutineListView,
  RoutineProposalReviewView,
  WorkAlertBanner,
  WorkComposeView,
  WorkConfirmView,
} from "./AssistantRoutineViews";
import {
  buildDispatchTaskInput,
  buildSaveRoutineChange,
  canResumeRoutine,
  createFormFromDraft,
  createFormFromRoutine,
  dispatchSignature,
  evaluateRoutineProposal,
  evaluateWorkForm,
  hasRoutineConflict,
  initialWorkView,
  latestRoutinesSnapshot,
  matchingRoutinesSnapshot,
  proposalSignature,
  resolveDispatchRequestId,
  routineSignature,
  workDraftKey,
  type PendingDispatchKey,
  type WorkMachine,
  type WorkSheetView,
} from "./AssistantWork.logic";

const idleRoutinesAtom = Atom.make(AsyncResult.initial<never, never>());
const idleOverviewAtom = Atom.make(AsyncResult.initial<never, never>());
const noMachines: readonly WorkMachine[] = [];
const noRoutineItems: readonly PavraRoutine[] = [];
const noRoutineProposals: readonly PavraRoutineProposal[] = [];

export function AssistantWorkSheet({
  session,
  draft,
  onClose,
}: {
  readonly session: AssistantSession;
  readonly draft: WorkDraft | null;
  readonly onClose: () => void;
}) {
  return (
    <AssistantWorkSheetBody
      key={`${session.threadRef.environmentId}:${session.threadRef.threadId}`}
      session={session}
      draft={draft}
      onClose={onClose}
    />
  );
}

function AssistantWorkSheetBody({
  session,
  draft,
  onClose,
}: {
  readonly session: AssistantSession;
  readonly draft: WorkDraft | null;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const workCopy = pavraWorkCopy(m);
  const pCopy = pavraProactiveCopy(m);
  const wCopy = pavraWorkspaceCopy(m);
  const [handoffBusy, setHandoffBusy] = useState(false);
  const workerHandoffMode = session.workspace?.workerHandoffMode;
  const currentHandoffMode: PavraWorkerHandoffMode = workerHandoffMode ?? "immediate";
  const handoffOptions = [
    { mode: "immediate" as const, label: pCopy.handoffImmediate, hint: pCopy.handoffImmediateHint },
    { mode: "batch" as const, label: pCopy.handoffBatch, hint: pCopy.handoffBatchHint },
    { mode: "silent" as const, label: pCopy.handoffSilent, hint: pCopy.handoffSilentHint },
  ];
  const selectHandoffMode = async (mode: PavraWorkerHandoffMode) => {
    if (handoffBusy || mode === currentHandoffMode) return;
    setHandoffBusy(true);
    await session.save({ action: "setWorkerHandoffMode", mode });
    if (mounted.current) setHandoffBusy(false);
  };
  const registry = useContext(RegistryContext);
  const { environmentId, threadId } = session.threadRef;
  const routinesSupported = session.routinesSupported === true;

  const rawCanUpdateRoutine = useAtomValue(
    projectEnvironment.pavraUpdateRoutine.permissionAtom(environmentId),
  );
  const canUpdateRoutine = routinesSupported && rawCanUpdateRoutine;
  const canDispatchTask = useAtomValue(
    projectEnvironment.pavraDispatchTask.permissionAtom(environmentId),
  );
  const canReadOverview = useAtomValue(
    projectEnvironment.pavraWorkOverview.permissionAtom(environmentId),
  );

  const routinesAtom = routinesSupported
    ? projectEnvironment.pavraRoutinesAtom(session.threadRef)
    : idleRoutinesAtom;
  const routinesProgress = useAtomValue(routinesAtom);
  const refreshRoutines = useAtomRefresh(routinesAtom);

  const overviewAtom = canReadOverview
    ? projectEnvironment.pavraWorkOverviewAtom(session.threadRef)
    : idleOverviewAtom;
  const overviewProgress = useAtomValue(overviewAtom);
  const refreshOverview = useAtomRefresh(overviewAtom);

  const updateRoutine = useAtomCommand(projectEnvironment.pavraUpdateRoutine, {
    reportFailure: false,
  });
  const dispatchTask = useAtomCommand(projectEnvironment.pavraDispatchTask, {
    reportFailure: false,
  });

  const archived = session.workspace.chats.some(
    (chat) => chat.threadId === threadId && chat.archived,
  );
  const streamedSnapshot =
    routinesSupported && routinesProgress._tag === "Success"
      ? matchingRoutinesSnapshot(routinesProgress.value, threadId)
      : null;
  const [returnedSnapshot, setReturnedSnapshot] = useState<PavraRoutinesSnapshot | null>(null);
  const snapshot = latestRoutinesSnapshot(streamedSnapshot, returnedSnapshot, threadId);
  const routinesLoaded = routinesSupported && snapshot !== null;
  const routinesLoading =
    routinesSupported &&
    snapshot === null &&
    (routinesProgress._tag === "Initial" || routinesProgress.waiting === true);
  const routinesFailed =
    routinesSupported &&
    snapshot === null &&
    (routinesProgress._tag === "Failure" ||
      (routinesProgress._tag === "Success" && streamedSnapshot === null));
  const routines = snapshot?.items ?? noRoutineItems;
  const proposals = snapshot?.proposals ?? noRoutineProposals;

  const overview =
    canReadOverview && overviewProgress._tag === "Success"
      ? matchingWorkOverview(overviewProgress.value, threadId)
      : null;
  const overviewLoaded = canReadOverview && overview !== null;
  const overviewLoading =
    canReadOverview && (overviewProgress._tag === "Initial" || overviewProgress.waiting === true);
  const overviewFailed =
    canReadOverview &&
    (overviewProgress._tag === "Failure" ||
      (overviewProgress._tag === "Success" && overview === null));
  const machines = overview?.machines ?? noMachines;

  const currentDraftKey = workDraftKey(draft);
  const initialMinuteMs = useNowMinuteMs(true);
  const [prevDraftKey, setPrevDraftKey] = useState(currentDraftKey);
  const [view, setView] = useState<WorkSheetView>(() =>
    initialWorkView(draft, initialMinuteMs, uuidv4()),
  );
  const [proposalBase, setProposalBase] = useState<{
    readonly id: string;
    readonly signature: string;
  } | null>(null);
  const [stopConfirmBase, setStopConfirmBase] = useState<string | null>(null);
  const [busyConfirm, setBusyConfirm] = useState(false);
  const [busyDecision, setBusyDecision] = useState<"accept" | "dismiss" | null>(null);
  const [busyRoutineAction, setBusyRoutineAction] = useState<
    "pause" | "resume" | "remove" | "runNow" | null
  >(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const inFlight = useRef(false);
  const mounted = useRef(false);
  const pendingDispatchRef = useRef<PendingDispatchKey | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Ignore async RPC completions after closing or switching chats.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  if (prevDraftKey !== currentDraftKey) {
    setPrevDraftKey(currentDraftKey);
    setView(initialWorkView(draft, initialMinuteMs, uuidv4()));
    setProposalBase(null);
    setStopConfirmBase(null);
    setSubmitError(null);
  }

  const activeProposal =
    view.kind === "proposal"
      ? (proposals.find((item) => item.id === view.proposalId) ?? null)
      : null;
  const activeRoutine =
    view.kind === "detail" ? (routines.find((item) => item.id === view.routineId) ?? null) : null;

  if (
    view.kind === "proposal" &&
    activeProposal !== null &&
    proposalBase?.id !== activeProposal.id
  ) {
    setProposalBase({ id: activeProposal.id, signature: proposalSignature(activeProposal) });
  } else if (view.kind !== "proposal" && proposalBase !== null) {
    setProposalBase(null);
  }

  if (view.kind !== "detail" && stopConfirmBase !== null) {
    setStopConfirmBase(null);
  }

  const deadlineMs =
    view.kind === "proposal" && activeProposal !== null
      ? Date.parse(activeProposal.schedule.startAt)
      : (view.kind === "compose" || view.kind === "confirm") && view.form.repeat !== "once"
        ? Date.parse(view.form.schedule.startAt)
        : Number.NaN;
  const deadlineNowMs = useNowAfter(Number.isFinite(deadlineMs) ? deadlineMs : null);
  const nowMs = Math.max(initialMinuteMs, deadlineNowMs);

  const busy = busyConfirm || busyDecision !== null || busyRoutineAction !== null;

  const formEvaluation =
    view.kind === "compose" || view.kind === "confirm"
      ? evaluateWorkForm(view.form, {
          archived,
          canDispatchTask,
          canUpdateRoutine,
          canReadOverview,
          overviewLoaded,
          overviewFailed,
          routinesLoaded,
          routinesFailed,
          machines,
          routines,
          nowMs,
        })
      : null;

  const proposalEvaluation =
    activeProposal !== null
      ? evaluateRoutineProposal(activeProposal, {
          archived,
          canUpdateRoutine,
          canReadOverview,
          overviewLoaded,
          overviewFailed,
          machines,
          routinesCount: routines.length,
          nowMs,
          baseSignature: proposalBase?.id === activeProposal.id ? proposalBase.signature : null,
        })
      : null;

  const sheetTitle =
    view.kind === "list"
      ? workCopy.work
      : view.kind === "proposal"
        ? workCopy.reviewSchedule
        : view.kind === "detail"
          ? workCopy.routines
          : view.kind === "compose"
            ? view.form.editingRoutineId !== null
              ? workCopy.edit
              : workCopy.newWork
            : view.form.repeat === "once"
              ? workCopy.review
              : workCopy.reviewSchedule;

  const goToList = () => {
    setSubmitError(null);
    setStopConfirmBase(null);
    setView({ kind: "list" });
  };

  const handleRetryRoutines = () => {
    setSubmitError(null);
    refreshRoutines();
  };

  const handleConfirmSubmit = async () => {
    if (inFlight.current || view.kind !== "confirm") return;
    const liveCanDispatch = registry.get(
      projectEnvironment.pavraDispatchTask.permissionAtom(environmentId),
    );
    const liveCanUpdateRoutine =
      routinesSupported &&
      registry.get(projectEnvironment.pavraUpdateRoutine.permissionAtom(environmentId));
    const liveCanReadOverview = registry.get(
      projectEnvironment.pavraWorkOverview.permissionAtom(environmentId),
    );
    const liveNowMs = Date.now();
    const liveEval = evaluateWorkForm(view.form, {
      archived,
      canDispatchTask: liveCanDispatch,
      canUpdateRoutine: liveCanUpdateRoutine,
      canReadOverview: liveCanReadOverview,
      overviewLoaded,
      overviewFailed,
      routinesLoaded,
      routinesFailed,
      machines,
      routines,
      nowMs: liveNowMs,
    });
    if (!liveEval.valid || !liveEval.selectedMachine) {
      setSubmitError(null);
      return;
    }

    if (!liveEval.isRecurring) {
      const signature = dispatchSignature(
        environmentId,
        threadId,
        liveEval.selectedMachine.id,
        liveEval.trimmedText,
      );
      const pending = resolveDispatchRequestId(pendingDispatchRef.current, signature, uuidv4);
      pendingDispatchRef.current = pending;
      const input = buildDispatchTaskInput(threadId, pending.requestId, liveEval);
      if (!input) return;

      inFlight.current = true;
      setBusyConfirm(true);
      setSubmitError(null);
      const outcome = await dispatchTask({ environmentId, input }).catch(() => null);
      inFlight.current = false;
      if (!mounted.current) return;
      setBusyConfirm(false);

      if (outcome?._tag === "Success") {
        pendingDispatchRef.current = null;
        if (view.openedDirectly) onClose();
        else goToList();
      } else {
        setSubmitError(workCopy.error);
      }
      return;
    }

    if (!snapshot) return;
    const change = buildSaveRoutineChange(view.form, liveEval, {
      museSupported: session.museSupported === true,
      proactiveOutreachSupported: session.proactiveOutreachSupported === true,
    });
    if (!change) return;

    inFlight.current = true;
    setBusyConfirm(true);
    setSubmitError(null);
    const outcome = await updateRoutine({
      environmentId,
      input: { threadId, revision: snapshot.revision, change },
    }).catch(() => null);
    inFlight.current = false;
    if (!mounted.current) return;
    setBusyConfirm(false);

    if (outcome?._tag === "Success") {
      const nextSnap = matchingRoutinesSnapshot(outcome.value, threadId);
      if (nextSnap) setReturnedSnapshot(nextSnap);
      if (view.returnToRoutineId !== null) {
        setView({
          kind: "detail",
          routineId: change.id,
          openedDirectly: view.openedDirectly,
        });
      } else if (view.openedDirectly) {
        onClose();
      } else {
        setView({
          kind: "detail",
          routineId: change.id,
          openedDirectly: false,
        });
      }
    } else {
      refreshRoutines();
      setSubmitError(workCopy.error);
    }
  };

  const handleDecideProposal = async (decision: "accept" | "dismiss") => {
    if (inFlight.current || view.kind !== "proposal" || !activeProposal || !snapshot) return;
    const liveCanUpdateRoutine =
      routinesSupported &&
      registry.get(projectEnvironment.pavraUpdateRoutine.permissionAtom(environmentId));
    const liveCanReadOverview = registry.get(
      projectEnvironment.pavraWorkOverview.permissionAtom(environmentId),
    );
    const liveEval = evaluateRoutineProposal(activeProposal, {
      archived,
      canUpdateRoutine: liveCanUpdateRoutine,
      canReadOverview: liveCanReadOverview,
      overviewLoaded,
      overviewFailed,
      machines,
      routinesCount: routines.length,
      nowMs: Date.now(),
      baseSignature: proposalBase?.id === activeProposal.id ? proposalBase.signature : null,
    });
    if (decision === "accept" && !liveEval.canAccept) return;
    if (decision === "dismiss" && !liveEval.canDismiss) return;

    inFlight.current = true;
    setBusyDecision(decision);
    setSubmitError(null);
    const outcome = await updateRoutine({
      environmentId,
      input: {
        threadId,
        revision: snapshot.revision,
        change: { action: "decide", id: activeProposal.id, decision },
      },
    }).catch(() => null);
    inFlight.current = false;
    if (!mounted.current) return;
    setBusyDecision(null);

    if (outcome?._tag === "Success") {
      const nextSnap = matchingRoutinesSnapshot(outcome.value, threadId);
      if (nextSnap) setReturnedSnapshot(nextSnap);
      const remainingProposals = nextSnap
        ? nextSnap.proposals
        : proposals.filter((item) => item.id !== activeProposal.id);
      if (view.openedDirectly && remainingProposals.length === 0) onClose();
      else goToList();
    } else {
      refreshRoutines();
      setSubmitError(workCopy.error);
    }
  };

  const handleRoutineAction = async (action: "pause" | "resume" | "remove" | "runNow") => {
    if (inFlight.current || view.kind !== "detail" || !activeRoutine || !snapshot) return;
    const liveCanUpdateRoutine =
      routinesSupported &&
      registry.get(projectEnvironment.pavraUpdateRoutine.permissionAtom(environmentId));
    if (!liveCanUpdateRoutine) return;
    if (
      action === "resume" &&
      !canResumeRoutine(activeRoutine, {
        archived,
        canUpdateRoutine: liveCanUpdateRoutine,
        overviewLoaded,
        machines,
      })
    ) {
      return;
    }
    if (
      action === "runNow" &&
      (archived || activeRoutine.paused || session.museSupported !== true)
    ) {
      return;
    }
    if (
      action === "remove" &&
      (stopConfirmBase === null || hasRoutineConflict(stopConfirmBase, activeRoutine))
    ) {
      return;
    }

    inFlight.current = true;
    setBusyRoutineAction(action);
    setSubmitError(null);
    const outcome = await updateRoutine({
      environmentId,
      input: {
        threadId,
        revision: snapshot.revision,
        change: { action, id: activeRoutine.id },
      },
    }).catch(() => null);
    inFlight.current = false;
    if (!mounted.current) return;
    setBusyRoutineAction(null);

    if (outcome?._tag === "Success") {
      const nextSnap = matchingRoutinesSnapshot(outcome.value, threadId);
      if (nextSnap) setReturnedSnapshot(nextSnap);
      setStopConfirmBase(null);
      if (action === "remove") {
        const emptyAfterRemove =
          nextSnap !== null && nextSnap.items.length === 0 && nextSnap.proposals.length === 0;
        if (view.openedDirectly && emptyAfterRemove) onClose();
        else goToList();
      }
    } else {
      refreshRoutines();
      setSubmitError(workCopy.error);
    }
  };

  const handleReloadEditConflict = () => {
    if (view.kind !== "compose" && view.kind !== "confirm") return;
    setSubmitError(null);
    if (view.form.editingRoutineId === null) return;
    const liveRoutine = routines.find((item) => item.id === view.form.editingRoutineId) ?? null;
    if (!liveRoutine) {
      goToList();
      return;
    }
    setView({
      kind: "compose",
      form: createFormFromRoutine(liveRoutine, Date.now()),
      openedDirectly: view.openedDirectly,
      returnToRoutineId: liveRoutine.id,
    });
  };

  const canCreateAny = canReadOverview && (canDispatchTask || canUpdateRoutine);

  return (
    <Sheet title={sheetTitle} dismissDisabled={busy} onClose={onClose} androidInitiallyExpanded>
      <SheetScrollView
        key={view.kind === "proposal" ? `proposal:${view.proposalId}` : view.kind}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        contentContainerStyle={{
          paddingHorizontal: 18,
          paddingTop: 14,
          paddingBottom: 28,
          gap: 16,
        }}
      >
        {view.kind === "list" ? (
          <>
            {session.proactiveSupported !== false && workerHandoffMode !== undefined ? (
              <View className="gap-2 border-b border-border-subtle pb-4">
                <Text className="font-t3-semibold text-sm text-foreground">
                  {pCopy.handoffModeTitle}
                </Text>
                <Text className="text-xs leading-relaxed text-foreground-secondary">
                  {pCopy.handoffModeHint}
                </Text>
                <View className="flex-row flex-wrap gap-1.5">
                  {handoffOptions.map((option) => (
                    <Button
                      key={option.mode}
                      size="compact"
                      tone={currentHandoffMode === option.mode ? "contrast" : "secondary"}
                      selected={currentHandoffMode === option.mode}
                      disabled={handoffBusy}
                      label={option.label}
                      onPress={() => void selectHandoffMode(option.mode)}
                    />
                  ))}
                </View>
                <Text className="text-xs text-foreground-muted">
                  {handoffOptions.find((item) => item.mode === currentHandoffMode)?.hint}
                </Text>
              </View>
            ) : null}
            <RoutineListView
              routines={routines}
              proposals={proposals}
              goals={session.workspace.goals}
              proactiveOutreachSupported={session.proactiveOutreachSupported === true}
              machines={machines}
              overviewLoaded={overviewLoaded}
              routinesLoading={routinesLoading}
              routinesFailed={routinesFailed}
              archived={archived}
              canCreateAny={canCreateAny}
              canUpdateRoutine={canUpdateRoutine}
              canReadOverview={canReadOverview}
              overviewFailed={overviewFailed}
              nowMs={nowMs}
              onRetryRoutines={handleRetryRoutines}
              onNewWork={() => {
                Keyboard.dismiss();
                setSubmitError(null);
                setView({
                  kind: "compose",
                  form: createFormFromDraft(null, Date.now(), uuidv4()),
                  openedDirectly: false,
                  returnToRoutineId: null,
                });
              }}
              onSelectProposal={(proposalId) => {
                Keyboard.dismiss();
                setSubmitError(null);
                setView({ kind: "proposal", proposalId, openedDirectly: false });
              }}
              onSelectRoutine={(routineId) => {
                Keyboard.dismiss();
                setSubmitError(null);
                setStopConfirmBase(null);
                setView({ kind: "detail", routineId, openedDirectly: false });
              }}
            />
          </>
        ) : view.kind === "compose" && formEvaluation !== null ? (
          <WorkComposeView
            form={view.form}
            goals={session.workspace.goals}
            museSupported={session.museSupported === true}
            proactiveOutreachSupported={session.proactiveOutreachSupported === true}
            evaluation={formEvaluation}
            machines={machines}
            overviewLoading={overviewLoading}
            overviewFailed={overviewFailed}
            canReadOverview={canReadOverview}
            nowMs={nowMs}
            busy={busy}
            showBack={!view.openedDirectly || view.returnToRoutineId !== null}
            onBack={() => {
              setSubmitError(null);
              if (view.returnToRoutineId !== null) {
                setView({
                  kind: "detail",
                  routineId: view.returnToRoutineId,
                  openedDirectly: view.openedDirectly,
                });
              } else {
                goToList();
              }
            }}
            onChangeForm={(nextForm) => {
              setSubmitError(null);
              setView({ ...view, form: nextForm });
            }}
            onRefreshMachines={refreshOverview}
            onRetryRoutines={handleRetryRoutines}
            onReloadConflict={handleReloadEditConflict}
            onCancel={() => {
              setSubmitError(null);
              if (view.returnToRoutineId !== null) {
                setView({
                  kind: "detail",
                  routineId: view.returnToRoutineId,
                  openedDirectly: view.openedDirectly,
                });
              } else if (view.openedDirectly) {
                onClose();
              } else {
                goToList();
              }
            }}
            onReview={() => {
              setSubmitError(null);
              setView({
                kind: "confirm",
                form: view.form,
                openedDirectly: view.openedDirectly,
                returnToRoutineId: view.returnToRoutineId,
              });
            }}
          />
        ) : view.kind === "confirm" && formEvaluation !== null ? (
          <WorkConfirmView
            form={view.form}
            goals={session.workspace.goals}
            museSupported={session.museSupported === true}
            proactiveOutreachSupported={session.proactiveOutreachSupported === true}
            evaluation={formEvaluation}
            busy={busyConfirm}
            submitError={submitError}
            onBack={() => {
              setSubmitError(null);
              setView({
                kind: "compose",
                form: view.form,
                openedDirectly: view.openedDirectly,
                returnToRoutineId: view.returnToRoutineId,
              });
            }}
            onRetryRoutines={handleRetryRoutines}
            onReloadConflict={handleReloadEditConflict}
            onConfirm={() => void handleConfirmSubmit()}
          />
        ) : view.kind === "proposal" ? (
          routinesLoading ? (
            <View className="items-center py-8">
              <AppActivityIndicator />
            </View>
          ) : routinesFailed ? (
            <View className="gap-4">
              <Button
                size="compact"
                tone="text"
                icon="arrow.left"
                label={workCopy.work}
                onPress={goToList}
              />
              <WorkAlertBanner
                tone="danger"
                icon="exclamationmark.triangle"
                message={workCopy.error}
                actionLabel={workCopy.retry}
                onAction={handleRetryRoutines}
              />
            </View>
          ) : activeProposal !== null && proposalEvaluation !== null ? (
            <RoutineProposalReviewView
              proposal={activeProposal}
              allProposals={proposals}
              goals={session.workspace.goals}
              proactiveOutreachSupported={session.proactiveOutreachSupported === true}
              evaluation={proposalEvaluation}
              busyDecision={busyDecision}
              submitError={submitError}
              onBackToList={goToList}
              onSelectProposal={(proposalId) => {
                setSubmitError(null);
                setView({ ...view, proposalId });
              }}
              onRetryMachines={refreshOverview}
              onDecide={(decision) => void handleDecideProposal(decision)}
            />
          ) : (
            <View className="gap-4">
              <Button
                size="compact"
                tone="text"
                icon="arrow.left"
                label={workCopy.work}
                onPress={goToList}
              />
              <WorkAlertBanner icon="exclamationmark.triangle" message={wCopy.unavailable} />
            </View>
          )
        ) : routinesLoading ? (
          <View className="items-center py-8">
            <AppActivityIndicator />
          </View>
        ) : routinesFailed ? (
          <View className="gap-4">
            <Button
              size="compact"
              tone="text"
              icon="arrow.left"
              label={workCopy.work}
              onPress={goToList}
            />
            <WorkAlertBanner
              tone="danger"
              icon="exclamationmark.triangle"
              message={workCopy.error}
              actionLabel={workCopy.retry}
              onAction={handleRetryRoutines}
            />
          </View>
        ) : activeRoutine !== null ? (
          <RoutineDetailView
            routine={activeRoutine}
            goals={session.workspace.goals}
            proactiveOutreachSupported={session.proactiveOutreachSupported === true}
            machines={machines}
            overviewLoaded={overviewLoaded}
            archived={archived}
            canUpdateRoutine={canUpdateRoutine}
            canReadOverview={canReadOverview}
            tasksSupported={session.tasksSupported === true}
            busyAction={busyRoutineAction}
            stopConfirmBase={stopConfirmBase}
            actionError={submitError}
            onBackToList={goToList}
            onEdit={() => {
              Keyboard.dismiss();
              setSubmitError(null);
              setStopConfirmBase(null);
              setView({
                kind: "compose",
                form: createFormFromRoutine(activeRoutine, Date.now()),
                openedDirectly: view.openedDirectly,
                returnToRoutineId: activeRoutine.id,
              });
            }}
            onPause={() => void handleRoutineAction("pause")}
            onResume={() => void handleRoutineAction("resume")}
            onRunNow={
              session.museSupported === true ? () => void handleRoutineAction("runNow") : undefined
            }
            onRequestStop={() => {
              setSubmitError(null);
              setStopConfirmBase(routineSignature(activeRoutine));
            }}
            onCancelStop={() => {
              setSubmitError(null);
              setStopConfirmBase(null);
            }}
            onReloadStopConflict={() => {
              setSubmitError(null);
              setStopConfirmBase(routineSignature(activeRoutine));
            }}
            onConfirmStop={() => void handleRoutineAction("remove")}
            onOpenTask={(taskId) => {
              Keyboard.dismiss();
              session.openSource({ kind: "task", taskId }, clipped(activeRoutine.text, 80));
            }}
          />
        ) : (
          <View className="gap-4">
            <Button
              size="compact"
              tone="text"
              icon="arrow.left"
              label={workCopy.work}
              onPress={goToList}
            />
            <WorkAlertBanner icon="exclamationmark.triangle" message={wCopy.unavailable} />
          </View>
        )}
      </SheetScrollView>
    </Sheet>
  );
}
