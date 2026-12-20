import {
  PAVRA_FAMILY_INVOCABLE_MENTIONS_MAX,
  PAVRA_FAMILY_MENTIONS_MAX,
  PAVRA_FAMILY_MESSAGE_MAX_CHARS,
  PAVRA_FAMILY_MESSAGE_PREVIEW_MAX_CHARS,
  PAVRA_FAMILY_NAME_MAX,
  PAVRA_FAMILY_PAGE_MAX,
  PAVRA_FAMILY_PAGE_MAX_BYTES,
  PAVRA_FAMILY_ROOM_MESSAGES_MAX,
  PAVRA_FAMILY_ROOM_PARTICIPANTS_MAX,
  PAVRA_FAMILY_SAFE_MULTILINE_PATTERN,
  PAVRA_FAMILY_SAFE_SINGLE_LINE_PATTERN,
  PAVRA_FAMILY_SHARED_FILE_MAX_BYTES,
  PAVRA_FAMILY_SHARED_FILE_MIME_TYPES,
  type PavraFamilyDirectoryEntry,
  type PavraFamilyErrorCode,
  type PavraFamilyHumanActorId,
  type PavraFamilyMention,
  type PavraFamilyMentionCandidate,
  type PavraFamilyMentionInput,
  type PavraFamilyMentionTarget,
  type PavraFamilyMessage,
  type PavraFamilyRoomKind,
  type PavraFamilyRoomOrigin,
  type PavraFamilyRoomOriginSummary,
  type PavraFamilyRoomSummary,
  type PavraFamilyRoomWorker,
  type PavraFamilySharedFileMimeType,
} from "@t3tools/contracts";
import { isInsideMarkdownCode } from "@t3tools/shared/composerContextReferences";

export const PAVRA_FAMILY_ROOM_PRUNE_TARGET_BYTES = Math.floor(3.5 * 1024 * 1024);
export const PAVRA_FAMILY_ROOM_MAX_BYTES = 4 * 1024 * 1024;
const PAVRA_FAMILY_MIN_RETAINED_IDEMPOTENCY = 256;
export const PAVRA_FAMILY_MAX_SETTLED_INVOCATIONS = 512;
export const PAVRA_FAMILY_OWNER_NAME = "Owner";
export const PAVRA_FAMILY_ASSISTANT_NAME = "Pavra";

const utf8Encoder = new TextEncoder();

// Disallowed characters for multiline messages (keeps \n, \t, and emoji ZWJ \u200D).
const DISALLOWED_MULTILINE_CHARS =
  /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u061C\u200B\u200E\u200F\u2028-\u202E\u2066-\u2069\uFEFF]/gu;
const DISALLOWED_SINGLE_LINE_CHARS =
  /[\p{Cc}\u00AD\u061C\u200B\u200E\u200F\u2028-\u202E\u2066-\u2069\uFEFF]/gu;
// Includes both Unix `/` and Windows `\` path prefixes alongside email/identifier prefixes.
const DISALLOWED_MENTION_PREFIX = /[A-Za-z0-9._/%+\\-]/;
const ALLOWED_MIME_SET: ReadonlySet<string> = new Set(PAVRA_FAMILY_SHARED_FILE_MIME_TYPES);

const OOXML_MIME_TYPES: ReadonlySet<string> = new Set([
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
]);

export function truncateCodeUnitsSafely(value: string, maxUnits: number): string {
  if (value.length <= maxUnits) return value;
  const sliced = value.slice(0, maxUnits);
  const lastCode = sliced.charCodeAt(sliced.length - 1);
  // Avoid leaving an orphan UTF-16 high surrogate at the cut boundary.
  return lastCode >= 0xd800 && lastCode <= 0xdbff ? sliced.slice(0, -1) : sliced;
}

/**
 * Normalizes line endings, strips disallowed control/BiDi/invisible characters, and enforces
 * `PAVRA_FAMILY_MESSAGE_MAX_CHARS`. Returns `null` when nothing safe remains.
 */
// Patterns shared with release privacy & memory screening to redact secrets and local paths
// before posting worker output into any room containing non-owner family members.
const PEM_PRIVATE_KEY_BLOCK_PATTERN =
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|$)/g;
const KNOWN_SECRET_TOKEN_PATTERN =
  /(?:gh[pousr]_|github_pat_|sk-(?:proj-|ant-|live-|test-)?|xox[baprs]-|AIza)[A-Za-z0-9._-]{16,}|\bAKIA[A-Z0-9]{16}\b|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;
const PAIRING_TOKEN_URL_PATTERN = /\/pair[?#]token=[\w-]{8,}/gi;
const URL_CREDENTIALS_PATTERN = /(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi;
const BEARER_TOKEN_PATTERN = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi;
const LABELED_SECRET_PATTERN =
  /((?:\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|password|passphrase|passwd)\b|密钥|私钥|密码|口令|配对码)\s*[:：=]\s*["']?)[^\s"',;`\n]{4,}/giu;
const FILE_URI_PATH_PATTERN = /file:\/\/\/[^\s"'`<>()[\]{},;]+/gi;
const UNIX_ABSOLUTE_PATH_PATTERN =
  /(?<![A-Za-z0-9._-])(?:\/Users\/[^/\s"'`<>()[\]{},;]+(?:\/[^\s"'`<>()[\]{},;]*)?|\/home\/[^/\s"'`<>()[\]{},;]+(?:\/[^\s"'`<>()[\]{},;]*)?|\/root(?:\/[^\s"'`<>()[\]{},;]+)+|\/(?:private\/(?:var|tmp|etc)|var\/(?:folders|lib|log|run)|etc|opt|Library)\/[^\s"'`<>()[\]{},;]+|~\/\.(?:pavra-next|ssh|codex|claude|config|aws|gnupg|npmrc|netrc)(?:\/[^\s"'`<>()[\]{},;]*)?)/g;
const WINDOWS_ABSOLUTE_PATH_PATTERN = /(?<![A-Za-z0-9._-])[A-Za-z]:[\\/][^\s"'`<>()[\]{},;]+/g;

// Strip ALL Unicode format/invisible characters (including `\u200D` ZWJ, `\u2060` WJ, `\u180E`,
// `\u034F`, variation selectors, and Unicode tags) when building the detection view so invisible
// characters inserted inside tokens or paths can never bypass redaction, while preserving
// legitimate emoji ZWJ sequences (e.g. `👨‍👩‍👧‍👦`) in ordinary unredacted text.
const REDACTION_INVISIBLE_CHAR_PATTERN =
  /[\p{Cf}\u034F\u180E\u2060-\u2064\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/u;

interface RedactionRule {
  readonly pattern: RegExp;
  readonly replacement: string;
  readonly preserveGroup1Prefix?: boolean;
  readonly isSecret: boolean;
}

const REDACTION_RULES: readonly RedactionRule[] = [
  { pattern: PEM_PRIVATE_KEY_BLOCK_PATTERN, replacement: "[redacted secret]", isSecret: true },
  { pattern: KNOWN_SECRET_TOKEN_PATTERN, replacement: "[redacted secret]", isSecret: true },
  { pattern: PAIRING_TOKEN_URL_PATTERN, replacement: "/pair?[redacted]", isSecret: true },
  {
    pattern: URL_CREDENTIALS_PATTERN,
    replacement: "[redacted]@",
    preserveGroup1Prefix: true,
    isSecret: true,
  },
  {
    pattern: BEARER_TOKEN_PATTERN,
    replacement: "[redacted]",
    preserveGroup1Prefix: true,
    isSecret: true,
  },
  {
    pattern: LABELED_SECRET_PATTERN,
    replacement: "[redacted]",
    preserveGroup1Prefix: true,
    isSecret: true,
  },
  { pattern: FILE_URI_PATH_PATTERN, replacement: "[redacted path]", isSecret: false },
  { pattern: UNIX_ABSOLUTE_PATH_PATTERN, replacement: "[redacted path]", isSecret: false },
  { pattern: WINDOWS_ABSOLUTE_PATH_PATTERN, replacement: "[redacted path]", isSecret: false },
];

interface MappedRedactionSpan {
  origStart: number;
  origEnd: number;
  replacement: string;
  readonly priority: number;
  isSecret: boolean;
}

/**
 * Redacts secrets and local paths using a UTF-16 index-mapped view stripped of invisible format
 * chars (`\p{Cf}`, `\u2060`, `\u200D`, `\u180E`, variation selectors), splicing only matched
 * ranges so ordinary emoji ZWJ sequences (`👨‍👩‍👧‍👦`) stay intact.
 */
export function redactFamilyWorkerReply(raw: string): string {
  if (raw.length === 0) return raw;

  let stripped = "";
  const origStartByUnit: number[] = [];
  const origEndByUnit: number[] = [];
  for (let index = 0; index < raw.length;) {
    const codePoint = raw.codePointAt(index)!;
    const step = codePoint > 0xffff ? 2 : 1;
    const ch = raw.slice(index, index + step);
    if (!REDACTION_INVISIBLE_CHAR_PATTERN.test(ch)) {
      stripped += ch;
      origStartByUnit.push(index);
      origEndByUnit.push(index + 1);
      if (step === 2) {
        origStartByUnit.push(index + 1);
        origEndByUnit.push(index + 2);
      }
    }
    index += step;
  }

  if (stripped.length === 0) return raw;

  const spans: MappedRedactionSpan[] = [];
  for (let priority = 0; priority < REDACTION_RULES.length; priority += 1) {
    const rule = REDACTION_RULES[priority]!;
    for (const match of stripped.matchAll(rule.pattern)) {
      const matchStart = match.index;
      const fullLength = match[0].length;
      if (matchStart === undefined || fullLength === 0) continue;
      const prefixLength = rule.preserveGroup1Prefix ? (match[1]?.length ?? 0) : 0;
      const strippedStart = matchStart + prefixLength;
      const strippedEnd = matchStart + fullLength;
      if (strippedStart >= strippedEnd || strippedEnd > stripped.length) continue;
      const origStart = origStartByUnit[strippedStart]!;
      const origEnd = origEndByUnit[strippedEnd - 1]!;
      if (origStart >= origEnd) continue;
      spans.push({
        origStart,
        origEnd,
        replacement: rule.replacement,
        priority,
        isSecret: rule.isSecret,
      });
    }
  }

  if (spans.length === 0) return raw;

  spans.sort(
    (left, right) =>
      left.origStart - right.origStart ||
      right.origEnd - left.origEnd ||
      left.priority - right.priority,
  );

  const merged: MappedRedactionSpan[] = [];
  for (const span of spans) {
    const prev = merged.at(-1);
    if (!prev || span.origStart >= prev.origEnd) {
      merged.push({ ...span });
      continue;
    }
    if (span.origEnd > prev.origEnd) {
      prev.origEnd = span.origEnd;
      if (span.replacement === "[redacted]@") {
        prev.replacement = "[redacted]@";
        prev.isSecret = true;
      } else if (span.isSecret && !prev.isSecret) {
        prev.replacement = "[redacted secret]";
        prev.isSecret = true;
      }
    } else if (span.isSecret && !prev.isSecret) {
      prev.replacement = "[redacted secret]";
      prev.isSecret = true;
    }
  }

  let output = "";
  let cursor = 0;
  for (const span of merged) {
    if (span.origStart > cursor) {
      output += raw.slice(cursor, span.origStart);
    }
    output += span.replacement;
    cursor = span.origEnd;
  }
  if (cursor < raw.length) {
    output += raw.slice(cursor);
  }
  return output;
}

/**
 * Sanitizes invisible/control characters FIRST so they cannot split secrets or paths across regex
 * boundaries, redacts secrets and absolute filesystem paths, then re-sanitizes to enforce max
 * message length and multiline safety after replacement expansion.
 */
export function sanitizeAndRedactFamilyWorkerReply(raw: string): string | null {
  const sanitized = sanitizeFamilyMessageText(raw);
  if (sanitized === null) return null;
  return sanitizeFamilyMessageText(redactFamilyWorkerReply(sanitized));
}

/**
 * Redacts secrets and local paths from a room's `lastMessagePreview` for non-owner family members,
 * sanitizing invisible characters first and re-enforcing preview formatting bounds.
 */
export function redactFamilyMessagePreview(preview: string | null): string | null {
  if (preview === null) return null;
  const sanitized = sanitizeFamilyMessageText(preview);
  if (sanitized === null) return null;
  return formatMessagePreview(redactFamilyWorkerReply(sanitized));
}

/**
 * Downgrades worker messages/mentions for legacy viewers, omits machineName for members, and
 * enforces projection-time redaction for BOTH worker-authored and `@Pavra`-authored messages
 * shown to non-owner members (preventing owner-only worker secrets echoed by `@Pavra` from
 * leaking when a member later joins the room).
 */
export function projectFamilyMessageForViewer(
  message: PavraFamilyMessage,
  options: {
    readonly viewerKind: "owner" | "member";
    readonly supportsWorkers: boolean;
  },
): PavraFamilyMessage {
  const shouldRedactForMember =
    options.viewerKind === "member" &&
    (message.author.kind === "worker" || message.author.kind === "pavra");
  const projectedText = shouldRedactForMember
    ? (sanitizeAndRedactFamilyWorkerReply(message.text) ?? "[redacted]")
    : message.text;

  if (!options.supportsWorkers) {
    if (message.author.kind === "worker") {
      const candidateName = truncateCodeUnitsSafely(
        `@${message.author.name}`,
        PAVRA_FAMILY_NAME_MAX,
      ).trim();
      const safeName =
        candidateName.length > 0 && PAVRA_FAMILY_SAFE_SINGLE_LINE_PATTERN.test(candidateName)
          ? candidateName
          : PAVRA_FAMILY_ASSISTANT_NAME;
      return {
        ...message,
        text: projectedText,
        author: {
          kind: "pavra",
          id: "pavra",
          name: safeName,
          avatar: null,
        },
        mentions: [],
        invocationId: null,
      };
    }
    const hadWorkerMention = message.mentions.some((mention) => mention.target.kind === "worker");
    if (!hadWorkerMention && !shouldRedactForMember) {
      return message;
    }
    return {
      ...message,
      ...(shouldRedactForMember ? { text: projectedText } : {}),
      ...(hadWorkerMention
        ? {
            mentions: message.mentions.filter((mention) => mention.target.kind !== "worker"),
            invocationId: null,
          }
        : {}),
    };
  }
  if (options.viewerKind === "member" && message.author.kind === "worker") {
    const { machineName: _omittedMachineName, ...memberSafeAuthor } = message.author;
    return {
      ...message,
      text: projectedText,
      author: memberSafeAuthor,
    };
  }
  if (shouldRedactForMember && projectedText !== message.text) {
    return {
      ...message,
      text: projectedText,
    };
  }
  return message;
}

export function sanitizeFamilyMessageText(raw: string): string | null {
  const normalized = raw.replace(/\r\n?/g, "\n").replace(DISALLOWED_MULTILINE_CHARS, "").trim();
  if (normalized.length === 0) return null;
  const bounded = truncateCodeUnitsSafely(normalized, PAVRA_FAMILY_MESSAGE_MAX_CHARS).trim();
  if (bounded.length === 0) return null;
  return PAVRA_FAMILY_SAFE_MULTILINE_PATTERN.test(bounded) ? bounded : null;
}

export function formatMessagePreview(text: string): string | null {
  const collapsed = text
    .replace(/[\r\n\t]+/g, " ")
    .replace(DISALLOWED_SINGLE_LINE_CHARS, "")
    .replace(/\s+/g, " ")
    .trim();
  if (collapsed.length === 0) return null;
  const preview =
    collapsed.length <= PAVRA_FAMILY_MESSAGE_PREVIEW_MAX_CHARS
      ? collapsed
      : `${truncateCodeUnitsSafely(collapsed, PAVRA_FAMILY_MESSAGE_PREVIEW_MAX_CHARS - 1).trimEnd()}…`;
  return PAVRA_FAMILY_SAFE_SINGLE_LINE_PATTERN.test(preview) ? preview : null;
}

export function canonicalDmPairKey(
  left: PavraFamilyHumanActorId,
  right: PavraFamilyHumanActorId,
): string {
  return left < right ? `${left}:${right}` : `${right}:${left}`;
}

export function normalizeFamilyMentionKey(name: string): string {
  return name.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
}

export function hasRoomWorkerNameCollision(input: {
  readonly candidateName: string;
  readonly existingWorkers: ReadonlyArray<Pick<PavraFamilyRoomWorker, "workerName">>;
  readonly participantIds: ReadonlyArray<PavraFamilyHumanActorId>;
  readonly resolveActorName: (actorId: PavraFamilyHumanActorId) => string | undefined;
  readonly pavraDisplayName?: string;
}): boolean {
  const targetKey = normalizeFamilyMentionKey(input.candidateName);
  if (targetKey.length === 0) return true;
  if (
    targetKey === normalizeFamilyMentionKey(PAVRA_FAMILY_ASSISTANT_NAME) ||
    (input.pavraDisplayName !== undefined &&
      targetKey === normalizeFamilyMentionKey(input.pavraDisplayName))
  ) {
    return true;
  }
  for (const worker of input.existingWorkers) {
    if (normalizeFamilyMentionKey(worker.workerName) === targetKey) {
      return true;
    }
  }
  for (const actorId of input.participantIds) {
    const name = input.resolveActorName(actorId);
    if (name !== undefined && normalizeFamilyMentionKey(name) === targetKey) {
      return true;
    }
  }
  return false;
}

function mentionTargetKey(target: PavraFamilyMentionTarget): string {
  switch (target.kind) {
    case "human":
      return `human:${target.actorId}`;
    case "pavra":
      return `pavra:${target.targetId}`;
    case "worker":
      return `worker:${target.workerId}`;
    case "machine":
      return `machine:${target.machineId}`;
  }
}

function isMentionSpanInsideMarkdownCode(text: string, offset: number, length: number): boolean {
  const end = offset + length;
  if (isInsideMarkdownCode(text, offset) || isInsideMarkdownCode(text, end - 1)) {
    return true;
  }
  const span = text.slice(offset, end);
  if (!span.includes("`") && !span.includes("~~~")) {
    return false;
  }
  for (let index = offset + 1; index < end - 1; index += 1) {
    if (isInsideMarkdownCode(text, index)) return true;
  }
  return false;
}

export type MentionValidationResult =
  | {
      readonly ok: true;
      readonly mentions: readonly PavraFamilyMention[];
      readonly triggersPavra: boolean;
      readonly triggeredWorker: PavraFamilyRoomWorker | null;
    }
  | {
      readonly ok: false;
      readonly code: Extract<PavraFamilyErrorCode, "invalid" | "denied">;
    };

/**
 * Validates structured client mentions strictly against room policy, span/code/email/path rules,
 * and stamps authoritative `displayLabel` values (never trusting client labels).
 */
export function validateAndStampMentions(input: {
  readonly text: string;
  readonly mentions: ReadonlyArray<PavraFamilyMentionInput>;
  readonly roomKind: PavraFamilyRoomKind;
  readonly assistantEnabled: boolean;
  readonly activeParticipantIds: ReadonlySet<PavraFamilyHumanActorId>;
  readonly resolveActorName: (actorId: PavraFamilyHumanActorId) => string | undefined;
  readonly pavraDisplayName?: string;
  readonly callerKind?: "owner" | "member";
  readonly roomWorkers?: ReadonlyArray<PavraFamilyRoomWorker>;
}): MentionValidationResult {
  const {
    text,
    mentions,
    roomKind,
    assistantEnabled,
    activeParticipantIds,
    resolveActorName,
    pavraDisplayName = PAVRA_FAMILY_ASSISTANT_NAME,
    callerKind = "member",
    roomWorkers = [],
  } = input;

  if (mentions.length > PAVRA_FAMILY_MENTIONS_MAX) {
    return { ok: false, code: "invalid" };
  }

  const seenTargets = new Set<string>();
  const stamped: PavraFamilyMention[] = [];
  let invocableCount = 0;
  let previousEnd = 0;
  let hasPavraMention = false;
  let triggeredWorker: PavraFamilyRoomWorker | null = null;

  for (const mention of mentions) {
    const key = mentionTargetKey(mention.target);
    if (seenTargets.has(key)) {
      return { ok: false, code: "invalid" };
    }
    seenTargets.add(key);

    // Reject reserved legacy machine targets explicitly with 403 denied.
    if (mention.target.kind === "machine") {
      return { ok: false, code: "denied" };
    }

    let matchedWorker: PavraFamilyRoomWorker | undefined;
    if (mention.target.kind === "pavra") {
      invocableCount += 1;
      if (invocableCount > PAVRA_FAMILY_INVOCABLE_MENTIONS_MAX) {
        return { ok: false, code: "invalid" };
      }
      if (roomKind === "dm") {
        return { ok: false, code: "denied" };
      }
      if ((roomKind === "group" || roomKind === "topic") && !assistantEnabled) {
        return { ok: false, code: "denied" };
      }
      hasPavraMention = true;
    } else if (mention.target.kind === "worker") {
      invocableCount += 1;
      if (invocableCount > PAVRA_FAMILY_INVOCABLE_MENTIONS_MAX) {
        return { ok: false, code: "invalid" };
      }
      if (roomKind !== "group" && roomKind !== "topic") {
        return { ok: false, code: "denied" };
      }
      const targetWorkerId = mention.target.workerId;
      matchedWorker = roomWorkers.find((worker) => worker.workerId === targetWorkerId);
      if (!matchedWorker) {
        return { ok: false, code: "denied" };
      }
      if (callerKind !== "owner" && !matchedWorker.allowMemberMentions) {
        return { ok: false, code: "denied" };
      }
      triggeredWorker = matchedWorker;
    }

    const hasOffset = mention.offset !== undefined;
    const hasLength = mention.length !== undefined;
    if (hasOffset !== hasLength) {
      return { ok: false, code: "invalid" };
    }
    if (hasOffset && hasLength) {
      const offset = mention.offset!;
      const length = mention.length!;
      if (
        !Number.isInteger(offset) ||
        !Number.isInteger(length) ||
        offset < 0 ||
        length < 2 ||
        offset < previousEnd ||
        offset + length > text.length ||
        text[offset] !== "@"
      ) {
        return { ok: false, code: "invalid" };
      }
      if (offset > 0 && DISALLOWED_MENTION_PREFIX.test(text[offset - 1]!)) {
        return { ok: false, code: "invalid" };
      }
      if (isMentionSpanInsideMarkdownCode(text, offset, length)) {
        return { ok: false, code: "invalid" };
      }
      previousEnd = offset + length;
    }

    let displayLabel: string;
    if (mention.target.kind === "pavra") {
      displayLabel = pavraDisplayName;
    } else if (mention.target.kind === "worker") {
      displayLabel = matchedWorker!.workerName;
    } else {
      if (!activeParticipantIds.has(mention.target.actorId)) {
        return { ok: false, code: "invalid" };
      }
      const resolvedName = resolveActorName(mention.target.actorId);
      if (!resolvedName || !PAVRA_FAMILY_SAFE_SINGLE_LINE_PATTERN.test(resolvedName)) {
        return { ok: false, code: "invalid" };
      }
      displayLabel = resolvedName;
    }

    stamped.push({
      target: mention.target,
      displayLabel,
      ...(hasOffset && hasLength ? { offset: mention.offset!, length: mention.length! } : {}),
    });
  }

  const triggersPavra =
    roomKind === "direct-pavra" ||
    ((roomKind === "group" || roomKind === "topic") && assistantEnabled && hasPavraMention);

  return {
    ok: true,
    mentions: stamped,
    triggersPavra,
    triggeredWorker,
  };
}

export function validateCreateGroupParticipants(
  callerId: PavraFamilyHumanActorId,
  participantIds: ReadonlyArray<PavraFamilyHumanActorId>,
  activeActorIds: ReadonlySet<PavraFamilyHumanActorId>,
): { readonly ok: true } | { readonly ok: false; readonly code: "invalid" } {
  const unique = new Set(participantIds);
  // Owner can create a 0-member multi-agent collaboration group (`["owner"]`);
  // non-owner family members must include at least one other participant.
  const minParticipants = callerId === "owner" ? 1 : 2;
  if (
    unique.size !== participantIds.length ||
    participantIds.length < minParticipants ||
    participantIds.length > PAVRA_FAMILY_ROOM_PARTICIPANTS_MAX ||
    !unique.has(callerId)
  ) {
    return { ok: false, code: "invalid" };
  }
  for (const id of participantIds) {
    if (!activeActorIds.has(id)) {
      return { ok: false, code: "invalid" };
    }
  }
  return { ok: true };
}

export function validateCreateTopicParticipants(input: {
  readonly callerId: PavraFamilyHumanActorId;
  readonly sourceParticipantIds: ReadonlyArray<PavraFamilyHumanActorId>;
  readonly participantIds: ReadonlyArray<PavraFamilyHumanActorId>;
  readonly assistantEnabled: boolean | undefined;
  readonly activeActorIds: ReadonlySet<PavraFamilyHumanActorId>;
}):
  | { readonly ok: true; readonly assistantEnabled: boolean }
  | { readonly ok: false; readonly code: "invalid" | "denied" } {
  if (input.callerId !== "owner" && input.assistantEnabled === true) {
    return { ok: false, code: "denied" };
  }
  const sourceSet = new Set(input.sourceParticipantIds);
  if (!sourceSet.has(input.callerId)) {
    return { ok: false, code: "denied" };
  }
  const unique = new Set(input.participantIds);
  if (
    unique.size !== input.participantIds.length ||
    input.participantIds.length < 1 ||
    input.participantIds.length > PAVRA_FAMILY_ROOM_PARTICIPANTS_MAX ||
    !unique.has(input.callerId)
  ) {
    return { ok: false, code: "invalid" };
  }
  for (const id of input.participantIds) {
    if (!sourceSet.has(id)) {
      return { ok: false, code: "denied" };
    }
    if (!input.activeActorIds.has(id)) {
      return { ok: false, code: "invalid" };
    }
  }
  return {
    ok: true,
    assistantEnabled: input.callerId === "owner" && input.assistantEnabled === true,
  };
}

export function validateShareSideChatParticipants(
  participantIds: ReadonlyArray<PavraFamilyHumanActorId>,
  activeActorIds: ReadonlySet<PavraFamilyHumanActorId>,
): { readonly ok: true } | { readonly ok: false; readonly code: "invalid" } {
  const unique = new Set(participantIds);
  if (
    unique.size !== participantIds.length ||
    participantIds.length < 1 ||
    participantIds.length > PAVRA_FAMILY_ROOM_PARTICIPANTS_MAX ||
    !unique.has("owner")
  ) {
    return { ok: false, code: "invalid" };
  }
  for (const id of participantIds) {
    if (!activeActorIds.has(id)) {
      return { ok: false, code: "invalid" };
    }
  }
  return { ok: true };
}

function hasPrefix(bytes: Uint8Array, prefix: ReadonlyArray<number>, offset = 0): boolean {
  if (bytes.byteLength < offset + prefix.length) return false;
  for (let index = 0; index < prefix.length; index += 1) {
    if (bytes[offset + index] !== prefix[index]) return false;
  }
  return true;
}

function isPng(bytes: Uint8Array): boolean {
  return hasPrefix(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
}

function isJpeg(bytes: Uint8Array): boolean {
  return hasPrefix(bytes, [0xff, 0xd8, 0xff]);
}

function isWebp(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 12 &&
    hasPrefix(bytes, [0x52, 0x49, 0x46, 0x46], 0) &&
    hasPrefix(bytes, [0x57, 0x45, 0x42, 0x50], 8)
  );
}

function isGif(bytes: Uint8Array): boolean {
  return (
    hasPrefix(bytes, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
    hasPrefix(bytes, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
  );
}

function isPdf(bytes: Uint8Array): boolean {
  return hasPrefix(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d]);
}

function isZipLocalHeader(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 22 && hasPrefix(bytes, [0x50, 0x4b, 0x03, 0x04]);
}

function decodeStrictUtf8WithoutNul(bytes: Uint8Array): string | null {
  for (let index = 0; index < bytes.byteLength; index += 1) {
    if (bytes[index] === 0) return null;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Verifies `declaredMime` against the strict 11-type safe allowlist and confirms the actual file
 * bytes match expected magic bytes (or strict UTF-8 / valid JSON for text formats).
 */
export function sniffAndVerifySharedFileMime(
  bytes: Uint8Array,
  declaredMime: string,
): PavraFamilySharedFileMimeType | null {
  if (bytes.byteLength < 1 || bytes.byteLength > PAVRA_FAMILY_SHARED_FILE_MAX_BYTES) {
    return null;
  }
  const normalized = declaredMime.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!ALLOWED_MIME_SET.has(normalized)) {
    return null;
  }
  const allowed = normalized as PavraFamilySharedFileMimeType;
  switch (allowed) {
    case "image/png":
      return isPng(bytes) ? allowed : null;
    case "image/jpeg":
      return isJpeg(bytes) ? allowed : null;
    case "image/webp":
      return isWebp(bytes) ? allowed : null;
    case "image/gif":
      return isGif(bytes) ? allowed : null;
    case "application/pdf":
      return isPdf(bytes) ? allowed : null;
    case "text/plain":
    case "text/csv": {
      if (
        isPng(bytes) ||
        isJpeg(bytes) ||
        isWebp(bytes) ||
        isGif(bytes) ||
        isPdf(bytes) ||
        isZipLocalHeader(bytes)
      ) {
        return null;
      }
      return decodeStrictUtf8WithoutNul(bytes) !== null ? allowed : null;
    }
    case "application/json": {
      const text = decodeStrictUtf8WithoutNul(bytes);
      if (text === null) return null;
      try {
        JSON.parse(text);
        return allowed;
      } catch {
        return null;
      }
    }
    default:
      if (OOXML_MIME_TYPES.has(allowed)) {
        return isZipLocalHeader(bytes) ? allowed : null;
      }
      return null;
  }
}

/**
 * Builds a header-injection-safe RFC 6266 / RFC 5987 `Content-Disposition` attachment header value.
 */
export function sanitizeContentDispositionFilename(rawName: string): string {
  const baseName = rawName.split(/[\\/]/).at(-1) ?? "";
  const cleanedUtf8 = baseName
    .replace(/[\u0000-\u001F\u007F-\u009F\r\n"\\/;]/g, "_")
    .trim()
    .slice(0, 120);
  const safeUtf8 =
    cleanedUtf8.length > 0 && cleanedUtf8 !== "." && cleanedUtf8 !== ".." ? cleanedUtf8 : "file";
  const asciiFallback = safeUtf8
    .replace(/[^\x20-\x7E]/g, "_")
    .replace(/["\\/;]/g, "_")
    .trim();
  const safeAscii =
    asciiFallback.length > 0 && asciiFallback !== "." && asciiFallback !== ".."
      ? asciiFallback
      : "file";
  const rfc5987 = encodeURIComponent(safeUtf8).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${safeAscii}"; filename*=UTF-8''${rfc5987}`;
}

export function summarizeRoomOrigin(origin: PavraFamilyRoomOrigin): PavraFamilyRoomOriginSummary {
  if (origin === null) return null;
  if (origin.kind === "room-topic") {
    return {
      kind: "room-topic",
      sourceRoomTitle: origin.sourceRoomTitle,
      hasSeedQuote: origin.seedQuote !== null,
    };
  }
  return {
    kind: "owner-excerpt",
    excerptCount: origin.excerpts.length,
    fileCount: origin.files.length,
  };
}

export function buildMentionCandidates(input: {
  readonly roomKind: PavraFamilyRoomKind;
  readonly assistantEnabled: boolean;
  readonly participantIds: ReadonlyArray<PavraFamilyHumanActorId>;
  readonly directory: ReadonlyArray<PavraFamilyDirectoryEntry>;
  readonly pavraDisplayName?: string;
  readonly viewerActorId?: PavraFamilyHumanActorId;
  readonly workers?: ReadonlyArray<PavraFamilyRoomWorker>;
  readonly supportsWorkers?: boolean;
}): readonly PavraFamilyMentionCandidate[] {
  const byId = new Map(input.directory.map((entry) => [entry.id, entry]));
  const candidates: PavraFamilyMentionCandidate[] = [];
  if (
    input.roomKind === "direct-pavra" ||
    ((input.roomKind === "group" || input.roomKind === "topic") && input.assistantEnabled)
  ) {
    candidates.push({
      target: { kind: "pavra", targetId: "pavra" },
      label: input.pavraDisplayName ?? PAVRA_FAMILY_ASSISTANT_NAME,
      avatar: null,
      invocable: true,
    });
  }
  if (
    input.supportsWorkers !== false &&
    (input.roomKind === "group" || input.roomKind === "topic") &&
    input.workers
  ) {
    const isOwnerViewer = input.viewerActorId === "owner";
    for (const worker of input.workers) {
      if (!isOwnerViewer && !worker.allowMemberMentions) continue;
      candidates.push({
        target: { kind: "worker", workerId: worker.workerId },
        label: worker.workerName,
        avatar: null,
        invocable: true,
        ...(isOwnerViewer && worker.machineName !== undefined
          ? { machineName: worker.machineName }
          : {}),
      });
    }
  }
  for (const actorId of input.participantIds) {
    const entry = byId.get(actorId);
    if (!entry) continue;
    candidates.push({
      target: { kind: "human", actorId: entry.id },
      label: entry.name,
      avatar: entry.avatar,
      invocable: false,
    });
  }
  return candidates;
}

export function sortRoomSummaries(
  rooms: ReadonlyArray<PavraFamilyRoomSummary>,
): readonly PavraFamilyRoomSummary[] {
  return [...rooms].toSorted((left, right) => {
    const leftPinned = left.kind === "direct-pavra" ? 0 : 1;
    const rightPinned = right.kind === "direct-pavra" ? 0 : 1;
    if (leftPinned !== rightPinned) return leftPinned - rightPinned;
    const activityDiff = Date.parse(right.lastActivityAt) - Date.parse(left.lastActivityAt);
    if (activityDiff !== 0) return activityDiff;
    return left.id.localeCompare(right.id);
  });
}

/**
 * Dual-bounded paging by BOTH message count (`<= 50`) and UTF-8 JSON byte budget (`<= 256 KiB`).
 * When `projectMessage` is supplied, projects each candidate BEFORE measuring its UTF-8 JSON byte
 * size so projection-time redaction expansion (e.g. short paths -> `[redacted path]`) can never
 * push a page over the byte budget.
 */
export function paginateRoomMessages(
  messages: ReadonlyArray<PavraFamilyMessage>,
  options: {
    readonly beforeSeq?: number | undefined;
    readonly limit?: number | undefined;
    readonly maxBytes?: number | undefined;
    readonly projectMessage?: ((message: PavraFamilyMessage) => PavraFamilyMessage) | undefined;
  } = {},
): {
  readonly messages: readonly PavraFamilyMessage[];
  readonly hasMore: boolean;
  readonly nextBeforeSeq: number | null;
} {
  const maxCount = Math.max(
    1,
    Math.min(options.limit ?? PAVRA_FAMILY_PAGE_MAX, PAVRA_FAMILY_PAGE_MAX),
  );
  const maxBytes = Math.max(
    1,
    Math.min(options.maxBytes ?? PAVRA_FAMILY_PAGE_MAX_BYTES, PAVRA_FAMILY_PAGE_MAX_BYTES),
  );
  const eligible =
    options.beforeSeq === undefined
      ? messages
      : messages.filter((message) => message.seq < options.beforeSeq!);
  if (eligible.length === 0) {
    return { messages: [], hasMore: false, nextBeforeSeq: null };
  }
  const selectedReverse: PavraFamilyMessage[] = [];
  let accumulatedBytes = 2; // "[]"
  for (let index = eligible.length - 1; index >= 0; index -= 1) {
    if (selectedReverse.length >= maxCount) break;
    const rawCandidate = eligible[index]!;
    const candidate = options.projectMessage ? options.projectMessage(rawCandidate) : rawCandidate;
    const entryBytes =
      utf8Encoder.encode(JSON.stringify(candidate)).byteLength +
      (selectedReverse.length > 0 ? 1 : 0);
    if (selectedReverse.length > 0 && accumulatedBytes + entryBytes > maxBytes) {
      break;
    }
    selectedReverse.push(candidate);
    accumulatedBytes += entryBytes;
  }
  const page = selectedReverse.toReversed();
  const hasMore = page.length < eligible.length;
  return {
    messages: page,
    hasMore,
    nextBeforeSeq: hasMore && page.length > 0 ? page[0]!.seq : null,
  };
}

export interface StoredIdempotencyEntry {
  readonly key: string;
  readonly messageId: string;
  readonly invocationId: string | null;
  readonly payloadHash: string;
  readonly seq: number;
}

export interface PrunableRoomData {
  readonly version: 1;
  readonly coordinatorId: string;
  readonly roomId: string;
  readonly nextSeq: number;
  readonly messages: readonly PavraFamilyMessage[];
  readonly idempotencyIndex: readonly StoredIdempotencyEntry[];
}

export function encodedUtf8Bytes(value: unknown): number {
  return utf8Encoder.encode(JSON.stringify(value)).byteLength;
}

function pruneIdempotencyEntries(
  entries: readonly StoredIdempotencyEntry[],
  protectedMessageIds: ReadonlySet<string>,
  minRetained: number,
): readonly StoredIdempotencyEntry[] {
  if (entries.length <= minRetained) return entries;
  const tailStart = Math.max(0, entries.length - minRetained);
  return entries.filter(
    (entry, index) => index >= tailStart || protectedMessageIds.has(entry.messageId),
  );
}

/**
 * Deterministically prunes oldest messages and settled idempotency entries so a room JSON file
 * never wedges at the 4 MiB hard cap, keeping it below the 3.5 MiB target while retaining at least
 * the latest 256 idempotency entries plus all keys for retained messages or active invocations.
 */
export function pruneStoredRoomData<T extends PrunableRoomData>(
  data: T,
  activeTriggerMessageIds: ReadonlySet<string>,
  options?: {
    readonly maxMessages?: number;
    readonly targetBytes?: number;
    readonly minRetainedIdempotency?: number;
  },
): T {
  const maxMessages = options?.maxMessages ?? PAVRA_FAMILY_ROOM_MESSAGES_MAX;
  const targetBytes = options?.targetBytes ?? PAVRA_FAMILY_ROOM_PRUNE_TARGET_BYTES;
  const minRetained = options?.minRetainedIdempotency ?? PAVRA_FAMILY_MIN_RETAINED_IDEMPOTENCY;

  let messages =
    data.messages.length > maxMessages
      ? data.messages.slice(data.messages.length - maxMessages)
      : [...data.messages];
  const protectedIds = new Set<string>(activeTriggerMessageIds);
  for (const message of messages) protectedIds.add(message.id);
  let idempotencyIndex = [
    ...pruneIdempotencyEntries(data.idempotencyIndex, protectedIds, minRetained),
  ];

  let candidate: T = { ...data, messages, idempotencyIndex };
  while (encodedUtf8Bytes(candidate) > targetBytes && messages.length > 1) {
    const dropCount = Math.max(1, Math.floor(messages.length / 8));
    messages = messages.slice(Math.min(dropCount, messages.length - 1));
    const nextProtected = new Set<string>(activeTriggerMessageIds);
    for (const message of messages) nextProtected.add(message.id);
    idempotencyIndex = [...pruneIdempotencyEntries(idempotencyIndex, nextProtected, minRetained)];
    candidate = { ...data, messages, idempotencyIndex };
  }

  // Edge case: huge idempotency table with 1 message; drop oldest non-protected beyond newest kept.
  if (encodedUtf8Bytes(candidate) > targetBytes && idempotencyIndex.length > minRetained) {
    const tail = idempotencyIndex.slice(idempotencyIndex.length - minRetained);
    const activeEntries = idempotencyIndex.filter(
      (entry, index) =>
        index < idempotencyIndex.length - minRetained &&
        activeTriggerMessageIds.has(entry.messageId),
    );
    candidate = { ...data, messages, idempotencyIndex: [...activeEntries, ...tail] };
  }

  return candidate;
}
