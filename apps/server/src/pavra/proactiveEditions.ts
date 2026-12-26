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
});

const PendingEditionRecordSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  expectedConvSequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  entry: EditionRecordSchema,
  summary: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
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
    /(?:max(?:imum)?\s+editions?(?:\s+per\s+day)?|每日上限|每天最多)\s*[:：=]?\s*(\d+)/iu.exec(
      markdown,
    );
  if (maxMatch) {
    const parsed = Number(maxMatch[1]);
    // Muse 07 proactive cadence cap: max 5 regular daily editions + 1 dedicated urgent slot.
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 5) {
      dailyEditionsMax = parsed;
      urgentEditionsMax = parsed + 1;
    }
  }

  const quietMatch =
    /(?:quiet\s*hours?|免打扰|勿扰)\s*[:：=]?\s*([01]?\d|2[0-3]):([0-5]\d)\s*(?:-|–|—|to|至|~)\s*([01]?\d|2[0-3]):([0-5]\d)/iu.exec(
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

function localEditionDateSlug(iso: string): string {
  const parts = localPartsForIso(iso);
  if (!parts) return iso.slice(0, 10);
  const year = String(parts.year).padStart(4, "0");
  const month = String(parts.month).padStart(2, "0");
  const day = String(parts.day).padStart(2, "0");
  return `${year}-${month}-${day}`;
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

  const clearPendingEdition = async (): Promise<void> => {
    await NodeFSP.rm(pendingPath, { force: true }).catch(() => {});
  };

  const readRaw = async (): Promise<StoredProactiveEditions> => {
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

  const write = async (next: StoredProactiveEditions): Promise<void> => {
    if (next.bindingId !== binding.id) throw invalid();
    const raw = encode(next);
    if (Buffer.byteLength(raw, "utf8") > MAX_BYTES) throw invalid();
    await ensureDirs(true);
    await replacePrivateFile(filePath, raw, { syncDir: true });
  };

  const read = async (convSequence?: number): Promise<StoredProactiveEditions> => {
    // Reconcile any staged pending edition from an interrupted publication commit.
    // NEVER discard the pending marker on transient read/write errors — only clear it after
    // successful promotion OR authoritative proof that the commit never happened!
    if (convSequence !== undefined) {
      let pendingRaw: string | null = null;
      try {
        await ensureDirs(false);
        pendingRaw = await readPrivateFile(pendingPath, {
          maxBytes: 16 * 1024,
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
          await clearPendingEdition();
          return readRaw();
        }
        if (pending.bindingId !== binding.id) {
          await clearPendingEdition();
          return readRaw();
        }
        if (convSequence >= pending.expectedConvSequence) {
          const current = await readRaw();
          const alreadyRecorded = current.editions.some(
            (e) =>
              e.at === pending.entry.at &&
              e.kind === pending.entry.kind &&
              e.itemCount === pending.entry.itemCount,
          );
          if (!alreadyRecorded) {
            const promoted: StoredProactiveEditions = {
              ...current,
              editions: [pending.entry, ...current.editions].slice(0, 64),
              changes: pending.summary
                ? [{ at: pending.entry.at, summary: pending.summary }, ...current.changes].slice(
                    0,
                    64,
                  )
                : current.changes,
            };
            await write(promoted);
            await clearPendingEdition();
            return promoted;
          }
          await clearPendingEdition();
          return current;
        }
        // Authoritative proof that the conversation commit did not happen.
        await clearPendingEdition();
      }
    }
    return readRaw();
  };

  return {
    read,
    clearPendingEdition,
    async stagePendingEdition(input: {
      readonly expectedConvSequence: number;
      readonly at: string;
      readonly kind: "morning" | "midday" | "evening" | "adhoc";
      readonly urgent: boolean;
      readonly itemCount: number;
      readonly summary?: string;
    }): Promise<void> {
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
      });
      await ensureDirs(true);
      await replacePrivateFile(pendingPath, raw, { syncDir: true });
    },
    async remove(): Promise<void> {
      await NodeFSP.rm(filePath, { force: true }).catch(() => {});
      await NodeFSP.rm(pendingPath, { force: true }).catch(() => {});
    },
    async loadPolicy(): Promise<ParsedProactivePolicy> {
      const file = await readStandingIdentityFile({
        stateDir,
        binding,
        fileName: "PROACTIVE_PREFERENCES.md",
      }).catch(() => null);
      return parseProactivePreferencesMarkdown(file?.content ?? "");
    },
    async canEmitEdition(input: {
      readonly nowIso: string;
      readonly urgent: boolean;
      readonly manual: boolean;
      readonly convSequence?: number | undefined;
      readonly fallbackQuietFrom?: number | undefined;
      readonly fallbackQuietUntil?: number | undefined;
    }): Promise<{
      readonly allowed: boolean;
      readonly reason?: string;
      readonly policy: ParsedProactivePolicy;
    }> {
      const [ledger, policy] = await Promise.all([read(input.convSequence), this.loadPolicy()]);
      if (input.manual) return { allowed: true, policy };
      const parts = localPartsForIso(input.nowIso);
      const minuteOfDay = parts ? parts.hour * 60 + parts.minute : 12 * 60;
      const qFrom = policy.quietFromMinute ?? input.fallbackQuietFrom ?? null;
      const qUntil = policy.quietUntilMinute ?? input.fallbackQuietUntil ?? null;
      if (
        !input.urgent &&
        qFrom !== null &&
        qUntil !== null &&
        isMinuteInQuietWindow(minuteOfDay, qFrom, qUntil)
      ) {
        return { allowed: false, reason: "quiet_hours", policy };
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
    },
    async recordEdition(input: {
      readonly at: string;
      readonly kind: "morning" | "midday" | "evening" | "adhoc";
      readonly urgent: boolean;
      readonly itemCount: number;
      readonly summary?: string;
    }): Promise<void> {
      const ledger = await readRaw();
      const next: StoredProactiveEditions = {
        ...ledger,
        editions: [
          {
            at: input.at,
            kind: input.kind,
            urgent: input.urgent,
            itemCount: Math.max(0, input.itemCount),
          },
          ...ledger.editions,
        ].slice(0, 64),
        changes: input.summary
          ? [{ at: input.at, summary: input.summary.slice(0, 200) }, ...ledger.changes].slice(0, 64)
          : ledger.changes,
      };
      await write(next);
      await clearPendingEdition();
    },
    async projectBudget(nowIso: string, convSequence?: number): Promise<PavraProactiveBudget> {
      const [ledger, policy] = await Promise.all([
        read(convSequence).catch(() => initial),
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
      };
    },
  };
}
