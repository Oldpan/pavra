// oxlint-disable effecttsgo/node-builtin-import -- Private 0o600 O_NOFOLLOW atomic heartbeat sidecar and HEARTBEAT.md checklist parser.
import * as NodePath from "node:path";
import { IsoDateTime, NonNegativeInt } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import {
  AssistantFileError,
  ensureLocalDirectory,
  isMissingFileError,
  readPrivateFile,
  replacePrivateFile,
} from "./assistantHome.ts";
import { redactMemorySecrets, sha256Hex } from "./memoryRedaction.ts";

const uuid = Schema.String.check(Schema.isUUID());
const hex64 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const MAX_BYTES = 128 * 1024;

export const HEARTBEAT_MIN_INTERVAL_MINUTES = 15;
export const HEARTBEAT_MAX_INTERVAL_MINUTES = 24 * 60;
export const HEARTBEAT_DEFAULT_INTERVAL_MINUTES = 30;
export const HEARTBEAT_MAX_CHECKLIST_ITEMS = 20;
const HEARTBEAT_MAX_RECENT_FINDINGS = 32;
const HEARTBEAT_NORMAL_DEDUPE_TTL_MS = 6 * 60 * 60_000;
const HEARTBEAT_URGENT_DEDUPE_TTL_MS = 2 * 60 * 60_000;

export const HeartbeatStatusSchema = Schema.Literals([
  "idle",
  "quiet",
  "actionable",
  "paused",
  "skipped",
  "error",
]);
export type HeartbeatStatus = typeof HeartbeatStatusSchema.Type;

export const HeartbeatFindingCategorySchema = Schema.Literals([
  "goal",
  "task",
  "routine",
  "reminder",
  "machine",
  "checklist",
]);
export type HeartbeatFindingCategory = typeof HeartbeatFindingCategorySchema.Type;

export const HeartbeatFindingUrgencySchema = Schema.Literals(["normal", "urgent"]);
export type HeartbeatFindingUrgency = typeof HeartbeatFindingUrgencySchema.Type;

export const StoredHeartbeatFindingSchema = Schema.Struct({
  fingerprint: hex64,
  category: HeartbeatFindingCategorySchema,
  urgency: HeartbeatFindingUrgencySchema,
  title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(140)),
  detail: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(400)),
  firstSeenAt: IsoDateTime,
  lastSeenAt: IsoDateTime,
  lastNotifiedAt: Schema.NullOr(IsoDateTime),
});
export type StoredHeartbeatFinding = typeof StoredHeartbeatFindingSchema.Type;

export const StoredHeartbeatStateSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  lastRunAt: Schema.NullOr(IsoDateTime),
  nextRunAt: Schema.NullOr(IsoDateTime),
  lastStatus: HeartbeatStatusSchema,
  intervalMinutes: Schema.Int.check(
    Schema.isBetween({
      minimum: HEARTBEAT_MIN_INTERVAL_MINUTES,
      maximum: HEARTBEAT_MAX_INTERVAL_MINUTES,
    }),
  ),
  checklistCount: NonNegativeInt,
  lastSummary: Schema.NullOr(Schema.String.check(Schema.isMaxLength(280))),
  recentFindings: Schema.Array(StoredHeartbeatFindingSchema).check(
    Schema.isMaxLength(HEARTBEAT_MAX_RECENT_FINDINGS),
  ),
});
export type StoredHeartbeatState = typeof StoredHeartbeatStateSchema.Type;

const codec = Schema.fromJsonString(StoredHeartbeatStateSchema);
const decode = Schema.decodeUnknownSync(codec, {
  errors: "first",
  onExcessProperty: "error",
});
const encode = Schema.encodeSync(codec);

const invalid = () => new AssistantFileError({ message: "Invalid heartbeat state file." });

export interface ParsedHeartbeatDocument {
  readonly active: boolean;
  readonly intervalMinutes: number;
  readonly intervalMs: number;
  readonly items: readonly string[];
}

export interface HeartbeatCandidateFinding {
  readonly fingerprint: string;
  readonly category: HeartbeatFindingCategory;
  readonly urgency: HeartbeatFindingUrgency;
  readonly title: string;
  readonly detail: string;
}

const INTERVAL_UNIT_PATTERN =
  "(?:minutes|minute|mins|min|hours|hour|hrs|hr|m|h)(?![a-zA-Z])|分钟|小时|分|时";

const INTERVAL_DIRECTIVE_LINE_RE = new RegExp(
  `^(?:[-*+]\\s*)?(?:(?:interval|cadence|频率|间隔)\\s*[:：=]?\\s*(\\d+)\\s*(${INTERVAL_UNIT_PATTERN})|(?:every|每隔|每)\\s*(\\d+)\\s*(${INTERVAL_UNIT_PATTERN}))[\\s.。;；]*$`,
  "iu",
);

function unitToMinutes(value: number, rawUnit: string): number {
  const unit = rawUnit.toLowerCase();
  const isHours =
    unit === "h" ||
    unit === "hr" ||
    unit === "hrs" ||
    unit === "hour" ||
    unit === "hours" ||
    unit === "小时" ||
    unit === "时";
  const minutes = isHours ? value * 60 : value;
  return Math.max(
    HEARTBEAT_MIN_INTERVAL_MINUTES,
    Math.min(HEARTBEAT_MAX_INTERVAL_MINUTES, Math.trunc(minutes)),
  );
}

/**
 * Parses `HEARTBEAT.md` for an optional interval directive (clamped to `[15m, 24h]`, default `30m`)
 * and up to 20 unchecked checklist items (`- [ ] ...`, `- ...`, `1. ...`).
 */
export function parseHeartbeatMarkdown(markdown: string): ParsedHeartbeatDocument {
  const trimmedDoc = markdown.trim();
  if (!trimmedDoc) {
    return {
      active: false,
      intervalMinutes: HEARTBEAT_DEFAULT_INTERVAL_MINUTES,
      intervalMs: HEARTBEAT_DEFAULT_INTERVAL_MINUTES * 60_000,
      items: [],
    };
  }

  let intervalMinutes = HEARTBEAT_DEFAULT_INTERVAL_MINUTES;
  let intervalFound = false;

  const items: string[] = [];
  const seen = new Set<string>();
  const lines = trimmedDoc.split(/\r\n?|\n/u);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("#") || line.startsWith("<!--") || line.startsWith(">")) continue;
    const directiveMatch = INTERVAL_DIRECTIVE_LINE_RE.exec(line);
    if (directiveMatch) {
      if (!intervalFound) {
        const rawNum = directiveMatch[1] ?? directiveMatch[3];
        const rawUnit = directiveMatch[2] ?? directiveMatch[4];
        const parsed = Number(rawNum);
        if (Number.isFinite(parsed) && parsed > 0 && rawUnit) {
          intervalMinutes = unitToMinutes(parsed, rawUnit);
          intervalFound = true;
        }
      }
      continue;
    }
    if (items.length >= HEARTBEAT_MAX_CHECKLIST_ITEMS) continue;
    // Skip completed markdown checkboxes (`- [x] ...` / `* [X] ...`).
    if (/^[-*+]\s*\[[xX]\]\s+/u.test(line)) continue;

    let extracted: string | null = null;
    const checkboxMatch = /^[-*+]\s*\[\s\]\s+(.+)$/u.exec(line);
    if (checkboxMatch) {
      extracted = checkboxMatch[1]!;
    } else {
      const bulletMatch = /^[-*+]\s+(.+)$/u.exec(line);
      if (bulletMatch) {
        extracted = bulletMatch[1]!;
      } else {
        const numberedMatch = /^\d+[.)]\s+(.+)$/u.exec(line);
        if (numberedMatch) {
          extracted = numberedMatch[1]!;
        }
      }
    }
    if (!extracted) continue;
    const cleaned = redactMemorySecrets(extracted.replace(/\s+/gu, " ").trim())
      .text.slice(0, 300)
      .trim();
    if (!cleaned) continue;
    const dedupeKey = cleaned.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    items.push(cleaned);
  }

  return {
    active: items.length > 0,
    intervalMinutes,
    intervalMs: intervalMinutes * 60_000,
    items,
  };
}

export function fingerprintHeartbeatFinding(
  category: HeartbeatFindingCategory,
  stableKey: string,
  normalizedSummary?: string,
): string {
  const normalizedKey = stableKey.trim().toLowerCase().replace(/\s+/gu, " ");
  const normalizedBody = (normalizedSummary ?? "")
    .trim()
    .toLowerCase()
    .replace(/\d{4}-\d{2}-\d{2}(?:[t ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?z?)?/giu, "")
    .replace(/\s+/gu, " ")
    .slice(0, 200);
  return sha256Hex(`heartbeat:${category}:${normalizedKey}:${normalizedBody}`);
}

export function filterFreshHeartbeatFindings(input: {
  readonly candidates: readonly HeartbeatCandidateFinding[];
  readonly recent: readonly StoredHeartbeatFinding[];
  readonly nowIso: IsoDateTime;
  readonly nowMs: number;
  readonly markNotified?: boolean;
}): {
  readonly fresh: readonly HeartbeatCandidateFinding[];
  readonly nextRecent: readonly StoredHeartbeatFinding[];
} {
  const byFingerprint = new Map<string, StoredHeartbeatFinding>();
  for (const row of input.recent) {
    byFingerprint.set(row.fingerprint, row);
  }
  const stampNotified = input.markNotified !== false;

  const fresh: HeartbeatCandidateFinding[] = [];
  const seenInBatch = new Set<string>();
  for (const candidate of input.candidates) {
    if (seenInBatch.has(candidate.fingerprint)) continue;
    seenInBatch.add(candidate.fingerprint);

    const safeTitle = redactMemorySecrets(candidate.title.replace(/\s+/gu, " ").trim())
      .text.slice(0, 140)
      .trim();
    const safeDetail = redactMemorySecrets(candidate.detail.replace(/\s+/gu, " ").trim())
      .text.slice(0, 400)
      .trim();
    if (!safeTitle || !safeDetail) continue;

    const existing = byFingerprint.get(candidate.fingerprint);
    const ttlMs =
      candidate.urgency === "urgent"
        ? HEARTBEAT_URGENT_DEDUPE_TTL_MS
        : HEARTBEAT_NORMAL_DEDUPE_TTL_MS;
    const lastRefIso = existing?.lastNotifiedAt ?? null;
    const lastRefMs = lastRefIso ? Date.parse(lastRefIso) : Number.NaN;
    const withinDedupeTtl =
      existing !== undefined && Number.isFinite(lastRefMs) && input.nowMs - lastRefMs < ttlMs;

    if (!withinDedupeTtl) {
      fresh.push({
        ...candidate,
        title: safeTitle,
        detail: safeDetail,
      });
    }

    byFingerprint.set(candidate.fingerprint, {
      fingerprint: candidate.fingerprint,
      category: candidate.category,
      urgency: candidate.urgency,
      title: safeTitle,
      detail: safeDetail,
      firstSeenAt: existing?.firstSeenAt ?? input.nowIso,
      lastSeenAt: input.nowIso,
      lastNotifiedAt:
        !withinDedupeTtl && stampNotified ? input.nowIso : (existing?.lastNotifiedAt ?? null),
    });
  }

  // Prune stale findings older than 7 days to keep the sidecar compact.
  const retentionMs = 7 * 24 * 60 * 60_000;
  const nextRecent = [...byFingerprint.values()]
    .filter((entry) => {
      const seenMs = Date.parse(entry.lastSeenAt);
      return !Number.isFinite(seenMs) || input.nowMs - seenMs <= retentionMs;
    })
    .sort((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt))
    .slice(0, HEARTBEAT_MAX_RECENT_FINDINGS);

  return { fresh, nextRecent };
}

export function heartbeatPaths(stateDir: string, bindingId: string) {
  const pavraRoot = NodePath.join(stateDir, "pavra");
  const directory = NodePath.join(pavraRoot, "heartbeat");
  const file = NodePath.join(directory, `${bindingId}.json`);
  return { pavraRoot, directory, file };
}

export function defaultHeartbeatState(bindingId: string): StoredHeartbeatState {
  return {
    version: 1,
    bindingId,
    lastRunAt: null,
    nextRunAt: null,
    lastStatus: "idle",
    intervalMinutes: HEARTBEAT_DEFAULT_INTERVAL_MINUTES,
    checklistCount: 0,
    lastSummary: null,
    recentFindings: [],
  };
}

export function heartbeatStore(stateDir: string) {
  async function ensureDirs(bindingId: string, create: boolean) {
    const paths = heartbeatPaths(stateDir, bindingId);
    await ensureLocalDirectory(paths.pavraRoot, create);
    await ensureLocalDirectory(paths.directory, create, { privateMode: true });
    return paths;
  }

  async function read(bindingId: string): Promise<StoredHeartbeatState> {
    const paths = heartbeatPaths(stateDir, bindingId);
    try {
      await ensureDirs(bindingId, false);
      const raw = await readPrivateFile(paths.file, { maxBytes: MAX_BYTES, privateMode: true });
      const parsed = decode(raw);
      if (parsed.bindingId !== bindingId) throw invalid();
      return parsed;
    } catch (cause) {
      if (isMissingFileError(cause)) return defaultHeartbeatState(bindingId);
      throw invalid();
    }
  }

  async function write(bindingId: string, data: StoredHeartbeatState): Promise<void> {
    if (data.bindingId !== bindingId) throw invalid();
    const raw = encode(data);
    if (Buffer.byteLength(raw, "utf8") > MAX_BYTES) throw invalid();
    const paths = await ensureDirs(bindingId, true);
    await replacePrivateFile(paths.file, raw, { syncDir: true });
  }

  return { read, write };
}
