import { RegistryContext, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { isPavraMemorySupported } from "@t3tools/client-runtime/pavra/capabilities";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  buildRetrievalDraft,
  evidenceToPavraSource,
  isObservedMemoryRevisionBehind,
  memoryActorLabel,
  memoryClaimKindLabel,
  memoryDreamOutcomeLabel,
  memoryEvidenceSourceLabel,
  memoryForgetLocationLabel,
  memoryForgetTargetExcerpt,
  memoryForgetTargetLabel,
  memoryVersionStatsLabel,
  memoryVersionSummaryLabel,
  toggleForgetTargetId,
  toRetrievalConfigInput,
  type RetrievalConfigDraft,
} from "@t3tools/client-runtime/pavra/memory";
import type { AssistantSession } from "@t3tools/client-runtime/pavra/workspace";
import { PAVRA_MEMORY_CHARS, PAVRA_MEMORY_LINES } from "@t3tools/contracts/pavraAssistant";
import type {
  PavraMemoryClaim,
  PavraMemoryCommandInput,
  PavraMemoryConflict,
  PavraMemoryForgetPlan,
  PavraMemoryForgetReceipt,
  PavraMemorySnapshot,
  PavraMemoryVersionDetail,
  PavraRetrievalTestResult,
} from "@t3tools/contracts/pavraMemory";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { pavraMemoryCopy } from "@t3tools/shared/pavra/memoryCopy";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useGT, useMessages } from "gt-react";
import {
  AlertTriangleIcon,
  BrainIcon,
  CheckIcon,
  ChevronDownIcon,
  EyeIcon,
  FileTextIcon,
  HistoryIcon,
  InfoIcon,
  PauseCircleIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SearchIcon,
  Settings2Icon,
  Trash2Icon,
} from "lucide-react";
import { useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { armFreshSession, useFreshSessionArmed } from "~/components/chat/freshSessionArms";
import { TimelineRowTimestamp } from "~/components/chat/TimelineRowParts";
import { Badge } from "~/components/ui/badge";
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
import { Input } from "~/components/ui/input";
import { Switch } from "~/components/ui/switch";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { cn } from "~/lib/utils";
import { useEnvironments } from "~/state/environments";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";

function snapshotClaimStateIds(snap: PavraMemorySnapshot | null): {
  readonly activeIds: readonly string[];
  readonly expiredIds: readonly string[];
} {
  if (!snap) return { activeIds: [], expiredIds: [] };
  const activeIds: string[] = [];
  const expiredIds: string[] = [];
  for (const claim of snap.claims) {
    if (claim.status === "active") activeIds.push(claim.claimId);
    else if (claim.status === "expired") expiredIds.push(claim.claimId);
  }
  if ((snap.expiredMetaCount ?? 0) > 0) {
    expiredIds.push(`__meta_expired:${snap.expiredMetaCount}`);
  }
  return { activeIds, expiredIds };
}

function hasClaimExpiryDelta(
  prevActiveIds: readonly string[],
  prevExpiredIds: readonly string[],
  snap: PavraMemorySnapshot,
): boolean {
  const curActive = new Set<string>();
  const curExpired: string[] = [];
  for (const claim of snap.claims) {
    if (claim.status === "active") curActive.add(claim.claimId);
    else if (claim.status === "expired") curExpired.push(claim.claimId);
  }
  if ((snap.expiredMetaCount ?? 0) > 0) {
    curExpired.push(`__meta_expired:${snap.expiredMetaCount}`);
  }
  if (prevActiveIds.some((id) => !curActive.has(id))) {
    return true;
  }
  const prevExpired = new Set(prevExpiredIds);
  return curExpired.some((id) => !prevExpired.has(id));
}

export function AssistantMemoryPanel({
  session,
  timestampFormat,
  initialExpanded = false,
  focusToken,
}: {
  readonly session: AssistantSession;
  readonly timestampFormat: TimestampFormat;
  readonly initialExpanded?: boolean;
  readonly focusToken?: number;
}) {
  const { environments } = useEnvironments();
  const serverConfig = environments.find(
    (entry) => entry.environmentId === session.threadRef.environmentId,
  )?.serverConfig;
  const allowed = useAtomValue(
    projectEnvironment.pavraMemoryCommand.permissionAtom(session.threadRef.environmentId),
  );
  const supported =
    session.memorySupported !== undefined
      ? session.memorySupported
      : isPavraMemorySupported(serverConfig);
  if (!allowed || !supported) return null;
  return (
    <AuthorizedMemoryPanel
      key={`${session.threadRef.environmentId}:${session.threadRef.threadId}`}
      session={session}
      timestampFormat={timestampFormat}
      initialExpanded={initialExpanded}
      {...(focusToken !== undefined ? { focusToken } : {})}
    />
  );
}

function AuthorizedMemoryPanel({
  session,
  timestampFormat,
  initialExpanded,
  focusToken,
}: {
  readonly session: AssistantSession;
  readonly timestampFormat: TimestampFormat;
  readonly initialExpanded: boolean;
  readonly focusToken?: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const copy = pavraMemoryCopy(m);
  const pcopy = pavraProactiveCopy(m);
  const wcopy = pavraWorkspaceCopy(m);
  const idPrefix = useId();
  const registry = useContext(RegistryContext);
  const threadKey = scopedThreadKey(session.threadRef);
  const freshSessionArmed = useFreshSessionArmed(threadKey);

  const memoryAtom = projectEnvironment.pavraMemoryAtom(session.threadRef);
  const progress = useAtomValue(memoryAtom);
  const retry = useAtomRefresh(memoryAtom);
  const runCommand = useAtomCommand(projectEnvironment.pavraMemoryCommand, {
    reportFailure: false,
  });

  const [lastFocusToken, setLastFocusToken] = useState(focusToken ?? 0);
  const [expanded, setExpanded] = useState(
    initialExpanded || (focusToken !== undefined && focusToken > 0),
  );
  if (focusToken !== undefined && focusToken > 0 && focusToken !== lastFocusToken) {
    setLastFocusToken(focusToken);
    setExpanded(true);
  }
  const [versionsOpen, setVersionsOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [retrievalOpen, setRetrievalOpen] = useState(false);
  const [claimsLimit, setClaimsLimit] = useState(16);
  const [busy, setBusy] = useState(false);
  const [pauseBusy, setPauseBusy] = useState(false);
  const [testingRetrieval, setTestingRetrieval] = useState(false);
  const inFlightRef = useRef(false);
  const pauseInFlightRef = useRef(false);
  const testInFlightRef = useRef(false);
  const retrievalDraftGenRef = useRef(0);
  const explainReqGenRef = useRef(0);
  const forgetPlanReqGenRef = useRef(0);
  const versionPreviewReqGenRef = useRef(0);
  const overlayEpochRef = useRef(0);
  const isMainChat = session.threadRef.threadId === session.workspace.mainThreadId;

  const [forgetQuery, setForgetQuery] = useState("");
  const [forgetPlan, setForgetPlan] = useState<PavraMemoryForgetPlan | null>(null);
  const [forgetPlanBindingId, setForgetPlanBindingId] = useState<string | null>(null);
  const [forgetPlanExclusionCount, setForgetPlanExclusionCount] = useState<number | null>(null);
  const [selectedForgetIds, setSelectedForgetIds] = useState<readonly string[]>([]);
  const [forgetReceipt, setForgetReceipt] = useState<PavraMemoryForgetReceipt | null>(null);

  const [explainedClaim, setExplainedClaim] = useState<PavraMemoryClaim | null>(null);
  const [explainedPredecessors, setExplainedPredecessors] = useState<readonly PavraMemoryClaim[]>(
    [],
  );
  const [explainedBindingId, setExplainedBindingId] = useState<string | null>(null);
  const [explainedExclusionCount, setExplainedExclusionCount] = useState<number | null>(null);
  const [reindexing, setReindexing] = useState(false);
  const [versionPreview, setVersionPreview] = useState<PavraMemoryVersionDetail | null>(null);
  const [versionPreviewBindingId, setVersionPreviewBindingId] = useState<string | null>(null);
  const [versionPreviewExclusionCount, setVersionPreviewExclusionCount] = useState<number | null>(
    null,
  );
  const [rollbackTarget, setRollbackTarget] = useState<{
    readonly versionId: string;
    readonly versionRevision: string;
    readonly baseRevision: string;
    readonly bindingId: string;
    readonly exclusionCount: number;
  } | null>(null);
  const [editingIndex, setEditingIndex] = useState<{
    readonly baseRevision: string;
    readonly draft: string;
    readonly initialContent: string;
    readonly bindingId: string;
    readonly exclusionCount: number;
    readonly baselineActiveClaimIds: readonly string[];
    readonly baselineExpiredClaimIds: readonly string[];
    readonly targetExclusionCount?: number;
    readonly conflict?: boolean;
    readonly conflictSnapshotRev?: string | null;
    readonly latestRevision?: string;
    readonly latestContent?: string;
    readonly latestExclusionCount?: number;
    readonly truncated?: boolean;
    readonly readOnly?: boolean;
  } | null>(null);
  const [retrievalDraft, setRetrievalDraft] = useState<RetrievalConfigDraft | null>(null);
  const [retrievalTest, setRetrievalTest] = useState<PavraRetrievalTestResult | null>(null);

  const snapshot: PavraMemorySnapshot | null =
    progress._tag === "Success" &&
    progress.value !== null &&
    progress.value.threadId === session.threadRef.threadId
      ? progress.value
      : null;

  const [overlayEpoch, setOverlayEpoch] = useState(0);
  const [lastHadSnapshot, setLastHadSnapshot] = useState(snapshot !== null);
  const [lastSnapshotBindingId, setLastSnapshotBindingId] = useState<string | null>(
    snapshot?.bindingId ?? null,
  );
  const [lastSnapshotExclusionCount, setLastSnapshotExclusionCount] = useState<number | null>(
    snapshot?.exclusionCount ?? null,
  );
  const hadSnapshotChanged = (snapshot !== null) !== lastHadSnapshot;
  const bindingChanged =
    snapshot !== null &&
    lastSnapshotBindingId !== null &&
    snapshot.bindingId !== lastSnapshotBindingId;
  const exclusionChanged =
    snapshot !== null &&
    lastSnapshotExclusionCount !== null &&
    snapshot.exclusionCount !== lastSnapshotExclusionCount;
  if (
    hadSnapshotChanged ||
    bindingChanged ||
    exclusionChanged ||
    (snapshot !== null && lastSnapshotBindingId === null) ||
    (snapshot !== null && lastSnapshotExclusionCount === null)
  ) {
    setLastHadSnapshot(snapshot !== null);
    if (snapshot !== null) {
      setLastSnapshotBindingId(snapshot.bindingId);
      setLastSnapshotExclusionCount(snapshot.exclusionCount);
    }
    if (hadSnapshotChanged || bindingChanged || exclusionChanged) {
      setOverlayEpoch((epoch) => epoch + 1);
    }
  }

  const forgetPlanValid =
    forgetPlan !== null &&
    snapshot !== null &&
    (forgetPlanBindingId === null || snapshot.bindingId === forgetPlanBindingId) &&
    (forgetPlanExclusionCount === null || snapshot.exclusionCount === forgetPlanExclusionCount);
  const rollbackTargetValid =
    rollbackTarget !== null &&
    snapshot !== null &&
    snapshot.bindingId === rollbackTarget.bindingId &&
    snapshot.contentTruncated !== true &&
    snapshot.contentReadOnly !== true &&
    snapshot.revision === rollbackTarget.baseRevision &&
    snapshot.exclusionCount === rollbackTarget.exclusionCount &&
    snapshot.versions.some(
      (v) =>
        v.versionId === rollbackTarget.versionId && v.revision === rollbackTarget.versionRevision,
    );

  const liveSnapshotClaim =
    explainedClaim !== null &&
    snapshot !== null &&
    (explainedBindingId === null || snapshot.bindingId === explainedBindingId) &&
    (explainedExclusionCount === null || snapshot.exclusionCount === explainedExclusionCount)
      ? (snapshot.claims.find((c) => c.claimId === explainedClaim.claimId) ?? null)
      : null;
  const liveExplainedClaim =
    liveSnapshotClaim !== null && explainedClaim !== null
      ? {
          ...explainedClaim,
          ...liveSnapshotClaim,
          ...(liveSnapshotClaim.sourcePath !== undefined
            ? { sourcePath: liveSnapshotClaim.sourcePath }
            : explainedClaim.sourcePath !== undefined
              ? { sourcePath: explainedClaim.sourcePath }
              : {}),
          ...(liveSnapshotClaim.sourceLine !== undefined
            ? { sourceLine: liveSnapshotClaim.sourceLine }
            : explainedClaim.sourceLine !== undefined
              ? { sourceLine: explainedClaim.sourceLine }
              : {}),
        }
      : null;
  const visibleExplainedPredecessors =
    liveExplainedClaim !== null && snapshot !== null
      ? explainedPredecessors.flatMap((prev) => {
          const live = snapshot.claims.find((c) => c.claimId === prev.claimId);
          return live ? [live] : [];
        })
      : [];
  const versionPreviewValid =
    versionPreview !== null &&
    snapshot !== null &&
    (versionPreviewBindingId === null || snapshot.bindingId === versionPreviewBindingId) &&
    (versionPreviewExclusionCount === null ||
      snapshot.exclusionCount === versionPreviewExclusionCount) &&
    snapshot.versions.some(
      (v) => v.versionId === versionPreview.versionId && v.revision === versionPreview.revision,
    );

  // Permanently dismiss invalidated private overlays & disconnected/stale-privacy editors so they
  // never remain visible after disconnect/binding change or display forgotten text when untouched.
  let dismissedPrivateOverlay = false;
  if (explainedClaim !== null && liveExplainedClaim === null) {
    setExplainedClaim(null);
    setExplainedPredecessors([]);
    setExplainedBindingId(null);
    setExplainedExclusionCount(null);
    dismissedPrivateOverlay = true;
  }
  if (versionPreview !== null && !versionPreviewValid) {
    setVersionPreview(null);
    setVersionPreviewBindingId(null);
    setVersionPreviewExclusionCount(null);
    dismissedPrivateOverlay = true;
  }
  if (forgetPlan !== null && !forgetPlanValid) {
    setForgetPlan(null);
    setForgetPlanBindingId(null);
    setForgetPlanExclusionCount(null);
    dismissedPrivateOverlay = true;
  }
  if (editingIndex !== null) {
    const knownMaxExclusionCount = Math.max(
      editingIndex.exclusionCount,
      editingIndex.latestExclusionCount ?? editingIndex.exclusionCount,
      editingIndex.targetExclusionCount ?? editingIndex.exclusionCount,
    );
    if (snapshot === null || snapshot.bindingId !== editingIndex.bindingId) {
      setEditingIndex(null);
      dismissedPrivateOverlay = true;
    } else if (
      editingIndex.targetExclusionCount !== undefined &&
      snapshot.exclusionCount === editingIndex.targetExclusionCount
    ) {
      const { targetExclusionCount: _target, ...restEditing } = editingIndex;
      setEditingIndex({
        ...restEditing,
        exclusionCount: snapshot.exclusionCount,
      });
    } else if (snapshot.exclusionCount < knownMaxExclusionCount) {
      // Ignore delayed subscription snapshots whose exclusion count is strictly behind already-known
      // conflict/reload state so stale B (excl=1) can NEVER overwrite newer conflict C (excl=2)!
    } else if (
      snapshot.exclusionCount !== editingIndex.exclusionCount &&
      snapshot.exclusionCount !== editingIndex.targetExclusionCount &&
      !(
        editingIndex.conflict === true &&
        editingIndex.latestExclusionCount !== undefined &&
        snapshot.exclusionCount === editingIndex.latestExclusionCount
      )
    ) {
      if (editingIndex.draft === editingIndex.initialContent) {
        setEditingIndex(null);
        dismissedPrivateOverlay = true;
      } else {
        const { truncated: _prevTr, readOnly: _prevRo, ...baseEditing } = editingIndex;
        const snapClaimIds = snapshotClaimStateIds(snapshot);
        setEditingIndex({
          ...baseEditing,
          exclusionCount: snapshot.exclusionCount,
          baselineActiveClaimIds: snapClaimIds.activeIds,
          baselineExpiredClaimIds: snapClaimIds.expiredIds,
          conflict: true,
          conflictSnapshotRev: snapshot.revision,
          latestRevision: snapshot.revision,
          latestContent: snapshot.content,
          latestExclusionCount: snapshot.exclusionCount,
          ...(snapshot.contentTruncated ? { truncated: true } : {}),
          ...(snapshot.contentReadOnly || snapshot.contentTruncated ? { readOnly: true } : {}),
        });
      }
    } else if (
      hasClaimExpiryDelta(
        editingIndex.baselineActiveClaimIds,
        editingIndex.baselineExpiredClaimIds,
        snapshot,
      ) ||
      (snapshot.revision === editingIndex.baseRevision &&
        ((snapshot.contentReadOnly === true &&
          editingIndex.readOnly !== true &&
          editingIndex.truncated !== true) ||
          (snapshot.contentTruncated === true && editingIndex.truncated !== true) ||
          (snapshot.contentReadOnly === true &&
            snapshot.content !== editingIndex.initialContent))) ||
      (snapshot.contentReadOnly === true &&
        editingIndex.readOnly !== true &&
        editingIndex.draft === editingIndex.initialContent)
    ) {
      const snapClaimIds = snapshotClaimStateIds(snapshot);
      if (
        snapshot.revision === editingIndex.baseRevision &&
        snapshot.content === editingIndex.initialContent &&
        (editingIndex.readOnly === true) === (snapshot.contentReadOnly === true) &&
        (editingIndex.truncated === true) === (snapshot.contentTruncated === true)
      ) {
        setEditingIndex({
          ...editingIndex,
          baselineActiveClaimIds: snapClaimIds.activeIds,
          baselineExpiredClaimIds: snapClaimIds.expiredIds,
        });
      } else if (editingIndex.draft === editingIndex.initialContent) {
        setEditingIndex(null);
        dismissedPrivateOverlay = true;
      } else if (
        editingIndex.conflict !== true ||
        editingIndex.readOnly !== true ||
        editingIndex.latestContent !== snapshot.content ||
        hasClaimExpiryDelta(
          editingIndex.baselineActiveClaimIds,
          editingIndex.baselineExpiredClaimIds,
          snapshot,
        )
      ) {
        const { truncated: _prevTr, readOnly: _prevRo, ...baseEditing } = editingIndex;
        setEditingIndex({
          ...baseEditing,
          baselineActiveClaimIds: snapClaimIds.activeIds,
          baselineExpiredClaimIds: snapClaimIds.expiredIds,
          conflict: true,
          conflictSnapshotRev: snapshot.revision,
          latestRevision: snapshot.revision,
          latestContent: snapshot.content,
          latestExclusionCount: snapshot.exclusionCount,
          ...(snapshot.contentTruncated ? { truncated: true } : {}),
          ...(snapshot.contentReadOnly || snapshot.contentTruncated ? { readOnly: true } : {}),
        });
      }
    }
  }
  if (
    rollbackTarget !== null &&
    (snapshot === null || snapshot.bindingId !== rollbackTarget.bindingId)
  ) {
    setRollbackTarget(null);
    dismissedPrivateOverlay = true;
  }
  if (dismissedPrivateOverlay && !(hadSnapshotChanged || bindingChanged || exclusionChanged)) {
    setOverlayEpoch((epoch) => epoch + 1);
  }

  const latestSnapshotRef = useRef<PavraMemorySnapshot | null>(snapshot);
  const seenRevBindingRef = useRef<string | null>(null);
  const seenRevOrderRef = useRef<Map<string, number>>(new Map());
  const seenRevSeqRef = useRef(0);
  const lastSeenRevRef = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronously mirror overlay invalidation epoch into ref before pending RPC microtasks settle.
  useLayoutEffect(() => {
    overlayEpochRef.current = overlayEpoch;
  }, [overlayEpoch]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Observe every memory atom emission synchronously so React-batched revisions (A -> B -> C) preserve exact order.
  useLayoutEffect(() => {
    return registry.subscribe(
      memoryAtom,
      (nextProgress) => {
        const nextSnap =
          nextProgress._tag === "Success" &&
          nextProgress.value !== null &&
          nextProgress.value.threadId === session.threadRef.threadId
            ? nextProgress.value
            : null;
        latestSnapshotRef.current = nextSnap;
        if (nextSnap) {
          if (seenRevBindingRef.current !== nextSnap.bindingId) {
            seenRevBindingRef.current = nextSnap.bindingId;
            seenRevOrderRef.current = new Map();
            seenRevSeqRef.current = 0;
            lastSeenRevRef.current = null;
          }
          if (lastSeenRevRef.current !== nextSnap.revision) {
            lastSeenRevRef.current = nextSnap.revision;
            seenRevSeqRef.current += 1;
            seenRevOrderRef.current.set(nextSnap.revision, seenRevSeqRef.current);
            if (seenRevOrderRef.current.size > 128) {
              const oldest = seenRevOrderRef.current.keys().next().value;
              if (oldest !== undefined) seenRevOrderRef.current.delete(oldest);
            }
          }
        }
      },
      { immediate: true },
    );
  }, [memoryAtom, registry, session.threadRef.threadId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Invalidate in-flight overlay requests on unmount so stale responses never settle later.
  useEffect(() => {
    return () => {
      overlayEpochRef.current += 1;
      explainReqGenRef.current += 1;
      forgetPlanReqGenRef.current += 1;
      versionPreviewReqGenRef.current += 1;
    };
  }, []);

  const send = async (input: PavraMemoryCommandInput) => {
    if (inFlightRef.current || busy) return null;
    inFlightRef.current = true;
    setBusy(true);
    const outcome = await runCommand({
      environmentId: session.threadRef.environmentId,
      input,
    });
    inFlightRef.current = false;
    setBusy(false);
    if (outcome._tag !== "Success") {
      const detail = thrownErrorMessage(squashAtomCommandFailure(outcome), m) ?? "";
      const title = /\b200-line\b|\b16,?000\b|free space|exceeds the.*limit/iu.test(detail)
        ? copy.memoryCapacityError
        : /matches a forgotten item/iu.test(detail)
          ? copy.memoryForgottenConflictError
          : /changed while resolving this conflict/iu.test(detail)
            ? copy.memoryConflictChangedError
            : wcopy.saveError;
      toastManager.add({ type: "error", title });
      return null;
    }
    return outcome.value;
  };

  const handleTogglePaused = async (paused: boolean) => {
    if (!isMainChat || pauseInFlightRef.current || pauseBusy) return;
    pauseInFlightRef.current = true;
    setPauseBusy(true);
    const outcome = await runCommand({
      environmentId: session.threadRef.environmentId,
      input: { action: "setPaused", threadId: session.threadRef.threadId, paused },
    });
    pauseInFlightRef.current = false;
    setPauseBusy(false);
    if (outcome._tag !== "Success") {
      toastManager.add({ type: "error", title: wcopy.saveError });
    }
  };

  const handleStartCleanSession = () => {
    armFreshSession(threadKey);
    toastManager.add({ type: "success", title: copy.cleanSessionArmed });
  };

  const handleRunDreaming = async () => {
    if (!isMainChat) return;
    const res = await send({ action: "runDreaming", threadId: session.threadRef.threadId });
    if (res?.kind !== "dreaming") return;
    const message =
      res.status === "started"
        ? copy.dreamingStarted
        : res.status === "no_signal"
          ? copy.dreamingNoSignal
          : res.status === "paused"
            ? copy.dreamingPaused
            : copy.dreamingAlreadyRunning;
    toastManager.add({ type: "info", title: message });
  };

  const handleResolveConflict = async (
    conflict: PavraMemoryConflict,
    decision: "keep_current" | "accept_candidate" | "dismiss",
  ) => {
    if (!isMainChat) return;
    if (
      decision === "accept_candidate" &&
      (snapshot?.contentTruncated === true || snapshot?.contentReadOnly === true)
    ) {
      return;
    }
    await send({
      action: "resolveConflict",
      threadId: session.threadRef.threadId,
      conflictId: conflict.conflictId,
      decision,
    });
  };

  const closeForgetPlan = () => {
    forgetPlanReqGenRef.current += 1;
    setForgetPlan(null);
    setForgetPlanBindingId(null);
    setForgetPlanExclusionCount(null);
  };

  const openForgetPreview = async (opts: { query?: string; claimId?: string }) => {
    if (!snapshot) return;
    const reqOverlayEpoch = overlayEpochRef.current;
    const reqGen = ++forgetPlanReqGenRef.current;
    const reqThreadId = session.threadRef.threadId;
    const capturedBindingId = snapshot.bindingId;
    const capturedExclusionCount = snapshot.exclusionCount;
    const res = await send({
      action: "planForget",
      threadId: reqThreadId,
      ...(opts.query ? { query: opts.query } : {}),
      ...(opts.claimId ? { claimId: opts.claimId } : {}),
    });
    const live = latestSnapshotRef.current;
    if (
      overlayEpochRef.current !== reqOverlayEpoch ||
      forgetPlanReqGenRef.current !== reqGen ||
      live === null ||
      live.threadId !== reqThreadId ||
      live.bindingId !== capturedBindingId ||
      live.exclusionCount !== capturedExclusionCount
    ) {
      return;
    }
    if (res?.kind === "forgetPlan") {
      setForgetReceipt(null);
      setForgetPlan(res.plan);
      setForgetPlanBindingId(capturedBindingId);
      setForgetPlanExclusionCount(capturedExclusionCount);
      setSelectedForgetIds(res.plan.targets.map((t) => t.targetId));
    }
  };

  const executeForget = async () => {
    if (!forgetPlan || !forgetPlanValid || selectedForgetIds.length === 0) return;
    const res = await send({
      action: "executeForget",
      threadId: session.threadRef.threadId,
      planId: forgetPlan.planId,
      targetIds: [...selectedForgetIds],
    });
    if (res?.kind === "forgetReceipt") {
      forgetPlanReqGenRef.current += 1;
      setForgetPlan(null);
      setForgetPlanBindingId(null);
      setForgetPlanExclusionCount(null);
      setForgetReceipt(res.receipt);
      setForgetQuery("");
      toastManager.add({ type: "success", title: copy.forgetReceiptTitle });
    }
  };

  const closeVersionPreview = () => {
    versionPreviewReqGenRef.current += 1;
    setVersionPreview(null);
    setVersionPreviewBindingId(null);
    setVersionPreviewExclusionCount(null);
  };

  const handlePreviewVersion = async (versionId: string) => {
    if (!snapshot) return;
    const reqOverlayEpoch = overlayEpochRef.current;
    const reqGen = ++versionPreviewReqGenRef.current;
    const reqThreadId = session.threadRef.threadId;
    const capturedBindingId = snapshot.bindingId;
    const capturedExclusionCount = snapshot.exclusionCount;
    const res = await send({
      action: "readVersion",
      threadId: reqThreadId,
      versionId,
    });
    const live = latestSnapshotRef.current;
    if (
      overlayEpochRef.current !== reqOverlayEpoch ||
      versionPreviewReqGenRef.current !== reqGen ||
      live === null ||
      live.threadId !== reqThreadId ||
      live.bindingId !== capturedBindingId ||
      live.exclusionCount !== capturedExclusionCount
    ) {
      return;
    }
    if (
      res?.kind === "version" &&
      live.versions.some(
        (v) => v.versionId === res.version.versionId && v.revision === res.version.revision,
      )
    ) {
      setVersionPreview(res.version);
      setVersionPreviewBindingId(capturedBindingId);
      setVersionPreviewExclusionCount(capturedExclusionCount);
    }
  };

  const handleConfirmRollback = async () => {
    if (!rollbackTarget || !rollbackTargetValid) {
      return;
    }
    const res = await send({
      action: "rollback",
      threadId: session.threadRef.threadId,
      versionId: rollbackTarget.versionId,
      baseRevision: rollbackTarget.baseRevision,
      ...(session.museSupported ? { expectedVersionRevision: rollbackTarget.versionRevision } : {}),
    });
    if (res?.kind === "rollback") {
      if (res.conflict) {
        toastManager.add({ type: "error", title: wcopy.saveError });
      } else {
        setRollbackTarget(null);
        setVersionPreview(null);
        toastManager.add({ type: "success", title: copy.memoryRestoredToast });
      }
    }
  };

  const handleSaveIndex = async () => {
    if (
      !isMainChat ||
      !editingIndex ||
      editingIndex.conflict ||
      editingIndex.truncated === true ||
      editingIndex.readOnly === true
    ) {
      return;
    }
    const submittedBaseRevision = editingIndex.baseRevision;
    const submittedDraft = editingIndex.draft;
    const saveEpoch = overlayEpochRef.current;
    const saveBindingId = editingIndex.bindingId;
    const saveExclusionCount = editingIndex.exclusionCount;
    const saveStartSnapRev = latestSnapshotRef.current?.revision ?? null;
    const res = await send({
      action: "saveMemory",
      threadId: session.threadRef.threadId,
      baseRevision: submittedBaseRevision,
      content: submittedDraft,
    });
    if (res?.kind === "save") {
      const liveSnap = latestSnapshotRef.current;
      if (
        liveSnap === null ||
        liveSnap.bindingId !== saveBindingId ||
        res.snapshot.exclusionCount < liveSnap.exclusionCount
      ) {
        // Discard obsolete save responses after disconnect, binding replacement, or a newer Forget.
        return;
      }
      const conflictStrictlyNewerExclusions =
        res.conflict && res.snapshot.exclusionCount > liveSnap.exclusionCount;
      if (
        !conflictStrictlyNewerExclusions &&
        (saveEpoch !== overlayEpochRef.current || liveSnap.exclusionCount !== saveExclusionCount)
      ) {
        // Discard obsolete save responses from an earlier privacy/binding generation unless a real
        // conflict payload carries strictly newer exclusions than the intermediate subscription!
        return;
      }
      if (res.conflict) {
        const seenSnapRev = liveSnap.revision;
        // If the live subscription already advanced past the conflict revision while Save was in
        // flight (e.g. A -> B -> C with delayed conflict B), prefer live C instead of rewinding!
        const conflictRevOrder = seenRevOrderRef.current.get(res.snapshot.revision);
        const liveRevOrder = seenRevOrderRef.current.get(liveSnap.revision);
        const conflictIsAncestorVersion =
          res.snapshot.activeVersionId !== null
            ? res.snapshot.activeVersionId !== liveSnap.activeVersionId &&
              liveSnap.versions.some((v) => v.versionId === res.snapshot.activeVersionId)
            : saveStartSnapRev !== null &&
              liveSnap.revision !== saveStartSnapRev &&
              liveSnap.versions.some(
                (v) =>
                  v.revision === res.snapshot.revision && v.versionId !== liveSnap.activeVersionId,
              );
        const conflictIsNewerVersion =
          res.snapshot.activeVersionId !== null &&
          res.snapshot.activeVersionId !== liveSnap.activeVersionId &&
          !liveSnap.versions.some((v) => v.versionId === res.snapshot.activeVersionId);
        const conflictBehindLive =
          res.snapshot.exclusionCount === liveSnap.exclusionCount &&
          !conflictIsNewerVersion &&
          res.snapshot.revision !== liveSnap.revision &&
          (isObservedMemoryRevisionBehind(
            session.threadRef.threadId,
            liveSnap.bindingId,
            res.snapshot.revision,
            liveSnap.revision,
          ) ||
            (conflictRevOrder !== undefined &&
              liveRevOrder !== undefined &&
              conflictRevOrder < liveRevOrder) ||
            conflictIsAncestorVersion ||
            (saveStartSnapRev !== null &&
              liveSnap.revision !== saveStartSnapRev &&
              (res.snapshot.revision === saveStartSnapRev ||
                res.snapshot.revision === submittedBaseRevision)));
        const winningSnap = conflictBehindLive ? liveSnap : res.snapshot;
        const baselineClaimIds =
          winningSnap.revision !== liveSnap.revision ||
          winningSnap.exclusionCount > liveSnap.exclusionCount
            ? snapshotClaimStateIds(liveSnap)
            : snapshotClaimStateIds(winningSnap);
        setEditingIndex((current) => {
          if (!current || current.bindingId !== saveBindingId) return current;
          if (
            current.latestExclusionCount !== undefined &&
            winningSnap.exclusionCount < current.latestExclusionCount
          ) {
            return current;
          }
          const { truncated: _prevTr, readOnly: _prevRo, ...baseCurrent } = current;
          return {
            ...baseCurrent,
            baselineActiveClaimIds: baselineClaimIds.activeIds,
            baselineExpiredClaimIds: baselineClaimIds.expiredIds,
            conflict: true,
            conflictSnapshotRev: seenSnapRev,
            latestRevision: winningSnap.revision,
            latestContent: winningSnap.content,
            latestExclusionCount: winningSnap.exclusionCount,
            ...(winningSnap.contentTruncated ? { truncated: true } : {}),
            ...(winningSnap.contentReadOnly || winningSnap.contentTruncated
              ? { readOnly: true }
              : {}),
          };
        });
      } else {
        setEditingIndex((current) => {
          if (!current) return null;
          if (current.draft !== submittedDraft) {
            return {
              ...current,
              baseRevision: res.snapshot.revision,
              conflict: false,
              ...(res.snapshot.contentTruncated ? { truncated: true } : {}),
              ...(res.snapshot.contentReadOnly || res.snapshot.contentTruncated
                ? { readOnly: true }
                : {}),
            };
          }
          return null;
        });
        toastManager.add({ type: "success", title: gt`Memory saved` });
      }
    }
  };

  const handleReloadIndexConflict = () => {
    if (!editingIndex) return;
    // Compare exclusion counts before revision differences so a delayed older subscription
    // snapshot with a lower exclusion count can NEVER override a newer post-Forget conflict!
    const snapshotExclAhead =
      snapshot !== null &&
      editingIndex.latestExclusionCount !== undefined &&
      snapshot.exclusionCount > editingIndex.latestExclusionCount;
    const snapshotExclBehind =
      snapshot !== null &&
      editingIndex.latestExclusionCount !== undefined &&
      snapshot.exclusionCount < editingIndex.latestExclusionCount;
    const snapshotAdvancedAfterConflict =
      snapshot !== null &&
      !snapshotExclBehind &&
      (editingIndex.latestRevision === undefined ||
        snapshotExclAhead ||
        (editingIndex.conflictSnapshotRev !== undefined &&
          snapshot.revision !== editingIndex.conflictSnapshotRev &&
          snapshot.revision !== editingIndex.baseRevision));
    const latestRev = snapshotAdvancedAfterConflict
      ? snapshot.revision
      : (editingIndex.latestRevision ?? snapshot?.revision ?? editingIndex.baseRevision);
    const latestText = snapshotAdvancedAfterConflict
      ? snapshot.content
      : (editingIndex.latestContent ?? snapshot?.content ?? editingIndex.draft);
    const currentSnapExcl = snapshot?.exclusionCount ?? editingIndex.exclusionCount;
    const targetExcl = snapshotAdvancedAfterConflict
      ? snapshot.exclusionCount
      : (editingIndex.latestExclusionCount ?? currentSnapExcl);
    const latestTruncated = snapshotAdvancedAfterConflict
      ? snapshot.contentTruncated === true
      : editingIndex.truncated === true ||
        (!snapshotExclBehind &&
          snapshot?.revision === latestRev &&
          snapshot.contentTruncated === true);
    const latestReadOnly =
      latestTruncated ||
      (snapshotAdvancedAfterConflict
        ? snapshot.contentReadOnly === true
        : editingIndex.readOnly === true ||
          (!snapshotExclBehind &&
            snapshot?.revision === latestRev &&
            snapshot.contentReadOnly === true));
    const reloadClaimIds = snapshotClaimStateIds(snapshot);
    setEditingIndex({
      baseRevision: latestRev,
      draft: latestText,
      initialContent: latestText,
      bindingId: snapshot?.bindingId ?? editingIndex.bindingId,
      exclusionCount: currentSnapExcl,
      baselineActiveClaimIds: reloadClaimIds.activeIds,
      baselineExpiredClaimIds: reloadClaimIds.expiredIds,
      ...(targetExcl !== currentSnapExcl ? { targetExclusionCount: targetExcl } : {}),
      conflict: false,
      ...(latestTruncated ? { truncated: true } : {}),
      ...(latestReadOnly ? { readOnly: true } : {}),
    });
    retry();
  };

  const activeRetrievalDraft =
    retrievalDraft ?? (snapshot ? buildRetrievalDraft(snapshot.retrieval) : null);

  const closeExplainedClaim = () => {
    explainReqGenRef.current += 1;
    setExplainedClaim(null);
    setExplainedPredecessors([]);
    setExplainedBindingId(null);
    setExplainedExclusionCount(null);
  };

  const handleExplainClaim = async (claim: PavraMemoryClaim) => {
    if (!snapshot) return;
    const reqOverlayEpoch = overlayEpochRef.current;
    const gen = ++explainReqGenRef.current;
    const reqThreadId = session.threadRef.threadId;
    const capturedBindingId = snapshot.bindingId;
    const capturedExclusionCount = snapshot.exclusionCount;
    setExplainedClaim(claim);
    setExplainedPredecessors([]);
    setExplainedBindingId(capturedBindingId);
    setExplainedExclusionCount(capturedExclusionCount);
    if (!session.museSupported) return;
    const outcome = await runCommand({
      environmentId: session.threadRef.environmentId,
      input: {
        action: "explainClaim",
        threadId: reqThreadId,
        claimId: claim.claimId,
      },
    });
    const live = latestSnapshotRef.current;
    if (
      overlayEpochRef.current !== reqOverlayEpoch ||
      explainReqGenRef.current !== gen ||
      live === null ||
      live.threadId !== reqThreadId ||
      live.bindingId !== capturedBindingId ||
      live.exclusionCount !== capturedExclusionCount
    ) {
      return;
    }
    if (outcome._tag === "Success" && outcome.value.kind === "claimDetail") {
      const detailClaim = outcome.value.claim;
      if (detailClaim && live.claims.some((c) => c.claimId === detailClaim.claimId)) {
        setExplainedClaim(detailClaim);
        setExplainedPredecessors(outcome.value.predecessorChain ?? []);
      } else {
        closeExplainedClaim();
      }
    }
  };

  const handleReindexMemory = async () => {
    if (!isMainChat || reindexing || busy || snapshot?.paused || !session.museSupported) return;
    setReindexing(true);
    const outcome = await runCommand({
      environmentId: session.threadRef.environmentId,
      input: {
        action: "reindexMemory",
        threadId: session.threadRef.threadId,
      },
    });
    setReindexing(false);
    if (outcome._tag === "Success" && outcome.value.kind === "reindex") {
      toastManager.add({
        type: "success",
        title: `${pcopy.indexStatsLabel}: ${outcome.value.stats.indexedEntries}/${outcome.value.stats.totalEntries}`,
      });
    } else {
      toastManager.add({ type: "error", title: wcopy.saveError });
    }
  };

  const handleSaveRetrieval = async () => {
    if (!isMainChat || !activeRetrievalDraft) return;
    retrievalDraftGenRef.current += 1;
    const res = await send({
      action: "updateRetrievalConfig",
      threadId: session.threadRef.threadId,
      config: toRetrievalConfigInput(activeRetrievalDraft),
    });
    if (res?.kind === "state") {
      setRetrievalDraft(null);
      setRetrievalTest(null);
      toastManager.add({ type: "success", title: copy.retrievalSavedToast });
    }
  };

  const handleTestRetrieval = async () => {
    if (!isMainChat || !activeRetrievalDraft || testInFlightRef.current || testingRetrieval) return;
    const gen = retrievalDraftGenRef.current;
    testInFlightRef.current = true;
    setTestingRetrieval(true);
    const embActive =
      activeRetrievalDraft.embedding.enabled ||
      activeRetrievalDraft.embedding.baseUrl.trim().length > 0;
    const rerankActive =
      activeRetrievalDraft.rerank.enabled || activeRetrievalDraft.rerank.baseUrl.trim().length > 0;
    const target: "embedding" | "rerank" | "both" =
      embActive && rerankActive ? "both" : rerankActive ? "rerank" : "embedding";
    const outcome = await runCommand({
      environmentId: session.threadRef.environmentId,
      input: {
        action: "testRetrievalAdapter",
        threadId: session.threadRef.threadId,
        target,
        overrideConfig: toRetrievalConfigInput(activeRetrievalDraft),
      },
    });
    testInFlightRef.current = false;
    setTestingRetrieval(false);
    if (retrievalDraftGenRef.current !== gen) return;
    if (outcome._tag !== "Success") {
      toastManager.add({ type: "error", title: wcopy.saveError });
      return;
    }
    if (outcome.value.kind === "retrievalTest") {
      setRetrievalTest(outcome.value.result);
    }
  };

  const panelId = `${idPrefix}-memory-panel`;
  const pauseSwitchId = `${idPrefix}-memory-pause`;
  const isMainScope = isMainChat && snapshot?.scope !== "side";
  const pendingConflictsCount = isMainScope ? (snapshot?.conflicts.length ?? 0) : 0;
  const activeClaims = snapshot ? snapshot.claims.filter((c) => c.status === "active") : [];

  return (
    <div className="mb-4 rounded-2xl border border-border/75 bg-muted/20">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={panelId}
        className="flex min-h-12 w-full cursor-pointer items-center gap-3 rounded-2xl px-3.5 py-2.5 text-start outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onClick={() => setExpanded(!expanded)}
      >
        <BrainIcon aria-hidden className="size-5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{copy.title}</span>
        {snapshot?.paused && (
          <Badge size="sm" variant="warning">
            {copy.pausedState}
          </Badge>
        )}
        {pendingConflictsCount > 0 && (
          <Badge size="sm" variant="info">
            {pendingConflictsCount}
          </Badge>
        )}
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-4 shrink-0 text-muted-foreground transition-transform",
            !expanded && "-rotate-90",
          )}
        />
      </button>

      {expanded && (
        <div
          id={panelId}
          className="flex flex-col divide-y divide-border/60 border-t border-border/60 px-3.5 py-1"
        >
          {progress._tag === "Failure" ? (
            <div role="alert" className="flex flex-wrap items-center gap-2 py-3 text-xs">
              <span className="min-w-0 flex-1 text-destructive-foreground">{wcopy.loadError}</span>
              <Button size="xs" variant="outline" onClick={retry}>
                {wcopy.reload}
              </Button>
            </div>
          ) : !snapshot ? (
            <p role="status" className="py-3 text-xs text-muted-foreground">
              {gt`Loading…`}
            </p>
          ) : (
            <>
              <div className="py-3">
                <p className="text-xs leading-relaxed text-muted-foreground">{copy.subtitle}</p>

                {/* Pause Memory Control (main chat only) */}
                {isMainScope && (
                  <div className="mt-3 flex items-center justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <label
                        htmlFor={pauseSwitchId}
                        className="flex cursor-pointer items-center gap-1.5 text-sm font-medium text-foreground"
                      >
                        <PauseCircleIcon aria-hidden className="size-4 text-muted-foreground" />
                        {copy.pauseMemory}
                      </label>
                      <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                        {copy.pauseHint}
                      </p>
                    </div>
                    <Switch
                      id={pauseSwitchId}
                      checked={snapshot.paused}
                      disabled={pauseBusy}
                      onCheckedChange={(checked) => void handleTogglePaused(checked)}
                    />
                  </div>
                )}
                {snapshot.paused && (
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/30 bg-warning/8 px-3 py-2 text-xs text-warning-foreground">
                    <span className="min-w-0 flex-1">{copy.pausedBanner}</span>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={freshSessionArmed}
                      onClick={handleStartCleanSession}
                    >
                      {freshSessionArmed ? copy.cleanSessionArmed : copy.startCleanSession}
                    </Button>
                  </div>
                )}
                {!isMainScope && (
                  <p className="mt-2 text-xs text-muted-foreground">{copy.sideChatMemoryNote}</p>
                )}
              </div>

              {/* Dreaming Consolidation Panel (main chat only) */}
              {isMainScope && (
                <div className="py-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                        <RefreshCwIcon aria-hidden className="size-4 text-muted-foreground" />
                        {copy.dreamingTitle}
                      </div>
                      <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                        {copy.dreamingHint}
                      </p>
                    </div>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy || snapshot.paused || snapshot.dreaming.running}
                      onClick={() => void handleRunDreaming()}
                    >
                      {snapshot.dreaming.running ? copy.dreamingRunning : copy.runDreamingNow}
                    </Button>
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <span>{copy.lastDreamRun}:</span>
                    {snapshot.dreaming.lastRunSummary ? (
                      <>
                        <Badge size="sm" variant="secondary">
                          {memoryDreamOutcomeLabel(snapshot.dreaming.lastRunSummary.outcome, copy)}
                        </Badge>
                        <TimelineRowTimestamp
                          alwaysVisible
                          createdAt={snapshot.dreaming.lastRunSummary.finishedAt}
                          timestampFormat={timestampFormat}
                        />
                        <span className="wrap-anywhere">
                          {snapshot.dreaming.lastRunSummary.summary}
                        </span>
                      </>
                    ) : (
                      <span>{copy.neverRun}</span>
                    )}
                  </div>
                  {snapshot.reflectiveCounts &&
                    snapshot.reflectiveCounts.dreams +
                      snapshot.reflectiveCounts.relationships +
                      snapshot.reflectiveCounts.playbooks >
                      0 && (
                      <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs">
                        {snapshot.reflectiveCounts.dreams > 0 && (
                          <Badge key="reflective-dreams" size="sm" variant="outline">
                            {`${copy.dreamsCountLabel}: ${snapshot.reflectiveCounts.dreams}`}
                          </Badge>
                        )}
                        {snapshot.reflectiveCounts.relationships > 0 && (
                          <Badge key="reflective-relationships" size="sm" variant="outline">
                            {`${copy.relationshipsCountLabel}: ${snapshot.reflectiveCounts.relationships}`}
                          </Badge>
                        )}
                        {snapshot.reflectiveCounts.playbooks > 0 && (
                          <Badge key="reflective-playbooks" size="sm" variant="outline">
                            {`${copy.playbooksCountLabel}: ${snapshot.reflectiveCounts.playbooks}`}
                          </Badge>
                        )}
                      </div>
                    )}

                  {/* Pending Conflicts */}
                  {snapshot.conflicts.length > 0 && (
                    <div className="mt-3 border-t border-border/60 pt-3">
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                        <AlertTriangleIcon
                          aria-hidden
                          className="size-3.5 text-warning-foreground"
                        />
                        {copy.conflictsTitle} ({snapshot.conflicts.length})
                      </div>
                      <p className="mt-0.5 text-xs text-muted-foreground">{copy.conflictsHint}</p>
                      {(snapshot.contentTruncated || snapshot.contentReadOnly) && (
                        <div
                          role="status"
                          className="mt-2 rounded-lg border border-warning/35 bg-warning/8 px-2.5 py-1.5 text-xs text-warning-foreground"
                        >
                          {snapshot.contentTruncated
                            ? pcopy.identityTruncatedReadOnly
                            : pcopy.identityFilteredReadOnly}
                        </div>
                      )}
                      <ul className="mt-2 m-0 flex list-none flex-col gap-2 p-0">
                        {snapshot.conflicts.map((conflict) => (
                          <li
                            key={conflict.conflictId}
                            className="rounded-lg border border-warning/35 bg-warning/6 p-2.5 text-xs"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-1.5">
                              <Badge size="sm" variant="warning">
                                {conflict.reason === "concurrent_edit"
                                  ? copy.conflictConcurrentEdit
                                  : copy.conflictContradiction}
                              </Badge>
                              <TimelineRowTimestamp
                                alwaysVisible
                                createdAt={conflict.observedAt}
                                timestampFormat={timestampFormat}
                              />
                            </div>
                            <div className="mt-2 grid gap-1.5 sm:grid-cols-2">
                              <div className="rounded-md bg-background/80 p-2">
                                <div className="mb-0.5 text-2xs font-medium text-muted-foreground">
                                  {copy.currentVersionLabel}
                                </div>
                                <p
                                  dir="auto"
                                  className="line-clamp-4 whitespace-pre-wrap wrap-anywhere"
                                >
                                  {conflict.currentText || copy.emptyValue}
                                </p>
                              </div>
                              <div className="rounded-md bg-info/8 p-2">
                                <div className="mb-0.5 text-2xs font-medium text-info-foreground">
                                  {copy.candidateVersionLabel}
                                </div>
                                <p
                                  dir="auto"
                                  className="line-clamp-4 whitespace-pre-wrap wrap-anywhere"
                                >
                                  {conflict.candidateText}
                                </p>
                              </div>
                            </div>
                            <div className="mt-2 flex flex-wrap items-center gap-1.5">
                              <Button
                                size="xs"
                                variant="outline"
                                disabled={busy}
                                onClick={() => void handleResolveConflict(conflict, "keep_current")}
                              >
                                {copy.keepCurrent}
                              </Button>
                              <Button
                                size="xs"
                                disabled={
                                  busy ||
                                  snapshot.contentTruncated === true ||
                                  snapshot.contentReadOnly === true
                                }
                                onClick={() =>
                                  void handleResolveConflict(conflict, "accept_candidate")
                                }
                              >
                                <CheckIcon aria-hidden />
                                {copy.acceptCandidate}
                              </Button>
                              <Button
                                size="xs"
                                variant="ghost-muted"
                                disabled={busy}
                                onClick={() => void handleResolveConflict(conflict, "dismiss")}
                              >
                                {copy.dismissConflict}
                              </Button>
                            </div>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}

              {/* Forget Search + Structured Learned Claims */}
              <div className="py-3">
                <div className="flex flex-wrap items-center gap-2 text-sm font-medium text-foreground">
                  <span>
                    {copy.claimsTitle} ({activeClaims.length})
                  </span>
                  {snapshot.totalClaimsCount !== undefined &&
                    snapshot.totalClaimsCount > activeClaims.length && (
                      <Badge size="sm" variant="outline">
                        {`${copy.totalClaimsSummary}: ${snapshot.totalClaimsCount}`}
                      </Badge>
                    )}
                </div>

                <form
                  className="mt-2.5 flex items-center gap-1.5"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (forgetQuery.trim()) void openForgetPreview({ query: forgetQuery.trim() });
                  }}
                >
                  <Input
                    size="sm"
                    value={forgetQuery}
                    placeholder={copy.forgetSearchPlaceholder}
                    aria-label={copy.forgetSearchPlaceholder}
                    disabled={busy}
                    onChange={(event) => setForgetQuery(event.target.value)}
                  />
                  <Button
                    type="submit"
                    size="xs"
                    variant="outline"
                    disabled={busy || !forgetQuery.trim()}
                  >
                    <SearchIcon aria-hidden />
                    {copy.forgetSearchButton}
                  </Button>
                </form>

                {forgetReceipt && (
                  <div
                    role="status"
                    className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted/50 px-3 py-2 text-xs"
                  >
                    <span className="min-w-0 flex-1 text-muted-foreground">
                      {copy.forgetProviderNotice}
                    </span>
                    <Button size="xs" variant="outline" onClick={handleStartCleanSession}>
                      {copy.startCleanSession}
                    </Button>
                  </div>
                )}

                {activeClaims.length === 0 ? (
                  <p className="mt-3 text-xs text-muted-foreground">{copy.noClaims}</p>
                ) : (
                  <>
                    <ul className="mt-2.5 m-0 list-none divide-y divide-border/60 p-0">
                      {activeClaims.slice(0, claimsLimit).map((claim) => (
                        <li key={claim.claimId} className="py-2.5 first:pt-1 last:pb-0">
                          <div className="flex flex-wrap items-center gap-1.5 text-xs">
                            <Badge size="sm" variant="secondary">
                              {memoryClaimKindLabel(claim.kind, copy)}
                            </Badge>
                            <Badge size="sm" variant="outline">
                              {claim.speaker === "user" ? copy.speakerUser : copy.speakerObserved}
                            </Badge>
                            <span className="text-muted-foreground">
                              <TimelineRowTimestamp
                                alwaysVisible
                                createdAt={claim.updatedAt}
                                timestampFormat={timestampFormat}
                              />
                            </span>
                          </div>
                          <p dir="auto" className="mt-1 text-sm leading-relaxed wrap-anywhere">
                            {claim.text}
                          </p>
                          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                            <Button
                              size="xs"
                              variant="ghost-muted"
                              onClick={() => void handleExplainClaim(claim)}
                            >
                              <InfoIcon aria-hidden />
                              {copy.whyRemembered}
                            </Button>
                            <Button
                              size="xs"
                              variant="ghost-destructive"
                              disabled={busy}
                              onClick={() => void openForgetPreview({ claimId: claim.claimId })}
                            >
                              <Trash2Icon aria-hidden />
                              {copy.forgetAction}
                            </Button>
                          </div>
                        </li>
                      ))}
                    </ul>
                    {activeClaims.length > claimsLimit && (
                      <div className="mt-2">
                        <Button
                          size="xs"
                          variant="ghost-muted"
                          onClick={() => setClaimsLimit((current) => current + 16)}
                        >
                          {copy.showMoreMemories}
                        </Button>
                      </div>
                    )}
                  </>
                )}
              </div>

              {/* Version History & Rollback (main chat only) */}
              {isMainScope && (
                <div className="py-1.5">
                  <button
                    type="button"
                    aria-expanded={versionsOpen}
                    className="flex min-h-10 w-full cursor-pointer items-center gap-2 rounded-lg px-1.5 py-1.5 text-start text-xs font-medium hover:bg-accent/50"
                    onClick={() => setVersionsOpen(!versionsOpen)}
                  >
                    <HistoryIcon aria-hidden className="size-4 text-muted-foreground" />
                    <span className="flex-1">{copy.versionsTitle}</span>
                    <span className="tabular-nums text-muted-foreground">
                      {snapshot.versions.length}
                    </span>
                    <ChevronDownIcon
                      aria-hidden
                      className={cn(
                        "size-3.5 text-muted-foreground transition-transform",
                        !versionsOpen && "-rotate-90",
                      )}
                    />
                  </button>
                  {versionsOpen && (
                    <div className="px-1.5 pt-1 pb-2">
                      {(snapshot.contentTruncated || snapshot.contentReadOnly) && (
                        <div
                          role="status"
                          className="mb-2 rounded-lg border border-warning/35 bg-warning/8 px-2.5 py-1.5 text-xs text-warning-foreground"
                        >
                          {snapshot.contentTruncated
                            ? pcopy.identityTruncatedReadOnly
                            : pcopy.identityFilteredReadOnly}
                        </div>
                      )}
                      {snapshot.versions.length === 0 ? (
                        <p className="text-xs text-muted-foreground">{copy.noVersions}</p>
                      ) : (
                        <ul className="m-0 list-none divide-y divide-border/60 p-0">
                          {snapshot.versions.map((ver) => (
                            <li key={ver.versionId} className="py-2 first:pt-0 last:pb-0 text-xs">
                              <div className="flex flex-wrap items-center justify-between gap-1.5">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <Badge
                                    size="sm"
                                    variant={
                                      ver.versionId === snapshot.activeVersionId
                                        ? "info"
                                        : "secondary"
                                    }
                                  >
                                    {memoryActorLabel(ver.actor, copy)}
                                  </Badge>
                                  <TimelineRowTimestamp
                                    alwaysVisible
                                    createdAt={ver.createdAt}
                                    timestampFormat={timestampFormat}
                                  />
                                </div>
                                <span className="tabular-nums text-muted-foreground">
                                  {memoryVersionStatsLabel(ver.lineCount, ver.charCount, copy)}
                                </span>
                              </div>
                              <p className="mt-1 text-foreground/90 wrap-anywhere">
                                {memoryVersionSummaryLabel(ver.summary, copy)}
                              </p>
                              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                                <Button
                                  size="xs"
                                  variant="ghost-muted"
                                  disabled={busy}
                                  onClick={() => void handlePreviewVersion(ver.versionId)}
                                >
                                  <EyeIcon aria-hidden />
                                  {copy.previewVersion}
                                </Button>
                                {ver.versionId !== snapshot.activeVersionId && (
                                  <Button
                                    size="xs"
                                    variant="outline"
                                    disabled={
                                      busy ||
                                      snapshot.contentTruncated === true ||
                                      snapshot.contentReadOnly === true
                                    }
                                    onClick={() =>
                                      setRollbackTarget({
                                        versionId: ver.versionId,
                                        versionRevision: ver.revision,
                                        baseRevision: snapshot.revision,
                                        bindingId: snapshot.bindingId,
                                        exclusionCount: snapshot.exclusionCount,
                                      })
                                    }
                                  >
                                    <RotateCcwIcon aria-hidden />
                                    {copy.rollbackAction}
                                  </Button>
                                )}
                              </div>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Advanced: Raw memory notes editor (main chat only, collapsed by default) */}
              {isMainScope && (
                <div className="py-1.5">
                  <button
                    type="button"
                    aria-expanded={advancedOpen}
                    className="flex min-h-10 w-full cursor-pointer items-center gap-2 rounded-lg px-1.5 py-1.5 text-start text-xs font-medium hover:bg-accent/50"
                    onClick={() => setAdvancedOpen(!advancedOpen)}
                  >
                    <FileTextIcon aria-hidden className="size-4 text-muted-foreground" />
                    <span className="flex-1">{copy.advancedTitle}</span>
                    <ChevronDownIcon
                      aria-hidden
                      className={cn(
                        "size-3.5 text-muted-foreground transition-transform",
                        !advancedOpen && "-rotate-90",
                      )}
                    />
                  </button>
                  {advancedOpen && (
                    <div className="flex flex-wrap items-center justify-between gap-2 px-1.5 pt-1 pb-2 text-xs">
                      <span className="min-w-0 flex-1 text-muted-foreground">
                        {copy.editIndexTitle}
                      </span>
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        onClick={() => {
                          const openClaimIds = snapshotClaimStateIds(snapshot);
                          setEditingIndex({
                            baseRevision: snapshot.revision,
                            draft: snapshot.content,
                            initialContent: snapshot.content,
                            bindingId: snapshot.bindingId,
                            exclusionCount: snapshot.exclusionCount,
                            baselineActiveClaimIds: openClaimIds.activeIds,
                            baselineExpiredClaimIds: openClaimIds.expiredIds,
                            conflict: false,
                            ...(snapshot.contentTruncated ? { truncated: true } : {}),
                            ...(snapshot.contentReadOnly || snapshot.contentTruncated
                              ? { readOnly: true }
                              : {}),
                          });
                        }}
                      >
                        <FileTextIcon aria-hidden />
                        {copy.editIndexAction}
                      </Button>
                    </div>
                  )}
                </div>
              )}

              {/* Optional Retrieval Settings (main chat only, collapsed by default) */}
              {isMainScope && (
                <div className="py-1.5">
                  <button
                    type="button"
                    aria-expanded={retrievalOpen}
                    className="flex min-h-10 w-full cursor-pointer items-center gap-2 rounded-lg px-1.5 py-1.5 text-start text-xs font-medium hover:bg-accent/50"
                    onClick={() => setRetrievalOpen(!retrievalOpen)}
                  >
                    <Settings2Icon aria-hidden className="size-4 text-muted-foreground" />
                    <span className="flex-1 truncate">{copy.retrievalTitle}</span>
                    <Badge
                      size="sm"
                      variant={
                        snapshot.retrieval.healthStatus === "partial_degraded" ||
                        snapshot.retrieval.degradedToLexical
                          ? "warning"
                          : snapshot.retrieval.activeMode === "hybrid"
                            ? "info"
                            : "secondary"
                      }
                    >
                      {snapshot.retrieval.activeMode === "hybrid"
                        ? copy.retrievalHybridActive
                        : copy.retrievalLexicalActive}
                    </Badge>
                    <ChevronDownIcon
                      aria-hidden
                      className={cn(
                        "size-3.5 text-muted-foreground transition-transform",
                        !retrievalOpen && "-rotate-90",
                      )}
                    />
                  </button>
                  {retrievalOpen && activeRetrievalDraft && (
                    <div className="flex flex-col gap-3 px-1.5 pt-1.5 pb-2 text-xs">
                      <p className="leading-relaxed text-muted-foreground">{copy.retrievalHint}</p>
                      {snapshot.retrieval.healthStatus === "partial_degraded" ? (
                        <p role="status" className="text-warning-foreground">
                          {copy.retrievalPartialDegraded}
                          {snapshot.retrieval.lastError ? `: ${snapshot.retrieval.lastError}` : ""}
                        </p>
                      ) : snapshot.retrieval.degradedToLexical ? (
                        <p role="status" className="text-warning-foreground">
                          {copy.retrievalDegraded}
                          {snapshot.retrieval.lastError ? `: ${snapshot.retrieval.lastError}` : ""}
                        </p>
                      ) : null}

                      {(["embedding", "rerank"] as const).map((kind) => {
                        const ep = activeRetrievalDraft[kind];
                        const patch = (next: Partial<typeof ep>) => {
                          retrievalDraftGenRef.current += 1;
                          setRetrievalTest(null);
                          setRetrievalDraft({
                            ...activeRetrievalDraft,
                            [kind]: { ...ep, ...next },
                          });
                        };
                        return (
                          <div
                            key={kind}
                            className="flex flex-col gap-2 border-t border-border/50 pt-2.5 first:border-t-0 first:pt-0"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-medium text-foreground">
                                {kind === "embedding" ? copy.embeddingSection : copy.rerankSection}
                              </span>
                              <Switch
                                checked={ep.enabled}
                                disabled={busy}
                                aria-label={
                                  (kind === "embedding"
                                    ? copy.embeddingSection
                                    : copy.rerankSection) +
                                  " · " +
                                  copy.enableEndpoint
                                }
                                onCheckedChange={(checked) => patch({ enabled: checked })}
                              />
                            </div>
                            <Input
                              size="sm"
                              placeholder="http://127.0.0.1:8080/v1"
                              aria-label={copy.baseUrlLabel}
                              disabled={busy}
                              value={ep.baseUrl}
                              onChange={(e) => patch({ baseUrl: e.target.value })}
                            />
                            <Input
                              size="sm"
                              placeholder={copy.modelLabel}
                              aria-label={copy.modelLabel}
                              disabled={busy}
                              value={ep.model}
                              onChange={(e) => patch({ model: e.target.value })}
                            />
                            <div className="flex items-center gap-1.5">
                              <Input
                                size="sm"
                                type="password"
                                autoComplete="new-password"
                                data-1p-ignore="true"
                                spellCheck={false}
                                placeholder={
                                  ep.hasApiKey && !ep.clearApiKey
                                    ? copy.apiKeySavedPlaceholder
                                    : copy.apiKeyLabel
                                }
                                aria-label={copy.apiKeyLabel}
                                disabled={busy}
                                value={ep.apiKey}
                                onChange={(e) =>
                                  patch({ apiKey: e.target.value, clearApiKey: false })
                                }
                              />
                              {ep.hasApiKey && !ep.clearApiKey && (
                                <Button
                                  size="xs"
                                  variant="ghost-muted"
                                  disabled={busy}
                                  onClick={() => patch({ apiKey: "", clearApiKey: true })}
                                >
                                  {copy.clearApiKey}
                                </Button>
                              )}
                            </div>
                          </div>
                        );
                      })}

                      {retrievalTest && (
                        <div className="rounded-lg bg-muted/40 p-2 text-xs">
                          {retrievalTest.embedding && (
                            <div>
                              {copy.embeddingSection}:{" "}
                              {retrievalTest.embedding.ok
                                ? copy.retrievalTestOk
                                : copy.retrievalTestError}{" "}
                              ({gt`${retrievalTest.embedding.latencyMs} ms`}):{" "}
                              {retrievalTest.embedding.message}
                            </div>
                          )}
                          {retrievalTest.rerank && (
                            <div>
                              {copy.rerankSection}:{" "}
                              {retrievalTest.rerank.ok
                                ? copy.retrievalTestOk
                                : copy.retrievalTestError}{" "}
                              ({gt`${retrievalTest.rerank.latencyMs} ms`}):{" "}
                              {retrievalTest.rerank.message}
                            </div>
                          )}
                        </div>
                      )}

                      {(snapshot.retrieval.indexStats || session.museSupported === true) && (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/60 px-2.5 py-2 text-xs">
                          <span className="text-muted-foreground tabular-nums">
                            {snapshot.retrieval.indexStats
                              ? `${pcopy.indexStatsLabel}: ${snapshot.retrieval.indexStats.indexedEntries}/${snapshot.retrieval.indexStats.totalEntries}${
                                  snapshot.retrieval.indexStats.embeddingModel
                                    ? ` · ${snapshot.retrieval.indexStats.embeddingModel}`
                                    : ""
                                }`
                              : `${pcopy.indexStatsLabel}: ${pcopy.indexNotBuiltLabel}`}
                          </span>
                          {session.museSupported === true && (
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={
                                busy ||
                                reindexing ||
                                snapshot.paused ||
                                !snapshot.retrieval.embedding.enabled
                              }
                              onClick={() => void handleReindexMemory()}
                            >
                              <RefreshCwIcon aria-hidden />
                              {reindexing ? pcopy.reindexingMemory : pcopy.reindexMemory}
                            </Button>
                          )}
                        </div>
                      )}

                      <div className="flex flex-wrap items-center justify-end gap-1.5">
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={busy || testingRetrieval}
                          onClick={() => void handleTestRetrieval()}
                        >
                          {testingRetrieval ? copy.testingConnection : copy.testConnection}
                        </Button>
                        <Button
                          size="xs"
                          disabled={busy || retrievalDraft === null}
                          onClick={() => void handleSaveRetrieval()}
                        >
                          {copy.saveRetrieval}
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Claim Provenance Dialog */}
      {liveExplainedClaim && (
        <Dialog open onOpenChange={(open) => !open && closeExplainedClaim()}>
          <DialogPopup className="sm:max-w-lg">
            <DialogHeader>
              <DialogTitle>{copy.provenanceTitle}</DialogTitle>
            </DialogHeader>
            <DialogPanel>
              <div className="flex flex-col gap-3 text-sm">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge size="sm" variant="secondary">
                    {memoryClaimKindLabel(liveExplainedClaim.kind, copy)}
                  </Badge>
                  <Badge size="sm" variant="outline">
                    {liveExplainedClaim.speaker === "user"
                      ? copy.speakerUser
                      : copy.speakerObserved}
                  </Badge>
                  {liveExplainedClaim.supersedesClaimId && (
                    <Badge size="sm" variant="info">
                      {copy.supersedes}
                    </Badge>
                  )}
                </div>
                <p dir="auto" className="leading-relaxed wrap-anywhere">
                  {liveExplainedClaim.text}
                </p>
                {liveExplainedClaim.quote && (
                  <blockquote
                    dir="auto"
                    className="border-s-2 border-border ps-3 text-xs text-muted-foreground"
                  >
                    {liveExplainedClaim.quote}
                  </blockquote>
                )}
                {liveExplainedClaim.sourcePath && (
                  <div className="text-xs text-muted-foreground tabular-nums">
                    {liveExplainedClaim.sourcePath}
                    {liveExplainedClaim.sourceLine !== undefined
                      ? `:${liveExplainedClaim.sourceLine}`
                      : ""}
                  </div>
                )}
                {visibleExplainedPredecessors.length > 0 && (
                  <div className="flex flex-col gap-1.5 rounded-lg border border-border/60 bg-muted/20 p-2.5 text-xs">
                    <div className="font-medium text-muted-foreground">{copy.supersedes}</div>
                    {visibleExplainedPredecessors.map((prev) => (
                      <div key={prev.claimId} className="text-muted-foreground line-through">
                        {prev.text}
                      </div>
                    ))}
                  </div>
                )}
                <div className="flex flex-col gap-1.5">
                  <div className="text-xs font-medium text-muted-foreground">
                    {copy.evidenceCount} ({liveExplainedClaim.evidenceHandles.length})
                  </div>
                  {liveExplainedClaim.evidenceHandles.map((handle) => {
                    const source = evidenceToPavraSource(handle);
                    const handleKey = `${handle.sourceKind}:${handle.threadId ?? ""}:${handle.messageId ?? handle.noteId ?? handle.taskId ?? ""}:${handle.observedAt}`;
                    return (
                      <div
                        key={handleKey}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 px-2.5 py-1.5 text-xs"
                      >
                        <span className="text-muted-foreground">
                          {memoryEvidenceSourceLabel(handle.sourceKind, copy)} ·{" "}
                          <TimelineRowTimestamp
                            alwaysVisible
                            createdAt={handle.observedAt}
                            timestampFormat={timestampFormat}
                          />
                        </span>
                        {source && (
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() => {
                              closeExplainedClaim();
                              session.openSource(source, liveExplainedClaim.text);
                            }}
                          >
                            {wcopy.source}
                          </Button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            </DialogPanel>
            <DialogFooter>
              <Button variant="outline" onClick={closeExplainedClaim}>
                {wcopy.close}
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      )}

      {/* Forget Plan Preview Dialog */}
      {forgetPlan && forgetPlanValid && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!busy && !open) {
              closeForgetPlan();
            }
          }}
        >
          <DialogPopup className="sm:max-w-xl">
            <DialogHeader>
              <DialogTitle>{copy.forgetPlanTitle}</DialogTitle>
              <DialogDescription>{copy.forgetPlanHint}</DialogDescription>
            </DialogHeader>
            <DialogPanel>
              {forgetPlan.truncated && (
                <p
                  role="status"
                  className="mb-2.5 rounded-lg border border-warning/35 bg-warning/8 px-3 py-2 text-xs text-warning-foreground"
                >
                  {gt`Showing the first ${forgetPlan.targets.length} of ${forgetPlan.totalMatched ?? forgetPlan.targets.length} matching records. Run another search after forgetting to remove remaining matches.`}
                </p>
              )}
              {forgetPlan.targets.length === 0 ? (
                <p className="text-sm text-muted-foreground">{copy.forgetNoMatches}</p>
              ) : (
                <ul className="m-0 flex max-h-72 list-none flex-col gap-1.5 overflow-y-auto p-0">
                  {forgetPlan.targets.map((target) => {
                    const checked = selectedForgetIds.includes(target.targetId);
                    return (
                      <li key={target.targetId}>
                        <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border/70 p-2.5 text-xs hover:bg-accent/40">
                          <input
                            type="checkbox"
                            className="mt-0.5 size-4 shrink-0 accent-primary"
                            checked={checked}
                            onChange={() =>
                              setSelectedForgetIds((prev) =>
                                toggleForgetTargetId(prev, target.targetId),
                              )
                            }
                          />
                          <span className="min-w-0 flex-1">
                            <span className="flex flex-wrap items-center gap-1.5">
                              <Badge size="sm" variant="secondary">
                                {memoryForgetLocationLabel(target.locationKind, copy)}
                              </Badge>
                              <span className="text-muted-foreground">
                                {memoryForgetTargetLabel(target.label, copy)}
                              </span>
                            </span>
                            <span
                              dir="auto"
                              className="mt-1 block line-clamp-3 text-foreground wrap-anywhere"
                            >
                              {memoryForgetTargetExcerpt(target.excerpt, copy)}
                            </span>
                          </span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              )}
            </DialogPanel>
            <DialogFooter>
              <Button variant="outline" disabled={busy} onClick={closeForgetPlan}>
                {wcopy.cancel}
              </Button>
              {forgetPlan.targets.length > 0 && (
                <Button
                  variant="destructive"
                  disabled={busy || selectedForgetIds.length === 0}
                  onClick={() => void executeForget()}
                >
                  {copy.forgetConfirm} ({selectedForgetIds.length})
                </Button>
              )}
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      )}

      {/* Version Preview Dialog */}
      {versionPreview && versionPreviewValid && (
        <Dialog open onOpenChange={(open) => !open && closeVersionPreview()}>
          <DialogPopup className="sm:max-w-xl">
            <DialogHeader>
              <DialogTitle>
                {memoryActorLabel(versionPreview.actor, copy)} ·{" "}
                {memoryVersionSummaryLabel(versionPreview.summary, copy)}
              </DialogTitle>
            </DialogHeader>
            <DialogPanel>
              {snapshot && (snapshot.contentTruncated || snapshot.contentReadOnly) && (
                <div
                  role="status"
                  className="mb-3 rounded-xl border border-warning/35 bg-warning/8 px-3 py-2 text-xs text-warning-foreground"
                >
                  {snapshot.contentTruncated
                    ? pcopy.identityTruncatedReadOnly
                    : pcopy.identityFilteredReadOnly}
                </div>
              )}
              <pre className="max-h-72 overflow-auto rounded-lg bg-muted p-3 text-xs whitespace-pre-wrap wrap-anywhere">
                {versionPreview.content || gt`Empty memory`}
              </pre>
            </DialogPanel>
            <DialogFooter>
              <Button variant="outline" onClick={closeVersionPreview}>
                {wcopy.close}
              </Button>
              {snapshot && versionPreview.versionId !== snapshot.activeVersionId && (
                <Button
                  disabled={
                    busy || snapshot.contentTruncated === true || snapshot.contentReadOnly === true
                  }
                  onClick={() =>
                    setRollbackTarget({
                      versionId: versionPreview.versionId,
                      versionRevision: versionPreview.revision,
                      baseRevision: snapshot.revision,
                      bindingId: snapshot.bindingId,
                      exclusionCount: snapshot.exclusionCount,
                    })
                  }
                >
                  {copy.rollbackAction}
                </Button>
              )}
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      )}

      {/* Rollback Confirmation Dialog */}
      {rollbackTarget && snapshot !== null && (
        <Dialog open onOpenChange={(open) => !busy && !open && setRollbackTarget(null)}>
          <DialogPopup>
            <DialogHeader>
              <DialogTitle>{copy.rollbackConfirmTitle}</DialogTitle>
              <DialogDescription>{copy.rollbackConfirmHint}</DialogDescription>
            </DialogHeader>
            {snapshot && !rollbackTargetValid && (
              <DialogPanel>
                <div
                  role="status"
                  className="rounded-xl border border-warning/35 bg-warning/8 px-3 py-2 text-xs text-warning-foreground"
                >
                  {snapshot.contentTruncated
                    ? pcopy.identityTruncatedReadOnly
                    : snapshot.contentReadOnly
                      ? pcopy.identityFilteredReadOnly
                      : pcopy.identityConflictWarning}
                </div>
              </DialogPanel>
            )}
            <DialogFooter>
              <Button variant="outline" disabled={busy} onClick={() => setRollbackTarget(null)}>
                {wcopy.cancel}
              </Button>
              <Button
                disabled={busy || !rollbackTargetValid}
                onClick={() => void handleConfirmRollback()}
              >
                {copy.rollbackAction}
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      )}

      {/* MEMORY.md Edit Dialog */}
      {editingIndex && snapshot !== null && (
        <Dialog open onOpenChange={(open) => !busy && !open && setEditingIndex(null)}>
          <DialogPopup className="sm:max-w-xl">
            <DialogHeader>
              <DialogTitle>{copy.editIndexTitle}</DialogTitle>
            </DialogHeader>
            <DialogPanel>
              {(editingIndex.truncated || editingIndex.readOnly) && (
                <div
                  role="status"
                  className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/35 bg-warning/8 px-3 py-2 text-xs text-warning-foreground"
                >
                  <span className="min-w-0 flex-1">
                    {editingIndex.truncated
                      ? pcopy.identityTruncatedReadOnly
                      : pcopy.identityFilteredReadOnly}
                  </span>
                  {editingIndex.conflict && (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      onClick={handleReloadIndexConflict}
                    >
                      {gt`Reload latest`}
                    </Button>
                  )}
                </div>
              )}
              {editingIndex.conflict && !editingIndex.truncated && !editingIndex.readOnly && (
                <div
                  role="alert"
                  className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/35 bg-warning/8 px-3 py-2 text-xs text-warning-foreground"
                >
                  <span className="min-w-0 flex-1">{pcopy.identityConflictWarning}</span>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={handleReloadIndexConflict}
                  >
                    {gt`Reload latest`}
                  </Button>
                </div>
              )}
              <Textarea
                rows={10}
                maxLength={PAVRA_MEMORY_CHARS}
                value={editingIndex.draft}
                readOnly={editingIndex.truncated === true || editingIndex.readOnly === true}
                disabled={busy}
                aria-label={copy.editIndexTitle}
                onChange={(event) => {
                  if (editingIndex.truncated || editingIndex.readOnly) return;
                  setEditingIndex({ ...editingIndex, draft: event.target.value });
                }}
              />
              <div className="mt-1.5 flex justify-between text-xs text-muted-foreground tabular-nums">
                <span>
                  {editingIndex.draft.trimEnd().split(/\r\n?|\n/u).length} / {PAVRA_MEMORY_LINES}
                </span>
                <span>
                  {editingIndex.draft.length} / {PAVRA_MEMORY_CHARS}
                </span>
              </div>
            </DialogPanel>
            <DialogFooter>
              <Button variant="outline" disabled={busy} onClick={() => setEditingIndex(null)}>
                {editingIndex.truncated || editingIndex.readOnly ? wcopy.close : wcopy.cancel}
              </Button>
              {!editingIndex.truncated && !editingIndex.readOnly && (
                <Button
                  disabled={
                    busy ||
                    editingIndex.conflict === true ||
                    editingIndex.draft.trimEnd().split(/\r\n?|\n/u).length > PAVRA_MEMORY_LINES
                  }
                  onClick={() => void handleSaveIndex()}
                >
                  {wcopy.save}
                </Button>
              )}
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      )}
    </div>
  );
}
