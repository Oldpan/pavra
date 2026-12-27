// oxlint-disable effecttsgo/node-builtin-import -- Controlled Muse standing files (SOUL/USER/IDENTITY/AGENTS/PROACTIVE_PREFERENCES/HEARTBEAT), daily memory logs (memory/YYYY-MM-DD.md), nightly dreams, and safe assistant Library file operations.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { PAVRA_MEMORY_LINES } from "@t3tools/contracts/pavraAssistant";
import {
  PAVRA_IDENTITY_FILE_MAX_CHARS,
  type PavraIdentityFileDetail,
  type PavraIdentityFileName,
  type PavraIdentityFileSummary,
  type PavraLibraryFileEntry,
  type PavraMemoryClaim,
} from "@t3tools/contracts/pavraMemory";
import { isPavraSideChat } from "@t3tools/contracts/pavraWorkspace";
import * as DateTime from "effect/DateTime";
import {
  AssistantFileError,
  assistantHome,
  type Binding,
  ensureLocalDirectory,
  isMissingFileError,
  readPrivateFile,
  replacePrivateFile,
} from "./assistantHome.ts";
import {
  filterExcludedMemoryLines,
  redactMemorySecrets,
  redactMemorySecretsPreservingLines,
  sha256Hex,
  type ExclusionLookup,
} from "./memoryRedaction.ts";
import {
  buildExpiredClaimIndex,
  type ClaimMetaEntry,
  countMemoryLines,
  type ExpiredClaimIndex,
  filterExpiredClaimLinesWithIndex,
  memoryStatePaths,
  memoryVersionStore,
} from "./memoryVersioning.ts";
import { withBindingMemoryLock } from "./memoryWriteCoordinator.ts";

export const STANDING_IDENTITY_FILES: readonly Exclude<PavraIdentityFileName, "MEMORY.md">[] = [
  "SOUL.md",
  "USER.md",
  "IDENTITY.md",
  "AGENTS.md",
  "PROACTIVE_PREFERENCES.md",
  "HEARTBEAT.md",
];

const ALL_IDENTITY_FILES: readonly PavraIdentityFileName[] = [
  "SOUL.md",
  "MEMORY.md",
  "USER.md",
  "IDENTITY.md",
  "AGENTS.md",
  "PROACTIVE_PREFERENCES.md",
  "HEARTBEAT.md",
];

const DAILY_LOG_FILE_RE = /^\d{4}-\d{2}-\d{2}\.md$/u;
const MAX_STANDING_READ_BYTES = 1024 * 1024;
const MAX_DAILY_LOG_BYTES = 128 * 1024;
const MAX_DREAM_REFLECTION_BYTES = 48 * 1024;
const MAX_DREAM_REFLECTION_RECOVERY_READ_BYTES = 256 * 1024;
const MAX_LIBRARY_FILE_BYTES = 64 * 1024;
const MAX_LIBRARY_PATH_CHARS = 320;
const MAX_LIBRARY_WALK_ENTRIES = 200;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._\-\u4E00-\u9FFF][A-Za-z0-9 ._\-\u4E00-\u9FFF]{0,119}$/u;
const TEXT_NOTE_EXT_RE = /\.(?:md|txt)$/iu;

export function isSafeLibrarySegment(name: string): boolean {
  return (
    name.length > 0 &&
    name !== "." &&
    name !== ".." &&
    !name.startsWith(".") &&
    SAFE_SEGMENT_RE.test(name)
  );
}

export function isSafeTextNoteFilename(name: string): boolean {
  return isSafeLibrarySegment(name) && TEXT_NOTE_EXT_RE.test(name);
}

const EMPTY_REVISION = sha256Hex("");

function assistantRootDir(stateDir: string, binding: Binding): string {
  return assistantHome(stateDir, "personal").directory(binding);
}

async function ensureAssistantRootChain(
  stateDir: string,
  binding: Binding,
  create: boolean,
): Promise<string> {
  const pavraRoot = NodePath.join(stateDir, "pavra");
  const assistantsRoot = NodePath.join(pavraRoot, "assistants");
  const homeDir = assistantRootDir(stateDir, binding);
  for (const dir of [pavraRoot, assistantsRoot, homeDir]) {
    await ensureLocalDirectory(dir, create);
  }
  return homeDir;
}

export async function ensureSubdirChain(
  rootDir: string,
  segments: readonly string[],
  create: boolean,
): Promise<string> {
  let current = rootDir;
  for (const segment of segments) {
    current = NodePath.join(current, segment);
    await ensureLocalDirectory(current, create);
  }
  return current;
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let out = "";
  let used = 0;
  for (const ch of text) {
    const b = Buffer.byteLength(ch, "utf8");
    if (used + b > maxBytes) break;
    out += ch;
    used += b;
  }
  return out;
}

function localDateSlug(isoTimestamp: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})/u.exec(isoTimestamp.trim());
  if (match) return match[1]!;
  return DateTime.formatIso(DateTime.nowUnsafe()).slice(0, 10);
}

async function readBoundedStandingPrivateFile(path: string): Promise<{
  readonly raw: string;
  readonly revision: string;
  readonly updatedAt: string;
  readonly oversized: boolean;
}> {
  const file = await NodeFSP.open(
    path,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1) {
      throw new AssistantFileError({
        message: "The assistant file must be a small, private file within its home.",
      });
    }
    if (info.size <= MAX_STANDING_READ_BYTES) {
      const raw = await file.readFile("utf8");
      return {
        raw,
        revision: sha256Hex(raw),
        updatedAt: info.mtime.toISOString(),
        oversized: false,
      };
    }
    const buf = Buffer.allocUnsafe(MAX_STANDING_READ_BYTES);
    let offset = 0;
    while (offset < MAX_STANDING_READ_BYTES) {
      const { bytesRead } = await file.read(buf, offset, MAX_STANDING_READ_BYTES - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    const slice = buf.subarray(0, offset);
    // Drop any trailing incomplete multi-byte UTF-8 sequence (including a lone leading byte!)
    // at the read boundary before decoding so no replacement character is ever produced.
    let end = slice.length;
    let continuations = 0;
    while (end > 0 && (slice[end - 1]! & 0xc0) === 0x80) {
      end -= 1;
      continuations += 1;
    }
    if (end > 0 && (slice[end - 1]! & 0x80) !== 0) {
      const lead = slice[end - 1]!;
      const expectedLen =
        (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1;
      if (1 + continuations < expectedLen) {
        end -= 1;
      } else {
        end = slice.length;
      }
    }
    const validPrefix = slice.subarray(0, end);
    let decoded = validPrefix.toString("utf8");
    // Drop an incomplete trailing line at the 1 MiB cut boundary (handling LF, CRLF, and CR-only!)
    // before line-based exclusion filtering; discard completely if no line break exists so an
    // oversized excluded single line never leaks a partial prefix.
    const lastBreak = Math.max(decoded.lastIndexOf("\n"), decoded.lastIndexOf("\r"));
    decoded = lastBreak >= 0 ? decoded.slice(0, lastBreak + 1) : "";
    return {
      raw: decoded,
      revision: sha256Hex(
        `oversized:${info.size}:${Math.trunc(info.mtimeMs)}:${sha256Hex(validPrefix.toString("hex"))}`,
      ),
      updatedAt: info.mtime.toISOString(),
      oversized: true,
    };
  } finally {
    await file.close();
  }
}

/**
 * Reads a Muse standing identity file (`SOUL.md`, `USER.md`, `IDENTITY.md`, `AGENTS.md`,
 * `PROACTIVE_PREFERENCES.md`, `HEARTBEAT.md`, or `MEMORY.md`) with exclusion filtering.
 */
export async function readStandingIdentityFile(input: {
  readonly stateDir: string;
  readonly binding: Binding;
  readonly fileName: PavraIdentityFileName;
  readonly exclusions?: ExclusionLookup;
  readonly claims?: readonly PavraMemoryClaim[];
  readonly claimMetaEntries?: readonly ClaimMetaEntry[];
  readonly expiredIndex?: ExpiredClaimIndex;
  readonly failClosedExplicitClaims?: boolean;
  readonly nowMs?: number;
}): Promise<PavraIdentityFileDetail> {
  const homeDir = await ensureAssistantRootChain(input.stateDir, input.binding, false).catch(
    (cause) => {
      if (isMissingFileError(cause)) return null;
      throw cause;
    },
  );
  if (!homeDir) {
    return {
      fileName: input.fileName,
      exists: false,
      content: "",
      revision: EMPTY_REVISION,
      updatedAt: null,
      lineCount: 0,
      charCount: 0,
    };
  }
  const filePath = NodePath.join(homeDir, input.fileName);
  try {
    const { raw, revision, updatedAt, oversized } = await readBoundedStandingPrivateFile(filePath);
    const redactedRes = redactMemorySecretsPreservingLines(raw);
    const exclRes = input.exclusions
      ? filterExcludedMemoryLines(redactedRes.text, input.exclusions)
      : { content: redactedRes.text, removedCount: 0 };
    let filtered = exclRes.content;
    let expiredRemovedCount = 0;
    if (input.fileName === "MEMORY.md") {
      if (input.expiredIndex) {
        const expRes = filterExpiredClaimLinesWithIndex(exclRes.content, input.expiredIndex);
        filtered = expRes.content;
        expiredRemovedCount = expRes.removedCount;
      } else {
        const claimMetaEntries =
          input.claimMetaEntries ??
          (await memoryVersionStore(input.stateDir).readClaimMetaEntries(input.binding.id));
        if ((input.claims && input.claims.length > 0) || claimMetaEntries.length > 0) {
          const idx = buildExpiredClaimIndex(
            input.claims ?? [],
            input.nowMs ?? DateTime.toEpochMillis(DateTime.nowUnsafe()),
            claimMetaEntries,
          );
          const expRes = filterExpiredClaimLinesWithIndex(exclRes.content, idx);
          filtered = expRes.content;
          expiredRemovedCount = expRes.removedCount;
        }
      }
    } else if (/\bclaim:[0-9a-f-]{36}\b/iu.test(exclRes.content)) {
      if (input.failClosedExplicitClaims) {
        const lines = exclRes.content.split(/\r\n?|\n/u);
        const kept = lines.filter((line) => !/\bclaim:[0-9a-f-]{36}\b/iu.test(line));
        expiredRemovedCount = lines.length - kept.length;
        if (expiredRemovedCount > 0) filtered = kept.join("\n");
      } else if (input.expiredIndex) {
        const expRes = filterExpiredClaimLinesWithIndex(exclRes.content, input.expiredIndex, {
          explicitClaimIdOnly: true,
        });
        filtered = expRes.content;
        expiredRemovedCount = expRes.removedCount;
      } else {
        const versionStore = memoryVersionStore(input.stateDir);
        const [claims, claimMetaEntries] = await Promise.all([
          input.claims !== undefined
            ? Promise.resolve(input.claims)
            : versionStore.readClaims(input.binding.id).then((s) => s.claims),
          input.claimMetaEntries !== undefined
            ? Promise.resolve(input.claimMetaEntries)
            : versionStore.readClaimMetaEntries(input.binding.id),
        ]);
        if (claims.length > 0 || claimMetaEntries.length > 0) {
          const idx = buildExpiredClaimIndex(
            claims,
            input.nowMs ?? DateTime.toEpochMillis(DateTime.nowUnsafe()),
            claimMetaEntries,
            { includeNorms: false },
          );
          const expRes = filterExpiredClaimLinesWithIndex(exclRes.content, idx, {
            explicitClaimIdOnly: true,
          });
          filtered = expRes.content;
          expiredRemovedCount = expRes.removedCount;
        }
      }
    }
    const lossyPreview =
      redactedRes.redactedCount > 0 || exclRes.removedCount > 0 || expiredRemovedCount > 0;
    const exceedsChars =
      raw.length > PAVRA_IDENTITY_FILE_MAX_CHARS || filtered.length > PAVRA_IDENTITY_FILE_MAX_CHARS;
    const rawMemoryLinesExceeded =
      input.fileName === "MEMORY.md" &&
      raw.trimEnd().split(/\r\n?|\n/u).length > PAVRA_MEMORY_LINES;
    const truncated = oversized || exceedsChars || rawMemoryLinesExceeded;
    const readOnly = truncated || lossyPreview;
    let bounded = filtered;
    if (filtered.length > PAVRA_IDENTITY_FILE_MAX_CHARS) {
      let cut = PAVRA_IDENTITY_FILE_MAX_CHARS;
      if (cut > 0 && /[\uD800-\uDBFF]/u.test(filtered[cut - 1]!)) cut -= 1;
      bounded = filtered.slice(0, cut);
    }
    return {
      fileName: input.fileName,
      exists: true,
      content: bounded,
      revision,
      updatedAt,
      lineCount: countMemoryLines(bounded),
      charCount: bounded.length,
      ...(truncated ? { truncated: true } : {}),
      ...(readOnly ? { readOnly: true } : {}),
    };
  } catch (cause) {
    if (isMissingFileError(cause)) {
      return {
        fileName: input.fileName,
        exists: false,
        content: "",
        revision: EMPTY_REVISION,
        updatedAt: null,
        lineCount: 0,
        charCount: 0,
      };
    }
    throw cause;
  }
}

export async function listStandingIdentityFiles(input: {
  readonly stateDir: string;
  readonly binding: Binding;
  readonly exclusions?: ExclusionLookup;
  readonly claims?: readonly PavraMemoryClaim[];
  readonly claimMetaEntries?: readonly ClaimMetaEntry[];
  readonly nowMs?: number;
}): Promise<readonly PavraIdentityFileSummary[]> {
  const details = await Promise.all(
    ALL_IDENTITY_FILES.map((fileName) =>
      readStandingIdentityFile({
        stateDir: input.stateDir,
        binding: input.binding,
        fileName,
        ...(input.exclusions ? { exclusions: input.exclusions } : {}),
        ...(input.claims ? { claims: input.claims } : {}),
        ...(input.claimMetaEntries ? { claimMetaEntries: input.claimMetaEntries } : {}),
        ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
      }),
    ),
  );
  return details.map(({ fileName, exists, updatedAt, lineCount, charCount }) => ({
    fileName,
    exists,
    updatedAt,
    lineCount,
    charCount,
  }));
}

/**
 * Writes a non-MEMORY standing file (`SOUL.md`, `USER.md`, `IDENTITY.md`, `AGENTS.md`,
 * `PROACTIVE_PREFERENCES.md`, `HEARTBEAT.md`) with optimistic revision checking and secret redaction.
 * Note: `MEMORY.md` must ALWAYS go through `memoryVersionStore.commitMemoryWrite`.
 */
export async function saveStandingIdentityFile(input: {
  readonly stateDir: string;
  readonly binding: Binding;
  readonly fileName: Exclude<PavraIdentityFileName, "MEMORY.md">;
  readonly baseRevision: string;
  readonly content: string;
  readonly exclusions?: ExclusionLookup;
}): Promise<{ readonly file: PavraIdentityFileDetail; readonly conflict: boolean }> {
  const current = await readStandingIdentityFile({
    stateDir: input.stateDir,
    binding: input.binding,
    fileName: input.fileName,
    ...(input.exclusions ? { exclusions: input.exclusions } : {}),
  });
  if (input.baseRevision !== current.revision) {
    return { file: current, conflict: true };
  }
  if (current.truncated === true || current.readOnly === true) {
    throw new AssistantFileError({
      message:
        current.truncated === true
          ? `${input.fileName} exceeds the ${PAVRA_IDENTITY_FILE_MAX_CHARS}-character in-place edit limit and is read-only.`
          : `${input.fileName} contains hidden or redacted content and is read-only.`,
    });
  }
  const redacted = redactMemorySecrets(input.content).text;
  const filtered = input.exclusions
    ? filterExcludedMemoryLines(redacted, input.exclusions).content
    : redacted;
  if (filtered.length > PAVRA_IDENTITY_FILE_MAX_CHARS) {
    throw new AssistantFileError({
      message: `${input.fileName} exceeds ${PAVRA_IDENTITY_FILE_MAX_CHARS} characters.`,
    });
  }
  const homeDir = await ensureAssistantRootChain(input.stateDir, input.binding, true);
  const filePath = NodePath.join(homeDir, input.fileName);
  await replacePrivateFile(filePath, filtered, { syncDir: true });
  const saved = await readStandingIdentityFile({
    stateDir: input.stateDir,
    binding: input.binding,
    fileName: input.fileName,
    ...(input.exclusions ? { exclusions: input.exclusions } : {}),
  });
  return { file: saved, conflict: false };
}

/**
 * Appends a single attributed entry to Muse's daily raw memory log (`memory/YYYY-MM-DD.md`)
 * strictly scoped to main chat or side chat home, returning the exact 1-based sourcePath & sourceLine.
 * Uses a stable entry ID (and optional claimId) so deletions never shift tombstones onto later lines.
 */
/**
 * Case-collision-proof private daily memory directory for a side chat.
 * Uses SHA-256 of the exact `threadId` so legacy uppercase & lowercase UUID side chats NEVER
 * share daily logs even on case-insensitive macOS/Windows volumes, while keeping `sideChatHome`
 * 100% v2.16.0-compatible.
 */
export async function sideChatDailyMemoryDir(
  stateDir: string,
  binding: Pick<Binding, "id">,
  threadId: ThreadId,
  create: boolean,
): Promise<string> {
  const paths = memoryStatePaths(stateDir, binding.id);
  const sideRoot = NodePath.join(paths.dir, "side-daily");
  const threadDir = NodePath.join(sideRoot, sha256Hex(threadId).slice(0, 32));
  for (const dir of [paths.pavraRoot, paths.memoryStateRoot, paths.dir, sideRoot, threadDir]) {
    await ensureLocalDirectory(dir, create, { privateMode: true });
  }
  return threadDir;
}

export function formatDailyMemoryLine(input: {
  readonly threadId: ThreadId;
  readonly observedAt: string;
  readonly speaker: "user" | "observed";
  readonly kind: string;
  readonly text: string;
  readonly quote?: string;
  readonly handleKey: string;
  readonly claimId?: string;
  readonly entryId?: string;
}): { readonly line: string; readonly entryId: string; readonly sanitizedText: string } {
  const sanitizedText = redactMemorySecrets(input.text.replace(/\r?\n/gu, " ").trim()).text.slice(
    0,
    500,
  );
  const sanitizedQuote = input.quote
    ? redactMemorySecrets(input.quote.replace(/\r?\n/gu, " ").trim()).text.slice(0, 240)
    : "";
  const timeTag = input.observedAt.slice(11, 19) || "00:00:00";
  const entryId =
    input.entryId ??
    sha256Hex(`${input.threadId}|${input.handleKey}|${input.claimId ?? ""}|${sanitizedText}`).slice(
      0,
      16,
    );
  const metaTag = input.claimId
    ? `<!-- entry:${entryId} | claim:${input.claimId} | ${input.handleKey} -->`
    : `<!-- entry:${entryId} | ${input.handleKey} -->`;
  const line = sanitizedQuote
    ? `- [${timeTag}] (${input.speaker}/${input.kind}) ${sanitizedText}: "${sanitizedQuote}" ${metaTag}`
    : `- [${timeTag}] (${input.speaker}/${input.kind}) ${sanitizedText} ${metaTag}`;
  return { line, entryId, sanitizedText };
}

export function dailyLogFileName(observedAt: string): string {
  return `${localDateSlug(observedAt)}.md`;
}

export function dreamReflectionFileName(nowIso: string): string {
  return `${localDateSlug(nowIso)}.md`;
}

export async function appendDailyMemoryEntry(input: {
  readonly stateDir: string;
  readonly binding: Binding;
  readonly threadId: ThreadId;
  readonly observedAt: string;
  readonly speaker: "user" | "observed";
  readonly kind: string;
  readonly text: string;
  readonly quote?: string;
  readonly handleKey: string;
  readonly claimId?: string;
  readonly entryId?: string;
}): Promise<{
  readonly sourcePath: string;
  readonly sourceLine: number;
  readonly entryId: string;
}> {
  const isSide = isPavraSideChat(input.threadId) && input.threadId !== input.binding.threadId;
  const memoryDir = isSide
    ? await sideChatDailyMemoryDir(input.stateDir, input.binding, input.threadId, true)
    : await ensureSubdirChain(
        await ensureAssistantRootChain(input.stateDir, input.binding, true),
        ["memory"],
        true,
      );
  const dateSlug = localDateSlug(input.observedAt);
  const fileName = `${dateSlug}.md`;
  const filePath = NodePath.join(memoryDir, fileName);

  let existing = "";
  try {
    existing = await readPrivateFile(filePath, { maxBytes: MAX_DAILY_LOG_BYTES });
  } catch (cause) {
    if (!isMissingFileError(cause)) throw cause;
  }

  const { line, entryId, sanitizedText } = formatDailyMemoryLine(input);

  const existingLines = existing ? existing.trimEnd().split(/\r\n?|\n/u) : [`# ${dateSlug}`];
  // Idempotent deduplication across crash recovery and repeat runs.
  const existingIdx = existingLines.findIndex(
    (row) =>
      row.includes(`entry:${entryId}`) ||
      (input.claimId && row.includes(`claim:${input.claimId}`)) ||
      (row.includes(input.handleKey) && row.includes(sanitizedText.slice(0, 60))),
  );
  if (existingIdx >= 0) {
    return { sourcePath: `memory/${fileName}`, sourceLine: existingIdx + 1, entryId };
  }

  const header = existingLines[0] ?? `# ${dateSlug}`;
  const bodyLines = [...existingLines.slice(1), line];
  while (
    bodyLines.length > 1 &&
    Buffer.byteLength(`${header}\n${bodyLines.join("\n")}\n`, "utf8") > MAX_DAILY_LOG_BYTES
  ) {
    bodyLines.shift();
  }
  const finalLines = [header, ...bodyLines];
  const nextContent = finalLines.join("\n") + "\n";
  await replacePrivateFile(filePath, nextContent, { syncDir: true });
  return { sourcePath: `memory/${fileName}`, sourceLine: finalLines.length, entryId };
}

export interface DailyMemoryChunk {
  readonly fileName: string;
  readonly relativePath: string;
  readonly lineNumber: number;
  readonly entryId: string;
  readonly claimId?: string;
  readonly claimIds?: readonly string[];
  readonly sourceHandleKey?: string;
  readonly text: string;
  readonly observedAt: string;
}

export function parseDailyEntryMeta(rawLine: string): {
  readonly entryId?: string;
  readonly claimId?: string;
  readonly claimIds?: readonly string[];
  readonly handleKey?: string;
} {
  const match = /<!--\s*([^>]+?)\s*-->\s*$/u.exec(rawLine);
  if (!match) return {};
  const parts = match[1]!.split("|").map((p) => p.trim());
  let entryId: string | undefined;
  const claimIds: string[] = [];
  const seenClaimIdsLower = new Set<string>();
  let handleKey: string | undefined;
  for (const part of parts) {
    if (part.startsWith("entry:")) entryId = part.slice("entry:".length).trim();
    else if (/^claim:/iu.test(part)) {
      const cid = part.slice("claim:".length).trim();
      if (cid && !seenClaimIdsLower.has(cid.toLowerCase())) {
        seenClaimIdsLower.add(cid.toLowerCase());
        claimIds.push(cid);
      }
    } else if (part.length > 0 && !handleKey) handleKey = part;
  }
  return {
    ...(entryId ? { entryId } : {}),
    ...(claimIds.length > 0 ? { claimId: claimIds[0]!, claimIds } : {}),
    ...(handleKey ? { handleKey } : {}),
  };
}

export async function readDailyMemoryChunks(input: {
  readonly stateDir: string;
  readonly binding: Binding;
  readonly threadId: ThreadId;
  readonly exclusions: ExclusionLookup;
  readonly inactiveClaimIds?: ReadonlySet<string>;
  readonly maxFiles?: number;
}): Promise<readonly DailyMemoryChunk[]> {
  const isSide = isPavraSideChat(input.threadId) && input.threadId !== input.binding.threadId;
  let memoryDir: string;
  try {
    memoryDir = isSide
      ? await sideChatDailyMemoryDir(input.stateDir, input.binding, input.threadId, false)
      : NodePath.join(
          await ensureAssistantRootChain(input.stateDir, input.binding, false),
          "memory",
        );
  } catch (cause) {
    if (isMissingFileError(cause)) return [];
    throw cause;
  }
  let entries: NodeFS.Dirent<string>[];
  try {
    await ensureLocalDirectory(memoryDir, false);
    entries = await NodeFSP.readdir(memoryDir, { withFileTypes: true, encoding: "utf8" });
  } catch (cause) {
    if (isMissingFileError(cause)) return [];
    throw cause;
  }

  const files = entries
    .filter((entry) => entry.isFile() && DAILY_LOG_FILE_RE.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => b.localeCompare(a))
    .slice(0, input.maxFiles ?? 180);

  const inactiveClaimIdsLower =
    input.inactiveClaimIds && input.inactiveClaimIds.size > 0
      ? new Set(Array.from(input.inactiveClaimIds, (id) => id.toLowerCase()))
      : null;

  const chunks: DailyMemoryChunk[] = [];
  for (const fileName of files) {
    const filePath = NodePath.join(memoryDir, fileName);
    try {
      const raw = await readPrivateFile(filePath, { maxBytes: MAX_DAILY_LOG_BYTES });
      const stat = await NodeFSP.lstat(filePath);
      const fallbackDate = `${fileName.slice(0, 10)}T12:00:00.000Z`;
      const rawLines = raw.split(/\r\n?|\n/u);
      const redactedLines = redactMemorySecretsPreservingLines(raw).text.split(/\r\n?|\n/u);
      for (let i = 0; i < rawLines.length; i += 1) {
        const rawLine = rawLines[i]!.trim();
        const line = (redactedLines[i] ?? "").trim();
        if (!rawLine || !line || line.startsWith("# ")) continue;
        const meta = parseDailyEntryMeta(rawLine);
        const lineClaimIds: string[] = [];
        const seenLineClaimIdsLower = new Set<string>();
        const pushLineClaimId = (cid: string) => {
          const lower = cid.toLowerCase();
          if (cid && !seenLineClaimIdsLower.has(lower)) {
            seenLineClaimIdsLower.add(lower);
            lineClaimIds.push(cid);
          }
        };
        for (const cid of meta.claimIds ?? (meta.claimId ? [meta.claimId] : [])) {
          pushLineClaimId(cid);
        }
        if (/claim:[0-9a-f-]{36}/iu.test(rawLine)) {
          for (const match of rawLine.matchAll(/\bclaim:([0-9a-f-]{36})\b/giu)) {
            pushLineClaimId(match[1]!);
          }
        }
        if (
          inactiveClaimIdsLower &&
          lineClaimIds.some((cid) => inactiveClaimIdsLower.has(cid.toLowerCase()))
        ) {
          continue;
        }
        const rawCleaned = rawLine.replace(/\s*<!--[^>]*-->\s*$/u, "").trim();
        const cleaned = line.replace(/\s*<!--[^>]*-->\s*$/u, "").trim();
        if (!cleaned) continue;
        const entryId = meta.entryId ?? sha256Hex(`${fileName}|${rawCleaned}`).slice(0, 16);
        if (
          filterExcludedMemoryLines(rawLine, input.exclusions).removedCount > 0 ||
          filterExcludedMemoryLines(rawCleaned, input.exclusions).removedCount > 0 ||
          filterExcludedMemoryLines(cleaned, input.exclusions).removedCount > 0
        ) {
          continue;
        }
        const timeMatch = /^-\s*\[(\d{2}:\d{2}:\d{2})\]/u.exec(cleaned);
        const observedAt = timeMatch
          ? `${fileName.slice(0, 10)}T${timeMatch[1]}.000Z`
          : Number.isFinite(stat.mtimeMs)
            ? stat.mtime.toISOString()
            : fallbackDate;
        chunks.push({
          fileName,
          relativePath: `memory/${fileName}`,
          lineNumber: i + 1,
          entryId,
          ...(lineClaimIds.length > 0 ? { claimId: lineClaimIds[0]!, claimIds: lineClaimIds } : {}),
          ...(meta.handleKey ? { sourceHandleKey: meta.handleKey } : {}),
          text: cleaned,
          observedAt,
        });
      }
    } catch {
      // Ignore symlinks or oversized files safely.
    }
  }
  return chunks;
}

/**
 * Safely deletes a retired side chat's daily memory directory (`<sideChatHome>/memory`).
 * Ignores missing directory (ENOENT); propagates real filesystem errors so cleanup recovery retries.
 */
export async function removeSideChatMemoryDir(
  stateDir: string,
  binding: Binding,
  threadId: ThreadId,
): Promise<void> {
  await withBindingMemoryLock(stateDir, binding.id, async () => {
    let memoryDir: string;
    try {
      memoryDir = await sideChatDailyMemoryDir(stateDir, binding, threadId, false);
    } catch (cause) {
      if (isMissingFileError(cause)) return;
      throw cause;
    }
    try {
      const stat = await NodeFSP.lstat(memoryDir);
      if (stat.isSymbolicLink()) {
        await NodeFSP.unlink(memoryDir);
        return;
      }
      if (stat.isDirectory()) {
        await NodeFSP.rm(memoryDir, { recursive: true, force: true });
      }
    } catch (cause) {
      if (isMissingFileError(cause)) return;
      throw cause;
    }
  });
}

/**
 * Rebuilds `dreams/alignment/derived/ALIGNMENT_SYNTHESIS.md` from ALL effective durable lines
 * (or removes it when none remain so forgotten/expired facts never linger in derived synthesis).
 */
export async function rebuildAlignmentSynthesis(input: {
  readonly stateDir: string;
  readonly binding: Binding;
  readonly nowIso: string;
  readonly synthesisLines: readonly string[];
}): Promise<void> {
  const homeDir = await ensureAssistantRootChain(input.stateDir, input.binding, true);
  const dateSlug = localDateSlug(input.nowIso);
  const safeLines = input.synthesisLines
    .map((line) => redactMemorySecrets(line.trim()).text)
    .filter(Boolean)
    .slice(0, 24);
  if (safeLines.length === 0) {
    try {
      const derivedDir = await ensureSubdirChain(
        homeDir,
        ["dreams", "alignment", "derived"],
        false,
      );
      await NodeFSP.rm(NodePath.join(derivedDir, "ALIGNMENT_SYNTHESIS.md"), { force: true });
    } catch (cause) {
      if (!isMissingFileError(cause)) throw cause;
    }
    return;
  }
  const derivedDir = await ensureSubdirChain(homeDir, ["dreams", "alignment", "derived"], true);
  const synthesisPath = NodePath.join(derivedDir, "ALIGNMENT_SYNTHESIS.md");
  const content =
    [
      `# Alignment Synthesis (${dateSlug})`,
      ...safeLines.map((l) => (l.startsWith("- ") ? l : `- ${l}`)),
    ].join("\n") + "\n";
  await replacePrivateFile(synthesisPath, content.slice(0, 4_000), { syncDir: true });
}

/**
 * Writes nightly Dreaming reflection (`dreams/YYYY-MM-DD.md`) and updates compact
 * `dreams/alignment/derived/ALIGNMENT_SYNTHESIS.md` (Muse 04 §1.1 & §1.5).
 */
export async function writeDreamReflectionFiles(input: {
  readonly stateDir: string;
  readonly binding: Binding;
  readonly nowIso: string;
  readonly reflectionLines: readonly string[];
  readonly synthesisLines: readonly string[];
}): Promise<void> {
  if (input.reflectionLines.length === 0 && input.synthesisLines.length === 0) return;
  const homeDir = await ensureAssistantRootChain(input.stateDir, input.binding, true);
  const dateSlug = localDateSlug(input.nowIso);

  if (input.reflectionLines.length > 0) {
    const dreamsDir = await ensureSubdirChain(homeDir, ["dreams"], true);
    const reflectionPath = NodePath.join(dreamsDir, `${dateSlug}.md`);
    let existing = "";
    try {
      existing = await readPrivateFile(reflectionPath, {
        maxBytes: MAX_DREAM_REFLECTION_RECOVERY_READ_BYTES,
      });
    } catch (cause) {
      if (!isMissingFileError(cause)) {
        // Recover cleanly from any previously oversized reflection file instead of wedging Dreaming tx recovery.
        const msg = cause instanceof Error ? cause.message : "";
        if (!msg.includes("size limit")) throw cause;
      }
    }
    const rawBaseLines = existing
      ? existing.trimEnd().split(/\r\n?|\n/u)
      : [`# Dreaming ${dateSlug}`];
    const rawHeading = rawBaseLines[0]?.startsWith("# ")
      ? rawBaseLines[0]!
      : `# Dreaming ${dateSlug}`;
    const heading =
      Buffer.byteLength(rawHeading, "utf8") <= 256
        ? rawHeading
        : truncateUtf8(rawHeading, 256).trimEnd() || `# Dreaming ${dateSlug}`;
    const existingBody = rawBaseLines[0]?.startsWith("# ") ? rawBaseLines.slice(1) : rawBaseLines;
    const seen = new Set(existingBody);
    const additions = input.reflectionLines
      .map((line) => redactMemorySecrets(line.trim()).text)
      .filter((line) => line.length > 0 && !seen.has(line));
    if (
      additions.length > 0 ||
      heading !== rawHeading ||
      Buffer.byteLength(existing, "utf8") > MAX_DREAM_REFLECTION_BYTES
    ) {
      const mergedBody = [...existingBody, ...additions].slice(-120);
      // Enforce strict UTF-8 byte bound (<= 48 KiB, well under 64 KiB read limit) so large CJK
      // reflections never wedge transaction recovery!
      const headingBytes = Buffer.byteLength(heading + "\n", "utf8");
      const keptFromNewest: string[] = [];
      let usedBytes = headingBytes;
      for (let idx = mergedBody.length - 1; idx >= 0; idx -= 1) {
        const line = mergedBody[idx]!;
        const lineBytes = Buffer.byteLength(line + "\n", "utf8");
        if (usedBytes + lineBytes > MAX_DREAM_REFLECTION_BYTES) break;
        keptFromNewest.push(line);
        usedBytes += lineBytes;
      }
      keptFromNewest.reverse();
      const merged = [heading, ...keptFromNewest].join("\n") + "\n";
      await replacePrivateFile(reflectionPath, merged, { syncDir: true });
    }
  }

  if (input.synthesisLines.length > 0) {
    const derivedDir = await ensureSubdirChain(homeDir, ["dreams", "alignment", "derived"], true);
    const synthesisPath = NodePath.join(derivedDir, "ALIGNMENT_SYNTHESIS.md");
    const safeLines = input.synthesisLines
      .map((line) => redactMemorySecrets(line.trim()).text)
      .filter(Boolean)
      .slice(0, 24);
    if (safeLines.length > 0) {
      const content =
        [
          `# Alignment Synthesis (${dateSlug})`,
          ...safeLines.map((l) => (l.startsWith("- ") ? l : `- ${l}`)),
        ].join("\n") + "\n";
      await replacePrivateFile(synthesisPath, content.slice(0, 4_000), { syncDir: true });
    }
  }
}

export async function readAlignmentSynthesis(input: {
  readonly stateDir: string;
  readonly binding: Binding;
  readonly exclusions?: ExclusionLookup;
}): Promise<string> {
  try {
    const homeDir = await ensureAssistantRootChain(input.stateDir, input.binding, false);
    const derivedDir = await ensureSubdirChain(homeDir, ["dreams", "alignment", "derived"], false);
    const raw = await readPrivateFile(NodePath.join(derivedDir, "ALIGNMENT_SYNTHESIS.md"), {
      maxBytes: 16 * 1024,
    });
    const redacted = redactMemorySecrets(raw).text;
    const cleaned = input.exclusions
      ? filterExcludedMemoryLines(redacted, input.exclusions).content
      : redacted;
    return cleaned.trim().slice(0, 2_400);
  } catch (cause) {
    if (isMissingFileError(cause)) return "";
    throw cause;
  }
}

export async function readRelationshipIndexHead(input: {
  readonly stateDir: string;
  readonly binding: Binding;
  readonly exclusions?: ExclusionLookup;
  readonly expiredIndex?: ExpiredClaimIndex;
  readonly failClosedExplicitClaims?: boolean;
}): Promise<string> {
  let homeDir: string;
  try {
    homeDir = await ensureAssistantRootChain(input.stateDir, input.binding, false);
  } catch (cause) {
    if (isMissingFileError(cause)) return "";
    throw cause;
  }
  const candidateRelPaths = [
    ["people.md"],
    ["relationships.md"],
    ["notes", "people.md"],
    ["notes", "groups.md"],
    ["notes", "relationships.md"],
    ["memory", "people", "INDEX.md"],
    ["memory", "groups", "INDEX.md"],
  ] as const;
  const sections: string[] = [];
  const seenLabels = new Set<string>();
  let totalChars = 0;
  const MAX_CHARS = 1_500;

  const appendFile = async (label: string, relParts: readonly string[]) => {
    if (totalChars >= MAX_CHARS || seenLabels.has(label)) return;
    try {
      const parentParts = relParts.slice(0, -1);
      const parentDir =
        parentParts.length > 0 ? await ensureSubdirChain(homeDir, parentParts, false) : homeDir;
      const fullPath = NodePath.join(parentDir, relParts[relParts.length - 1]!);
      const raw = await readPrivateFile(fullPath, { maxBytes: 32 * 1024 });
      const exclFiltered = input.exclusions
        ? filterExcludedMemoryLines(raw, input.exclusions).content
        : raw;
      let filtered = exclFiltered;
      if (/\bclaim:[0-9a-f-]{36}\b/iu.test(exclFiltered)) {
        if (input.failClosedExplicitClaims) {
          filtered = exclFiltered
            .split(/\r\n?|\n/u)
            .filter((line) => !/\bclaim:[0-9a-f-]{36}\b/iu.test(line))
            .join("\n");
        } else if (input.expiredIndex) {
          filtered = filterExpiredClaimLinesWithIndex(exclFiltered, input.expiredIndex, {
            explicitClaimIdOnly: true,
          }).content;
        }
      }
      const redacted = redactMemorySecrets(filtered).text.trim();
      if (!redacted) return;
      const remaining = MAX_CHARS - totalChars;
      const snippet = redacted.slice(0, Math.min(600, remaining)).trim();
      if (!snippet) return;
      seenLabels.add(label);
      const block = `## ${label}\n${snippet}`;
      sections.push(block);
      totalChars += block.length + 2;
    } catch {
      // Ignore missing or unreadable relationship files safely.
    }
  };

  for (const rel of candidateRelPaths) {
    await appendFile(rel.join("/"), rel);
  }
  for (const base of ["memory", "notes"] as const) {
    for (const sub of ["people", "groups"] as const) {
      if (totalChars >= MAX_CHARS) break;
      try {
        const subDir = await ensureSubdirChain(homeDir, [base, sub], false);
        const dirents = await NodeFSP.readdir(subDir, { withFileTypes: true, encoding: "utf8" });
        for (const entry of dirents.slice(0, 8)) {
          if (!entry.isFile() || entry.isSymbolicLink() || !isSafeTextNoteFilename(entry.name)) {
            continue;
          }
          await appendFile(`${base}/${sub}/${entry.name}`, [base, sub, entry.name]);
        }
      } catch {
        // Ignore missing relationship subdirectories.
      }
    }
  }
  return sections.join("\n\n").slice(0, MAX_CHARS).trim();
}

/**
 * Validates and normalizes a relative path strictly inside `<assistantHome>/`.
 * Rejects absolute paths BEFORE normalization, path traversal, NUL bytes, hidden dotfiles,
 * and unsafe segments.
 */
function normalizeAssistantLibraryPath(rawPath: string): readonly string[] {
  const raw = rawPath.trim();
  if (!raw) return [];
  if (
    raw.startsWith("/") ||
    raw.startsWith("\\") ||
    NodePath.isAbsolute(raw) ||
    /^[a-zA-Z]:/u.test(raw) ||
    raw.includes("\u0000") ||
    raw.includes("\\")
  ) {
    throw new AssistantFileError({ message: "Invalid library file path." });
  }
  const trimmed = raw.replace(/\/+$/u, "");
  if (!trimmed) return [];
  if (trimmed.length > MAX_LIBRARY_PATH_CHARS) {
    throw new AssistantFileError({ message: "Library file path exceeds maximum length." });
  }
  const parts = trimmed.split("/");
  if (parts.length > 6) {
    throw new AssistantFileError({ message: "Library directory depth limit exceeded." });
  }
  for (const part of parts) {
    if (
      !part ||
      part === "." ||
      part === ".." ||
      part.startsWith(".") ||
      !SAFE_SEGMENT_RE.test(part)
    ) {
      throw new AssistantFileError({ message: "Invalid library file or folder name." });
    }
  }
  return parts;
}

const STANDING_RESERVED_LOWER = new Set<string>([
  "memory.md",
  "soul.md",
  "user.md",
  "identity.md",
  "agents.md",
  "proactive_preferences.md",
  "heartbeat.md",
]);

/**
 * Case-folded reservation check protecting standing identity files on case-insensitive
 * filesystems (macOS APFS/HFS+, Windows) — blocks both exact root names AND prefixes.
 */
function isReservedStandingLibraryPath(parts: readonly string[]): boolean {
  if (parts.length === 0) return false;
  return STANDING_RESERVED_LOWER.has(parts[0]!.toLowerCase());
}

const KNOWN_BINARY_EXTENSIONS = new Set<string>([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "ico",
  "heic",
  "heif",
  "avif",
  "tiff",
  "tif",
  "pdf",
  "zip",
  "gz",
  "tgz",
  "tar",
  "7z",
  "rar",
  "xz",
  "bz2",
  "mp3",
  "wav",
  "m4a",
  "ogg",
  "opus",
  "flac",
  "aac",
  "mp4",
  "mov",
  "webm",
  "avi",
  "mkv",
  "wasm",
  "exe",
  "dll",
  "so",
  "dylib",
  "bin",
  "apk",
  "ipa",
  "dmg",
  "sqlite",
  "sqlite3",
  "db",
  "ttf",
  "otf",
  "woff",
  "woff2",
  "doc",
  "docx",
  "xls",
  "xlsx",
  "ppt",
  "pptx",
]);

function isBinaryLibraryExtension(name: string): boolean {
  const ext = NodePath.extname(name).slice(1).toLowerCase();
  return ext.length > 0 && KNOWN_BINARY_EXTENSIONS.has(ext);
}

function isLikelyBinaryBuffer(buf: Buffer): boolean {
  if (buf.includes(0)) return true;
  try {
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
    return false;
  } catch {
    return true;
  }
}

async function readPrivateFileBuffer(path: string, maxBytes: number): Promise<Buffer> {
  const file = await NodeFSP.open(
    path,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes) {
      throw new AssistantFileError({
        message: "The assistant file must be a small, private file within its home.",
      });
    }
    return await file.readFile();
  } finally {
    await file.close();
  }
}

function sha256BufferHex(buf: Buffer): string {
  return NodeCrypto.createHash("sha256").update(buf).digest("hex");
}

function isReservedMemoryFile(parts: readonly string[]): boolean {
  return parts.length > 0 && parts[0]!.toLowerCase() === "memory.md";
}

function isClaimBackedSystemLibraryPath(parts: readonly string[]): boolean {
  const lowerRel = parts.join("/").toLowerCase();
  if (lowerRel === "memory.md") return true;
  if (lowerRel === "dreams/alignment/derived/alignment_synthesis.md") return true;
  // Cover actual Dreaming reflection paths (`dreams/YYYY-MM-DD.md`), legacy/nested
  // `dreams/reflections/*.md`, and case variants on APFS (`.MD`).
  if (
    parts.length >= 2 &&
    parts[0]!.toLowerCase() === "dreams" &&
    parts[parts.length - 1]!.toLowerCase().endsWith(".md")
  ) {
    return true;
  }
  return (
    parts.length === 2 &&
    parts[0]!.toLowerCase() === "memory" &&
    /^\d{4}-\d{2}-\d{2}\.md$/iu.test(parts[1]!)
  );
}

function isProtectedSystemLibraryFolder(parts: readonly string[]): boolean {
  if (parts.length === 0) return false;
  const first = parts[0]!.toLowerCase();
  if (parts.length === 1 && (first === "memory" || first === "dreams")) return true;
  const lowerRel = parts.join("/").toLowerCase();
  return (
    lowerRel === "dreams/alignment" ||
    lowerRel === "dreams/alignment/derived" ||
    lowerRel === "dreams/reflections"
  );
}

export async function listAssistantLibraryFiles(input: {
  readonly stateDir: string;
  readonly binding: Binding;
  readonly subpath?: string;
  readonly query?: string;
  readonly limit?: number;
}): Promise<{
  readonly dir: string;
  readonly entries: readonly PavraLibraryFileEntry[];
  readonly total: number;
  readonly truncated: boolean;
}> {
  const homeDir = await ensureAssistantRootChain(input.stateDir, input.binding, true);
  const parts = input.subpath?.trim() ? normalizeAssistantLibraryPath(input.subpath) : [];
  const targetDir = parts.length > 0 ? await ensureSubdirChain(homeDir, parts, false) : homeDir;
  const maxEntries = Math.max(1, Math.min(200, input.limit ?? 100));
  const normalizedQuery = input.query?.trim().toLowerCase() ?? "";

  const collected: PavraLibraryFileEntry[] = [];
  let total = 0;

  const visit = async (dirPath: string, relPrefix: string, recursive: boolean, depth: number) => {
    if (depth > 5) return;
    let dirents: NodeFS.Dirent<string>[];
    try {
      dirents = await NodeFSP.readdir(dirPath, { withFileTypes: true, encoding: "utf8" });
    } catch (cause) {
      if (isMissingFileError(cause)) return;
      throw cause;
    }
    for (const dirent of dirents) {
      if (dirent.name.startsWith(".") || dirent.isSymbolicLink()) continue;
      if (!SAFE_SEGMENT_RE.test(dirent.name)) continue;
      const rel = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      const full = NodePath.join(dirPath, dirent.name);
      let stat: Awaited<ReturnType<typeof NodeFSP.lstat>>;
      try {
        stat = await NodeFSP.lstat(full);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      const isDir = stat.isDirectory();
      const isFile = stat.isFile();
      if (!isDir && !isFile) continue;

      if (rel.length > MAX_LIBRARY_PATH_CHARS || rel.split("/").length > 6) continue;
      const matches = !normalizedQuery || rel.toLowerCase().includes(normalizedQuery);
      if (matches) {
        total += 1;
        if (collected.length < MAX_LIBRARY_WALK_ENTRIES) {
          const ext = isFile ? NodePath.extname(dirent.name).slice(1).toLowerCase() : "";
          collected.push({
            path: rel,
            name: dirent.name,
            kind: isDir ? "directory" : "file",
            sizeBytes: isFile ? Math.max(0, stat.size) : 0,
            updatedAt: stat.mtime.toISOString(),
            ...(ext ? { extension: ext.slice(0, 32) } : {}),
            // List-level readOnly governs file management (Rename/Delete) and protects reserved
            // standing identity files, system memory/dream logs, and system memory/dream folders;
            // user notes (including memory/packing-list.md) and binary files stay manageable.
            ...(isReservedStandingLibraryPath(rel.split("/")) ||
            isClaimBackedSystemLibraryPath(rel.split("/")) ||
            isProtectedSystemLibraryFolder(rel.split("/"))
              ? { readOnly: true }
              : {}),
          });
        }
      }
      if (recursive && isDir) {
        await visit(full, rel, true, depth + 1);
      }
    }
  };

  await visit(targetDir, parts.join("/"), normalizedQuery.length > 0, parts.length);

  // Directories first, then most recently modified files.
  collected.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
    return Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || a.name.localeCompare(b.name);
  });

  const sliced = collected.slice(0, maxEntries);
  return {
    dir: parts.join("/"),
    entries: sliced,
    total,
    truncated: total > sliced.length,
  };
}

export async function readAssistantLibraryFile(input: {
  readonly stateDir: string;
  readonly binding: Binding;
  readonly path: string;
  readonly exclusions: ExclusionLookup;
  readonly nowMs?: number;
}): Promise<{
  readonly path: string;
  readonly content: string;
  readonly revision: string;
  readonly sizeBytes: number;
  readonly updatedAt: string;
  readonly truncated: boolean;
  readonly readOnly?: boolean;
  readonly binary?: boolean;
}> {
  const parts = normalizeAssistantLibraryPath(input.path);
  if (parts.length === 0) {
    throw new AssistantFileError({ message: "Select a file to read." });
  }
  const homeDir = await ensureAssistantRootChain(input.stateDir, input.binding, false);
  const parentDir =
    parts.length > 1 ? await ensureSubdirChain(homeDir, parts.slice(0, -1), false) : homeDir;
  const fileName = parts[parts.length - 1]!;
  const filePath = NodePath.join(parentDir, fileName);
  const stat = await NodeFSP.lstat(filePath);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new AssistantFileError({ message: "That item cannot be opened as a file." });
  }
  const rawBuf = await readPrivateFileBuffer(filePath, MAX_LIBRARY_FILE_BYTES * 2);
  const revision = sha256BufferHex(rawBuf);
  const isBinary = isBinaryLibraryExtension(fileName) || isLikelyBinaryBuffer(rawBuf);
  if (isBinary) {
    return {
      path: parts.join("/"),
      content: "",
      revision,
      sizeBytes: Math.max(0, stat.size),
      updatedAt: stat.mtime.toISOString(),
      truncated: false,
      readOnly: true,
      binary: true,
    };
  }
  const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(rawBuf);
  const redactedRes = redactMemorySecretsPreservingLines(raw);
  const exclRes = filterExcludedMemoryLines(redactedRes.text, input.exclusions);
  let filtered = exclRes.content;
  let expiredRemovedCount = 0;
  const isClaimBackedMemoryPath = isClaimBackedSystemLibraryPath(parts);
  const hasExplicitClaimRefs = /\bclaim:[0-9a-f-]{36}\b/iu.test(filtered);
  if (isClaimBackedMemoryPath || hasExplicitClaimRefs) {
    const versionStore = memoryVersionStore(input.stateDir);
    const [claimsStore, claimMetaEntries] = await Promise.all([
      versionStore.readClaims(input.binding.id),
      versionStore.readClaimMetaEntries(input.binding.id),
    ]);
    if (claimsStore.claims.length > 0 || claimMetaEntries.length > 0) {
      const effectiveNowMs = input.nowMs ?? DateTime.toEpochMillis(DateTime.nowUnsafe());
      if (isClaimBackedMemoryPath) {
        const idx = buildExpiredClaimIndex(claimsStore.claims, effectiveNowMs, claimMetaEntries);
        const expRes = filterExpiredClaimLinesWithIndex(filtered, idx);
        filtered = expRes.content;
        expiredRemovedCount = expRes.removedCount;
      } else {
        // For copied/custom notes outside system paths, filter ONLY lines carrying explicit
        // `claim:<uuid>` references (whether wrapped in HTML comments or bare) so plain user
        // notes like packing lists stay untouched.
        const idx = buildExpiredClaimIndex(claimsStore.claims, effectiveNowMs, claimMetaEntries, {
          includeNorms: false,
        });
        const expRes = filterExpiredClaimLinesWithIndex(filtered, idx, {
          explicitClaimIdOnly: true,
        });
        filtered = expRes.content;
        expiredRemovedCount = expRes.removedCount;
      }
    }
  }
  const lossyPreview =
    redactedRes.redactedCount > 0 || exclRes.removedCount > 0 || expiredRemovedCount > 0;
  const truncated =
    Buffer.byteLength(raw, "utf8") > MAX_LIBRARY_FILE_BYTES ||
    Buffer.byteLength(filtered, "utf8") > MAX_LIBRARY_FILE_BYTES;
  let content = filtered;
  if (Buffer.byteLength(filtered, "utf8") > MAX_LIBRARY_FILE_BYTES) {
    // Slice strictly on UTF-8 byte boundary (matching writeAssistantLibraryFile) without
    // splitting multi-byte code points or UTF-16 surrogate pairs.
    let lo = 0;
    let hi = Math.min(filtered.length, MAX_LIBRARY_FILE_BYTES);
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (Buffer.byteLength(filtered.slice(0, mid), "utf8") <= MAX_LIBRARY_FILE_BYTES) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    if (lo > 0 && /[\uD800-\uDBFF]/u.test(filtered[lo - 1]!)) lo -= 1;
    content = filtered.slice(0, lo);
  }
  return {
    path: parts.join("/"),
    content,
    revision,
    sizeBytes: Math.max(0, stat.size),
    updatedAt: stat.mtime.toISOString(),
    truncated,
    binary: false,
    ...(isReservedStandingLibraryPath(parts) || isClaimBackedMemoryPath || lossyPreview
      ? { readOnly: true }
      : {}),
  };
}

export async function writeAssistantLibraryFile(input: {
  readonly stateDir: string;
  readonly binding: Binding;
  readonly path: string;
  readonly baseRevision?: string;
  readonly createOnly?: boolean;
  readonly content: string;
  readonly exclusions: ExclusionLookup;
  readonly nowMs?: number;
}): Promise<{ readonly path: string; readonly revision: string; readonly conflict: boolean }> {
  const parts = normalizeAssistantLibraryPath(input.path);
  if (parts.length === 0) {
    throw new AssistantFileError({ message: "Provide a valid file path." });
  }
  const normalizedPath = parts.join("/");
  if (isReservedStandingLibraryPath(parts)) {
    throw new AssistantFileError({
      message: isReservedMemoryFile(parts)
        ? "MEMORY.md must be saved via the versioned memory editor."
        : "System identity files must be saved via the Identity editor.",
    });
  }
  if (isClaimBackedSystemLibraryPath(parts)) {
    throw new AssistantFileError({
      message: "System memory logs are read-only in Library.",
    });
  }
  const fileName = parts[parts.length - 1]!;
  if (isBinaryLibraryExtension(fileName)) {
    throw new AssistantFileError({
      message: "Binary files cannot be edited as text.",
    });
  }
  const homeDir = await ensureAssistantRootChain(input.stateDir, input.binding, true);
  const parentDir =
    parts.length > 1 ? await ensureSubdirChain(homeDir, parts.slice(0, -1), true) : homeDir;
  const filePath = NodePath.join(parentDir, fileName);
  // Protect existing binary files and files whose preview is lossy (redacted/excluded/oversized)
  // from accidental overwrites via Library editing. Fail closed if claim metadata is unreadable!
  let existingBuf: Buffer | null = null;
  try {
    existingBuf = await readPrivateFileBuffer(filePath, MAX_LIBRARY_FILE_BYTES * 2);
  } catch (cause) {
    if (isMissingFileError(cause)) {
      existingBuf = null;
    } else if (input.createOnly === true) {
      existingBuf = null;
    } else {
      throw cause;
    }
  }
  if (existingBuf !== null) {
    if (isLikelyBinaryBuffer(existingBuf)) {
      throw new AssistantFileError({
        message: "Binary files cannot be edited as text.",
      });
    }
    if (!input.createOnly) {
      let existingRaw: string;
      try {
        existingRaw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
          existingBuf,
        );
      } catch {
        throw new AssistantFileError({
          message: "Binary files cannot be edited as text.",
        });
      }
      if (Buffer.byteLength(existingRaw, "utf8") > MAX_LIBRARY_FILE_BYTES) {
        throw new AssistantFileError({
          message: "Oversized files cannot be edited in Library.",
        });
      }
      const existingRedacted = redactMemorySecretsPreservingLines(existingRaw);
      const existingExcl = filterExcludedMemoryLines(existingRedacted.text, input.exclusions);
      let existingExpiredRemoved = 0;
      if (/\bclaim:[0-9a-f-]{36}\b/iu.test(existingExcl.content)) {
        const versionStore = memoryVersionStore(input.stateDir);
        const [claimsStore, claimMetaEntries] = await Promise.all([
          versionStore.readClaims(input.binding.id),
          versionStore.readClaimMetaEntries(input.binding.id),
        ]);
        if (claimsStore.claims.length > 0 || claimMetaEntries.length > 0) {
          const nowMs = input.nowMs ?? DateTime.toEpochMillis(DateTime.nowUnsafe());
          const idx = buildExpiredClaimIndex(claimsStore.claims, nowMs, claimMetaEntries, {
            includeNorms: false,
          });
          existingExpiredRemoved = filterExpiredClaimLinesWithIndex(existingExcl.content, idx, {
            explicitClaimIdOnly: true,
          }).removedCount;
        }
      }
      if (
        existingRedacted.redactedCount > 0 ||
        existingExcl.removedCount > 0 ||
        existingExpiredRemoved > 0
      ) {
        throw new AssistantFileError({
          message: "Files with filtered or redacted content are read-only in Library.",
        });
      }
    }
  }
  const redacted = redactMemorySecrets(input.content).text;
  const cleaned = input.exclusions
    ? filterExcludedMemoryLines(redacted, input.exclusions).content
    : redacted;
  if (Buffer.byteLength(cleaned, "utf8") > MAX_LIBRARY_FILE_BYTES) {
    throw new AssistantFileError({ message: "File exceeds maximum size limit." });
  }
  if (input.createOnly === true) {
    try {
      await NodeFSP.writeFile(filePath, cleaned, { mode: 0o600, flag: "wx", flush: true });
      return { path: normalizedPath, revision: sha256Hex(cleaned), conflict: false };
    } catch (cause) {
      if (cause instanceof Error && "code" in cause && cause.code === "EEXIST") {
        let existingRev = EMPTY_REVISION;
        try {
          const existing = await readPrivateFile(filePath, {
            maxBytes: MAX_LIBRARY_FILE_BYTES * 2,
          });
          existingRev = sha256Hex(existing);
        } catch {
          // Existing destination may be a directory or oversized file; still report conflict.
        }
        return { path: normalizedPath, revision: existingRev, conflict: true };
      }
      throw cause;
    }
  }
  let currentRev = EMPTY_REVISION;
  try {
    const existing = await readPrivateFile(filePath, { maxBytes: MAX_LIBRARY_FILE_BYTES * 2 });
    currentRev = sha256Hex(existing);
  } catch (cause) {
    if (!isMissingFileError(cause)) throw cause;
  }
  if (input.baseRevision !== undefined && input.baseRevision !== currentRev) {
    return { path: normalizedPath, revision: currentRev, conflict: true };
  }
  await replacePrivateFile(filePath, cleaned, { syncDir: true });
  return { path: normalizedPath, revision: sha256Hex(cleaned), conflict: false };
}

export async function mkdirAssistantLibrary(input: {
  readonly stateDir: string;
  readonly binding: Binding;
  readonly path: string;
}): Promise<string> {
  const parts = normalizeAssistantLibraryPath(input.path);
  if (parts.length === 0) {
    throw new AssistantFileError({ message: "Provide a folder name." });
  }
  if (isReservedStandingLibraryPath(parts)) {
    throw new AssistantFileError({ message: "System identity file names are reserved." });
  }
  const homeDir = await ensureAssistantRootChain(input.stateDir, input.binding, true);
  await ensureSubdirChain(homeDir, parts, true);
  return parts.join("/");
}

export async function renameAssistantLibraryFile(input: {
  readonly stateDir: string;
  readonly binding: Binding;
  readonly fromPath: string;
  readonly toPath: string;
}): Promise<{ readonly fromPath: string; readonly toPath: string }> {
  const fromParts = normalizeAssistantLibraryPath(input.fromPath);
  const toParts = normalizeAssistantLibraryPath(input.toPath);
  if (fromParts.length === 0 || toParts.length === 0) {
    throw new AssistantFileError({ message: "Provide valid source and destination paths." });
  }
  const fromRel = fromParts.join("/");
  const toRel = toParts.join("/");
  if (fromRel === toRel || toRel.toLowerCase().startsWith(`${fromRel.toLowerCase()}/`)) {
    throw new AssistantFileError({ message: "Choose a different destination path." });
  }
  if (
    isReservedStandingLibraryPath(fromParts) ||
    isReservedStandingLibraryPath(toParts) ||
    isClaimBackedSystemLibraryPath(fromParts) ||
    isClaimBackedSystemLibraryPath(toParts) ||
    isProtectedSystemLibraryFolder(fromParts) ||
    isProtectedSystemLibraryFolder(toParts)
  ) {
    throw new AssistantFileError({
      message: "System memory and identity files cannot be renamed.",
    });
  }
  const homeDir = await ensureAssistantRootChain(input.stateDir, input.binding, false);
  const fromParent =
    fromParts.length > 1
      ? await ensureSubdirChain(homeDir, fromParts.slice(0, -1), false)
      : homeDir;
  const sourceFull = NodePath.join(fromParent, fromParts[fromParts.length - 1]!);
  const stat = await NodeFSP.lstat(sourceFull);
  if (stat.isSymbolicLink()) {
    throw new AssistantFileError({ message: "Links cannot be renamed." });
  }
  if (stat.isDirectory()) {
    // Reject folder renames that would push any descendant beyond the 320-char path contract
    // or the 6-segment Library depth limit so listing/search can never fail schema encoding!
    const validateMovedDescendants = async (
      dirPath: string,
      relPrefix: string,
      depth: number,
    ): Promise<void> => {
      const dirents = await NodeFSP.readdir(dirPath, { withFileTypes: true, encoding: "utf8" });
      for (const dirent of dirents) {
        if (dirent.name.startsWith(".") || dirent.isSymbolicLink()) continue;
        const nextRel = `${relPrefix}/${dirent.name}`;
        if (nextRel.length > MAX_LIBRARY_PATH_CHARS || depth > 6) {
          throw new AssistantFileError({
            message: "Renaming this folder would make a nested file path too long.",
          });
        }
        if (dirent.isDirectory()) {
          await validateMovedDescendants(NodePath.join(dirPath, dirent.name), nextRel, depth + 1);
        }
      }
    };
    await validateMovedDescendants(sourceFull, toRel, toParts.length + 1);
  }
  const toParent =
    toParts.length > 1 ? await ensureSubdirChain(homeDir, toParts.slice(0, -1), true) : homeDir;
  const destFull = NodePath.join(toParent, toParts[toParts.length - 1]!);
  try {
    await NodeFSP.lstat(destFull);
    throw new AssistantFileError({ message: "An item with that name already exists." });
  } catch (cause) {
    if (!isMissingFileError(cause)) throw cause;
  }
  await NodeFSP.rename(sourceFull, destFull);
  return { fromPath: fromRel, toPath: toRel };
}

export async function deleteAssistantLibraryFile(input: {
  readonly stateDir: string;
  readonly binding: Binding;
  readonly path: string;
}): Promise<string> {
  const parts = normalizeAssistantLibraryPath(input.path);
  if (parts.length === 0) {
    throw new AssistantFileError({ message: "Provide a path to delete." });
  }
  const rel = parts.join("/");
  if (
    isReservedStandingLibraryPath(parts) ||
    isClaimBackedSystemLibraryPath(parts) ||
    isProtectedSystemLibraryFolder(parts)
  ) {
    throw new AssistantFileError({
      message: "System memory and identity files cannot be deleted from Library.",
    });
  }
  const homeDir = await ensureAssistantRootChain(input.stateDir, input.binding, false);
  const parentDir =
    parts.length > 1 ? await ensureSubdirChain(homeDir, parts.slice(0, -1), false) : homeDir;
  const targetFull = NodePath.join(parentDir, parts[parts.length - 1]!);
  const stat = await NodeFSP.lstat(targetFull);
  if (stat.isSymbolicLink()) {
    throw new AssistantFileError({ message: "Links cannot be deleted." });
  }
  if (stat.isDirectory()) {
    // Only allow deleting validated empty directories so hidden descendants or symlinks
    // inside folders can never be wiped blindly.
    const children = await NodeFSP.readdir(targetFull);
    if (children.length > 0) {
      throw new AssistantFileError({
        message: "Only empty folders can be deleted from Library.",
      });
    }
    await NodeFSP.rmdir(targetFull);
  } else {
    await NodeFSP.unlink(targetFull);
  }
  return rel;
}
