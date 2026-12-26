// oxlint-disable effecttsgo/node-builtin-import -- Atomic Forget Plan & Sweep across MEMORY.md, claims, notes, summaries, and conflicts.
import * as NodeCrypto from "node:crypto";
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
import { countThreadSearchOccurrences } from "@t3tools/shared/threadSearch";
import {
  AssistantFileError,
  assistantHome,
  type Binding,
  ensureLocalDirectory,
  isMissingFileError,
  readPrivateFile,
  replacePrivateFile,
} from "./assistantHome.ts";
import { conversationFile, sharedFile } from "./journalStore.ts";
import {
  canonicalEvidenceHandleKey,
  fingerprintMemoryContent,
  fingerprintSourceHandle,
  sha256Hex,
} from "./memoryRedaction.ts";
import { memoryVersionStore, type MemoryExclusionEntry } from "./memoryVersioning.ts";
import { withBindingMemoryLock } from "./memoryWriteCoordinator.ts";

const FORGET_PLAN_TTL_MS = 15 * 60_000;
const SAFE_NOTE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}\.(?:md|txt)$/u;

export interface InternalForgetTarget extends PavraMemoryForgetTarget {
  readonly memoryLineIndex?: number;
  readonly expectedLineText?: string;
  readonly claimId?: string;
  readonly expectedClaimHash?: string;
  readonly privateNoteId?: string;
  readonly privateNoteThreadId?: ThreadId;
  readonly expectedNoteSummary?: string;
  readonly homeNoteFile?: string;
  readonly homeNoteLineIndex?: number;
  readonly sharedSummaryId?: string;
  readonly expectedSharedSummary?: string;
  readonly conflictId?: string;
  readonly extraSourceHandles?: readonly string[];
}

export interface StoredForgetPlan {
  readonly bindingId: string;
  readonly threadId: ThreadId;
  readonly memoryBaseRevision: string;
  readonly homeNoteRevisions: Readonly<Record<string, string>>;
  readonly journalSequences: Readonly<Record<string, number>>;
  readonly sharedSequence: number;
  readonly plan: PavraMemoryForgetPlan;
  readonly targets: readonly InternalForgetTarget[];
}

export interface JournalForgetRequest {
  readonly privateNotesByThread: ReadonlyMap<ThreadId, ReadonlySet<string>>;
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

export async function buildForgetPlan(input: {
  readonly stateDir: string;
  readonly binding: Binding;
  readonly threadId: ThreadId;
  readonly query?: string;
  readonly claimId?: string;
  readonly sourceHandle?: string;
  readonly nowIso: string;
}): Promise<StoredForgetPlan> {
  const { stateDir, binding, threadId, nowIso } = input;
  const store = memoryVersionStore(stateDir);

  const [manifest, claimsStore, diskMemory, shared, currentConv, mainConv] = await Promise.all([
    store.reconcileWithDisk(binding, nowIso),
    store.readClaims(binding.id),
    store.readDiskMemory(binding),
    sharedFile(stateDir, binding).read(),
    conversationFile(stateDir, binding, threadId).read(),
    threadId === binding.threadId
      ? Promise.resolve(null)
      : conversationFile(stateDir, binding, binding.threadId).read(),
  ]);

  const targetClaim = input.claimId
    ? claimsStore.claims.find((c) => c.claimId === input.claimId && c.status !== "forgotten")
    : undefined;
  const effectiveQuery = input.query?.trim() || targetClaim?.text || "";
  const effectiveHandles = new Set<string>();
  if (input.sourceHandle?.trim()) effectiveHandles.add(input.sourceHandle.trim());
  if (targetClaim) {
    effectiveHandles.add(`claim:${targetClaim.claimId}`);
    for (const h of targetClaim.evidenceHandles) {
      effectiveHandles.add(canonicalEvidenceHandleKey(h));
    }
  }

  const targets: InternalForgetTarget[] = [];
  const push = (target: InternalForgetTarget) => {
    if (targets.length < PAVRA_MEMORY_FORGET_TARGETS_MAX) targets.push(target);
  };

  // 1. Scan MEMORY.md lines
  const memLines = diskMemory.content.split(/\r\n?|\n/u);
  for (let i = 0; i < memLines.length; i += 1) {
    const rawLine = memLines[i]!;
    const line = rawLine.trim();
    if (!line) continue;
    const hit =
      (effectiveQuery && matchesQuery(line, effectiveQuery)) ||
      (targetClaim &&
        fingerprintMemoryContent(line) === fingerprintMemoryContent(targetClaim.text));
    if (hit) {
      push({
        targetId: `memory_line:${i + 1}`,
        locationKind: "memory_line",
        label: `MEMORY.md:${i + 1}`,
        excerpt: line.slice(0, 400),
        sourceHandle: `memory:L${i + 1}`,
        contentHash: fingerprintMemoryContent(line),
        memoryLineIndex: i,
        expectedLineText: rawLine,
      });
    }
  }

  // 2. Scan claims.json
  for (const claim of claimsStore.claims) {
    if (claim.status === "forgotten") continue;
    const handleKeys = [
      `claim:${claim.claimId}`,
      ...claim.evidenceHandles.map(canonicalEvidenceHandleKey),
    ];
    const hit =
      claim.claimId === input.claimId ||
      (effectiveQuery &&
        (matchesQuery(claim.text, effectiveQuery) ||
          (claim.quote ? matchesQuery(claim.quote, effectiveQuery) : false))) ||
      handleKeys.some((h) => effectiveHandles.has(h));
    if (hit) {
      push({
        targetId: `claim:${claim.claimId}`,
        locationKind: "claim",
        label: `Claim (${claim.kind})`,
        excerpt: claim.text.slice(0, 400),
        sourceHandle: `claim:${claim.claimId}`,
        contentHash: fingerprintMemoryContent(claim.text),
        claimId: claim.claimId,
        expectedClaimHash: claimFingerprint(claim.text, claim.updatedAt),
        extraSourceHandles: handleKeys,
      });
    }
  }

  // 3. Scan assistants/<bindingId>/notes/* after validating full parent directory chain.
  const homeNoteRevisions: Record<string, string> = {};
  try {
    const notesDir = await ensureHomeNotesDirChain(stateDir, binding);
    const entries = await NodeFSP.readdir(notesDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !SAFE_NOTE_FILENAME_RE.test(entry.name)) continue;
      try {
        const text = await readPrivateFile(NodePath.join(notesDir, entry.name), {
          maxBytes: 64 * 1024,
        });
        const fileHash = sha256Hex(text);
        const lines = text.split(/\r\n?|\n/u);
        for (let i = 0; i < lines.length; i += 1) {
          const rawLine = lines[i]!;
          const line = rawLine.trim();
          if (!line) continue;
          if (effectiveQuery && matchesQuery(line, effectiveQuery)) {
            homeNoteRevisions[entry.name] = fileHash;
            push({
              targetId: `home_note:${entry.name}:${i + 1}`,
              locationKind: "home_note",
              label: `notes/${entry.name}:${i + 1}`,
              excerpt: line.slice(0, 400),
              sourceHandle: `home_note:${entry.name}:L${i + 1}`,
              contentHash: fingerprintMemoryContent(line),
              homeNoteFile: entry.name,
              homeNoteLineIndex: i,
              expectedLineText: rawLine,
            });
          }
        }
      } catch {
        // Ignore unreadable or linked files during preview scan.
      }
    }
  } catch (cause) {
    if (!isMissingFileError(cause)) throw cause;
  }

  // 4. Scan private notes (current chat + main chat)
  const journalSequences: Record<string, number> = {};
  const convList = mainConv ? [currentConv, mainConv] : [currentConv];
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
        push({
          targetId: `private_note:${conv.threadId}:${note.id}`,
          locationKind: "private_note",
          label: "Private note",
          excerpt: note.summary.slice(0, 400),
          sourceHandle: noteHandle,
          contentHash: fingerprintMemoryContent(note.summary),
          privateNoteId: note.id,
          privateNoteThreadId: conv.threadId,
          expectedNoteSummary: note.summary,
          extraSourceHandles: [noteHandle, msgHandle],
        });
      }
    }
  }

  // 5. Scan confirmed shared summaries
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

  // 6. Scan pending Dreaming conflicts
  for (const conflict of manifest.pendingConflicts) {
    const conflictHandles = conflict.evidenceHandles.map(canonicalEvidenceHandleKey);
    const hit =
      (conflict.existingClaimId !== undefined && conflict.existingClaimId === input.claimId) ||
      (effectiveQuery &&
        (matchesQuery(conflict.candidateText, effectiveQuery) ||
          matchesQuery(conflict.currentText, effectiveQuery))) ||
      conflictHandles.some((h) => effectiveHandles.has(h));
    if (hit) {
      push({
        targetId: `pending_conflict:${conflict.conflictId}`,
        locationKind: "pending_conflict",
        label: "Pending conflict",
        excerpt: conflict.candidateText.slice(0, 400),
        sourceHandle: `conflict:${conflict.conflictId}`,
        contentHash: fingerprintMemoryContent(conflict.candidateText),
        conflictId: conflict.conflictId,
        extraSourceHandles: conflictHandles,
      });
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
        excerpt,
        ...(sourceHandle ? { sourceHandle } : {}),
        contentHash,
      }),
    ),
  };

  return {
    bindingId: binding.id,
    threadId,
    memoryBaseRevision: diskMemory.revision,
    homeNoteRevisions,
    journalSequences,
    sharedSequence: shared.sequence,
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
}): Promise<PavraMemoryForgetReceipt> {
  const { stateDir, binding, storedPlan, nowIso } = input;
  const selectedIds = new Set(input.targetIds);
  const selected = storedPlan.targets.filter((t) => selectedIds.has(t.targetId));

  return withBindingMemoryLock(stateDir, binding.id, async () => {
    const store = memoryVersionStore(stateDir);

    const memoryLineTargets = selected.filter(
      (t) => t.locationKind === "memory_line" && t.memoryLineIndex !== undefined,
    );
    const claimTargets = selected.filter(
      (t) => t.locationKind === "claim" && t.claimId !== undefined,
    );
    const homeNoteTargets = selected.filter(
      (t) =>
        t.locationKind === "home_note" &&
        t.homeNoteFile !== undefined &&
        t.homeNoteLineIndex !== undefined &&
        SAFE_NOTE_FILENAME_RE.test(t.homeNoteFile),
    );
    const privateNoteTargets = selected.filter(
      (t) =>
        t.locationKind === "private_note" &&
        t.privateNoteId !== undefined &&
        t.privateNoteThreadId !== undefined,
    );
    const sharedSummaryTargets = selected.filter(
      (t) => t.locationKind === "shared_summary" && t.sharedSummaryId !== undefined,
    );
    const conflictTargets = selected.filter(
      (t) => t.locationKind === "pending_conflict" && t.conflictId !== undefined,
    );

    // 0. Revalidate EVERY selected target under the shared write lock BEFORE writing exclusions
    // or mutating ANY file. A stale preview fails cleanly with zero side effects.
    const disk = await store.readDiskMemory(binding);
    const manifest = await store.reconcileWithDisk(binding, nowIso);
    const claimsStore = await store.readClaims(binding.id);

    if (memoryLineTargets.length > 0) {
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
      { readonly text: string; readonly indices: Set<number> }
    >();
    if (homeNoteTargets.length > 0) {
      const notesDir = await ensureHomeNotesDirChain(stateDir, binding);
      const byFile = new Map<string, InternalForgetTarget[]>();
      for (const target of homeNoteTargets) {
        const list = byFile.get(target.homeNoteFile!) ?? [];
        list.push(target);
        byFile.set(target.homeNoteFile!, list);
      }
      for (const [fileName, fileTargets] of byFile) {
        const filePath = NodePath.join(notesDir, fileName);
        let text: string;
        try {
          text = await readPrivateFile(filePath, { maxBytes: 64 * 1024 });
        } catch (cause) {
          if (isMissingFileError(cause)) {
            throw stalePreviewError(`notes/${fileName} changed since preview.`);
          }
          throw cause;
        }
        const expectedFileHash = storedPlan.homeNoteRevisions[fileName];
        if (!expectedFileHash || sha256Hex(text) !== expectedFileHash) {
          throw stalePreviewError(`notes/${fileName} changed since preview.`);
        }
        const lines = text.split(/\r\n?|\n/u);
        const indices = new Set<number>();
        for (const target of fileTargets) {
          const currentLine = lines[target.homeNoteLineIndex!];
          if (
            currentLine === undefined ||
            (target.expectedLineText !== undefined && currentLine !== target.expectedLineText) ||
            fingerprintMemoryContent(currentLine) !== target.contentHash
          ) {
            throw stalePreviewError(`A selected line in notes/${fileName} changed since preview.`);
          }
          indices.add(target.homeNoteLineIndex!);
        }
        homeNoteFiles.set(fileName, { text, indices });
      }
    }

    const privateByThread = new Map<ThreadId, Set<string>>();
    for (const target of privateNoteTargets) {
      let set = privateByThread.get(target.privateNoteThreadId!);
      if (!set) {
        set = new Set();
        privateByThread.set(target.privateNoteThreadId!, set);
      }
      set.add(target.privateNoteId!);
    }
    for (const [convThreadId, noteIds] of privateByThread) {
      const conv = await conversationFile(stateDir, binding, convThreadId).read();
      const expectedSeq = storedPlan.journalSequences[convThreadId];
      if (expectedSeq === undefined || conv.sequence !== expectedSeq) {
        throw stalePreviewError("Private notes changed since preview.");
      }
      const existingIds = new Set(conv.notes.map((n) => n.id));
      for (const noteId of noteIds) {
        if (!existingIds.has(noteId)) {
          throw stalePreviewError("A selected private note was already removed.");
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

    // 0b. Pre-compute opaque exclusion tombstones and validate storage capacity BEFORE mutating
    // journal/shared summaries so hitting MAX_EXCLUSIONS fails closed with zero partial removals.
    const exclusionsStore = await store.readExclusions(binding.id);
    const newExclusions: MemoryExclusionEntry[] = [];
    const seenContent = new Set(
      exclusionsStore.exclusions.map((e) => e.contentHash).filter(Boolean),
    );
    const seenHandles = new Set(
      exclusionsStore.exclusions.map((e) => e.sourceHandleHash).filter(Boolean),
    );

    for (const target of selected) {
      const handles = new Set<string>();
      if (target.sourceHandle) handles.add(target.sourceHandle);
      for (const h of target.extraSourceHandles ?? []) handles.add(h);

      if (!seenContent.has(target.contentHash)) {
        seenContent.add(target.contentHash);
        newExclusions.push({
          id: NodeCrypto.randomUUID(),
          scopeKey: `binding:${binding.id}`,
          contentHash: target.contentHash,
          createdAt: nowIso,
        });
      }
      for (const rawHandle of handles) {
        const hash = fingerprintSourceHandle(rawHandle);
        if (seenHandles.has(hash)) continue;
        seenHandles.add(hash);
        newExclusions.push({
          id: NodeCrypto.randomUUID(),
          scopeKey: `binding:${binding.id}`,
          sourceHandleHash: hash,
          createdAt: nowIso,
        });
      }
    }

    if (newExclusions.length > 0) {
      await store.validateExclusionsCapacity({
        ...exclusionsStore,
        exclusions: [...newExclusions, ...exclusionsStore.exclusions],
      });
    }

    // 1. Execute journal/shared-summary mutation via PavraJournalService (when supplied) before
    // recording exclusions if it can still fail on sequence conflict under the journal lock.
    let removedPrivateNotes = 0;
    let removedSharedSummaries = 0;
    if (privateByThread.size > 0 || sharedIds.size > 0) {
      if (input.removeJournalTargets) {
        const journalRes = await input.removeJournalTargets({
          privateNotesByThread: privateByThread,
          expectedJournalSequences: storedPlan.journalSequences,
          sharedSummaryIds: sharedIds,
          expectedSharedSequence: storedPlan.sharedSequence,
        });
        removedPrivateNotes = journalRes.removedPrivateNotes;
        removedSharedSummaries = journalRes.removedSharedSummaries;
      } else {
        for (const [convThreadId, noteIds] of privateByThread) {
          const file = conversationFile(stateDir, binding, convThreadId);
          const conv = await file.read();
          const kept = conv.notes.filter((n) => !noteIds.has(n.id));
          const dropped = conv.notes.length - kept.length;
          if (dropped > 0) {
            removedPrivateNotes += dropped;
            const ignored = [
              ...Array.from(noteIds),
              ...conv.ignored.filter((id) => !noteIds.has(id)),
            ].slice(0, 256);
            await file.write({
              ...conv,
              sequence: conv.sequence + 1,
              notes: kept,
              ignored,
            });
          }
        }
        if (sharedIds.size > 0) {
          const file = sharedFile(stateDir, binding);
          const common = await file.read();
          const kept = common.shared.filter((row) => !sharedIds.has(row.id));
          removedSharedSummaries = common.shared.length - kept.length;
          if (removedSharedSummaries > 0) {
            await file.write({
              ...common,
              sequence: common.sequence + 1,
              shared: kept,
            });
          }
        }
      }
    }

    // 2. Persist opaque exclusion tombstones (never storing forgotten plaintext!).
    if (newExclusions.length > 0) {
      await store.writeExclusions({
        ...exclusionsStore,
        exclusions: [...newExclusions, ...exclusionsStore.exclusions],
      });
    }

    // 3. Remove selected MEMORY.md lines & bump exclusionEpoch atomically.
    const lineIndices = new Set(memoryLineTargets.map((t) => t.memoryLineIndex!));
    const conflictIdsToRemove = new Set(conflictTargets.map((t) => t.conflictId!));
    let removedMemoryLines = 0;
    let removedConflicts = 0;

    if (lineIndices.size > 0) {
      const lines = disk.content.split(/\r\n?|\n/u);
      const keptLines = lines.filter((_, idx) => {
        if (lineIndices.has(idx)) {
          removedMemoryLines += 1;
          return false;
        }
        return true;
      });
      const nextContent = keptLines
        .join("\n")
        .replace(/\n{3,}/gu, "\n\n")
        .trimEnd();
      const committed = await store.commitMemoryWrite({
        binding,
        baseRevision: disk.revision,
        content: nextContent,
        actor: "forget",
        operator: "owner",
        summary: `Forgot ${removedMemoryLines} memory line(s)`,
        nowIso,
        enforceExclusions: true,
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
    } else if (selected.length > 0) {
      const keptConflicts =
        conflictIdsToRemove.size > 0
          ? manifest.pendingConflicts.filter((c) => !conflictIdsToRemove.has(c.conflictId))
          : manifest.pendingConflicts;
      removedConflicts = manifest.pendingConflicts.length - keptConflicts.length;
      await store.writeManifest({
        ...manifest,
        exclusionEpoch: (manifest.exclusionEpoch ?? 0) + 1,
        pendingConflicts: keptConflicts,
      });
    }

    // 4. Remove forgotten claims completely (zero forgotten plaintext remains in claims.json).
    const claimIds = new Set(claimTargets.map((t) => t.claimId!));
    let removedClaims = 0;
    if (claimIds.size > 0) {
      const kept = claimsStore.claims.filter((c) => !claimIds.has(c.claimId));
      removedClaims = claimsStore.claims.length - kept.length;
      if (removedClaims > 0) {
        await store.writeClaims({ ...claimsStore, claims: kept });
      }
    }

    // 5. Remove lines from assistants/<bindingId>/notes/* (propagate write failures cleanly!).
    let removedHomeNotes = 0;
    if (homeNoteFiles.size > 0) {
      const notesDir = await ensureHomeNotesDirChain(stateDir, binding);
      for (const [fileName, { text, indices }] of homeNoteFiles) {
        const filePath = NodePath.join(notesDir, fileName);
        const lines = text.split(/\r\n?|\n/u);
        const kept = lines.filter((_, idx) => !indices.has(idx));
        removedHomeNotes += lines.length - kept.length;
        const nextText = kept.join("\n").trim();
        if (!nextText) {
          await NodeFSP.rm(filePath, { force: true });
        } else {
          await replacePrivateFile(filePath, nextText + "\n", { syncDir: true });
        }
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
  });
}
