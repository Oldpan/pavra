import { RegistryContext, useAtomRefresh, useAtomValue } from "@effect/atom-react";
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
import { pavraMemoryCopy } from "@t3tools/shared/pavra/memoryCopy";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useGT, useMessages } from "gt-react-native";
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useEnvironmentServerConfig } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import { setFreshSessionPending, useComposerDraftSettings } from "../../state/use-composer-drafts";
import { useMessageTimeFormatter } from "../threads/useMessageTimeFormatter";
import { usePersonalChatTheme } from "./PersonalChatTheme";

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

export function AssistantMemorySection({
  session,
  expandNonce = 0,
}: {
  readonly session: AssistantSession;
  readonly expandNonce?: number;
}) {
  const serverConfig = useEnvironmentServerConfig(session.threadRef.environmentId);
  const allowed = useAtomValue(
    projectEnvironment.pavraMemoryCommand.permissionAtom(session.threadRef.environmentId),
  );
  const supported =
    session.memorySupported !== undefined
      ? session.memorySupported
      : isPavraMemorySupported(serverConfig);
  if (!allowed || !supported) return null;
  return (
    <AuthorizedMobileMemorySection
      key={`${session.threadRef.environmentId}:${session.threadRef.threadId}`}
      session={session}
      expandNonce={expandNonce}
    />
  );
}

function AuthorizedMobileMemorySection({
  session,
  expandNonce,
}: {
  readonly session: AssistantSession;
  readonly expandNonce: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const copy = pavraMemoryCopy(m);
  const pcopy = pavraProactiveCopy(m);
  const wcopy = pavraWorkspaceCopy(m);
  const theme = usePersonalChatTheme();
  const format = useMessageTimeFormatter();
  const registry = useContext(RegistryContext);
  const threadKey = scopedThreadKey(session.threadRef.environmentId, session.threadRef.threadId);
  const draftSettings = useComposerDraftSettings(threadKey);
  const cleanArmed = draftSettings.freshContext === true;

  const memoryAtom = projectEnvironment.pavraMemoryAtom(session.threadRef);
  const progress = useAtomValue(memoryAtom);
  const retry = useAtomRefresh(memoryAtom);
  const runCommand = useAtomCommand(projectEnvironment.pavraMemoryCommand, {
    reportFailure: false,
  });

  const [expanded, setExpanded] = useState(expandNonce > 0);
  const [prevNonce, setPrevNonce] = useState(expandNonce);
  if (prevNonce !== expandNonce) {
    setPrevNonce(expandNonce);
    if (expandNonce > 0) setExpanded(true);
  }
  const [versionsOpen, setVersionsOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [retrievalOpen, setRetrievalOpen] = useState(false);
  const [claimsLimit, setClaimsLimit] = useState(16);
  const [busy, setBusy] = useState(false);
  const [pauseBusy, setPauseBusy] = useState(false);
  const [testingRetrieval, setTestingRetrieval] = useState(false);
  const [reindexing, setReindexing] = useState(false);
  const inFlight = useRef(false);
  const pauseInFlight = useRef(false);
  const testInFlight = useRef(false);
  const retrievalDraftGenRef = useRef(0);
  const explainReqGenRef = useRef(0);
  const forgetPlanReqGenRef = useRef(0);
  const versionPreviewReqGenRef = useRef(0);
  const overlayEpochRef = useRef(0);
  const isMainChat = session.threadRef.threadId === session.workspace.mainThreadId;
  const [statusBanner, setStatusBanner] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Auto-dismiss transient memory status banners so they never linger permanently.
  useEffect(() => {
    if (!statusBanner) return;
    const timer = setTimeout(() => setStatusBanner(null), 6000);
    return () => clearTimeout(timer);
  }, [statusBanner]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Invalidate in-flight private overlay requests on unmount so stale responses never settle later.
  useEffect(() => {
    return () => {
      overlayEpochRef.current += 1;
      explainReqGenRef.current += 1;
      forgetPlanReqGenRef.current += 1;
      versionPreviewReqGenRef.current += 1;
    };
  }, []);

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
  const [explainedSourceRef, setExplainedSourceRef] = useState<{
    readonly sourcePath?: string;
    readonly sourceLine?: number;
  } | null>(null);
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
    setExplainedSourceRef(null);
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

  const send = async (input: PavraMemoryCommandInput) => {
    if (inFlight.current || busy) return null;
    inFlight.current = true;
    setBusy(true);
    const outcome = await runCommand({
      environmentId: session.threadRef.environmentId,
      input,
    });
    inFlight.current = false;
    setBusy(false);
    if (outcome._tag !== "Success") {
      const detail = thrownErrorMessage(squashAtomCommandFailure(outcome), m) ?? "";
      const message = /\b200-line\b|\b16,?000\b|free space|exceeds the.*limit/iu.test(detail)
        ? copy.memoryCapacityError
        : /matches a forgotten item/iu.test(detail)
          ? copy.memoryForgottenConflictError
          : /changed while resolving this conflict/iu.test(detail)
            ? copy.memoryConflictChangedError
            : wcopy.saveError;
      Dialog.alert(message);
      return null;
    }
    return outcome.value;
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

  const handleTogglePaused = async (paused: boolean) => {
    if (!isMainChat || pauseInFlight.current || pauseBusy) return;
    pauseInFlight.current = true;
    setPauseBusy(true);
    const outcome = await runCommand({
      environmentId: session.threadRef.environmentId,
      input: { action: "setPaused", threadId: session.threadRef.threadId, paused },
    });
    pauseInFlight.current = false;
    setPauseBusy(false);
    if (outcome._tag !== "Success") {
      Dialog.alert(wcopy.saveError);
    }
  };

  const handleTestRetrieval = async () => {
    if (!isMainChat || !activeRetrievalDraft || testInFlight.current || testingRetrieval) return;
    const gen = retrievalDraftGenRef.current;
    testInFlight.current = true;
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
    testInFlight.current = false;
    setTestingRetrieval(false);
    if (retrievalDraftGenRef.current !== gen) return;
    if (outcome._tag !== "Success") {
      Dialog.alert(wcopy.saveError);
      return;
    }
    if (outcome.value.kind === "retrievalTest") {
      setRetrievalTest(outcome.value.result);
    }
  };

  const handleStartCleanSession = () => {
    setFreshSessionPending(threadKey, true);
    setStatusBanner(copy.cleanSessionArmed);
  };

  const handleReindexMemory = async () => {
    if (!isMainChat || reindexing || busy || snapshot?.paused) return;
    setReindexing(true);
    const res = await send({
      action: "reindexMemory",
      threadId: session.threadRef.threadId,
    });
    setReindexing(false);
    if (res?.kind === "reindex") {
      setStatusBanner(
        `${pcopy.indexStatsLabel}: ${res.stats.indexedEntries}/${res.stats.totalEntries}`,
      );
      retry();
    }
  };

  const closeClaimProvenance = () => {
    explainReqGenRef.current += 1;
    setExplainedClaim(null);
    setExplainedPredecessors([]);
    setExplainedSourceRef(null);
    setExplainedBindingId(null);
    setExplainedExclusionCount(null);
  };

  const openClaimProvenance = async (claim: PavraMemoryClaim) => {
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
    setExplainedSourceRef(
      claim.sourcePath
        ? {
            sourcePath: claim.sourcePath,
            ...(claim.sourceLine !== undefined ? { sourceLine: claim.sourceLine } : {}),
          }
        : null,
    );
    if (session.museSupported !== true) return;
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
    if (outcome._tag !== "Success") {
      Dialog.alert(wcopy.saveError);
      return;
    }
    const res = outcome.value;
    if (res.kind === "claimDetail") {
      if (!res.claim || !live.claims.some((c) => c.claimId === res.claim!.claimId)) {
        closeClaimProvenance();
        return;
      }
      setExplainedClaim(res.claim);
      setExplainedPredecessors(res.predecessorChain ?? []);
      setExplainedSourceRef(
        res.claim.sourcePath
          ? {
              sourcePath: res.claim.sourcePath,
              ...(res.claim.sourceLine !== undefined ? { sourceLine: res.claim.sourceLine } : {}),
            }
          : null,
      );
    }
  };

  const handleRunDreaming = async () => {
    if (!isMainChat) return;
    const res = await send({ action: "runDreaming", threadId: session.threadRef.threadId });
    if (res?.kind !== "dreaming") return;
    setStatusBanner(
      res.status === "started"
        ? copy.dreamingStarted
        : res.status === "no_signal"
          ? copy.dreamingNoSignal
          : res.status === "paused"
            ? copy.dreamingPaused
            : copy.dreamingAlreadyRunning,
    );
  };

  const handleResolveConflict = async (
    conflict: PavraMemoryConflict,
    decision: "keep_current" | "accept_candidate" | "dismiss",
  ) => {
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

  const openRollbackConfirm = (versionId: string, versionRevision: string) => {
    if (!snapshot || snapshot.contentTruncated === true || snapshot.contentReadOnly === true) {
      return;
    }
    setRollbackTarget({
      versionId,
      versionRevision,
      baseRevision: snapshot.revision,
      bindingId: snapshot.bindingId,
      exclusionCount: snapshot.exclusionCount,
    });
  };

  const handleConfirmRollback = async () => {
    if (!rollbackTarget || !rollbackTargetValid) {
      return;
    }
    const target = rollbackTarget;
    const res = await send({
      action: "rollback",
      threadId: session.threadRef.threadId,
      versionId: target.versionId,
      baseRevision: target.baseRevision,
      ...(session.museSupported ? { expectedVersionRevision: target.versionRevision } : {}),
    });
    if (res?.kind !== "rollback") return;
    if (res.conflict) {
      Dialog.alert(pcopy.identityConflictWarning);
      retry();
      return;
    }
    setRollbackTarget(null);
    closeVersionPreview();
    setStatusBanner(copy.memoryRestoredToast);
  };

  const activeRetrievalDraft =
    retrievalDraft ?? (snapshot ? buildRetrievalDraft(snapshot.retrieval) : null);
  const isMainScope = isMainChat && snapshot?.scope !== "side";
  const activeClaims = snapshot ? snapshot.claims.filter((c) => c.status === "active") : [];

  return (
    <View
      className="mb-4 overflow-hidden rounded-2xl border"
      style={{
        backgroundColor: theme.assistantBubble,
        borderColor: theme.assistantBubbleBorder,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded(!expanded)}
        className="min-h-14 flex-row items-center gap-3 px-4 py-3 active:opacity-70"
      >
        <SymbolView name="brain" size={20} tintColorClassName="accent-foreground-secondary" />
        <Text numberOfLines={1} className="min-w-0 flex-1 font-t3-medium text-base">
          {copy.title}
        </Text>
        {snapshot?.paused ? (
          <Text className="text-xs font-t3-medium text-warning-foreground">{copy.pausedState}</Text>
        ) : null}
        {snapshot && snapshot.conflicts.length > 0 ? (
          <Text className="text-xs font-t3-semibold text-primary">{snapshot.conflicts.length}</Text>
        ) : null}
        <SymbolView
          name={expanded ? "chevron.down" : "chevron.right"}
          size={14}
          tintColorClassName="accent-foreground-muted"
        />
      </Pressable>

      {expanded ? (
        <View className="border-t px-4 py-2" style={{ borderTopColor: theme.controlBorder }}>
          {progress._tag === "Failure" ? (
            <View className="flex-row items-center justify-between gap-2 py-2">
              <Text className="flex-1 text-sm text-destructive-foreground">{wcopy.loadError}</Text>
              <Button tone="secondary" size="compact" label={wcopy.reload} onPress={retry} />
            </View>
          ) : !snapshot ? (
            <Text className="py-2 text-sm text-foreground-muted">{gt`Loading…`}</Text>
          ) : (
            <>
              <View className="gap-2.5 py-2.5">
                <Text className="text-xs leading-relaxed text-foreground-secondary">
                  {copy.subtitle}
                </Text>

                {statusBanner ? (
                  <View
                    className="flex-row items-center justify-between gap-2 rounded-xl px-3 py-2"
                    style={{ backgroundColor: theme.controlFill }}
                  >
                    <Text className="min-w-0 flex-1 text-xs font-t3-medium text-foreground">
                      {statusBanner}
                    </Text>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={wcopy.close}
                      hitSlop={8}
                      onPress={() => setStatusBanner(null)}
                      className="h-7 w-7 items-center justify-center rounded-full active:opacity-60"
                    >
                      <SymbolView
                        name="xmark"
                        size={12}
                        tintColorClassName="accent-foreground-secondary"
                      />
                    </Pressable>
                  </View>
                ) : null}

                {/* Pause Memory (main chat only) */}
                {isMainScope ? (
                  <View className="flex-row items-center justify-between gap-3">
                    <View className="min-w-0 flex-1">
                      <Text className="font-t3-medium text-sm">{copy.pauseMemory}</Text>
                      <Text className="mt-0.5 text-xs leading-relaxed text-foreground-secondary">
                        {copy.pauseHint}
                      </Text>
                    </View>
                    <ThemedSwitch
                      accessibilityLabel={copy.pauseMemory}
                      value={snapshot.paused}
                      disabled={pauseBusy}
                      onValueChange={(paused) => void handleTogglePaused(paused)}
                    />
                  </View>
                ) : null}
                {snapshot.paused ? (
                  <View className="gap-2 pt-1">
                    <Text className="text-xs text-warning-foreground">{copy.pausedBanner}</Text>
                    <Button
                      tone="secondary"
                      size="compact"
                      disabled={cleanArmed}
                      label={cleanArmed ? copy.cleanSessionArmed : copy.startCleanSession}
                      onPress={handleStartCleanSession}
                    />
                  </View>
                ) : null}
                {!isMainScope ? (
                  <Text className="text-xs text-foreground-muted">{copy.sideChatMemoryNote}</Text>
                ) : null}
              </View>

              {/* Dreaming (main chat only) */}
              {isMainScope ? (
                <View
                  className="gap-2 border-t py-3"
                  style={{ borderTopColor: theme.controlBorder }}
                >
                  <View className="flex-row items-center justify-between gap-2">
                    <Text className="flex-1 font-t3-medium text-sm">{copy.dreamingTitle}</Text>
                    <Button
                      tone="secondary"
                      size="compact"
                      disabled={busy || snapshot.paused || snapshot.dreaming.running}
                      label={snapshot.dreaming.running ? copy.dreamingRunning : copy.runDreamingNow}
                      onPress={() => void handleRunDreaming()}
                    />
                  </View>
                  <Text className="text-xs leading-relaxed text-foreground-secondary">
                    {copy.dreamingHint}
                  </Text>
                  <Text className="text-xs text-foreground-muted">
                    {copy.lastDreamRun}:{" "}
                    {snapshot.dreaming.lastRunSummary
                      ? `${memoryDreamOutcomeLabel(snapshot.dreaming.lastRunSummary.outcome, copy)} · ${format(snapshot.dreaming.lastRunSummary.finishedAt)}`
                      : copy.neverRun}
                  </Text>
                  {snapshot.reflectiveCounts &&
                  snapshot.reflectiveCounts.dreams +
                    snapshot.reflectiveCounts.relationships +
                    snapshot.reflectiveCounts.playbooks >
                    0 ? (
                    <View className="flex-row flex-wrap gap-1.5">
                      {snapshot.reflectiveCounts.dreams > 0 ? (
                        <Text
                          key="reflective-dreams"
                          className="rounded-md px-2 py-0.5 text-xs text-foreground-secondary"
                          style={{ backgroundColor: theme.controlFill }}
                        >
                          {`${copy.dreamsCountLabel}: ${snapshot.reflectiveCounts.dreams}`}
                        </Text>
                      ) : null}
                      {snapshot.reflectiveCounts.relationships > 0 ? (
                        <Text
                          key="reflective-relationships"
                          className="rounded-md px-2 py-0.5 text-xs text-foreground-secondary"
                          style={{ backgroundColor: theme.controlFill }}
                        >
                          {`${copy.relationshipsCountLabel}: ${snapshot.reflectiveCounts.relationships}`}
                        </Text>
                      ) : null}
                      {snapshot.reflectiveCounts.playbooks > 0 ? (
                        <Text
                          key="reflective-playbooks"
                          className="rounded-md px-2 py-0.5 text-xs text-foreground-secondary"
                          style={{ backgroundColor: theme.controlFill }}
                        >
                          {`${copy.playbooksCountLabel}: ${snapshot.reflectiveCounts.playbooks}`}
                        </Text>
                      ) : null}
                    </View>
                  ) : null}

                  {snapshot.conflicts.length > 0 ? (
                    <View
                      className="mt-1 gap-2 border-t pt-2.5"
                      style={{ borderTopColor: theme.controlBorder }}
                    >
                      <Text className="font-t3-semibold text-xs text-warning-foreground">
                        {copy.conflictsTitle} ({snapshot.conflicts.length})
                      </Text>
                      {snapshot.contentTruncated || snapshot.contentReadOnly ? (
                        <View
                          className="rounded-xl border p-2.5"
                          style={{
                            backgroundColor: theme.controlFill,
                            borderColor: theme.controlBorder,
                          }}
                        >
                          <Text className="text-xs text-warning-foreground">
                            {snapshot.contentTruncated
                              ? pcopy.identityTruncatedReadOnly
                              : pcopy.identityFilteredReadOnly}
                          </Text>
                        </View>
                      ) : null}
                      {snapshot.conflicts.map((conflict) => (
                        <View
                          key={conflict.conflictId}
                          className="gap-2 rounded-xl p-2.5"
                          style={{ backgroundColor: theme.controlFill }}
                        >
                          <Text className="text-xs font-t3-medium text-warning-foreground">
                            {conflict.reason === "concurrent_edit"
                              ? copy.conflictConcurrentEdit
                              : copy.conflictContradiction}{" "}
                            · {format(conflict.observedAt)}
                          </Text>
                          <Text className="text-xs text-foreground-secondary">
                            {copy.currentVersionLabel}: {conflict.currentText || copy.emptyValue}
                          </Text>
                          <Text className="text-xs text-foreground">
                            {copy.candidateVersionLabel}: {conflict.candidateText}
                          </Text>
                          <View className="flex-row flex-wrap gap-1.5">
                            <Button
                              tone="secondary"
                              size="compact"
                              disabled={busy}
                              label={copy.keepCurrent}
                              onPress={() => void handleResolveConflict(conflict, "keep_current")}
                            />
                            <Button
                              tone="primary"
                              size="compact"
                              disabled={
                                busy ||
                                snapshot.contentTruncated === true ||
                                snapshot.contentReadOnly === true
                              }
                              label={copy.acceptCandidate}
                              onPress={() =>
                                void handleResolveConflict(conflict, "accept_candidate")
                              }
                            />
                            <Button
                              tone="text"
                              size="compact"
                              disabled={busy}
                              label={copy.dismissConflict}
                              onPress={() => void handleResolveConflict(conflict, "dismiss")}
                            />
                          </View>
                        </View>
                      ))}
                    </View>
                  ) : null}
                </View>
              ) : null}

              {/* Learned memories & Forget */}
              <View className="gap-2 border-t py-3" style={{ borderTopColor: theme.controlBorder }}>
                <View className="flex-row flex-wrap items-center gap-2">
                  <Text className="font-t3-medium text-sm">
                    {copy.claimsTitle} ({activeClaims.length})
                  </Text>
                  {snapshot.totalClaimsCount !== undefined &&
                  snapshot.totalClaimsCount > activeClaims.length ? (
                    <Text className="text-xs text-foreground-muted">
                      {`${copy.totalClaimsSummary}: ${snapshot.totalClaimsCount}`}
                    </Text>
                  ) : null}
                </View>

                <View className="flex-row items-center gap-2">
                  <AppTextInput
                    accessibilityLabel={copy.forgetSearchPlaceholder}
                    className="min-h-11 flex-1 rounded-lg border px-3 text-sm text-foreground"
                    style={{ borderColor: theme.controlBorder }}
                    placeholder={copy.forgetSearchPlaceholder}
                    value={forgetQuery}
                    onChangeText={setForgetQuery}
                  />
                  <Button
                    tone="secondary"
                    size="compact"
                    disabled={busy || !forgetQuery.trim()}
                    label={copy.forgetSearchButton}
                    onPress={() => void openForgetPreview({ query: forgetQuery.trim() })}
                  />
                </View>

                {forgetReceipt ? (
                  <View
                    className="gap-1.5 rounded-lg p-2.5"
                    style={{ backgroundColor: theme.controlFill }}
                  >
                    <Text className="text-xs text-foreground-secondary">
                      {copy.forgetProviderNotice}
                    </Text>
                    <Button
                      tone="secondary"
                      size="compact"
                      label={copy.startCleanSession}
                      onPress={handleStartCleanSession}
                    />
                  </View>
                ) : null}

                {activeClaims.length === 0 ? (
                  <Text className="text-xs text-foreground-muted">{copy.noClaims}</Text>
                ) : (
                  <>
                    {activeClaims.slice(0, claimsLimit).map((claim) => (
                      <View
                        key={claim.claimId}
                        className="gap-1.5 border-t pt-2.5"
                        style={{ borderTopColor: theme.controlBorder }}
                      >
                        <Text className="text-xs text-foreground-muted">
                          {memoryClaimKindLabel(claim.kind, copy)} ·{" "}
                          {claim.speaker === "user" ? copy.speakerUser : copy.speakerObserved} ·{" "}
                          {format(claim.updatedAt)}
                        </Text>
                        <Text className="text-sm leading-relaxed">{claim.text}</Text>
                        <View className="flex-row flex-wrap gap-1.5">
                          <Button
                            tone="text"
                            size="compact"
                            label={copy.whyRemembered}
                            onPress={() => void openClaimProvenance(claim)}
                          />
                          <Button
                            tone="text"
                            size="compact"
                            disabled={busy}
                            label={copy.forgetAction}
                            onPress={() => void openForgetPreview({ claimId: claim.claimId })}
                          />
                        </View>
                      </View>
                    ))}
                    {activeClaims.length > claimsLimit ? (
                      <Button
                        tone="text"
                        size="compact"
                        label={copy.showMoreMemories}
                        onPress={() => setClaimsLimit((current) => current + 16)}
                      />
                    ) : null}
                  </>
                )}
              </View>

              {/* Version History (main chat only) */}
              {isMainScope ? (
                <View className="border-t py-1" style={{ borderTopColor: theme.controlBorder }}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: versionsOpen }}
                    onPress={() => setVersionsOpen(!versionsOpen)}
                    className="min-h-11 flex-row items-center justify-between py-2 active:opacity-70"
                  >
                    <Text className="font-t3-medium text-sm">
                      {copy.versionsTitle} ({snapshot.versions.length})
                    </Text>
                    <SymbolView
                      name={versionsOpen ? "chevron.down" : "chevron.right"}
                      size={13}
                      tintColorClassName="accent-foreground-muted"
                    />
                  </Pressable>
                  {versionsOpen ? (
                    <View className="gap-2.5 pb-2">
                      {snapshot.contentTruncated || snapshot.contentReadOnly ? (
                        <View
                          className="rounded-xl border p-2.5"
                          style={{
                            backgroundColor: theme.controlFill,
                            borderColor: theme.controlBorder,
                          }}
                        >
                          <Text className="text-xs text-warning-foreground">
                            {snapshot.contentTruncated
                              ? pcopy.identityTruncatedReadOnly
                              : pcopy.identityFilteredReadOnly}
                          </Text>
                        </View>
                      ) : null}
                      {snapshot.versions.length === 0 ? (
                        <Text className="text-xs text-foreground-muted">{copy.noVersions}</Text>
                      ) : (
                        snapshot.versions.map((ver) => (
                          <View
                            key={ver.versionId}
                            className="gap-1 border-t pt-2 first:border-t-0 first:pt-0"
                            style={{ borderTopColor: theme.controlBorder }}
                          >
                            <Text className="text-xs text-foreground-muted">
                              {memoryActorLabel(ver.actor, copy)} · {format(ver.createdAt)} ·{" "}
                              {memoryVersionStatsLabel(ver.lineCount, ver.charCount, copy)}
                            </Text>
                            <Text className="text-xs">
                              {memoryVersionSummaryLabel(ver.summary, copy)}
                            </Text>
                            <View className="flex-row flex-wrap gap-1.5">
                              <Button
                                tone="text"
                                size="compact"
                                disabled={busy}
                                label={copy.previewVersion}
                                onPress={() => void handlePreviewVersion(ver.versionId)}
                              />
                              {ver.versionId !== snapshot.activeVersionId ? (
                                <Button
                                  tone="secondary"
                                  size="compact"
                                  disabled={
                                    busy ||
                                    snapshot.contentTruncated === true ||
                                    snapshot.contentReadOnly === true
                                  }
                                  label={copy.rollbackAction}
                                  onPress={() => openRollbackConfirm(ver.versionId, ver.revision)}
                                />
                              ) : null}
                            </View>
                          </View>
                        ))
                      )}
                    </View>
                  ) : null}
                </View>
              ) : null}

              {/* Advanced: Raw memory notes editor (main chat only, collapsed by default) */}
              {isMainScope ? (
                <View className="border-t py-1" style={{ borderTopColor: theme.controlBorder }}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: advancedOpen }}
                    onPress={() => setAdvancedOpen(!advancedOpen)}
                    className="min-h-11 flex-row items-center justify-between py-2 active:opacity-70"
                  >
                    <Text className="font-t3-medium text-sm">{copy.advancedTitle}</Text>
                    <SymbolView
                      name={advancedOpen ? "chevron.down" : "chevron.right"}
                      size={13}
                      tintColorClassName="accent-foreground-muted"
                    />
                  </Pressable>
                  {advancedOpen ? (
                    <View className="flex-row items-center justify-between gap-2 pb-2">
                      <Text className="min-w-0 flex-1 text-xs text-foreground-secondary">
                        {copy.editIndexTitle}
                      </Text>
                      <Button
                        tone="secondary"
                        size="compact"
                        disabled={busy}
                        label={copy.editIndexAction}
                        onPress={() => {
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
                      />
                    </View>
                  ) : null}
                </View>
              ) : null}

              {/* Optional Retrieval Settings (main chat only) */}
              {isMainScope ? (
                <View className="border-t py-1" style={{ borderTopColor: theme.controlBorder }}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: retrievalOpen }}
                    onPress={() => setRetrievalOpen(!retrievalOpen)}
                    className="min-h-11 flex-row items-center justify-between gap-2 py-2 active:opacity-70"
                  >
                    <View className="min-w-0 flex-1">
                      <Text className="font-t3-medium text-sm">{copy.retrievalTitle}</Text>
                      <Text className="text-xs text-foreground-muted">
                        {snapshot.retrieval.activeMode === "hybrid"
                          ? copy.retrievalHybridActive
                          : copy.retrievalLexicalActive}
                      </Text>
                    </View>
                    <SymbolView
                      name={retrievalOpen ? "chevron.down" : "chevron.right"}
                      size={13}
                      tintColorClassName="accent-foreground-muted"
                    />
                  </Pressable>
                  {retrievalOpen && activeRetrievalDraft ? (
                    <View className="gap-2.5 pb-2.5">
                      <Text className="text-xs leading-relaxed text-foreground-secondary">
                        {copy.retrievalHint}
                      </Text>
                      {snapshot.retrieval.indexStats ? (
                        <Text className="text-xs text-foreground-muted tabular-nums">
                          {`${pcopy.indexStatsLabel}: ${snapshot.retrieval.indexStats.indexedEntries}/${snapshot.retrieval.indexStats.totalEntries}${
                            snapshot.retrieval.indexStats.embeddingModel
                              ? ` · ${snapshot.retrieval.indexStats.embeddingModel}`
                              : ""
                          }${
                            snapshot.retrieval.indexStats.embeddingDim
                              ? ` · ${snapshot.retrieval.indexStats.embeddingDim}d`
                              : ""
                          }`}
                        </Text>
                      ) : null}
                      {snapshot.retrieval.healthStatus === "partial_degraded" ? (
                        <Text className="text-xs text-warning-foreground">
                          {copy.retrievalPartialDegraded}
                        </Text>
                      ) : snapshot.retrieval.degradedToLexical ? (
                        <Text className="text-xs text-warning-foreground">
                          {copy.retrievalDegraded}
                        </Text>
                      ) : null}
                      {(["embedding", "rerank"] as const).map((kind) => {
                        const ep = activeRetrievalDraft[kind];
                        const sectionLabel =
                          kind === "embedding" ? copy.embeddingSection : copy.rerankSection;
                        const patch = (next: Partial<typeof ep>) => {
                          retrievalDraftGenRef.current += 1;
                          setRetrievalTest(null);
                          setRetrievalDraft({
                            ...activeRetrievalDraft,
                            [kind]: { ...ep, ...next },
                          });
                        };
                        return (
                          <View key={kind} className="gap-1.5">
                            <View className="flex-row items-center justify-between">
                              <Text className="font-t3-medium text-xs">{sectionLabel}</Text>
                              <ThemedSwitch
                                accessibilityLabel={`${sectionLabel} · ${copy.enableEndpoint}`}
                                value={ep.enabled}
                                disabled={busy}
                                onValueChange={(enabled) => patch({ enabled })}
                              />
                            </View>
                            <AppTextInput
                              accessibilityLabel={`${sectionLabel} · ${copy.baseUrlLabel}`}
                              className="min-h-11 rounded-lg border px-3 text-xs text-foreground"
                              style={{ borderColor: theme.controlBorder }}
                              placeholder="http://127.0.0.1:8080/v1"
                              autoCapitalize="none"
                              autoCorrect={false}
                              value={ep.baseUrl}
                              onChangeText={(baseUrl) => patch({ baseUrl })}
                            />
                            <AppTextInput
                              accessibilityLabel={`${sectionLabel} · ${copy.modelLabel}`}
                              className="min-h-11 rounded-lg border px-3 text-xs text-foreground"
                              style={{ borderColor: theme.controlBorder }}
                              placeholder={copy.modelLabel}
                              autoCapitalize="none"
                              autoCorrect={false}
                              value={ep.model}
                              onChangeText={(model) => patch({ model })}
                            />
                            <View className="flex-row items-center gap-2">
                              <AppTextInput
                                accessibilityLabel={`${sectionLabel} · ${copy.apiKeyLabel}`}
                                className="min-h-11 flex-1 rounded-lg border px-3 text-xs text-foreground"
                                style={{ borderColor: theme.controlBorder }}
                                secureTextEntry
                                autoComplete="off"
                                textContentType="none"
                                placeholder={
                                  ep.hasApiKey && !ep.clearApiKey
                                    ? copy.apiKeySavedPlaceholder
                                    : copy.apiKeyLabel
                                }
                                value={ep.apiKey}
                                onChangeText={(apiKey) => patch({ apiKey, clearApiKey: false })}
                              />
                              {ep.hasApiKey && !ep.clearApiKey ? (
                                <Button
                                  tone="text"
                                  size="compact"
                                  disabled={busy}
                                  label={copy.clearApiKey}
                                  onPress={() => patch({ apiKey: "", clearApiKey: true })}
                                />
                              ) : null}
                            </View>
                          </View>
                        );
                      })}
                      {retrievalTest ? (
                        <View className="gap-1">
                          {retrievalTest.embedding ? (
                            <Text className="text-xs text-foreground-secondary">
                              {copy.embeddingSection}:{" "}
                              {retrievalTest.embedding.ok
                                ? copy.retrievalTestOk
                                : copy.retrievalTestError}{" "}
                              ({gt`${retrievalTest.embedding.latencyMs} ms`}):{" "}
                              {retrievalTest.embedding.message}
                            </Text>
                          ) : null}
                          {retrievalTest.rerank ? (
                            <Text className="text-xs text-foreground-secondary">
                              {copy.rerankSection}:{" "}
                              {retrievalTest.rerank.ok
                                ? copy.retrievalTestOk
                                : copy.retrievalTestError}{" "}
                              ({gt`${retrievalTest.rerank.latencyMs} ms`}):{" "}
                              {retrievalTest.rerank.message}
                            </Text>
                          ) : null}
                        </View>
                      ) : null}
                      <View className="flex-row flex-wrap gap-2">
                        <Button
                          tone="secondary"
                          size="compact"
                          disabled={busy || testingRetrieval}
                          label={testingRetrieval ? copy.testingConnection : copy.testConnection}
                          onPress={() => void handleTestRetrieval()}
                        />
                        {session.museSupported === true ? (
                          <Button
                            tone="secondary"
                            size="compact"
                            disabled={busy || reindexing || snapshot.paused}
                            label={reindexing ? pcopy.reindexingMemory : pcopy.reindexMemory}
                            onPress={() => void handleReindexMemory()}
                          />
                        ) : null}
                        <Button
                          tone="primary"
                          size="compact"
                          disabled={busy || retrievalDraft === null}
                          label={copy.saveRetrieval}
                          onPress={() => {
                            retrievalDraftGenRef.current += 1;
                            void send({
                              action: "updateRetrievalConfig",
                              threadId: session.threadRef.threadId,
                              config: toRetrievalConfigInput(activeRetrievalDraft),
                            }).then((res) => {
                              if (res?.kind === "state") {
                                setRetrievalDraft(null);
                                setRetrievalTest(null);
                                setStatusBanner(copy.retrievalSavedToast);
                              }
                            });
                          }}
                        />
                      </View>
                    </View>
                  ) : null}
                </View>
              ) : null}
            </>
          )}
        </View>
      ) : null}

      {/* Provenance Sheet */}
      {liveExplainedClaim ? (
        <Sheet title={copy.provenanceTitle} onClose={closeClaimProvenance}>
          <SheetScrollView className="px-4 pb-6">
            <View className="gap-3">
              <Text className="text-xs text-foreground-muted">
                {memoryClaimKindLabel(liveExplainedClaim.kind, copy)} ·{" "}
                {liveExplainedClaim.speaker === "user" ? copy.speakerUser : copy.speakerObserved}
              </Text>
              <Text className="text-base leading-relaxed">{liveExplainedClaim.text}</Text>
              {liveExplainedClaim.quote ? (
                <Text className="text-xs text-foreground-secondary">
                  {liveExplainedClaim.quote}
                </Text>
              ) : null}
              {(liveExplainedClaim.sourcePath ?? explainedSourceRef?.sourcePath) ? (
                <Text className="text-xs text-foreground-muted tabular-nums">
                  {`${liveExplainedClaim.sourcePath ?? explainedSourceRef?.sourcePath}${
                    (liveExplainedClaim.sourceLine ?? explainedSourceRef?.sourceLine) !== undefined
                      ? `:${liveExplainedClaim.sourceLine ?? explainedSourceRef?.sourceLine}`
                      : ""
                  }`}
                </Text>
              ) : null}
              {liveExplainedClaim.evidenceHandles.map((handle) => {
                const source = evidenceToPavraSource(handle);
                const handleKey = `${handle.sourceKind}:${handle.threadId ?? ""}:${handle.messageId ?? handle.noteId ?? handle.taskId ?? ""}:${handle.observedAt}`;
                return (
                  <View
                    key={handleKey}
                    className="flex-row items-center justify-between gap-2 rounded-lg border p-2.5"
                    style={{ borderColor: theme.controlBorder }}
                  >
                    <Text className="flex-1 text-xs text-foreground-secondary">
                      {memoryEvidenceSourceLabel(handle.sourceKind, copy)} ·{" "}
                      {format(handle.observedAt)}
                    </Text>
                    {source ? (
                      <Button
                        tone="secondary"
                        size="compact"
                        label={wcopy.source}
                        onPress={() => {
                          closeClaimProvenance();
                          session.openSource(source, liveExplainedClaim.text);
                        }}
                      />
                    ) : null}
                  </View>
                );
              })}
              {visibleExplainedPredecessors.length > 0 ? (
                <View
                  className="gap-1.5 border-t pt-2.5"
                  style={{ borderTopColor: theme.controlBorder }}
                >
                  <Text className="font-t3-medium text-xs text-foreground-muted">
                    {copy.supersedes}
                  </Text>
                  {visibleExplainedPredecessors.map((pred) => (
                    <Text
                      key={pred.claimId}
                      className="text-xs leading-relaxed text-foreground-secondary"
                    >
                      {`• ${pred.text}`}
                    </Text>
                  ))}
                </View>
              ) : null}
            </View>
          </SheetScrollView>
        </Sheet>
      ) : null}

      {/* Forget Plan Sheet */}
      {forgetPlan && forgetPlanValid ? (
        <Sheet title={copy.forgetPlanTitle} dismissDisabled={busy} onClose={closeForgetPlan}>
          <SheetScrollView className="px-4 pb-6">
            <View className="gap-3">
              <Text className="text-xs leading-relaxed text-foreground-secondary">
                {copy.forgetPlanHint}
              </Text>
              {forgetPlan.truncated ? (
                <Text accessibilityRole="alert" className="text-xs text-warning-foreground">
                  {gt`Showing the first ${{ count: forgetPlan.targets.length }} of ${{ total: forgetPlan.totalMatched ?? forgetPlan.targets.length }} matches. Narrow your query to target specific items.`}
                </Text>
              ) : null}
              {forgetPlan.targets.length === 0 ? (
                <Text className="text-sm text-foreground-muted">{copy.forgetNoMatches}</Text>
              ) : (
                forgetPlan.targets.map((target) => {
                  const selected = selectedForgetIds.includes(target.targetId);
                  return (
                    <Pressable
                      key={target.targetId}
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked: selected }}
                      onPress={() =>
                        setSelectedForgetIds((prev) => toggleForgetTargetId(prev, target.targetId))
                      }
                      className="flex-row items-start gap-2.5 rounded-xl border p-3"
                      style={{
                        borderColor: selected ? theme.foreground : theme.controlBorder,
                      }}
                    >
                      <SymbolView
                        name={selected ? "checkmark.circle.fill" : "circle"}
                        size={18}
                        tintColorClassName="accent-foreground"
                      />
                      <View className="min-w-0 flex-1 gap-0.5">
                        <Text className="text-xs font-t3-medium text-foreground-secondary">
                          {memoryForgetLocationLabel(target.locationKind, copy)} ·{" "}
                          {memoryForgetTargetLabel(target.label, copy)}
                        </Text>
                        <Text numberOfLines={3} className="text-sm">
                          {memoryForgetTargetExcerpt(target.excerpt, copy)}
                        </Text>
                      </View>
                    </Pressable>
                  );
                })
              )}
              {forgetPlan.targets.length > 0 ? (
                <Button
                  tone="danger"
                  disabled={busy || selectedForgetIds.length === 0}
                  label={`${copy.forgetConfirm} (${selectedForgetIds.length})`}
                  onPress={() => void executeForget()}
                />
              ) : null}
            </View>
          </SheetScrollView>
        </Sheet>
      ) : null}

      {/* Version Preview Sheet */}
      {versionPreview && versionPreviewValid ? (
        <Sheet title={memoryActorLabel(versionPreview.actor, copy)} onClose={closeVersionPreview}>
          <SheetScrollView className="px-4 pb-6">
            <View className="gap-3">
              {snapshot && (snapshot.contentTruncated || snapshot.contentReadOnly) ? (
                <View
                  className="rounded-xl border p-3"
                  style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
                >
                  <Text className="text-xs text-warning-foreground">
                    {snapshot.contentTruncated
                      ? pcopy.identityTruncatedReadOnly
                      : pcopy.identityFilteredReadOnly}
                  </Text>
                </View>
              ) : null}
              <Text className="text-xs text-foreground-muted">
                {memoryVersionSummaryLabel(versionPreview.summary, copy)}
              </Text>
              <Text className="text-sm leading-relaxed">
                {versionPreview.content || gt`Empty memory`}
              </Text>
              {snapshot && versionPreview.versionId !== snapshot.activeVersionId ? (
                <Button
                  tone="primary"
                  disabled={
                    busy || snapshot.contentTruncated === true || snapshot.contentReadOnly === true
                  }
                  label={copy.rollbackAction}
                  onPress={() =>
                    openRollbackConfirm(versionPreview.versionId, versionPreview.revision)
                  }
                />
              ) : null}
            </View>
          </SheetScrollView>
        </Sheet>
      ) : null}

      {/* Rollback Confirmation Sheet */}
      {rollbackTarget && snapshot !== null ? (
        <Sheet
          title={copy.rollbackConfirmTitle}
          dismissDisabled={busy}
          onClose={() => setRollbackTarget(null)}
        >
          <SheetScrollView className="px-4 pb-6">
            <View className="gap-3">
              <Text className="text-xs leading-relaxed text-foreground-secondary">
                {copy.rollbackConfirmHint}
              </Text>
              {!rollbackTargetValid ? (
                <View
                  className="rounded-xl border p-3"
                  style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
                >
                  <Text className="text-xs text-warning-foreground">
                    {snapshot.contentTruncated
                      ? pcopy.identityTruncatedReadOnly
                      : snapshot.contentReadOnly
                        ? pcopy.identityFilteredReadOnly
                        : pcopy.identityConflictWarning}
                  </Text>
                </View>
              ) : null}
              <View className="flex-row justify-end gap-2">
                <Button
                  tone="secondary"
                  disabled={busy}
                  label={wcopy.cancel}
                  onPress={() => setRollbackTarget(null)}
                />
                <Button
                  tone="primary"
                  disabled={busy || !rollbackTargetValid}
                  label={copy.rollbackAction}
                  onPress={() => void handleConfirmRollback()}
                />
              </View>
            </View>
          </SheetScrollView>
        </Sheet>
      ) : null}

      {/* MEMORY.md Edit Sheet */}
      {editingIndex && snapshot !== null ? (
        <Sheet
          title={copy.editIndexTitle}
          dismissDisabled={busy}
          onClose={() => setEditingIndex(null)}
        >
          <SheetScrollView className="px-4 pb-6">
            <View className="gap-3">
              {editingIndex.truncated || editingIndex.readOnly ? (
                <View
                  className="flex-row items-center justify-between gap-2 rounded-xl border p-3"
                  style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
                >
                  <Text className="min-w-0 flex-1 text-xs text-warning-foreground">
                    {editingIndex.truncated
                      ? pcopy.identityTruncatedReadOnly
                      : pcopy.identityFilteredReadOnly}
                  </Text>
                  {editingIndex.conflict ? (
                    <Button
                      size="compact"
                      tone="secondary"
                      disabled={busy}
                      label={gt`Reload latest`}
                      onPress={handleReloadIndexConflict}
                    />
                  ) : null}
                </View>
              ) : null}
              {editingIndex.conflict && !editingIndex.truncated && !editingIndex.readOnly ? (
                <View
                  className="flex-row items-center justify-between gap-2 rounded-xl border p-3"
                  style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
                >
                  <Text
                    accessibilityRole="alert"
                    className="min-w-0 flex-1 text-xs text-warning-foreground"
                  >
                    {pcopy.identityConflictWarning}
                  </Text>
                  <Button
                    size="compact"
                    tone="secondary"
                    disabled={busy}
                    label={gt`Reload latest`}
                    onPress={handleReloadIndexConflict}
                  />
                </View>
              ) : null}
              <AppTextInput
                multiline
                editable={
                  !busy && editingIndex.truncated !== true && editingIndex.readOnly !== true
                }
                maxLength={PAVRA_MEMORY_CHARS}
                className="min-h-48 rounded-xl border p-3 text-sm text-foreground"
                style={{ borderColor: theme.controlBorder, textAlignVertical: "top" }}
                value={editingIndex.draft}
                onChangeText={(draft) =>
                  setEditingIndex((current) =>
                    current && !current.truncated && !current.readOnly
                      ? { ...current, draft }
                      : current,
                  )
                }
              />
              <Text className="text-xs text-foreground-muted">
                {editingIndex.draft.trimEnd().split(/\r\n?|\n/u).length}/{PAVRA_MEMORY_LINES} ·{" "}
                {editingIndex.draft.length}/{PAVRA_MEMORY_CHARS}
              </Text>
              {!editingIndex.truncated && !editingIndex.readOnly ? (
                <Button
                  tone="primary"
                  disabled={
                    busy ||
                    editingIndex.conflict === true ||
                    editingIndex.draft.trimEnd().split(/\r\n?|\n/u).length > PAVRA_MEMORY_LINES
                  }
                  label={wcopy.save}
                  onPress={() => {
                    if (editingIndex.truncated || editingIndex.readOnly) return;
                    const submittedBaseRevision = editingIndex.baseRevision;
                    const submittedDraft = editingIndex.draft;
                    const saveEpoch = overlayEpochRef.current;
                    const saveBindingId = editingIndex.bindingId;
                    const saveExclusionCount = editingIndex.exclusionCount;
                    const saveStartSnapRev = latestSnapshotRef.current?.revision ?? null;
                    void send({
                      action: "saveMemory",
                      threadId: session.threadRef.threadId,
                      baseRevision: submittedBaseRevision,
                      content: submittedDraft,
                    }).then((res) => {
                      if (res?.kind !== "save") return;
                      const liveSnap = latestSnapshotRef.current;
                      if (
                        liveSnap === null ||
                        liveSnap.bindingId !== saveBindingId ||
                        res.snapshot.exclusionCount < liveSnap.exclusionCount
                      ) {
                        return;
                      }
                      const conflictStrictlyNewerExclusions =
                        res.conflict && res.snapshot.exclusionCount > liveSnap.exclusionCount;
                      if (
                        !conflictStrictlyNewerExclusions &&
                        (saveEpoch !== overlayEpochRef.current ||
                          liveSnap.exclusionCount !== saveExclusionCount)
                      ) {
                        return;
                      }
                      setEditingIndex((current) => {
                        if (!current || current.bindingId !== saveBindingId) return current;
                        if (res.conflict) {
                          const seenSnapRev = liveSnap.revision;
                          const conflictRevOrder = seenRevOrderRef.current.get(
                            res.snapshot.revision,
                          );
                          const liveRevOrder = seenRevOrderRef.current.get(liveSnap.revision);
                          const conflictIsAncestorVersion =
                            res.snapshot.activeVersionId !== null
                              ? res.snapshot.activeVersionId !== liveSnap.activeVersionId &&
                                liveSnap.versions.some(
                                  (v) => v.versionId === res.snapshot.activeVersionId,
                                )
                              : saveStartSnapRev !== null &&
                                liveSnap.revision !== saveStartSnapRev &&
                                liveSnap.versions.some(
                                  (v) =>
                                    v.revision === res.snapshot.revision &&
                                    v.versionId !== liveSnap.activeVersionId,
                                );
                          const conflictIsNewerVersion =
                            res.snapshot.activeVersionId !== null &&
                            res.snapshot.activeVersionId !== liveSnap.activeVersionId &&
                            !liveSnap.versions.some(
                              (v) => v.versionId === res.snapshot.activeVersionId,
                            );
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
                          if (
                            current.latestExclusionCount !== undefined &&
                            winningSnap.exclusionCount < current.latestExclusionCount
                          ) {
                            return current;
                          }
                          const baselineClaimIds =
                            winningSnap.revision !== liveSnap.revision ||
                            winningSnap.exclusionCount > liveSnap.exclusionCount
                              ? snapshotClaimStateIds(liveSnap)
                              : snapshotClaimStateIds(winningSnap);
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
                        }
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
                    });
                  }}
                />
              ) : null}
            </View>
          </SheetScrollView>
        </Sheet>
      ) : null}
    </View>
  );
}
