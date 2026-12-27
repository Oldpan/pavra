import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { AssistantSession } from "@t3tools/client-runtime/pavra/workspace";
import type { PavraLibraryFileEntry, PavraMemorySnapshot } from "@t3tools/contracts/pavraMemory";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import * as Option from "effect/Option";
import { useGT, useMessages } from "gt-react-native";
import { useContext, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { environmentPresentations } from "../../state/presentation";
import { projectEnvironment } from "../../state/projects";
import { environmentSession } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useMessageTimeFormatter } from "../threads/useMessageTimeFormatter";
import { usePersonalChatTheme } from "./PersonalChatTheme";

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
  revealTarget = null,
  onRevealConsumed,
}: {
  readonly session: AssistantSession;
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
    <AuthorizedMobileLibraryBrowser
      session={session}
      revealTarget={revealTarget}
      onRevealConsumed={onRevealConsumed}
    />
  );
}

function AuthorizedMobileLibraryBrowser({
  session,
  revealTarget = null,
  onRevealConsumed,
}: {
  readonly session: AssistantSession;
  readonly revealTarget?: LibraryRevealTarget | null | undefined;
  readonly onRevealConsumed?: ((token: number) => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const pcopy = pavraProactiveCopy(m);
  const theme = usePersonalChatTheme();
  const format = useMessageTimeFormatter();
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
          Dialog.alert(copy.loadError);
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
      Dialog.alert(copy.loadError);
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
      refresh();
      return;
    } else {
      if (hydratedWithExclusions || exclusionsChanged) {
        return;
      }
      Dialog.alert(copy.saveError);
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
      Dialog.alert(copy.loadError);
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
      Dialog.alert(copy.saveError);
    }
  };

  const registry = useContext(RegistryContext);
  const allowed = useAtomValue(
    projectEnvironment.pavraMemoryCommand.permissionAtom(session.threadRef.environmentId),
  );
  const canDeleteLibraryNow =
    session.museSupported === true && session.memorySupported === true && allowed;
  const liveDeleteGuardRef = useRef({ mounted: true, canDelete: canDeleteLibraryNow, busy: false });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep latest capability and busy state for native destructive confirmation callbacks that outlive the component render.
  useEffect(() => {
    liveDeleteGuardRef.current = { mounted: true, canDelete: canDeleteLibraryNow, busy };
    return () => {
      liveDeleteGuardRef.current = { ...liveDeleteGuardRef.current, mounted: false };
    };
  }, [busy, canDeleteLibraryNow]);

  const confirmDelete = (entry: PavraLibraryFileEntry) => {
    if (
      busy ||
      !canDeleteLibraryNow ||
      entry.readOnly ||
      isReservedStandingLibraryPath(entry.path)
    ) {
      return;
    }
    void Dialog.confirm({
      title: pcopy.deleteFileConfirm,
      message: entry.path,
      confirmText: pcopy.deleteItem,
      cancelText: copy.cancel,
      destructive: true,
      onConfirm: () => {
        if (
          !liveDeleteGuardRef.current.mounted ||
          !liveDeleteGuardRef.current.canDelete ||
          liveDeleteGuardRef.current.busy
        ) {
          return;
        }
        if (entry.readOnly || isReservedStandingLibraryPath(entry.path)) {
          return;
        }
        const presentation = registry
          .get(environmentPresentations.presentationsAtom)
          .get(session.threadRef.environmentId);
        if (
          presentation &&
          (presentation.serverConfig?.pavraMuse !== true ||
            presentation.serverConfig?.pavraMemory !== true)
        ) {
          return;
        }
        if (
          !registry.get(
            projectEnvironment.pavraMemoryCommand.permissionAtom(session.threadRef.environmentId),
          )
        ) {
          return;
        }
        void (async () => {
          setBusy(true);
          const outcome = await runCommand({
            environmentId: session.threadRef.environmentId,
            input: {
              action: "deleteLibraryFile",
              threadId: session.threadRef.threadId,
              path: entry.path,
            },
          });
          setBusy(false);
          if (outcome._tag === "Success") {
            refresh();
          } else {
            Dialog.alert(copy.saveError);
          }
        })();
      },
    });
  };

  const segments = dir ? dir.split("/") : [];

  return (
    <View className="gap-3">
      <AppTextInput
        accessibilityLabel={gt`Filter files`}
        placeholder={gt`Filter files…`}
        maxLength={160}
        value={searchQuery}
        onChangeText={setSearchQuery}
        className="min-h-10 rounded-xl border px-3 text-sm text-foreground"
        style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
      />
      {loadState.truncated && !loading ? (
        <Text className="text-xs text-foreground-muted">
          {gt`Showing ${entries.length} of ${loadState.total} files. Filter to find more.`}
        </Text>
      ) : null}
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <View className="min-w-0 flex-1 flex-row flex-wrap items-center gap-1">
          {dir ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Up one folder`}
              onPress={() => {
                openFileSeqRef.current += 1;
                setDir(parentLibraryDir(dir));
              }}
              className="h-9 w-9 items-center justify-center rounded-full active:opacity-60"
            >
              <SymbolView name="arrow.left" size={16} tintColorClassName="accent-foreground" />
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              openFileSeqRef.current += 1;
              setDir("");
            }}
            className="rounded-lg px-2 py-1 active:opacity-60"
          >
            <Text className="font-t3-semibold text-xs text-foreground">
              {pcopy.libraryAllFiles}
            </Text>
          </Pressable>
          {segments.map((segment, index) => {
            const pathUpTo = segments.slice(0, index + 1).join("/");
            return (
              <View key={pathUpTo} className="flex-row items-center gap-1">
                <SymbolView
                  name="chevron.right"
                  size={10}
                  tintColorClassName="accent-foreground-muted"
                />
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    openFileSeqRef.current += 1;
                    setDir(pathUpTo);
                  }}
                  className="rounded-lg px-1.5 py-1 active:opacity-60"
                >
                  <Text className="text-xs text-foreground-secondary">{segment}</Text>
                </Pressable>
              </View>
            );
          })}
        </View>
        <View className="flex-row items-center gap-1.5">
          <Button
            size="compact"
            tone="secondary"
            icon="folder.badge.plus"
            label={pcopy.newFolder}
            disabled={busy}
            onPress={() => {
              setCreateName("");
              setCreatingKind("folder");
            }}
          />
          <Button
            size="compact"
            tone="secondary"
            icon="plus"
            label={pcopy.newFile}
            disabled={busy}
            onPress={() => {
              setCreateName("");
              setCreatingKind("file");
            }}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={copy.reload}
            disabled={loading || busy}
            onPress={refresh}
            className="h-10 w-10 items-center justify-center rounded-full active:opacity-60"
          >
            <SymbolView
              name="arrow.clockwise"
              size={16}
              tintColorClassName="accent-foreground-secondary"
            />
          </Pressable>
        </View>
      </View>

      {loadFailed ? (
        <View
          className="flex-row items-center justify-between gap-2 rounded-2xl border px-3.5 py-2.5"
          style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
        >
          <Text accessibilityRole="alert" className="min-w-0 flex-1 text-sm text-danger-foreground">
            {copy.loadError}
          </Text>
          <Button size="compact" label={copy.reload} onPress={refresh} />
        </View>
      ) : loading ? (
        <Text className="py-6 text-center text-sm text-foreground-muted">{gt`Loading…`}</Text>
      ) : entries.length === 0 ? (
        <Text className="py-6 text-center text-sm text-foreground-muted">{copy.emptyFiles}</Text>
      ) : (
        <View className="divide-y divide-border-subtle">
          {entries.map((entry) => (
            <View key={entry.path} className="flex-row items-center gap-1 py-1">
              <Pressable
                accessibilityRole="button"
                disabled={busy}
                onPress={() => void openEntry(entry)}
                className="min-h-14 min-w-0 flex-1 flex-row items-center gap-3 py-1.5 active:opacity-60"
              >
                <SymbolView
                  name={entry.kind === "directory" ? "folder" : "doc.text"}
                  size={22}
                  tintColorClassName="accent-foreground-secondary"
                />
                <View className="min-w-0 flex-1 gap-0.5">
                  <View className="flex-row flex-wrap items-center gap-1.5">
                    <Text numberOfLines={1} className="min-w-0 shrink font-t3-medium text-sm">
                      {entry.name}
                    </Text>
                    {entry.readOnly ? (
                      <View className="rounded-full bg-subtle px-2 py-0.5">
                        <Text className="text-2xs text-foreground-muted">{gt`Read-only`}</Text>
                      </View>
                    ) : null}
                  </View>
                  <Text className="text-xs text-foreground-muted tabular-nums">
                    {[
                      entry.kind === "file" ? formatFileSize(entry.sizeBytes) : null,
                      format(entry.updatedAt),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </Text>
                </View>
                <SymbolView
                  name="chevron.right"
                  size={13}
                  tintColorClassName="accent-foreground-muted"
                />
              </Pressable>
              {!entry.readOnly ? (
                <Menu
                  accessibilityLabel={entry.name}
                  actions={[
                    { id: "rename", title: pcopy.renameItem, image: "pencil" },
                    {
                      id: "delete",
                      title: pcopy.deleteItem,
                      image: "trash",
                      attributes: { destructive: true },
                    },
                  ]}
                  onPressAction={({ nativeEvent }) => {
                    if (nativeEvent.event === "rename") {
                      setRenamingEntry(entry);
                      setRenameTarget(entry.name);
                    } else if (nativeEvent.event === "delete") {
                      confirmDelete(entry);
                    }
                  }}
                >
                  <View className="h-11 w-10 items-center justify-center">
                    <SymbolView
                      name="ellipsis"
                      size={18}
                      tintColorClassName="accent-foreground-secondary"
                    />
                  </View>
                </Menu>
              ) : null}
            </View>
          ))}
        </View>
      )}

      {openedFile ? (
        <Sheet
          title={openedFile.path}
          dismissDisabled={busy}
          onClose={() => setOpenedFile(null)}
          androidInitiallyExpanded
        >
          <SheetScrollView
            keyboardShouldPersistTaps="handled"
            automaticallyAdjustKeyboardInsets
            contentContainerStyle={{
              paddingHorizontal: 18,
              paddingTop: 14,
              paddingBottom: 28,
              gap: 14,
            }}
          >
            {openedFile.truncated ? (
              <Text className="text-xs text-foreground-muted">
                {gt`File preview is truncated to the first 64 KB and opened read-only.`}
              </Text>
            ) : null}
            {openedFile.conflict ? (
              <View className="flex-row flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/40 bg-warning/10 p-2.5">
                <Text accessibilityRole="alert" className="flex-1 text-xs text-warning-foreground">
                  {pcopy.identityConflictWarning}
                </Text>
                <Button
                  size="compact"
                  tone="secondary"
                  disabled={busy}
                  label={gt`Reload latest`}
                  onPress={() => void handleReloadOpenedFile()}
                />
              </View>
            ) : null}
            {openedFile.editing ? (
              <AppTextInput
                multiline
                editable={!busy}
                accessibilityLabel={openedFile.path}
                value={openedFile.draft}
                onChangeText={(draft) => setOpenedFile({ ...openedFile, draft })}
                textAlignVertical="top"
                className="min-h-60 rounded-xl border p-3 text-xs leading-relaxed text-foreground"
                style={{ borderColor: theme.controlBorder }}
              />
            ) : (
              <View
                className="rounded-xl border p-3"
                style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
              >
                <Text selectable className="text-xs leading-relaxed text-foreground">
                  {openedFile.content ||
                    (openedFile.sizeBytes > 0 &&
                    (openedFile.binary === true ||
                      (openedFile.binary === undefined &&
                        openedFile.readOnly &&
                        !openedFile.truncated &&
                        !isReservedStandingLibraryPath(openedFile.path)))
                      ? pcopy.binaryPreviewUnavailable
                      : gt`(Empty file)`)}
                </Text>
              </View>
            )}
            <View className="flex-row flex-wrap justify-end gap-2">
              {openedFile.editing ? (
                <>
                  <Button
                    tone="secondary"
                    disabled={busy}
                    label={copy.cancel}
                    onPress={() =>
                      openedFile.conflict
                        ? setOpenedFile(null)
                        : setOpenedFile({
                            ...openedFile,
                            draft: openedFile.content,
                            editing: false,
                            conflict: false,
                          })
                    }
                  />
                  <Button
                    tone="contrast"
                    loading={busy}
                    disabled={busy || openedFile.conflict}
                    label={copy.save}
                    onPress={() => void handleSaveOpenedFile()}
                  />
                </>
              ) : (
                <>
                  <Button tone="secondary" label={copy.close} onPress={() => setOpenedFile(null)} />
                  {!openedFile.readOnly ? (
                    <Button
                      tone="contrast"
                      icon="pencil"
                      label={pcopy.spaceEdit}
                      onPress={() => setOpenedFile({ ...openedFile, editing: true })}
                    />
                  ) : null}
                </>
              )}
            </View>
          </SheetScrollView>
        </Sheet>
      ) : null}

      {creatingKind ? (
        <Sheet
          title={creatingKind === "folder" ? pcopy.newFolder : pcopy.newFile}
          dismissDisabled={busy}
          onClose={() => {
            setCreatingKind(null);
            setCreateConflict(null);
          }}
        >
          <SheetScrollView
            keyboardShouldPersistTaps="handled"
            automaticallyAdjustKeyboardInsets
            contentContainerStyle={{
              paddingHorizontal: 18,
              paddingTop: 14,
              paddingBottom: 24,
              gap: 14,
            }}
          >
            <AppTextInput
              autoFocus
              editable={!busy}
              accessibilityLabel={copy.name}
              placeholder={creatingKind === "folder" ? "notes" : "notes.md"}
              value={createName}
              onChangeText={(next) => {
                setCreateName(next);
                setCreateConflict(null);
              }}
              onSubmitEditing={() => void handleCreate()}
            />
            {createConflict ? (
              <Text accessibilityRole="alert" className="text-xs text-destructive">
                {createConflict}
              </Text>
            ) : null}
            <View className="flex-row justify-end gap-2">
              <Button
                tone="secondary"
                disabled={busy}
                label={copy.cancel}
                onPress={() => {
                  setCreatingKind(null);
                  setCreateConflict(null);
                }}
              />
              <Button
                tone="contrast"
                loading={busy}
                disabled={busy || !createName.trim()}
                label={copy.save}
                onPress={() => void handleCreate()}
              />
            </View>
          </SheetScrollView>
        </Sheet>
      ) : null}

      {renamingEntry ? (
        <Sheet
          title={pcopy.renameItem}
          dismissDisabled={busy}
          onClose={() => setRenamingEntry(null)}
        >
          <SheetScrollView
            keyboardShouldPersistTaps="handled"
            automaticallyAdjustKeyboardInsets
            contentContainerStyle={{
              paddingHorizontal: 18,
              paddingTop: 14,
              paddingBottom: 24,
              gap: 14,
            }}
          >
            <AppTextInput
              autoFocus
              editable={!busy}
              accessibilityLabel={copy.name}
              value={renameTarget}
              onChangeText={setRenameTarget}
              onSubmitEditing={() => void handleRename()}
            />
            <View className="flex-row justify-end gap-2">
              <Button
                tone="secondary"
                disabled={busy}
                label={copy.cancel}
                onPress={() => setRenamingEntry(null)}
              />
              <Button
                tone="contrast"
                loading={busy}
                disabled={busy || !renameTarget.trim()}
                label={copy.save}
                onPress={() => void handleRename()}
              />
            </View>
          </SheetScrollView>
        </Sheet>
      ) : null}
    </View>
  );
}
