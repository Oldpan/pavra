// oxlint-disable effecttsgo/node-builtin-import -- Atomic Forget Plan & Sweep across MEMORY.md, claims, notes, summaries, and conflicts.
import * as NodeCrypto from "node:crypto";
import * as DateTime from "effect/DateTime";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  PAVRA_MEMORY_FORGET_TARGETS_MAX,
  type PavraMemoryForgetPlan,
  type PavraMemoryForgetReceipt,
  type PavraMemoryForgetTarget,
  type ThreadId,
} from "@t3tools/contracts";
import { countThreadSearchOccurrences } from "@t3tools/shared/threadSearch";
import {
  assistantHome,
  type Binding,
  isMissingFileError,
  readPrivateFile,
  replacePrivateFile,
} from "./assistantHome.ts";
import { conversationFile, sharedFile } from "./journalStore.ts";
import {
  canonicalEvidenceHandleKey,
  fingerprintMemoryContent,
  fingerprintSourceHandle,
} from "./memoryRedaction.ts";
import { memoryVersionStore, type MemoryExclusionEntry } from "./memoryVersioning.ts";

const FORGET_PLAN_TTL_MS = 15 * 60_000;
const SAFE_NOTE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}\.(?:md|txt)$/u;

export interface InternalForgetTarget extends PavraMemoryForgetTarget {
  readonly memoryLineIndex?: number;
  readonly claimId?: string;
  readonly privateNoteId?: string;
  readonly privateNoteThreadId?: ThreadId;
  readonly homeNoteFile?: string;
  readonly homeNoteLineIndex?: number;
  readonly sharedSummaryId?: string;
  readonly conflictId?: string;
  readonly extraSourceHandles?: readonly string[];
}

export interface StoredForgetPlan {
  readonly bindingId: string;
  readonly threadId: ThreadId;
  readonly plan: PavraMemoryForgetPlan;
  readonly targets: readonly InternalForgetTarget[];
}

function matchesQuery(text: string, query: string): boolean {
  if (!query.trim()) return false;
  return countThreadSearchOccurrences(text, query.trim()) > 0;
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
  const home = assistantHome(stateDir, "personal");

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
    const line = memLines[i]!.trim();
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
        extraSourceHandles: handleKeys,
      });
    }
  }

  // 3. Scan assistants/<bindingId>/notes/*
  const notesDir = NodePath.join(home.directory(binding), "notes");
  try {
    const entries = await NodeFSP.readdir(notesDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !SAFE_NOTE_FILENAME_RE.test(entry.name)) continue;
      try {
        const text = await readPrivateFile(NodePath.join(notesDir, entry.name), {
          maxBytes: 64 * 1024,
        });
        const lines = text.split(/\r\n?|\n/u);
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i]!.trim();
          if (!line) continue;
          if (effectiveQuery && matchesQuery(line, effectiveQuery)) {
            push({
              targetId: `home_note:${entry.name}:${i + 1}`,
              locationKind: "home_note",
              label: `notes/${entry.name}:${i + 1}`,
              excerpt: line.slice(0, 400),
              sourceHandle: `home_note:${entry.name}`,
              contentHash: fingerprintMemoryContent(line),
              homeNoteFile: entry.name,
              homeNoteLineIndex: i,
            });
          }
        }
      } catch {
        // Ignore unreadable or linked files.
      }
    }
  } catch (cause) {
    if (!isMissingFileError(cause)) throw cause;
  }

  // 4. Scan private notes (current chat + main chat)
  const convList = mainConv ? [currentConv, mainConv] : [currentConv];
  for (const conv of convList) {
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

  return { bindingId: binding.id, threadId, plan, targets };
}

export async function executeForgetSweep(input: {
  readonly stateDir: string;
  readonly binding: Binding;
  readonly storedPlan: StoredForgetPlan;
  readonly targetIds: readonly string[];
  readonly nowIso: string;
}): Promise<PavraMemoryForgetReceipt> {
  const { stateDir, binding, storedPlan, nowIso } = input;
  const selectedIds = new Set(input.targetIds);
  const selected = storedPlan.targets.filter((t) => selectedIds.has(t.targetId));

  const store = memoryVersionStore(stateDir);
  const home = assistantHome(stateDir, "personal");

  // 1. Record opaque exclusion tombstones FIRST (never storing forgotten plaintext!).
  const exclusionsStore = await store.readExclusions(binding.id);
  const newExclusions: MemoryExclusionEntry[] = [];
  const seenContent = new Set(exclusionsStore.exclusions.map((e) => e.contentHash).filter(Boolean));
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
    await store.writeExclusions({
      ...exclusionsStore,
      exclusions: [...newExclusions, ...exclusionsStore.exclusions],
    });
  }

  // 2. Remove selected MEMORY.md lines via unified versioned commit entry.
  const lineIndices = new Set(
    selected
      .filter((t) => t.locationKind === "memory_line" && t.memoryLineIndex !== undefined)
      .map((t) => t.memoryLineIndex!),
  );
  const conflictIdsToRemove = new Set(
    selected
      .filter((t) => t.locationKind === "pending_conflict" && t.conflictId !== undefined)
      .map((t) => t.conflictId!),
  );

  let removedMemoryLines = 0;
  let removedConflicts = 0;
  const disk = await store.readDiskMemory(binding);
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
    await store.commitMemoryWrite({
      binding,
      baseRevision: disk.revision,
      content: nextContent,
      actor: "forget",
      operator: "owner",
      summary: `Forgot ${removedMemoryLines} memory line(s)`,
      nowIso,
      enforceExclusions: true,
      ...(conflictIdsToRemove.size > 0
        ? {
            manifestTransform: (manifest) => {
              const keptConflicts = manifest.pendingConflicts.filter(
                (c) => !conflictIdsToRemove.has(c.conflictId),
              );
              removedConflicts = manifest.pendingConflicts.length - keptConflicts.length;
              return { ...manifest, pendingConflicts: keptConflicts };
            },
          }
        : {}),
    });
  } else if (conflictIdsToRemove.size > 0) {
    const manifest = await store.reconcileWithDisk(binding, nowIso);
    const keptConflicts = manifest.pendingConflicts.filter(
      (c) => !conflictIdsToRemove.has(c.conflictId),
    );
    removedConflicts = manifest.pendingConflicts.length - keptConflicts.length;
    if (removedConflicts > 0) {
      await store.writeManifest({ ...manifest, pendingConflicts: keptConflicts });
    }
  }

  // 3. Remove forgotten claims completely (so zero forgotten plaintext stays in claims.json).
  const claimIds = new Set(
    selected
      .filter((t) => t.locationKind === "claim" && t.claimId !== undefined)
      .map((t) => t.claimId!),
  );
  let removedClaims = 0;
  if (claimIds.size > 0) {
    const claimsStore = await store.readClaims(binding.id);
    const kept = claimsStore.claims.filter((c) => !claimIds.has(c.claimId));
    removedClaims = claimsStore.claims.length - kept.length;
    if (removedClaims > 0) {
      await store.writeClaims({ ...claimsStore, claims: kept });
    }
  }

  // 4. Remove lines from assistants/<bindingId>/notes/*
  const homeNoteDeletes = new Map<string, Set<number>>();
  for (const target of selected) {
    if (
      target.locationKind === "home_note" &&
      target.homeNoteFile &&
      target.homeNoteLineIndex !== undefined &&
      SAFE_NOTE_FILENAME_RE.test(target.homeNoteFile)
    ) {
      let set = homeNoteDeletes.get(target.homeNoteFile);
      if (!set) {
        set = new Set();
        homeNoteDeletes.set(target.homeNoteFile, set);
      }
      set.add(target.homeNoteLineIndex);
    }
  }
  let removedHomeNotes = 0;
  for (const [fileName, indices] of homeNoteDeletes) {
    const filePath = NodePath.join(home.directory(binding), "notes", fileName);
    try {
      const text = await readPrivateFile(filePath, { maxBytes: 64 * 1024 });
      const lines = text.split(/\r\n?|\n/u);
      const kept = lines.filter((_, idx) => !indices.has(idx));
      removedHomeNotes += lines.length - kept.length;
      const nextText = kept.join("\n").trim();
      if (!nextText) {
        await NodeFSP.rm(filePath, { force: true });
      } else {
        await replacePrivateFile(filePath, nextText + "\n", { syncDir: true });
      }
    } catch {
      // File may have been removed concurrently.
    }
  }

  // 5. Remove private notes from conversation journal files + add to ignored.
  const privateByThread = new Map<ThreadId, Set<string>>();
  for (const target of selected) {
    if (
      target.locationKind === "private_note" &&
      target.privateNoteId &&
      target.privateNoteThreadId
    ) {
      let set = privateByThread.get(target.privateNoteThreadId);
      if (!set) {
        set = new Set();
        privateByThread.set(target.privateNoteThreadId, set);
      }
      set.add(target.privateNoteId);
    }
  }
  let removedPrivateNotes = 0;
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

  // 6. Remove confirmed shared summaries.
  const sharedIds = new Set(
    selected
      .filter((t) => t.locationKind === "shared_summary" && t.sharedSummaryId !== undefined)
      .map((t) => t.sharedSummaryId!),
  );
  let removedSharedSummaries = 0;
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
}
