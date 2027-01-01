// oxlint-disable effecttsgo/node-builtin-import -- Muse 04 §3.3 proactive cadence policy (PROACTIVE_PREFERENCES.md parser + daily edition budget + proactivity ledger, independent of explicit user reminders).
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { IsoDateTime, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PavraProactiveBudget } from "@t3tools/contracts/pavraJournal";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  AssistantFileError,
  type Binding,
  ensureLocalDirectory,
  isMissingFileError,
  readPrivateFile,
  replacePrivateFile,
  workspacePaths,
} from "./assistantHome.ts";
import { readStandingIdentityFile } from "./memoryStandingFiles.ts";
import {
  feedTasteFile,
  StoredEditorialProvenanceSchema,
  StoredFeedEnrichmentSchema,
  type StoredEditorialProvenance,
  type StoredFeedEnrichment,
} from "./feedTasteStore.ts";
import {
  ideaExecutionsStore,
  StoredIdeaExecutionEntrySchema,
  type StoredIdeaExecutionEntry,
} from "./ideaExecutionsStore.ts";
import { conversationFile } from "./journalStore.ts";
import { withBindingProactiveEditionsLock } from "./memoryWriteCoordinator.ts";
import { taskKey } from "./taskLedger.ts";

const uuid = Schema.String.check(Schema.isUUID());
const MAX_BYTES = 64 * 1024;

const DEFAULT_DAILY_EDITIONS_MAX = 2;
const DEFAULT_URGENT_EDITIONS_MAX = 3;
const MAX_ITEMS_PER_EDITION = 8;

const EditionRecordSchema = Schema.Struct({
  at: IsoDateTime,
  kind: Schema.Literals(["morning", "midday", "evening", "adhoc"]),
  urgent: Schema.Boolean,
  itemCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  receiptKey: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  ),
});

const PendingEditionRecordSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  expectedConvSequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  entry: EditionRecordSchema,
  summary: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  addedFeedIds: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))).check(
      Schema.isMaxLength(32),
    ),
  ),
  addedIdeaIds: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))).check(
      Schema.isMaxLength(32),
    ),
  ),
  editorialLinks: Schema.optionalKey(
    Schema.Array(StoredEditorialProvenanceSchema).check(Schema.isMaxLength(32)),
  ),
  feedEnrichment: Schema.optionalKey(
    Schema.Array(StoredFeedEnrichmentSchema).check(Schema.isMaxLength(32)),
  ),
  ideaExecMeta: Schema.optionalKey(
    Schema.Array(StoredIdeaExecutionEntrySchema).check(Schema.isMaxLength(32)),
  ),
});

const ProactivityChangeSchema = Schema.Struct({
  at: IsoDateTime,
  summary: Schema.String.check(Schema.isMaxLength(200)),
});

const StoredProactiveEditionsSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  editions: Schema.Array(EditionRecordSchema).check(Schema.isMaxLength(64)),
  changes: Schema.Array(ProactivityChangeSchema).check(Schema.isMaxLength(64)),
});
export type StoredProactiveEditions = typeof StoredProactiveEditionsSchema.Type;

const codec = Schema.fromJsonString(StoredProactiveEditionsSchema);
const decode = Schema.decodeUnknownSync(codec);
const encode = Schema.encodeSync(codec);
const pendingCodec = Schema.fromJsonString(PendingEditionRecordSchema);
const decodePending = Schema.decodeUnknownSync(pendingCodec);
const encodePending = Schema.encodeSync(pendingCodec);
const invalid = () => new AssistantFileError({ message: "Invalid proactive edition ledger." });

export interface ParsedProactivePolicy {
  readonly dailyEditionsMax: number;
  readonly urgentEditionsMax: number;
  readonly maxItemsPerEdition: number;
  readonly quietFromMinute: number | null;
  readonly quietUntilMinute: number | null;
  readonly quietHoursLabel?: string;
}

export function parseProactivePreferencesMarkdown(markdown: string): ParsedProactivePolicy {
  let dailyEditionsMax = DEFAULT_DAILY_EDITIONS_MAX;
  let urgentEditionsMax = DEFAULT_URGENT_EDITIONS_MAX;
  let quietFromMinute: number | null = null;
  let quietUntilMinute: number | null = null;
  let quietHoursLabel: string | undefined;

  const maxMatch =
    /(?:max(?:imum)?\s+editions?(?:\s+per\s+day)?|daily[\s_]+editions?[\s_]+max|每日上限|每天最多)\s*[:：=]?\s*(\d+)/iu.exec(
      markdown,
    );
  if (maxMatch) {
    const parsed = Number(maxMatch[1]);
    // Muse 07 proactive cadence cap: max 5 regular daily editions + 1 dedicated urgent slot.
    // Setting 0 disables proactive outreach completely (including urgent slots).
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 5) {
      dailyEditionsMax = parsed;
      urgentEditionsMax = parsed === 0 ? 0 : parsed + 1;
    }
  }

  const quietMatch =
    /(?:quiet[\s_]*hours?|免打扰|勿扰)\s*[:：=]?\s*([01]?\d|2[0-3]):([0-5]\d)\s*(?:-|–|—|to|至|~)\s*([01]?\d|2[0-3]):([0-5]\d)/iu.exec(
      markdown,
    );
  if (quietMatch) {
    const fromH = Number(quietMatch[1]);
    const fromM = Number(quietMatch[2]);
    const untilH = Number(quietMatch[3]);
    const untilM = Number(quietMatch[4]);
    quietFromMinute = fromH * 60 + fromM;
    quietUntilMinute = untilH * 60 + untilM;
    quietHoursLabel = `${String(fromH).padStart(2, "0")}:${String(fromM).padStart(2, "0")}–${String(untilH).padStart(2, "0")}:${String(untilM).padStart(2, "0")}`;
  }

  return {
    dailyEditionsMax,
    urgentEditionsMax,
    maxItemsPerEdition: MAX_ITEMS_PER_EDITION,
    quietFromMinute,
    quietUntilMinute,
    ...(quietHoursLabel ? { quietHoursLabel } : {}),
  };
}

function localPartsForIso(iso: string) {
  const parsed = DateTime.make(iso);
  if (Option.isNone(parsed)) return null;
  const zoned = DateTime.setZone(parsed.value, DateTime.zoneMakeLocal());
  return DateTime.toParts(zoned);
}

export function editionKindForDate(input: Date | string): "morning" | "midday" | "evening" {
  const hour = typeof input === "string" ? (localPartsForIso(input)?.hour ?? 12) : input.getHours();
  if (hour < 12) return "morning";
  if (hour < 17) return "midday";
  return "evening";
}

export function localEditionDateSlug(iso: string): string {
  const parts = localPartsForIso(iso);
  if (!parts) return iso.slice(0, 10);
  const year = String(parts.year).padStart(4, "0");
  const month = String(parts.month).padStart(2, "0");
  const day = String(parts.day).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function isWakingEditionSlot(iso: string): boolean {
  const parts = localPartsForIso(iso);
  if (!parts) return true;
  return parts.hour >= 7 && parts.hour < 22;
}

export function nextScheduledSlotMs(nowIso: string): number {
  const nowMs = Date.parse(nowIso);
  const parts = localPartsForIso(nowIso);
  if (!Number.isFinite(nowMs) || !parts) return nowMs + 60 * 60_000;
  const elapsedInHourMs = parts.minute * 60_000 + parts.second * 1000 + parts.millisecond;
  let hoursUntil: number;
  if (parts.hour < 7) {
    hoursUntil = 7 - parts.hour;
  } else if (parts.hour < 12) {
    hoursUntil = 12 - parts.hour;
  } else if (parts.hour < 17) {
    hoursUntil = 17 - parts.hour;
  } else {
    hoursUntil = 24 - parts.hour + 7;
  }
  const deltaMs = Math.max(60_000, hoursUntil * 3_600_000 - elapsedInHourMs);
  return nowMs + deltaMs;
}

export function isInProactiveQuietHours(input: {
  readonly nowIso: string;
  readonly policy: ParsedProactivePolicy;
  readonly fallbackQuietFrom?: number | undefined;
  readonly fallbackQuietUntil?: number | undefined;
}): boolean {
  const parts = localPartsForIso(input.nowIso);
  const minuteOfDay = parts ? parts.hour * 60 + parts.minute : 12 * 60;
  const qFrom = input.policy.quietFromMinute ?? input.fallbackQuietFrom ?? null;
  const qUntil = input.policy.quietUntilMinute ?? input.fallbackQuietUntil ?? null;
  if (qFrom === null || qUntil === null) return false;
  return isMinuteInQuietWindow(minuteOfDay, qFrom, qUntil);
}

function isMinuteInQuietWindow(
  minuteOfDay: number,
  quietFrom: number,
  quietUntil: number,
): boolean {
  if (quietFrom === quietUntil) return false;
  return quietFrom < quietUntil
    ? minuteOfDay >= quietFrom && minuteOfDay < quietUntil
    : minuteOfDay >= quietFrom || minuteOfDay < quietUntil;
}

export function proactiveEditionsStore(stateDir: string, binding: Binding, threadId?: ThreadId) {
  const { root } = workspacePaths(stateDir, binding.id);
  const journalsDir = NodePath.join(root, "journals");
  const ownerDir = NodePath.join(journalsDir, binding.id);
  const isSide = threadId !== undefined && threadId !== binding.threadId;
  const filePath = NodePath.join(
    ownerDir,
    isSide ? `proactive-editions-${taskKey(threadId)}.json` : "proactive-editions.json",
  );
  const pendingPath = NodePath.join(
    ownerDir,
    isSide
      ? `proactive-editions-${taskKey(threadId)}.pending.json`
      : "proactive-editions.pending.json",
  );
  const initial: StoredProactiveEditions = {
    version: 1,
    bindingId: binding.id,
    editions: [],
    changes: [],
  };

  const ensureDirs = async (create: boolean) => {
    for (const dir of [root, journalsDir, ownerDir]) {
      await ensureLocalDirectory(dir, create);
    }
  };

  const clearPendingEditionUnlocked = async (): Promise<void> => {
    await NodeFSP.rm(pendingPath, { force: true }).catch(() => {});
  };

  const readRawUnlocked = async (): Promise<StoredProactiveEditions> => {
    try {
      await ensureDirs(false);
      const raw = await readPrivateFile(filePath, { maxBytes: MAX_BYTES, privateMode: true });
      const parsed = decode(raw);
      if (parsed.bindingId !== binding.id) throw invalid();
      return parsed;
    } catch (cause) {
      if (isMissingFileError(cause)) return initial;
      // Fail closed on corrupt edition ledger so cadence caps cannot reset to zero.
      throw invalid();
    }
  };

  const writeUnlocked = async (next: StoredProactiveEditions): Promise<void> => {
    if (next.bindingId !== binding.id) throw invalid();
    const raw = encode(next);
    if (Buffer.byteLength(raw, "utf8") > MAX_BYTES) throw invalid();
    await ensureDirs(true);
    await replacePrivateFile(filePath, raw, { syncDir: true });
  };

  const readUnlocked = async (convSequence?: number): Promise<StoredProactiveEditions> => {
    // Reconcile any staged pending edition from an interrupted publication commit.
    // NEVER discard the pending marker on transient read/write errors — only clear it after
    // successful promotion OR authoritative proof that the commit never happened!
    if (convSequence !== undefined) {
      let pendingRaw: string | null = null;
      try {
        await ensureDirs(false);
        pendingRaw = await readPrivateFile(pendingPath, {
          maxBytes: 64 * 1024,
          privateMode: true,
        });
      } catch (cause) {
        if (!isMissingFileError(cause)) throw cause;
      }
      if (pendingRaw !== null) {
        let pending: typeof PendingEditionRecordSchema.Type;
        try {
          pending = decodePending(pendingRaw);
        } catch {
          await clearPendingEditionUnlocked();
          return readRawUnlocked();
        }
        if (pending.bindingId !== binding.id) {
          await clearPendingEditionUnlocked();
          return readRawUnlocked();
        }
        if (convSequence >= pending.expectedConvSequence) {
          const addedFeedIds = pending.addedFeedIds ?? [];
          const addedIdeaIds = pending.addedIdeaIds ?? [];
          const stagedIds = [...addedFeedIds, ...addedIdeaIds];
          if (stagedIds.length > 0) {
            // Verify at least one staged item actually persisted into the live conversation
            // (feed, ideas, or ignored if user already dismissed it) so a pre-commit crash
            // followed by an unrelated preference edit NEVER charges a phantom edition or
            // records phantom taste metadata!
            const liveConv = await conversationFile(
              stateDir,
              binding,
              threadId ?? binding.threadId,
            ).read();
            const liveIds = new Set<string>([
              ...liveConv.feed.map((item) => item.id),
              ...liveConv.ideas.map((item) => item.id),
              ...liveConv.ignored,
            ]);
            if (!stagedIds.some((id) => liveIds.has(id))) {
              await clearPendingEditionUnlocked();
              return readRawUnlocked();
            }
          }
          const current = await readRawUnlocked();
          const alreadyRecorded = current.editions.some(
            (e) =>
              (pending.entry.receiptKey !== undefined &&
                e.receiptKey === pending.entry.receiptKey) ||
              (e.at === pending.entry.at &&
                e.kind === pending.entry.kind &&
                e.itemCount === pending.entry.itemCount),
          );
          let nextLedger = current;
          if (!alreadyRecorded) {
            nextLedger = {
              ...current,
              editions: [pending.entry, ...current.editions].slice(0, 64),
              changes: pending.summary
                ? [{ at: pending.entry.at, summary: pending.summary }, ...current.changes].slice(
                    0,
                    64,
                  )
                : current.changes,
            };
            await writeUnlocked(nextLedger);
          }
          // Also recover staged edition kinds, editorial provenance, feed enrichments, and
          // scored idea execution metadata BEFORE clearing the pending marker so a crash between
          // conversation save and sidecar writes NEVER permanently drops Forget links or Phase 2B data!
          const incomingLinks = pending.editorialLinks ?? [];
          const incomingEnrichments = pending.feedEnrichment ?? [];
          const incomingIdeaMeta = pending.ideaExecMeta ?? [];
          if (
            addedFeedIds.length > 0 ||
            addedIdeaIds.length > 0 ||
            incomingLinks.length > 0 ||
            incomingEnrichments.length > 0
          ) {
            const tasteStore = feedTasteFile(stateDir, binding, threadId ?? binding.threadId);
            await tasteStore.update((latestTaste) => {
              const mergedKinds =
                addedFeedIds.length > 0
                  ? [
                      ...addedFeedIds.map((itemId) => ({ itemId, kind: pending.entry.kind })),
                      ...latestTaste.editionKinds.filter((e) => !addedFeedIds.includes(e.itemId)),
                    ].slice(0, 64)
                  : latestTaste.editionKinds;
              const incomingLinkIds = new Set(incomingLinks.map((row) => row.itemId));
              const mergedProvenance =
                incomingLinks.length > 0
                  ? [
                      ...incomingLinks,
                      ...(latestTaste.editorialProvenance ?? []).filter(
                        (row) => !incomingLinkIds.has(row.itemId),
                      ),
                    ].slice(0, 64)
                  : latestTaste.editorialProvenance;
              const incomingEnrichIds = new Set(incomingEnrichments.map((row) => row.itemId));
              const mergedEnrichment =
                incomingEnrichments.length > 0
                  ? [
                      ...incomingEnrichments,
                      ...(latestTaste.feedEnrichment ?? []).filter(
                        (row) => !incomingEnrichIds.has(row.itemId),
                      ),
                    ].slice(0, 48)
                  : latestTaste.feedEnrichment;
              return {
                ...latestTaste,
                sequence: latestTaste.sequence + 1,
                editionKinds: mergedKinds,
                ...(mergedProvenance !== undefined
                  ? { editorialProvenance: mergedProvenance }
                  : {}),
                ...(mergedEnrichment !== undefined ? { feedEnrichment: mergedEnrichment } : {}),
                ...(addedIdeaIds.length > 0 ? { onboardingSeenRealIdeas: true } : {}),
                updatedAt: pending.entry.at,
              };
            });
          }
          if (incomingIdeaMeta.length > 0) {
            await ideaExecutionsStore(stateDir).upsertMetadata(binding.id, incomingIdeaMeta);
          }
          await clearPendingEditionUnlocked();
          return nextLedger;
        }
        // Leave pending marker intact when observed by an older conversation sequence so a
        // concurrent reader (e.g. Forget preview) before `saveLocal` commits NEVER discards an
        // in-flight publication's crash-recovery provenance!
      }
    }
    return readRawUnlocked();
  };

  const read = (convSequence?: number): Promise<StoredProactiveEditions> =>
    withBindingProactiveEditionsLock(stateDir, binding.id, () => readUnlocked(convSequence));

  const clearPendingEdition = (): Promise<void> =>
    withBindingProactiveEditionsLock(stateDir, binding.id, () => clearPendingEditionUnlocked());

  return {
    read,
    clearPendingEdition,
    stagePendingEdition(input: {
      readonly expectedConvSequence: number;
      readonly at: string;
      readonly kind: "morning" | "midday" | "evening" | "adhoc";
      readonly urgent: boolean;
      readonly itemCount: number;
      readonly summary?: string;
      readonly addedFeedIds?: readonly string[];
      readonly addedIdeaIds?: readonly string[];
      readonly editorialLinks?: readonly StoredEditorialProvenance[];
      readonly feedEnrichment?: readonly StoredFeedEnrichment[];
      readonly ideaExecMeta?: readonly StoredIdeaExecutionEntry[];
    }): Promise<void> {
      return withBindingProactiveEditionsLock(stateDir, binding.id, async () => {
        const raw = encodePending({
          version: 1,
          bindingId: binding.id,
          expectedConvSequence: input.expectedConvSequence,
          entry: {
            at: input.at,
            kind: input.kind,
            urgent: input.urgent,
            itemCount: Math.max(0, input.itemCount),
          },
          ...(input.summary ? { summary: input.summary.slice(0, 200) } : {}),
          ...(input.addedFeedIds && input.addedFeedIds.length > 0
            ? { addedFeedIds: input.addedFeedIds.slice(0, 32) }
            : {}),
          ...(input.addedIdeaIds && input.addedIdeaIds.length > 0
            ? { addedIdeaIds: input.addedIdeaIds.slice(0, 32) }
            : {}),
          ...(input.editorialLinks && input.editorialLinks.length > 0
            ? { editorialLinks: input.editorialLinks.slice(0, 32) }
            : {}),
          ...(input.feedEnrichment && input.feedEnrichment.length > 0
            ? { feedEnrichment: input.feedEnrichment.slice(0, 32) }
            : {}),
          ...(input.ideaExecMeta && input.ideaExecMeta.length > 0
            ? { ideaExecMeta: input.ideaExecMeta.slice(0, 32) }
            : {}),
        });
        await ensureDirs(true);
        await replacePrivateFile(pendingPath, raw, { syncDir: true });
      });
    },
    remove(): Promise<void> {
      return withBindingProactiveEditionsLock(stateDir, binding.id, async () => {
        for (const p of [filePath, pendingPath]) {
          try {
            await NodeFSP.unlink(p);
          } catch (cause) {
            if (!isMissingFileError(cause)) throw cause;
          }
        }
      });
    },
    async loadPolicy(): Promise<ParsedProactivePolicy> {
      const file = await readStandingIdentityFile({
        stateDir,
        binding,
        fileName: "PROACTIVE_PREFERENCES.md",
      }).catch(() => null);
      return parseProactivePreferencesMarkdown(file?.content ?? "");
    },
    canEmitEdition(input: {
      readonly nowIso: string;
      readonly urgent: boolean;
      readonly manual: boolean;
      readonly bypassQuietHours?: boolean | undefined;
      readonly receiptKey?: string | undefined;
      readonly convSequence?: number | undefined;
      readonly fallbackQuietFrom?: number | undefined;
      readonly fallbackQuietUntil?: number | undefined;
    }): Promise<{
      readonly allowed: boolean;
      readonly reason?: string;
      readonly policy: ParsedProactivePolicy;
    }> {
      return withBindingProactiveEditionsLock(stateDir, binding.id, async () => {
        const [ledger, policy] = await Promise.all([
          readUnlocked(input.convSequence),
          this.loadPolicy(),
        ]);
        if (input.manual) return { allowed: true, policy };
        if (input.receiptKey && ledger.editions.some((e) => e.receiptKey === input.receiptKey)) {
          return { allowed: true, policy };
        }
        const parts = localPartsForIso(input.nowIso);
        const minuteOfDay = parts ? parts.hour * 60 + parts.minute : 12 * 60;
        const qFrom = policy.quietFromMinute ?? input.fallbackQuietFrom ?? null;
        const qUntil = policy.quietUntilMinute ?? input.fallbackQuietUntil ?? null;
        if (
          !input.urgent &&
          !input.bypassQuietHours &&
          qFrom !== null &&
          qUntil !== null &&
          isMinuteInQuietWindow(minuteOfDay, qFrom, qUntil)
        ) {
          return { allowed: false, reason: "quiet_hours", policy };
        }
        if (policy.dailyEditionsMax === 0) {
          return { allowed: false, reason: "daily_budget_exhausted", policy };
        }
        const todaySlug = localEditionDateSlug(input.nowIso);
        const todayCount = ledger.editions.filter(
          (e) => localEditionDateSlug(e.at) === todaySlug,
        ).length;
        const cap = input.urgent ? policy.urgentEditionsMax : policy.dailyEditionsMax;
        if (todayCount >= cap) {
          return { allowed: false, reason: "daily_budget_exhausted", policy };
        }
        return { allowed: true, policy };
      });
    },
    recordDecisionChange(at: string, summary: string): Promise<void> {
      const clean = summary.replace(/\s+/gu, " ").trim().slice(0, 200);
      if (!clean) return Promise.resolve();
      return withBindingProactiveEditionsLock(stateDir, binding.id, async () => {
        const ledger = await readRawUnlocked();
        const next: StoredProactiveEditions = {
          ...ledger,
          changes: [{ at, summary: clean }, ...ledger.changes].slice(0, 64),
        };
        await writeUnlocked(next);
      });
    },
    recordEdition(input: {
      readonly at: string;
      readonly kind: "morning" | "midday" | "evening" | "adhoc";
      readonly urgent: boolean;
      readonly itemCount: number;
      readonly summary?: string;
      readonly keepPending?: boolean;
      readonly receiptKey?: string;
    }): Promise<void> {
      return withBindingProactiveEditionsLock(stateDir, binding.id, async () => {
        const ledger = await readRawUnlocked();
        if (input.receiptKey && ledger.editions.some((e) => e.receiptKey === input.receiptKey)) {
          if (!input.keepPending) {
            await clearPendingEditionUnlocked();
          }
          return;
        }
        const next: StoredProactiveEditions = {
          ...ledger,
          editions: [
            {
              at: input.at,
              kind: input.kind,
              urgent: input.urgent,
              itemCount: Math.max(0, input.itemCount),
              ...(input.receiptKey ? { receiptKey: input.receiptKey } : {}),
            },
            ...ledger.editions,
          ].slice(0, 64),
          changes: input.summary
            ? [{ at: input.at, summary: input.summary.slice(0, 200) }, ...ledger.changes].slice(
                0,
                64,
              )
            : ledger.changes,
        };
        await writeUnlocked(next);
        if (!input.keepPending) {
          await clearPendingEditionUnlocked();
        }
      });
    },
    projectBudget(nowIso: string, convSequence?: number): Promise<PavraProactiveBudget> {
      return withBindingProactiveEditionsLock(stateDir, binding.id, async () => {
        const [ledger, policy] = await Promise.all([
          readUnlocked(convSequence).catch(() => initial),
          this.loadPolicy(),
        ]);
        const todaySlug = localEditionDateSlug(nowIso);
        const todayCount = ledger.editions.filter(
          (e) => localEditionDateSlug(e.at) === todaySlug,
        ).length;
        return {
          dailyEditionsUsed: todayCount,
          dailyEditionsMax: policy.dailyEditionsMax,
          urgentEditionsMax: policy.urgentEditionsMax,
          ...(policy.quietHoursLabel ? { quietHoursLabel: policy.quietHoursLabel } : {}),
          lastEditionAt: ledger.editions[0]?.at ?? null,
          ...(ledger.changes.length > 0
            ? { recentOutreachChanges: ledger.changes.slice(0, 10) }
            : {}),
        };
      });
    },
  };
}

const hex64 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const PROACTIVE_OUTREACH_NORMAL_DEDUPE_TTL_MS = 24 * 60 * 60_000;
const PROACTIVE_OUTREACH_URGENT_DEDUPE_TTL_MS = 6 * 60 * 60_000;

export const ProactiveOutreachDecisionSchema = Schema.Literals([
  "idle",
  "delivered",
  "skipped",
  "deferred_quiet_hours",
  "deferred_active_chat",
  "budget_exhausted",
  "paused",
  "no_signal",
  "error",
]);
export type ProactiveOutreachDecision = typeof ProactiveOutreachDecisionSchema.Type;

const SentOutreachFingerprintSchema = Schema.Struct({
  fingerprint: hex64,
  at: IsoDateTime,
  kind: Schema.Literals(["morning", "midday", "evening", "adhoc"]),
  urgent: Schema.Boolean,
  delivered: Schema.Boolean,
});

const RecentOutreachDeliverySchema = Schema.Struct({
  id: uuid,
  at: IsoDateTime,
  kind: Schema.Literals(["morning", "midday", "evening", "adhoc"]),
  urgent: Schema.Boolean,
  summary: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(280)),
  reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
});

const StoredProactiveOutreachSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  lastRunAt: Schema.NullOr(IsoDateTime),
  lastDeliveredAt: Schema.NullOr(IsoDateTime),
  lastDecision: ProactiveOutreachDecisionSchema,
  lastDecisionReason: Schema.NullOr(Schema.String.check(Schema.isMaxLength(240))),
  sentFingerprints: Schema.Array(SentOutreachFingerprintSchema).check(Schema.isMaxLength(128)),
  recentDeliveries: Schema.Array(RecentOutreachDeliverySchema).check(Schema.isMaxLength(20)),
});
export type StoredProactiveOutreach = typeof StoredProactiveOutreachSchema.Type;

const outreachCodec = Schema.fromJsonString(StoredProactiveOutreachSchema);
const decodeOutreach = Schema.decodeUnknownSync(outreachCodec, {
  errors: "first",
  onExcessProperty: "error",
});
const encodeOutreach = Schema.encodeSync(outreachCodec);

export function proactiveOutreachPaths(stateDir: string, bindingId: string) {
  const pavraRoot = NodePath.join(stateDir, "pavra");
  const directory = NodePath.join(pavraRoot, "proactive-outreach");
  const file = NodePath.join(directory, `${bindingId}.json`);
  return { pavraRoot, directory, file };
}

function defaultProactiveOutreachState(bindingId: string): StoredProactiveOutreach {
  return {
    version: 1,
    bindingId,
    lastRunAt: null,
    lastDeliveredAt: null,
    lastDecision: "idle",
    lastDecisionReason: null,
    sentFingerprints: [],
    recentDeliveries: [],
  };
}

export function isOutreachFingerprintSuppressed(
  state: StoredProactiveOutreach,
  fingerprint: string,
  urgent: boolean,
  nowMs: number,
): boolean {
  const entry = state.sentFingerprints.find((item) => item.fingerprint === fingerprint);
  if (!entry) return false;
  const atMs = Date.parse(entry.at);
  if (!Number.isFinite(atMs)) return false;
  const ttlMs = urgent
    ? PROACTIVE_OUTREACH_URGENT_DEDUPE_TTL_MS
    : PROACTIVE_OUTREACH_NORMAL_DEDUPE_TTL_MS;
  return nowMs - atMs < ttlMs;
}

export function proactiveOutreachStore(stateDir: string) {
  async function ensureDirs(bindingId: string, create: boolean) {
    const paths = proactiveOutreachPaths(stateDir, bindingId);
    await ensureLocalDirectory(paths.pavraRoot, create);
    await ensureLocalDirectory(paths.directory, create, { privateMode: true });
    return paths;
  }

  async function read(bindingId: string): Promise<StoredProactiveOutreach> {
    const paths = proactiveOutreachPaths(stateDir, bindingId);
    try {
      await ensureDirs(bindingId, false);
      const raw = await readPrivateFile(paths.file, { maxBytes: MAX_BYTES, privateMode: true });
      const parsed = decodeOutreach(raw);
      if (parsed.bindingId !== bindingId) throw invalid();
      return parsed;
    } catch (cause) {
      if (isMissingFileError(cause)) return defaultProactiveOutreachState(bindingId);
      throw invalid();
    }
  }

  async function write(bindingId: string, data: StoredProactiveOutreach): Promise<void> {
    if (data.bindingId !== bindingId) throw invalid();
    const raw = encodeOutreach(data);
    if (Buffer.byteLength(raw, "utf8") > MAX_BYTES) throw invalid();
    const paths = await ensureDirs(bindingId, true);
    await replacePrivateFile(paths.file, raw, { syncDir: true });
  }

  return { read, write };
}
