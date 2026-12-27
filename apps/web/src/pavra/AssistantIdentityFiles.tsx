import { RegistryContext, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { isObservedMemoryRevisionBehind } from "@t3tools/client-runtime/pavra/memory";
import type { AssistantSession } from "@t3tools/client-runtime/pavra/workspace";
import {
  PAVRA_IDENTITY_FILE_MAX_CHARS,
  type PavraIdentityFileDetail,
  type PavraIdentityFileName,
  type PavraIdentityFileSummary,
  type PavraMemorySnapshot,
} from "@t3tools/contracts/pavraMemory";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { pavraJournalCopy } from "@t3tools/shared/pavra/journalCopy";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraTrackingCopy } from "@t3tools/shared/pavra/trackingCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import * as Option from "effect/Option";
import { useGT, useMessages } from "gt-react";
import {
  BrainIcon,
  ChevronRightIcon,
  FileTextIcon,
  FlameIcon,
  NotebookTextIcon,
  PencilIcon,
  ShieldAlertIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
import { useContext, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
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
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { environmentPresentations } from "~/state/presentation";
import { projectEnvironment } from "~/state/projects";
import { environmentSession } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

const SOUL_FILENAME = "SOUL.md" as const;
const MEMORY_FILENAME = "MEMORY.md" as const;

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

interface IdentityEditorState {
  readonly file: PavraIdentityFileDetail;
  readonly draft: string;
  readonly initialContent: string;
  readonly bindingId: string | null;
  readonly exclusionCount: number | null;
  readonly baselineSnapRevision: string | null;
  readonly baselineSnapContent: string | null;
  readonly baselineSnapReadOnly: boolean;
  readonly baselineSnapTruncated: boolean;
  readonly baselineActiveClaimIds: readonly string[];
  readonly baselineExpiredClaimIds: readonly string[];
  readonly conflict: boolean;
  readonly needsServerReload?: boolean;
}

export function AssistantIdentityView({
  session,
  timestampFormat,
  displayName,
  sideChatTitle,
  identityLabel,
  onEditIdentity,
  onOpenPreferences,
  onOpenMemory,
  onCloseDialog,
}: {
  readonly session: AssistantSession;
  readonly timestampFormat: TimestampFormat;
  readonly displayName: string;
  readonly sideChatTitle: string | null;
  readonly identityLabel: string;
  readonly onEditIdentity: () => void;
  readonly onOpenPreferences?: () => void;
  readonly onOpenMemory?: () => void;
  readonly onCloseDialog: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const jcopy = pavraJournalCopy(m);
  const tcopy = pavraTrackingCopy(m);
  const pcopy = pavraProactiveCopy(m);
  const registry = useContext(RegistryContext);
  const isMainChat = session.threadRef.threadId === session.workspace.mainThreadId;
  const allowed = useAtomValue(
    projectEnvironment.pavraMemoryCommand.permissionAtom(session.threadRef.environmentId),
  );
  const transportProgress = useAtomValue(
    environmentSession.transportSessionAtom(session.threadRef.environmentId),
  );
  const transportDisconnected =
    transportProgress._tag === "Failure" ||
    (transportProgress._tag === "Success" && Option.isNone(transportProgress.value));
  const memoryAtom = projectEnvironment.pavraMemoryAtom(session.threadRef);
  const memoryProgress = useAtomValue(memoryAtom);
  const retryMemory = useAtomRefresh(memoryAtom);
  const liveMemorySnapshot =
    memoryProgress._tag === "Success" &&
    memoryProgress.value !== null &&
    memoryProgress.value.threadId === session.threadRef.threadId
      ? memoryProgress.value
      : null;
  const [seenLiveMemorySnapshot, setSeenLiveMemorySnapshot] = useState(liveMemorySnapshot !== null);
  if (liveMemorySnapshot !== null && !seenLiveMemorySnapshot) {
    setSeenLiveMemorySnapshot(true);
  }
  const memoryLostAfterConnect =
    seenLiveMemorySnapshot &&
    (memoryProgress._tag === "Failure" ||
      (memoryProgress._tag === "Success" && memoryProgress.value === null));
  const canInspectIdentityFiles =
    isMainChat &&
    allowed &&
    !transportDisconnected &&
    !memoryLostAfterConnect &&
    session.museSupported === true &&
    session.memorySupported === true;

  const runCommand = useAtomCommand(projectEnvironment.pavraMemoryCommand, {
    reportFailure: false,
  });

  const [busy, setBusy] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [loadState, setLoadState] = useState<{
    readonly key: string;
    readonly files: readonly PavraIdentityFileSummary[];
  }>({ key: "", files: [] });
  const [editing, setEditing] = useState<IdentityEditorState | null>(null);
  const [prevCanInspect, setPrevCanInspect] = useState(canInspectIdentityFiles);
  if (prevCanInspect !== canInspectIdentityFiles) {
    setPrevCanInspect(canInspectIdentityFiles);
    if (!canInspectIdentityFiles) {
      setEditing(null);
    }
  }
  if (editing !== null && liveMemorySnapshot !== null) {
    const snapClaimIds = snapshotClaimStateIds(liveMemorySnapshot);
    if (editing.bindingId === null) {
      const fileFresherExpiry =
        editing.file.fileName === MEMORY_FILENAME &&
        liveMemorySnapshot.revision === editing.file.revision &&
        editing.file.readOnly === true &&
        liveMemorySnapshot.contentReadOnly === true &&
        editing.file.content.length < liveMemorySnapshot.content.length;
      const becameTruncated =
        liveMemorySnapshot.contentTruncated === true && editing.file.truncated !== true;
      const becameReadOnly =
        liveMemorySnapshot.contentReadOnly === true &&
        editing.file.readOnly !== true &&
        editing.file.truncated !== true;
      const sameRevDiverged =
        !fileFresherExpiry &&
        liveMemorySnapshot.revision === editing.file.revision &&
        (liveMemorySnapshot.content !== editing.initialContent ||
          becameTruncated ||
          becameReadOnly);
      const memoryDiverged =
        editing.file.fileName === MEMORY_FILENAME &&
        (sameRevDiverged ||
          (liveMemorySnapshot.revision !== editing.file.revision &&
            (liveMemorySnapshot.exclusionCount > 0 ||
              liveMemorySnapshot.contentReadOnly === true ||
              snapClaimIds.expiredIds.length > 0)));
      const standingNeedsRevalidation =
        editing.file.fileName !== MEMORY_FILENAME && liveMemorySnapshot.exclusionCount > 0;
      if (memoryDiverged) {
        if (editing.draft === editing.initialContent) {
          setEditing(null);
        } else {
          const { readOnly: _prevRo, truncated: _prevTr, ...baseFile } = editing.file;
          setEditing({
            ...editing,
            bindingId: liveMemorySnapshot.bindingId,
            exclusionCount: liveMemorySnapshot.exclusionCount,
            baselineSnapRevision: liveMemorySnapshot.revision,
            baselineSnapContent: liveMemorySnapshot.content,
            baselineSnapReadOnly: liveMemorySnapshot.contentReadOnly === true,
            baselineSnapTruncated: liveMemorySnapshot.contentTruncated === true,
            baselineActiveClaimIds: snapClaimIds.activeIds,
            baselineExpiredClaimIds: snapClaimIds.expiredIds,
            conflict: true,
            file: {
              ...baseFile,
              content: liveMemorySnapshot.content,
              revision: liveMemorySnapshot.revision,
              ...(liveMemorySnapshot.contentTruncated ? { truncated: true } : {}),
              ...(liveMemorySnapshot.contentReadOnly || liveMemorySnapshot.contentTruncated
                ? { readOnly: true }
                : {}),
            },
          });
        }
      } else if (standingNeedsRevalidation) {
        if (editing.draft === editing.initialContent) {
          setEditing(null);
        } else {
          setEditing({
            ...editing,
            bindingId: liveMemorySnapshot.bindingId,
            exclusionCount: liveMemorySnapshot.exclusionCount,
            baselineSnapRevision: liveMemorySnapshot.revision,
            baselineSnapContent: liveMemorySnapshot.content,
            baselineSnapReadOnly: liveMemorySnapshot.contentReadOnly === true,
            baselineSnapTruncated: liveMemorySnapshot.contentTruncated === true,
            baselineActiveClaimIds: snapClaimIds.activeIds,
            baselineExpiredClaimIds: snapClaimIds.expiredIds,
            conflict: true,
            needsServerReload: true,
          });
        }
      } else {
        setEditing({
          ...editing,
          bindingId: liveMemorySnapshot.bindingId,
          exclusionCount: liveMemorySnapshot.exclusionCount,
          baselineSnapRevision: liveMemorySnapshot.revision,
          baselineSnapContent: liveMemorySnapshot.content,
          baselineSnapReadOnly: liveMemorySnapshot.contentReadOnly === true,
          baselineSnapTruncated: liveMemorySnapshot.contentTruncated === true,
          baselineActiveClaimIds: snapClaimIds.activeIds,
          baselineExpiredClaimIds: snapClaimIds.expiredIds,
        });
      }
    } else if (liveMemorySnapshot.bindingId !== editing.bindingId) {
      setEditing(null);
    } else if (
      editing.exclusionCount !== null &&
      liveMemorySnapshot.exclusionCount !== editing.exclusionCount
    ) {
      if (editing.draft === editing.initialContent) {
        setEditing(null);
      } else if (editing.file.fileName === MEMORY_FILENAME) {
        const { readOnly: _prevRo, truncated: _prevTr, ...baseFile } = editing.file;
        setEditing({
          ...editing,
          exclusionCount: liveMemorySnapshot.exclusionCount,
          baselineSnapRevision: liveMemorySnapshot.revision,
          baselineSnapContent: liveMemorySnapshot.content,
          baselineSnapReadOnly: liveMemorySnapshot.contentReadOnly === true,
          baselineSnapTruncated: liveMemorySnapshot.contentTruncated === true,
          baselineActiveClaimIds: snapClaimIds.activeIds,
          baselineExpiredClaimIds: snapClaimIds.expiredIds,
          conflict: true,
          file: {
            ...baseFile,
            content: liveMemorySnapshot.content,
            revision: liveMemorySnapshot.revision,
            ...(liveMemorySnapshot.contentTruncated ? { truncated: true } : {}),
            ...(liveMemorySnapshot.contentReadOnly || liveMemorySnapshot.contentTruncated
              ? { readOnly: true }
              : {}),
          },
        });
      } else {
        setEditing({
          ...editing,
          exclusionCount: liveMemorySnapshot.exclusionCount,
          baselineSnapRevision: liveMemorySnapshot.revision,
          baselineSnapContent: liveMemorySnapshot.content,
          baselineSnapReadOnly: liveMemorySnapshot.contentReadOnly === true,
          baselineSnapTruncated: liveMemorySnapshot.contentTruncated === true,
          baselineActiveClaimIds: snapClaimIds.activeIds,
          baselineExpiredClaimIds: snapClaimIds.expiredIds,
          conflict: true,
          needsServerReload: true,
        });
      }
    } else if (
      editing.file.fileName === MEMORY_FILENAME &&
      (hasClaimExpiryDelta(
        editing.baselineActiveClaimIds,
        editing.baselineExpiredClaimIds,
        liveMemorySnapshot,
      ) ||
        (editing.conflict &&
          editing.baselineSnapRevision !== null &&
          liveMemorySnapshot.revision !== editing.baselineSnapRevision) ||
        (liveMemorySnapshot.revision === editing.file.revision &&
          (liveMemorySnapshot.content !== editing.baselineSnapContent ||
            (liveMemorySnapshot.contentReadOnly === true) !== editing.baselineSnapReadOnly ||
            (liveMemorySnapshot.contentTruncated === true) !== editing.baselineSnapTruncated)))
    ) {
      const claimExpired = hasClaimExpiryDelta(
        editing.baselineActiveClaimIds,
        editing.baselineExpiredClaimIds,
        liveMemorySnapshot,
      );
      const conflictAdvancedRevision =
        editing.conflict &&
        editing.baselineSnapRevision !== null &&
        liveMemorySnapshot.revision !== editing.baselineSnapRevision;
      const snapMatchesCurrentFile =
        !claimExpired &&
        !conflictAdvancedRevision &&
        liveMemorySnapshot.revision === editing.file.revision &&
        liveMemorySnapshot.content === editing.file.content &&
        (!liveMemorySnapshot.contentReadOnly ||
          editing.file.readOnly === true ||
          editing.file.truncated === true) &&
        (!liveMemorySnapshot.contentTruncated || editing.file.truncated === true);
      if (snapMatchesCurrentFile) {
        setEditing({
          ...editing,
          baselineSnapRevision: liveMemorySnapshot.revision,
          baselineSnapContent: liveMemorySnapshot.content,
          baselineSnapReadOnly: liveMemorySnapshot.contentReadOnly === true,
          baselineSnapTruncated: liveMemorySnapshot.contentTruncated === true,
          baselineActiveClaimIds: snapClaimIds.activeIds,
          baselineExpiredClaimIds: snapClaimIds.expiredIds,
        });
      } else if (
        conflictAdvancedRevision ||
        claimExpired ||
        (liveMemorySnapshot.contentReadOnly === true &&
          editing.file.readOnly !== true &&
          editing.file.truncated !== true) ||
        (liveMemorySnapshot.contentTruncated === true && editing.file.truncated !== true) ||
        (liveMemorySnapshot.contentReadOnly === true &&
          liveMemorySnapshot.content !== editing.file.content) ||
        (editing.conflict &&
          liveMemorySnapshot.revision === editing.file.revision &&
          ((liveMemorySnapshot.contentReadOnly === true) !== (editing.file.readOnly === true) ||
            (liveMemorySnapshot.contentTruncated === true) !== (editing.file.truncated === true)))
      ) {
        if (editing.draft === editing.initialContent && !conflictAdvancedRevision) {
          setEditing(null);
        } else {
          const { readOnly: _prevRo, truncated: _prevTr, ...baseFile } = editing.file;
          setEditing({
            ...editing,
            baselineSnapRevision: liveMemorySnapshot.revision,
            baselineSnapContent: liveMemorySnapshot.content,
            baselineSnapReadOnly: liveMemorySnapshot.contentReadOnly === true,
            baselineSnapTruncated: liveMemorySnapshot.contentTruncated === true,
            baselineActiveClaimIds: snapClaimIds.activeIds,
            baselineExpiredClaimIds: snapClaimIds.expiredIds,
            conflict: true,
            file: {
              ...baseFile,
              content: liveMemorySnapshot.content,
              revision: liveMemorySnapshot.revision,
              ...(liveMemorySnapshot.contentTruncated ? { truncated: true } : {}),
              ...(liveMemorySnapshot.contentReadOnly || liveMemorySnapshot.contentTruncated
                ? { readOnly: true }
                : {}),
            },
          });
        }
      }
    }
  }
  const inspectScopeKey = canInspectIdentityFiles
    ? `${session.threadRef.environmentId}:${session.threadRef.threadId}`
    : null;
  const capabilityGenRef = useRef(0);
  const liveInspectScopeRef = useRef<string | null>(inspectScopeKey);
  const liveMemorySnapshotRef = useRef(liveMemorySnapshot);
  const lastLiveBindingIdRef = useRef<string | null>(liveMemorySnapshot?.bindingId ?? null);
  const lastLiveExclusionCountRef = useRef<number | null>(
    liveMemorySnapshot?.exclusionCount ?? null,
  );
  const seenRevBindingRef = useRef<string | null>(null);
  const seenRevOrderRef = useRef<Map<string, number>>(new Map());
  const seenRevSeqRef = useRef(0);
  const lastSeenRevRef = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronously mirror live capability/connection state before late RPC microtasks settle.
  useLayoutEffect(() => {
    liveInspectScopeRef.current = inspectScopeKey;
    capabilityGenRef.current += 1;
    return () => {
      liveInspectScopeRef.current = null;
      capabilityGenRef.current += 1;
    };
  }, [inspectScopeKey]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Observe every memory atom emission synchronously so React-batched revisions (A -> B -> C) preserve exact order and invalidate in-flight reads on binding replacement or Forget.
  useLayoutEffect(() => {
    const syncObservedSnapshot = (nextSnap: PavraMemorySnapshot | null) => {
      liveMemorySnapshotRef.current = nextSnap;
      const nextBindingId = nextSnap?.bindingId ?? null;
      const nextExclusionCount = nextSnap?.exclusionCount ?? null;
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
      if (
        (lastLiveBindingIdRef.current !== null &&
          nextBindingId !== null &&
          lastLiveBindingIdRef.current !== nextBindingId) ||
        (lastLiveExclusionCountRef.current !== null &&
          nextExclusionCount !== null &&
          lastLiveExclusionCountRef.current !== nextExclusionCount)
      ) {
        capabilityGenRef.current += 1;
      }
      if (nextBindingId !== null) {
        lastLiveBindingIdRef.current = nextBindingId;
      }
      if (nextExclusionCount !== null) {
        lastLiveExclusionCountRef.current = nextExclusionCount;
      }
    };
    return registry.subscribe(
      memoryAtom,
      (nextProgress) => {
        const nextSnap =
          nextProgress._tag === "Success" &&
          nextProgress.value !== null &&
          nextProgress.value.threadId === session.threadRef.threadId
            ? nextProgress.value
            : null;
        syncObservedSnapshot(nextSnap);
      },
      { immediate: true },
    );
  }, [memoryAtom, registry, session.threadRef.threadId]);

  const isIdentityInspectLive = () => {
    if (liveInspectScopeRef.current === null) return false;
    if (
      !registry.get(
        projectEnvironment.pavraMemoryCommand.permissionAtom(session.threadRef.environmentId),
      )
    ) {
      return false;
    }
    const liveTransport = registry.get(
      environmentSession.transportSessionAtom(session.threadRef.environmentId),
    );
    if (
      liveTransport._tag === "Failure" ||
      (liveTransport._tag === "Success" && Option.isNone(liveTransport.value))
    ) {
      return false;
    }
    const presentation = registry
      .get(environmentPresentations.presentationsAtom)
      .get(session.threadRef.environmentId);
    if (
      presentation &&
      (presentation.serverConfig?.pavraMuse !== true ||
        presentation.serverConfig?.pavraMemory !== true)
    ) {
      return false;
    }
    return true;
  };

  const fetchKey = `${session.threadRef.environmentId}:${session.threadRef.threadId}:${reloadTick}`;
  const loading = canInspectIdentityFiles && loadState.key !== fetchKey;
  const files = loadState.files;

  const fetchIdentityFiles = useEffectEvent((key: string, isActive: () => boolean) => {
    void runCommand({
      environmentId: session.threadRef.environmentId,
      input: {
        action: "listIdentityFiles",
        threadId: session.threadRef.threadId,
      },
    }).then((outcome) => {
      if (!isActive()) return;
      if (outcome._tag === "Success") {
        const value = outcome.value;
        if (value.kind === "identityFiles") {
          setLoadState({ key, files: value.files });
          return;
        }
      }
      setLoadState((prev) => ({ key, files: prev.files }));
    });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fetch standing identity file metadata when Identity view mounts or reloads.
  useEffect(() => {
    if (!canInspectIdentityFiles) return;
    let active = true;
    fetchIdentityFiles(fetchKey, () => active);
    return () => {
      active = false;
    };
  }, [canInspectIdentityFiles, fetchKey]);

  const openIdentityFile = async (fileName: PavraIdentityFileName, revalidated = false) => {
    if (!canInspectIdentityFiles || !isIdentityInspectLive() || (!revalidated && busy)) return;
    const gen = capabilityGenRef.current;
    const openSnap = liveMemorySnapshotRef.current;
    const openBindingId = openSnap?.bindingId ?? null;
    const openExclusionCount = openSnap?.exclusionCount ?? null;
    const openSnapContent = openSnap?.content ?? null;
    const openSnapReadOnly = openSnap?.contentReadOnly === true;
    const openSnapTruncated = openSnap?.contentTruncated === true;
    if (!revalidated) setBusy(true);
    const outcome = await runCommand({
      environmentId: session.threadRef.environmentId,
      input: {
        action: "readIdentityFile",
        threadId: session.threadRef.threadId,
        fileName,
      },
    });
    const currentSnap = liveMemorySnapshotRef.current;
    if (
      gen !== capabilityGenRef.current ||
      !isIdentityInspectLive() ||
      (openBindingId !== null && currentSnap !== null && currentSnap.bindingId !== openBindingId) ||
      (openExclusionCount !== null &&
        currentSnap !== null &&
        currentSnap.exclusionCount !== openExclusionCount)
    ) {
      if (!revalidated) setBusy(false);
      return;
    }
    if (outcome._tag === "Success" && outcome.value.kind === "identityFile") {
      // Pre-hydration read of another standing file (e.g. SOUL.md) resolved after the first
      // memory snapshot arrived with exclusions: revalidate once against the server!
      if (
        fileName !== MEMORY_FILENAME &&
        openExclusionCount === null &&
        currentSnap !== null &&
        currentSnap.exclusionCount > 0
      ) {
        if (!revalidated) {
          await openIdentityFile(fileName, true);
          setBusy(false);
        }
        return;
      }
      if (fileName === MEMORY_FILENAME && currentSnap !== null) {
        const openClaimIds = snapshotClaimStateIds(openSnap);
        const claimExpiredInFlight = hasClaimExpiryDelta(
          openClaimIds.activeIds,
          openClaimIds.expiredIds,
          currentSnap,
        );
        const snapChangedInFlight =
          openSnap === null ||
          openSnap.revision !== currentSnap.revision ||
          openSnapContent !== currentSnap.content ||
          openSnapReadOnly !== (currentSnap.contentReadOnly === true) ||
          openSnapTruncated !== (currentSnap.contentTruncated === true) ||
          claimExpiredInFlight;
        const divergentDifferentRevision =
          currentSnap.revision !== outcome.value.file.revision &&
          snapChangedInFlight &&
          (currentSnap.contentReadOnly === true ||
            currentSnap.exclusionCount > 0 ||
            claimExpiredInFlight);
        const isStaleMemoryRead =
          currentSnap.revision === outcome.value.file.revision
            ? (currentSnap.contentReadOnly === true &&
                outcome.value.file.readOnly !== true &&
                outcome.value.file.truncated !== true) ||
              (currentSnap.contentTruncated === true && outcome.value.file.truncated !== true) ||
              (snapChangedInFlight &&
                (currentSnap.contentReadOnly === true || claimExpiredInFlight) &&
                (currentSnap.content !== outcome.value.file.content || claimExpiredInFlight)) ||
              (openExclusionCount === null &&
                currentSnap.exclusionCount > 0 &&
                currentSnap.content !== outcome.value.file.content)
            : (openExclusionCount === null && currentSnap.exclusionCount > 0) ||
              divergentDifferentRevision;
        if (isStaleMemoryRead) {
          // If a pre-hydration or concurrent-expiry MEMORY.md read collided with a newer filtered
          // snapshot, perform a one-shot revalidation against the server before giving up!
          if (
            !revalidated &&
            (openExclusionCount === null ||
              divergentDifferentRevision ||
              (snapChangedInFlight && claimExpiredInFlight))
          ) {
            await openIdentityFile(fileName, true);
            setBusy(false);
            return;
          }
          if (!revalidated) setBusy(false);
          return;
        }
        if (
          currentSnap.revision !== outcome.value.file.revision ||
          (outcome.value.file.readOnly === true && currentSnap.contentReadOnly !== true) ||
          (outcome.value.file.readOnly === true &&
            currentSnap.contentReadOnly === true &&
            currentSnap.content !== outcome.value.file.content)
        ) {
          retryMemory();
        }
      }
      if (!revalidated) setBusy(false);
      const curClaimIds = snapshotClaimStateIds(currentSnap);
      setEditing({
        file: outcome.value.file,
        draft: outcome.value.file.content,
        initialContent: outcome.value.file.content,
        bindingId: currentSnap?.bindingId ?? null,
        exclusionCount: currentSnap?.exclusionCount ?? null,
        baselineSnapRevision: currentSnap?.revision ?? null,
        baselineSnapContent: currentSnap?.content ?? null,
        baselineSnapReadOnly: currentSnap?.contentReadOnly === true,
        baselineSnapTruncated: currentSnap?.contentTruncated === true,
        baselineActiveClaimIds: curClaimIds.activeIds,
        baselineExpiredClaimIds: curClaimIds.expiredIds,
        conflict: false,
      });
    } else {
      if (!revalidated) setBusy(false);
      toastManager.add({ type: "error", title: copy.loadError });
    }
  };

  const saveIdentityFile = async () => {
    if (
      !editing ||
      editing.file.truncated === true ||
      editing.file.readOnly === true ||
      busy ||
      !canInspectIdentityFiles ||
      !isIdentityInspectLive()
    ) {
      return;
    }
    const gen = capabilityGenRef.current;
    const saveBindingId = editing.bindingId ?? liveMemorySnapshotRef.current?.bindingId ?? null;
    const saveExclusionCount =
      editing.exclusionCount ?? liveMemorySnapshotRef.current?.exclusionCount ?? null;
    const saveStartSnapRev = liveMemorySnapshotRef.current?.revision ?? null;
    const submittedRevision = editing.file.revision;
    const isMemorySave = editing.file.fileName === MEMORY_FILENAME;
    setBusy(true);
    const outcome = await runCommand({
      environmentId: session.threadRef.environmentId,
      input: {
        action: "saveIdentityFile",
        threadId: session.threadRef.threadId,
        fileName: editing.file.fileName,
        baseRevision: editing.file.revision,
        content: editing.draft,
      },
    });
    setBusy(false);
    const liveSnap = liveMemorySnapshotRef.current;
    const bindingReplaced =
      saveBindingId !== null && liveSnap !== null && liveSnap.bindingId !== saveBindingId;
    if (!isIdentityInspectLive() || bindingReplaced) {
      setEditing(null);
      return;
    }
    const hydratedWithExclusions =
      saveExclusionCount === null && liveSnap !== null && liveSnap.exclusionCount > 0;
    const exclusionsChanged =
      saveExclusionCount !== null &&
      liveSnap !== null &&
      liveSnap.exclusionCount !== saveExclusionCount;
    if (gen !== capabilityGenRef.current) {
      return;
    }
    if (outcome._tag === "Success" && outcome.value.kind === "identityFileSaved") {
      if (outcome.value.conflict) {
        const conflictFile = outcome.value.file;
        const liveSnapClaimIds = snapshotClaimStateIds(liveSnap);
        const conflictRevOrder = seenRevOrderRef.current.get(conflictFile.revision);
        const liveRevOrder =
          liveSnap !== null ? seenRevOrderRef.current.get(liveSnap.revision) : undefined;
        const conflictInOlderVersions =
          liveSnap !== null &&
          saveStartSnapRev !== null &&
          liveSnap.revision !== saveStartSnapRev &&
          liveSnap.versions.some(
            (v) =>
              v.revision === conflictFile.revision &&
              v.versionId !== liveSnap.activeVersionId &&
              (!conflictFile.updatedAt ||
                !liveSnap.versions[0]?.createdAt ||
                Date.parse(conflictFile.updatedAt) <= Date.parse(liveSnap.versions[0].createdAt)),
          );
        const conflictIsNewerRollback =
          liveSnap !== null &&
          ((conflictFile.versionId !== undefined &&
            conflictFile.versionId !== liveSnap.activeVersionId &&
            !liveSnap.versions.some((v) => v.versionId === conflictFile.versionId)) ||
            (Boolean(conflictFile.updatedAt) &&
              Boolean(liveSnap.versions[0]?.createdAt) &&
              Date.parse(conflictFile.updatedAt!) > Date.parse(liveSnap.versions[0]!.createdAt)));
        const conflictBehindLive =
          isMemorySave &&
          liveSnap !== null &&
          !conflictIsNewerRollback &&
          conflictFile.revision !== liveSnap.revision &&
          (isObservedMemoryRevisionBehind(
            session.threadRef.threadId,
            liveSnap.bindingId,
            conflictFile.revision,
            liveSnap.revision,
          ) ||
            (conflictRevOrder !== undefined &&
              liveRevOrder !== undefined &&
              conflictRevOrder < liveRevOrder) ||
            conflictInOlderVersions ||
            (saveStartSnapRev !== null &&
              liveSnap.revision !== saveStartSnapRev &&
              (conflictFile.revision === saveStartSnapRev ||
                conflictFile.revision === submittedRevision)));
        const { readOnly: _cRo, truncated: _cTr, ...baseConflictFile } = conflictFile;
        const effectiveConflictFile =
          conflictBehindLive && liveSnap !== null
            ? {
                ...baseConflictFile,
                content: liveSnap.content,
                revision: liveSnap.revision,
                ...(liveSnap.contentTruncated ? { truncated: true } : {}),
                ...(liveSnap.contentReadOnly || liveSnap.contentTruncated
                  ? { readOnly: true }
                  : {}),
              }
            : conflictFile;
        // Surface a real Save conflict (preserving any stricter read-only/truncated conflict state)
        // and record the visible liveSnap revision so earlier subscriptions never overwrite newer C.
        setEditing((prev) => {
          if (!prev) return null;
          const keepPrevFile =
            prev.conflict &&
            (hydratedWithExclusions ||
              exclusionsChanged ||
              prev.file.readOnly === true ||
              prev.file.truncated === true);
          return {
            ...prev,
            file: keepPrevFile ? prev.file : effectiveConflictFile,
            draft: prev.draft,
            ...(liveSnap
              ? {
                  baselineSnapRevision: liveSnap.revision,
                  baselineSnapContent: liveSnap.content,
                  baselineSnapReadOnly: liveSnap.contentReadOnly === true,
                  baselineSnapTruncated: liveSnap.contentTruncated === true,
                  baselineActiveClaimIds: liveSnapClaimIds.activeIds,
                  baselineExpiredClaimIds: liveSnapClaimIds.expiredIds,
                }
              : {}),
            conflict: true,
          };
        });
        return;
      }
      if (hydratedWithExclusions || exclusionsChanged) {
        // Discard obsolete non-conflict Save success after a same-binding Forget (or first
        // hydration with exclusions) while retaining the preserved conflict draft!
        return;
      }
      setEditing(null);
      setReloadTick((n) => n + 1);
      toastManager.add({ type: "success", title: pcopy.identitySaveSuccess });
    } else {
      if (hydratedWithExclusions || exclusionsChanged) {
        return;
      }
      toastManager.add({ type: "error", title: copy.saveError });
    }
  };

  const soulSummary = files.find((item) => item.fileName === "SOUL.md");
  const memorySummary = files.find((item) => item.fileName === "MEMORY.md");
  const secondaryFiles = files.filter(
    (item) => item.fileName !== "SOUL.md" && item.fileName !== "MEMORY.md",
  );

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {canInspectIdentityFiles && (
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => void openIdentityFile("SOUL.md")}
            className="flex cursor-pointer flex-col gap-2 rounded-2xl border border-destructive/35 bg-linear-to-br from-destructive/16 via-destructive/8 to-transparent p-3.5 text-start outline-none transition-colors hover:from-destructive/22 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <span className="inline-flex items-center gap-1.5 text-sm font-semibold tracking-tight text-destructive-foreground">
                <FlameIcon aria-hidden className="size-4 shrink-0" />
                {pcopy.identitySoulTitle}
              </span>
              <Badge size="sm" variant="error" className="shrink-0">
                <ShieldAlertIcon aria-hidden className="size-3" />
                {pcopy.accessWithCare}
              </Badge>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {pcopy.identitySoulDesc}
            </p>
            <span className="mt-auto text-2xs text-muted-foreground tabular-nums">
              {soulSummary?.exists
                ? `${SOUL_FILENAME} · ${gt`${{ count: soulSummary.lineCount }} lines`}`
                : SOUL_FILENAME}
            </span>
          </button>

          <button
            type="button"
            disabled={busy}
            onClick={() => void openIdentityFile("MEMORY.md")}
            className="flex cursor-pointer flex-col gap-2 rounded-2xl border border-info/35 bg-linear-to-br from-info/16 via-info/8 to-transparent p-3.5 text-start outline-none transition-colors hover:from-info/22 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <span className="inline-flex items-center gap-1.5 text-sm font-semibold tracking-tight text-info-foreground">
                <BrainIcon aria-hidden className="size-4 shrink-0" />
                {pcopy.identityMemoryTitle}
              </span>
              <Badge size="sm" variant="info" className="shrink-0">
                <ShieldAlertIcon aria-hidden className="size-3" />
                {pcopy.accessWithCare}
              </Badge>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {pcopy.identityMemoryDesc}
            </p>
            <span className="mt-auto text-2xs text-muted-foreground tabular-nums">
              {memorySummary?.exists
                ? `${MEMORY_FILENAME} · ${gt`${{ count: memorySummary.lineCount }} lines`}`
                : MEMORY_FILENAME}
            </span>
          </button>
        </div>
      )}

      {canInspectIdentityFiles && (
        <section aria-label={pcopy.identityFilesTitle} className="flex flex-col gap-1.5">
          <h3 className="text-xs font-medium text-muted-foreground">{pcopy.identityFilesTitle}</h3>
          {loading && files.length === 0 ? (
            <p role="status" className="py-2 text-xs text-muted-foreground">
              {gt`Loading…`}
            </p>
          ) : (
            <ul className="m-0 flex list-none flex-col divide-y divide-border/60 rounded-2xl border border-border/75 bg-muted/15 p-1">
              {secondaryFiles.map((file) => (
                <li key={file.fileName}>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void openIdentityFile(file.fileName)}
                    className="flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-start outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <FileTextIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-foreground">
                        {file.fileName}
                      </span>
                      <span className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground tabular-nums">
                        <span>
                          {file.exists
                            ? gt`${{ count: file.lineCount }} lines`
                            : gt`Not created yet`}
                        </span>
                        {file.updatedAt && (
                          <TimelineRowTimestamp
                            alwaysVisible
                            className="me-0"
                            createdAt={file.updatedAt}
                            timestampFormat={timestampFormat}
                          />
                        )}
                      </span>
                    </span>
                    <ChevronRightIcon
                      aria-hidden
                      className="size-4 shrink-0 text-muted-foreground"
                    />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      <div className="flex min-w-0 flex-col divide-y divide-border rounded-2xl border border-border/70 px-1">
        <button
          type="button"
          className="flex min-h-14 w-full min-w-0 cursor-pointer items-center gap-3 rounded-xl px-2 py-2.5 text-start outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          onClick={onEditIdentity}
        >
          <PencilIcon aria-hidden className="size-4.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-medium text-foreground">{identityLabel}</span>
            <span dir="auto" className="mt-0.5 block truncate text-xs text-muted-foreground">
              {sideChatTitle ?? (session.workspace.preferences.trim() || displayName)}
            </span>
          </span>
          <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        </button>

        {session.journalSupported === true && onOpenPreferences && (
          <button
            type="button"
            className="flex min-h-14 w-full min-w-0 cursor-pointer items-center gap-3 rounded-xl px-2 py-2.5 text-start outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={() => {
              onCloseDialog();
              onOpenPreferences();
            }}
          >
            <SlidersHorizontalIcon
              aria-hidden
              className="size-4.5 shrink-0 text-muted-foreground"
            />
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium text-foreground">{tcopy.preferences}</span>
              <span className="mt-0.5 line-clamp-2 block text-xs text-muted-foreground">
                {jcopy.quietHint}
              </span>
            </span>
            <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          </button>
        )}

        {session.journalSupported === true && onOpenMemory && (
          <button
            type="button"
            className="flex min-h-14 w-full min-w-0 cursor-pointer items-center gap-3 rounded-xl px-2 py-2.5 text-start outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={() => {
              onCloseDialog();
              onOpenMemory();
            }}
          >
            <NotebookTextIcon aria-hidden className="size-4.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium text-foreground">{tcopy.memory}</span>
              <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                {jcopy.notes} · {jcopy.shared}
              </span>
            </span>
            <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          </button>
        )}
      </div>

      {canInspectIdentityFiles && editing && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !busy) setEditing(null);
          }}
        >
          <DialogPopup className="sm:max-w-2xl">
            <DialogHeader>
              <div className="flex flex-wrap items-center gap-2">
                <DialogTitle>{editing.file.fileName}</DialogTitle>
                {(editing.file.fileName === "SOUL.md" || editing.file.fileName === "MEMORY.md") && (
                  <Badge size="sm" variant={editing.file.fileName === "SOUL.md" ? "error" : "info"}>
                    {pcopy.accessWithCare}
                  </Badge>
                )}
              </div>
              <DialogDescription>
                {editing.file.fileName === "SOUL.md"
                  ? pcopy.identitySoulDesc
                  : editing.file.fileName === "MEMORY.md"
                    ? pcopy.identityMemoryDesc
                    : pcopy.identityFilesTitle}
              </DialogDescription>
            </DialogHeader>
            <DialogPanel>
              {(editing.file.truncated || editing.file.readOnly) && (
                <div
                  role={editing.conflict ? "alert" : "status"}
                  className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/35 bg-warning/8 px-3 py-2 text-xs text-warning-foreground"
                >
                  <span className="min-w-0 flex-1">
                    {editing.file.truncated
                      ? pcopy.identityTruncatedReadOnly
                      : pcopy.identityFilteredReadOnly}
                  </span>
                  {editing.conflict && (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      onClick={() => {
                        if (editing.needsServerReload) {
                          void openIdentityFile(editing.file.fileName);
                          return;
                        }
                        const reloadClaimIds = snapshotClaimStateIds(liveMemorySnapshot);
                        setEditing({
                          file: editing.file,
                          draft: editing.file.content,
                          initialContent: editing.file.content,
                          bindingId: liveMemorySnapshot?.bindingId ?? editing.bindingId,
                          exclusionCount:
                            liveMemorySnapshot?.exclusionCount ?? editing.exclusionCount,
                          baselineSnapRevision:
                            liveMemorySnapshot?.revision ?? editing.baselineSnapRevision,
                          baselineSnapContent: liveMemorySnapshot?.content ?? null,
                          baselineSnapReadOnly: liveMemorySnapshot?.contentReadOnly === true,
                          baselineSnapTruncated: liveMemorySnapshot?.contentTruncated === true,
                          baselineActiveClaimIds: reloadClaimIds.activeIds,
                          baselineExpiredClaimIds: reloadClaimIds.expiredIds,
                          conflict: false,
                        });
                      }}
                    >
                      {copy.reload}
                    </Button>
                  )}
                </div>
              )}
              {editing.conflict && !editing.file.truncated && !editing.file.readOnly && (
                <div
                  role="alert"
                  className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/35 bg-warning/8 px-3 py-2 text-xs text-warning-foreground"
                >
                  <span className="min-w-0 flex-1">{pcopy.identityConflictWarning}</span>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={() => {
                      if (editing.needsServerReload) {
                        void openIdentityFile(editing.file.fileName);
                        return;
                      }
                      const reloadClaimIds = snapshotClaimStateIds(liveMemorySnapshot);
                      setEditing({
                        file: editing.file,
                        draft: editing.file.content,
                        initialContent: editing.file.content,
                        bindingId: liveMemorySnapshot?.bindingId ?? editing.bindingId,
                        exclusionCount:
                          liveMemorySnapshot?.exclusionCount ?? editing.exclusionCount,
                        baselineSnapRevision:
                          liveMemorySnapshot?.revision ?? editing.baselineSnapRevision,
                        baselineSnapContent: liveMemorySnapshot?.content ?? null,
                        baselineSnapReadOnly: liveMemorySnapshot?.contentReadOnly === true,
                        baselineSnapTruncated: liveMemorySnapshot?.contentTruncated === true,
                        baselineActiveClaimIds: reloadClaimIds.activeIds,
                        baselineExpiredClaimIds: reloadClaimIds.expiredIds,
                        conflict: false,
                      });
                    }}
                  >
                    {copy.reload}
                  </Button>
                </div>
              )}
              <Textarea
                rows={14}
                maxLength={PAVRA_IDENTITY_FILE_MAX_CHARS}
                value={editing.draft}
                readOnly={editing.file.truncated === true || editing.file.readOnly === true}
                disabled={busy}
                aria-label={editing.file.fileName}
                onChange={(event) => {
                  if (editing.file.truncated || editing.file.readOnly) return;
                  setEditing({ ...editing, draft: event.target.value });
                }}
              />
              <div className="mt-1.5 flex justify-end text-xs text-muted-foreground tabular-nums">
                {editing.draft.length} / {PAVRA_IDENTITY_FILE_MAX_CHARS}
              </div>
            </DialogPanel>
            <DialogFooter>
              <Button variant="outline" disabled={busy} onClick={() => setEditing(null)}>
                {editing.file.truncated || editing.file.readOnly ? copy.close : copy.cancel}
              </Button>
              {!editing.file.truncated && !editing.file.readOnly && (
                <Button disabled={busy || editing.conflict} onClick={() => void saveIdentityFile()}>
                  {copy.save}
                </Button>
              )}
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      )}
    </div>
  );
}
