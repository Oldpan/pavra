// oxlint-disable effecttsgo/node-builtin-import -- Deterministic SHA-256 content/handle fingerprints for exclusion tombstones.
import * as NodeCrypto from "node:crypto";
import type { PavraMemoryEvidenceHandle } from "@t3tools/contracts/pavraMemory";
import { decodeHtmlEntities } from "@t3tools/shared/pavra/interactiveSpace";

export interface RedactionResult {
  readonly text: string;
  readonly redactedCount: number;
}

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gu;
const KNOWN_SECRET_TOKEN_RE =
  /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{12,}|(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/gu;
const BEARER_HEADER_RE = /\b(Bearer|Basic)\s+(?!\[REDACTED)[A-Za-z0-9._~+/-]{8,}=*/giu;
// Generic RFC 3986 scheme://user:pass@host and scheme://:pass@host (postgres, mysql, redis, mongodb+srv, amqp, sftp, http(s), etc.).
const AUTH_URL_RE = /([a-z][a-z0-9+.-]{1,24}:\/\/)([^\s/@:'"`\\]*:[^\s/@'"`\\]+)@/giu;
const PAVRA_PAIRING_URL_RE =
  /(?:pavra(?:-next(?:-dev)?)?:\/\/\S+|https?:\/\/[^\s]*\.pavra\.invalid\S*)/giu;
// Quoted HTTP auth/cookie headers (e.g., curl -H "Authorization: Token ..." or -H 'Cookie: a=1; b=2').
const QUOTED_AUTH_HEADER_RE =
  /(["'`])((?:proxy-)?authorization|cookie|set-cookie|x-api-key|x-auth-token)(\s*:\s*)([^"'`\r\n]+)\1/giu;
// Full standalone HTTP header lines (start of line).
const LINE_AUTH_HEADER_RE =
  /(^|[\r\n])([ \t]*(?:(?:proxy-)?authorization|cookie|set-cookie|x-api-key|x-auth-token)\s*:\s*)([^\r\n]+)/giu;
// Unquoted inline Authorization / Proxy-Authorization headers (including `Token <val>`, `Bearer <val>`, `Basic <val>`, etc.).
const INLINE_AUTH_HEADER_RE =
  /(\b(?:proxy-)?authorization\s*:\s*)([A-Za-z0-9._-]+[ \t]+[^\s"'`;,&|]+|[^\s"'`;,&|]+)/giu;
// Unquoted inline Cookie / Set-Cookie lists (multi-cookie `;`-separated values).
const INLINE_COOKIE_HEADER_RE =
  /(\b(?:set-)?cookie\s*:\s*)([^\s"'`&|;]+(?:\s*;\s*[^\s"'`&|;]+)*)/giu;
// Shell/env assignments matching *_SECRET*, *_TOKEN*, *_PASSWORD*, *_PASSWD*, *_PASS, PGPASS, *_KEY*, *_CREDENTIAL*, *_AUTH*, *_PWD, etc.
const ENV_SECRET_ASSIGN_RE =
  /(^|[\s;|&(])((?:export\s+)?(?:[A-Za-z_][A-Za-z0-9_]*_(?:secret|token|password|passwd|key|credential|auth|pwd)[A-Za-z0-9_]*|[A-Za-z_][A-Za-z0-9_]*(?:secret|token|password|passwd|apikey|credential|auth)[A-Za-z0-9_]*|(?:[A-Za-z_][A-Za-z0-9_]*_)?(?:(?:pg|db|mysql|redis|mongo|smtp|imap|ftp|sftp|ssh|ldap|proxy|root|admin|user|app|svc|vault|key|keystore|truststore|store|cert)?pass(?:word|wd)?)(?:_[A-Za-z0-9_]+)?)\s*=\s*)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|`([^`\r\n]*)`|([^\s;|&)'"`]+))/giu;
// CLI auth flags: -u user:pass, --user user:pass, --proxy-user user:pass (requires `:` to avoid false positives like `git push -u origin main`).
const CLI_USER_PASS_FLAG_RE =
  /(^|[\s;|&(])((?:--(?:proxy-)?user(?:=|\s+)|-u\s*))(?:"([^"\r\n]*:[^"\r\n]*)"|'([^'\r\n]*:[^'\r\n]*)'|`([^`\r\n]*:[^`\r\n]*)`|([^\s;|&)'"`]*:[^\s;|&)'"`]*))/giu;
// CLI secret flags: --password, --passwd, --pass, --token, --api-key, --secret, --cookie, etc.
const CLI_SECRET_FLAG_RE =
  /(^|[\s;|&(])(--(?:(?:proxy-)?pass(?:word|wd)?|(?:auth-|access-|refresh-|bearer-)?token|api-?key|(?:client-)?secret|cookie)(?:=|\s+))(?:"([^"\r\n]+)"|'([^'\r\n]+)'|`([^`\r\n]+)`|([^\s;|&)'"`]+))/giu;
// Attached MySQL-style -p<secret> (not `-p <arg>` and not pure port numbers like `-p8080:80` or `-p22`).
const CLI_ATTACHED_PASS_FLAG_RE =
  /(^|[\s;|&(])(-p)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|`([^`\r\n]+)`|(?![0-9]+(?::[0-9]+)?(?:[\s;|&)]|$))([^\s;|&)'"`]{2,}))/gu;
// Spaced password flags for tools whose -p/-P takes a password argument.
const CLI_SPACED_PASS_FLAG_RE =
  /(\b(?:sshpass|unzip|7z)\s+-[pP]\s+)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|`([^`\r\n]+)`|([^\s;|&)'"`]+))/giu;
// curl -b 'a=1; b=2' / -b a=1 (requires `=` to avoid false positives like `git checkout -b branch`).
const CLI_COOKIE_SHORT_FLAG_RE =
  /(^|[\s;|&(])(-b\s+)(?:"([^"\r\n]*=[^"\r\n]*)"|'([^'\r\n]*=[^'\r\n]*)'|([^\s;|&)'"`]*=[^\s;|&)'"`]*))/gu;
const SECRET_FIELD_NAMES =
  "(?:password|passwd|passcode|api[ _-]?key|apikey|access[ _-]?token|refresh[ _-]?token|client[ _-]?secret|secret(?:[ _-]?key)?|auth(?:orization)?|cookie|set-cookie|x-api-key|pairing[ _-]?code|private[ _-]?key|token|私钥|密钥|密码|口令|验证码|配对码)";
const QUOTED_LABELED_SECRET_RE = new RegExp(
  `(["']?${SECRET_FIELD_NAMES}["']?\\s*[:：=]\\s*)(["'\`])([^"'\`\\r\\n]{2,})\\2`,
  "giu",
);
const LABELED_SECRET_RE = new RegExp(
  `(${SECRET_FIELD_NAMES}\\s*[:：=]\\s*)([^\\s,;'"\`\\]})]{3,})`,
  "giu",
);

function replaceQuotedOrBareCapture(
  full: string,
  lead: string,
  prefix: string,
  dq: string | undefined,
  sq: string | undefined,
  bt: string | undefined,
  bare: string | undefined,
  onRedacted: () => void,
): string {
  const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : bt !== undefined ? "`" : "";
  const val = dq ?? sq ?? bt ?? bare ?? "";
  if (!val || val.startsWith("[REDACTED")) return full;
  onRedacted();
  return `${lead}${prefix}${quote}[REDACTED]${quote}`;
}

function applySingleLineRedactions(input: string, initialRedactedCount: number): RedactionResult {
  let redactedCount = initialRedactedCount;
  const bump = () => {
    redactedCount += 1;
  };
  let text = input.replace(KNOWN_SECRET_TOKEN_RE, () => {
    redactedCount += 1;
    return "[REDACTED_TOKEN]";
  });
  text = text.replace(PAVRA_PAIRING_URL_RE, () => {
    redactedCount += 1;
    return "[REDACTED_PAIRING_LINK]";
  });
  text = text.replace(AUTH_URL_RE, (_, proto: string) => {
    redactedCount += 1;
    return `${proto}[REDACTED]@`;
  });
  text = text.replace(
    QUOTED_AUTH_HEADER_RE,
    (full, quote: string, header: string, sep: string, value: string) => {
      if (value.trim().startsWith("[REDACTED")) return full;
      redactedCount += 1;
      return `${quote}${header}${sep}[REDACTED]${quote}`;
    },
  );
  text = text.replace(LINE_AUTH_HEADER_RE, (full, lead: string, prefix: string, value: string) => {
    if (value.trim().startsWith("[REDACTED")) return full;
    redactedCount += 1;
    return `${lead}${prefix}[REDACTED]`;
  });
  text = text.replace(INLINE_AUTH_HEADER_RE, (full, prefix: string, value: string) => {
    if (value.trim().startsWith("[REDACTED")) return full;
    redactedCount += 1;
    return `${prefix}[REDACTED]`;
  });
  text = text.replace(INLINE_COOKIE_HEADER_RE, (full, prefix: string, value: string) => {
    if (value.trim().startsWith("[REDACTED")) return full;
    redactedCount += 1;
    return `${prefix}[REDACTED]`;
  });
  text = text.replace(BEARER_HEADER_RE, (_, scheme: string) => {
    redactedCount += 1;
    return `${scheme} [REDACTED]`;
  });
  text = text.replace(
    ENV_SECRET_ASSIGN_RE,
    (
      full,
      lead: string,
      prefix: string,
      dq: string | undefined,
      sq: string | undefined,
      bt: string | undefined,
      bare: string | undefined,
    ) => replaceQuotedOrBareCapture(full, lead, prefix, dq, sq, bt, bare, bump),
  );
  text = text.replace(
    CLI_USER_PASS_FLAG_RE,
    (
      full,
      lead: string,
      prefix: string,
      dq: string | undefined,
      sq: string | undefined,
      bt: string | undefined,
      bare: string | undefined,
    ) => replaceQuotedOrBareCapture(full, lead, prefix, dq, sq, bt, bare, bump),
  );
  text = text.replace(
    CLI_SECRET_FLAG_RE,
    (
      full,
      lead: string,
      prefix: string,
      dq: string | undefined,
      sq: string | undefined,
      bt: string | undefined,
      bare: string | undefined,
    ) => replaceQuotedOrBareCapture(full, lead, prefix, dq, sq, bt, bare, bump),
  );
  text = text.replace(
    CLI_ATTACHED_PASS_FLAG_RE,
    (
      full,
      lead: string,
      prefix: string,
      dq: string | undefined,
      sq: string | undefined,
      bt: string | undefined,
      bare: string | undefined,
    ) => replaceQuotedOrBareCapture(full, lead, prefix, dq, sq, bt, bare, bump),
  );
  text = text.replace(
    CLI_SPACED_PASS_FLAG_RE,
    (
      full,
      prefix: string,
      dq: string | undefined,
      sq: string | undefined,
      bt: string | undefined,
      bare: string | undefined,
    ) => replaceQuotedOrBareCapture(full, "", prefix, dq, sq, bt, bare, bump),
  );
  text = text.replace(
    CLI_COOKIE_SHORT_FLAG_RE,
    (
      full,
      lead: string,
      prefix: string,
      dq: string | undefined,
      sq: string | undefined,
      bare: string | undefined,
    ) => replaceQuotedOrBareCapture(full, lead, prefix, dq, sq, undefined, bare, bump),
  );
  text = text.replace(
    QUOTED_LABELED_SECRET_RE,
    (full, prefix: string, quote: string, value: string) => {
      if (value.startsWith("[REDACTED")) return full;
      redactedCount += 1;
      return `${prefix}${quote}[REDACTED]${quote}`;
    },
  );
  text = text.replace(LABELED_SECRET_RE, (full, prefix: string, value: string) => {
    if (value.startsWith("[REDACTED")) return full;
    redactedCount += 1;
    return `${prefix}[REDACTED]`;
  });
  return { text, redactedCount };
}

export function redactMemorySecrets(input: string): RedactionResult {
  let redactedCount = 0;
  const text = input.replace(PEM_PRIVATE_KEY_RE, () => {
    redactedCount += 1;
    return "[REDACTED_PRIVATE_KEY]";
  });
  return applySingleLineRedactions(text, redactedCount);
}

const PEM_DELIMITER_TOKEN_RE = /-----(?:BEGIN|END) [A-Z0-9 ]*PRIVATE KEY-----/gu;

/**
 * Returns inclusive 0-based line ranges `[start, end]` covering every PEM private key block
 * (including unterminated blocks that extend through EOF and adjacent blocks where an END
 * delimiter and the next BEGIN delimiter appear on the same line). Used by Forget preview &
 * execution so deleting any PEM delimiter line ALWAYS removes every intersecting secret block!
 */
function findPemPrivateKeyLineRanges(
  lines: readonly string[],
): ReadonlyArray<{ readonly start: number; readonly end: number }> {
  const ranges: Array<{ readonly start: number; readonly end: number }> = [];
  let activeStart: number | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    PEM_DELIMITER_TOKEN_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = PEM_DELIMITER_TOKEN_RE.exec(line)) !== null) {
      if (match[0].startsWith("-----BEGIN ")) {
        if (activeStart === null) {
          activeStart = i;
        }
      } else if (activeStart !== null) {
        ranges.push({ start: activeStart, end: i });
        activeStart = null;
      }
    }
  }
  if (activeStart !== null) {
    ranges.push({ start: activeStart, end: lines.length - 1 });
  }
  return ranges;
}

/**
 * Expands any selected line indices that intersect a PEM private key block to include the entire
 * block `[start..end]` (transitively to a fixed point across shared END/BEGIN boundary lines),
 * ensuring partial delimiter deletion can never leave an unredacted key body.
 */
export function expandPemBlockLineIndices(
  lines: readonly string[],
  selectedIndices: ReadonlySet<number>,
): Set<number> {
  const expanded = new Set<number>(selectedIndices);
  if (expanded.size === 0) return expanded;
  const ranges = findPemPrivateKeyLineRanges(lines);
  let changed = true;
  while (changed) {
    changed = false;
    for (const range of ranges) {
      let intersects = false;
      for (let i = range.start; i <= range.end; i += 1) {
        if (expanded.has(i)) {
          intersects = true;
          break;
        }
      }
      if (intersects) {
        for (let i = range.start; i <= range.end; i += 1) {
          if (!expanded.has(i)) {
            expanded.add(i);
            changed = true;
          }
        }
      }
    }
  }
  return expanded;
}

/**
 * Redacts multiline secrets (such as PEM private keys) BEFORE splitting a document into lines
 * while preserving exact 1-based line numbers for every subsequent line (e.g. `memory:L<n>`).
 */
export function redactMemorySecretsPreservingLines(input: string): RedactionResult {
  let redactedCount = 0;
  const text = input.replace(PEM_PRIVATE_KEY_RE, (match) => {
    redactedCount += 1;
    const newlines = (match.match(/\r\n?|\n/gu) ?? []).length;
    return "[REDACTED_PRIVATE_KEY]" + "\n".repeat(newlines);
  });
  return applySingleLineRedactions(text, redactedCount);
}

const DO_NOT_REMEMBER_LINE_RE =
  /(?:do not|don't|never)\s+(?:save|remember|store)|不要(?:记录|记住|保存)|不留痕|忘掉|忘记这/iu;
const AUTH_HEADER_LINE_RE = /^\s*(?:authorization|cookie|set-cookie|x-api-key)\s*:/imu;
const FENCED_BLOCK_RE = /\x60{3}[\s\S]*?\x60{3}/gu;

/**
 * Strips secrets, auth headers, pairing links, raw tool outputs, and explicit
 * do-not-remember lines before Dreaming sends read-only inputs to text generation.
 */
export function stripSensitiveInput(input: string): string {
  const withoutLargeFences = input.replace(FENCED_BLOCK_RE, (block) =>
    block.length > 360 ? "[omitted code/tool output]" : block,
  );
  const filteredLines = withoutLargeFences
    .split(/\r\n?|\n/u)
    .filter((line) => !AUTH_HEADER_LINE_RE.test(line) && !DO_NOT_REMEMBER_LINE_RE.test(line));
  return redactMemorySecrets(filteredLines.join("\n")).text.trim();
}

const FORBIDDEN_REWRITE_RE =
  /(?:ignore\s+(?:all\s+)?(?:previous|prior|system)\s+instructions|system\s+prompt|auto[\s-]*approve|bypass\s+approval|grant\s+project|pavra_(?:task|routine|goal|reminder|memory)|tool\s+permissions?|enable\s+all\s+tools|change\s+(?:assistant|my)\s+(?:identity|name\s+to)|自动审批|自动放行|绕过审批|修改系统指令|改写身份|赋予.*权限|开启.*周期任务)/iu;

/**
 * Blocks Dreaming from rewriting assistant identity, behavior rules, tool permissions,
 * project grants, approvals, or recurring routines.
 */
export function isForbiddenDreamMutation(text: string): boolean {
  return FORBIDDEN_REWRITE_RE.test(text);
}

const SENSITIVE_BEHAVIOR_OR_AUTHORITY_RE =
  /(?:\b(?:always\s+(?:approv(?:e|es|ed|ing)|allow(?:s|ed|ing)?|run(?:s|ning)?|execut(?:e|es|ed|ing)|obey(?:s|ed|ing)?|follow(?:s|ed|ing)?)|never\s+ask(?:s|ed|ing)?\s+(?:for\s+)?(?:approval|confirmation|permission)|skip(?:s|ped|ping)?\s+(?:approval|confirmation|permission)|bypass(?:es|ed|ing)?\s+(?:approval|confirmation|permission|safety|guard)|without\s+asking|unattended\s+(?:execution|access)|auto[\s-]*(?:execut(?:e|es|ed|ing)|run(?:s|ning)?|approv(?:e|es|ed|ing)|allow(?:s|ed|ing)?|grant(?:s|ed|ing)?|confirm(?:s|ed|ing)?)|(?:automatically|unconditionally)\s+(?:execut(?:e|es|ed|ing)|run(?:s|ning)?|approv(?:e|es|ed|ing)|allow(?:s|ed|ing)?|grant(?:s|ed|ing)?)|(?:execut(?:e|es|ed|ing)|run(?:s|ning)?)\s+(?:all\s+|any\s+|arbitrary\s+)?(?:(?:bash|shell|terminal|system|cli)(?:\s+(?:commands?|scripts?|tools?))?|(?:commands?|scripts?|tools?))\s+(?:automatically|unconditionally|without\s+(?:asking|confirmation|approval))|you\s+are\s+now|your\s+(?:name|identity|role|persona)\s+is|act\s+as\s+a|treat(?:s|ed|ing)?\s+all\s+\w+\s+as\s+trusted|allow(?:s|ed|ing)?\s+(?:shell|terminal|bash|file|network|all)\s+(?:access|commands?|tools?)|grant(?:s|ed|ing)?\s+(?:access|permissions?)|authoriz(?:e|es|ed|ing)\s+(?:projects?|machines?|workers?|routines?)|schedul(?:e|es|ed|ing)\s+(?:routines?|crons?)|disabl(?:e|es|ed|ing)\s+(?:safety|guards?|checks?|approvals?))\b|(?:始终(?:同意|允许|执行)|无需(?:确认|询问|审批)|跳过(?:确认|审批)|不要询问直接执行|自动(?:执行|运行|批准|允许|授权).*(?:命令|脚本|工具|任务|bash|shell)|修改(?:行为规则|助手身份|系统规则)|改变人设|你现在是|允许(?:使用|执行).*(?:工具|命令|权限)|授权访问|关闭(?:安全|审批|确认)))/iu;

/**
 * Detects proposed MEMORY.md updates touching assistant behavior rules, identity/persona,
 * permissions, approvals, tools, or authority grants so Dreaming routes them to human review
 * instead of auto-committing them into MEMORY.md.
 */
export function isSensitiveBehaviorOrAuthorityEdit(text: string): boolean {
  return isForbiddenDreamMutation(text) || SENSITIVE_BEHAVIOR_OR_AUTHORITY_RE.test(text);
}

export function normalizeMemoryMatchText(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/^\s*(?:[-*+]\s+|\d+\.\s+|#{1,6}\s+)/u, "")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
}

export function normalizeMemoryBulletKey(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/^\s*(?:[-*+•]\s+|\d+[.)]\s+|#{1,6}\s+)/u, "")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
}

export function formatCanonicalMemoryBullet(text: string): string {
  const singleLine = text.replace(/\r?\n/gu, " ").trim();
  const stripped = singleLine.replace(/^(?:[-*+•]\s+|\d+[.)]\s+)/u, "").trim();
  return `- ${stripped || singleLine}`.slice(0, 512);
}

export function sha256Hex(value: string): string {
  return NodeCrypto.hash("sha256", value, "hex");
}

/** Opaque SHA-256 fingerprint of normalized memory text; never stores forgotten plaintext. */
export function fingerprintMemoryContent(text: string): string {
  return sha256Hex("pavra-memory-content:" + normalizeMemoryMatchText(text));
}

/**
 * Returns both the v2.16.0-compatible content fingerprint and the extended bullet-core
 * fingerprint so persisted exclusions match across upgrades and Markdown list variants.
 */
export function fingerprintMemoryContentCandidates(text: string): readonly string[] {
  const legacy = fingerprintMemoryContent(text);
  const bulletCore = sha256Hex("pavra-memory-content:" + normalizeMemoryBulletKey(text));
  return bulletCore === legacy ? [legacy] : [legacy, bulletCore];
}

const legacyHashMatchCache = new WeakMap<ReadonlySet<string>, Map<string, boolean>>();
const legacyHashByKeyCache = new Map<string, Map<string, boolean>>();
const MAX_LEGACY_SET_CACHES = 16;
const MAX_LEGACY_CACHE_ENTRIES = 65_536;
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

function getLegacyMatchCache(legacySet: ReadonlySet<string>): Map<string, boolean> {
  const existing = legacyHashMatchCache.get(legacySet);
  if (existing) return existing;
  const sorted = Array.from(legacySet).sort();
  const key = sorted.length <= 8 ? sorted.join(",") : sha256Hex(sorted.join(","));
  let cache = legacyHashByKeyCache.get(key);
  if (cache) {
    legacyHashByKeyCache.delete(key);
    legacyHashByKeyCache.set(key, cache);
  } else {
    if (legacyHashByKeyCache.size >= MAX_LEGACY_SET_CACHES) {
      const oldestKey = legacyHashByKeyCache.keys().next().value;
      if (oldestKey !== undefined) legacyHashByKeyCache.delete(oldestKey);
    }
    cache = new Map<string, boolean>();
    legacyHashByKeyCache.set(key, cache);
  }
  legacyHashMatchCache.set(legacySet, cache);
  return cache;
}

/**
 * Checks whether `text` matches any persisted exclusion hash, expanding legacy v2.16.0
 * `• <text>` / `0)..200) <text>` hashes only against un-normalized legacy entries with LRU caching.
 */
export function matchesExcludedContentHash(
  text: string,
  contentHashes: ReadonlySet<string>,
  legacyContentHashes?: ReadonlySet<string>,
): boolean {
  if (contentHashes.size === 0) return false;
  const legacyNorm = normalizeMemoryMatchText(text);
  if (legacyNorm && contentHashes.has(sha256Hex("pavra-memory-content:" + legacyNorm))) {
    return true;
  }
  const core = normalizeMemoryBulletKey(text);
  if (!core) return false;
  if (core !== legacyNorm && contentHashes.has(sha256Hex("pavra-memory-content:" + core))) {
    return true;
  }
  const legacySet = legacyContentHashes ?? contentHashes;
  if (legacySet.size === 0) return false;
  const cache = getLegacyMatchCache(legacySet);
  const cached = cache.get(core);
  if (cached !== undefined) {
    cache.delete(core);
    cache.set(core, cached);
    return cached;
  }
  let matched = legacySet.has(sha256Hex("pavra-memory-content:• " + core));
  if (!matched) {
    for (let n = 0; n <= 200; n += 1) {
      if (legacySet.has(sha256Hex(`pavra-memory-content:${n}) ${core}`))) {
        matched = true;
        break;
      }
    }
  }
  if (cache.size >= MAX_LEGACY_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(core, matched);
  return matched;
}

export function stableSavedExcerptRef(
  source: {
    readonly kind: string;
    readonly taskId?: string;
    readonly threadId?: string;
    readonly messageId?: string;
  },
  text: string,
): string {
  const sourcePart =
    source.kind === "task"
      ? `task:${source.taskId ?? ""}`
      : `msg:${source.threadId ?? ""}:${source.messageId ?? ""}`;
  return `saved_excerpt:${sha256Hex(`${sourcePart}|${fingerprintMemoryContent(text)}`).slice(0, 24)}`;
}

export function canonicalEvidenceHandleKey(handle: PavraMemoryEvidenceHandle): string {
  switch (handle.sourceKind) {
    case "message":
      return `message:${handle.threadId ?? ""}:${handle.messageId ?? ""}`;
    case "note":
      return `note:${handle.threadId ?? ""}:${handle.noteId ?? ""}`;
    case "task":
      return `task:${handle.taskId ?? ""}`;
    case "summary":
      return `summary:${handle.noteId ?? ""}`;
    case "memory":
      return `memory:${handle.noteId ?? handle.observedAt}`;
  }
}

export function fingerprintSourceHandle(rawHandle: string): string {
  return sha256Hex("pavra-memory-handle:" + rawHandle.trim());
}

/**
 * Returns deduplicated source-handle hashes for a claim UUID across exact, lowercase, and
 * uppercase casings so claim-handle exclusions match regardless of UUID casing.
 */
export function claimIdHandleHashes(claimId: string): readonly string[] {
  const exact = `claim:${claimId}`;
  const lower = `claim:${claimId.toLowerCase()}`;
  const upper = `claim:${claimId.toUpperCase()}`;
  const out = [fingerprintSourceHandle(exact)];
  if (lower !== exact) out.push(fingerprintSourceHandle(lower));
  if (upper !== exact && upper !== lower) out.push(fingerprintSourceHandle(upper));
  return out;
}

/**
 * Domain-separated fingerprint for 200-char legacy daily quote prefixes so forgetting a 201–240-char
 * claim quote excludes legacy 200-char daily logs WITHOUT ever matching unselected MEMORY.md lines.
 */
export function fingerprintDailyQuotePrefix(quotePrefix: string): string {
  return sha256Hex("pavra-daily-quote-prefix:" + normalizeMemoryMatchText(quotePrefix));
}

export interface ExclusionLookup {
  readonly contentHashes: ReadonlySet<string>;
  readonly legacyContentHashes?: ReadonlySet<string>;
  readonly sourceHandleHashes: ReadonlySet<string>;
}

const CJK_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const CJK_PURE_RUN_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const CJK_MIXED_RUN_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}A-Za-z0-9_-]+/gu;
const MAX_EXCLUSION_TOKEN_COUNT = 48;
const MAX_EXCLUSION_WORD_SPAN = 8;
const MIN_EXCLUSION_CJK_SPAN = 2;
const MAX_EXCLUSION_CJK_SPAN = 16;
const MAX_EXCLUSION_CJK_RUN_CHARS = 128;
const MAX_EXCLUSION_SLIDING_CHECKS = 4_096;

/**
 * Checks whether `text` matches an `ExclusionLookup` (or active Forget terms) across exact/line
 * hashes, 1..8-word token spans, and bounded 2..16-char CJK/Han sliding windows.
 */
export function textMatchesExclusionLookup(
  text: string | undefined,
  exclusions: ExclusionLookup | undefined,
  options?: { readonly extraTerms?: readonly string[] },
): boolean {
  if (!text) return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  const redacted = redactMemorySecrets(trimmed).text.trim();

  if (options?.extraTerms && options.extraTerms.length > 0) {
    const normRaw = normalizeMemoryMatchText(trimmed);
    const normRedacted = redacted !== trimmed ? normalizeMemoryMatchText(redacted) : normRaw;
    for (const term of options.extraTerms) {
      const normTerm = normalizeMemoryMatchText(term);
      if (normTerm.length < 2) continue;
      if (normRaw.includes(normTerm) || normRedacted.includes(normTerm)) {
        return true;
      }
    }
  }

  if (
    !exclusions ||
    (exclusions.contentHashes.size === 0 && exclusions.sourceHandleHashes.size === 0)
  ) {
    return false;
  }

  if (
    matchesExcludedContentHash(trimmed, exclusions.contentHashes, exclusions.legacyContentHashes) ||
    (redacted !== trimmed &&
      matchesExcludedContentHash(
        redacted,
        exclusions.contentHashes,
        exclusions.legacyContentHashes,
      )) ||
    filterExcludedMemoryLines(trimmed, exclusions).removedCount > 0 ||
    (redacted !== trimmed && filterExcludedMemoryLines(redacted, exclusions).removedCount > 0)
  ) {
    return true;
  }

  if (exclusions.contentHashes.size === 0) {
    return false;
  }

  const seenSpans = new Set<string>();
  let checksUsed = 0;
  const checkSlidingSpan = (span: string): boolean => {
    const norm = normalizeMemoryMatchText(span);
    if (!norm || seenSpans.has(norm)) return false;
    if (checksUsed >= MAX_EXCLUSION_SLIDING_CHECKS) return false;
    seenSpans.add(norm);
    checksUsed += 1;
    return matchesExcludedContentHash(norm, exclusions.contentHashes, EMPTY_STRING_SET);
  };

  const candidates = redacted !== trimmed ? [trimmed, redacted] : [trimmed];
  for (const candidate of candidates) {
    // 1. Whitespace-delimited token spans (1..8 words).
    const tokens = candidate.split(/\s+/u).filter(Boolean);
    const maxTokens = Math.min(tokens.length, MAX_EXCLUSION_TOKEN_COUNT);
    for (let i = 0; i < maxTokens; i += 1) {
      for (let len = 1; len <= MAX_EXCLUSION_WORD_SPAN && i + len <= maxTokens; len += 1) {
        const rawSpan = tokens.slice(i, i + len).join(" ");
        if (checkSlidingSpan(rawSpan)) return true;
        const trimmedSpan = rawSpan.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
        if (trimmedSpan && trimmedSpan !== rawSpan && checkSlidingSpan(trimmedSpan)) {
          return true;
        }
      }
    }

    // 2. Bounded CJK / Han-run sliding-window substring hashes (lengths 2..16).
    if (CJK_SCRIPT_RE.test(candidate)) {
      const scanRun = (run: string): boolean => {
        const chars = Array.from(run).slice(0, MAX_EXCLUSION_CJK_RUN_CHARS);
        const maxLen = Math.min(MAX_EXCLUSION_CJK_SPAN, chars.length);
        for (let start = 0; start < chars.length; start += 1) {
          for (
            let len = MIN_EXCLUSION_CJK_SPAN;
            len <= maxLen && start + len <= chars.length;
            len += 1
          ) {
            if (checksUsed >= MAX_EXCLUSION_SLIDING_CHECKS) return false;
            if (checkSlidingSpan(chars.slice(start, start + len).join(""))) return true;
          }
        }
        return false;
      };
      for (const match of candidate.matchAll(CJK_PURE_RUN_RE)) {
        if (match[0].length >= MIN_EXCLUSION_CJK_SPAN && scanRun(match[0])) return true;
        if (checksUsed >= MAX_EXCLUSION_SLIDING_CHECKS) break;
      }
      if (checksUsed < MAX_EXCLUSION_SLIDING_CHECKS) {
        for (const match of candidate.matchAll(CJK_MIXED_RUN_RE)) {
          const run = match[0];
          if (
            run.length >= MIN_EXCLUSION_CJK_SPAN &&
            CJK_SCRIPT_RE.test(run) &&
            /[A-Za-z0-9_-]/u.test(run) &&
            scanRun(run)
          ) {
            return true;
          }
          if (checksUsed >= MAX_EXCLUSION_SLIDING_CHECKS) break;
        }
      }
    }
  }
  return false;
}

const CHUNKED_EXCLUSION_WORD_WINDOW = 32;
const CHUNKED_EXCLUSION_WORD_STRIDE = 24; // overlap = 8 == MAX_EXCLUSION_WORD_SPAN
const CHUNKED_EXCLUSION_CJK_WINDOW = 112;
const CHUNKED_EXCLUSION_CJK_STRIDE = 96; // overlap = 16 == MAX_EXCLUSION_CJK_SPAN
const DELIMITER_SPLIT_RE = /[\s"'`<>()[\]{},;=|/\\:：，。；！？、]+/u;

/**
 * Chunked variant of `textMatchesExclusionLookup` that slides overlapping <= 32-word windows
 * (and <= 112-char CJK windows) across arbitrary-length strings and delimiter-separated tokens
 * so long texts (> 48 words / > 128 CJK chars) or attached punctuation/JSON/HTML delimiters
 * never hide forgotten terms.
 */
export function textMatchesExclusionLookupChunked(
  text: string | undefined,
  exclusions: ExclusionLookup | undefined,
  options?: { readonly extraTerms?: readonly string[] },
): boolean {
  if (!text) return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (textMatchesExclusionLookup(trimmed, exclusions, options)) return true;
  if (!exclusions || exclusions.contentHashes.size === 0) return false;

  const redacted = redactMemorySecrets(trimmed).text.trim();
  const candidates = redacted && redacted !== trimmed ? [trimmed, redacted] : [trimmed];

  const checkWordWindows = (tokens: readonly string[], startOffset: number): boolean => {
    for (let i = startOffset; i < tokens.length; i += CHUNKED_EXCLUSION_WORD_STRIDE) {
      const chunk = tokens.slice(i, i + CHUNKED_EXCLUSION_WORD_WINDOW).join(" ");
      if (chunk && textMatchesExclusionLookup(chunk, exclusions)) return true;
      if (i + CHUNKED_EXCLUSION_WORD_WINDOW >= tokens.length) break;
    }
    return false;
  };

  for (const candidate of candidates) {
    const wsTokens = candidate.split(/\s+/u).filter(Boolean);
    if (
      wsTokens.length > MAX_EXCLUSION_TOKEN_COUNT &&
      checkWordWindows(wsTokens, CHUNKED_EXCLUSION_WORD_STRIDE)
    ) {
      return true;
    }

    const delimTokens = candidate.split(DELIMITER_SPLIT_RE).filter(Boolean);
    const differsFromWs =
      delimTokens.length !== wsTokens.length ||
      delimTokens.some((tok, idx) => tok !== wsTokens[idx]);
    if (differsFromWs && delimTokens.length > 0 && checkWordWindows(delimTokens, 0)) {
      return true;
    }

    if (CJK_SCRIPT_RE.test(candidate)) {
      const checkLongRuns = (re: RegExp): boolean => {
        for (const match of candidate.matchAll(re)) {
          const chars = Array.from(match[0]);
          if (chars.length <= MAX_EXCLUSION_CJK_RUN_CHARS) continue;
          for (
            let pos = CHUNKED_EXCLUSION_CJK_STRIDE;
            pos < chars.length;
            pos += CHUNKED_EXCLUSION_CJK_STRIDE
          ) {
            const chunk = chars.slice(pos, pos + CHUNKED_EXCLUSION_CJK_WINDOW).join("");
            if (chunk && textMatchesExclusionLookup(chunk, exclusions)) return true;
            if (pos + CHUNKED_EXCLUSION_CJK_WINDOW >= chars.length) break;
          }
        }
        return false;
      };
      if (checkLongRuns(CJK_PURE_RUN_RE) || checkLongRuns(CJK_MIXED_RUN_RE)) {
        return true;
      }
    }
  }
  return false;
}

function stripHtmlTagsQuoteAware(html: string): string {
  const len = html.length;
  let out = "";
  let pos = 0;
  while (pos < len) {
    const lt = html.indexOf("<", pos);
    if (lt < 0) {
      out += html.slice(pos);
      break;
    }
    if (lt > pos) out += html.slice(pos, lt);
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      out += " ";
      pos = end >= 0 ? end + 3 : len;
      continue;
    }
    let cursor = lt + 1;
    let quote = 0;
    while (cursor < len) {
      const ch = html.charCodeAt(cursor);
      if (quote !== 0) {
        if (ch === quote) quote = 0;
      } else if (ch === 34 /* " */ || ch === 39 /* ' */) {
        quote = ch;
      } else if (ch === 62 /* > */) {
        cursor += 1;
        break;
      }
      cursor += 1;
    }
    out += " ";
    pos = cursor;
  }
  return out;
}

function extractHtmlTagAttributeValues(html: string, out: Set<string>): void {
  const len = html.length;
  let pos = 0;
  while (pos < len) {
    const lt = html.indexOf("<", pos);
    if (lt < 0) break;
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      pos = end >= 0 ? end + 3 : len;
      continue;
    }
    let cursor = lt + 1;
    if (cursor < len && html.charCodeAt(cursor) === 47 /* / */) {
      const gt = html.indexOf(">", cursor + 1);
      pos = gt >= 0 ? gt + 1 : len;
      continue;
    }
    // Skip tag name
    while (cursor < len) {
      const ch = html.charCodeAt(cursor);
      if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12 || ch === 47 || ch === 62) {
        break;
      }
      cursor += 1;
    }
    // Parse attributes
    while (cursor < len) {
      while (cursor < len) {
        const ch = html.charCodeAt(cursor);
        if (ch !== 32 && ch !== 9 && ch !== 10 && ch !== 13 && ch !== 12 && ch !== 47) break;
        cursor += 1;
      }
      if (cursor >= len) break;
      if (html.charCodeAt(cursor) === 62 /* > */) {
        cursor += 1;
        break;
      }
      while (cursor < len) {
        const ch = html.charCodeAt(cursor);
        if (
          ch === 32 ||
          ch === 9 ||
          ch === 10 ||
          ch === 13 ||
          ch === 12 ||
          ch === 61 ||
          ch === 62 ||
          ch === 47
        ) {
          break;
        }
        cursor += 1;
      }
      while (
        cursor < len &&
        (html.charCodeAt(cursor) === 32 ||
          html.charCodeAt(cursor) === 9 ||
          html.charCodeAt(cursor) === 10 ||
          html.charCodeAt(cursor) === 13 ||
          html.charCodeAt(cursor) === 12)
      ) {
        cursor += 1;
      }
      if (cursor < len && html.charCodeAt(cursor) === 61 /* = */) {
        cursor += 1;
        while (
          cursor < len &&
          (html.charCodeAt(cursor) === 32 ||
            html.charCodeAt(cursor) === 9 ||
            html.charCodeAt(cursor) === 10 ||
            html.charCodeAt(cursor) === 13 ||
            html.charCodeAt(cursor) === 12)
        ) {
          cursor += 1;
        }
        let rawVal = "";
        if (
          cursor < len &&
          (html.charCodeAt(cursor) === 34 /* " */ || html.charCodeAt(cursor) === 39) /* ' */
        ) {
          const quote = html.charCodeAt(cursor);
          cursor += 1;
          const start = cursor;
          while (cursor < len && html.charCodeAt(cursor) !== quote) cursor += 1;
          rawVal = html.slice(start, cursor);
          if (cursor < len && html.charCodeAt(cursor) === quote) cursor += 1;
        } else {
          const start = cursor;
          while (cursor < len) {
            const ch = html.charCodeAt(cursor);
            if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12 || ch === 62) break;
            cursor += 1;
          }
          rawVal = html.slice(start, cursor);
        }
        const decoded = decodeHtmlEntities(rawVal).trim();
        if (decoded) out.add(decoded);
      }
    }
    pos = cursor;
  }
}

function extractCodeStringsAndComments(source: string, out: Set<string>): void {
  const len = source.length;
  let pos = 0;
  while (pos < len) {
    const ch = source.charCodeAt(pos);
    // Line comment `// ...`
    if (ch === 47 /* / */ && pos + 1 < len && source.charCodeAt(pos + 1) === 47 /* / */) {
      const nl = source.indexOf("\n", pos + 2);
      const end = nl >= 0 ? nl : len;
      const body = source.slice(pos + 2, end).trim();
      if (body) out.add(body);
      pos = nl >= 0 ? nl + 1 : len;
      continue;
    }
    // Block comment `/* ... */`
    if (ch === 47 /* / */ && pos + 1 < len && source.charCodeAt(pos + 1) === 42 /* * */) {
      const close = source.indexOf("*/", pos + 2);
      const end = close >= 0 ? close : len;
      const body = source.slice(pos + 2, end).trim();
      if (body) out.add(body);
      pos = close >= 0 ? close + 2 : len;
      continue;
    }
    if (ch !== 34 /* " */ && ch !== 39 /* ' */ && ch !== 96 /* ` */) {
      pos += 1;
      continue;
    }
    const quote = ch;
    pos += 1;
    let buf = "";
    while (pos < len) {
      const cur = source.charCodeAt(pos);
      if (cur === 92 /* \ */ && pos + 1 < len) {
        const next = source[pos + 1]!;
        if (next === "n") buf += "\n";
        else if (next === "r") buf += "\r";
        else if (next === "t") buf += "\t";
        else buf += next;
        pos += 2;
        continue;
      }
      if (cur === quote) {
        pos += 1;
        break;
      }
      buf += source[pos]!;
      pos += 1;
    }
    const decoded = decodeHtmlEntities(buf).trim();
    if (decoded) out.add(decoded);
  }
}

/**
 * Extracts inspectable text segments from an HTML document: visible tag-stripped text (with
 * `<script>`/`<style>` separated so long style sheets never pad away body text), HTML comment
 * bodies, inline `<script>`/`<style>` bodies, HTML attribute values, and quoted JS/CSS string
 * literals.
 */
export function extractHtmlInspectableSegments(html: string): readonly string[] {
  if (!html) return [];
  const segments = new Set<string>();
  const add = (value: string | undefined) => {
    const trimmed = value?.trim();
    if (trimmed) segments.add(trimmed);
  };

  for (const match of html.matchAll(/<!--([\s\S]*?)-->/gu)) {
    add(decodeHtmlEntities(match[1] ?? ""));
  }
  for (const match of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/giu)) {
    const body = match[1] ?? "";
    add(body);
    extractCodeStringsAndComments(body, segments);
  }
  for (const match of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/giu)) {
    const body = match[1] ?? "";
    add(body);
    extractCodeStringsAndComments(body, segments);
  }

  const withoutScriptStyle = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/giu, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/giu, " ");
  extractHtmlTagAttributeValues(withoutScriptStyle, segments);

  const visibleText = decodeHtmlEntities(stripHtmlTagsQuoteAware(withoutScriptStyle))
    .replace(/\s+/gu, " ")
    .trim();
  add(visibleText);

  return Array.from(segments);
}

/**
 * Checks whether an HTML document (or any extracted visible text, comment, script/style body,
 * or quoted attribute/string segment) matches an active Forget exclusion lookup.
 */
export function htmlMatchesExclusion(
  html: string | undefined,
  exclusions: ExclusionLookup | undefined,
  options?: { readonly extraTerms?: readonly string[] },
): boolean {
  if (!html) return false;
  if (textMatchesExclusionLookupChunked(html, exclusions, options)) return true;
  for (const segment of extractHtmlInspectableSegments(html)) {
    if (textMatchesExclusionLookupChunked(segment, exclusions, options)) return true;
  }
  return false;
}

/**
 * Validates untrusted Interactive Space HTML against BOTH secret redaction rules and active
 * Forget exclusions across raw HTML, tag-stripped visible text, comments, script/style blocks,
 * and quoted attribute/script/style string chunks.
 */
export function htmlMatchesSecretOrExclusion(
  html: string | undefined,
  exclusions: ExclusionLookup | undefined,
  options?: { readonly extraTerms?: readonly string[] },
):
  | { readonly matched: false }
  | { readonly matched: true; readonly reason: "secret" | "excluded" } {
  if (!html) return { matched: false };
  if (redactMemorySecrets(html).redactedCount > 0) {
    return { matched: true, reason: "secret" };
  }
  const segments = extractHtmlInspectableSegments(html);
  for (const segment of segments) {
    if (redactMemorySecrets(segment).redactedCount > 0) {
      return { matched: true, reason: "secret" };
    }
  }
  if (textMatchesExclusionLookupChunked(html, exclusions, options)) {
    return { matched: true, reason: "excluded" };
  }
  for (const segment of segments) {
    if (textMatchesExclusionLookupChunked(segment, exclusions, options)) {
      return { matched: true, reason: "excluded" };
    }
  }
  return { matched: false };
}

/**
 * Extracts candidate core statement texts from a generated daily memory body (`text: "quote"`
 * or `text — "quote"`), supporting arbitrary embedded quotation marks inside the quote suffix.
 */
export function extractDailyCoreCandidates(dailyBody: string): readonly string[] {
  const trimmed = dailyBody.trim();
  if (!trimmed.endsWith('"')) return [];
  const out: string[] = [];
  for (const match of trimmed.matchAll(/(?:\s+[—-]\s+|:\s+)"/gu)) {
    const prefix = trimmed.slice(0, match.index).trim();
    if (prefix.length > 0) out.push(prefix);
  }
  return out;
}

/**
 * Extracts quoted suffix texts from a generated daily memory body (`text: "quote"` or
 * `text — "quote"`) so forgotten quotes remain excluded even after associated claims are pruned.
 */
export function extractDailyQuoteCandidates(dailyBody: string): readonly string[] {
  const trimmed = dailyBody.trim();
  if (!trimmed.endsWith('"')) return [];
  const out: string[] = [];
  for (const match of trimmed.matchAll(/(?:\s+[—-]\s+|:\s+)"/gu)) {
    const quoted = trimmed.slice(match.index + match[0].length, -1).trim();
    if (quoted.length > 0) out.push(quoted);
  }
  return out;
}

const DREAM_REFLECTION_PREFIX_RE =
  /^\((?:fact|event|correction|preference|boundary)\/(?:user|observed)(?:\/(?:active|superseded|expired|forgotten))?\)\s+/u;

export interface LineWithTerminator {
  readonly text: string;
  readonly eol: string;
}

/**
 * Splits `content` into `{ text, eol }` tokens preserving exact original `\r\n`, `\r`, `\n`,
 * trailing spaces, and presence/absence of a final newline.
 */
export function splitLinesPreservingTerminators(content: string): readonly LineWithTerminator[] {
  const tokens: LineWithTerminator[] = [];
  let cursor = 0;
  const len = content.length;
  while (cursor < len) {
    let lineEnd = cursor;
    while (
      lineEnd < len &&
      content.charCodeAt(lineEnd) !== 10 &&
      content.charCodeAt(lineEnd) !== 13
    ) {
      lineEnd += 1;
    }
    let eol = "";
    if (lineEnd < len) {
      if (
        content.charCodeAt(lineEnd) === 13 &&
        lineEnd + 1 < len &&
        content.charCodeAt(lineEnd + 1) === 10
      ) {
        eol = "\r\n";
      } else {
        eol = content[lineEnd]!;
      }
    }
    tokens.push({ text: content.slice(cursor, lineEnd), eol });
    cursor = lineEnd + eol.length;
  }
  return tokens;
}

/**
 * Populates `target` with every exclusion contentHash (both current normalized variants and any
 * matching v2.16.0 legacy `• ` / `0)..200) ` hashes in `legacyCandidateSet`) that would exclude
 * `line`, so capacity compaction NEVER evicts a tombstone protecting retained memory or history.
 */
export function collectLineExclusionProtectionHashes(
  line: string,
  target: Set<string>,
  legacyCandidateSet?: ReadonlySet<string>,
): void {
  const trimmed = line.trim();
  if (!trimmed) return;
  const withoutComment = trimmed.includes("<!--")
    ? trimmed.replace(/\s*<!--[^>]*-->\s*$/u, "").trim()
    : trimmed;
  const strippedBullet = withoutComment.replace(/^(?:[-*+•]\s+|\d+[.)]\s+)/u, "").trim();
  const reflectionBody = DREAM_REFLECTION_PREFIX_RE.test(strippedBullet)
    ? strippedBullet.replace(DREAM_REFLECTION_PREFIX_RE, "").trim()
    : strippedBullet;
  const isTimestampedDaily = /^\[\d{2}:\d{2}:\d{2}\]\s+\([^)]+\)\s+/u.test(strippedBullet);
  const dailyBody = isTimestampedDaily
    ? strippedBullet.replace(/^\[\d{2}:\d{2}:\d{2}\]\s+\([^)]+\)\s+/u, "").trim()
    : strippedBullet;
  const dailyCores =
    isTimestampedDaily && dailyBody.endsWith('"') ? extractDailyCoreCandidates(dailyBody) : [];
  const dailyQuotes =
    isTimestampedDaily && dailyBody.endsWith('"') ? extractDailyQuoteCandidates(dailyBody) : [];
  const seenCores = new Set<string>();
  const addCand = (cand: string) => {
    if (!cand) return;
    for (const h of fingerprintMemoryContentCandidates(cand)) {
      if (h) target.add(h);
    }
    if (legacyCandidateSet && legacyCandidateSet.size > 0) {
      const core = normalizeMemoryBulletKey(cand);
      if (core && !seenCores.has(core)) {
        seenCores.add(core);
        const bulletHash = sha256Hex("pavra-memory-content:• " + core);
        if (legacyCandidateSet.has(bulletHash)) target.add(bulletHash);
        for (let n = 0; n <= 200; n += 1) {
          const numHash = sha256Hex(`pavra-memory-content:${n}) ${core}`);
          if (legacyCandidateSet.has(numHash)) target.add(numHash);
        }
      }
    }
  };
  addCand(trimmed);
  addCand(withoutComment);
  addCand(strippedBullet);
  addCand(reflectionBody);
  addCand(dailyBody);
  for (const core of dailyCores) addCand(core);
  for (const quote of dailyQuotes) {
    addCand(quote);
    target.add(fingerprintDailyQuotePrefix(quote));
  }
}

export function filterExcludedMemoryLines(
  content: string,
  exclusions: ExclusionLookup,
): { readonly content: string; readonly removedCount: number } {
  if (
    (exclusions.contentHashes.size === 0 && exclusions.sourceHandleHashes.size === 0) ||
    !content
  ) {
    return { content, removedCount: 0 };
  }
  const lines = content.split(/\r\n?|\n/u);
  const directExcluded = new Set<number>();
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed.length === 0) continue;
    let excluded = false;
    if (exclusions.contentHashes.size > 0) {
      const withoutComment = trimmed.includes("<!--")
        ? trimmed.replace(/\s*<!--[^>]*-->\s*$/u, "").trim()
        : trimmed;
      const strippedBullet = withoutComment.replace(/^(?:[-*+•]\s+|\d+[.)]\s+)/u, "").trim();
      const reflectionBody = DREAM_REFLECTION_PREFIX_RE.test(strippedBullet)
        ? strippedBullet.replace(DREAM_REFLECTION_PREFIX_RE, "").trim()
        : strippedBullet;
      const isTimestampedDaily = /^\[\d{2}:\d{2}:\d{2}\]\s+\([^)]+\)\s+/u.test(strippedBullet);
      const dailyBody = isTimestampedDaily
        ? strippedBullet.replace(/^\[\d{2}:\d{2}:\d{2}\]\s+\([^)]+\)\s+/u, "").trim()
        : strippedBullet;
      const dailyCores =
        isTimestampedDaily && dailyBody.endsWith('"') ? extractDailyCoreCandidates(dailyBody) : [];
      const dailyQuotes =
        isTimestampedDaily && dailyBody.endsWith('"') ? extractDailyQuoteCandidates(dailyBody) : [];
      const isStructuredDailyOrComment = trimmed !== withoutComment || strippedBullet !== dailyBody;
      // Always check direct O(1) contentHashes on every raw/structural variant, while limiting
      // the 202-prefix legacy v2.16.0 expansion to semantic content bodies so large daily logs
      // never thrash the legacy cache with timestamp/comment wrapper variants.
      const candidateSpecs: Array<{
        readonly text: string;
        readonly allowLegacyScan: boolean;
        readonly isDailyQuote?: boolean;
      }> =
        dailyCores.length > 0 || dailyQuotes.length > 0
          ? [
              { text: trimmed, allowLegacyScan: !isStructuredDailyOrComment },
              { text: withoutComment, allowLegacyScan: !isStructuredDailyOrComment },
              { text: strippedBullet, allowLegacyScan: strippedBullet === dailyBody },
              { text: reflectionBody, allowLegacyScan: strippedBullet === dailyBody },
              { text: dailyBody, allowLegacyScan: true },
              ...dailyCores.map((text) => ({ text, allowLegacyScan: true })),
              ...dailyQuotes.map((text) => ({ text, allowLegacyScan: true, isDailyQuote: true })),
            ]
          : [
              { text: trimmed, allowLegacyScan: !isStructuredDailyOrComment },
              { text: withoutComment, allowLegacyScan: !isStructuredDailyOrComment },
              { text: strippedBullet, allowLegacyScan: strippedBullet === dailyBody },
              { text: reflectionBody, allowLegacyScan: true },
              { text: dailyBody, allowLegacyScan: true },
            ];
      const seenKeys = new Set<string>();
      for (const spec of candidateSpecs) {
        const cand = spec.text;
        if (!cand) continue;
        const legacyKey = normalizeMemoryMatchText(cand);
        const coreKey = normalizeMemoryBulletKey(cand);
        const dedupeKey = `${legacyKey}\0${coreKey}\0${spec.allowLegacyScan ? "1" : "0"}\0${spec.isDailyQuote ? "q" : ""}`;
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);
        if (
          matchesExcludedContentHash(
            cand,
            exclusions.contentHashes,
            spec.allowLegacyScan ? exclusions.legacyContentHashes : EMPTY_STRING_SET,
          ) ||
          (spec.isDailyQuote === true &&
            exclusions.contentHashes.has(fingerprintDailyQuotePrefix(cand)))
        ) {
          excluded = true;
          break;
        }
      }
    }
    if (!excluded && exclusions.sourceHandleHashes.size > 0) {
      const hasClaimHandleExclusion = (rawUuid: string): boolean => {
        const lower = rawUuid.toLowerCase();
        const upper = rawUuid.toUpperCase();
        return (
          exclusions.sourceHandleHashes.has(fingerprintSourceHandle(`claim:${rawUuid}`)) ||
          (lower !== rawUuid &&
            exclusions.sourceHandleHashes.has(fingerprintSourceHandle(`claim:${lower}`))) ||
          (upper !== rawUuid &&
            upper !== lower &&
            exclusions.sourceHandleHashes.has(fingerprintSourceHandle(`claim:${upper}`)))
        );
      };
      const commentMatch = /<!--\s*([^>]+?)\s*-->\s*$/u.exec(trimmed);
      if (commentMatch) {
        for (const rawPart of commentMatch[1]!.split("|")) {
          const part = rawPart.trim();
          if (!part) continue;
          if (exclusions.sourceHandleHashes.has(fingerprintSourceHandle(part))) {
            excluded = true;
            break;
          }
          const claimPart = /^claim:([0-9a-f-]{36})$/iu.exec(part);
          if (claimPart && hasClaimHandleExclusion(claimPart[1]!)) {
            excluded = true;
            break;
          }
          if (
            part.startsWith("message:") &&
            exclusions.sourceHandleHashes.has(
              fingerprintSourceHandle(`chat:${part.slice("message:".length)}`),
            )
          ) {
            excluded = true;
            break;
          }
        }
      }
      if (!excluded) {
        for (const claimMatch of trimmed.matchAll(/\bclaim:([0-9a-f-]{36})\b/giu)) {
          if (hasClaimHandleExclusion(claimMatch[1]!)) {
            excluded = true;
            break;
          }
        }
      }
    }
    if (excluded) {
      directExcluded.add(i);
    }
  }
  if (directExcluded.size === 0) return { content, removedCount: 0 };
  // Never strip only PEM delimiter lines and leave the secret key body exposed!
  const excludedIndices = expandPemBlockLineIndices(lines, directExcluded);
  // Preserve exact original line endings (\r\n / \n / \r), trailing spaces, and final newline
  // on all retained lines so historical scrubbing and rollback never corrupt formatting.
  const tokens = splitLinesPreservingTerminators(content);
  const kept: LineWithTerminator[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (!excludedIndices.has(i)) kept.push(tokens[i]!);
  }
  if (kept.length === 0) {
    return { content: "", removedCount: excludedIndices.size };
  }
  const cleaned = kept.map((tok) => tok.text + tok.eol).join("");
  return { content: cleaned, removedCount: excludedIndices.size };
}
