import { useAtomValue } from "@effect/atom-react";
import type { AssistantSession } from "@t3tools/client-runtime/pavra/workspace";
import type { PavraLibraryFileEntry, PavraMemorySnapshot } from "@t3tools/contracts/pavraMemory";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import * as Option from "effect/Option";
import { useGT, useMessages } from "gt-react";
import {
  ArrowLeftIcon,
  ChevronRightIcon,
  FilePlus2Icon,
  FileTextIcon,
  FolderIcon,
  FolderPlusIcon,
  PencilIcon,
  RefreshCwIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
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
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { projectEnvironment } from "~/state/projects";
import { environmentSession } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function joinLibraryPath(dir: string, name: string): string {
  const cleanName = name.trim().replace(/^\/+|\/+$/gu, "");
  return dir ? `${dir}/${cleanName}` : cleanName;
}

function parentLibraryDir(dir: string): string {
  const idx = dir.lastIndexOf("/");
  return idx === -1 ? "" : dir.slice(0, idx);
}

const STANDING_RESERVED_LIBRARY_LOWER = new Set<string>([
  "memory.md",
  "soul.md",
  "user.md",
  "identity.md",
  "agents.md",
  "proactive_preferences.md",
  "heartbeat.md",
]);

function isReservedStandingLibraryPath(path: string): boolean {
  const first = path.trim().replace(/^\/+/u, "").split("/")[0]?.toLowerCase() ?? "";
  return STANDING_RESERVED_LIBRARY_LOWER.has(first);
}

const EXPLICIT_CLAIM_REF_RE = /\bclaim:[0-9a-f-]{36}\b/iu;

function isClaimFilteredLibraryPath(path: string): boolean {
  const clean = path.trim().replace(/^\/+/u, "").toLowerCase();
  return (
    clean === "memory.md" ||
    clean === "alignment_synthesis.md" ||
    clean.startsWith("memory/") ||
    clean.startsWith("dreams/")
  );
}

function isClaimFilteredLibraryFile(path: string, content: string): boolean {
  return isClaimFilteredLibraryPath(path) || EXPLICIT_CLAIM_REF_RE.test(content);
}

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

interface OpenedLibraryFile {
  readonly path: string;
  readonly content: string;
  readonly draft: string;
  readonly revision: string;
  readonly sizeBytes: number;
  readonly readOnly: boolean;
  readonly binary?: boolean;
  readonly truncated: boolean;
  readonly editing: boolean;
  readonly conflict: boolean;
  readonly bindingId: string | null;
  readonly exclusionCount: number | null;
  readonly baselineSnapContent: string | null;
  readonly baselineSnapReadOnly: boolean;
  readonly baselineActiveClaimIds: readonly string[];
  readonly baselineExpiredClaimIds: readonly string[];
}

export interface LibraryRevealTarget {
  readonly path: string;
  readonly kind?: "file" | "directory";
  readonly readOnly?: boolean;
  readonly token: number;
}

export function AssistantLibraryBrowser({
  session,
  timestampFormat,
  revealTarget = null,
  onRevealConsumed,
}: {
  readonly session: AssistantSession;
  readonly timestampFormat: TimestampFormat;
  readonly revealTarget?: LibraryRevealTarget | null | undefined;
  readonly onRevealConsumed?: ((token: number) => void) | undefined;
}) {
  const allowed = useAtomValue(
    projectEnvironment.pavraMemoryCommand.permissionAtom(session.threadRef.environmentId),
  );
  const isMainChat = session.threadRef.threadId === session.workspace.mainThreadId;
  if (!allowed || !isMainChat || !session.museSupported || !session.memorySupported) {
    return null;
  }
  return (
    <AuthorizedLibraryBrowser
      session={session}
      timestampFormat={timestampFormat}
      revealTarget={revealTarget}
      onRevealConsumed={onRevealConsumed}
    />
  );
}

function AuthorizedLibraryBrowser({
  session,
  timestampFormat,
  revealTarget = null,
  onRevealConsumed,
}: {
  readonly session: AssistantSession;
  readonly timestampFormat: TimestampFormat;
  readonly revealTarget?: LibraryRevealTarget | null | undefined;
  readonly onRevealConsumed?: ((token: number) => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const pcopy = pavraProactiveCopy(m);
  const runCommand = useAtomCommand(projectEnvironment.pavraMemoryCommand, {
    reportFailure: false,
  });
  const transportProgress = useAtomValue(
    environmentSession.transportSessionAtom(session.threadRef.environmentId),
  );
  const transportDisconnected =
    transportProgress._tag === "Failure" ||
    (transportProgress._tag === "Success" && Option.isNone(transportProgress.value));
  const memoryProgress = useAtomValue(projectEnvironment.pavraMemoryAtom(session.threadRef));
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
  const previewLive = !transportDisconnected && !memoryLostAfterConnect;

  const [dir, setDir] = useState(() => {
    const clean = revealTarget?.path.trim().replace(/^\/+|\/+$/gu, "") ?? "";
    if (!clean) return "";
    return revealTarget?.kind === "directory" ? clean : parentLibraryDir(clean);
  });
  const [searchQuery, setSearchQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [loadState, setLoadState] = useState<{
    readonly key: string;
    readonly entries: readonly PavraLibraryFileEntry[];
    readonly total: number;
    readonly truncated: boolean;
    readonly failed: boolean;
  }>({ key: "", entries: [], total: 0, truncated: false, failed: false });

  const [openedFile, setOpenedFile] = useState<OpenedLibraryFile | null>(null);
  if (openedFile !== null) {
    if (!previewLive) {
      setOpenedFile(null);
    } else if (liveMemorySnapshot !== null) {
      const isMemoryFile =
        openedFile.path.trim().replace(/^\/+/u, "").toLowerCase() === "memory.md";
      const isClaimFiltered =
        isClaimFilteredLibraryFile(openedFile.path, openedFile.content) ||
        openedFile.truncated === true ||
        (openedFile.editing && EXPLICIT_CLAIM_REF_RE.test(openedFile.draft));
      const snapClaimIds = snapshotClaimStateIds(liveMemorySnapshot);
      if (openedFile.bindingId === null) {
        const sameRevDiverged =
          isMemoryFile &&
          liveMemorySnapshot.revision === openedFile.revision &&
          ((liveMemorySnapshot.contentReadOnly === true && !openedFile.readOnly) ||
            (liveMemorySnapshot.contentReadOnly === true &&
              liveMemorySnapshot.content !== openedFile.content) ||
            (liveMemorySnapshot.content !== openedFile.content &&
              !(liveMemorySnapshot.contentTruncated === true && openedFile.readOnly)));
        const memoryDiverged =
          isMemoryFile &&
          (sameRevDiverged ||
            (liveMemorySnapshot.revision !== openedFile.revision &&
              (liveMemorySnapshot.exclusionCount > 0 ||
                liveMemorySnapshot.contentReadOnly === true ||
                snapClaimIds.expiredIds.length > 0)));
        const claimFilteredNeedsRevalidation =
          isClaimFiltered &&
          !isMemoryFile &&
          (liveMemorySnapshot.exclusionCount > 0 ||
            liveMemorySnapshot.contentReadOnly === true ||
            snapClaimIds.expiredIds.length > 0);
        const otherNeedsRevalidation = !isMemoryFile && liveMemorySnapshot.exclusionCount > 0;
        if (memoryDiverged || claimFilteredNeedsRevalidation || otherNeedsRevalidation) {
          if (!openedFile.editing || openedFile.draft === openedFile.content) {
            setOpenedFile(null);
          } else {
            setOpenedFile({
              ...openedFile,
              bindingId: liveMemorySnapshot.bindingId,
              exclusionCount: liveMemorySnapshot.exclusionCount,
              baselineSnapContent: liveMemorySnapshot.content,
              baselineSnapReadOnly: liveMemorySnapshot.contentReadOnly === true,
              baselineActiveClaimIds: snapClaimIds.activeIds,
              baselineExpiredClaimIds: snapClaimIds.expiredIds,
              conflict: true,
            });
          }
        } else {
          setOpenedFile({
            ...openedFile,
            bindingId: liveMemorySnapshot.bindingId,
            exclusionCount: liveMemorySnapshot.exclusionCount,
            baselineSnapContent: liveMemorySnapshot.content,
            baselineSnapReadOnly: liveMemorySnapshot.contentReadOnly === true,
            baselineActiveClaimIds: snapClaimIds.activeIds,
            baselineExpiredClaimIds: snapClaimIds.expiredIds,
          });
        }
      } else if (liveMemorySnapshot.bindingId !== openedFile.bindingId) {
        setOpenedFile(null);
      } else if (
        openedFile.exclusionCount !== null &&
        liveMemorySnapshot.exclusionCount !== openedFile.exclusionCount
      ) {
        if (!openedFile.editing || openedFile.draft === openedFile.content) {
          setOpenedFile(null);
        } else {
          setOpenedFile({
            ...openedFile,
            exclusionCount: liveMemorySnapshot.exclusionCount,
            baselineSnapContent: liveMemorySnapshot.content,
            baselineSnapReadOnly: liveMemorySnapshot.contentReadOnly === true,
            baselineActiveClaimIds: snapClaimIds.activeIds,
            baselineExpiredClaimIds: snapClaimIds.expiredIds,
            conflict: true,
          });
        }
      } else if (
        isClaimFiltered &&
        (hasClaimExpiryDelta(
          openedFile.baselineActiveClaimIds,
          openedFile.baselineExpiredClaimIds,
          liveMemorySnapshot,
        ) ||
          (liveMemorySnapshot.contentReadOnly === true &&
            (!openedFile.baselineSnapReadOnly ||
              liveMemorySnapshot.content !== openedFile.baselineSnapContent)))
      ) {
        if (
          isMemoryFile &&
          liveMemorySnapshot.revision === openedFile.revision &&
          liveMemorySnapshot.content === openedFile.content &&
          openedFile.readOnly &&
          !hasClaimExpiryDelta(
            openedFile.baselineActiveClaimIds,
            openedFile.baselineExpiredClaimIds,
            liveMemorySnapshot,
          )
        ) {
          setOpenedFile({
            ...openedFile,
            baselineSnapContent: liveMemorySnapshot.content,
            baselineSnapReadOnly: liveMemorySnapshot.contentReadOnly === true,
            baselineActiveClaimIds: snapClaimIds.activeIds,
            baselineExpiredClaimIds: snapClaimIds.expiredIds,
          });
        } else if (!openedFile.editing || openedFile.draft === openedFile.content) {
          setOpenedFile(null);
        } else {
          setOpenedFile({
            ...openedFile,
            baselineSnapContent: liveMemorySnapshot.content,
            baselineSnapReadOnly: liveMemorySnapshot.contentReadOnly === true,
            baselineActiveClaimIds: snapClaimIds.activeIds,
            baselineExpiredClaimIds: snapClaimIds.expiredIds,
            conflict: true,
          });
        }
      }
    }
  }
  const [creatingKind, setCreatingKind] = useState<"file" | "folder" | null>(null);
  const [createName, setCreateName] = useState("");
  const [createConflict, setCreateConflict] = useState<string | null>(null);
  const [renamingEntry, setRenamingEntry] = useState<PavraLibraryFileEntry | null>(null);
  const [renameTarget, setRenameTarget] = useState("");
  const [deletingEntry, setDeletingEntry] = useState<PavraLibraryFileEntry | null>(null);

  const requestSeqRef = useRef(0);
  const openFileSeqRef = useRef(0);
  const privacyGenRef = useRef(0);
  const previewLiveRef = useRef(previewLive);
  const liveMemorySnapshotRef = useRef(liveMemorySnapshot);
  const lastLiveBindingIdRef = useRef<string | null>(liveMemorySnapshot?.bindingId ?? null);
  const lastLiveExclusionCountRef = useRef<number | null>(
    liveMemorySnapshot?.exclusionCount ?? null,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Invalidate delayed private library reads on disconnect, binding replacement, Forget, or unmount.
  useLayoutEffect(() => {
    previewLiveRef.current = previewLive;
    if (!previewLive) {
      privacyGenRef.current += 1;
    }
    return () => {
      previewLiveRef.current = false;
      privacyGenRef.current += 1;
    };
  }, [previewLive]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep latest memory snapshot readable across async Library reads and invalidate on binding replacement or Forget.
  useLayoutEffect(() => {
    liveMemorySnapshotRef.current = liveMemorySnapshot;
    const nextBindingId = liveMemorySnapshot?.bindingId ?? null;
    const nextExclusionCount = liveMemorySnapshot?.exclusionCount ?? null;
    if (
      (lastLiveBindingIdRef.current !== null &&
        nextBindingId !== null &&
        lastLiveBindingIdRef.current !== nextBindingId) ||
      (lastLiveExclusionCountRef.current !== null &&
        nextExclusionCount !== null &&
        lastLiveExclusionCountRef.current !== nextExclusionCount)
    ) {
      privacyGenRef.current += 1;
    }
    if (nextBindingId !== null) {
      lastLiveBindingIdRef.current = nextBindingId;
    }
    if (nextExclusionCount !== null) {
      lastLiveExclusionCountRef.current = nextExclusionCount;
    }
  }, [liveMemorySnapshot]);
  const handledRevealTokenRef = useRef(0);
  const trimmedSearch = searchQuery.trim().slice(0, 160);
  const fetchKey = `${session.threadRef.environmentId}:${session.threadRef.threadId}:${dir}:${trimmedSearch}:${reloadTick}`;
  const loading = loadState.key !== fetchKey;
  const loadFailed = !loading && loadState.failed;
  const entries = loadState.entries;

  const fetchDirectory = useEffectEvent(
    (key: string, currentDir: string, query: string, seq: number) => {
      void runCommand({
        environmentId: session.threadRef.environmentId,
        input: {
          action: "listLibraryFiles",
          threadId: session.threadRef.threadId,
          ...(currentDir ? { subpath: currentDir } : {}),
          ...(query ? { query } : {}),
          limit: 200,
        },
      }).then((outcome) => {
        if (requestSeqRef.current !== seq) return;
        if (outcome._tag === "Success") {
          const value = outcome.value;
          if (value.kind === "libraryFiles") {
            setLoadState({
              key,
              entries: value.entries,
              total: value.total,
              truncated: value.truncated,
              failed: false,
            });
            return;
          }
        }
        setLoadState((prev) => ({
          key,
          entries: prev.entries,
          total: prev.total,
          truncated: prev.truncated,
          failed: true,
        }));
      });
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fetch directory contents when navigating directories, searching, or refreshing.
  useEffect(() => {
    const seq = ++requestSeqRef.current;
    fetchDirectory(fetchKey, dir, trimmedSearch, seq);
  }, [dir, fetchKey, trimmedSearch]);

  const revealFilePath = useEffectEvent((target: LibraryRevealTarget) => {
    const clean = target.path.trim().replace(/^\/+|\/+$/gu, "");
    if (!clean) return;
    setSearchQuery("");
    if (target.kind === "directory") {
      openFileSeqRef.current += 1;
      setOpenedFile(null);
      setDir(clean);
      return;
    }
    setDir(parentLibraryDir(clean));
    const runReveal = (revalidated: boolean) => {
      const seq = ++openFileSeqRef.current;
      const privGen = privacyGenRef.current;
      const openSnap = liveMemorySnapshotRef.current;
      const openBindingId = openSnap?.bindingId ?? null;
      const openExclusionCount = openSnap?.exclusionCount ?? null;
      const openSnapContent = openSnap?.content ?? null;
      const openSnapReadOnly = openSnap?.contentReadOnly === true;
      void runCommand({
        environmentId: session.threadRef.environmentId,
        input: {
          action: "readLibraryFile",
          threadId: session.threadRef.threadId,
          path: clean,
        },
      }).then((outcome) => {
        const currentSnap = liveMemorySnapshotRef.current;
        if (
          openFileSeqRef.current !== seq ||
          privacyGenRef.current !== privGen ||
          !previewLiveRef.current ||
          (openBindingId !== null &&
            currentSnap !== null &&
            currentSnap.bindingId !== openBindingId) ||
          (openExclusionCount !== null &&
            currentSnap !== null &&
            currentSnap.exclusionCount !== openExclusionCount)
        ) {
          return;
        }
        if (outcome._tag === "Success" && outcome.value.kind === "libraryFileContent") {
          const isMemoryFile =
            outcome.value.path.trim().replace(/^\/+/u, "").toLowerCase() === "memory.md";
          const isClaimFiltered =
            isClaimFilteredLibraryFile(outcome.value.path, outcome.value.content) ||
            outcome.value.truncated === true;
          const openClaimIds = snapshotClaimStateIds(openSnap);
          const claimExpiredInFlight =
            currentSnap !== null &&
            hasClaimExpiryDelta(openClaimIds.activeIds, openClaimIds.expiredIds, currentSnap);
          const snapChangedInFlight =
            currentSnap !== null &&
            (openSnap === null ||
              openSnap.revision !== currentSnap.revision ||
              openSnapContent !== currentSnap.content ||
              openSnapReadOnly !== (currentSnap.contentReadOnly === true) ||
              claimExpiredInFlight);
          if (
            !isMemoryFile &&
            currentSnap !== null &&
            ((openExclusionCount === null && currentSnap.exclusionCount > 0) ||
              (isClaimFiltered &&
                snapChangedInFlight &&
                (currentSnap.contentReadOnly === true ||
                  claimExpiredInFlight ||
                  (openSnap === null && currentSnap.claims.some((c) => c.status === "expired")))))
          ) {
            if (!revalidated) {
              runReveal(true);
            }
            return;
          }
          const effectiveReadOnly =
            target.readOnly === true ||
            outcome.value.readOnly === true ||
            isReservedStandingLibraryPath(outcome.value.path) ||
            outcome.value.truncated;
          if (isMemoryFile && currentSnap !== null) {
            const divergentInFlight =
              snapChangedInFlight &&
              (currentSnap.contentReadOnly === true ||
                currentSnap.exclusionCount > 0 ||
                claimExpiredInFlight) &&
              (currentSnap.revision !== outcome.value.revision ||
                currentSnap.content !== outcome.value.content ||
                claimExpiredInFlight);
            const isStaleMemoryRead =
              currentSnap.revision === outcome.value.revision
                ? (currentSnap.contentReadOnly === true && !effectiveReadOnly) || divergentInFlight
                : (openExclusionCount === null && currentSnap.exclusionCount > 0) ||
                  divergentInFlight;
            if (isStaleMemoryRead) {
              if (!revalidated && (divergentInFlight || openExclusionCount === null)) {
                runReveal(true);
              }
              return;
            }
          }
          const curClaimIds = snapshotClaimStateIds(currentSnap);
          setOpenedFile({
            path: outcome.value.path,
            content: outcome.value.content,
            draft: outcome.value.content,
            revision: outcome.value.revision,
            sizeBytes: outcome.value.sizeBytes,
            ...(outcome.value.binary !== undefined ? { binary: outcome.value.binary } : {}),
            readOnly: effectiveReadOnly,
            truncated: outcome.value.truncated,
            editing: false,
            conflict: false,
            bindingId: currentSnap?.bindingId ?? null,
            exclusionCount: currentSnap?.exclusionCount ?? null,
            baselineSnapContent: currentSnap?.content ?? null,
            baselineSnapReadOnly: currentSnap?.contentReadOnly === true,
            baselineActiveClaimIds: curClaimIds.activeIds,
            baselineExpiredClaimIds: curClaimIds.expiredIds,
          });
        } else if (target.kind === undefined) {
          setDir(clean);
        } else {
          toastManager.add({ type: "error", title: copy.loadError });
        }
      });
    };
    runReveal(false);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Navigate to and open a library path requested from Quick Search.
  useEffect(() => {
    if (!revealTarget || revealTarget.token === handledRevealTokenRef.current) return;
    handledRevealTokenRef.current = revealTarget.token;
    revealFilePath(revealTarget);
    onRevealConsumed?.(revealTarget.token);
  }, [onRevealConsumed, revealTarget]);

  const refresh = () => setReloadTick((n) => n + 1);

  const openEntry = async (entry: PavraLibraryFileEntry, revalidated = false) => {
    if ((!revalidated && busy) || !previewLiveRef.current) return;
    if (entry.kind === "directory") {
      openFileSeqRef.current += 1;
      setDir(entry.path);
      return;
    }
    const seq = ++openFileSeqRef.current;
    const privGen = privacyGenRef.current;
    const openSnap = liveMemorySnapshotRef.current;
    const openBindingId = openSnap?.bindingId ?? null;
    const openExclusionCount = openSnap?.exclusionCount ?? null;
    const openSnapContent = openSnap?.content ?? null;
    const openSnapReadOnly = openSnap?.contentReadOnly === true;
    if (!revalidated) setBusy(true);
    const outcome = await runCommand({
      environmentId: session.threadRef.environmentId,
      input: {
        action: "readLibraryFile",
        threadId: session.threadRef.threadId,
        path: entry.path,
      },
    });
    const currentSnap = liveMemorySnapshotRef.current;
    if (
      openFileSeqRef.current !== seq ||
      privacyGenRef.current !== privGen ||
      !previewLiveRef.current ||
      (openBindingId !== null && currentSnap !== null && currentSnap.bindingId !== openBindingId) ||
      (openExclusionCount !== null &&
        currentSnap !== null &&
        currentSnap.exclusionCount !== openExclusionCount)
    ) {
      if (!revalidated) setBusy(false);
      return;
    }
    if (outcome._tag === "Success" && outcome.value.kind === "libraryFileContent") {
      const isMemoryFile =
        outcome.value.path.trim().replace(/^\/+/u, "").toLowerCase() === "memory.md";
      const isClaimFiltered =
        isClaimFilteredLibraryFile(outcome.value.path, outcome.value.content) ||
        outcome.value.truncated === true;
      const openClaimIds = snapshotClaimStateIds(openSnap);
      const claimExpiredInFlight =
        currentSnap !== null &&
        hasClaimExpiryDelta(openClaimIds.activeIds, openClaimIds.expiredIds, currentSnap);
      const snapChangedInFlight =
        currentSnap !== null &&
        (openSnap === null ||
          openSnap.revision !== currentSnap.revision ||
          openSnapContent !== currentSnap.content ||
          openSnapReadOnly !== (currentSnap.contentReadOnly === true) ||
          claimExpiredInFlight);
      if (
        !isMemoryFile &&
        currentSnap !== null &&
        ((openExclusionCount === null && currentSnap.exclusionCount > 0) ||
          (isClaimFiltered &&
            snapChangedInFlight &&
            (currentSnap.contentReadOnly === true ||
              claimExpiredInFlight ||
              (openSnap === null && currentSnap.claims.some((c) => c.status === "expired")))))
      ) {
        if (!revalidated) {
          await openEntry(entry, true);
          setBusy(false);
        }
        return;
      }
      const effectiveReadOnly =
        entry.readOnly === true ||
        outcome.value.readOnly === true ||
        isReservedStandingLibraryPath(outcome.value.path) ||
        outcome.value.truncated;
      if (isMemoryFile && currentSnap !== null) {
        const divergentInFlight =
          snapChangedInFlight &&
          (currentSnap.contentReadOnly === true ||
            currentSnap.exclusionCount > 0 ||
            claimExpiredInFlight) &&
          (currentSnap.revision !== outcome.value.revision ||
            currentSnap.content !== outcome.value.content ||
            claimExpiredInFlight);
        const isStaleMemoryRead =
          currentSnap.revision === outcome.value.revision
            ? (currentSnap.contentReadOnly === true && !effectiveReadOnly) || divergentInFlight
            : (openExclusionCount === null && currentSnap.exclusionCount > 0) || divergentInFlight;
        if (isStaleMemoryRead) {
          if (!revalidated && (divergentInFlight || openExclusionCount === null)) {
            await openEntry(entry, true);
            setBusy(false);
            return;
          }
          if (!revalidated) setBusy(false);
          return;
        }
      }
      if (!revalidated) setBusy(false);
      const curClaimIds = snapshotClaimStateIds(currentSnap);
      setOpenedFile({
        path: outcome.value.path,
        content: outcome.value.content,
        draft: outcome.value.content,
        revision: outcome.value.revision,
        sizeBytes: outcome.value.sizeBytes,
        ...(outcome.value.binary !== undefined ? { binary: outcome.value.binary } : {}),
        readOnly: effectiveReadOnly,
        truncated: outcome.value.truncated,
        editing: false,
        conflict: false,
        bindingId: currentSnap?.bindingId ?? null,
        exclusionCount: currentSnap?.exclusionCount ?? null,
        baselineSnapContent: currentSnap?.content ?? null,
        baselineSnapReadOnly: currentSnap?.contentReadOnly === true,
        baselineActiveClaimIds: curClaimIds.activeIds,
        baselineExpiredClaimIds: curClaimIds.expiredIds,
      });
    } else {
      if (!revalidated) setBusy(false);
      toastManager.add({ type: "error", title: copy.loadError });
    }
  };

  const handleSaveOpenedFile = async () => {
    if (!openedFile || busy || openedFile.readOnly || !previewLiveRef.current) return;
    const saveSeq = openFileSeqRef.current;
    const privGen = privacyGenRef.current;
    const saveBindingId = openedFile.bindingId ?? liveMemorySnapshotRef.current?.bindingId ?? null;
    const saveExclusionCount =
      openedFile.exclusionCount ?? liveMemorySnapshotRef.current?.exclusionCount ?? null;
    setBusy(true);
    const outcome = await runCommand({
      environmentId: session.threadRef.environmentId,
      input: {
        action: "writeLibraryFile",
        threadId: session.threadRef.threadId,
        path: openedFile.path,
        baseRevision: openedFile.revision,
        content: openedFile.draft,
      },
    });
    setBusy(false);
    if (openFileSeqRef.current !== saveSeq) {
      refresh();
      return;
    }
    const liveSnap = liveMemorySnapshotRef.current;
    const bindingReplaced =
      saveBindingId !== null && liveSnap !== null && liveSnap.bindingId !== saveBindingId;
    if (!previewLiveRef.current || bindingReplaced) {
      setOpenedFile(null);
      return;
    }
    const hydratedWithExclusions =
      saveExclusionCount === null && liveSnap !== null && liveSnap.exclusionCount > 0;
    const exclusionsChanged =
      saveExclusionCount !== null &&
      liveSnap !== null &&
      liveSnap.exclusionCount !== saveExclusionCount;
    if (privacyGenRef.current !== privGen) {
      return;
    }
    if (outcome._tag === "Success" && outcome.value.kind === "libraryFileSaved") {
      if (outcome.value.conflict) {
        setOpenedFile((prev) => (prev ? { ...prev, conflict: true } : null));
        return;
      }
      if (hydratedWithExclusions || exclusionsChanged) {
        return;
      }
      // Always re-read saved Library files from the server using the same in-flight expiry and
      // exclusion revalidation checks as open/reload so server-stripped excluded lines, secrets,
      // or expired claim lines never appear as saved in the viewer!
      const runPostSaveReread = async (revalidated: boolean): Promise<void> => {
        const rereadSeq = ++openFileSeqRef.current;
        const rereadOpenSnap = liveMemorySnapshotRef.current;
        const rereadOpenExcl = rereadOpenSnap?.exclusionCount ?? null;
        const rereadOpenClaimIds = snapshotClaimStateIds(rereadOpenSnap);
        if (!revalidated) setBusy(true);
        const reread = await runCommand({
          environmentId: session.threadRef.environmentId,
          input: {
            action: "readLibraryFile",
            threadId: session.threadRef.threadId,
            path: openedFile.path,
          },
        });
        const afterSnap = liveMemorySnapshotRef.current;
        if (openFileSeqRef.current !== rereadSeq) {
          if (!revalidated) setBusy(false);
          return;
        }
        if (
          !previewLiveRef.current ||
          privacyGenRef.current !== privGen ||
          (saveBindingId !== null && afterSnap !== null && afterSnap.bindingId !== saveBindingId) ||
          (rereadOpenExcl !== null &&
            afterSnap !== null &&
            afterSnap.exclusionCount !== rereadOpenExcl)
        ) {
          if (!revalidated) setBusy(false);
          setOpenedFile(null);
          return;
        }
        if (reread._tag === "Success" && reread.value.kind === "libraryFileContent") {
          const claimExpiredDuringReread =
            afterSnap !== null &&
            hasClaimExpiryDelta(
              rereadOpenClaimIds.activeIds,
              rereadOpenClaimIds.expiredIds,
              afterSnap,
            );
          const hydratedFilteredDuringReread =
            afterSnap !== null &&
            ((rereadOpenExcl === null && afterSnap.exclusionCount > 0) ||
              claimExpiredDuringReread ||
              (rereadOpenSnap === null &&
                (afterSnap.claims.some((c) => c.status === "expired") ||
                  (afterSnap.expiredMetaCount ?? 0) > 0 ||
                  afterSnap.contentReadOnly === true)));
          if (hydratedFilteredDuringReread) {
            if (!revalidated) {
              await runPostSaveReread(true);
              setBusy(false);
              return;
            }
            setOpenedFile(null);
            return;
          }
          if (!revalidated) setBusy(false);
          const curClaimIds = snapshotClaimStateIds(afterSnap);
          const nextReadOnly =
            reread.value.readOnly === true ||
            isReservedStandingLibraryPath(reread.value.path) ||
            reread.value.truncated;
          setOpenedFile({
            ...openedFile,
            content: reread.value.content,
            draft: reread.value.content,
            revision: reread.value.revision,
            sizeBytes: reread.value.sizeBytes,
            ...(reread.value.binary !== undefined ? { binary: reread.value.binary } : {}),
            truncated: reread.value.truncated,
            readOnly: nextReadOnly,
            editing: false,
            conflict: false,
            bindingId: afterSnap?.bindingId ?? openedFile.bindingId,
            exclusionCount: afterSnap?.exclusionCount ?? openedFile.exclusionCount,
            baselineSnapContent: afterSnap?.content ?? null,
            baselineSnapReadOnly: afterSnap?.contentReadOnly === true,
            baselineActiveClaimIds: curClaimIds.activeIds,
            baselineExpiredClaimIds: curClaimIds.expiredIds,
          });
        } else {
          if (!revalidated) setBusy(false);
          setOpenedFile(null);
        }
      };
      await runPostSaveReread(false);
      toastManager.add({ type: "success", title: gt`Saved file` });
      refresh();
      return;
    } else {
      if (hydratedWithExclusions || exclusionsChanged) {
        return;
      }
      toastManager.add({ type: "error", title: copy.saveError });
    }
  };

  const handleReloadOpenedFile = async (revalidated = false) => {
    if (!openedFile || (!revalidated && busy) || !previewLiveRef.current) return;
    const seq = ++openFileSeqRef.current;
    const privGen = privacyGenRef.current;
    const openSnap = liveMemorySnapshotRef.current;
    const openBindingId = openSnap?.bindingId ?? null;
    const openExclusionCount = openSnap?.exclusionCount ?? null;
    const openSnapContent = openSnap?.content ?? null;
    const openSnapReadOnly = openSnap?.contentReadOnly === true;
    if (!revalidated) setBusy(true);
    const outcome = await runCommand({
      environmentId: session.threadRef.environmentId,
      input: {
        action: "readLibraryFile",
        threadId: session.threadRef.threadId,
        path: openedFile.path,
      },
    });
    const currentSnap = liveMemorySnapshotRef.current;
    if (
      openFileSeqRef.current !== seq ||
      privacyGenRef.current !== privGen ||
      !previewLiveRef.current ||
      (openBindingId !== null && currentSnap !== null && currentSnap.bindingId !== openBindingId) ||
      (openExclusionCount !== null &&
        currentSnap !== null &&
        currentSnap.exclusionCount !== openExclusionCount)
    ) {
      if (!revalidated) setBusy(false);
      return;
    }
    if (outcome._tag === "Success" && outcome.value.kind === "libraryFileContent") {
      const isMemoryFile =
        outcome.value.path.trim().replace(/^\/+/u, "").toLowerCase() === "memory.md";
      const isClaimFiltered =
        isClaimFilteredLibraryFile(outcome.value.path, outcome.value.content) ||
        outcome.value.truncated === true;
      const openClaimIds = snapshotClaimStateIds(openSnap);
      const claimExpiredInFlight =
        currentSnap !== null &&
        hasClaimExpiryDelta(openClaimIds.activeIds, openClaimIds.expiredIds, currentSnap);
      const snapChangedInFlight =
        currentSnap !== null &&
        (openSnap === null ||
          openSnap.revision !== currentSnap.revision ||
          openSnapContent !== currentSnap.content ||
          openSnapReadOnly !== (currentSnap.contentReadOnly === true) ||
          claimExpiredInFlight);
      if (
        !isMemoryFile &&
        currentSnap !== null &&
        ((openExclusionCount === null && currentSnap.exclusionCount > 0) ||
          (isClaimFiltered &&
            snapChangedInFlight &&
            (currentSnap.contentReadOnly === true ||
              claimExpiredInFlight ||
              (openSnap === null && currentSnap.claims.some((c) => c.status === "expired")))))
      ) {
        if (!revalidated) {
          await handleReloadOpenedFile(true);
          setBusy(false);
        }
        return;
      }
      const nextReadOnly =
        openedFile.readOnly ||
        outcome.value.readOnly === true ||
        isReservedStandingLibraryPath(outcome.value.path) ||
        outcome.value.truncated;
      if (isMemoryFile && currentSnap !== null) {
        const divergentInFlight =
          snapChangedInFlight &&
          (currentSnap.contentReadOnly === true ||
            currentSnap.exclusionCount > 0 ||
            claimExpiredInFlight) &&
          (currentSnap.revision !== outcome.value.revision ||
            currentSnap.content !== outcome.value.content ||
            claimExpiredInFlight);
        const isStaleMemoryRead =
          currentSnap.revision === outcome.value.revision
            ? (currentSnap.contentReadOnly === true && !nextReadOnly) || divergentInFlight
            : (openExclusionCount === null && currentSnap.exclusionCount > 0) || divergentInFlight;
        if (isStaleMemoryRead) {
          if (!revalidated && (divergentInFlight || openExclusionCount === null)) {
            await handleReloadOpenedFile(true);
            setBusy(false);
            return;
          }
          if (!revalidated) setBusy(false);
          return;
        }
      }
      if (!revalidated) setBusy(false);
      const curClaimIds = snapshotClaimStateIds(currentSnap);
      setOpenedFile({
        ...openedFile,
        content: outcome.value.content,
        draft: outcome.value.content,
        revision: outcome.value.revision,
        sizeBytes: outcome.value.sizeBytes,
        ...(outcome.value.binary !== undefined ? { binary: outcome.value.binary } : {}),
        truncated: outcome.value.truncated,
        readOnly: nextReadOnly,
        editing: nextReadOnly ? false : openedFile.editing,
        conflict: false,
        bindingId: currentSnap?.bindingId ?? openedFile.bindingId,
        exclusionCount: currentSnap?.exclusionCount ?? openedFile.exclusionCount,
        baselineSnapContent: currentSnap?.content ?? null,
        baselineSnapReadOnly: currentSnap?.contentReadOnly === true,
        baselineActiveClaimIds: curClaimIds.activeIds,
        baselineExpiredClaimIds: curClaimIds.expiredIds,
      });
    } else {
      if (!revalidated) setBusy(false);
      toastManager.add({ type: "error", title: copy.loadError });
    }
  };

  const handleCreate = async () => {
    const trimmed = createName.trim();
    if (!creatingKind || !trimmed || busy) return;
    const targetPath = joinLibraryPath(dir, trimmed);
    setBusy(true);
    setCreateConflict(null);
    const outcome = await runCommand({
      environmentId: session.threadRef.environmentId,
      input:
        creatingKind === "folder"
          ? {
              action: "mkdirLibrary",
              threadId: session.threadRef.threadId,
              path: targetPath,
            }
          : {
              action: "writeLibraryFile",
              threadId: session.threadRef.threadId,
              path: targetPath,
              createOnly: true,
              content: "",
            },
    });
    setBusy(false);
    if (outcome._tag === "Success") {
      if (outcome.value.kind === "libraryFileSaved" && outcome.value.conflict) {
        setCreateConflict(gt`A file already exists at this path. Choose a different name.`);
        return;
      }
      setCreatingKind(null);
      setCreateName("");
      setCreateConflict(null);
      refresh();
    } else {
      setCreateConflict(copy.saveError);
    }
  };

  const handleRename = async () => {
    if (!renamingEntry || !renameTarget.trim() || busy) return;
    const parent = parentLibraryDir(renamingEntry.path);
    const toPath = joinLibraryPath(parent, renameTarget);
    if (toPath === renamingEntry.path) {
      setRenamingEntry(null);
      return;
    }
    setBusy(true);
    const outcome = await runCommand({
      environmentId: session.threadRef.environmentId,
      input: {
        action: "renameLibraryFile",
        threadId: session.threadRef.threadId,
        fromPath: renamingEntry.path,
        toPath,
      },
    });
    setBusy(false);
    if (outcome._tag === "Success") {
      setRenamingEntry(null);
      setRenameTarget("");
      refresh();
    } else {
      toastManager.add({ type: "error", title: copy.saveError });
    }
  };

  const handleDelete = async () => {
    if (!deletingEntry || busy) return;
    setBusy(true);
    const outcome = await runCommand({
      environmentId: session.threadRef.environmentId,
      input: {
        action: "deleteLibraryFile",
        threadId: session.threadRef.threadId,
        path: deletingEntry.path,
      },
    });
    setBusy(false);
    if (outcome._tag === "Success") {
      setDeletingEntry(null);
      refresh();
    } else {
      toastManager.add({ type: "error", title: copy.saveError });
    }
  };

  const segments = dir ? dir.split("/") : [];

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-44 flex-1">
          <Input
            type="search"
            maxLength={160}
            value={searchQuery}
            placeholder={gt`Filter files…`}
            aria-label={gt`Filter files`}
            onChange={(event) => setSearchQuery(event.currentTarget.value)}
          />
        </div>
        {loadState.truncated && !loading && (
          <span className="text-xs text-muted-foreground">
            {gt`Showing ${entries.length} of ${loadState.total} files. Filter to find more.`}
          </span>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1 text-xs text-muted-foreground">
          {dir && (
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Up one folder`}
              onClick={() => {
                openFileSeqRef.current += 1;
                setDir(parentLibraryDir(dir));
              }}
            >
              <ArrowLeftIcon aria-hidden />
            </Button>
          )}
          <button
            type="button"
            className="cursor-pointer rounded px-1.5 py-0.5 font-medium text-foreground hover:bg-accent"
            onClick={() => {
              openFileSeqRef.current += 1;
              setDir("");
            }}
          >
            {pcopy.libraryAllFiles}
          </button>
          {segments.map((segment, index) => {
            const pathUpTo = segments.slice(0, index + 1).join("/");
            return (
              <span key={pathUpTo} className="inline-flex items-center gap-1">
                <ChevronRightIcon aria-hidden className="size-3" />
                <button
                  type="button"
                  className="cursor-pointer rounded px-1.5 py-0.5 hover:bg-accent hover:text-foreground"
                  onClick={() => {
                    openFileSeqRef.current += 1;
                    setDir(pathUpTo);
                  }}
                >
                  {segment}
                </button>
              </span>
            );
          })}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <Button
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={() => {
              setCreateName("");
              setCreatingKind("folder");
            }}
          >
            <FolderPlusIcon aria-hidden />
            {pcopy.newFolder}
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={() => {
              setCreateName("");
              setCreatingKind("file");
            }}
          >
            <FilePlus2Icon aria-hidden />
            {pcopy.newFile}
          </Button>
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={copy.reload}
            disabled={loading || busy}
            onClick={refresh}
          >
            <RefreshCwIcon aria-hidden />
          </Button>
        </div>
      </div>

      {loadFailed ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/80 bg-muted/25 px-3 py-2 text-xs"
        >
          <span>{copy.loadError}</span>
          <Button size="xs" variant="outline" onClick={refresh}>
            {copy.reload}
          </Button>
        </div>
      ) : loading ? (
        <p role="status" className="py-6 text-center text-xs text-muted-foreground">
          {gt`Loading…`}
        </p>
      ) : entries.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted-foreground">{copy.emptyFiles}</p>
      ) : (
        <ul className="m-0 flex list-none flex-col divide-y divide-border/70 p-0">
          {entries.map((entry) => (
            <li key={entry.path} className="flex items-center gap-1.5 py-1.5">
              <button
                type="button"
                disabled={busy}
                className="flex min-h-12 min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-xl px-2 py-1.5 text-start outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                onClick={() => void openEntry(entry)}
              >
                {entry.kind === "directory" ? (
                  <FolderIcon aria-hidden className="size-5 shrink-0 text-muted-foreground" />
                ) : (
                  <FileTextIcon aria-hidden className="size-5 shrink-0 text-muted-foreground" />
                )}
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span dir="auto" className="truncate text-sm font-medium text-foreground">
                      {entry.name}
                    </span>
                    {entry.readOnly && (
                      <Badge size="sm" variant="outline">
                        {gt`Read-only`}
                      </Badge>
                    )}
                  </span>
                  <span className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                    {entry.kind === "file" && (
                      <span className="tabular-nums">{formatFileSize(entry.sizeBytes)}</span>
                    )}
                    <TimelineRowTimestamp
                      alwaysVisible
                      className="me-0"
                      createdAt={entry.updatedAt}
                      timestampFormat={timestampFormat}
                    />
                  </span>
                </span>
                <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              </button>
              {!entry.readOnly && (
                <div className="flex shrink-0 items-center gap-0.5">
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    disabled={busy}
                    aria-label={`${pcopy.renameItem} · ${entry.name}`}
                    onClick={() => {
                      setRenamingEntry(entry);
                      setRenameTarget(entry.name);
                    }}
                  >
                    <PencilIcon aria-hidden />
                  </Button>
                  <Button
                    size="icon-xs"
                    variant="ghost-destructive"
                    disabled={busy}
                    aria-label={`${pcopy.deleteItem} · ${entry.name}`}
                    onClick={() => setDeletingEntry(entry)}
                  >
                    <Trash2Icon aria-hidden />
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {openedFile && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !busy) setOpenedFile(null);
          }}
        >
          <DialogPopup className="sm:max-w-2xl">
            <DialogHeader>
              <DialogTitle>
                <span className="block truncate">{openedFile.path}</span>
              </DialogTitle>
              {openedFile.truncated && (
                <DialogDescription>
                  {gt`File preview is truncated to the first 64 KB and opened read-only.`}
                </DialogDescription>
              )}
            </DialogHeader>
            <DialogPanel>
              {openedFile.conflict && (
                <div
                  role="alert"
                  className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-foreground"
                >
                  <span>{pcopy.identityConflictWarning}</span>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void handleReloadOpenedFile()}
                  >
                    {gt`Reload latest`}
                  </Button>
                </div>
              )}
              {openedFile.editing ? (
                <Textarea
                  rows={14}
                  value={openedFile.draft}
                  disabled={busy}
                  aria-label={openedFile.path}
                  onChange={(event) => setOpenedFile({ ...openedFile, draft: event.target.value })}
                />
              ) : (
                <pre className="max-h-96 overflow-auto rounded-xl bg-muted/40 p-3 text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere">
                  {openedFile.content ||
                    (openedFile.sizeBytes > 0 &&
                    (openedFile.binary === true ||
                      (openedFile.binary === undefined &&
                        openedFile.readOnly &&
                        !openedFile.truncated &&
                        !isReservedStandingLibraryPath(openedFile.path)))
                      ? pcopy.binaryPreviewUnavailable
                      : gt`(Empty file)`)}
                </pre>
              )}
            </DialogPanel>
            <DialogFooter>
              {openedFile.editing ? (
                <>
                  <Button
                    variant="outline"
                    disabled={busy}
                    onClick={() =>
                      openedFile.conflict
                        ? setOpenedFile(null)
                        : setOpenedFile({
                            ...openedFile,
                            draft: openedFile.content,
                            editing: false,
                            conflict: false,
                          })
                    }
                  >
                    {copy.cancel}
                  </Button>
                  <Button
                    disabled={busy || openedFile.conflict}
                    onClick={() => void handleSaveOpenedFile()}
                  >
                    {copy.save}
                  </Button>
                </>
              ) : (
                <>
                  <Button variant="outline" onClick={() => setOpenedFile(null)}>
                    {copy.close}
                  </Button>
                  {!openedFile.readOnly && (
                    <Button onClick={() => setOpenedFile({ ...openedFile, editing: true })}>
                      <PencilIcon aria-hidden />
                      {pcopy.spaceEdit}
                    </Button>
                  )}
                </>
              )}
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      )}

      {creatingKind && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !busy) {
              setCreatingKind(null);
              setCreateConflict(null);
            }
          }}
        >
          <DialogPopup className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>
                {creatingKind === "folder" ? pcopy.newFolder : pcopy.newFile}
              </DialogTitle>
            </DialogHeader>
            <DialogPanel>
              <Input
                autoFocus
                placeholder={creatingKind === "folder" ? "notes" : "notes.md"}
                aria-label={copy.name}
                value={createName}
                disabled={busy}
                onChange={(event) => {
                  setCreateName(event.target.value);
                  setCreateConflict(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && createName.trim()) void handleCreate();
                }}
              />
              {createConflict && (
                <p role="alert" className="mt-2 text-xs text-destructive">
                  {createConflict}
                </p>
              )}
            </DialogPanel>
            <DialogFooter>
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => {
                  setCreatingKind(null);
                  setCreateConflict(null);
                }}
              >
                {copy.cancel}
              </Button>
              <Button disabled={busy || !createName.trim()} onClick={() => void handleCreate()}>
                {copy.save}
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      )}

      {renamingEntry && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !busy) setRenamingEntry(null);
          }}
        >
          <DialogPopup className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>{pcopy.renameItem}</DialogTitle>
            </DialogHeader>
            <DialogPanel>
              <Input
                autoFocus
                aria-label={copy.name}
                value={renameTarget}
                disabled={busy}
                onChange={(event) => setRenameTarget(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && renameTarget.trim()) void handleRename();
                }}
              />
            </DialogPanel>
            <DialogFooter>
              <Button variant="outline" disabled={busy} onClick={() => setRenamingEntry(null)}>
                {copy.cancel}
              </Button>
              <Button disabled={busy || !renameTarget.trim()} onClick={() => void handleRename()}>
                {copy.save}
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      )}

      {deletingEntry && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !busy) setDeletingEntry(null);
          }}
        >
          <DialogPopup className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>{pcopy.deleteFileConfirm}</DialogTitle>
              <DialogDescription>
                <span className="block truncate">{deletingEntry.path}</span>
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" disabled={busy} onClick={() => setDeletingEntry(null)}>
                {copy.cancel}
              </Button>
              <Button variant="destructive" disabled={busy} onClick={() => void handleDelete()}>
                {pcopy.deleteItem}
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      )}
    </div>
  );
}
