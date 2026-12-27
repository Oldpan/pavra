import type {
  PavraDreamOutcome,
  PavraMemoryActor,
  PavraMemoryClaimKind,
  PavraMemoryEvidenceHandle,
  PavraMemoryEvidenceSourceKind,
  PavraMemoryForgetLocationKind,
  PavraRetrievalConfigInput,
  PavraRetrievalConfigPublic,
} from "@t3tools/contracts/pavraMemory";
import type { PavraSource } from "@t3tools/contracts/pavraWorkspace";
import type { pavraMemoryCopy } from "@t3tools/shared/pavra/memoryCopy";
export { isPavraMemorySupported } from "./capabilities.ts";

type MemoryCopy = ReturnType<typeof pavraMemoryCopy>;

export function memoryEvidenceSourceLabel(
  sourceKind: PavraMemoryEvidenceSourceKind,
  copy: MemoryCopy,
): string {
  switch (sourceKind) {
    case "message":
      return copy.evidenceSourceMessage;
    case "note":
      return copy.evidenceSourceNote;
    case "task":
      return copy.evidenceSourceTask;
    case "memory":
      return copy.evidenceSourceMemory;
    case "summary":
      return copy.evidenceSourceSummary;
  }
}

export function memoryVersionStatsLabel(
  lineCount: number,
  charCount: number,
  copy: MemoryCopy,
): string {
  return `${lineCount} ${copy.linesUnit} · ${charCount} ${copy.charsUnit}`;
}

export function memoryActorLabel(actor: PavraMemoryActor, copy: MemoryCopy): string {
  switch (actor) {
    case "user":
      return copy.actorUser;
    case "dreaming":
      return copy.actorDreaming;
    case "forget":
      return copy.actorForget;
    case "rollback":
      return copy.actorRollback;
    case "import":
      return copy.actorImport;
  }
}

export function memoryClaimKindLabel(kind: PavraMemoryClaimKind, copy: MemoryCopy): string {
  switch (kind) {
    case "fact":
      return copy.kindFact;
    case "event":
      return copy.kindEvent;
    case "correction":
      return copy.kindCorrection;
    case "preference":
      return copy.kindPreference;
    case "boundary":
      return copy.kindBoundary;
  }
}

export function memoryDreamOutcomeLabel(outcome: PavraDreamOutcome, copy: MemoryCopy): string {
  switch (outcome) {
    case "committed":
      return copy.outcomeCommitted;
    case "conflict_queued":
      return copy.outcomeConflictQueued;
    case "no_signal":
      return copy.outcomeNoSignal;
    case "paused":
      return copy.outcomePaused;
    case "model_unavailable":
      return copy.outcomeModelUnavailable;
    case "failed":
      return copy.outcomeFailed;
  }
}

export function memoryForgetLocationLabel(
  location: PavraMemoryForgetLocationKind,
  copy: MemoryCopy,
): string {
  switch (location) {
    case "memory_line":
      return copy.locationMemoryLine;
    case "claim":
      return copy.locationClaim;
    case "private_note":
      return copy.locationPrivateNote;
    case "home_note":
      return copy.locationHomeNote;
    case "shared_summary":
      return copy.locationSharedSummary;
    case "pending_conflict":
      return copy.locationConflict;
  }
}

export function memoryForgetTargetLabel(label: string, copy: MemoryCopy): string {
  switch (label) {
    case "Private note":
      return copy.locationPrivateNote;
    case "Feed brief":
      return copy.forgetTargetFeedBrief;
    case "Suggested idea":
      return copy.forgetTargetSuggestedIdea;
    case "Shared summary":
      return copy.locationSharedSummary;
    case "Saved excerpt":
      return copy.forgetTargetSavedExcerpt;
    case "Goal":
      return copy.forgetTargetGoal;
    case "Saved result":
      return copy.forgetTargetSavedResult;
    case "Pending conflict":
      return copy.locationConflict;
    case "Chat recall exclusion":
      return copy.forgetTargetChatRecall;
    default: {
      const claimMatch = /^Claim \((fact|event|correction|preference|boundary)\)$/u.exec(label);
      if (claimMatch) {
        return `${copy.locationClaim} (${memoryClaimKindLabel(claimMatch[1] as PavraMemoryClaimKind, copy)})`;
      }
      const verHistMatch = /^Version history \(([^)]+)\)$/u.exec(label);
      if (verHistMatch) {
        return `${copy.forgetTargetVersionHistory} (${verHistMatch[1]!})`;
      }
      const verSummaryMatch = /^Version summary \(([^)]+)\)$/u.exec(label);
      if (verSummaryMatch) {
        return `${copy.forgetTargetVersionSummary} (${verSummaryMatch[1]!})`;
      }
      return label;
    }
  }
}

export function memoryForgetTargetExcerpt(excerpt: string, copy: MemoryCopy): string {
  if (excerpt === "Exclude chat message from memory recall") {
    return copy.forgetTargetChatRecallExcerpt;
  }
  return excerpt;
}

const REDACTED_SNAPSHOT_SUMMARY_MARKER = "Memory snapshot (redacted after forget)";

export function memoryVersionSummaryLabel(
  summary: string,
  copy: ReturnType<typeof pavraMemoryCopy>,
): string {
  return summary === REDACTED_SNAPSHOT_SUMMARY_MARKER ? copy.redactedSnapshotSummary : summary;
}

export function evidenceToPavraSource(handle: PavraMemoryEvidenceHandle): PavraSource | null {
  if (handle.sourceKind === "message" && handle.threadId && handle.messageId) {
    return { kind: "message", threadId: handle.threadId, messageId: handle.messageId };
  }
  if (handle.sourceKind === "task" && handle.taskId) {
    return { kind: "task", taskId: handle.taskId };
  }
  return null;
}

export function toggleForgetTargetId(
  selected: readonly string[],
  targetId: string,
): readonly string[] {
  return selected.includes(targetId)
    ? selected.filter((id) => id !== targetId)
    : [...selected, targetId];
}

export interface RetrievalEndpointDraft {
  readonly enabled: boolean;
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey: string;
  readonly hasApiKey: boolean;
  readonly clearApiKey: boolean;
}

export interface RetrievalConfigDraft {
  readonly embedding: RetrievalEndpointDraft;
  readonly rerank: RetrievalEndpointDraft;
}

export function buildRetrievalDraft(config: PavraRetrievalConfigPublic): RetrievalConfigDraft {
  return {
    embedding: {
      enabled: config.embedding.enabled,
      baseUrl: config.embedding.baseUrl,
      model: config.embedding.model,
      apiKey: "",
      hasApiKey: config.embedding.hasApiKey,
      clearApiKey: false,
    },
    rerank: {
      enabled: config.rerank.enabled,
      baseUrl: config.rerank.baseUrl,
      model: config.rerank.model,
      apiKey: "",
      hasApiKey: config.rerank.hasApiKey,
      clearApiKey: false,
    },
  };
}

export function toRetrievalConfigInput(draft: RetrievalConfigDraft): PavraRetrievalConfigInput {
  const mapEndpoint = (ep: RetrievalEndpointDraft) => ({
    enabled: ep.enabled,
    baseUrl: ep.baseUrl.trim(),
    model: ep.model.trim(),
    ...(ep.clearApiKey
      ? { clearApiKey: true }
      : ep.apiKey.trim()
        ? { apiKey: ep.apiKey.trim() }
        : {}),
  });
  return {
    embedding: mapEndpoint(draft.embedding),
    rerank: mapEndpoint(draft.rerank),
  };
}

interface ObservedRevisionTrack {
  seq: number;
  lastRevision: string | null;
  readonly order: Map<string, number>;
}

const observedMemoryRevisions = new Map<string, ObservedRevisionTrack>();
const MAX_OBSERVED_REVISION_SCOPES = 64;
const MAX_OBSERVED_REVISIONS_PER_SCOPE = 128;

function observedRevisionScopeKey(threadId: string, bindingId: string): string {
  return `${threadId}\0${bindingId}`;
}

export function resetObservedMemoryRevisions(threadId: string, bindingId: string): void {
  observedMemoryRevisions.delete(observedRevisionScopeKey(threadId, bindingId));
}

export function recordObservedMemoryRevision(
  threadId: string,
  bindingId: string,
  revision: string,
): void {
  const key = observedRevisionScopeKey(threadId, bindingId);
  let track = observedMemoryRevisions.get(key);
  if (!track) {
    track = { seq: 0, lastRevision: null, order: new Map() };
    observedMemoryRevisions.set(key, track);
    if (observedMemoryRevisions.size > MAX_OBSERVED_REVISION_SCOPES) {
      const oldestKey = observedMemoryRevisions.keys().next().value;
      if (oldestKey !== undefined) observedMemoryRevisions.delete(oldestKey);
    }
  }
  if (track.lastRevision === revision) return;
  track.lastRevision = revision;
  track.seq += 1;
  track.order.set(revision, track.seq);
  if (track.order.size > MAX_OBSERVED_REVISIONS_PER_SCOPE) {
    const oldestRev = track.order.keys().next().value;
    if (oldestRev !== undefined) track.order.delete(oldestRev);
  }
}

export function isObservedMemoryRevisionBehind(
  threadId: string,
  bindingId: string,
  candidateRevision: string,
  liveRevision: string,
): boolean {
  if (candidateRevision === liveRevision) return false;
  const track = observedMemoryRevisions.get(observedRevisionScopeKey(threadId, bindingId));
  if (!track) return false;
  const candidateOrder = track.order.get(candidateRevision);
  const liveOrder = track.order.get(liveRevision);
  return candidateOrder !== undefined && liveOrder !== undefined && candidateOrder < liveOrder;
}
