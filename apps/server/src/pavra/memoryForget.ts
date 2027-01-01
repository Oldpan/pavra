// oxlint-disable effecttsgo/node-builtin-import -- Atomic Forget Plan & Sweep across MEMORY.md, claims, notes, summaries, and conflicts.
import * as NodeCrypto from "node:crypto";
import type * as NodeFS from "node:fs";
import * as DateTime from "effect/DateTime";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_MEMORY_FORGET_TARGETS_MAX,
  type PavraMemoryForgetPlan,
  type PavraMemoryForgetReceipt,
  type PavraMemoryForgetTarget,
} from "@t3tools/contracts/pavraMemory";
import { isPavraSideChat, PAVRA_TRACKING_LIMITS } from "@t3tools/contracts/pavraWorkspace";
import { countThreadSearchOccurrences } from "@t3tools/shared/threadSearch";
import {
  AssistantFileError,
  assistantHome,
  type Binding,
  ensureLocalDirectory,
  isAssistantFileError,
  isMissingFileError,
  readPrivateFile,
  replacePrivateFile,
} from "./assistantHome.ts";
import { assistantWorkspaceStore, type StoredWorkspace } from "./assistantWorkspace.ts";
import { chatHubStore } from "./chatHubStore.ts";
import { feedTasteFile } from "./feedTasteStore.ts";
import { goalBookkeepingStore } from "./goalBookkeepingStore.ts";
import { pruneTrackingForGoalChange } from "./goalChecks.ts";
import { goalMetaStore } from "./goalMetaStore.ts";
import { heartbeatStore } from "./heartbeatStore.ts";
import { ideaExecutionsStore } from "./ideaExecutionsStore.ts";
import { spaceAppsStore } from "./spaceAppsStore.ts";
import { spaceProposalsStore } from "./spaceProposalsStore.ts";
import { spaceStateStore } from "./spaceStateStore.ts";
import { conversationFile, sharedFile } from "./journalStore.ts";
import { memoryEmbeddingIndexStore } from "./memoryEmbeddingIndex.ts";
import { proactiveEditionsStore, proactiveOutreachStore } from "./proactiveEditions.ts";
import { taskHubStore } from "./taskHubStore.ts";
import {
  canonicalEvidenceHandleKey,
  claimIdHandleHashes,
  expandPemBlockLineIndices,
  extractDailyQuoteCandidates,
  filterExcludedMemoryLines,
  fingerprintDailyQuotePrefix,
  fingerprintMemoryContent,
  fingerprintMemoryContentCandidates,
  fingerprintSourceHandle,
  formatCanonicalMemoryBullet,
  matchesExcludedContentHash,
  normalizeMemoryBulletKey,
  normalizeMemoryMatchText,
  redactMemorySecrets,
  redactMemorySecretsPreservingLines,
  sha256Hex,
  stableSavedExcerptRef,
  textMatchesExclusionLookup,
  type ExclusionLookup,
} from "./memoryRedaction.ts";
import { lookupVerifiedChatRetrievalRef } from "./memoryRetrieval.ts";
import {
  ensureSubdirChain,
  filterOriginScopedMarkdownLines,
  isSafeLibrarySegment,
  isSafeTextNoteFilename,
  lineMatchesProvenanceHandleExclusion,
  parseAlignmentSynthesisProvenance,
  parseDailyEntryMeta,
  parseLineOriginThreadId,
  rebuildAlignmentSynthesis,
  rebuildPlaybooksIndex,
  rebuildRelationshipIndex,
  sideChatDailyMemoryDir,
  STANDING_IDENTITY_FILES,
} from "./memoryStandingFiles.ts";
import { routineGoalLinksStore } from "./routinesStore.ts";
import {
  buildClaimExclusionFilter,
  buildConflictExclusionFilter,
  buildExclusionLookup,
  computeEffectiveClaimSalience,
  isClaimEffective,
  isClaimExcluded,
  isConflictExcluded,
  memoryVersionStore,
  type MemoryExclusionEntry,
} from "./memoryVersioning.ts";
import {
  emitFeedTasteStoreChanged,
  withBindingMemoryLock,
  withBindingRevocationWrite,
} from "./memoryWriteCoordinator.ts";

const FORGET_PLAN_TTL_MS = 15 * 60_000;

function makeOpaqueTargetId(rawKey: string): string {
  return `t_${sha256Hex(rawKey).slice(0, 24)}`;
}

interface AuthorizedChatExclusionRef {
  readonly threadId: ThreadId;
  readonly messageId: string;
  readonly messageHandle: string;
  readonly chatHandle: string;
}

function normalizeCanonicalForgetHandles(
  rawHandle: string | undefined,
  defaultThreadId: ThreadId,
  scope: "main" | "side",
  authorizedThreads: ReadonlySet<string>,
): {
  readonly handles: readonly string[];
  readonly chatRef: AuthorizedChatExclusionRef | null;
} {
  const trimmed = rawHandle?.trim();
  if (!trimmed) return { handles: [], chatRef: null };
  const out = new Set<string>([trimmed]);
  let chatRef: AuthorizedChatExclusionRef | null = null;
  // Bare legacy `daily_note:<fileName>:<entryId>` resolves strictly to the caller's thread.
  // Never strip an explicit threadId from `daily_note:<threadId>:<fileName>:<entryId>` into an
  // unqualified alias so forgetting a qualified side entry never widens to main or other chats.
  const shortDaily = /^daily_note:(\d{4}-\d{2}-\d{2}\.md):([A-Za-z0-9_-]{4,64})$/u.exec(trimmed);
  if (shortDaily) {
    out.add(`daily_note:${defaultThreadId}:${shortDaily[1]}:${shortDaily[2]}`);
  }
  // Resolve retrieval `chat:<threadId>:<messageId>` and `message:<threadId>:<messageId>` handles
  // interchangeably (including opaque MessageIds containing colons, e.g. `message:reply:27`) ONLY
  // when the referenced thread is authorized for the caller's scope!
  const chatOrMsg = /^(chat|message):([^:\s]+):(\S+)$/u.exec(trimmed);
  if (chatOrMsg) {
    const refThreadId = chatOrMsg[2]! as ThreadId;
    const refMessageId = chatOrMsg[3]!;
    const allowed =
      scope === "side" ? refThreadId === defaultThreadId : authorizedThreads.has(refThreadId);
    if (allowed) {
      const messageHandle = `message:${refThreadId}:${refMessageId}`;
      const chatHandle = `chat:${refThreadId}:${refMessageId}`;
      out.add(messageHandle);
      out.add(chatHandle);
      chatRef = { threadId: refThreadId, messageId: refMessageId, messageHandle, chatHandle };
    }
  }
  return { handles: Array.from(out), chatRef };
}

const ROOT_RELATIONSHIP_FILES = ["people.md", "relationships.md"] as const;

export interface InternalForgetTarget extends PavraMemoryForgetTarget {
  readonly memoryLineIndex?: number;
  readonly expectedLineText?: string;
  readonly extraContentHashes?: readonly string[];
  readonly historicalVersionId?: string;
  readonly claimId?: string;
  readonly sideClaimOriginThreadId?: ThreadId;
  readonly expectedClaimHash?: string;
  readonly privateNoteId?: string;
  readonly privateNoteThreadId?: ThreadId;
  readonly journalFeedItemId?: string;
  readonly journalIdeaItemId?: string;
  readonly expectedNoteSummary?: string;
  readonly homeNoteFile?: string;
  readonly homeNoteSubdir?:
    | "notes"
    | "memory"
    | "dreams"
    | "playbooks"
    | "standing"
    | "side_memory";
  readonly homeNoteRelPath?: string;
  readonly homeNoteThreadId?: ThreadId;
  readonly homeNoteLineIndex?: number;
  readonly sharedSummaryId?: string;
  readonly expectedSharedSummary?: string;
  readonly workspaceSavedRef?: string;
  readonly workspaceGoalId?: string;
  readonly workspaceResultId?: string;
  readonly workspaceResultThreadId?: ThreadId;
  readonly conflictId?: string;
  readonly extraSourceHandles?: readonly string[];
}

export interface StoredForgetPlan {
  readonly bindingId: string;
  readonly threadId: ThreadId;
  readonly scope: "main" | "side";
  readonly memoryBaseRevision: string;
  readonly homeNoteRevisions: Readonly<Record<string, string>>;
  readonly journalSequences: Readonly<Record<string, number>>;
  readonly sharedSequence: number;
  readonly workspaceRevision?: number;
  readonly plan: PavraMemoryForgetPlan;
  readonly targets: readonly InternalForgetTarget[];
}

export interface WorkspaceForgetRequest {
  readonly savedRefs: ReadonlySet<string>;
  readonly goalIds: ReadonlySet<string>;
  readonly resultIdsByThread: ReadonlyMap<ThreadId, ReadonlySet<string>>;
  readonly expectedWorkspaceRevision: number;
}

export interface WorkspaceForgetRollback {
  readonly removedSaved: StoredWorkspace["saved"];
  readonly removedGoals: StoredWorkspace["goals"];
  readonly removedResults: NonNullable<StoredWorkspace["results"]>;
  readonly detachedChildParents: readonly {
    readonly id: string;
    readonly parentId: string;
    readonly updatedAt: string;
  }[];
  readonly unlinkedResultGoals: readonly {
    readonly threadId: ThreadId;
    readonly id: string;
    readonly goalId: string;
  }[];
  readonly removedGoalMeta: readonly Awaited<
    ReturnType<ReturnType<typeof goalMetaStore>["read"]>
  >["entries"][number][];
  readonly removedRoutineLinks: readonly Awaited<
    ReturnType<ReturnType<typeof routineGoalLinksStore>["read"]>
  >["routines"][number][];
  readonly removedProposalLinks: readonly Awaited<
    ReturnType<ReturnType<typeof routineGoalLinksStore>["read"]>
  >["proposals"][number][];
  readonly removedTrackingWatches: readonly NonNullable<
    StoredWorkspace["tracking"]
  >["watches"][number][];
  readonly removedTrackingChecks: readonly NonNullable<
    StoredWorkspace["tracking"]
  >["checks"][number][];
}

export interface WorkspaceForgetResult {
  readonly removedSaved: number;
  readonly removedGoals: number;
  readonly removedResults: number;
  readonly rollback?: WorkspaceForgetRollback;
}

/**
 * Surgically merges ONLY the workspace rows removed by an aborted Forget back into the live
 * workspace snapshot, preserving concurrent edits/pauses on unrelated goals & watches and never
 * re-introducing tracking rows for goals that no longer exist.
 */
export function mergeWorkspaceForgetRollback(
  liveWs: StoredWorkspace,
  rollback: WorkspaceForgetRollback,
): StoredWorkspace {
  const existingSaved = new Set(
    liveWs.saved.map((item) => stableSavedExcerptRef(item.source, item.text)),
  );
  const restoredSaved = [
    ...rollback.removedSaved.filter(
      (item) => !existingSaved.has(stableSavedExcerptRef(item.source, item.text)),
    ),
    ...liveWs.saved,
  ];
  const liveSpaceIds = new Set(liveWs.spaces.map((s) => s.id));
  const existingGoalIds = new Set(liveWs.goals.map((g) => g.id));
  const rawRestoredGoals: StoredWorkspace["goals"] = rollback.removedGoals
    .filter((g) => !existingGoalIds.has(g.id))
    .map((g) => {
      if (g.spaceId !== null && !liveSpaceIds.has(g.spaceId)) {
        const { parentId: _dropParent, ...rest } = g;
        return { ...rest, spaceId: null };
      }
      return g;
    });
  const candidateGoalById = new Map(
    [...rawRestoredGoals, ...liveWs.goals].map((g) => [g.id, g] as const),
  );
  // Normalize EVERY restored goal against the live parent/space graph so a concurrently deleted,
  // completed, or nested parent NEVER invalidates `validGoalTree` during rollback!
  const newlyRestoredGoals: StoredWorkspace["goals"] = rawRestoredGoals.map((g) => {
    if (!g.parentId) return g;
    const parent = candidateGoalById.get(g.parentId);
    if (
      !parent ||
      parent.parentId ||
      parent.spaceId !== g.spaceId ||
      (parent.completed && !g.completed)
    ) {
      const { parentId: _detached, ...rest } = g;
      return rest;
    }
    return g;
  });
  const restoredGoalById = new Map(
    [...newlyRestoredGoals, ...liveWs.goals].map((g) => [g.id, g] as const),
  );
  const detachedParentById = new Map(
    rollback.detachedChildParents.map((entry) => [entry.id, entry] as const),
  );
  const liveGoalsWithChildren = new Set<string>();
  for (const g of liveWs.goals) {
    if (g.parentId) liveGoalsWithChildren.add(g.parentId);
  }
  const reattachedLiveGoals = liveWs.goals.map((g) => {
    const detached = detachedParentById.get(g.id);
    if (!detached || g.parentId || liveGoalsWithChildren.has(g.id)) return g;
    const parent = restoredGoalById.get(detached.parentId);
    if (
      !parent ||
      parent.parentId ||
      parent.spaceId !== g.spaceId ||
      (parent.completed && !g.completed)
    ) {
      return g;
    }
    return { ...g, parentId: detached.parentId, updatedAt: detached.updatedAt };
  });
  const combinedGoals = [...newlyRestoredGoals, ...reattachedLiveGoals];
  const combinedById = new Map(combinedGoals.map((g) => [g.id, g] as const));
  const restoredGoals = combinedGoals.map((g) => {
    if (!g.parentId) return g;
    const parent = combinedById.get(g.parentId);
    if (
      !parent ||
      parent.parentId ||
      parent.spaceId !== g.spaceId ||
      (parent.completed && !g.completed)
    ) {
      const { parentId: _detached, ...rest } = g;
      return rest;
    }
    return g;
  });
  const finalGoalById = new Map(restoredGoals.map((g) => [g.id, g] as const));

  const existingResKeys = new Set((liveWs.results ?? []).map((r) => `${r.threadId}:${r.id}`));
  const unlinkedResultByKey = new Map(
    rollback.unlinkedResultGoals.map(
      (entry) => [`${entry.threadId}:${entry.id}`, entry.goalId] as const,
    ),
  );
  const relinkedLiveResults = (liveWs.results ?? []).map((r) => {
    const prevGoalId = unlinkedResultByKey.get(`${r.threadId}:${r.id}`);
    if (!prevGoalId || r.goalId !== null || !finalGoalById.has(prevGoalId)) return r;
    return { ...r, goalId: prevGoalId };
  });
  const restoredRemovedResults = rollback.removedResults
    .filter((r) => !existingResKeys.has(`${r.threadId}:${r.id}`))
    .map((r) => (r.goalId && !finalGoalById.has(r.goalId) ? { ...r, goalId: null } : r));
  const restoredResults = [...restoredRemovedResults, ...relinkedLiveResults];

  let nextTracking = liveWs.tracking;
  if (rollback.removedTrackingWatches.length > 0 || rollback.removedTrackingChecks.length > 0) {
    const liveWatches = liveWs.tracking?.watches ?? [];
    const liveChecks = liveWs.tracking?.checks ?? [];
    const seenWatchKeys = new Set(liveWatches.map((w) => `${w.threadId}\0${w.goalId}`));
    const watchCountByThread = new Map<ThreadId, number>();
    for (const w of liveWatches) {
      watchCountByThread.set(w.threadId, (watchCountByThread.get(w.threadId) ?? 0) + 1);
    }
    const mergedWatches = [...liveWatches];
    for (const watch of rollback.removedTrackingWatches) {
      const goal = finalGoalById.get(watch.goalId);
      if (!goal || goal.completed) continue;
      const key = `${watch.threadId}\0${watch.goalId}`;
      if (seenWatchKeys.has(key)) continue;
      const count = watchCountByThread.get(watch.threadId) ?? 0;
      if (count >= PAVRA_TRACKING_LIMITS.watches || mergedWatches.length >= 1024) continue;
      seenWatchKeys.add(key);
      watchCountByThread.set(watch.threadId, count + 1);
      mergedWatches.push(watch);
    }
    const seenCheckKeys = new Set(liveChecks.map((c) => `${c.threadId}\0${c.goalId}\0${c.at}`));
    const checkCountByThread = new Map<ThreadId, number>();
    for (const c of liveChecks) {
      checkCountByThread.set(c.threadId, (checkCountByThread.get(c.threadId) ?? 0) + 1);
    }
    const mergedChecks = [...liveChecks];
    for (const check of rollback.removedTrackingChecks) {
      if (!finalGoalById.has(check.goalId)) continue;
      const key = `${check.threadId}\0${check.goalId}\0${check.at}`;
      if (seenCheckKeys.has(key)) continue;
      const count = checkCountByThread.get(check.threadId) ?? 0;
      if (count >= PAVRA_TRACKING_LIMITS.checks || mergedChecks.length >= 2048) continue;
      seenCheckKeys.add(key);
      checkCountByThread.set(check.threadId, count + 1);
      mergedChecks.push(check);
    }
    nextTracking = { watches: mergedWatches, checks: mergedChecks };
  }

  return {
    ...liveWs,
    revision: liveWs.revision + 1,
    saved: restoredSaved,
    goals: restoredGoals,
    ...(liveWs.results !== undefined || restoredResults.length > 0
      ? { results: restoredResults }
      : {}),
    ...(nextTracking !== undefined ? { tracking: nextTracking } : {}),
  };
}

export interface JournalForgetRequest {
  readonly privateNotesByThread: ReadonlyMap<ThreadId, ReadonlySet<string>>;
  readonly feedItemsByThread?: ReadonlyMap<ThreadId, ReadonlySet<string>>;
  readonly ideaItemsByThread?: ReadonlyMap<ThreadId, ReadonlySet<string>>;
  readonly expectedJournalSequences: Readonly<Record<string, number>>;
  readonly sharedSummaryIds: ReadonlySet<string>;
  readonly expectedSharedSequence: number;
}

export interface JournalForgetResult {
  readonly removedPrivateNotes: number;
  readonly removedSharedSummaries: number;
}

function matchesQuery(text: string, query: string): boolean {
  if (!query.trim()) return false;
  return countThreadSearchOccurrences(text, query.trim()) > 0;
}

function stalePreviewError(detail: string): AssistantFileError {
  return new AssistantFileError({
    message: `${detail} Refresh the forget preview and try again.`,
  });
}

async function ensureHomeNotesDirChain(stateDir: string, binding: Binding): Promise<string> {
  const pavraRoot = NodePath.join(stateDir, "pavra");
  const assistantsDir = NodePath.join(pavraRoot, "assistants");
  const homeDir = assistantHome(stateDir, "personal").directory(binding);
  const notesDir = NodePath.join(homeDir, "notes");
  for (const dir of [pavraRoot, assistantsDir, homeDir, notesDir]) {
    await ensureLocalDirectory(dir, false, { privateMode: true });
  }
  return notesDir;
}

function claimFingerprint(text: string, updatedAt: string): string {
  return sha256Hex(`claim:${text}|${updatedAt}`);
}

async function walkPrivateMarkdownFiles(
  rootDir: string,
  maxDepth = 4,
): Promise<readonly { readonly relPath: string; readonly fullPath: string }[]> {
  const out: { readonly relPath: string; readonly fullPath: string }[] = [];
  const visit = async (currentDir: string, relPrefix: string, depth: number) => {
    if (depth > maxDepth) return;
    let dirents: NodeFS.Dirent<string>[];
    try {
      await ensureLocalDirectory(currentDir, false);
      dirents = await NodeFSP.readdir(currentDir, { withFileTypes: true, encoding: "utf8" });
    } catch (cause) {
      if (isMissingFileError(cause)) return;
      throw cause;
    }
    for (const dirent of dirents) {
      if (dirent.isSymbolicLink() || dirent.name.startsWith(".")) continue;
      const fullPath = NodePath.join(currentDir, dirent.name);
      const relPath = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      if (dirent.isDirectory()) {
        if (!isSafeLibrarySegment(dirent.name)) continue;
        await visit(fullPath, relPath, depth + 1);
      } else if (dirent.isFile() && isSafeTextNoteFilename(dirent.name)) {
        out.push({ relPath, fullPath });
      }
    }
  };
  await visit(rootDir, "", 0);
  return out;
}

export async function buildForgetPlan(input: {
  readonly stateDir: string;
  readonly binding: Binding;
  readonly threadId: ThreadId;
  readonly query?: string;
  readonly claimId?: string;
  readonly sourceHandle?: string;
  readonly verifyChatMessage?: (
    targetThreadId: ThreadId,
    messageId: string,
  ) => Promise<{
    readonly exists: boolean;
    readonly pairedHandles?: readonly string[];
    readonly incomplete?: boolean;
  } | null>;
  readonly nowIso: string;
}): Promise<StoredForgetPlan> {
  const { stateDir, binding, threadId, nowIso } = input;
  const store = memoryVersionStore(stateDir);
  const scope: "main" | "side" =
    isPavraSideChat(threadId) && threadId !== binding.threadId ? "side" : "main";

  const workspace = await assistantWorkspaceStore(stateDir).read(binding);
  if (scope === "main") {
    await store.recoverPendingOnly(binding);
  }
  const [manifest, claimsStore, diskMemory, shared] =
    scope === "side"
      ? [null, null, { content: "", revision: sha256Hex("") }, { sequence: 0, shared: [] }]
      : await Promise.all([
          store.readManifestOrDefault(binding.id),
          store.readAllClaims(binding.id),
          store.readDiskMemory(binding),
          sharedFile(stateDir, binding).read(),
        ]);

  // Strict scope isolation:
  // - Side chats may ONLY inspect their own private conversation notes and own side daily logs.
  // - Main chat scans main + all registered side chats so owner Forget removes every local copy.
  const convThreadIds = new Set<ThreadId>([threadId]);
  if (scope === "main" && workspace) {
    convThreadIds.add(binding.threadId);
    for (const chat of workspace.chats) {
      convThreadIds.add(chat.threadId);
    }
  }
  const convList = await Promise.all(
    Array.from(convThreadIds).map((tid) => conversationFile(stateDir, binding, tid).read()),
  );

  const targetClaim =
    scope === "main" && input.claimId && claimsStore
      ? claimsStore.claims.find(
          (c) =>
            c.claimId.toLowerCase() === input.claimId!.toLowerCase() && c.status !== "forgotten",
        )
      : undefined;
  const allClaimMetaEntries = scope === "main" ? await store.readClaimMetaEntries(binding.id) : [];
  const targetRolledOffMeta =
    scope === "main" && input.claimId && !targetClaim
      ? allClaimMetaEntries.find(
          (entry) => entry.claimId.toLowerCase() === input.claimId!.toLowerCase(),
        )
      : undefined;
  const effectiveQuery = input.query?.trim() || targetClaim?.text || "";
  const authorizedThreads = new Set<string>([
    binding.threadId,
    ...workspace.chats.map((c) => c.threadId),
  ]);
  const { handles: canonicalInputHandles, chatRef: authorizedChatRef } =
    normalizeCanonicalForgetHandles(input.sourceHandle, threadId, scope, authorizedThreads);
  const effectiveHandles = new Set<string>(canonicalInputHandles);
  // ALWAYS verify explicit chat/message handles UP FRONT (even when derivative records exist!)
  // so sibling paired run handles are expanded into `effectiveHandles` BEFORE scanning notes,
  // daily logs, saved excerpts, and claims — forgetting either half removes BOTH halves!
  let verifiedAuthorizedChat: {
    readonly exists: boolean;
    readonly pairedHandles?: readonly string[];
    readonly incomplete?: boolean;
  } | null = null;
  let verifiedChatAllHandles: readonly string[] = [];
  if (authorizedChatRef) {
    if (input.verifyChatMessage) {
      verifiedAuthorizedChat = await input
        .verifyChatMessage(authorizedChatRef.threadId, authorizedChatRef.messageId)
        .catch(() => null);
    }
    const cachedVerifiedChat = lookupVerifiedChatRetrievalRef(
      stateDir,
      binding.id,
      authorizedChatRef.threadId,
      authorizedChatRef.messageId,
    );
    if (!verifiedAuthorizedChat && cachedVerifiedChat) {
      verifiedAuthorizedChat = { exists: true, pairedHandles: cachedVerifiedChat.pairedHandles };
    }
    if (verifiedAuthorizedChat?.exists) {
      const expanded = new Set<string>([
        authorizedChatRef.messageHandle,
        authorizedChatRef.chatHandle,
      ]);
      const rawPairedSources: readonly string[] = [
        ...(verifiedAuthorizedChat.pairedHandles ?? []),
        ...(cachedVerifiedChat &&
        (verifiedAuthorizedChat.incomplete ||
          (verifiedAuthorizedChat.pairedHandles?.length ?? 0) <= 2)
          ? cachedVerifiedChat.pairedHandles
          : []),
      ];
      for (const rawPaired of rawPairedSources) {
        const paired = rawPaired.trim();
        if (!paired) continue;
        expanded.add(paired);
        if (paired.startsWith("chat:")) {
          expanded.add(`message:${paired.slice("chat:".length)}`);
        } else if (paired.startsWith("message:")) {
          expanded.add(`chat:${paired.slice("message:".length)}`);
        }
      }
      verifiedChatAllHandles = Array.from(expanded);
      for (const h of verifiedChatAllHandles) {
        effectiveHandles.add(h);
      }
    }
  }
  if (targetClaim) {
    effectiveHandles.add(`claim:${targetClaim.claimId}`);
    effectiveHandles.add(`claim:${targetClaim.claimId.toLowerCase()}`);
    for (const h of targetClaim.evidenceHandles) {
      effectiveHandles.add(canonicalEvidenceHandleKey(h));
    }
  }
  if (input.claimId) {
    effectiveHandles.add(`claim:${input.claimId}`);
    effectiveHandles.add(`claim:${input.claimId.toLowerCase()}`);
  }

  const targets: InternalForgetTarget[] = [];
  let totalMatched = 0;
  const push = (target: InternalForgetTarget) => {
    totalMatched += 1;
    if (targets.length < PAVRA_MEMORY_FORGET_TARGETS_MAX) {
      targets.push({
        ...target,
        targetId: makeOpaqueTargetId(target.targetId),
        label: target.label.slice(0, 120),
        ...(target.sourceHandle ? { sourceHandle: target.sourceHandle.slice(0, 240) } : {}),
      });
    }
  };

  const homeNoteRevisions: Record<string, string> = {};
  const unpreviewedLiveEvidenceHandles = new Set<string>();

  if (scope === "main" && manifest && claimsStore && workspace) {
    const claimHandleVariants = (rawId: string): readonly string[] =>
      Array.from(
        new Set([`claim:${rawId}`, `claim:${rawId.toLowerCase()}`, `claim:${rawId.toUpperCase()}`]),
      );
    const claimMetaByIdLower = new Map(
      allClaimMetaEntries.map((entry) => [entry.claimId.toLowerCase(), entry] as const),
    );
    const matchesClaimMetaHashes = (
      hashes: readonly string[],
      meta: (typeof allClaimMetaEntries)[number],
    ): boolean => {
      if (meta.textHash && hashes.includes(meta.textHash)) return true;
      if (meta.bulletTextHash && hashes.includes(meta.bulletTextHash)) return true;
      if (meta.memoryLine) {
        const metaHashes = fingerprintMemoryContentCandidates(meta.memoryLine);
        if (hashes.some((h) => metaHashes.includes(h))) return true;
      }
      return false;
    };

    const targetClaimHashes = new Set<string>();
    if (targetClaim) {
      for (const h of fingerprintMemoryContentCandidates(targetClaim.text)) {
        targetClaimHashes.add(h);
      }
      if (targetClaim.memoryLine) {
        for (const h of fingerprintMemoryContentCandidates(targetClaim.memoryLine)) {
          targetClaimHashes.add(h);
        }
      }
    }
    if (targetRolledOffMeta) {
      if (targetRolledOffMeta.textHash) targetClaimHashes.add(targetRolledOffMeta.textHash);
      if (targetRolledOffMeta.bulletTextHash) {
        targetClaimHashes.add(targetRolledOffMeta.bulletTextHash);
      }
      if (targetRolledOffMeta.memoryLine) {
        for (const h of fingerprintMemoryContentCandidates(targetRolledOffMeta.memoryLine)) {
          targetClaimHashes.add(h);
        }
      }
    }

    // Pre-identify matched live claims and unpreviewed live evidence handles BEFORE scanning
    // MEMORY.md and notes so Forget NEVER silently expands or deletes unpreviewed claims.
    const matchedClaimIdsLower = new Set<string>(
      input.claimId ? [input.claimId.toLowerCase()] : [],
    );
    const matchedLiveEvidenceHandles = new Set<string>();
    const liveClaimsByIdLower = new Map<string, (typeof claimsStore.claims)[number]>();
    const liveClaimEvidenceList: Array<{
      readonly idLower: string;
      readonly evidenceKeys: readonly string[];
    }> = [];
    for (const claim of claimsStore.claims) {
      if (claim.status === "forgotten") continue;
      const idLower = claim.claimId.toLowerCase();
      liveClaimsByIdLower.set(idLower, claim);
      const evidenceKeys = claim.evidenceHandles.map(canonicalEvidenceHandleKey);
      liveClaimEvidenceList.push({ idLower, evidenceKeys });
      const handleKeys = [...claimHandleVariants(claim.claimId), ...evidenceKeys];
      const hit =
        (input.claimId !== undefined && idLower === input.claimId.toLowerCase()) ||
        (effectiveQuery &&
          (matchesQuery(claim.text, effectiveQuery) ||
            (claim.quote ? matchesQuery(claim.quote, effectiveQuery) : false))) ||
        handleKeys.some((h) => effectiveHandles.has(h));
      if (hit) {
        matchedClaimIdsLower.add(idLower);
        for (const ek of evidenceKeys) matchedLiveEvidenceHandles.add(ek);
      }
    }
    for (const { idLower, evidenceKeys } of liveClaimEvidenceList) {
      if (matchedClaimIdsLower.has(idLower)) continue;
      for (const ek of evidenceKeys) {
        if (!matchedLiveEvidenceHandles.has(ek)) {
          unpreviewedLiveEvidenceHandles.add(ek);
        }
      }
    }

    const extraBulletHashes = (text: string): readonly string[] => {
      const all = fingerprintMemoryContentCandidates(text);
      return all.length > 1 ? all.slice(1) : [];
    };
    // 1. Scan MEMORY.md lines (supports query, targetClaim/rolled-off meta text+hashes, explicit claim tags, AND direct `memory:L<n>` handle!)
    // Always extract public excerpts from whole-document redacted lines so secrets/PEM bodies never appear in previews!
    const memLines = diskMemory.content.split(/\r\n?|\n/u);
    const redactedMemLines = redactMemorySecretsPreservingLines(diskMemory.content).text.split(
      /\r\n?|\n/u,
    );
    const previewedMemoryLineIndices = new Set<number>();
    const memLineHashSets: Array<readonly string[]> = [];
    const memLineClaimIdsLower: Array<ReadonlySet<string>> = [];
    for (let i = 0; i < memLines.length; i += 1) {
      const rawLine = memLines[i]!;
      const line = rawLine.trim();
      if (!line) {
        memLineHashSets.push([]);
        memLineClaimIdsLower.push(new Set());
        continue;
      }
      const cleanedLine = line.replace(/\s*<!--[^>]*-->\s*$/u, "").trim();
      const safeExcerpt = (redactedMemLines[i] ?? "").trim() || "[REDACTED]";
      const lineHandle = `memory:L${i + 1}`;
      const lineHashes = Array.from(
        new Set([
          ...fingerprintMemoryContentCandidates(line),
          ...(cleanedLine && cleanedLine !== line
            ? fingerprintMemoryContentCandidates(cleanedLine)
            : []),
        ]),
      );
      memLineHashSets.push(lineHashes);
      const lineHash = lineHashes[0]!;
      const extraHashes = lineHashes.slice(1);
      const rawMemClaimIds = Array.from(
        line.matchAll(/\bclaim:([0-9a-f-]{36})\b/giu),
        (m) => m[1]!,
      );
      memLineClaimIdsLower.push(new Set(rawMemClaimIds.map((id) => id.toLowerCase())));
      const matchedMemClaimIds = rawMemClaimIds.filter((id) =>
        matchedClaimIdsLower.has(id.toLowerCase()),
      );
      const targetHashHit =
        targetClaimHashes.size > 0 && lineHashes.some((h) => targetClaimHashes.has(h));
      const directMemHit =
        effectiveHandles.has(lineHandle) ||
        Boolean(effectiveQuery && matchesQuery(line, effectiveQuery));
      const hit = directMemHit || targetHashHit || matchedMemClaimIds.length > 0;
      if (hit) {
        previewedMemoryLineIndices.add(i);
        const memExtraHandles = new Set<string>(matchedMemClaimIds.flatMap(claimHandleVariants));
        if (targetRolledOffMeta && (targetHashHit || matchedMemClaimIds.length > 0)) {
          for (const h of claimHandleVariants(targetRolledOffMeta.claimId)) {
            memExtraHandles.add(h);
          }
        }
        if (directMemHit && input.claimId === undefined) {
          for (const entry of allClaimMetaEntries) {
            if (matchesClaimMetaHashes(lineHashes, entry)) {
              matchedClaimIdsLower.add(entry.claimId.toLowerCase());
              for (const h of claimHandleVariants(entry.claimId)) memExtraHandles.add(h);
            }
          }
        }
        const extraHandlesList = Array.from(memExtraHandles);
        push({
          targetId: `memory_line:${i + 1}`,
          locationKind: "memory_line",
          label: `MEMORY.md:${i + 1}`,
          excerpt: safeExcerpt.slice(0, 400),
          sourceHandle: lineHandle,
          contentHash: lineHash,
          ...(extraHashes.length > 0 ? { extraContentHashes: extraHashes } : {}),
          ...(extraHandlesList.length > 0 ? { extraSourceHandles: extraHandlesList } : {}),
          memoryLineIndex: i,
          expectedLineText: rawLine,
        });
      }
    }

    // 1b. Scan retained historical MEMORY.md versions & manifest summaries independently so
    // matching manifest summaries still produce targets even if a detail file is missing!
    const rawVersions = await store.listRawVersions(binding.id);
    const seenVersionHashes = new Set(
      targets.filter((t) => t.locationKind === "memory_line").map((t) => t.contentHash),
    );
    for (const ver of rawVersions) {
      const vLines = ver.content.split(/\r\n?|\n/u);
      const redactedVLines = redactMemorySecretsPreservingLines(ver.content).text.split(
        /\r\n?|\n/u,
      );
      for (let i = 0; i < vLines.length; i += 1) {
        const line = vLines[i]!.trim();
        if (!line) continue;
        const cleanedLine = line.replace(/\s*<!--[^>]*-->\s*$/u, "").trim();
        const safeExcerpt = (redactedVLines[i] ?? "").trim() || "[REDACTED]";
        const vHashes = Array.from(
          new Set([
            ...fingerprintMemoryContentCandidates(line),
            ...(cleanedLine && cleanedLine !== line
              ? fingerprintMemoryContentCandidates(cleanedLine)
              : []),
          ]),
        );
        const hash = vHashes[0]!;
        const extraHashes = vHashes.slice(1);
        if (seenVersionHashes.has(hash)) continue;
        const matchedVClaimIds = Array.from(
          line.matchAll(/\bclaim:([0-9a-f-]{36})\b/giu),
          (m) => m[1]!,
        ).filter((id) => matchedClaimIdsLower.has(id.toLowerCase()));
        const targetVHashHit =
          targetClaimHashes.size > 0 && vHashes.some((h) => targetClaimHashes.has(h));
        const hit =
          (effectiveQuery && matchesQuery(line, effectiveQuery)) ||
          targetVHashHit ||
          matchedVClaimIds.length > 0;
        if (hit) {
          seenVersionHashes.add(hash);
          const vExtraHandles = Array.from(
            new Set([
              ...matchedVClaimIds.flatMap(claimHandleVariants),
              ...(targetRolledOffMeta && (targetVHashHit || matchedVClaimIds.length > 0)
                ? claimHandleVariants(targetRolledOffMeta.claimId)
                : []),
            ]),
          );
          push({
            targetId: `memory_version:${ver.versionId}:${i + 1}`,
            locationKind: "memory_line",
            label: `Version history (${ver.versionId.slice(0, 8)})`,
            excerpt: safeExcerpt.slice(0, 400),
            sourceHandle: `version:${ver.versionId}:L${i + 1}`,
            contentHash: hash,
            ...(extraHashes.length > 0 ? { extraContentHashes: extraHashes } : {}),
            ...(vExtraHandles.length > 0 ? { extraSourceHandles: vExtraHandles } : {}),
            historicalVersionId: ver.versionId,
          });
        }
      }
    }
    for (const verSummary of manifest.versions) {
      if (effectiveQuery && matchesQuery(verSummary.summary, effectiveQuery)) {
        const hash = fingerprintMemoryContent(verSummary.summary);
        const extraHashes = extraBulletHashes(verSummary.summary);
        if (!seenVersionHashes.has(hash)) {
          seenVersionHashes.add(hash);
          push({
            targetId: `memory_version_summary:${verSummary.versionId}`,
            locationKind: "memory_line",
            label: `Version summary (${verSummary.versionId.slice(0, 8)})`,
            excerpt: verSummary.summary.slice(0, 400),
            sourceHandle: `version:${verSummary.versionId}:summary`,
            contentHash: hash,
            ...(extraHashes.length > 0 ? { extraContentHashes: extraHashes } : {}),
            historicalVersionId: verSummary.versionId,
          });
        }
      }
    }

    // 2. Scan claims.json
    for (const claim of claimsStore.claims) {
      if (claim.status === "forgotten") continue;
      const handleKeys = [
        ...claimHandleVariants(claim.claimId),
        ...claim.evidenceHandles.map(canonicalEvidenceHandleKey),
      ];
      const hit =
        (input.claimId !== undefined &&
          claim.claimId.toLowerCase() === input.claimId.toLowerCase()) ||
        (effectiveQuery &&
          (matchesQuery(claim.text, effectiveQuery) ||
            (claim.quote ? matchesQuery(claim.quote, effectiveQuery) : false))) ||
        handleKeys.some((h) => effectiveHandles.has(h));
      if (hit) {
        const extraHandles = [...handleKeys];
        // Also exclude the quoted variant string AND raw quote so forgotten quotes never reappear!
        const quotedText = claim.quote ? `${claim.text} (${claim.quote})` : undefined;
        const claimHashes = new Set<string>(fingerprintMemoryContentCandidates(claim.text));
        if (claim.memoryLine) {
          for (const h of fingerprintMemoryContentCandidates(claim.memoryLine)) {
            claimHashes.add(h);
          }
        }
        if (claim.quote) {
          for (const h of fingerprintMemoryContentCandidates(claim.quote)) {
            claimHashes.add(h);
          }
        }
        if (quotedText) {
          for (const h of fingerprintMemoryContentCandidates(quotedText)) {
            claimHashes.add(h);
          }
        }
        const primaryClaimHash = fingerprintMemoryContent(claim.text);
        claimHashes.delete(primaryClaimHash);
        push({
          targetId: `claim:${claim.claimId}`,
          locationKind: "claim",
          label: `Claim (${claim.kind})`,
          excerpt: claim.text.slice(0, 400),
          sourceHandle: `claim:${claim.claimId}`,
          contentHash: primaryClaimHash,
          ...(claimHashes.size > 0 ? { extraContentHashes: Array.from(claimHashes) } : {}),
          claimId: claim.claimId,
          expectedClaimHash: claimFingerprint(claim.text, claim.updatedAt),
          extraSourceHandles: quotedText
            ? [...extraHandles, `claim_quote:${claim.claimId}`]
            : extraHandles,
        });
      }
    }

    // When a note/daily line is hit directly with NO explicit claim target (not Forget A),
    // preview any linked live claim or rolled-off claim-meta MEMORY.md line (by hash OR explicit
    // `claim:<id>` marker) and attach the claim handle ONLY to that target so deselecting it
    // preserves the claim and MEMORY.md!
    const expandedLinkedClaimIdsLower = new Set<string>();
    const expandRolledOffNoteClaim = (idLower: string): boolean => {
      if (input.claimId !== undefined || matchedClaimIdsLower.size > 0) return false;
      const liveClaim = liveClaimsByIdLower.get(idLower);
      if (liveClaim) {
        if (!expandedLinkedClaimIdsLower.has(idLower)) {
          expandedLinkedClaimIdsLower.add(idLower);
          const extraHandles = [
            ...claimHandleVariants(liveClaim.claimId).filter(
              (h) => h !== `claim:${liveClaim.claimId}`,
            ),
            ...liveClaim.evidenceHandles.map(canonicalEvidenceHandleKey),
          ];
          const quotedText = liveClaim.quote ? `${liveClaim.text} (${liveClaim.quote})` : undefined;
          const claimHashes = new Set<string>();
          for (const h of fingerprintMemoryContentCandidates(liveClaim.text)) claimHashes.add(h);
          if (liveClaim.memoryLine) {
            for (const h of fingerprintMemoryContentCandidates(liveClaim.memoryLine)) {
              claimHashes.add(h);
            }
          }
          if (liveClaim.quote) {
            for (const h of fingerprintMemoryContentCandidates(liveClaim.quote)) {
              claimHashes.add(h);
            }
          }
          if (quotedText) {
            for (const h of fingerprintMemoryContentCandidates(quotedText)) claimHashes.add(h);
          }
          const primaryClaimHash = fingerprintMemoryContent(liveClaim.text);
          claimHashes.delete(primaryClaimHash);
          push({
            targetId: `claim:${liveClaim.claimId}`,
            locationKind: "claim",
            label: `Claim (${liveClaim.kind})`,
            excerpt: liveClaim.text.slice(0, 400),
            sourceHandle: `claim:${liveClaim.claimId}`,
            contentHash: primaryClaimHash,
            ...(claimHashes.size > 0 ? { extraContentHashes: Array.from(claimHashes) } : {}),
            claimId: liveClaim.claimId,
            expectedClaimHash: claimFingerprint(liveClaim.text, liveClaim.updatedAt),
            extraSourceHandles: quotedText
              ? [...extraHandles, `claim_quote:${liveClaim.claimId}`]
              : extraHandles,
          });
          const liveHashes = new Set<string>([primaryClaimHash, ...claimHashes]);
          for (let idx = 0; idx < memLineHashSets.length; idx += 1) {
            const mHashes = memLineHashSets[idx]!;
            const matchesLine =
              memLineClaimIdsLower[idx]?.has(idLower) === true ||
              mHashes.some((h) => liveHashes.has(h));
            if (!matchesLine || previewedMemoryLineIndices.has(idx)) continue;
            previewedMemoryLineIndices.add(idx);
            const rawLine = memLines[idx]!;
            const safeExcerpt = (redactedMemLines[idx] ?? "").trim() || "[REDACTED]";
            const lineHandle = `memory:L${idx + 1}`;
            const lineHash = mHashes[0] ?? fingerprintMemoryContent(rawLine.trim());
            const extraHashes = mHashes.slice(1);
            push({
              targetId: `memory_line:${idx + 1}`,
              locationKind: "memory_line",
              label: `MEMORY.md:${idx + 1}`,
              excerpt: safeExcerpt.slice(0, 400),
              sourceHandle: lineHandle,
              contentHash: lineHash,
              ...(extraHashes.length > 0 ? { extraContentHashes: extraHashes } : {}),
              extraSourceHandles: claimHandleVariants(liveClaim.claimId),
              memoryLineIndex: idx,
              expectedLineText: rawLine,
            });
          }
        }
        return false;
      }
      const meta = claimMetaByIdLower.get(idLower);
      if (!meta) return false;
      let hasLinkedMemoryLine = false;
      for (let idx = 0; idx < memLineHashSets.length; idx += 1) {
        const mHashes = memLineHashSets[idx]!;
        const matchesLine =
          memLineClaimIdsLower[idx]?.has(idLower) === true ||
          (mHashes.length > 0 && matchesClaimMetaHashes(mHashes, meta));
        if (!matchesLine) continue;
        hasLinkedMemoryLine = true;
        if (previewedMemoryLineIndices.has(idx)) continue;
        previewedMemoryLineIndices.add(idx);
        const rawLine = memLines[idx]!;
        const safeExcerpt = (redactedMemLines[idx] ?? "").trim() || "[REDACTED]";
        const lineHandle = `memory:L${idx + 1}`;
        const lineHash = mHashes[0] ?? fingerprintMemoryContent(rawLine.trim());
        const extraHashes = mHashes.slice(1);
        push({
          targetId: `memory_line:${idx + 1}`,
          locationKind: "memory_line",
          label: `MEMORY.md:${idx + 1}`,
          excerpt: safeExcerpt.slice(0, 400),
          sourceHandle: lineHandle,
          contentHash: lineHash,
          ...(extraHashes.length > 0 ? { extraContentHashes: extraHashes } : {}),
          extraSourceHandles: claimHandleVariants(meta.claimId),
          memoryLineIndex: idx,
          expectedLineText: rawLine,
        });
      }
      return !hasLinkedMemoryLine;
    };

    // 3. Scan standing identity files (SOUL.md, USER.md, IDENTITY.md, AGENTS.md,
    // PROACTIVE_PREFERENCES.md, HEARTBEAT.md), root relationship files (people.md,
    // relationships.md), and recursive notes/, memory/, dreams/ (including memory/people/INDEX.md,
    // memory/groups/INDEX.md, and dreams/alignment/derived/ALIGNMENT_SYNTHESIS.md).
    const homeDir = assistantHome(stateDir, "personal").directory(binding);
    const rootFilesToScan: readonly string[] = [
      ...STANDING_IDENTITY_FILES,
      ...ROOT_RELATIONSHIP_FILES,
    ];
    for (const standingName of rootFilesToScan) {
      try {
        const filePath = NodePath.join(homeDir, standingName);
        const text = await readPrivateFile(filePath, { maxBytes: 128 * 1024 });
        const fileHash = sha256Hex(text);
        const revKey = `standing/${standingName}`;
        const lines = text.split(/\r\n?|\n/u);
        const redactedLines = redactMemorySecretsPreservingLines(text).text.split(/\r\n?|\n/u);
        for (let i = 0; i < lines.length; i += 1) {
          const rawLine = lines[i]!;
          const line = rawLine.trim();
          if (!line) continue;
          const safeExcerpt = (redactedLines[i] ?? "").trim() || "[REDACTED]";
          const handleA = `standing:${standingName}:L${i + 1}`;
          const handleB = `standing:${standingName}`;
          const handleRel = `relationship:${standingName}`;
          const rawLineClaimIds = Array.from(
            line.matchAll(/\bclaim:([0-9a-f-]{36})\b/giu),
            (m) => m[1]!,
          );
          const matchedLineClaimIds = rawLineClaimIds.filter((id) =>
            matchedClaimIdsLower.has(id.toLowerCase()),
          );
          const directHit =
            effectiveHandles.has(handleA) ||
            effectiveHandles.has(handleB) ||
            effectiveHandles.has(handleRel) ||
            Boolean(effectiveQuery && matchesQuery(line, effectiveQuery));
          const hit = directHit || matchedLineClaimIds.length > 0;
          if (hit) {
            homeNoteRevisions[revKey] = fileHash;
            const extraHandles = Array.from(
              new Set([
                ...matchedLineClaimIds.flatMap(claimHandleVariants),
                ...(directHit
                  ? rawLineClaimIds
                      .filter((id) => expandRolledOffNoteClaim(id.toLowerCase()))
                      .flatMap(claimHandleVariants)
                  : []),
              ]),
            );
            push({
              targetId: `standing:${standingName}:${i + 1}`,
              locationKind: "home_note",
              label: `${standingName}:${i + 1}`,
              excerpt: safeExcerpt.slice(0, 400),
              sourceHandle: handleA,
              contentHash: fingerprintMemoryContent(line),
              homeNoteFile: standingName,
              homeNoteSubdir: "standing",
              homeNoteRelPath: standingName,
              homeNoteLineIndex: i,
              expectedLineText: rawLine,
              ...(extraHandles.length > 0 ? { extraSourceHandles: extraHandles } : {}),
            });
          }
        }
      } catch (cause) {
        if (!isMissingFileError(cause)) throw cause;
      }
    }

    for (const subdir of ["notes", "memory", "dreams", "playbooks"] as const) {
      try {
        const targetDir =
          subdir === "notes"
            ? await ensureHomeNotesDirChain(stateDir, binding)
            : NodePath.join(homeDir, subdir);
        const walked = await walkPrivateMarkdownFiles(targetDir, 4);
        for (const { relPath, fullPath } of walked) {
          const text = await readPrivateFile(fullPath, { maxBytes: 128 * 1024 });
          const fileHash = sha256Hex(text);
          const revKey = `${subdir}/${relPath}`;
          const lines = text.split(/\r\n?|\n/u);
          const redactedLines = redactMemorySecretsPreservingLines(text).text.split(/\r\n?|\n/u);
          const normRel = relPath.replace(/\\/gu, "/");
          const isEntityOrPlaybookFile =
            normRel.toLowerCase() !== "index.md" &&
            !normRel.toLowerCase().endsWith("/index.md") &&
            ((subdir === "memory" &&
              (normRel.startsWith("people/") || normRel.startsWith("groups/"))) ||
              subdir === "playbooks");
          const firstNonEmptyLine = lines.find((l) => l.trim().length > 0)?.trim() ?? "";
          const entityTitleMatchesQuery =
            isEntityOrPlaybookFile &&
            effectiveQuery !== undefined &&
            /^#\s+/u.test(firstNonEmptyLine) &&
            matchesQuery(firstNonEmptyLine, effectiveQuery);
          for (let i = 0; i < lines.length; i += 1) {
            const rawLine = lines[i]!;
            const line = rawLine.trim();
            if (!line) continue;
            // Scan Markdown headings too! Only skip auto-generated `# YYYY-MM-DD` date headers in daily logs.
            if (subdir === "memory" && /^#\s+\d{4}-\d{2}-\d{2}$/u.test(line)) continue;
            const cleaned = line.replace(/\s*<!--[^>]*-->\s*$/u, "").trim();
            const safeLine = (redactedLines[i] ?? "").trim();
            const safeCleaned = safeLine.replace(/\s*<!--[^>]*-->\s*$/u, "").trim();
            const safeExcerpt = safeCleaned || safeLine || "[REDACTED]";
            const meta =
              subdir === "memory" || subdir === "dreams" || subdir === "playbooks"
                ? parseDailyEntryMeta(line)
                : {};
            const entryId = meta.entryId ?? sha256Hex(`${relPath}|${cleaned}`).slice(0, 16);
            const handleA =
              subdir === "notes"
                ? `home_note:${relPath}:L${i + 1}`
                : subdir === "memory"
                  ? `daily_note:${binding.threadId}:${relPath}:${entryId}`
                  : subdir === "playbooks"
                    ? `playbook:${relPath}:L${i + 1}`
                    : `dream:${relPath}:L${i + 1}`;
            const handleB =
              subdir === "notes"
                ? `home_note:${relPath}`
                : subdir === "playbooks"
                  ? `playbook:${relPath}`
                  : `${subdir}/${relPath}`;
            const handleRel =
              subdir === "memory" &&
              (relPath.startsWith("people/") || relPath.startsWith("groups/"))
                ? `relationship:${relPath}`
                : subdir === "dreams" && /^\d{4}-\d{2}-\d{2}\.md$/u.test(relPath)
                  ? `dream_log:${relPath}`
                  : undefined;
            const rawLineClaimIds = Array.from(
              new Set([
                ...(meta.claimIds ?? (meta.claimId ? [meta.claimId] : [])),
                ...Array.from(line.matchAll(/\bclaim:([0-9a-f-]{36})\b/giu), (m) => m[1]!),
              ]),
            );
            const matchedLineClaimIds = rawLineClaimIds.filter((id) =>
              matchedClaimIdsLower.has(id.toLowerCase()),
            );
            const metaHandleKeys = (
              meta.handleKeys ?? (meta.handleKey ? [meta.handleKey] : [])
            ).filter((h) => !/^origin:/iu.test(h));
            const matchedMetaHandleKeys = metaHandleKeys.filter((h) => effectiveHandles.has(h));
            const queryMatchedLine = Boolean(
              effectiveQuery &&
              (matchesQuery(line, effectiveQuery) || matchesQuery(cleaned, effectiveQuery)),
            );
            const directHit =
              entityTitleMatchesQuery ||
              effectiveHandles.has(handleA) ||
              effectiveHandles.has(handleB) ||
              (handleRel !== undefined && effectiveHandles.has(handleRel)) ||
              matchedMetaHandleKeys.length > 0 ||
              queryMatchedLine;
            const hit = directHit || matchedLineClaimIds.length > 0;
            if (hit) {
              homeNoteRevisions[revKey] = fileHash;
              const allowedMetaHandles = metaHandleKeys.filter((h) => {
                if (unpreviewedLiveEvidenceHandles.has(h)) return false;
                if (
                  metaHandleKeys.length > 1 &&
                  matchedMetaHandleKeys.length > 0 &&
                  !queryMatchedLine
                ) {
                  return effectiveHandles.has(h) || matchedLiveEvidenceHandles.has(h);
                }
                return directHit || matchedLiveEvidenceHandles.has(h);
              });
              const extraHandles = Array.from(
                new Set([
                  ...allowedMetaHandles,
                  ...matchedLineClaimIds.flatMap(claimHandleVariants),
                  ...(directHit
                    ? rawLineClaimIds
                        .filter((id) => expandRolledOffNoteClaim(id.toLowerCase()))
                        .flatMap(claimHandleVariants)
                    : []),
                ]),
              );
              push({
                targetId: `home_note:${subdir}:${relPath}:${i + 1}`,
                locationKind: "home_note",
                label: `${subdir}/${relPath}:${i + 1}`,
                excerpt: safeExcerpt.slice(0, 400),
                sourceHandle: handleA,
                contentHash: fingerprintMemoryContent(cleaned || line),
                homeNoteFile: NodePath.basename(relPath),
                homeNoteSubdir: subdir,
                homeNoteRelPath: relPath,
                homeNoteLineIndex: i,
                expectedLineText: rawLine,
                ...(extraHandles.length > 0 ? { extraSourceHandles: extraHandles } : {}),
              });
            }
          }
        }
      } catch (cause) {
        if (!isMissingFileError(cause)) throw cause;
      }
    }
  } else if (scope === "side") {
    // Allow a side chat to preview & forget structured claims strictly sourced ONLY from THIS
    // side chat (never exposing Main Chat or sibling side-chat claims, and never blocking side
    // Forget if main claims.json is missing or corrupted).
    const sideClaimsStore = await store.readAllClaims(binding.id).catch(() => null);
    if (sideClaimsStore) {
      for (const claim of sideClaimsStore.claims) {
        if (claim.status === "forgotten") continue;
        if (
          claim.evidenceHandles.length === 0 ||
          !claim.evidenceHandles.every((h) => h.threadId === threadId)
        ) {
          continue;
        }
        const handleKeys = [
          `claim:${claim.claimId}`,
          `claim:${claim.claimId.toLowerCase()}`,
          `claim:${claim.claimId.toUpperCase()}`,
          ...claim.evidenceHandles.map(canonicalEvidenceHandleKey),
        ];
        const hit =
          (input.claimId !== undefined &&
            claim.claimId.toLowerCase() === input.claimId.toLowerCase()) ||
          (effectiveQuery &&
            (matchesQuery(claim.text, effectiveQuery) ||
              (claim.quote ? matchesQuery(claim.quote, effectiveQuery) : false))) ||
          handleKeys.some((h) => effectiveHandles.has(h));
        if (!hit) continue;
        const quotedText = claim.quote ? `${claim.text} (${claim.quote})` : undefined;
        const claimHashes = new Set<string>(fingerprintMemoryContentCandidates(claim.text));
        if (claim.memoryLine) {
          for (const h of fingerprintMemoryContentCandidates(claim.memoryLine)) {
            claimHashes.add(h);
          }
        }
        if (claim.quote) {
          for (const h of fingerprintMemoryContentCandidates(claim.quote)) {
            claimHashes.add(h);
          }
        }
        if (quotedText) {
          for (const h of fingerprintMemoryContentCandidates(quotedText)) {
            claimHashes.add(h);
          }
        }
        const primaryClaimHash = fingerprintMemoryContent(claim.text);
        claimHashes.delete(primaryClaimHash);
        push({
          targetId: `claim:${claim.claimId}`,
          locationKind: "claim",
          label: `Claim (${claim.kind})`,
          excerpt: claim.text.slice(0, 400),
          sourceHandle: `claim:${claim.claimId}`,
          contentHash: primaryClaimHash,
          ...(claimHashes.size > 0 ? { extraContentHashes: Array.from(claimHashes) } : {}),
          claimId: claim.claimId,
          sideClaimOriginThreadId: threadId,
          expectedClaimHash: claimFingerprint(claim.text, claim.updatedAt),
          extraSourceHandles: quotedText
            ? [...handleKeys, `claim_quote:${claim.claimId}`]
            : handleKeys,
        });
      }
    }
  }

  // 3b. Scan side-chat daily logs (`memory-state/<bindingId>/side-daily/<hash>/*.md`) for scoped side chats:
  // - Side chat caller: ONLY its own side chat daily logs.
  // - Main chat caller: all registered side chats' daily logs.
  const sideThreadsToScan: ThreadId[] =
    scope === "side" ? [threadId] : workspace.chats.map((c) => c.threadId);
  for (const sideTid of sideThreadsToScan) {
    try {
      const memDir = await sideChatDailyMemoryDir(stateDir, binding, sideTid, false);
      const walked = await walkPrivateMarkdownFiles(memDir, 2);
      for (const { relPath, fullPath } of walked) {
        const text = await readPrivateFile(fullPath, { maxBytes: 128 * 1024 });
        const fileHash = sha256Hex(text);
        const revKey = `side_memory/${sideTid}/${relPath}`;
        const lines = text.split(/\r\n?|\n/u);
        const redactedLines = redactMemorySecretsPreservingLines(text).text.split(/\r\n?|\n/u);
        for (let i = 0; i < lines.length; i += 1) {
          const rawLine = lines[i]!;
          const line = rawLine.trim();
          if (!line || /^#\s+\d{4}-\d{2}-\d{2}$/u.test(line)) continue;
          const cleaned = line.replace(/\s*<!--[^>]*-->\s*$/u, "").trim();
          const safeLine = (redactedLines[i] ?? "").trim();
          const safeCleaned = safeLine.replace(/\s*<!--[^>]*-->\s*$/u, "").trim();
          const safeExcerpt = safeCleaned || safeLine || "[REDACTED]";
          const meta = parseDailyEntryMeta(line);
          const entryId = meta.entryId ?? sha256Hex(`${relPath}|${cleaned}`).slice(0, 16);
          const handleA = `daily_note:${sideTid}:${relPath}:${entryId}`;
          const metaHandleKeys = (
            meta.handleKeys ?? (meta.handleKey ? [meta.handleKey] : [])
          ).filter((h) => !/^origin:/iu.test(h));
          const matchedMetaHandleKeys = metaHandleKeys.filter((h) => effectiveHandles.has(h));
          const queryMatchedSideLine = Boolean(
            effectiveQuery &&
            (matchesQuery(line, effectiveQuery) || matchesQuery(cleaned, effectiveQuery)),
          );
          const hit =
            effectiveHandles.has(handleA) ||
            matchedMetaHandleKeys.length > 0 ||
            queryMatchedSideLine;
          if (hit) {
            homeNoteRevisions[revKey] = fileHash;
            const sideExtraHandles = metaHandleKeys.filter((h) => {
              if (unpreviewedLiveEvidenceHandles.has(h)) return false;
              if (
                metaHandleKeys.length > 1 &&
                matchedMetaHandleKeys.length > 0 &&
                !queryMatchedSideLine
              ) {
                return effectiveHandles.has(h);
              }
              return true;
            });
            push({
              targetId: `side_memory:${sideTid}:${relPath}:${i + 1}`,
              locationKind: "home_note",
              label: `memory/${relPath}:${i + 1}`,
              excerpt: safeExcerpt.slice(0, 400),
              sourceHandle: handleA,
              contentHash: fingerprintMemoryContent(cleaned || line),
              homeNoteFile: NodePath.basename(relPath),
              homeNoteSubdir: "side_memory",
              homeNoteRelPath: relPath,
              homeNoteThreadId: sideTid,
              homeNoteLineIndex: i,
              expectedLineText: rawLine,
              ...(sideExtraHandles.length > 0 ? { extraSourceHandles: sideExtraHandles } : {}),
            });
          }
        }
      }
    } catch (cause) {
      if (!isMissingFileError(cause)) throw cause;
    }
  }

  // 4. Scan private notes across scoped conversations (side chat: ONLY itself; main: all)
  const journalSequences: Record<string, number> = {};
  for (const conv of convList) {
    journalSequences[conv.threadId] = conv.sequence;
    for (const note of conv.notes) {
      const noteHandle = `note:${conv.threadId}:${note.id}`;
      const msgHandle =
        note.source.kind === "message"
          ? `message:${note.source.threadId}:${note.source.messageId}`
          : `task:${note.source.taskId}`;
      const hit =
        (effectiveQuery && matchesQuery(note.summary, effectiveQuery)) ||
        effectiveHandles.has(noteHandle) ||
        effectiveHandles.has(msgHandle);
      if (hit) {
        const noteHashes = fingerprintMemoryContentCandidates(note.summary);
        push({
          targetId: `private_note:${conv.threadId}:${note.id}`,
          locationKind: "private_note",
          label: "Private note",
          excerpt: note.summary.slice(0, 400),
          sourceHandle: noteHandle,
          contentHash: noteHashes[0]!,
          ...(noteHashes.length > 1 ? { extraContentHashes: noteHashes.slice(1) } : {}),
          privateNoteId: note.id,
          privateNoteThreadId: conv.threadId,
          expectedNoteSummary: note.summary,
          extraSourceHandles: unpreviewedLiveEvidenceHandles.has(msgHandle)
            ? [noteHandle]
            : [noteHandle, msgHandle],
        });
      }
    }
    // 4b. Scan derived Feed briefs & Ideas in scoped conversations (reconciling any crash-pending
    // edition provenance first, and failing closed if taste provenance is unreadable!).
    await proactiveEditionsStore(stateDir, binding, conv.threadId).read(conv.sequence);
    const taste = await feedTasteFile(stateDir, binding, conv.threadId).read();
    const provenanceByItemId = new Map(
      (taste.editorialProvenance ?? []).map((row) => [row.itemId, row] as const),
    );
    const enrichmentByItemId = new Map(
      (taste.feedEnrichment ?? []).map((row) => [row.itemId, row] as const),
    );
    const expandProvHandles = (
      prov:
        | (typeof taste.editorialProvenance extends readonly (infer T)[] | undefined ? T : never)
        | undefined,
    ) =>
      prov
        ? Array.from(
            new Set([
              `message:${conv.threadId}:${prov.requestMessageId}`,
              `message:${conv.threadId}:${prov.answerMessageId}`,
              ...(prov.extraMessageIds ?? []).flatMap((mid) => [
                `message:${conv.threadId}:${mid}`,
                `chat:${conv.threadId}:${mid}`,
              ]),
            ]),
          )
        : [];
    for (const item of conv.feed) {
      const feedHandle = `brief:${conv.threadId}:${item.id}`;
      const srcHandle =
        item.source.kind === "message"
          ? `message:${item.source.threadId}:${item.source.messageId}`
          : item.source.kind === "task"
            ? `task:${item.source.taskId}`
            : `news:${item.source.topicId}`;
      const prov = provenanceByItemId.get(item.id);
      const provHandles = expandProvHandles(prov);
      const enrich = enrichmentByItemId.get(item.id);
      const enrichText = [
        enrich?.kicker,
        enrich?.whyDidISeeThis,
        ...(enrich?.sources?.map((s) => s.title) ?? []),
      ]
        .filter(Boolean)
        .join(" ");
      const combined = item.detail ? `${item.title} ${item.detail}` : item.title;
      const hit =
        (effectiveQuery &&
          (matchesQuery(combined, effectiveQuery) ||
            (enrichText.length > 0 && matchesQuery(enrichText, effectiveQuery)))) ||
        effectiveHandles.has(feedHandle) ||
        effectiveHandles.has(srcHandle) ||
        provHandles.some((h) => effectiveHandles.has(h));
      if (hit) {
        const feedHashes = fingerprintMemoryContentCandidates(combined);
        push({
          targetId: `feed_item:${conv.threadId}:${item.id}`,
          locationKind: "private_note",
          label: "Feed brief",
          excerpt: combined.slice(0, 400),
          sourceHandle: feedHandle,
          contentHash: feedHashes[0]!,
          ...(feedHashes.length > 1 ? { extraContentHashes: feedHashes.slice(1) } : {}),
          journalFeedItemId: item.id,
          privateNoteThreadId: conv.threadId,
          extraSourceHandles: [
            feedHandle,
            ...(unpreviewedLiveEvidenceHandles.has(srcHandle) ? [] : [srcHandle]),
            ...provHandles.filter((h) => !unpreviewedLiveEvidenceHandles.has(h)),
          ],
        });
      }
    }
    for (const item of conv.ideas) {
      const ideaHandle = `idea:${conv.threadId}:${item.id}`;
      const srcHandle =
        item.source.kind === "message"
          ? `message:${item.source.threadId}:${item.source.messageId}`
          : item.source.kind === "task"
            ? `task:${item.source.taskId}`
            : `news:${item.source.topicId}`;
      const prov = provenanceByItemId.get(item.id);
      const provHandles = expandProvHandles(prov);
      const combined = item.detail ? `${item.title} ${item.detail}` : item.title;
      const hit =
        (effectiveQuery && matchesQuery(combined, effectiveQuery)) ||
        effectiveHandles.has(ideaHandle) ||
        effectiveHandles.has(srcHandle) ||
        provHandles.some((h) => effectiveHandles.has(h));
      if (hit) {
        const ideaHashes = fingerprintMemoryContentCandidates(combined);
        push({
          targetId: `idea_item:${conv.threadId}:${item.id}`,
          locationKind: "private_note",
          label: "Suggested idea",
          excerpt: combined.slice(0, 400),
          sourceHandle: ideaHandle,
          contentHash: ideaHashes[0]!,
          ...(ideaHashes.length > 1 ? { extraContentHashes: ideaHashes.slice(1) } : {}),
          journalIdeaItemId: item.id,
          privateNoteThreadId: conv.threadId,
          extraSourceHandles: [
            ideaHandle,
            ...(unpreviewedLiveEvidenceHandles.has(srcHandle) ? [] : [srcHandle]),
            ...provHandles.filter((h) => !unpreviewedLiveEvidenceHandles.has(h)),
          ],
        });
      }
    }
  }

  // 5. Scan confirmed shared summaries, saved excerpts, goals (main only), and scoped results.
  if (scope === "main") {
    for (const item of shared.shared) {
      const handle = `summary:${item.id}`;
      const hit =
        (effectiveQuery && matchesQuery(item.summary, effectiveQuery)) ||
        effectiveHandles.has(handle);
      if (hit) {
        push({
          targetId: `shared_summary:${item.id}`,
          locationKind: "shared_summary",
          label: "Shared summary",
          excerpt: item.summary.slice(0, 400),
          sourceHandle: handle,
          contentHash: fingerprintMemoryContent(item.summary),
          sharedSummaryId: item.id,
          expectedSharedSummary: item.summary,
        });
      }
    }
    for (let idx = 0; idx < workspace.saved.length; idx += 1) {
      const item = workspace.saved[idx]!;
      const savedRef = stableSavedExcerptRef(item.source, item.text);
      const legacyRef = `saved_excerpt:${idx}`;
      const srcHandle =
        item.source.kind === "message"
          ? `message:${item.source.threadId}:${item.source.messageId}`
          : `task:${item.source.taskId}`;
      const hit =
        effectiveHandles.has(savedRef) ||
        effectiveHandles.has(legacyRef) ||
        effectiveHandles.has(srcHandle) ||
        (effectiveQuery && matchesQuery(item.text, effectiveQuery));
      if (hit) {
        const savedHashes = fingerprintMemoryContentCandidates(item.text);
        push({
          targetId: `saved_excerpt:${savedRef}`,
          locationKind: "shared_summary",
          label: "Saved excerpt",
          excerpt: item.text.slice(0, 400),
          sourceHandle: savedRef,
          contentHash: savedHashes[0]!,
          ...(savedHashes.length > 1 ? { extraContentHashes: savedHashes.slice(1) } : {}),
          workspaceSavedRef: savedRef,
          extraSourceHandles: unpreviewedLiveEvidenceHandles.has(srcHandle)
            ? [savedRef]
            : [savedRef, srcHandle],
        });
      }
    }
    for (const goal of workspace.goals) {
      const rawText = goal.detail ? `${goal.title}: ${goal.detail}` : goal.title;
      const goalRef = `goal:${goal.id}`;
      const hit =
        effectiveHandles.has(goalRef) || (effectiveQuery && matchesQuery(rawText, effectiveQuery));
      if (hit) {
        const goalHashes = fingerprintMemoryContentCandidates(rawText);
        push({
          targetId: `goal:${goal.id}`,
          locationKind: "shared_summary",
          label: "Goal",
          excerpt: rawText.slice(0, 400),
          sourceHandle: goalRef,
          contentHash: goalHashes[0]!,
          ...(goalHashes.length > 1 ? { extraContentHashes: goalHashes.slice(1) } : {}),
          workspaceGoalId: goal.id,
          extraSourceHandles: [goalRef],
        });
      }
    }
  }
  if (workspace.results) {
    for (const item of workspace.results) {
      if (scope === "side" && item.threadId !== threadId) continue;
      const rawText = item.preview ? `${item.title}: ${item.preview}` : item.title;
      const resRef = `result:${item.id}`;
      const hit =
        effectiveHandles.has(resRef) || (effectiveQuery && matchesQuery(rawText, effectiveQuery));
      if (hit) {
        const resHashes = fingerprintMemoryContentCandidates(rawText);
        push({
          targetId: `result:${item.threadId}:${item.id}`,
          locationKind: "private_note",
          label: "Saved result",
          excerpt: rawText.slice(0, 400),
          sourceHandle: resRef,
          contentHash: resHashes[0]!,
          ...(resHashes.length > 1 ? { extraContentHashes: resHashes.slice(1) } : {}),
          workspaceResultId: item.id,
          workspaceResultThreadId: item.threadId,
          extraSourceHandles: [resRef],
        });
      }
    }
  }

  // 6. Scan pending Dreaming conflicts (main chat only)
  if (scope === "main" && manifest) {
    for (const conflict of manifest.pendingConflicts) {
      const conflictHandles = conflict.evidenceHandles.map(canonicalEvidenceHandleKey);
      const hit =
        (conflict.existingClaimId !== undefined && conflict.existingClaimId === input.claimId) ||
        (effectiveQuery &&
          (matchesQuery(conflict.candidateText, effectiveQuery) ||
            matchesQuery(conflict.currentText, effectiveQuery))) ||
        conflictHandles.some((h) => effectiveHandles.has(h));
      if (hit) {
        const conflictHashes = fingerprintMemoryContentCandidates(conflict.candidateText);
        const primaryConflictHash = conflictHashes[0]!;
        const extraConflictHashes = conflictHashes.slice(1);
        push({
          targetId: `pending_conflict:${conflict.conflictId}`,
          locationKind: "pending_conflict",
          label: "Pending conflict",
          excerpt: conflict.candidateText.slice(0, 400),
          sourceHandle: `conflict:${conflict.conflictId}`,
          contentHash: primaryConflictHash,
          ...(extraConflictHashes.length > 0 ? { extraContentHashes: extraConflictHashes } : {}),
          conflictId: conflict.conflictId,
          extraSourceHandles: conflictHandles,
        });
      }
    }
  }

  // 7. If an explicit authorized `chat:<thread>:<msg>` or `message:<thread>:<msg>` handle was
  // verified above, ALWAYS propagate all paired exchange handles onto targets (or emit a
  // recall-suppression target if no derived records matched) so forgetting either half
  // suppresses the full exchange even when derivative targets already exist!
  if (authorizedChatRef && verifiedAuthorizedChat?.exists) {
    if (targets.length === 0) {
      push({
        targetId: `chat_exclusion:${authorizedChatRef.threadId}:${authorizedChatRef.messageId}`,
        locationKind: "private_note",
        label: "Chat recall exclusion",
        excerpt: "Exclude chat message from memory recall",
        sourceHandle: authorizedChatRef.messageHandle,
        contentHash: fingerprintSourceHandle(authorizedChatRef.messageHandle),
        extraSourceHandles: verifiedChatAllHandles,
      });
    } else if (verifiedChatAllHandles.length > 0) {
      const firstTarget = targets[0]!;
      targets[0] = {
        ...firstTarget,
        extraSourceHandles: Array.from(
          new Set([...(firstTarget.extraSourceHandles ?? []), ...verifiedChatAllHandles]),
        ),
      };
    }
  }

  const nowMs = Date.parse(nowIso);
  const planId = NodeCrypto.randomUUID();
  const plan: PavraMemoryForgetPlan = {
    planId,
    createdAt: nowIso,
    expiresAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs + FORGET_PLAN_TTL_MS)),
    ...(effectiveQuery ? { query: effectiveQuery.slice(0, 240) } : {}),
    targets: targets.map(
      ({ targetId, locationKind, label, excerpt, sourceHandle, contentHash }) => ({
        targetId,
        locationKind,
        label,
        excerpt: redactMemorySecrets(excerpt).text.slice(0, 400),
        ...(sourceHandle ? { sourceHandle } : {}),
        contentHash,
      }),
    ),
    ...(totalMatched > targets.length ? { truncated: true, totalMatched } : { totalMatched }),
  };

  return {
    bindingId: binding.id,
    threadId,
    scope,
    memoryBaseRevision: diskMemory.revision,
    homeNoteRevisions,
    journalSequences,
    sharedSequence: shared.sequence,
    workspaceRevision: workspace.revision,
    plan,
    targets,
  };
}

export async function executeForgetSweep(input: {
  readonly stateDir: string;
  readonly binding: Binding;
  readonly storedPlan: StoredForgetPlan;
  readonly targetIds: readonly string[];
  readonly nowIso: string;
  readonly removeJournalTargets?: (request: JournalForgetRequest) => Promise<JournalForgetResult>;
  readonly removeWorkspaceTargets?: (
    request: WorkspaceForgetRequest,
  ) => Promise<WorkspaceForgetResult>;
  readonly restoreWorkspaceTargets?: (rollback: WorkspaceForgetRollback) => Promise<void>;
}): Promise<PavraMemoryForgetReceipt> {
  const { stateDir, binding, storedPlan, nowIso } = input;
  const selectedIds = new Set(input.targetIds);
  const selected = storedPlan.targets.filter((t) => selectedIds.has(t.targetId));
  // Fail closed when the caller passes unknown/stale targetIds instead of returning a 0-removal success!
  if (selected.length === 0 || selected.length !== selectedIds.size) {
    throw stalePreviewError("One or more selected forget targets do not match this preview.");
  }

  const savedExcerptTargets = selected.filter(
    (t) => t.workspaceSavedRef !== undefined && storedPlan.scope === "main",
  );
  const goalTargets = selected.filter(
    (t) => t.workspaceGoalId !== undefined && storedPlan.scope === "main",
  );
  const resultTargets = selected.filter(
    (t) =>
      t.workspaceResultId !== undefined &&
      t.workspaceResultThreadId !== undefined &&
      (storedPlan.scope === "main" || t.workspaceResultThreadId === storedPlan.threadId),
  );
  const savedRefsToRemove = new Set(savedExcerptTargets.map((t) => t.workspaceSavedRef!));
  const goalIdsToRemove = new Set(goalTargets.map((t) => t.workspaceGoalId!));
  const resultIdsByThread = new Map<ThreadId, Set<string>>();
  for (const target of resultTargets) {
    let set = resultIdsByThread.get(target.workspaceResultThreadId!);
    if (!set) {
      set = new Set();
      resultIdsByThread.set(target.workspaceResultThreadId!, set);
    }
    set.add(target.workspaceResultId!);
  }
  const hasWorkspaceTargets =
    savedRefsToRemove.size > 0 || goalIdsToRemove.size > 0 || resultIdsByThread.size > 0;

  const memoryLineTargets = selected.filter(
    (t) =>
      t.locationKind === "memory_line" &&
      t.memoryLineIndex !== undefined &&
      storedPlan.scope === "main",
  );
  const historicalVersionTargets = selected.filter(
    (t) =>
      t.locationKind === "memory_line" &&
      t.historicalVersionId !== undefined &&
      storedPlan.scope === "main",
  );
  const claimTargets = selected.filter(
    (t) =>
      t.locationKind === "claim" &&
      t.claimId !== undefined &&
      (storedPlan.scope === "main" || t.sideClaimOriginThreadId === storedPlan.threadId),
  );
  const homeNoteTargets = selected.filter(
    (t) =>
      t.locationKind === "home_note" &&
      t.homeNoteFile !== undefined &&
      t.homeNoteLineIndex !== undefined &&
      isSafeTextNoteFilename(NodePath.basename(t.homeNoteFile)) &&
      (storedPlan.scope === "main" ||
        (t.homeNoteSubdir === "side_memory" && t.homeNoteThreadId === storedPlan.threadId)),
  );
  const privateNoteTargets = selected.filter(
    (t) =>
      t.locationKind === "private_note" &&
      t.privateNoteId !== undefined &&
      t.privateNoteThreadId !== undefined &&
      (storedPlan.scope === "main" || t.privateNoteThreadId === storedPlan.threadId),
  );
  const feedItemTargets = selected.filter(
    (t) =>
      t.locationKind === "private_note" &&
      t.journalFeedItemId !== undefined &&
      t.privateNoteThreadId !== undefined &&
      (storedPlan.scope === "main" || t.privateNoteThreadId === storedPlan.threadId),
  );
  const ideaItemTargets = selected.filter(
    (t) =>
      t.locationKind === "private_note" &&
      t.journalIdeaItemId !== undefined &&
      t.privateNoteThreadId !== undefined &&
      (storedPlan.scope === "main" || t.privateNoteThreadId === storedPlan.threadId),
  );
  const sharedSummaryTargets = selected.filter(
    (t) =>
      t.locationKind === "shared_summary" &&
      t.sharedSummaryId !== undefined &&
      storedPlan.scope === "main",
  );
  const conflictTargets = selected.filter(
    (t) =>
      t.locationKind === "pending_conflict" &&
      t.conflictId !== undefined &&
      storedPlan.scope === "main",
  );

  const buildProposedExclusions = (
    exclusionsStore: Awaited<ReturnType<ReturnType<typeof memoryVersionStore>["readExclusions"]>>,
    claimsStore: Awaited<ReturnType<ReturnType<typeof memoryVersionStore>["readClaims"]>>,
    claimMetaEntries: Awaited<
      ReturnType<ReturnType<typeof memoryVersionStore>["readClaimMetaEntries"]>
    >,
    exclusionScopeKey: string,
  ): MemoryExclusionEntry[] => {
    const newExclusions: MemoryExclusionEntry[] = [];
    const seenContent = new Set(
      exclusionsStore.exclusions
        .filter((e) => e.contentHash && e.scopeKey === exclusionScopeKey)
        .map((e) => e.contentHash!),
    );
    const seenHandles = new Set(
      exclusionsStore.exclusions
        .filter((e) => e.sourceHandleHash && e.scopeKey === exclusionScopeKey)
        .map((e) => e.sourceHandleHash!),
    );
    const legacyHashes = new Set(
      exclusionsStore.exclusions
        .filter((e) => e.contentHash && e.normalizedV2 !== true && e.scopeKey === exclusionScopeKey)
        .map((e) => e.contentHash!),
    );
    const addContentHash = (hash: string) => {
      if (seenContent.has(hash)) return false;
      seenContent.add(hash);
      newExclusions.push({
        id: NodeCrypto.randomUUID(),
        scopeKey: exclusionScopeKey,
        contentHash: hash,
        normalizedV2: true,
        createdAt: nowIso,
      });
      return true;
    };
    const addHandleHash = (hash: string) => {
      if (seenHandles.has(hash)) return false;
      seenHandles.add(hash);
      newExclusions.push({
        id: NodeCrypto.randomUUID(),
        scopeKey: exclusionScopeKey,
        sourceHandleHash: hash,
        createdAt: nowIso,
      });
      return true;
    };
    const addQuoteVariants = (rawQuote: string) => {
      let added = false;
      const trimmed = rawQuote.trim();
      if (!trimmed) return false;
      for (const h of fingerprintMemoryContentCandidates(trimmed)) {
        if (addContentHash(h)) added = true;
      }
      const singleLine = trimmed.replace(/\r?\n/gu, " ").trim();
      for (const limit of [200, 240]) {
        if (singleLine.length > limit) {
          const prefix = singleLine.slice(0, limit).trim();
          if (prefix && addContentHash(fingerprintDailyQuotePrefix(prefix))) {
            added = true;
          }
        }
      }
      return added;
    };
    const addContentVariants = (
      raw: string,
      opts?: { readonly allowDailyQuotePrefix?: boolean },
    ) => {
      let added = false;
      const trimmed = raw.trim();
      if (!trimmed) return false;
      for (const h of fingerprintMemoryContentCandidates(trimmed)) {
        if (addContentHash(h)) added = true;
      }
      if (opts?.allowDailyQuotePrefix) {
        const stripped = trimmed
          .replace(/\s*<!--[^>]*-->\s*$/u, "")
          .replace(/^(?:[-*+•]\s+|\d+[.)]\s+)/u, "")
          .trim();
        const dailyMatch = /^\[\d{2}:\d{2}:\d{2}\]\s+\([^)]+\)\s+(.+)$/u.exec(stripped);
        const dailyBody = dailyMatch?.[1]?.trim() ?? "";
        if (dailyBody.endsWith('"')) {
          for (const q of extractDailyQuoteCandidates(dailyBody)) {
            if (addQuoteVariants(q)) added = true;
          }
        }
      }
      return added;
    };
    for (const target of selected) {
      const handles = new Set<string>();
      if (
        target.sourceHandle &&
        !/^memory:L\d+$/u.test(target.sourceHandle) &&
        !/^origin:/iu.test(target.sourceHandle)
      ) {
        handles.add(target.sourceHandle);
      }
      for (const h of target.extraSourceHandles ?? []) {
        if (!/^memory:L\d+$/u.test(h) && !/^origin:/iu.test(h)) handles.add(h);
      }
      addContentHash(target.contentHash);
      for (const extraHash of target.extraContentHashes ?? []) {
        addContentHash(extraHash);
      }
      const isDailyTarget =
        target.homeNoteSubdir === "memory" || target.homeNoteSubdir === "side_memory";
      if (target.expectedLineText) {
        addContentVariants(target.expectedLineText, { allowDailyQuotePrefix: isDailyTarget });
      }
      if (target.expectedNoteSummary) {
        addContentVariants(target.expectedNoteSummary);
      }
      if (target.expectedSharedSummary) {
        addContentVariants(target.expectedSharedSummary);
      }
      if (target.claimId) {
        addHandleHash(fingerprintSourceHandle(`claim:${target.claimId}`));
        const lowerClaimId = target.claimId.toLowerCase();
        if (lowerClaimId !== target.claimId) {
          addHandleHash(fingerprintSourceHandle(`claim:${lowerClaimId}`));
        }
        const matchedClaim = claimsStore.claims.find(
          (c) => c.claimId.toLowerCase() === lowerClaimId,
        );
        if (matchedClaim) {
          addContentVariants(matchedClaim.text);
          if (matchedClaim.memoryLine) {
            addContentVariants(matchedClaim.memoryLine);
          }
          if (matchedClaim.quote) {
            addQuoteVariants(matchedClaim.quote);
            addContentVariants(`${matchedClaim.text} (${matchedClaim.quote})`);
          }
        }
      }
      for (const rawHandle of handles) {
        addHandleHash(fingerprintSourceHandle(rawHandle));
      }
    }
    // Expand the full forward + reverse linked exclusion closure across claims & claim-meta BEFORE
    // capacity validation so a near-full store never partially mutates before recovery expands!
    if (
      storedPlan.scope === "main" &&
      (claimsStore.claims.length > 0 || claimMetaEntries.length > 0)
    ) {
      let grew = true;
      while (grew) {
        grew = false;
        const currentLookup = {
          contentHashes: seenContent,
          ...(legacyHashes.size > 0 ? { legacyContentHashes: legacyHashes } : {}),
          sourceHandleHashes: seenHandles,
        };
        for (const claim of claimsStore.claims) {
          if (!isClaimExcluded(claim, currentLookup)) continue;
          for (const ch of claimIdHandleHashes(claim.claimId)) {
            if (addHandleHash(ch)) grew = true;
          }
          if (addContentVariants(claim.text)) grew = true;
          if (claim.memoryLine && addContentVariants(claim.memoryLine)) grew = true;
          if (claim.quote) {
            if (addQuoteVariants(claim.quote)) grew = true;
            if (addContentVariants(`${claim.text} (${claim.quote})`)) grew = true;
          }
        }
        for (const entry of claimMetaEntries) {
          const claimHandleHashes = claimIdHandleHashes(entry.claimId);
          const matched =
            claimHandleHashes.some((h) => seenHandles.has(h)) ||
            (entry.textHash !== undefined && seenContent.has(entry.textHash)) ||
            (entry.bulletTextHash !== undefined && seenContent.has(entry.bulletTextHash)) ||
            (entry.memoryLine !== undefined &&
              matchesExcludedContentHash(
                entry.memoryLine,
                seenContent,
                legacyHashes.size > 0 ? legacyHashes : undefined,
              ));
          if (!matched) continue;
          for (const ch of claimHandleHashes) {
            if (addHandleHash(ch)) grew = true;
          }
          if (entry.textHash && addContentHash(entry.textHash)) grew = true;
          if (entry.bulletTextHash && addContentHash(entry.bulletTextHash)) grew = true;
          if (entry.memoryLine && addContentVariants(entry.memoryLine)) grew = true;
        }
      }
    }
    return newExclusions;
  };

  // Pre-flight validate memory/journal/exclusion targets BEFORE mutating workspace items so
  // stale previews or capacity limits reject cleanly while preserving the acyclic lock order
  // (Assistant.serial [3] -> withBindingMemoryLock [4] -> Journal.serial [5] -> leaf locks [6]).
  if (hasWorkspaceTargets) {
    await withBindingMemoryLock(stateDir, binding.id, async () => {
      const store = memoryVersionStore(stateDir);
      const isMainScope = storedPlan.scope === "main";
      if (isMainScope) {
        await store.recoverPendingOnly(binding);
      }
      const disk =
        isMainScope && memoryLineTargets.length > 0 ? await store.readDiskMemory(binding) : null;
      const manifest = isMainScope
        ? await store.readManifestOrDefault(binding.id)
        : {
            version: 1 as const,
            bindingId: binding.id,
            memoryPaused: false,
            currentRevision: "",
            activeVersionId: null,
            versions: [],
            pendingConflicts: [],
            dreaming: {
              cursorAt: null,
              cursorSeq: 0,
              lastRunAt: null,
              lastRunSummary: null,
              dailyRunDate: null,
              dailyRunCount: 0,
              rejectedCandidates: [],
            },
          };
      const claimsStore = isMainScope
        ? await store.readAllClaims(binding.id)
        : claimTargets.length > 0
          ? await store
              .readAllClaims(binding.id)
              .catch(() => ({ version: 1 as const, bindingId: binding.id, claims: [] }))
          : { version: 1 as const, bindingId: binding.id, claims: [] };
      const claimMetaEntries = isMainScope ? await store.readClaimMetaEntries(binding.id) : [];
      const exclusionsStore = isMainScope
        ? await store.readExclusions(binding.id)
        : {
            version: 1 as const,
            bindingId: binding.id,
            exclusions: (await store.readSideExclusions(binding.id)).exclusions,
          };
      const exclusionScopeKey =
        storedPlan.scope === "side" ? `thread:${storedPlan.threadId}` : `binding:${binding.id}`;
      const proposedExclusions = buildProposedExclusions(
        exclusionsStore,
        claimsStore,
        claimMetaEntries,
        exclusionScopeKey,
      );
      const preflightSideEpochThreadIds: string[] = [];
      if (
        storedPlan.scope === "side" &&
        selected.length > 0 &&
        !(memoryLineTargets.length > 0 && disk !== null)
      ) {
        preflightSideEpochThreadIds.push(storedPlan.threadId);
      } else if (storedPlan.scope === "main" && selected.length > 0) {
        const affected = new Set<string>();
        for (const target of selected) {
          if (target.privateNoteThreadId && target.privateNoteThreadId !== binding.threadId) {
            affected.add(target.privateNoteThreadId);
          }
          if (target.homeNoteThreadId && target.homeNoteThreadId !== binding.threadId) {
            affected.add(target.homeNoteThreadId);
          }
          if (
            target.workspaceResultThreadId &&
            target.workspaceResultThreadId !== binding.threadId
          ) {
            affected.add(target.workspaceResultThreadId);
          }
        }
        preflightSideEpochThreadIds.push(...affected);
      }
      if (proposedExclusions.length > 0 || preflightSideEpochThreadIds.length > 0) {
        const newlyRequestedHashes = new Set(
          proposedExclusions.flatMap((e) => (e.contentHash ? [e.contentHash] : [])),
        );
        await store.validateExclusionsCapacity(
          {
            ...exclusionsStore,
            exclusions: [...proposedExclusions, ...exclusionsStore.exclusions],
          },
          {
            extraProtectedContentHashes: newlyRequestedHashes,
            sideOnly: !isMainScope,
            ...(preflightSideEpochThreadIds.length > 0
              ? { bumpSideEpochThreadIds: preflightSideEpochThreadIds }
              : {}),
          },
        );
      }
      if (memoryLineTargets.length > 0 && disk !== null) {
        if (disk.revision !== storedPlan.memoryBaseRevision) {
          throw stalePreviewError("MEMORY.md changed since this forget preview was created.");
        }
        const currentLines = disk.content.split(/\r\n?|\n/u);
        for (const target of memoryLineTargets) {
          const currentLine = currentLines[target.memoryLineIndex!];
          if (
            currentLine === undefined ||
            (target.expectedLineText !== undefined && currentLine !== target.expectedLineText) ||
            fingerprintMemoryContent(currentLine) !== target.contentHash
          ) {
            throw stalePreviewError("A selected MEMORY.md line changed since preview.");
          }
        }
      }
      if (claimTargets.length > 0) {
        const claimMap = new Map(claimsStore.claims.map((c) => [c.claimId, c]));
        for (const target of claimTargets) {
          const current = claimMap.get(target.claimId!);
          if (
            !current ||
            current.status === "forgotten" ||
            (target.expectedClaimHash !== undefined &&
              claimFingerprint(current.text, current.updatedAt) !== target.expectedClaimHash)
          ) {
            throw stalePreviewError("A selected memory item changed since preview.");
          }
        }
      }
      if (conflictTargets.length > 0) {
        const conflictIds = new Set(manifest.pendingConflicts.map((c) => c.conflictId));
        for (const target of conflictTargets) {
          if (!conflictIds.has(target.conflictId!)) {
            throw stalePreviewError("A selected pending conflict was already resolved.");
          }
        }
      }
      if (homeNoteTargets.length > 0) {
        const homeDir = assistantHome(stateDir, "personal").directory(binding);
        for (const target of homeNoteTargets) {
          const subdir = target.homeNoteSubdir ?? "notes";
          const relPath = target.homeNoteRelPath ?? target.homeNoteFile!;
          const revKey =
            subdir === "side_memory"
              ? `side_memory/${target.homeNoteThreadId!}/${relPath}`
              : `${subdir}/${relPath}`;
          let filePath: string;
          if (subdir === "standing") {
            filePath = NodePath.join(homeDir, relPath);
          } else if (subdir === "side_memory") {
            const memDir = await sideChatDailyMemoryDir(
              stateDir,
              binding,
              target.homeNoteThreadId!,
              false,
            );
            filePath = NodePath.join(memDir, relPath);
          } else {
            const targetDir =
              subdir === "notes"
                ? await ensureHomeNotesDirChain(stateDir, binding)
                : NodePath.join(homeDir, subdir);
            filePath = NodePath.join(targetDir, relPath);
          }
          const text = await readPrivateFile(filePath, { maxBytes: 128 * 1024 }).catch((cause) => {
            if (isMissingFileError(cause))
              throw stalePreviewError(`${revKey} changed since preview.`);
            throw cause;
          });
          const expectedFileHash =
            storedPlan.homeNoteRevisions[revKey] ??
            storedPlan.homeNoteRevisions[target.homeNoteFile!];
          if (!expectedFileHash || sha256Hex(text) !== expectedFileHash) {
            throw stalePreviewError(`${revKey} changed since preview.`);
          }
        }
      }
      for (const target of [...privateNoteTargets, ...feedItemTargets, ...ideaItemTargets]) {
        const convThreadId = target.privateNoteThreadId!;
        const conv = await conversationFile(stateDir, binding, convThreadId).read();
        const expectedSeq = storedPlan.journalSequences[convThreadId];
        if (expectedSeq === undefined || conv.sequence !== expectedSeq) {
          throw stalePreviewError("Private notes changed since preview.");
        }
      }
      if (sharedSummaryTargets.length > 0) {
        const common = await sharedFile(stateDir, binding).read();
        if (common.sequence !== storedPlan.sharedSequence) {
          throw stalePreviewError("Shared summaries changed since preview.");
        }
      }
    });
  }

  // Mutate workspace before `withBindingMemoryLock` to preserve `serial -> withBindingMemoryLock`
  // lock order. Snapshot removed items so pre-mutation validation failures compensate cleanly.
  let workspaceRemovedShared = 0;
  let workspaceRemovedPrivate = 0;
  let workspaceRollbackState: WorkspaceForgetRollback | null = null;
  if (hasWorkspaceTargets) {
    const wsStore = assistantWorkspaceStore(stateDir);
    const liveWorkspace = await wsStore.read(binding);
    if (
      storedPlan.workspaceRevision !== undefined &&
      liveWorkspace.revision !== storedPlan.workspaceRevision
    ) {
      throw stalePreviewError("Workspace items changed since preview.");
    }
    const existingSavedRefs = new Map(
      liveWorkspace.saved.map((item) => [stableSavedExcerptRef(item.source, item.text), item]),
    );
    for (const target of savedExcerptTargets) {
      if (!existingSavedRefs.has(target.workspaceSavedRef!)) {
        throw stalePreviewError("A selected saved excerpt was already removed.");
      }
    }
    const existingGoals = new Map(liveWorkspace.goals.map((g) => [g.id, g] as const));
    for (const target of goalTargets) {
      const currentGoal = existingGoals.get(target.workspaceGoalId!);
      if (!currentGoal) {
        throw stalePreviewError("A selected goal was already removed.");
      }
      const rawText = currentGoal.detail
        ? `${currentGoal.title}: ${currentGoal.detail}`
        : currentGoal.title;
      if (fingerprintMemoryContent(rawText) !== target.contentHash) {
        throw stalePreviewError("A selected goal changed since preview.");
      }
    }
    const existingResults = new Map(
      (liveWorkspace.results ?? []).map((r) => [`${r.threadId}:${r.id}`, r] as const),
    );
    for (const target of resultTargets) {
      const currentResult = existingResults.get(
        `${target.workspaceResultThreadId!}:${target.workspaceResultId!}`,
      );
      if (!currentResult) {
        throw stalePreviewError("A selected saved result was already removed.");
      }
      const rawText = currentResult.preview
        ? `${currentResult.title}: ${currentResult.preview}`
        : currentResult.title;
      if (fingerprintMemoryContent(rawText) !== target.contentHash) {
        throw stalePreviewError("A selected saved result changed since preview.");
      }
    }

    const snapRemovedSaved = liveWorkspace.saved.filter((item) =>
      savedRefsToRemove.has(stableSavedExcerptRef(item.source, item.text)),
    );
    const snapRemovedGoals = liveWorkspace.goals.filter((g) => goalIdsToRemove.has(g.id));
    const snapRemovedResults = (liveWorkspace.results ?? []).filter(
      (item) => resultIdsByThread.get(item.threadId)?.has(item.id) ?? false,
    );
    const snapDetachedChildParents = liveWorkspace.goals
      .filter((g) => !goalIdsToRemove.has(g.id) && g.parentId && goalIdsToRemove.has(g.parentId))
      .map((g) => ({ id: g.id, parentId: g.parentId!, updatedAt: g.updatedAt }));
    const snapUnlinkedResultGoals = (liveWorkspace.results ?? [])
      .filter(
        (r) =>
          !(resultIdsByThread.get(r.threadId)?.has(r.id) ?? false) &&
          r.goalId &&
          goalIdsToRemove.has(r.goalId),
      )
      .map((r) => ({ threadId: r.threadId, id: r.id, goalId: r.goalId! }));
    const preGoalMeta =
      goalIdsToRemove.size > 0
        ? await goalMetaStore(stateDir)
            .read(binding.id, liveWorkspace.revision)
            .catch(() => null)
        : null;
    const snapRemovedGoalMeta = preGoalMeta
      ? preGoalMeta.entries.filter((e) => goalIdsToRemove.has(e.goalId))
      : [];
    const preRoutineLinks =
      goalIdsToRemove.size > 0
        ? await routineGoalLinksStore(stateDir)
            .read(binding)
            .catch(() => null)
        : null;
    const snapRemovedRoutineLinks = preRoutineLinks
      ? preRoutineLinks.routines.filter((r) => goalIdsToRemove.has(r.goalId))
      : [];
    const snapRemovedProposalLinks = preRoutineLinks
      ? preRoutineLinks.proposals.filter((p) => goalIdsToRemove.has(p.goalId))
      : [];

    const snapRemovedTrackingWatches = (liveWorkspace.tracking?.watches ?? []).filter((w) =>
      goalIdsToRemove.has(w.goalId),
    );
    const snapRemovedTrackingChecks = (liveWorkspace.tracking?.checks ?? []).filter((c) =>
      goalIdsToRemove.has(c.goalId),
    );

    if (input.removeWorkspaceTargets) {
      const wsRes = await input.removeWorkspaceTargets({
        savedRefs: savedRefsToRemove,
        goalIds: goalIdsToRemove,
        resultIdsByThread,
        expectedWorkspaceRevision: storedPlan.workspaceRevision ?? liveWorkspace.revision,
      });
      workspaceRemovedShared = wsRes.removedSaved + wsRes.removedGoals;
      workspaceRemovedPrivate = wsRes.removedResults;
      if (wsRes.removedSaved > 0 || wsRes.removedGoals > 0 || wsRes.removedResults > 0) {
        workspaceRollbackState = wsRes.rollback ?? {
          removedSaved: snapRemovedSaved,
          removedGoals: snapRemovedGoals,
          removedResults: snapRemovedResults,
          detachedChildParents: snapDetachedChildParents,
          unlinkedResultGoals: snapUnlinkedResultGoals,
          removedGoalMeta: snapRemovedGoalMeta,
          removedRoutineLinks: snapRemovedRoutineLinks,
          removedProposalLinks: snapRemovedProposalLinks,
          removedTrackingWatches: snapRemovedTrackingWatches,
          removedTrackingChecks: snapRemovedTrackingChecks,
        };
      }
    } else {
      const keptSaved = liveWorkspace.saved.filter(
        (item) => !savedRefsToRemove.has(stableSavedExcerptRef(item.source, item.text)),
      );
      const removedSaved = liveWorkspace.saved.length - keptSaved.length;
      const keptGoals = liveWorkspace.goals
        .filter((g) => !goalIdsToRemove.has(g.id))
        .map((g) => {
          if (!g.parentId || !goalIdsToRemove.has(g.parentId)) return g;
          const { parentId: _detached, ...rest } = g;
          return { ...rest, updatedAt: nowIso };
        });
      const removedGoals = liveWorkspace.goals.length - keptGoals.length;
      const currentResults = liveWorkspace.results ?? [];
      const keptResults = currentResults
        .filter((item) => !(resultIdsByThread.get(item.threadId)?.has(item.id) ?? false))
        .map((row) =>
          row.goalId && goalIdsToRemove.has(row.goalId) ? { ...row, goalId: null } : row,
        );
      const removedResults = currentResults.length - keptResults.length;
      if (removedSaved > 0 || removedGoals > 0 || removedResults > 0) {
        let nextTracking = liveWorkspace.tracking;
        for (const goalId of goalIdsToRemove) {
          nextTracking = pruneTrackingForGoalChange(nextTracking, {
            action: "removeGoal",
            id: goalId,
          });
        }
        await wsStore.write(binding, {
          ...liveWorkspace,
          revision: liveWorkspace.revision + 1,
          saved: keptSaved,
          goals: keptGoals,
          ...(liveWorkspace.results !== undefined ? { results: keptResults } : {}),
          ...(nextTracking !== undefined ? { tracking: nextTracking } : {}),
        });
        if (removedGoals > 0) {
          const meta = goalMetaStore(stateDir);
          for (const goalId of goalIdsToRemove) {
            await meta.remove(binding.id, goalId, liveWorkspace.revision);
          }
          await routineGoalLinksStore(stateDir).pruneGoalIds(binding, goalIdsToRemove);
        }
        workspaceRemovedShared = removedSaved + removedGoals;
        workspaceRemovedPrivate = removedResults;
        workspaceRollbackState = {
          removedSaved: snapRemovedSaved,
          removedGoals: snapRemovedGoals,
          removedResults: snapRemovedResults,
          detachedChildParents: snapDetachedChildParents,
          unlinkedResultGoals: snapUnlinkedResultGoals,
          removedGoalMeta: snapRemovedGoalMeta,
          removedRoutineLinks: snapRemovedRoutineLinks,
          removedProposalLinks: snapRemovedProposalLinks,
          removedTrackingWatches: snapRemovedTrackingWatches,
          removedTrackingChecks: snapRemovedTrackingChecks,
        };
      }
    }
  }

  let memoryMutationsStarted = false;
  try {
    return await withBindingMemoryLock(stateDir, binding.id, () =>
      withBindingRevocationWrite(stateDir, binding.id, async () => {
        const store = memoryVersionStore(stateDir);

        // 0. Revalidate EVERY selected target under the shared write lock BEFORE writing exclusions
        // or mutating ANY file. Scope main-history recovery & main-store reads strictly to main-chat
        // Forget so a corrupted main historical file never blocks side-chat Forget!
        const isMainScope = storedPlan.scope === "main";
        if (isMainScope) {
          await store.recoverPendingOnly(binding);
        }
        const disk =
          isMainScope && memoryLineTargets.length > 0 ? await store.readDiskMemory(binding) : null;
        const manifest = isMainScope
          ? await store.readManifestOrDefault(binding.id)
          : {
              version: 1 as const,
              bindingId: binding.id,
              memoryPaused: false,
              currentRevision: "",
              activeVersionId: null,
              versions: [],
              pendingConflicts: [],
              dreaming: {
                cursorAt: null,
                cursorSeq: 0,
                lastRunAt: null,
                lastRunSummary: null,
                dailyRunDate: null,
                dailyRunCount: 0,
                rejectedCandidates: [],
              },
            };
        const claimsStore = isMainScope
          ? await store.readAllClaims(binding.id)
          : claimTargets.length > 0
            ? await store
                .readAllClaims(binding.id)
                .catch(() => ({ version: 1 as const, bindingId: binding.id, claims: [] }))
            : { version: 1 as const, bindingId: binding.id, claims: [] };
        const claimMetaEntries = isMainScope ? await store.readClaimMetaEntries(binding.id) : [];

        if (memoryLineTargets.length > 0 && disk !== null) {
          if (disk.revision !== storedPlan.memoryBaseRevision) {
            throw stalePreviewError("MEMORY.md changed since this forget preview was created.");
          }
          const currentLines = disk.content.split(/\r\n?|\n/u);
          for (const target of memoryLineTargets) {
            const currentLine = currentLines[target.memoryLineIndex!];
            if (
              currentLine === undefined ||
              (target.expectedLineText !== undefined && currentLine !== target.expectedLineText) ||
              fingerprintMemoryContent(currentLine) !== target.contentHash
            ) {
              throw stalePreviewError("A selected MEMORY.md line changed since preview.");
            }
          }
        }

        if (claimTargets.length > 0) {
          const claimMap = new Map(claimsStore.claims.map((c) => [c.claimId, c]));
          for (const target of claimTargets) {
            const current = claimMap.get(target.claimId!);
            if (
              !current ||
              current.status === "forgotten" ||
              (target.expectedClaimHash !== undefined &&
                claimFingerprint(current.text, current.updatedAt) !== target.expectedClaimHash)
            ) {
              throw stalePreviewError("A selected memory item changed since preview.");
            }
          }
        }

        if (conflictTargets.length > 0) {
          const conflictIds = new Set(manifest.pendingConflicts.map((c) => c.conflictId));
          for (const target of conflictTargets) {
            if (!conflictIds.has(target.conflictId!)) {
              throw stalePreviewError("A selected pending conflict was already resolved.");
            }
          }
        }

        const homeNoteFiles = new Map<
          string,
          {
            readonly subdir:
              | "notes"
              | "memory"
              | "dreams"
              | "playbooks"
              | "standing"
              | "side_memory";
            readonly relPath: string;
            readonly filePath: string;
            readonly text: string;
            readonly indices: Set<number>;
          }
        >();
        if (homeNoteTargets.length > 0) {
          const homeDir = assistantHome(stateDir, "personal").directory(binding);
          const byFile = new Map<string, InternalForgetTarget[]>();
          for (const target of homeNoteTargets) {
            const subdir = target.homeNoteSubdir ?? "notes";
            const relPath = target.homeNoteRelPath ?? target.homeNoteFile!;
            const key =
              subdir === "side_memory"
                ? `side_memory/${target.homeNoteThreadId!}/${relPath}`
                : `${subdir}/${relPath}`;
            const list = byFile.get(key) ?? [];
            list.push(target);
            byFile.set(key, list);
          }
          for (const [revKey, fileTargets] of byFile) {
            const first = fileTargets[0]!;
            const subdir = first.homeNoteSubdir ?? "notes";
            const relPath = first.homeNoteRelPath ?? first.homeNoteFile!;
            let filePath: string;
            if (subdir === "standing") {
              await ensureLocalDirectory(homeDir, false);
              filePath = NodePath.join(homeDir, relPath);
            } else if (subdir === "side_memory") {
              const memDir = await sideChatDailyMemoryDir(
                stateDir,
                binding,
                first.homeNoteThreadId!,
                false,
              );
              await ensureLocalDirectory(memDir, false);
              filePath = NodePath.join(memDir, relPath);
            } else {
              const targetDir =
                subdir === "notes"
                  ? await ensureHomeNotesDirChain(stateDir, binding)
                  : NodePath.join(homeDir, subdir);
              if (subdir !== "notes") {
                await ensureLocalDirectory(targetDir, false);
              }
              const relParts = relPath.split("/");
              const parentDir =
                relParts.length > 1
                  ? await ensureSubdirChain(targetDir, relParts.slice(0, -1), false)
                  : targetDir;
              filePath = NodePath.join(parentDir, relParts[relParts.length - 1]!);
            }
            let text: string;
            try {
              text = await readPrivateFile(filePath, { maxBytes: 128 * 1024 });
            } catch (cause) {
              if (isMissingFileError(cause)) {
                throw stalePreviewError(`${revKey} changed since preview.`);
              }
              throw cause;
            }
            const expectedFileHash =
              storedPlan.homeNoteRevisions[revKey] ??
              storedPlan.homeNoteRevisions[first.homeNoteFile!];
            if (!expectedFileHash || sha256Hex(text) !== expectedFileHash) {
              throw stalePreviewError(`${revKey} changed since preview.`);
            }
            const lines = text.split(/\r\n?|\n/u);
            const indices = new Set<number>();
            for (const target of fileTargets) {
              const currentLine = lines[target.homeNoteLineIndex!];
              if (
                currentLine === undefined ||
                (target.expectedLineText !== undefined && currentLine !== target.expectedLineText)
              ) {
                throw stalePreviewError(`A selected line in ${revKey} changed since preview.`);
              }
              const cleaned = currentLine
                .trim()
                .replace(/\s*<!--[^>]*-->\s*$/u, "")
                .trim();
              if (
                fingerprintMemoryContent(currentLine) !== target.contentHash &&
                fingerprintMemoryContent(cleaned) !== target.contentHash
              ) {
                throw stalePreviewError(`A selected line in ${revKey} changed since preview.`);
              }
              indices.add(target.homeNoteLineIndex!);
            }
            homeNoteFiles.set(revKey, { subdir, relPath, filePath, text, indices });
          }
        }

        const privateByThread = new Map<ThreadId, Set<string>>();
        const feedByThread = new Map<ThreadId, Set<string>>();
        const ideaByThread = new Map<ThreadId, Set<string>>();
        for (const target of privateNoteTargets) {
          let set = privateByThread.get(target.privateNoteThreadId!);
          if (!set) {
            set = new Set();
            privateByThread.set(target.privateNoteThreadId!, set);
          }
          set.add(target.privateNoteId!);
        }
        for (const target of feedItemTargets) {
          let set = feedByThread.get(target.privateNoteThreadId!);
          if (!set) {
            set = new Set();
            feedByThread.set(target.privateNoteThreadId!, set);
          }
          set.add(target.journalFeedItemId!);
        }
        for (const target of ideaItemTargets) {
          let set = ideaByThread.get(target.privateNoteThreadId!);
          if (!set) {
            set = new Set();
            ideaByThread.set(target.privateNoteThreadId!, set);
          }
          set.add(target.journalIdeaItemId!);
        }
        const allJournalThreads = new Set<ThreadId>([
          ...privateByThread.keys(),
          ...feedByThread.keys(),
          ...ideaByThread.keys(),
        ]);
        for (const convThreadId of allJournalThreads) {
          const conv = await conversationFile(stateDir, binding, convThreadId).read();
          const expectedSeq = storedPlan.journalSequences[convThreadId];
          if (expectedSeq === undefined || conv.sequence !== expectedSeq) {
            throw stalePreviewError("Private notes changed since preview.");
          }
          const existingNoteIds = new Set(conv.notes.map((n) => n.id));
          for (const noteId of privateByThread.get(convThreadId) ?? []) {
            if (!existingNoteIds.has(noteId)) {
              throw stalePreviewError("A selected private note was already removed.");
            }
          }
          const existingFeedIds = new Set(conv.feed.map((f) => f.id));
          for (const feedId of feedByThread.get(convThreadId) ?? []) {
            if (!existingFeedIds.has(feedId)) {
              throw stalePreviewError("A selected feed item was already removed.");
            }
          }
          const existingIdeaIds = new Set(conv.ideas.map((i) => i.id));
          for (const ideaId of ideaByThread.get(convThreadId) ?? []) {
            if (!existingIdeaIds.has(ideaId)) {
              throw stalePreviewError("A selected idea was already removed.");
            }
          }
        }

        const sharedIds = new Set(sharedSummaryTargets.map((t) => t.sharedSummaryId!));
        if (sharedIds.size > 0) {
          const common = await sharedFile(stateDir, binding).read();
          if (common.sequence !== storedPlan.sharedSequence) {
            throw stalePreviewError("Shared summaries changed since preview.");
          }
          const existingShared = new Set(common.shared.map((row) => row.id));
          for (const id of sharedIds) {
            if (!existingShared.has(id)) {
              throw stalePreviewError("A selected shared summary was already removed.");
            }
          }
        }

        // Pre-compute scoped exclusion tombstones and validate capacity BEFORE mutating files.
        // Side-chat Forget creates conversation-scoped tombstones (`thread:<sideId>`) so it never
        // alters main memory; main Forget uses binding-wide tombstones (`binding:<id>`).
        const exclusionScopeKey =
          storedPlan.scope === "side" ? `thread:${storedPlan.threadId}` : `binding:${binding.id}`;
        const exclusionsStore = isMainScope
          ? await store.readExclusions(binding.id)
          : {
              version: 1 as const,
              bindingId: binding.id,
              exclusions: (await store.readSideExclusions(binding.id)).exclusions,
            };
        const newExclusions = buildProposedExclusions(
          exclusionsStore,
          claimsStore,
          claimMetaEntries,
          exclusionScopeKey,
        );

        const newlyRequestedContentHashes = new Set(
          newExclusions.flatMap((e) => (e.contentHash ? [e.contentHash] : [])),
        );
        const lineIndices = new Set(memoryLineTargets.map((t) => t.memoryLineIndex!));
        const sideEpochThreadIdsToBump: string[] = [];
        if (
          storedPlan.scope === "side" &&
          selected.length > 0 &&
          !(lineIndices.size > 0 && disk !== null)
        ) {
          sideEpochThreadIdsToBump.push(storedPlan.threadId);
        } else if (storedPlan.scope === "main" && selected.length > 0) {
          const affectedSideThreadIds = new Set<string>();
          for (const target of selected) {
            if (target.privateNoteThreadId && target.privateNoteThreadId !== binding.threadId) {
              affectedSideThreadIds.add(target.privateNoteThreadId);
            }
            if (target.homeNoteThreadId && target.homeNoteThreadId !== binding.threadId) {
              affectedSideThreadIds.add(target.homeNoteThreadId);
            }
            if (
              target.workspaceResultThreadId &&
              target.workspaceResultThreadId !== binding.threadId
            ) {
              affectedSideThreadIds.add(target.workspaceResultThreadId);
            }
          }
          sideEpochThreadIdsToBump.push(...affectedSideThreadIds);
        }

        if (newExclusions.length > 0 || sideEpochThreadIdsToBump.length > 0) {
          await store.validateExclusionsCapacity(
            {
              ...exclusionsStore,
              exclusions: [...newExclusions, ...exclusionsStore.exclusions],
            },
            {
              extraProtectedContentHashes: newlyRequestedContentHashes,
              sideOnly: !isMainScope,
              ...(sideEpochThreadIdsToBump.length > 0
                ? { bumpSideEpochThreadIds: sideEpochThreadIdsToBump }
                : {}),
            },
          );
        }

        const updatedExclusionsStore =
          newExclusions.length > 0
            ? {
                ...exclusionsStore,
                exclusions: [...newExclusions, ...exclusionsStore.exclusions],
              }
            : exclusionsStore;

        // Include both explicitly selected conflict targets AND any pending conflicts whose full
        // hydrated payload contains newly forgotten content so downgrade readers never expose them.
        const updatedExclLookup = buildExclusionLookup(
          updatedExclusionsStore,
          storedPlan.scope === "side" ? storedPlan.threadId : undefined,
        );
        const hydratedConflicts =
          storedPlan.scope === "main" && manifest.pendingConflicts.length > 0
            ? await store.hydratePendingConflictsUnlocked(binding.id, manifest.pendingConflicts)
            : manifest.pendingConflicts;
        const conflictIdsToRemove = new Set<string>(conflictTargets.map((t) => t.conflictId!));
        if (storedPlan.scope === "main" && selected.length > 0) {
          for (const conflict of hydratedConflicts) {
            if (isConflictExcluded(conflict, updatedExclLookup)) {
              conflictIdsToRemove.add(conflict.conflictId);
            }
          }
        }
        let removedMemoryLines = 0;
        let removedConflicts = 0;
        let latestManifest = manifest;
        let committedForgetMemory: {
          readonly expectedRevision: string;
          readonly previousContent: string;
          readonly previousManifest: typeof manifest;
          readonly versionId: string | null;
        } | null = null;

        const removeSelectedLinesPreservingBytes = (
          rawContent: string,
          indicesToRemove: ReadonlySet<number>,
        ): { readonly content: string; readonly removedCount: number } => {
          const tokens: Array<{ readonly text: string; readonly eol: string }> = [];
          let cursor = 0;
          const len = rawContent.length;
          while (cursor < len) {
            let lineEnd = cursor;
            while (
              lineEnd < len &&
              rawContent.charCodeAt(lineEnd) !== 10 &&
              rawContent.charCodeAt(lineEnd) !== 13
            ) {
              lineEnd += 1;
            }
            let eol = "";
            if (lineEnd < len) {
              if (
                rawContent.charCodeAt(lineEnd) === 13 &&
                lineEnd + 1 < len &&
                rawContent.charCodeAt(lineEnd + 1) === 10
              ) {
                eol = "\r\n";
              } else {
                eol = rawContent[lineEnd]!;
              }
            }
            tokens.push({ text: rawContent.slice(cursor, lineEnd), eol });
            cursor = lineEnd + eol.length;
          }
          const lines = rawContent.split(/\r\n?|\n/u);
          const expandedIndices = expandPemBlockLineIndices(lines, indicesToRemove);
          const kept: Array<{ readonly text: string; readonly eol: string }> = [];
          let removedCount = 0;
          for (let idx = 0; idx < tokens.length; idx += 1) {
            if (expandedIndices.has(idx)) {
              removedCount += 1;
              continue;
            }
            kept.push(tokens[idx]!);
          }
          if (kept.length === 0) {
            return { content: "", removedCount };
          }
          const assembled = kept.map((tok) => tok.text + tok.eol).join("");
          return { content: assembled, removedCount };
        };

        // 1. If MEMORY.md lines are being removed, commit ONLY the explicitly selected lines first
        // (preserving exact original line endings and trailing whitespace on retained lines, and
        // deferring snapshot/conflict pruning until journal revalidation succeeds so a stale journal
        // conflict can roll back MEMORY.md + manifest + version snapshot atomically!).
        if (lineIndices.size > 0 && disk !== null) {
          const preserved = removeSelectedLinesPreservingBytes(disk.content, lineIndices);
          removedMemoryLines = preserved.removedCount;
          const nextContent = preserved.content;
          const committed = await store.commitMemoryWrite({
            binding,
            baseRevision: disk.revision,
            content: nextContent,
            actor: "forget",
            operator: "owner",
            summary: `Forgot ${removedMemoryLines} memory line(s)`,
            nowIso,
            enforceExclusions: true,
            deferPrune: true,
            manifestTransform: (currentManifest) => {
              const keptConflicts =
                conflictIdsToRemove.size > 0
                  ? currentManifest.pendingConflicts.filter(
                      (c) => !conflictIdsToRemove.has(c.conflictId),
                    )
                  : currentManifest.pendingConflicts;
              removedConflicts = currentManifest.pendingConflicts.length - keptConflicts.length;
              return {
                ...currentManifest,
                exclusionEpoch: (currentManifest.exclusionEpoch ?? 0) + 1,
                pendingConflicts: keptConflicts,
              };
            },
          });
          if (committed.conflict) {
            throw stalePreviewError("MEMORY.md changed concurrently during forget sweep.");
          }
          committedForgetMemory = {
            expectedRevision: committed.manifest.currentRevision,
            previousContent: disk.content,
            previousManifest: manifest,
            versionId: committed.versionId,
          };
          latestManifest = committed.manifest;
        }

        // 2. Execute journal/shared-summary mutation via PavraJournalService.
        // If revalidation fails BEFORE writing any journal files, roll back Step 1 MEMORY.md +
        // manifest + version snapshot atomically and keep `memoryMutationsStarted = false` so
        // workspace compensation also runs cleanly!
        let removedPrivateNotes = workspaceRemovedPrivate;
        let removedSharedSummaries = workspaceRemovedShared;
        if (allJournalThreads.size > 0 || sharedIds.size > 0) {
          if (input.removeJournalTargets) {
            try {
              const journalRes = await input.removeJournalTargets({
                privateNotesByThread: privateByThread,
                ...(feedByThread.size > 0 ? { feedItemsByThread: feedByThread } : {}),
                ...(ideaByThread.size > 0 ? { ideaItemsByThread: ideaByThread } : {}),
                expectedJournalSequences: storedPlan.journalSequences,
                sharedSummaryIds: sharedIds,
                expectedSharedSequence: storedPlan.sharedSequence,
              });
              memoryMutationsStarted = true;
              removedPrivateNotes = journalRes.removedPrivateNotes;
              removedSharedSummaries = journalRes.removedSharedSummaries;
            } catch (journalErr) {
              if (committedForgetMemory) {
                await store
                  .revertForgetMemoryWriteUnlocked({
                    binding,
                    expectedRevision: committedForgetMemory.expectedRevision,
                    previousContent: committedForgetMemory.previousContent,
                    previousManifest: committedForgetMemory.previousManifest,
                    versionId: committedForgetMemory.versionId,
                  })
                  .catch(() => {});
              }
              throw journalErr;
            }
          } else {
            // Fallback standalone journal path (tests without PavraJournalService): pre-read all
            // conversation, taste, and shared files before writing and roll back on write failure!
            const preparedConvs: Array<{
              readonly convThreadId: ThreadId;
              readonly file: ReturnType<typeof conversationFile>;
              readonly conv: Awaited<ReturnType<ReturnType<typeof conversationFile>["read"]>>;
              readonly noteIds: ReadonlySet<string>;
              readonly feedIds: ReadonlySet<string>;
              readonly ideaIds: ReadonlySet<string>;
              readonly tasteStore?: ReturnType<typeof feedTasteFile>;
              readonly taste?: Awaited<ReturnType<ReturnType<typeof feedTasteFile>["read"]>>;
            }> = [];
            try {
              for (const convThreadId of allJournalThreads) {
                const noteIds = privateByThread.get(convThreadId) ?? new Set<string>();
                const feedIds = feedByThread.get(convThreadId) ?? new Set<string>();
                const ideaIds = ideaByThread.get(convThreadId) ?? new Set<string>();
                const file = conversationFile(stateDir, binding, convThreadId);
                const conv = await file.read();
                const hasDerived = feedIds.size > 0 || ideaIds.size > 0;
                const tasteStore = hasDerived
                  ? feedTasteFile(stateDir, binding, convThreadId)
                  : undefined;
                const taste = tasteStore ? await tasteStore.read() : undefined;
                preparedConvs.push({
                  convThreadId,
                  file,
                  conv,
                  noteIds,
                  feedIds,
                  ideaIds,
                  ...(tasteStore ? { tasteStore } : {}),
                  ...(taste ? { taste } : {}),
                });
              }
              const sharedFileHandle = sharedIds.size > 0 ? sharedFile(stateDir, binding) : null;
              const commonPrev = sharedFileHandle ? await sharedFileHandle.read() : null;

              const writtenFallbackConvs: Array<{
                readonly file: ReturnType<typeof conversationFile>;
                readonly prev: Awaited<ReturnType<ReturnType<typeof conversationFile>["read"]>>;
              }> = [];
              const writtenFallbackTastes: Array<{
                readonly store: ReturnType<typeof feedTasteFile>;
                readonly prev: Awaited<ReturnType<ReturnType<typeof feedTasteFile>["read"]>>;
              }> = [];
              const writtenFallbackShared: Array<{
                readonly file: ReturnType<typeof sharedFile>;
                readonly prev: Awaited<ReturnType<ReturnType<typeof sharedFile>["read"]>>;
              }> = [];
              try {
                for (const {
                  file,
                  conv,
                  noteIds,
                  feedIds,
                  ideaIds,
                  tasteStore,
                  taste,
                } of preparedConvs) {
                  const keptNotes = conv.notes.filter((n) => !noteIds.has(n.id));
                  const keptFeed = conv.feed.filter((f) => !feedIds.has(f.id));
                  const keptIdeas = conv.ideas.filter((i) => !ideaIds.has(i.id));
                  const dropped =
                    conv.notes.length -
                    keptNotes.length +
                    (conv.feed.length - keptFeed.length) +
                    (conv.ideas.length - keptIdeas.length);
                  if (dropped > 0) {
                    removedPrivateNotes += dropped;
                    const removedIds = [...noteIds, ...feedIds, ...ideaIds];
                    const ignored = [
                      ...removedIds,
                      ...conv.ignored.filter((id) => !removedIds.includes(id)),
                    ].slice(0, 256);
                    writtenFallbackConvs.push({ file, prev: conv });
                    await file.write({
                      ...conv,
                      sequence: conv.sequence + 1,
                      notes: keptNotes,
                      feed: keptFeed,
                      ideas: keptIdeas,
                      reminders: conv.reminders.filter((id) => !feedIds.has(id)),
                      ignored,
                    });
                    const removedItemIds = new Set<string>([...feedIds, ...ideaIds]);
                    if (removedItemIds.size > 0 && tasteStore && taste) {
                      const nextProv = taste.editorialProvenance?.filter(
                        (row) => !removedItemIds.has(row.itemId),
                      );
                      const nextEnrich = taste.feedEnrichment?.filter(
                        (row) => !removedItemIds.has(row.itemId),
                      );
                      const nextLoved = taste.lovedIds.filter((id) => !removedItemIds.has(id));
                      const nextOrder = taste.customOrderIds.filter(
                        (id) => !removedItemIds.has(id),
                      );
                      const nextFb = taste.ideaFeedback.filter(
                        (row) => !removedItemIds.has(row.itemId),
                      );
                      if (
                        (nextProv?.length ?? 0) !== (taste.editorialProvenance?.length ?? 0) ||
                        (nextEnrich?.length ?? 0) !== (taste.feedEnrichment?.length ?? 0) ||
                        nextLoved.length !== taste.lovedIds.length ||
                        nextOrder.length !== taste.customOrderIds.length ||
                        nextFb.length !== taste.ideaFeedback.length
                      ) {
                        writtenFallbackTastes.push({ store: tasteStore, prev: taste });
                        await tasteStore.write({
                          ...taste,
                          sequence: taste.sequence + 1,
                          lovedIds: nextLoved,
                          customOrderIds: nextOrder,
                          ideaFeedback: nextFb,
                          ...(nextProv !== undefined ? { editorialProvenance: nextProv } : {}),
                          ...(nextEnrich !== undefined ? { feedEnrichment: nextEnrich } : {}),
                          updatedAt: nowIso,
                        });
                      }
                    }
                  }
                }
                if (sharedFileHandle && commonPrev) {
                  const kept = commonPrev.shared.filter((row) => !sharedIds.has(row.id));
                  removedSharedSummaries = commonPrev.shared.length - kept.length;
                  if (removedSharedSummaries > 0) {
                    writtenFallbackShared.push({ file: sharedFileHandle, prev: commonPrev });
                    await sharedFileHandle.write({
                      ...commonPrev,
                      sequence: commonPrev.sequence + 1,
                      shared: kept,
                    });
                  }
                }
                memoryMutationsStarted = true;
              } catch (writeErr) {
                for (let i = writtenFallbackShared.length - 1; i >= 0; i -= 1) {
                  await writtenFallbackShared[i]!.file.write(writtenFallbackShared[i]!.prev).catch(
                    () => {},
                  );
                }
                for (let i = writtenFallbackTastes.length - 1; i >= 0; i -= 1) {
                  await writtenFallbackTastes[i]!.store.write(writtenFallbackTastes[i]!.prev).catch(
                    () => {},
                  );
                }
                for (let i = writtenFallbackConvs.length - 1; i >= 0; i -= 1) {
                  await writtenFallbackConvs[i]!.file.write(writtenFallbackConvs[i]!.prev).catch(
                    () => {},
                  );
                }
                throw writeErr;
              }
            } catch (fallbackErr) {
              if (committedForgetMemory) {
                await store
                  .revertForgetMemoryWriteUnlocked({
                    binding,
                    expectedRevision: committedForgetMemory.expectedRevision,
                    previousContent: committedForgetMemory.previousContent,
                    previousManifest: committedForgetMemory.previousManifest,
                    versionId: committedForgetMemory.versionId,
                  })
                  .catch(() => {});
              }
              throw fallbackErr;
            }
          }
        }

        // 3. Persist opaque exclusion tombstones & bump epoch atomically when MEMORY.md was not updated.
        memoryMutationsStarted = true;
        if (newExclusions.length > 0) {
          await store.writeExclusions(updatedExclusionsStore, {
            extraProtectedContentHashes: newlyRequestedContentHashes,
            sideOnly: !isMainScope,
            ...(sideEpochThreadIdsToBump.length > 0
              ? { bumpSideEpochThreadIds: sideEpochThreadIdsToBump }
              : {}),
          });
        } else {
          for (const sideTid of sideEpochThreadIdsToBump) {
            await store.bumpSideExclusionEpochUnlocked(binding.id, sideTid);
          }
        }

        if (committedForgetMemory) {
          await store.pruneConflictsForManifestUnlocked(binding.id, latestManifest);
        }

        if (
          !(lineIndices.size > 0 && disk !== null) &&
          selected.length > 0 &&
          storedPlan.scope === "main"
        ) {
          const keptConflicts =
            conflictIdsToRemove.size > 0
              ? manifest.pendingConflicts.filter((c) => !conflictIdsToRemove.has(c.conflictId))
              : manifest.pendingConflicts;
          removedConflicts = manifest.pendingConflicts.length - keptConflicts.length;
          latestManifest = {
            ...manifest,
            exclusionEpoch: (manifest.exclusionEpoch ?? 0) + 1,
            pendingConflicts: keptConflicts,
          };
          await store.writeManifest(latestManifest);
        }

        // 3b. Scrub any Pavra-owned live MEMORY.md lines linked to forgotten claims (without ever
        // overwriting externally edited MEMORY.md!) and physically scrub ALL retained historical
        // MEMORY.md version snapshots & manifest summaries BEFORE deleting claims so retry preserves terms.
        if (storedPlan.scope === "main" && selected.length > 0) {
          const scrubTerms = new Set<string>([
            ...(storedPlan.plan.query ? [storedPlan.plan.query] : []),
            ...historicalVersionTargets.map((t) => t.excerpt.slice(0, 60)),
          ]);
          for (const claim of claimsStore.claims) {
            if (
              claimTargets.some((t) => t.claimId === claim.claimId) ||
              isClaimExcluded(claim, updatedExclLookup)
            ) {
              scrubTerms.add(claim.text);
              if (claim.memoryLine) scrubTerms.add(claim.memoryLine);
              if (claim.quote) scrubTerms.add(claim.quote);
            }
          }
          let currentDisk: Awaited<ReturnType<typeof store.readDiskMemory>> | null = null;
          try {
            currentDisk = await store.readDiskMemory(binding);
          } catch (cause) {
            // Only tolerate oversized/missing external MEMORY.md reads (filtered in-memory);
            // propagate real filesystem I/O failures so owned writes never silently skip.
            if (!(isMissingFileError(cause) || isAssistantFileError(cause))) {
              throw cause;
            }
          }
          let scrubbedLiveMemoryRevision: string | undefined;
          if (currentDisk !== null && currentDisk.revision === latestManifest.currentRevision) {
            const filteredLive = filterExcludedMemoryLines(currentDisk.content, updatedExclLookup);
            if (filteredLive.removedCount > 0) {
              for (const line of currentDisk.content.split(/\r\n?|\n/u)) {
                if (
                  line.trim() &&
                  filterExcludedMemoryLines(line, updatedExclLookup).removedCount > 0
                ) {
                  scrubTerms.add(line.trim());
                }
              }
              const homeDir = assistantHome(stateDir, "personal").directory(binding);
              await replacePrivateFile(NodePath.join(homeDir, "MEMORY.md"), filteredLive.content, {
                syncDir: true,
              });
              scrubbedLiveMemoryRevision = sha256Hex(filteredLive.content);
              removedMemoryLines += filteredLive.removedCount;
            }
          }
          const scrubRes = await store.scrubHistoricalVersionsUnlocked({
            bindingId: binding.id,
            binding,
            manifest: latestManifest,
            exclusions: updatedExclLookup,
            scrubSummaryTerms: Array.from(scrubTerms),
            ...(scrubbedLiveMemoryRevision !== undefined
              ? { liveMemoryRevision: scrubbedLiveMemoryRevision }
              : {}),
          });
          latestManifest = scrubRes.manifest;
          if (historicalVersionTargets.length > 0 && removedMemoryLines === 0) {
            removedMemoryLines = scrubRes.scrubbedVersions;
          }
        }

        // 4. Remove forgotten claims (both explicitly targeted and linked via exclusions) completely,
        // purge any excluded rolled-off claim-meta entries, and rebuild ALIGNMENT_SYNTHESIS.md.
        const claimIds = new Set(claimTargets.map((t) => t.claimId!));
        const purgeMetaIds = new Set<string>(claimIds);
        if (storedPlan.scope === "main") {
          for (const claim of claimsStore.claims) {
            if (isClaimExcluded(claim, updatedExclLookup)) {
              claimIds.add(claim.claimId);
              purgeMetaIds.add(claim.claimId);
            }
          }
          for (const entry of claimMetaEntries) {
            const metaExcluded =
              claimIdHandleHashes(entry.claimId).some((h) =>
                updatedExclLookup.sourceHandleHashes.has(h),
              ) ||
              (entry.textHash !== undefined &&
                updatedExclLookup.contentHashes.has(entry.textHash)) ||
              (entry.bulletTextHash !== undefined &&
                updatedExclLookup.contentHashes.has(entry.bulletTextHash)) ||
              (entry.memoryLine !== undefined &&
                matchesExcludedContentHash(
                  entry.memoryLine,
                  updatedExclLookup.contentHashes,
                  updatedExclLookup.legacyContentHashes,
                ));
            if (metaExcluded) {
              purgeMetaIds.add(entry.claimId);
            }
          }
        }
        const buildSalienceRankedSynthesisLines = async (
          keptClaims: readonly (typeof claimsStore.claims)[number][],
          effectiveNowMs: number,
        ): Promise<readonly string[]> => {
          const lifecycle = await store.readClaimLifecycle(binding.id).catch(() => new Map());
          const mainClaimExcluded = buildClaimExclusionFilter(
            updatedExclusionsStore,
            binding.threadId,
          );
          const ranked = keptClaims
            .filter(
              (c) =>
                isClaimEffective(c, effectiveNowMs) &&
                !isClaimExcluded(c, updatedExclLookup) &&
                !mainClaimExcluded(c) &&
                (c.kind === "preference" || c.kind === "boundary" || c.kind === "correction"),
            )
            .map((c) => ({
              claim: c,
              score: computeEffectiveClaimSalience(c, lifecycle.get(c.claimId), effectiveNowMs),
            }))
            .sort(
              (a, b) =>
                b.score - a.score || Date.parse(b.claim.updatedAt) - Date.parse(a.claim.updatedAt),
            );
          const seen = new Set<string>();
          const out: string[] = [];
          for (const { claim } of ranked) {
            const bullet = formatCanonicalMemoryBullet(claim.text);
            const key = normalizeMemoryBulletKey(bullet);
            if (!key || seen.has(key)) continue;
            seen.add(key);
            out.push(bullet);
            if (out.length >= 24) break;
          }
          return out;
        };

        let removedClaims = 0;
        let keptClaimsAfterForget = claimsStore.claims;
        if (storedPlan.scope === "main" && (claimIds.size > 0 || purgeMetaIds.size > 0)) {
          const kept = claimsStore.claims.filter((c) => !claimIds.has(c.claimId));
          keptClaimsAfterForget = kept;
          removedClaims = claimsStore.claims.length - kept.length;
          if (removedClaims > 0 || purgeMetaIds.size > 0) {
            const nowMs = Date.parse(nowIso);
            const effectiveNowMs = Number.isFinite(nowMs)
              ? nowMs
              : DateTime.toEpochMillis(DateTime.nowUnsafe());
            await store.writeClaims(
              { ...claimsStore, claims: kept },
              { purgeClaimMetaIds: purgeMetaIds, nowMs: effectiveNowMs },
            );
            if (removedClaims > 0) {
              const durableLines = await buildSalienceRankedSynthesisLines(kept, effectiveNowMs);
              await rebuildAlignmentSynthesis({
                stateDir,
                binding,
                nowIso,
                synthesisLines: durableLines,
              }).catch(() => {});
            }
          }
        } else if (storedPlan.scope === "side") {
          // Scrub strictly-this-side claims and derived/historical files without touching main
          // `exclusions.json` or `manifest.exclusionEpoch`. Complete every physical scrub BEFORE
          // deleting claims so transient I/O errors retain claims for read-time hiding & retry.
          const liveSideClaimsStore = await store.readAllClaims(binding.id).catch(() => null);
          if (liveSideClaimsStore && liveSideClaimsStore.claims.length > 0) {
            const sideClaimsToRemove = liveSideClaimsStore.claims.filter((c) => {
              if (
                c.evidenceHandles.length === 0 ||
                !c.evidenceHandles.every((h) => h.threadId === storedPlan.threadId)
              ) {
                return false;
              }
              return claimIds.has(c.claimId) || isClaimExcluded(c, updatedExclLookup);
            });
            if (sideClaimsToRemove.length > 0) {
              const removeIds = new Set(sideClaimsToRemove.map((c) => c.claimId));
              const removeIdsLower = new Set(
                sideClaimsToRemove.map((c) => c.claimId.toLowerCase()),
              );
              const kept = liveSideClaimsStore.claims.filter((c) => !removeIds.has(c.claimId));
              const nowMs = Date.parse(nowIso);
              const effectiveNowMs = Number.isFinite(nowMs)
                ? nowMs
                : DateTime.toEpochMillis(DateTime.nowUnsafe());

              // Collect orphan MEMORY.md bullet keys, content hashes, handle hashes, and summary
              // scrub terms introduced ONLY by these removed strictly-this-side claims — WITHOUT
              // touching main `exclusions.json` or bumping `manifest.exclusionEpoch`!
              const activeKeptKeys = new Set<string>();
              for (const k of kept) {
                if (!isClaimEffective(k, effectiveNowMs)) continue;
                const k1 = normalizeMemoryBulletKey(k.text);
                if (k1) activeKeptKeys.add(k1);
                if (k.memoryLine) {
                  const k2 = normalizeMemoryBulletKey(k.memoryLine);
                  if (k2) activeKeptKeys.add(k2);
                }
              }
              const orphanBulletKeys = new Set<string>();
              const orphanContentHashes = new Set<string>();
              const orphanHandleHashes = new Set<string>();
              const orphanScrubTerms = new Set<string>();
              for (const rc of sideClaimsToRemove) {
                for (const h of claimIdHandleHashes(rc.claimId)) {
                  orphanHandleHashes.add(h);
                }
                for (const cand of [rc.memoryLine, formatCanonicalMemoryBullet(rc.text), rc.text]) {
                  if (!cand) continue;
                  const key = normalizeMemoryBulletKey(cand);
                  if (key && !activeKeptKeys.has(key)) {
                    orphanBulletKeys.add(key);
                    orphanScrubTerms.add(cand);
                    for (const h of fingerprintMemoryContentCandidates(cand)) {
                      orphanContentHashes.add(h);
                    }
                  }
                }
                if (rc.quote) {
                  const qKey = normalizeMemoryBulletKey(rc.quote);
                  if (qKey && !activeKeptKeys.has(qKey)) {
                    orphanScrubTerms.add(rc.quote);
                  }
                }
              }
              const orphanExclLookup: ExclusionLookup = {
                contentHashes: orphanContentHashes,
                sourceHandleHashes: orphanHandleHashes,
              };
              const homeDir = assistantHome(stateDir, "personal").directory(binding);
              let allSideScrubsSucceeded = true;

              // 1. Scrub orphan lines from live MEMORY.md (capturing pre-scrub revision so
              //    external drift detection is preserved when MEMORY.md was edited outside Pavra).
              let preScrubDiskRev: string | undefined;
              let scrubbedSideLiveMemoryRevision: string | undefined;
              if (orphanBulletKeys.size > 0) {
                let liveDiskMem: Awaited<ReturnType<typeof store.readDiskMemory>> | null = null;
                try {
                  liveDiskMem = await store.readDiskMemory(binding);
                } catch (cause) {
                  if (!isMissingFileError(cause)) {
                    allSideScrubsSucceeded = false;
                  }
                }
                if (liveDiskMem && liveDiskMem.content) {
                  preScrubDiskRev = liveDiskMem.revision;
                  const memLines = liveDiskMem.content.split(/\r\n?|\n/u);
                  const keptMemLines = memLines.filter((line) => {
                    const key = normalizeMemoryBulletKey(line);
                    if (key && orphanBulletKeys.has(key)) return false;
                    if (filterExcludedMemoryLines(line, orphanExclLookup).removedCount > 0) {
                      return false;
                    }
                    return true;
                  });
                  const droppedCount = memLines.length - keptMemLines.length;
                  if (droppedCount > 0) {
                    const nextMem = keptMemLines.join("\n");
                    try {
                      await replacePrivateFile(NodePath.join(homeDir, "MEMORY.md"), nextMem, {
                        syncDir: true,
                      });
                      removedMemoryLines += droppedCount;
                      scrubbedSideLiveMemoryRevision = sha256Hex(nextMem);
                    } catch {
                      allSideScrubsSucceeded = false;
                    }
                  }
                }
              }

              // 2. Scrub matching lines from `dreams/**/*.md` (excluding ALIGNMENT_SYNTHESIS.md
              //    which is rebuilt below) and delete empty or header-only dream files cleanly.
              const dreamsDir = NodePath.join(homeDir, "dreams");
              let dreamFiles: readonly { readonly relPath: string; readonly fullPath: string }[] =
                [];
              try {
                dreamFiles = await walkPrivateMarkdownFiles(dreamsDir, 4);
              } catch (cause) {
                if (!isMissingFileError(cause)) {
                  allSideScrubsSucceeded = false;
                }
              }
              for (const { relPath, fullPath } of dreamFiles) {
                if (relPath.replace(/\\/gu, "/") === "alignment/derived/ALIGNMENT_SYNTHESIS.md") {
                  continue;
                }
                let rawDream: string | null = null;
                try {
                  rawDream = await readPrivateFile(fullPath, { maxBytes: 128 * 1024 });
                } catch (cause) {
                  if (!isMissingFileError(cause)) {
                    allSideScrubsSucceeded = false;
                  }
                  continue;
                }
                if (!rawDream) continue;
                const dLines = rawDream.split(/\r\n?|\n/u);
                const dropIndices = new Set<number>();
                for (let idx = 0; idx < dLines.length; idx += 1) {
                  const line = dLines[idx]!;
                  const trimmed = line.trim();
                  if (!trimmed) continue;
                  let matched = false;
                  for (const m of line.matchAll(/\bclaim:([0-9a-f-]{36})\b/giu)) {
                    if (removeIdsLower.has(m[1]!.toLowerCase())) {
                      matched = true;
                      break;
                    }
                  }
                  if (
                    !matched &&
                    filterExcludedMemoryLines(line, orphanExclLookup).removedCount > 0
                  ) {
                    matched = true;
                  }
                  if (!matched && orphanBulletKeys.size > 0) {
                    const withoutComment = trimmed.replace(/\s*<!--[^>]*-->\s*$/u, "").trim();
                    const strippedBullet = withoutComment
                      .replace(/^(?:[-*+•]\s+|\d+[.)]\s+)/u, "")
                      .trim();
                    const reflectionBody = strippedBullet
                      .replace(
                        /^\((?:fact|event|correction|preference|boundary)\/(?:user|observed)(?:\/(?:active|superseded|expired|forgotten))?\)\s+/u,
                        "",
                      )
                      .trim();
                    const keyA = normalizeMemoryBulletKey(strippedBullet);
                    const keyB = normalizeMemoryBulletKey(reflectionBody);
                    if (
                      (keyA && orphanBulletKeys.has(keyA)) ||
                      (keyB && orphanBulletKeys.has(keyB))
                    ) {
                      matched = true;
                    }
                  }
                  if (matched) dropIndices.add(idx);
                }
                if (dropIndices.size > 0) {
                  const preserved = removeSelectedLinesPreservingBytes(rawDream, dropIndices);
                  const prunedDream = filterOriginScopedMarkdownLines(preserved.content, {
                    pruneEmptySubheadings: true,
                  }).content;
                  const hasRemainingBody = prunedDream.split(/\r\n?|\n/u).some((l) => {
                    const t = l.trim();
                    return t.length > 0 && !/^#{1,4}\s+/u.test(t);
                  });
                  try {
                    if (!prunedDream.trim() || !hasRemainingBody) {
                      await NodeFSP.rm(fullPath, { force: true });
                    } else {
                      await replacePrivateFile(fullPath, prunedDream, { syncDir: true });
                    }
                  } catch {
                    allSideScrubsSucceeded = false;
                  }
                }
              }

              // 3. Scrub any main daily memory anchor lines carrying `claim:<removedClaimId>`.
              const dailyDir = NodePath.join(homeDir, "memory");
              let dailyFiles: readonly { readonly relPath: string; readonly fullPath: string }[] =
                [];
              try {
                dailyFiles = await walkPrivateMarkdownFiles(dailyDir, 1);
              } catch (cause) {
                if (!isMissingFileError(cause)) {
                  allSideScrubsSucceeded = false;
                }
              }
              for (const { fullPath } of dailyFiles) {
                let rawDaily: string | null = null;
                try {
                  rawDaily = await readPrivateFile(fullPath, { maxBytes: 128 * 1024 });
                } catch (cause) {
                  if (!isMissingFileError(cause)) {
                    allSideScrubsSucceeded = false;
                  }
                  continue;
                }
                if (!rawDaily) continue;
                const dLines = rawDaily.split(/\r\n?|\n/u);
                const dropIndices = new Set<number>();
                for (let idx = 0; idx < dLines.length; idx += 1) {
                  const line = dLines[idx]!;
                  for (const m of line.matchAll(/\bclaim:([0-9a-f-]{36})\b/giu)) {
                    if (removeIdsLower.has(m[1]!.toLowerCase())) {
                      dropIndices.add(idx);
                      break;
                    }
                  }
                }
                if (dropIndices.size > 0) {
                  const preserved = removeSelectedLinesPreservingBytes(rawDaily, dropIndices);
                  try {
                    if (!preserved.content.trim()) {
                      await NodeFSP.rm(fullPath, { force: true });
                    } else {
                      await replacePrivateFile(fullPath, preserved.content, { syncDir: true });
                    }
                  } catch {
                    allSideScrubsSucceeded = false;
                  }
                }
              }

              // 4. Scrub historical `versions/*.json` snapshots (advancing `currentRevision` ONLY
              //    when live MEMORY.md matched `manifest.currentRevision` before scrubbing, so
              //    external drift detection is preserved!) WITHOUT touching main `exclusions.json`
              //    or bumping `manifest.exclusionEpoch`.
              if (
                orphanExclLookup.contentHashes.size > 0 ||
                orphanExclLookup.sourceHandleHashes.size > 0 ||
                scrubbedSideLiveMemoryRevision !== undefined
              ) {
                let liveManifest: Awaited<ReturnType<typeof store.readManifestRaw>> = null;
                try {
                  liveManifest = await store.readManifestRaw(binding.id);
                } catch {
                  allSideScrubsSucceeded = false;
                }
                if (liveManifest) {
                  const liveRevOverride =
                    scrubbedSideLiveMemoryRevision !== undefined &&
                    preScrubDiskRev !== undefined &&
                    liveManifest.currentRevision === preScrubDiskRev
                      ? scrubbedSideLiveMemoryRevision
                      : undefined;
                  try {
                    await store.scrubHistoricalVersionsUnlocked({
                      bindingId: binding.id,
                      binding,
                      manifest: liveManifest,
                      exclusions: orphanExclLookup,
                      scrubSummaryTerms: Array.from(orphanScrubTerms),
                      skipConflictPurge: true,
                      ...(liveRevOverride !== undefined
                        ? { liveMemoryRevision: liveRevOverride }
                        : {}),
                    });
                  } catch {
                    allSideScrubsSucceeded = false;
                  }
                }
              }

              // 5. Rebuild ALIGNMENT_SYNTHESIS.md from kept effective claims (salience-ranked,
              //    deduplicated, and filtered against live main + origin-scoped exclusions!).
              const durableLines = await buildSalienceRankedSynthesisLines(kept, effectiveNowMs);
              try {
                await rebuildAlignmentSynthesis({
                  stateDir,
                  binding,
                  nowIso,
                  synthesisLines: durableLines,
                });
              } catch {
                allSideScrubsSucceeded = false;
              }

              // 6. ONLY delete the side claims from `claims.json` / `claim-meta.json` once EVERY
              //    required physical scrub succeeded, so any transient I/O failure leaves the
              //    claim retained (hidden via `buildOriginExcludedClaimLookup` and retryable via
              //    `reconcileLiveExclusionsUnlocked`).
              if (allSideScrubsSucceeded) {
                await store.writeClaims(
                  { ...liveSideClaimsStore, claims: kept },
                  { purgeClaimMetaIds: removeIds },
                );
                removedClaims = liveSideClaimsStore.claims.length - kept.length;
              }
            }
          }
          // Also scrub strictly-this-side-chat pending conflicts matching side exclusions.
          const liveManifestForSide = await store.readManifestRaw(binding.id).catch(() => null);
          if (liveManifestForSide && liveManifestForSide.pendingConflicts.length > 0) {
            const hydratedSideConflicts = await store
              .hydratePendingConflictsUnlocked(binding.id, liveManifestForSide.pendingConflicts)
              .catch(() => liveManifestForSide.pendingConflicts);
            const sideConflictExcluded = buildConflictExclusionFilter(
              updatedExclusionsStore,
              binding.threadId,
            );
            const excludedSideConflictIds = new Set<string>();
            for (const conflict of hydratedSideConflicts) {
              const strictlyThisSide =
                conflict.evidenceHandles.length > 0 &&
                conflict.evidenceHandles.every((h) => h.threadId === storedPlan.threadId);
              if (strictlyThisSide && sideConflictExcluded(conflict)) {
                excludedSideConflictIds.add(conflict.conflictId);
              }
            }
            if (excludedSideConflictIds.size > 0) {
              const keptConflicts = liveManifestForSide.pendingConflicts.filter(
                (conflict) => !excludedSideConflictIds.has(conflict.conflictId),
              );
              removedConflicts +=
                liveManifestForSide.pendingConflicts.length - keptConflicts.length;
              const nextSideManifest = {
                ...liveManifestForSide,
                pendingConflicts: keptConflicts,
              };
              await store.writeManifest(nextSideManifest).catch(() => {});
              await store
                .pruneConflictsForManifestUnlocked(binding.id, nextSideManifest)
                .catch(() => {});
            }
          }
          // Also scrub derived dream, relationship (`memory/people/*`, `memory/groups/*`), and
          // playbook (`playbooks/*`) lines carrying `origin:<thisSideThreadId>` that match the
          // side chat's exclusions, rebuilding `INDEX.md` files cleanly!
          const sideHomeDir = assistantHome(stateDir, "personal").directory(binding);
          const sideDerivedDirs: readonly {
            readonly relRoot: "dreams" | "memory/people" | "memory/groups" | "playbooks";
            readonly dirPath: string;
          }[] = [
            { relRoot: "dreams", dirPath: NodePath.join(sideHomeDir, "dreams") },
            {
              relRoot: "memory/people",
              dirPath: NodePath.join(sideHomeDir, "memory", "people"),
            },
            {
              relRoot: "memory/groups",
              dirPath: NodePath.join(sideHomeDir, "memory", "groups"),
            },
            { relRoot: "playbooks", dirPath: NodePath.join(sideHomeDir, "playbooks") },
          ];
          let sideTouchedPeople = false;
          let sideTouchedGroups = false;
          let sideTouchedPlaybooks = false;
          for (const { relRoot, dirPath } of sideDerivedDirs) {
            const walkedSideDerived = await walkPrivateMarkdownFiles(dirPath, 2).catch(() => []);
            for (const { relPath, fullPath } of walkedSideDerived) {
              if (relPath.toLowerCase() === "index.md") continue;
              if (
                relRoot === "dreams" &&
                relPath.replace(/\\/gu, "/") === "alignment/derived/ALIGNMENT_SYNTHESIS.md"
              ) {
                continue;
              }
              const rawContent = await readPrivateFile(fullPath, { maxBytes: 128 * 1024 }).catch(
                () => null,
              );
              if (!rawContent) continue;
              const lines = rawContent.split(/\r\n?|\n/u);
              const dropIdx = new Set<number>();
              for (let idx = 0; idx < lines.length; idx += 1) {
                const line = lines[idx]!;
                if (parseLineOriginThreadId(line) !== storedPlan.threadId) continue;
                const cleanedBody = line.replace(/\s*<!--[^>]*-->\s*$/u, "").trim();
                if (
                  lineMatchesProvenanceHandleExclusion(line, updatedExclLookup) ||
                  filterExcludedMemoryLines(line, updatedExclLookup).removedCount > 0 ||
                  textMatchesExclusionLookup(cleanedBody, updatedExclLookup)
                ) {
                  dropIdx.add(idx);
                }
              }
              if (dropIdx.size === 0) continue;
              const preserved = removeSelectedLinesPreservingBytes(rawContent, dropIdx);
              const pruned =
                relRoot === "dreams"
                  ? filterOriginScopedMarkdownLines(preserved.content, {
                      pruneEmptySubheadings: true,
                    }).content
                  : preserved.content;
              const hasRemainingBody = pruned
                .split(/\r\n?|\n/u)
                .some((l) => l.trim().length > 0 && !/^#{1,4}\s+/u.test(l.trim()));
              if (!pruned.trim() || !hasRemainingBody) {
                await NodeFSP.rm(fullPath, { force: true }).catch(() => {});
              } else {
                await replacePrivateFile(fullPath, pruned, { syncDir: true }).catch(() => {});
              }
              if (relRoot === "memory/people") sideTouchedPeople = true;
              else if (relRoot === "memory/groups") sideTouchedGroups = true;
              else if (relRoot === "playbooks") sideTouchedPlaybooks = true;
            }
          }
          if (sideTouchedPeople) {
            await rebuildRelationshipIndex({ stateDir, binding, entityType: "person" }).catch(
              () => {},
            );
          }
          if (sideTouchedGroups) {
            await rebuildRelationshipIndex({ stateDir, binding, entityType: "group" }).catch(
              () => {},
            );
          }
          if (sideTouchedPlaybooks) {
            await rebuildPlaybooksIndex({ stateDir, binding }).catch(() => {});
          }
        }

        // 5. Remove lines from standing files, nested notes/memory/dreams/playbooks, and side daily logs.
        // Expand any selection touching a PEM private key delimiter to remove the ENTIRE PEM block
        // so Forget can never strip delimiters and leave an unredacted key body exposed!
        let removedHomeNotes = 0;
        let touchedPeopleIndex = false;
        let touchedGroupsIndex = false;
        let touchedPlaybooksIndex = false;
        if (homeNoteFiles.size > 0) {
          for (const [, { subdir, relPath, filePath, text, indices }] of homeNoteFiles) {
            const preserved = removeSelectedLinesPreservingBytes(text, indices);
            removedHomeNotes += preserved.removedCount;
            const normRel = relPath.replace(/\\/gu, "/");
            const isEntityOrPlaybook =
              (subdir === "memory" &&
                (normRel.startsWith("people/") || normRel.startsWith("groups/"))) ||
              subdir === "playbooks";
            const isDreamFile =
              subdir === "dreams" && normRel !== "alignment/derived/ALIGNMENT_SYNTHESIS.md";
            if (subdir === "memory" && normRel.startsWith("people/")) touchedPeopleIndex = true;
            if (subdir === "memory" && normRel.startsWith("groups/")) touchedGroupsIndex = true;
            if (subdir === "playbooks") touchedPlaybooksIndex = true;

            let finalContent = preserved.content;
            if (isDreamFile) {
              finalContent = filterOriginScopedMarkdownLines(finalContent, {
                pruneEmptySubheadings: true,
              }).content;
            }
            const hasRemainingBody = finalContent
              .split(/\r\n?|\n/u)
              .some((l) => l.trim().length > 0 && !/^#{1,4}\s+/u.test(l.trim()));
            if (
              subdir !== "standing" &&
              (!finalContent.trim() || ((isEntityOrPlaybook || isDreamFile) && !hasRemainingBody))
            ) {
              await NodeFSP.rm(filePath, { force: true });
            } else {
              await replacePrivateFile(filePath, finalContent, { syncDir: true });
            }
          }
        }
        if (touchedPeopleIndex) {
          await rebuildRelationshipIndex({ stateDir, binding, entityType: "person" }).catch(
            () => {},
          );
        }
        if (touchedGroupsIndex) {
          await rebuildRelationshipIndex({ stateDir, binding, entityType: "group" }).catch(
            () => {},
          );
        }
        if (touchedPlaybooksIndex) {
          await rebuildPlaybooksIndex({ stateDir, binding }).catch(() => {});
        }
        // Never let an LLM-paraphrased forgotten fact survive in ALIGNMENT_SYNTHESIS.md:
        // rebuild deterministically when `mode=llm`; otherwise only strip matching excluded lines.
        if (storedPlan.scope === "main" && selected.length > 0 && removedClaims === 0) {
          const synthPath = NodePath.join(
            assistantHome(stateDir, "personal").directory(binding),
            "dreams",
            "alignment",
            "derived",
            "ALIGNMENT_SYNTHESIS.md",
          );
          const existingSynth = await readPrivateFile(synthPath, { maxBytes: 16 * 1024 }).catch(
            () => null,
          );
          if (existingSynth !== null) {
            const prov = parseAlignmentSynthesisProvenance(existingSynth);
            if (prov?.mode === "llm") {
              const nowMs = Date.parse(nowIso);
              const effectiveNowMs = Number.isFinite(nowMs)
                ? nowMs
                : DateTime.toEpochMillis(DateTime.nowUnsafe());
              const durableLines = await buildSalienceRankedSynthesisLines(
                keptClaimsAfterForget,
                effectiveNowMs,
              );
              await rebuildAlignmentSynthesis({
                stateDir,
                binding,
                nowIso,
                synthesisLines: durableLines,
              }).catch(() => {});
            } else {
              const filteredSynth = filterExcludedMemoryLines(existingSynth, updatedExclLookup);
              if (filteredSynth.removedCount > 0) {
                const hasBody = filteredSynth.content
                  .split(/\r\n?|\n/u)
                  .some((l) => l.trim().length > 0 && !/^#{1,4}\s+/u.test(l.trim()));
                if (!hasBody) {
                  await NodeFSP.rm(synthPath, { force: true }).catch(() => {});
                } else {
                  await replacePrivateFile(synthPath, filteredSynth.content, {
                    syncDir: true,
                  }).catch(() => {});
                }
              }
            }
          }
        }

        // 6. On main-scope Forget, clear the disposable embedding index sidecar completely;
        // on side-scope Forget, scrub forgotten side content hashes, source handles, AND all vectors
        // owned by that side chat origin so raw message/exchange vectors never linger!
        if (selected.length > 0) {
          if (storedPlan.scope === "main") {
            await memoryEmbeddingIndexStore(stateDir).clear(binding.id);
          } else {
            const hashesToScrub = new Set<string>();
            const handlesToScrub = new Set<string>();
            for (const target of selected) {
              hashesToScrub.add(target.contentHash);
              for (const h of target.extraContentHashes ?? []) hashesToScrub.add(h);
              for (const h of fingerprintMemoryContentCandidates(target.excerpt)) {
                hashesToScrub.add(h);
              }
              const redactedExcerpt = redactMemorySecrets(target.excerpt).text.trim();
              if (redactedExcerpt) {
                for (const h of fingerprintMemoryContentCandidates(redactedExcerpt)) {
                  hashesToScrub.add(h);
                }
              }
              if (target.expectedLineText) {
                for (const h of fingerprintMemoryContentCandidates(target.expectedLineText)) {
                  hashesToScrub.add(h);
                }
                const redactedRaw = redactMemorySecrets(target.expectedLineText).text.trim();
                if (redactedRaw) {
                  for (const h of fingerprintMemoryContentCandidates(redactedRaw)) {
                    hashesToScrub.add(h);
                  }
                }
              }
              if (target.sourceHandle && !/^origin:/iu.test(target.sourceHandle)) {
                handlesToScrub.add(target.sourceHandle);
              }
              for (const h of target.extraSourceHandles ?? []) {
                if (!/^origin:/iu.test(h)) handlesToScrub.add(h);
              }
            }
            await memoryEmbeddingIndexStore(stateDir).scrubContentHashes(
              binding.id,
              hashesToScrub,
              {
                sourceHandles: handlesToScrub,
                originThreadId: storedPlan.threadId,
              },
            );
          }
          // Scrub any pending side-chat hub briefings matching newly recorded exclusions so
          // forgotten side-chat summaries/reports disappear immediately before delivery.
          const sideScopeThreadId = storedPlan.scope === "side" ? storedPlan.threadId : undefined;
          await chatHubStore(stateDir)
            .scrubForgotten(binding.id, updatedExclusionsStore, sideScopeThreadId)
            .catch(() => {});
          // Scrub Phase 2B goal bookkeeping (AI briefings/updates/suggestions) and idea execution
          // records in BOTH main and side Forget scopes, deriving match terms from BOTH `plan.query`
          // AND selected targets' excerpts/claim/note texts so Forget-by-`sourceHandle` with an
          // empty query scrubs thoroughly!
          const scrubTermsSet = new Set<string>();
          const addScrubTerm = (raw: string | undefined) => {
            if (!raw) return;
            const norm = normalizeMemoryMatchText(raw);
            if (norm.length >= 2) scrubTermsSet.add(norm);
            const redactedNorm = normalizeMemoryMatchText(redactMemorySecrets(raw).text);
            if (redactedNorm.length >= 2) scrubTermsSet.add(redactedNorm);
          };
          addScrubTerm(storedPlan.plan.query);
          for (const target of selected) {
            addScrubTerm(target.excerpt);
            addScrubTerm(target.expectedLineText);
            addScrubTerm(target.expectedNoteSummary);
          }
          const forgetScrubTerms = Array.from(scrubTermsSet).slice(0, 64);

          await goalBookkeepingStore(stateDir)
            .scrubForgotten(binding.id, updatedExclusionsStore, sideScopeThreadId, forgetScrubTerms)
            .catch(() => {});
          await ideaExecutionsStore(stateDir)
            .scrubForgotten(binding.id, updatedExclusionsStore, sideScopeThreadId, forgetScrubTerms)
            .catch(() => {});
          if (storedPlan.scope === "main") {
            await spaceAppsStore(stateDir)
              .scrubForgotten(binding.id, updatedExclusionsStore, undefined, forgetScrubTerms)
              .catch(() => {});
            await spaceStateStore(stateDir)
              .scrubForgotten(binding.id, updatedExclusionsStore, undefined, forgetScrubTerms)
              .catch(() => {});
          }
          await spaceProposalsStore(stateDir)
            .scrubForgotten(binding.id, updatedExclusionsStore, sideScopeThreadId, forgetScrubTerms)
            .catch(() => {});
          // Scrub Phase 2A Heartbeat, Proactive Outreach, Proactive Editions, and Phase 1B Task Hub
          // sidecars across BOTH Main Forget and Side-Chat Forget so forgotten or side-origin
          // summaries/findings/deliveries/notices vanish immediately from disk and UI!
          await heartbeatStore(stateDir)
            .scrubForgotten(binding.id, updatedExclusionsStore, sideScopeThreadId, forgetScrubTerms)
            .catch(() => {});
          await proactiveOutreachStore(stateDir)
            .scrubForgotten(binding.id, updatedExclusionsStore, sideScopeThreadId, forgetScrubTerms)
            .catch(() => {});
          await proactiveEditionsStore(stateDir, binding, binding.threadId)
            .scrubForgotten(updatedExclusionsStore, sideScopeThreadId, forgetScrubTerms)
            .catch(() => {});
          if (sideScopeThreadId !== undefined) {
            await proactiveEditionsStore(stateDir, binding, sideScopeThreadId)
              .scrubForgotten(updatedExclusionsStore, sideScopeThreadId, forgetScrubTerms)
              .catch(() => {});
          }
          await taskHubStore(stateDir)
            .scrubForgotten(binding.id, updatedExclusionsStore, sideScopeThreadId, forgetScrubTerms)
            .catch(() => {});

          // Scrub synthesized taste projection & feed enrichments through the shared per-binding
          // feed-taste lock (`tFile.update`) so there are zero lost-update races with
          // PavraJournalService, and notify subscribers after scrubbing completes!
          const targetedItemIds = new Set<string>();
          for (const target of selected) {
            if (target.journalFeedItemId) targetedItemIds.add(target.journalFeedItemId);
            if (target.journalIdeaItemId) targetedItemIds.add(target.journalIdeaItemId);
          }
          const mainScopeProjectionAffected = storedPlan.scope === "main" && selected.length > 0;
          const tasteThreadsToScrub = new Set<ThreadId>([storedPlan.threadId]);
          if (storedPlan.scope === "main") {
            tasteThreadsToScrub.add(binding.threadId);
            const liveWsForScrub = await assistantWorkspaceStore(stateDir)
              .read(binding)
              .catch(() => null);
            for (const c of liveWsForScrub?.chats ?? []) {
              tasteThreadsToScrub.add(c.threadId);
            }
          }
          let anyFeedTasteScrubbed = false;
          for (const tid of tasteThreadsToScrub) {
            try {
              const tFile = feedTasteFile(stateDir, binding, tid);
              const tLookup = buildExclusionLookup(updatedExclusionsStore, tid);
              const result = await tFile.update((tState) => {
                const projSummary = tState.preferencesProjection?.summary ?? "";
                const clearProjectionForMain =
                  mainScopeProjectionAffected &&
                  tid === binding.threadId &&
                  tState.preferencesProjection !== undefined;
                const projExcluded = Boolean(
                  clearProjectionForMain ||
                  (projSummary &&
                    textMatchesExclusionLookup(projSummary, tLookup, {
                      extraTerms: forgetScrubTerms,
                    })),
                );
                const provByItemId = new Map(
                  (tState.editorialProvenance ?? []).map((row) => [row.itemId, row] as const),
                );
                const isEnrichmentScrubbed = (
                  en: NonNullable<typeof tState.feedEnrichment>[number],
                ): boolean => {
                  if (targetedItemIds.has(en.itemId)) return true;
                  if (
                    tLookup.sourceHandleHashes.has(
                      fingerprintSourceHandle(`feed:${tid}:${en.itemId}`),
                    ) ||
                    tLookup.sourceHandleHashes.has(
                      fingerprintSourceHandle(`brief:${tid}:${en.itemId}`),
                    )
                  ) {
                    return true;
                  }
                  const prov = provByItemId.get(en.itemId);
                  if (prov) {
                    const provMsgIds = [
                      prov.requestMessageId,
                      prov.answerMessageId,
                      ...(prov.extraMessageIds ?? []),
                    ];
                    for (const mid of provMsgIds) {
                      if (
                        tLookup.sourceHandleHashes.has(
                          fingerprintSourceHandle(`message:${tid}:${mid}`),
                        ) ||
                        tLookup.sourceHandleHashes.has(
                          fingerprintSourceHandle(`chat:${tid}:${mid}`),
                        )
                      ) {
                        return true;
                      }
                    }
                  }
                  // Check each enrichment field individually against exclusion lookup + target
                  // terms + token/CJK spans so no forgotten phrase can survive in any field.
                  const fields: ReadonlyArray<string | undefined> = [
                    en.category,
                    en.kicker,
                    en.whyDidISeeThis,
                    ...(en.sources?.flatMap((s) => [s.title, s.publisher]) ?? []),
                  ];
                  return fields.some((field) =>
                    textMatchesExclusionLookup(field, tLookup, { extraTerms: forgetScrubTerms }),
                  );
                };
                const nextEnrich = tState.feedEnrichment?.filter((en) => !isEnrichmentScrubbed(en));
                const enrichChanged =
                  (nextEnrich?.length ?? 0) !== (tState.feedEnrichment?.length ?? 0);
                if (!projExcluded && !enrichChanged) return null;
                const { preferencesProjection: _dropProj, ...restTaste } = tState;
                return {
                  ...restTaste,
                  ...(projExcluded
                    ? {}
                    : tState.preferencesProjection
                      ? { preferencesProjection: tState.preferencesProjection }
                      : {}),
                  ...(nextEnrich !== undefined ? { feedEnrichment: nextEnrich } : {}),
                  sequence: tState.sequence + 1,
                  updatedAt: nowIso,
                };
              });
              if (result.changed) {
                anyFeedTasteScrubbed = true;
              }
            } catch {
              // Ignore unreadable taste sidecars during best-effort post-sweep scrub.
            }
          }
          if (anyFeedTasteScrubbed) {
            emitFeedTasteStoreChanged(stateDir);
          }
        }

        return {
          planId: storedPlan.plan.planId,
          executedAt: nowIso,
          removedMemoryLines,
          removedClaims,
          removedPrivateNotes,
          removedHomeNotes,
          removedSharedSummaries,
          removedConflicts,
          exclusionsRecorded: newExclusions.length,
          providerRetentionNotice: true,
        };
      }),
    );
  } catch (err) {
    if (!memoryMutationsStarted && workspaceRollbackState) {
      try {
        if (input.restoreWorkspaceTargets) {
          await input.restoreWorkspaceTargets(workspaceRollbackState);
        } else {
          const wsStore = assistantWorkspaceStore(stateDir);
          const liveWs = await wsStore.read(binding);
          await wsStore.write(
            binding,
            mergeWorkspaceForgetRollback(liveWs, workspaceRollbackState),
          );
          if (workspaceRollbackState.removedGoalMeta.length > 0) {
            const meta = goalMetaStore(stateDir);
            for (const entry of workspaceRollbackState.removedGoalMeta) {
              await meta.upsert(binding.id, entry.goalId, {
                origin: entry.origin,
                status: entry.status,
                category: entry.category,
                completedAt: entry.completedAt,
                lastEventAt: entry.lastEventAt,
              });
            }
          }
          if (
            workspaceRollbackState.removedRoutineLinks.length > 0 ||
            workspaceRollbackState.removedProposalLinks.length > 0
          ) {
            const linksStore = routineGoalLinksStore(stateDir);
            const curLinks = await linksStore.read(binding);
            const existingRoutineKeys = new Set(
              curLinks.routines.map((r) => `${r.threadId}:${r.id}`),
            );
            const existingProposalKeys = new Set(
              curLinks.proposals.map((p) => `${p.threadId}:${p.id}`),
            );
            await linksStore.write(binding, {
              ...curLinks,
              routines: [
                ...workspaceRollbackState.removedRoutineLinks.filter(
                  (r) => !existingRoutineKeys.has(`${r.threadId}:${r.id}`),
                ),
                ...curLinks.routines,
              ],
              proposals: [
                ...workspaceRollbackState.removedProposalLinks.filter(
                  (p) => !existingProposalKeys.has(`${p.threadId}:${p.id}`),
                ),
                ...curLinks.proposals,
              ],
            });
          }
        }
      } catch {
        // Best-effort workspace compensation; always propagate the original validation error.
      }
    }
    throw err;
  }
}
