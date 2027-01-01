// oxlint-disable effecttsgo/node-builtin-import -- Scoped read-only retrieval across MEMORY.md, claims, notes, and optional OpenAI-compatible HTTP endpoints.
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  PavraMemoryClaim,
  PavraMemoryClaimKind,
  PavraMemoryClaimSpeaker,
  PavraRetrievalConfigInput,
  PavraRetrievalEndpointTestResult,
  PavraRetrievalIndexStats,
  PavraRetrievalTestResult,
} from "@t3tools/contracts/pavraMemory";
import { isPavraSideChat } from "@t3tools/contracts/pavraWorkspace";
import { countThreadSearchOccurrences } from "@t3tools/shared/threadSearch";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import {
  assistantHome,
  type Binding,
  ensureLocalDirectory,
  isMissingFileError,
  readPrivateFile,
} from "./assistantHome.ts";
import { assistantWorkspaceStore } from "./assistantWorkspace.ts";
import { chatPinStore } from "./chatPinStore.ts";
import { conversationFile, sharedFile } from "./journalStore.ts";
import {
  buildEmbeddingModelKey,
  decodeFloat32Vector,
  dotCosineNormalized,
  encodeFloat32Vector,
  memoryEmbeddingIndexStore,
  normalizeQueryVector,
  type IndexedVectorEntry,
  type StoredEmbeddingIndex,
} from "./memoryEmbeddingIndex.ts";
import {
  canonicalEvidenceHandleKey,
  claimIdHandleHashes,
  filterExcludedMemoryLines,
  fingerprintMemoryContent,
  fingerprintSourceHandle,
  matchesExcludedContentHash,
  redactMemorySecrets,
  redactMemorySecretsPreservingLines,
  stableSavedExcerptRef,
  textMatchesExclusionLookup,
  type ExclusionLookup,
} from "./memoryRedaction.ts";
import {
  ensureSubdirChain,
  filterOriginScopedMarkdownLines,
  isSafeLibrarySegment,
  isSafeTextNoteFilename,
  readAlignmentSynthesis,
  readDailyMemoryChunks,
  readStandingIdentityFile,
  STANDING_IDENTITY_FILES,
} from "./memoryStandingFiles.ts";
import {
  buildClaimExclusionFilter,
  buildExclusionLookup,
  buildExpiredClaimFingerprint,
  buildExpiredClaimIndex,
  buildOriginExcludedClaimLookup,
  computeEffectiveClaimSalience,
  filterExpiredClaimLinesWithIndex,
  isClaimEffective,
  memoryVersionStore,
  mergeExclusionLookups,
  readExclusionEpoch,
  readMemoryPaused,
  readSideExclusionEpochsMap,
  retrievalConfigFingerprint,
  type ClaimLifecycleEntry,
  type MemoryExclusionsStore,
  type StoredRetrievalConfig,
} from "./memoryVersioning.ts";
import {
  getBindingRevocationGeneration,
  hasInFlightBindingRevocation,
  waitForBindingRevocations,
} from "./memoryWriteCoordinator.ts";

export type RetrievalSourceKind =
  | "memory"
  | "claim"
  | "home_note"
  | "daily_note"
  | "dream_log"
  | "relationship"
  | "playbook"
  | "private_note"
  | "shared_summary"
  | "saved_excerpt"
  | "goal"
  | "result"
  | "chat_history";

export interface ScopedChatHistorySnippet {
  readonly threadId: ThreadId;
  readonly messageId: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly observedAt: string;
  readonly runId?: string | null;
  readonly pairedHandles?: readonly string[];
  readonly pairedTextVariants?: readonly string[];
}

export interface RetrievalDocument {
  readonly ref: string;
  readonly sourceKind: RetrievalSourceKind;
  readonly text: string;
  readonly fullTextForRevalidation?: string;
  readonly observedAt: string;
  readonly speaker: PavraMemoryClaimSpeaker;
  readonly salience: "high" | "medium" | "low";
  readonly effectiveSalience?: number;
  readonly originThreadId?: ThreadId;
  readonly claimKind?: PavraMemoryClaimKind;
  readonly canonicalHandles?: readonly string[];
  readonly exclusionHandles?: readonly string[];
  readonly excludedTextVariants?: readonly string[];
}

async function resolveRetrievalNowMs(
  pinnedNowMs: number | undefined,
  getNowMs: (() => number | Promise<number>) | undefined,
): Promise<number> {
  if (getNowMs) return await getNowMs();
  if (pinnedNowMs !== undefined) return pinnedNowMs;
  return DateTime.toEpochMillis(DateTime.nowUnsafe());
}

const MAX_VERIFIED_CHAT_REFS = 2_048;
const verifiedChatRetrievalRefs = new Map<string, { readonly pairedHandles: readonly string[] }>();

function verifiedChatRefKey(
  stateDir: string,
  bindingId: string,
  threadId: string,
  messageId: string,
): string {
  return `${stateDir}\0${bindingId}\0${threadId}\0${messageId}`;
}

function recordVerifiedChatRetrievalRef(
  stateDir: string,
  bindingId: string,
  threadId: string,
  messageId: string,
  pairedHandles: readonly string[],
): void {
  const key = verifiedChatRefKey(stateDir, bindingId, threadId, messageId);
  if (verifiedChatRetrievalRefs.has(key)) {
    verifiedChatRetrievalRefs.delete(key);
  }
  verifiedChatRetrievalRefs.set(key, { pairedHandles });
  if (verifiedChatRetrievalRefs.size > MAX_VERIFIED_CHAT_REFS) {
    const oldest = verifiedChatRetrievalRefs.keys().next().value;
    if (oldest !== undefined) verifiedChatRetrievalRefs.delete(oldest);
  }
}

export function lookupVerifiedChatRetrievalRef(
  stateDir: string,
  bindingId: string,
  threadId: string,
  messageId: string,
): { readonly pairedHandles: readonly string[] } | null {
  return (
    verifiedChatRetrievalRefs.get(verifiedChatRefKey(stateDir, bindingId, threadId, messageId)) ??
    null
  );
}

export interface RetrievalHit {
  readonly ref: string;
  readonly sourceKind: RetrievalSourceKind;
  readonly score: number;
  readonly observedAt: string;
  readonly speaker: PavraMemoryClaimSpeaker;
  readonly excerpt: string;
  readonly retrievalMode: "lexical" | "hybrid";
}

export interface RetrievalSearchResponse {
  readonly paused: boolean;
  readonly retrievalMode: "lexical" | "hybrid";
  readonly degradedToLexical: boolean;
  readonly results: readonly RetrievalHit[];
}

export interface RetrievalGetResponse {
  readonly paused: boolean;
  readonly found: boolean;
  readonly ref: string;
  readonly sourceKind?: RetrievalSourceKind;
  readonly content: string;
  readonly truncated: boolean;
  readonly totalLines: number;
}

export type RetrievalErrorCode =
  | "invalid_url"
  | "redirect_blocked"
  | "timeout"
  | "http_status"
  | "response_too_large"
  | "invalid_payload"
  | "network_error";

class RetrievalHttpError extends Schema.TaggedError<RetrievalHttpError>()("RetrievalHttpError", {
  code: Schema.Literals([
    "invalid_url",
    "redirect_blocked",
    "timeout",
    "http_status",
    "response_too_large",
    "invalid_payload",
    "network_error",
  ]),
  safeMessage: Schema.String,
}) {}

const isRetrievalHttpError = Schema.is(RetrievalHttpError);

function retrievalHttpError(code: RetrievalErrorCode, safeMessage: string): RetrievalHttpError {
  return new RetrievalHttpError({ code, safeMessage });
}

const RETRIEVAL_HTTP_TIMEOUT_MS = 10_000;
const RETRIEVAL_INDEX_BATCH_TIMEOUT_MS = 15_000;
const EMBEDDING_BATCH_SIZE = 16;
const MAX_HYBRID_CANDIDATES = 24;
const MAX_FUSED_RERANK_CANDIDATES = 24;
const MAX_HYBRID_DOC_CHARS = 1_000;
const CHUNK_OVERLAP_CHARS = 150;
const MAX_CHUNKS_PER_DOC = 8;
const MAX_GET_CHARS = 4_000;
const MAX_HOME_NOTE_FILES = 128;
const MAX_HOME_NOTE_BYTES = 64 * 1024;
const MAX_EMBEDDING_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_RERANK_RESPONSE_BYTES = 512 * 1024;
const MAX_EMBEDDING_DIMENSIONS = 8_192;

function tokenizeBilingual(input: string): string[] {
  const normalized = input
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[‘’]/gu, "'")
    .replace(/[“”]/gu, '"');
  const tokens: string[] = [];

  for (const match of normalized.matchAll(/[a-z0-9][a-z0-9._+-]*/gu)) {
    const token = match[0].replace(/^[._+-]+|[._+-]+$/gu, "");
    if (token.length >= 2 || (token.length === 1 && /[0-9]/u.test(token))) {
      tokens.push(token);
    }
  }

  for (const match of normalized.matchAll(/\p{Script=Han}+/gu)) {
    const run = match[0];
    if (run.length === 1) {
      tokens.push(run);
      continue;
    }
    for (let i = 0; i < run.length; i += 1) {
      tokens.push(run[i]!);
      if (i <= run.length - 2) {
        tokens.push(run.slice(i, i + 2));
      }
    }
  }

  return tokens;
}

function salienceBoost(salience: RetrievalDocument["salience"]): number {
  if (salience === "high") return 1.35;
  if (salience === "medium") return 1.15;
  return 1.0;
}

function recencyBoost(observedAt: string, nowMs: number): number {
  const parsed = Date.parse(observedAt);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0.9;
  const ageDays = Math.max(0, (nowMs - parsed) / (24 * 60 * 60_000));
  return 0.85 + 0.15 * Math.exp(-ageDays / 90);
}

function buildExcerpt(text: string, query: string, maxChars = 320): string {
  const compact = text.trim().replace(/\s+/gu, " ");
  if (compact.length <= maxChars) return compact;
  const lower = compact.toLowerCase();
  const q = query.trim().toLowerCase();
  const idx = q ? lower.indexOf(q) : -1;
  if (idx > 60) {
    const start = Math.max(0, idx - 60);
    return "…" + compact.slice(start, start + maxChars - 2).trimEnd() + "…";
  }
  return compact.slice(0, maxChars - 1).trimEnd() + "…";
}

/**
 * Zero-dependency pure-JS bilingual (ZH/EN) BM25-like lexical scorer with exact phrase
 * bonus, salience boost, speaker boost, and recency decay.
 */
export function scoreLexicalDocuments(
  query: string,
  docs: readonly RetrievalDocument[],
  nowMs: number,
): Array<{ readonly doc: RetrievalDocument; readonly score: number }> {
  const trimmedQuery = query.trim();
  if (!trimmedQuery || docs.length === 0) return [];
  const queryTokens = tokenizeBilingual(trimmedQuery);
  const uniqueQueryTokens = Array.from(new Set(queryTokens));
  if (uniqueQueryTokens.length === 0) return [];

  const docTokenCounts: Array<Map<string, number>> = [];
  const docLengths: number[] = [];
  const df = new Map<string, number>();

  for (const doc of docs) {
    const tokens = tokenizeBilingual(doc.text);
    docLengths.push(tokens.length);
    const counts = new Map<string, number>();
    for (const token of tokens) {
      counts.set(token, (counts.get(token) ?? 0) + 1);
    }
    docTokenCounts.push(counts);
    for (const token of counts.keys()) {
      df.set(token, (df.get(token) ?? 0) + 1);
    }
  }

  const avgdl = docLengths.reduce((sum, len) => sum + len, 0) / Math.max(1, docLengths.length);
  const N = docs.length;
  const k1 = 1.2;
  const b = 0.75;

  const scored: Array<{ readonly doc: RetrievalDocument; readonly score: number }> = [];
  for (let i = 0; i < docs.length; i += 1) {
    const doc = docs[i]!;
    const counts = docTokenCounts[i]!;
    const dl = docLengths[i]!;
    let bm25 = 0;
    for (const term of uniqueQueryTokens) {
      const tf = counts.get(term) ?? 0;
      if (tf === 0) continue;
      const docFreq = df.get(term) ?? 0;
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
      const bigramWeight = term.length >= 2 && /\p{Script=Han}/u.test(term) ? 1.4 : 1.0;
      bm25 +=
        bigramWeight *
        idf *
        ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * dl) / Math.max(1, avgdl))));
    }
    const exactHits = countThreadSearchOccurrences(doc.text, trimmedQuery);
    if (bm25 <= 0 && exactHits === 0) continue;
    const phraseBonus = exactHits > 0 ? 1.5 + Math.min(1.5, exactHits * 0.25) : 0;
    const speakerBoost = doc.speaker === "user" ? 1.15 : 1.0;
    const effectiveSalienceFactor =
      doc.effectiveSalience !== undefined && doc.effectiveSalience > 0
        ? 0.8 + Math.min(1.0, doc.effectiveSalience * 0.55)
        : salienceBoost(doc.salience);
    const score =
      (bm25 + phraseBonus) *
      effectiveSalienceFactor *
      speakerBoost *
      recencyBoost(doc.observedAt, nowMs);
    scored.push({ doc, score });
  }

  scored.sort(
    (a, b) => b.score - a.score || Date.parse(b.doc.observedAt) - Date.parse(a.doc.observedAt),
  );
  return scored;
}

export function validateRetrievalBaseUrl(rawUrl: string): URL | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password || !parsed.hostname) return null;
  return parsed;
}

function retrievalEndpointOrigin(rawUrl: string): string | null {
  return validateRetrievalBaseUrl(rawUrl)?.origin ?? null;
}

/**
 * Resolves the effective API key bound strictly to endpoint origin (scheme + host + port).
 * Changing baseUrl to a different origin NEVER reuses a saved key from the previous origin.
 */
export function resolveOriginBoundApiKey(input: {
  readonly nextBaseUrl: string;
  readonly nextApiKey?: string | undefined;
  readonly clearApiKey?: boolean | undefined;
  readonly savedBaseUrl: string;
  readonly savedApiKey?: string | undefined;
  readonly savedApiKeyOrigin?: string | undefined;
}): { readonly apiKey?: string; readonly apiKeyOrigin?: string } {
  const nextOrigin = retrievalEndpointOrigin(input.nextBaseUrl);
  if (input.clearApiKey) return {};
  const explicitKey = input.nextApiKey?.trim();
  if (explicitKey) {
    return {
      apiKey: explicitKey,
      ...(nextOrigin ? { apiKeyOrigin: nextOrigin } : {}),
    };
  }
  const existingKey = input.savedApiKey?.trim();
  if (!existingKey) return {};
  const boundOrigin = input.savedApiKeyOrigin ?? retrievalEndpointOrigin(input.savedBaseUrl);
  if (nextOrigin !== null && boundOrigin !== null && nextOrigin === boundOrigin) {
    return { apiKey: existingKey, apiKeyOrigin: boundOrigin };
  }
  return {};
}

function endpointUrl(baseUrl: string, suffix: string): string {
  const parsed = validateRetrievalBaseUrl(baseUrl);
  if (!parsed) {
    throw retrievalHttpError("invalid_url", "Provide a valid http:// or https:// base URL.");
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/u, "");
  parsed.pathname = normalizedPath + suffix;
  return parsed.toString();
}

function sanitizeRetrievalError(cause: unknown): {
  readonly code: RetrievalErrorCode;
  readonly message: string;
} {
  if (isRetrievalHttpError(cause)) {
    return { code: cause.code, message: cause.safeMessage };
  }
  if (cause instanceof Error) {
    if (cause.name === "AbortError" || cause.name === "TimeoutError") {
      return { code: "timeout", message: "Retrieval endpoint timed out." };
    }
    if (/redirect/iu.test(cause.message)) {
      return {
        code: "redirect_blocked",
        message: "Redirects are blocked on retrieval endpoints.",
      };
    }
  }
  return { code: "network_error", message: "Could not reach retrieval endpoint." };
}

async function readBoundedJsonResponse(response: Response, maxBytes: number): Promise<unknown> {
  if (response.status >= 300 && response.status < 400) {
    throw retrievalHttpError("redirect_blocked", "Redirects are blocked on retrieval endpoints.");
  }
  if (!response.ok) {
    throw retrievalHttpError("http_status", `Retrieval endpoint returned HTTP ${response.status}.`);
  }
  const declaredLen = response.headers.get("content-length");
  if (declaredLen !== null) {
    const parsedLen = Number(declaredLen);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      throw retrievalHttpError(
        "response_too_large",
        "Retrieval endpoint response exceeded size limit.",
      );
    }
  }

  let rawText: string;
  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw retrievalHttpError(
            "response_too_large",
            "Retrieval endpoint response exceeded size limit.",
          );
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    rawText = new TextDecoder("utf-8").decode(merged);
  } else {
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > maxBytes) {
      throw retrievalHttpError(
        "response_too_large",
        "Retrieval endpoint response exceeded size limit.",
      );
    }
    rawText = new TextDecoder("utf-8").decode(buffer);
  }

  try {
    return JSON.parse(rawText) as unknown;
  } catch {
    // Never include raw JSON parse errors or response body excerpts in error messages.
    throw retrievalHttpError(
      "invalid_payload",
      "Retrieval endpoint returned an invalid JSON payload.",
    );
  }
}

export type RetrievalFetch = typeof globalThis.fetch;

async function fetchEmbeddings(
  endpoint: { readonly baseUrl: string; readonly model: string; readonly apiKey?: string },
  inputs: readonly string[],
  fetchImpl: RetrievalFetch,
  timeoutMs = RETRIEVAL_HTTP_TIMEOUT_MS,
): Promise<number[][]> {
  const url = endpointUrl(endpoint.baseUrl, "/embeddings");
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (endpoint.apiKey?.trim()) headers.Authorization = `Bearer ${endpoint.apiKey.trim()}`;
  const response = await fetchImpl(url, {
    method: "POST",
    headers,
    redirect: "error",
    body: JSON.stringify({ model: endpoint.model.trim() || "default", input: inputs }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = (await readBoundedJsonResponse(response, MAX_EMBEDDING_RESPONSE_BYTES)) as {
    data?: unknown;
  };
  if (!json || typeof json !== "object" || !Array.isArray(json.data)) {
    throw retrievalHttpError("invalid_payload", "Embedding response payload is invalid.");
  }
  if (json.data.length !== inputs.length) {
    throw retrievalHttpError("invalid_payload", "Embedding response count mismatch.");
  }

  const ordered: Array<number[] | undefined> = new Array(inputs.length);
  const seenIndices = new Set<number>();
  let expectedDim: number | null = null;

  for (let i = 0; i < json.data.length; i += 1) {
    const row = json.data[i] as { index?: unknown; embedding?: unknown } | undefined;
    const idx = typeof row?.index === "number" ? row.index : i;
    if (!Number.isInteger(idx) || idx < 0 || idx >= inputs.length || seenIndices.has(idx)) {
      throw retrievalHttpError("invalid_payload", "Embedding response indices are invalid.");
    }
    seenIndices.add(idx);
    if (
      !Array.isArray(row?.embedding) ||
      row.embedding.length === 0 ||
      row.embedding.length > MAX_EMBEDDING_DIMENSIONS ||
      !row.embedding.every((n: unknown): n is number => typeof n === "number" && Number.isFinite(n))
    ) {
      throw retrievalHttpError("invalid_payload", "Embedding response vector is invalid.");
    }
    if (expectedDim === null) expectedDim = row.embedding.length;
    else if (row.embedding.length !== expectedDim) {
      throw retrievalHttpError("invalid_payload", "Embedding dimensions are inconsistent.");
    }
    ordered[idx] = row.embedding;
  }

  if (ordered.some((vec) => !vec)) {
    throw retrievalHttpError("invalid_payload", "Embedding response is missing vectors.");
  }
  return ordered as number[][];
}

async function fetchRerank(
  endpoint: { readonly baseUrl: string; readonly model: string; readonly apiKey?: string },
  query: string,
  documents: readonly string[],
  topN: number,
  fetchImpl: RetrievalFetch,
): Promise<ReadonlyMap<number, number>> {
  const url = endpointUrl(endpoint.baseUrl, "/rerank");
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (endpoint.apiKey?.trim()) headers.Authorization = `Bearer ${endpoint.apiKey.trim()}`;
  const response = await fetchImpl(url, {
    method: "POST",
    headers,
    redirect: "error",
    body: JSON.stringify({
      model: endpoint.model.trim() || "default",
      query,
      documents,
      top_n: topN,
    }),
    signal: AbortSignal.timeout(RETRIEVAL_HTTP_TIMEOUT_MS),
  });
  const json = (await readBoundedJsonResponse(response, MAX_RERANK_RESPONSE_BYTES)) as {
    results?: unknown;
  };
  if (!json || typeof json !== "object" || !Array.isArray(json.results)) {
    throw retrievalHttpError("invalid_payload", "Rerank response payload is invalid.");
  }
  const scores = new Map<number, number>();
  for (const rawRow of json.results) {
    const row = rawRow as
      | { index?: unknown; relevance_score?: unknown; score?: unknown }
      | undefined;
    if (
      typeof row?.index !== "number" ||
      !Number.isInteger(row.index) ||
      row.index < 0 ||
      row.index >= documents.length ||
      scores.has(row.index)
    ) {
      throw retrievalHttpError("invalid_payload", "Rerank response indices are invalid.");
    }
    const score =
      typeof row.relevance_score === "number"
        ? row.relevance_score
        : typeof row.score === "number"
          ? row.score
          : null;
    if (score === null || !Number.isFinite(score)) {
      throw retrievalHttpError("invalid_payload", "Rerank response score is invalid.");
    }
    scores.set(row.index, score);
  }
  return scores;
}

export async function testRetrievalEndpoints(input: {
  readonly target: "embedding" | "rerank" | "both";
  readonly stored: StoredRetrievalConfig;
  readonly override?: PavraRetrievalConfigInput;
  readonly fetchImpl?: RetrievalFetch;
}): Promise<PavraRetrievalTestResult> {
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;
  const resolveEndpoint = (kind: "embedding" | "rerank") => {
    const base = input.stored[kind];
    const next = input.override?.[kind];
    if (!next) {
      const bound = resolveOriginBoundApiKey({
        nextBaseUrl: base.baseUrl,
        savedBaseUrl: base.baseUrl,
        savedApiKey: base.apiKey,
        savedApiKeyOrigin: base.apiKeyOrigin,
      });
      return {
        enabled: base.enabled,
        baseUrl: base.baseUrl.trim(),
        model: base.model.trim(),
        ...(bound.apiKey ? { apiKey: bound.apiKey } : {}),
      };
    }
    const bound = resolveOriginBoundApiKey({
      nextBaseUrl: next.baseUrl.trim(),
      nextApiKey: next.apiKey,
      clearApiKey: next.clearApiKey,
      savedBaseUrl: base.baseUrl,
      savedApiKey: base.apiKey,
      savedApiKeyOrigin: base.apiKeyOrigin,
    });
    return {
      enabled: next.enabled,
      baseUrl: next.baseUrl.trim(),
      model: next.model.trim(),
      ...(bound.apiKey ? { apiKey: bound.apiKey } : {}),
    };
  };

  const runTest = async (
    kind: "embedding" | "rerank",
  ): Promise<PavraRetrievalEndpointTestResult> => {
    const endpoint = resolveEndpoint(kind);
    const start = performance.now();
    if (!validateRetrievalBaseUrl(endpoint.baseUrl)) {
      return {
        ok: false,
        latencyMs: 0,
        errorCode: "invalid_url",
        message: "Provide a valid http:// or https:// base URL.",
      };
    }
    try {
      if (kind === "embedding") {
        const vectors = await fetchEmbeddings(endpoint, ["pavra retrieval probe"], fetchImpl);
        return {
          ok: true,
          latencyMs: Math.max(0, Math.round(performance.now() - start)),
          message: `OK (dim=${vectors[0]?.length ?? 0})`,
        };
      }
      const probeDocs = ["pavra memory retrieval test", "unrelated weather note"];
      const scores = await fetchRerank(
        endpoint,
        "pavra memory",
        probeDocs,
        probeDocs.length,
        fetchImpl,
      );
      const allCovered =
        scores.size === probeDocs.length &&
        probeDocs.every((_, idx) => {
          const score = scores.get(idx);
          return typeof score === "number" && Number.isFinite(score);
        });
      if (!allCovered) {
        return {
          ok: false,
          latencyMs: Math.max(0, Math.round(performance.now() - start)),
          errorCode: "invalid_payload",
          message:
            scores.size === 0
              ? "Endpoint returned no scores."
              : "Endpoint returned incomplete rerank scores.",
        };
      }
      return {
        ok: true,
        latencyMs: Math.max(0, Math.round(performance.now() - start)),
        message: `OK (${scores.size} scored)`,
      };
    } catch (cause) {
      const sanitized = sanitizeRetrievalError(cause);
      return {
        ok: false,
        latencyMs: Math.max(0, Math.round(performance.now() - start)),
        errorCode: sanitized.code,
        message: sanitized.message,
      };
    }
  };

  let testEmbedding = input.target === "embedding";
  let testRerank = input.target === "rerank";
  if (input.target === "both") {
    const embEp = resolveEndpoint("embedding");
    const rerankEp = resolveEndpoint("rerank");
    testEmbedding = embEp.enabled || embEp.baseUrl.length > 0;
    testRerank = rerankEp.enabled || rerankEp.baseUrl.length > 0;
    if (!testEmbedding && !testRerank) {
      // Neither endpoint is configured yet: surface a single clear validation message.
      testEmbedding = true;
    }
  }

  const embedding = testEmbedding ? await runTest("embedding") : undefined;
  const rerank = testRerank ? await runTest("rerank") : undefined;
  return {
    ...(embedding ? { embedding } : {}),
    ...(rerank ? { rerank } : {}),
  };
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

/**
 * Normalizes rerank scores into [0, 1].
 * Known cross-encoder logit models (bge-reranker, ms-marco, gte-rerank, jina-rerank, cross-encoder)
 * ALWAYS use deterministic logistic sigmoid so an identical logit never changes score based on
 * unrelated batch neighbors. Unknown endpoints fall back to sigmoid if any score falls outside [0,1].
 */
export function normalizeRerankScores(
  rawScores: ReadonlyMap<number, number>,
  modelName?: string,
): ReadonlyMap<number, number> {
  const isKnownLogitModel =
    modelName !== undefined &&
    /bge-reranker|cross-encoder|ms-marco|gte-rerank|jina-rerank/iu.test(modelName);
  let useSigmoid = isKnownLogitModel;
  if (!useSigmoid) {
    for (const score of rawScores.values()) {
      if (score < 0 || score > 1) {
        useSigmoid = true;
        break;
      }
    }
  }
  if (!useSigmoid) return rawScores;
  const normalized = new Map<number, number>();
  for (const [idx, raw] of rawScores) {
    const clamped = Math.max(-40, Math.min(40, raw));
    normalized.set(idx, 1 / (1 + Math.exp(-clamped)));
  }
  return normalized;
}

function chunkTextForEmbedding(text: string): readonly string[] {
  const clean = text.trim();
  if (!clean) return [];
  if (clean.length <= MAX_HYBRID_DOC_CHARS) return [clean];
  const chunks: string[] = [];
  const step = Math.max(200, MAX_HYBRID_DOC_CHARS - CHUNK_OVERLAP_CHARS);
  for (let start = 0; start < clean.length && chunks.length < MAX_CHUNKS_PER_DOC; start += step) {
    const slice = clean.slice(start, start + MAX_HYBRID_DOC_CHARS).trim();
    if (slice) chunks.push(slice);
    if (start + MAX_HYBRID_DOC_CHARS >= clean.length) break;
  }
  return chunks;
}

function isDocumentExcluded(doc: RetrievalDocument, exclusions: ExclusionLookup): boolean {
  if (
    matchesExcludedContentHash(doc.text, exclusions.contentHashes, exclusions.legacyContentHashes)
  ) {
    return true;
  }
  if (
    !/^memory:L\d+$/u.test(doc.ref) &&
    exclusions.sourceHandleHashes.has(fingerprintSourceHandle(doc.ref))
  ) {
    return true;
  }
  if (doc.canonicalHandles) {
    for (const handle of doc.canonicalHandles) {
      if (/^memory:L\d+$/u.test(handle)) continue;
      if (exclusions.sourceHandleHashes.has(fingerprintSourceHandle(handle))) return true;
    }
  }
  if (doc.exclusionHandles) {
    for (const handle of doc.exclusionHandles) {
      if (/^memory:L\d+$/u.test(handle)) continue;
      if (exclusions.sourceHandleHashes.has(fingerprintSourceHandle(handle))) return true;
    }
  }
  if (doc.excludedTextVariants) {
    for (const variant of doc.excludedTextVariants) {
      if (
        matchesExcludedContentHash(
          variant,
          exclusions.contentHashes,
          exclusions.legacyContentHashes,
        )
      ) {
        return true;
      }
      if (filterExcludedMemoryLines(variant, exclusions).removedCount > 0) return true;
    }
  }
  // Line-level scrub check catches multiline home notes, standing files, daily entries, and chat turns!
  if (filterExcludedMemoryLines(doc.text, exclusions).removedCount > 0) return true;
  return false;
}

function sameSideEpochMap(
  left: ReadonlyMap<string, number> | null,
  right: ReadonlyMap<string, number> | null,
): boolean {
  if (!left || !right) return false;
  if (left.size !== right.size) return false;
  for (const [k, v] of left) {
    if (right.get(k) !== v) return false;
  }
  return true;
}

/**
 * Authoritative live security fence checked before every outbound embedding batch, before rerank,
 * and before returning results on both lexical and hybrid search/get paths.
 * Verifies live binding, !memoryPaused, live workspace chat ownership & archive state, live pin
 * tombstones, optional live thread/project ownership, and per-origin-thread Forget exclusions.
 */
function isSharedPersonalMemoryDoc(
  doc: Pick<RetrievalDocument, "sourceKind" | "originThreadId">,
  callerThreadId: ThreadId,
): boolean {
  if (doc.originThreadId !== undefined && doc.originThreadId !== callerThreadId) {
    return true;
  }
  return (
    doc.sourceKind === "memory" ||
    doc.sourceKind === "claim" ||
    doc.sourceKind === "home_note" ||
    doc.sourceKind === "dream_log" ||
    doc.sourceKind === "relationship" ||
    doc.sourceKind === "playbook" ||
    doc.sourceKind === "shared_summary" ||
    doc.sourceKind === "saved_excerpt" ||
    doc.sourceKind === "goal"
  );
}

type SideThreadLiveState = "active" | "archived" | "retired";

function isSharedPersonalRef(
  ref: string,
  originThreadId: ThreadId | undefined,
  callerThreadId: ThreadId,
): boolean {
  if (originThreadId !== undefined && originThreadId !== callerThreadId) {
    return true;
  }
  return (
    ref === "memory" ||
    ref.startsWith("memory:") ||
    ref.startsWith("standing:") ||
    ref.startsWith("dream:") ||
    ref.startsWith("dream_log:") ||
    ref.startsWith("dreams/") ||
    ref.startsWith("relationship:") ||
    ref.startsWith("playbook:") ||
    ref.startsWith("playbooks/") ||
    ref.startsWith("synthesis:") ||
    ref.startsWith("claim:") ||
    ref.startsWith("home_note:") ||
    ref.startsWith("shared_summary:") ||
    ref.startsWith("saved_excerpt:") ||
    ref.startsWith("goal:")
  );
}

function isClaimNotExpiredForExplain(
  claim: PavraMemoryClaim,
  nowMs: number,
  expiredIndex: ReturnType<typeof buildExpiredClaimIndex>,
): boolean {
  if (claim.status === "expired") return false;
  if (claim.validUntil) {
    const expiryMs = Date.parse(claim.validUntil);
    if (Number.isFinite(expiryMs) && expiryMs <= nowMs) return false;
  }
  if (expiredIndex.expiredClaimIds.has(claim.claimId.toLowerCase())) return false;
  return true;
}

function isAnyQueryExcluded(queries: readonly string[], lookup: ExclusionLookup): boolean {
  for (const queryText of queries) {
    const trimmed = queryText.trim();
    if (!trimmed) continue;
    if (
      matchesExcludedContentHash(trimmed, lookup.contentHashes, lookup.legacyContentHashes) ||
      filterExcludedMemoryLines(trimmed, lookup).removedCount > 0
    ) {
      return true;
    }
  }
  return false;
}

async function filterLiveAuthorizedDocs(input: {
  readonly stateDir: string;
  readonly binding: Binding;
  readonly callerThreadId: ThreadId;
  readonly callerArchived?: boolean;
  readonly docs: readonly RetrievalDocument[];
  readonly nowMs?: number;
  readonly getNowMs?: () => number | Promise<number>;
  readonly expectedConfig?: { readonly revision: number; readonly fingerprint: string };
  readonly expectedExclusions?: {
    readonly mainEpoch: number;
    readonly sideEpochs: ReadonlyMap<string, number> | null;
  };
  readonly outboundQueries?: readonly string[];
  readonly isBindingLive?: () => Promise<boolean>;
  readonly isSideThreadLive?: (threadId: ThreadId) => Promise<boolean>;
  readonly resolveSideThreadState?: (threadId: ThreadId) => Promise<SideThreadLiveState>;
}): Promise<{
  readonly paused: boolean;
  readonly invalidated: boolean;
  readonly callerArchived?: boolean;
  readonly authorizedRevocationGen?: number;
  readonly docs: readonly RetrievalDocument[];
}> {
  if (await readMemoryPaused(input.stateDir, input.binding.id)) {
    return { paused: true, invalidated: true, docs: [] };
  }
  try {
    const isSideCaller =
      isPavraSideChat(input.callerThreadId) && input.callerThreadId !== input.binding.threadId;
    const versionStore = memoryVersionStore(input.stateDir);

    // 0. Run early retrieval-config and live-binding checks FIRST, then resolve the clock BEFORE
    // side-chat ownership callbacks and disk reads so both expiry during `isBindingLive` AND
    // archival during async `getNowMs()` are observed before any outbound dispatch.
    if (input.expectedConfig) {
      const earlyConfig = await versionStore.readRetrievalConfigSafe(input.binding.id);
      if (
        earlyConfig.corrupted ||
        (earlyConfig.config.configRevision ?? 0) !== input.expectedConfig.revision ||
        retrievalConfigFingerprint(earlyConfig.config) !== input.expectedConfig.fingerprint
      ) {
        return { paused: false, invalidated: true, docs: [] };
      }
    }
    if (input.isBindingLive && !(await input.isBindingLive())) {
      return { paused: false, invalidated: true, docs: [] };
    }
    const effectiveNowMs = await resolveRetrievalNowMs(input.nowMs, input.getNowMs);

    // 1. Run ALL side-chat ownership callbacks FIRST so any pause, Forget, config revocation,
    // archive, or side deletion completed during authorization is observed by Phase 2 disk reads!
    const siblingSideIds = new Set<ThreadId>();
    for (const doc of input.docs) {
      if (
        doc.originThreadId &&
        doc.originThreadId !== input.callerThreadId &&
        isPavraSideChat(doc.originThreadId) &&
        doc.originThreadId !== input.binding.threadId
      ) {
        siblingSideIds.add(doc.originThreadId);
      }
    }
    const sideLiveState = new Map<string, SideThreadLiveState>();
    // Resolve sibling origins FIRST and caller LAST so any caller archival/deletion occurring
    // while awaiting sibling authorization is observed before filtering shared documents.
    if (input.resolveSideThreadState) {
      for (const tid of siblingSideIds) {
        const state = await input.resolveSideThreadState(tid).catch(() => "retired" as const);
        sideLiveState.set(tid, state);
      }
      if (isSideCaller) {
        const callerState = await input
          .resolveSideThreadState(input.callerThreadId)
          .catch(() => "retired" as const);
        sideLiveState.set(input.callerThreadId, callerState);
      }
    } else if (input.isSideThreadLive) {
      for (const tid of siblingSideIds) {
        const ok = await input.isSideThreadLive(tid).catch(() => false);
        sideLiveState.set(tid, ok ? "active" : "retired");
      }
      if (isSideCaller) {
        const ok = await input.isSideThreadLive(input.callerThreadId).catch(() => false);
        sideLiveState.set(input.callerThreadId, ok ? "active" : "retired");
      }
    }

    // 2. AFTER the final async ownership callback resolves, take a revocation-consistent
    // snapshot across ALL disk state (config, pause, binding, workspace, pins, exclusions/epochs,
    // claims/claimMeta). If any revocation writer starts or completes while slower parallel reads
    // (e.g. large claim-meta.json) are in flight, wait and re-read until the snapshot is stable.
    const MAX_SNAPSHOT_ATTEMPTS = 4;
    for (let attempt = 0; attempt < MAX_SNAPSHOT_ATTEMPTS; attempt += 1) {
      await waitForBindingRevocations(input.stateDir, input.binding.id);
      const genBeforeReads = getBindingRevocationGeneration(input.stateDir, input.binding.id);
      const [claimsStore, claimMetaEntries] = await Promise.all([
        versionStore.readAllClaims(input.binding.id),
        versionStore.readClaimMetaEntries(input.binding.id),
      ]);
      await waitForBindingRevocations(input.stateDir, input.binding.id);
      const [
        configCheck,
        pausedNow,
        liveBinding,
        workspace,
        pinState,
        exclusionsStore,
        mainEpochNow,
        sideEpochsNow,
      ] = await Promise.all([
        input.expectedConfig
          ? versionStore.readRetrievalConfigSafe(input.binding.id)
          : Promise.resolve(null),
        readMemoryPaused(input.stateDir, input.binding.id),
        assistantHome(input.stateDir, "personal").readBinding(),
        assistantWorkspaceStore(input.stateDir).read(input.binding),
        chatPinStore(input.stateDir).read(input.binding.id),
        versionStore.readExclusions(input.binding.id),
        input.expectedExclusions
          ? readExclusionEpoch(input.stateDir, input.binding.id)
          : Promise.resolve(null),
        input.expectedExclusions
          ? readSideExclusionEpochsMap(input.stateDir, input.binding.id)
          : Promise.resolve(null),
      ]);
      if (
        hasInFlightBindingRevocation(input.stateDir, input.binding.id) ||
        getBindingRevocationGeneration(input.stateDir, input.binding.id) !== genBeforeReads
      ) {
        continue;
      }
      if (pausedNow) {
        return { paused: true, invalidated: true, docs: [] };
      }
      if (
        !liveBinding ||
        liveBinding.id !== input.binding.id ||
        liveBinding.threadId !== input.binding.threadId ||
        (input.binding.launched && !liveBinding.launched)
      ) {
        return { paused: false, invalidated: true, docs: [] };
      }
      // Match legacy side chats by exact threadId casing so uppercase/lowercase UUID siblings
      // never collide in isolation or deletion checks.
      const deletedSet = new Set(pinState.deletedThreadIds);
      const chatById = new Map(workspace.chats.map((chat) => [chat.threadId, chat] as const));
      const callerLiveState = sideLiveState.get(input.callerThreadId);
      const callerIsArchivedSide =
        isSideCaller &&
        (input.callerArchived === true ||
          callerLiveState === "archived" ||
          chatById.get(input.callerThreadId)?.archived === true);
      const isSideAuthorized = (tid: ThreadId): boolean => {
        if (deletedSet.has(tid)) return false;
        const entry = chatById.get(tid);
        if (!entry) return false;
        if (tid !== input.callerThreadId && entry.archived) return false;
        if (input.resolveSideThreadState) {
          const state = sideLiveState.get(tid);
          return tid === input.callerThreadId
            ? state === "active" || state === "archived"
            : state === "active";
        }
        if (input.isSideThreadLive && sideLiveState.get(tid) !== "active") return false;
        return true;
      };
      if (isSideCaller && !isSideAuthorized(input.callerThreadId)) {
        return { paused: false, invalidated: true, docs: [] };
      }
      if (
        !callerIsArchivedSide &&
        input.expectedConfig &&
        (!configCheck ||
          configCheck.corrupted ||
          (configCheck.config.configRevision ?? 0) !== input.expectedConfig.revision ||
          retrievalConfigFingerprint(configCheck.config) !== input.expectedConfig.fingerprint)
      ) {
        return { paused: false, invalidated: true, docs: [] };
      }
      if (
        !callerIsArchivedSide &&
        input.expectedExclusions &&
        (mainEpochNow !== input.expectedExclusions.mainEpoch ||
          !sameSideEpochMap(sideEpochsNow, input.expectedExclusions.sideEpochs))
      ) {
        return { paused: false, invalidated: true, docs: [] };
      }
      const lookupCache = new Map<string, ExclusionLookup>();
      const lookupForOrigin = (originTid: ThreadId | undefined): ExclusionLookup => {
        const scopeTid = originTid ?? input.callerThreadId;
        let cached = lookupCache.get(scopeTid);
        if (!cached) {
          cached = buildExclusionLookup(exclusionsStore, scopeTid);
          lookupCache.set(scopeTid, cached);
        }
        return cached;
      };
      const callerLookup = lookupForOrigin(input.callerThreadId);
      if (!callerIsArchivedSide && input.outboundQueries && input.outboundQueries.length > 0) {
        if (isAnyQueryExcluded(input.outboundQueries, callerLookup)) {
          return { paused: false, invalidated: true, docs: [] };
        }
        if (isSideCaller) {
          const mainLookup = lookupForOrigin(input.binding.threadId);
          if (isAnyQueryExcluded(input.outboundQueries, mainLookup)) {
            return { paused: false, invalidated: true, docs: [] };
          }
        }
      }
      const expiredIndex =
        claimsStore && claimMetaEntries
          ? buildExpiredClaimIndex(claimsStore.claims, effectiveNowMs, claimMetaEntries)
          : null;
      const originExcludedLookup = claimsStore
        ? buildOriginExcludedClaimLookup({
            claims: claimsStore.claims,
            exclusionsStore,
            callerThreadId: input.callerThreadId,
            nowMs: effectiveNowMs,
          })
        : null;
      const hasOriginExcluded =
        originExcludedLookup !== null &&
        (originExcludedLookup.contentHashes.size > 0 ||
          originExcludedLookup.sourceHandleHashes.size > 0);
      const inactiveSideThreads = new Set<string>(pinState.deletedThreadIds);
      for (const chat of workspace.chats) {
        if (chat.archived && chat.threadId !== input.binding.threadId) {
          inactiveSideThreads.add(chat.threadId);
        }
      }
      const kept: RetrievalDocument[] = [];
      for (const doc of input.docs) {
        if (callerIsArchivedSide && isSharedPersonalMemoryDoc(doc, input.callerThreadId)) {
          continue;
        }
        if (
          doc.originThreadId &&
          isPavraSideChat(doc.originThreadId) &&
          doc.originThreadId !== input.binding.threadId
        ) {
          if (!isSideAuthorized(doc.originThreadId)) continue;
        }
        if (isDocumentExcluded(doc, lookupForOrigin(doc.originThreadId))) continue;
        if (
          doc.originThreadId !== undefined &&
          doc.originThreadId !== input.callerThreadId &&
          isDocumentExcluded(doc, callerLookup)
        ) {
          continue;
        }
        let nextDoc = doc;
        if (
          doc.sourceKind === "dream_log" ||
          doc.sourceKind === "relationship" ||
          doc.sourceKind === "playbook"
        ) {
          const baseText = doc.fullTextForRevalidation ?? doc.text;
          const originRes = filterOriginScopedMarkdownLines(baseText, {
            inactiveSideThreads,
            exclusionsStore,
            mainExclusions: callerLookup,
            pruneEmptySubheadings: doc.sourceKind === "dream_log",
          });
          const exclRes = filterExcludedMemoryLines(originRes.content, callerLookup);
          let nextFull = exclRes.content;
          if (hasOriginExcluded && originExcludedLookup) {
            nextFull = filterExcludedMemoryLines(nextFull, originExcludedLookup).content;
          }
          if (expiredIndex && !expiredIndex.isEmpty) {
            nextFull = filterExpiredClaimLinesWithIndex(nextFull, expiredIndex).content;
          }
          // Line-level token/CJK span exclusion check so forgotten phrases never survive in
          // dream reflections, relationship profiles, or playbooks.
          const spanFilteredLines = nextFull.split(/\r\n?|\n/u).filter((line) => {
            const trimmed = line.trim();
            if (!trimmed || /^#{1,4}\s+/u.test(trimmed)) return true;
            const body = trimmed.replace(/\s*<!--[^>]*-->\s*$/u, "").trim();
            return !textMatchesExclusionLookup(body, callerLookup);
          });
          const bodyOnly = spanFilteredLines
            .map((l) => l.replace(/\s*<!--[^>]*-->\s*$/u, "").trimEnd())
            .join("\n")
            .trim();
          const hasNonHeadingBody = bodyOnly
            .split(/\r\n?|\n/u)
            .some((l) => l.trim().length > 0 && !/^#{1,4}\s+/u.test(l.trim()));
          if (!hasNonHeadingBody) continue;
          const nextText = redactMemorySecrets(bodyOnly).text.slice(0, 6_000).trim();
          if (!nextText) continue;
          nextDoc = {
            ...doc,
            text: nextText,
            ...(nextFull !== baseText ? { fullTextForRevalidation: nextFull } : {}),
          };
          kept.push(nextDoc);
          continue;
        }
        if (hasOriginExcluded && originExcludedLookup) {
          if (doc.sourceKind === "claim") {
            if (isDocumentExcluded(doc, originExcludedLookup)) continue;
          } else if (doc.ref === "dream:ALIGNMENT_SYNTHESIS.md") {
            const originRes = filterExcludedMemoryLines(doc.text, originExcludedLookup);
            if (originRes.removedCount > 0) {
              const nextText = originRes.content.trim();
              if (!nextText) continue;
              nextDoc = { ...doc, text: nextText };
            }
          } else if (doc.sourceKind === "memory" && doc.ref.startsWith("memory:L")) {
            if (isDocumentExcluded(doc, originExcludedLookup)) continue;
          }
        }
        if (expiredIndex && !expiredIndex.isEmpty) {
          if (doc.sourceKind === "claim") {
            const cid = doc.ref.slice("claim:".length).toLowerCase();
            if (expiredIndex.expiredClaimIds.has(cid)) continue;
          } else if (doc.sourceKind === "daily_note") {
            const handleExpired = (doc.canonicalHandles ?? []).some((h) => {
              if (!/^claim:/iu.test(h)) return false;
              return expiredIndex.expiredClaimIds.has(h.slice("claim:".length).toLowerCase());
            });
            if (handleExpired) continue;
            if (filterExpiredClaimLinesWithIndex(doc.text, expiredIndex).removedCount > 0) continue;
          } else if (doc.sourceKind === "home_note" || doc.ref.startsWith("standing:")) {
            const baseText = doc.fullTextForRevalidation ?? doc.text;
            const expRes = filterExpiredClaimLinesWithIndex(baseText, expiredIndex, {
              explicitClaimIdOnly: true,
            });
            if (expRes.removedCount > 0) {
              const nextFull = expRes.content.trim();
              const nextText = nextFull.slice(0, 6_000).trim();
              if (!nextText) continue;
              nextDoc = {
                ...doc,
                text: nextText,
                ...(nextFull.length > 6_000 ? { fullTextForRevalidation: nextFull } : {}),
              };
            }
          } else if (doc.sourceKind === "memory") {
            const expRes = filterExpiredClaimLinesWithIndex(doc.text, expiredIndex);
            if (expRes.removedCount > 0) {
              const nextText = expRes.content.trim();
              if (!nextText) continue;
              nextDoc = { ...doc, text: nextText };
            }
          }
        }
        kept.push(nextDoc);
      }
      return {
        paused: false,
        invalidated: false,
        ...(callerIsArchivedSide ? { callerArchived: true } : {}),
        authorizedRevocationGen: genBeforeReads,
        docs: kept,
      };
    }
    return { paused: false, invalidated: true, docs: [] };
  } catch {
    return { paused: false, invalidated: true, docs: [] };
  }
}

// Scoped document loader: both main and active side chats can search non-forgotten, non-expired
// memory/claims/standing/daily/shared/goal/chat history, while strictly blocking deleted/archived
// sibling chats, Forget tombstones, expired claims, and other chats' private notes.
async function loadScopedMemoryDocuments(input: {
  readonly stateDir: string;
  readonly binding: Binding;
  readonly threadId: ThreadId;
  readonly callerArchived?: boolean;
  readonly kinds?: readonly RetrievalSourceKind[];
  readonly nowMs?: number;
  readonly nowIso?: string;
  readonly chatHistory?: readonly ScopedChatHistorySnippet[];
  readonly authorizedSideThreadIds?: readonly ThreadId[];
}): Promise<readonly RetrievalDocument[]> {
  const { stateDir, binding, threadId } = input;
  const nowMs = input.nowMs ?? DateTime.toEpochMillis(DateTime.nowUnsafe());
  const isSide = isPavraSideChat(threadId) && threadId !== binding.threadId;
  const allowedKinds = input.kinds?.length ? new Set(input.kinds) : null;
  const wants = (kind: RetrievalSourceKind) => !allowedKinds || allowedKinds.has(kind);
  const docs: RetrievalDocument[] = [];
  const home = assistantHome(stateDir, "personal");
  const versionStore = memoryVersionStore(stateDir);
  const [workspace, pinState, privateConv, shared, exclusionsStore] = await Promise.all([
    assistantWorkspaceStore(stateDir).read(binding),
    chatPinStore(stateDir)
      .read(binding.id)
      .catch(() => ({
        version: 1 as const,
        bindingId: binding.id,
        pinnedThreadIds: [],
        deletedThreadIds: [],
      })),
    conversationFile(stateDir, binding, threadId).read(),
    sharedFile(stateDir, binding).read(),
    versionStore.readExclusions(binding.id),
  ]);
  const deletedThreadSet = new Set(pinState.deletedThreadIds);
  const callerSideEntry = isSide
    ? workspace.chats.find((chat) => chat.threadId === threadId)
    : undefined;
  const allowSharedPersonalMemory = !(
    isSide &&
    (input.callerArchived === true ||
      deletedThreadSet.has(threadId) ||
      !callerSideEntry ||
      callerSideEntry.archived)
  );
  const activeSideChatIds = new Set(
    workspace.chats
      .filter((chat) => !chat.archived && !deletedThreadSet.has(chat.threadId))
      .map((chat) => chat.threadId),
  );
  const authorizedSideSet = allowSharedPersonalMemory
    ? new Set(
        (input.authorizedSideThreadIds ?? []).filter(
          (id) => id !== threadId && activeSideChatIds.has(id),
        ),
      )
    : new Set<ThreadId>();
  const exclusions = buildExclusionLookup(exclusionsStore, threadId);
  const claimExcluded = buildClaimExclusionFilter(exclusionsStore, threadId);

  const redactSafe = (raw: string): string => redactMemorySecrets(raw).text;

  const inactiveClaimIds = new Set<string>();
  const inactiveSideThreads = new Set<string>(pinState.deletedThreadIds);
  for (const chat of workspace.chats) {
    if (chat.archived && chat.threadId !== binding.threadId) {
      inactiveSideThreads.add(chat.threadId);
    }
  }
  if (allowSharedPersonalMemory) {
    const [claimsForStatus, claimMetaEntries, claimLifecycle] = await Promise.all([
      versionStore.readAllClaims(binding.id),
      versionStore.readClaimMetaEntries(binding.id),
      versionStore.readClaimLifecycle(binding.id),
    ]);
    for (const claim of claimsForStatus.claims) {
      if (!isClaimEffective(claim, nowMs) || claimExcluded(claim)) {
        inactiveClaimIds.add(claim.claimId.toLowerCase());
      }
    }
    for (const meta of claimMetaEntries) {
      const expiresAt = meta.validUntil ? Date.parse(meta.validUntil) : Number.NaN;
      const metaExcluded =
        claimIdHandleHashes(meta.claimId).some((h) => exclusions.sourceHandleHashes.has(h)) ||
        (meta.textHash !== undefined && exclusions.contentHashes.has(meta.textHash)) ||
        (meta.bulletTextHash !== undefined && exclusions.contentHashes.has(meta.bulletTextHash));
      if (
        meta.expired === true ||
        (Number.isFinite(expiresAt) && expiresAt <= nowMs) ||
        metaExcluded
      ) {
        inactiveClaimIds.add(meta.claimId.toLowerCase());
      }
    }
    const expiredFullIndex = buildExpiredClaimIndex(
      claimsForStatus.claims,
      nowMs,
      claimMetaEntries,
    );
    const memoryExclusions = mergeExclusionLookups(
      exclusions,
      buildOriginExcludedClaimLookup({
        claims: claimsForStatus.claims,
        exclusionsStore,
        callerThreadId: threadId,
        nowMs,
      }),
    );
    if (wants("memory")) {
      try {
        const mem = await home.readMemory(binding);
        // Redact complete MEMORY.md BEFORE splitting lines so multiline secrets (PEM private keys)
        // are stripped cleanly while preserving exact 1-based line numbers for `memory:L<n>`!
        const rawLines = mem.content.split(/\r\n?|\n/u);
        const redactedLines = redactMemorySecretsPreservingLines(mem.content).text.split(
          /\r\n?|\n/u,
        );
        const fallbackAt = input.nowIso ?? DateTime.formatIso(DateTime.nowUnsafe());
        for (let i = 0; i < rawLines.length; i += 1) {
          const rawLine = rawLines[i]!.trim();
          const safeLine = (redactedLines[i] ?? "").trim();
          if (!rawLine || !safeLine) continue;
          if (
            matchesExcludedContentHash(
              rawLine,
              memoryExclusions.contentHashes,
              memoryExclusions.legacyContentHashes,
            ) ||
            matchesExcludedContentHash(
              safeLine,
              memoryExclusions.contentHashes,
              memoryExclusions.legacyContentHashes,
            ) ||
            filterExcludedMemoryLines(rawLine, memoryExclusions).removedCount > 0 ||
            filterExcludedMemoryLines(safeLine, memoryExclusions).removedCount > 0
          ) {
            continue;
          }
          if (filterExpiredClaimLinesWithIndex(rawLine, expiredFullIndex).removedCount > 0) {
            continue;
          }
          docs.push({
            ref: `memory:L${i + 1}`,
            sourceKind: "memory",
            text: safeLine,
            observedAt: fallbackAt,
            speaker: "user",
            salience: "high",
            originThreadId: binding.threadId,
            canonicalHandles: [`memory:L${i + 1}`],
            excludedTextVariants: [rawLine],
          });
        }
      } catch {
        // Ignore unreadable memory here; caller validates separately.
      }

      // Include standing identity files & alignment synthesis when non-empty (always redacted
      // before outbound retrieval even if edited externally on disk!).
      const homeDirForStanding = home.directory(binding);
      for (const fileName of STANDING_IDENTITY_FILES) {
        try {
          const standing = await readStandingIdentityFile({
            stateDir,
            binding,
            fileName,
            exclusions,
            expiredIndex: expiredFullIndex,
          });
          if (!standing.exists || !standing.content.trim()) continue;
          let fullRawForRevalidation = standing.content;
          if (standing.truncated === true) {
            try {
              const rawFull = await readPrivateFile(NodePath.join(homeDirForStanding, fileName), {
                maxBytes: MAX_HOME_NOTE_BYTES,
              });
              const exclFiltered = filterExcludedMemoryLines(rawFull, exclusions).content;
              fullRawForRevalidation = filterExpiredClaimLinesWithIndex(
                exclFiltered,
                expiredFullIndex,
                { explicitClaimIdOnly: true },
              ).content;
            } catch {
              // Fall back to bounded standing content when file exceeds MAX_HOME_NOTE_BYTES.
            }
          }
          const fullSafeText = redactSafe(fullRawForRevalidation).trim();
          const safeText = fullSafeText.slice(0, 6_000).trim();
          if (!safeText) continue;
          docs.push({
            ref: `standing:${fileName}`,
            sourceKind: "memory",
            text: safeText,
            ...(fullSafeText.length > 6_000 ? { fullTextForRevalidation: fullSafeText } : {}),
            observedAt:
              standing.updatedAt ?? input.nowIso ?? DateTime.formatIso(DateTime.nowUnsafe()),
            speaker: "user",
            salience: "high",
            canonicalHandles: [`standing:${fileName}`],
            excludedTextVariants: [fullRawForRevalidation],
          });
        } catch {
          // Ignore unreadable standing file safely.
        }
      }
      try {
        const rawSynthesis = await readAlignmentSynthesis({
          stateDir,
          binding,
          exclusions: memoryExclusions,
          claims: claimsForStatus.claims,
          expiredIndex: expiredFullIndex,
          nowMs,
        });
        const synthesis = rawSynthesis
          ? redactSafe(
              filterExpiredClaimLinesWithIndex(rawSynthesis, expiredFullIndex).content,
            ).trim()
          : "";
        if (synthesis) {
          docs.push({
            ref: "dream:ALIGNMENT_SYNTHESIS.md",
            sourceKind: "memory",
            text: synthesis,
            observedAt: input.nowIso ?? DateTime.formatIso(DateTime.nowUnsafe()),
            speaker: "observed",
            salience: "medium",
            canonicalHandles: ["dreams/alignment/derived/ALIGNMENT_SYNTHESIS.md"],
            excludedTextVariants: [rawSynthesis],
          });
        }
      } catch {
        // Ignore missing synthesis safely.
      }
    }

    if (wants("claim")) {
      for (const claim of claimsForStatus.claims) {
        if (!isClaimEffective(claim, nowMs) || claimExcluded(claim)) continue;
        const rawCombined = claim.quote ? `${claim.text} (${claim.quote})` : claim.text;
        const safeText = redactSafe(rawCombined).trim();
        if (!safeText) continue;
        const effectiveSalience = computeEffectiveClaimSalience(
          claim,
          claimLifecycle.get(claim.claimId),
          nowMs,
        );
        docs.push({
          ref: `claim:${claim.claimId}`,
          sourceKind: "claim",
          text: safeText,
          observedAt: claim.updatedAt,
          speaker: claim.speaker,
          salience: claim.salience,
          effectiveSalience,
          claimKind: claim.kind,
          canonicalHandles: [
            `claim:${claim.claimId}`,
            ...claim.evidenceHandles.map(canonicalEvidenceHandleKey),
          ],
          excludedTextVariants: [claim.text, ...(claim.quote ? [claim.quote] : [])],
        });
      }
    }

    if (wants("dream_log")) {
      try {
        const homeDir = home.directory(binding);
        const dreamsDir = await ensureSubdirChain(homeDir, ["dreams"], false);
        const entries = await NodeFSP.readdir(dreamsDir, {
          withFileTypes: true,
          encoding: "utf8",
        });
        const dreamFiles = entries
          .filter(
            (e) => e.isFile() && !e.isSymbolicLink() && /^\d{4}-\d{2}-\d{2}\.md$/u.test(e.name),
          )
          .map((e) => e.name)
          .sort((a, b) => b.localeCompare(a))
          .slice(0, 60);
        for (const fileName of dreamFiles) {
          const fullPath = NodePath.join(dreamsDir, fileName);
          try {
            const rawText = await readPrivateFile(fullPath, { maxBytes: MAX_HOME_NOTE_BYTES });
            const originFiltered = filterOriginScopedMarkdownLines(rawText, {
              inactiveSideThreads,
              exclusionsStore,
              pruneEmptySubheadings: true,
            }).content;
            const exclFiltered = filterExcludedMemoryLines(
              originFiltered,
              memoryExclusions,
            ).content;
            const expFiltered = filterExpiredClaimLinesWithIndex(
              exclFiltered,
              expiredFullIndex,
            ).content;
            const cleanFull = expFiltered
              .split(/\r\n?|\n/u)
              .filter((line) => {
                const t = line.trim();
                if (!t || /^#{1,4}\s+/u.test(t)) return true;
                return !textMatchesExclusionLookup(
                  t.replace(/\s*<!--[^>]*-->\s*$/u, "").trim(),
                  memoryExclusions,
                );
              })
              .join("\n");
            const visibleText = redactSafe(
              cleanFull
                .split(/\r\n?|\n/u)
                .map((l) => l.replace(/\s*<!--[^>]*-->\s*$/u, "").trimEnd())
                .join("\n"),
            ).trim();
            const hasBody = visibleText
              .split(/\r\n?|\n/u)
              .some((l) => l.trim().length > 0 && !/^#{1,4}\s+/u.test(l.trim()));
            if (!hasBody) continue;
            const stat = await NodeFSP.lstat(fullPath);
            docs.push({
              ref: `dream_log:${fileName}`,
              sourceKind: "dream_log",
              text: visibleText.slice(0, 6_000),
              fullTextForRevalidation: cleanFull,
              observedAt: stat.mtime.toISOString(),
              speaker: "observed",
              salience: "medium",
              canonicalHandles: [
                `dream_log:${fileName}`,
                `dreams/${fileName}`,
                `dream:${fileName}`,
              ],
              excludedTextVariants: [cleanFull],
            });
          } catch {
            // Ignore unreadable dream logs safely.
          }
        }
      } catch (cause) {
        if (!isMissingFileError(cause)) throw cause;
      }
    }

    if (wants("relationship")) {
      const homeDir = home.directory(binding);
      for (const sub of ["people", "groups"] as const) {
        try {
          const relDir = await ensureSubdirChain(homeDir, ["memory", sub], false);
          const entries = await NodeFSP.readdir(relDir, {
            withFileTypes: true,
            encoding: "utf8",
          });
          const files = entries
            .filter(
              (e) =>
                e.isFile() &&
                !e.isSymbolicLink() &&
                !e.name.startsWith(".") &&
                e.name.toLowerCase() !== "index.md" &&
                isSafeTextNoteFilename(e.name),
            )
            .map((e) => e.name)
            .sort((a, b) => a.localeCompare(b))
            .slice(0, 64);
          for (const fileName of files) {
            const fullPath = NodePath.join(relDir, fileName);
            try {
              const rawText = await readPrivateFile(fullPath, { maxBytes: 16 * 1024 });
              const originFiltered = filterOriginScopedMarkdownLines(rawText, {
                inactiveSideThreads,
                exclusionsStore,
              }).content;
              const exclFiltered = filterExcludedMemoryLines(
                originFiltered,
                memoryExclusions,
              ).content;
              const expFiltered = filterExpiredClaimLinesWithIndex(
                exclFiltered,
                expiredFullIndex,
              ).content;
              const cleanFull = expFiltered
                .split(/\r\n?|\n/u)
                .filter((line) => {
                  const t = line.trim();
                  if (!t || /^#{1,4}\s+/u.test(t)) return true;
                  return !textMatchesExclusionLookup(
                    t.replace(/\s*<!--[^>]*-->\s*$/u, "").trim(),
                    memoryExclusions,
                  );
                })
                .join("\n");
              const visibleText = redactSafe(
                cleanFull
                  .split(/\r\n?|\n/u)
                  .map((l) => l.replace(/\s*<!--[^>]*-->\s*$/u, "").trimEnd())
                  .join("\n"),
              ).trim();
              const hasBody = visibleText
                .split(/\r\n?|\n/u)
                .some((l) => l.trim().length > 0 && !/^#{1,4}\s+/u.test(l.trim()));
              if (!hasBody) continue;
              const stat = await NodeFSP.lstat(fullPath);
              docs.push({
                ref: `relationship:${sub}/${fileName}`,
                sourceKind: "relationship",
                text: visibleText.slice(0, 6_000),
                fullTextForRevalidation: cleanFull,
                observedAt: stat.mtime.toISOString(),
                speaker: "observed",
                salience: "medium",
                canonicalHandles: [`relationship:${sub}/${fileName}`, `memory/${sub}/${fileName}`],
                excludedTextVariants: [cleanFull],
              });
            } catch {
              // Ignore unreadable relationship files safely.
            }
          }
        } catch (cause) {
          if (!isMissingFileError(cause)) throw cause;
        }
      }
    }

    if (wants("playbook")) {
      try {
        const homeDir = home.directory(binding);
        const playbooksDir = await ensureSubdirChain(homeDir, ["playbooks"], false);
        const entries = await NodeFSP.readdir(playbooksDir, {
          withFileTypes: true,
          encoding: "utf8",
        });
        const files = entries
          .filter(
            (e) =>
              e.isFile() &&
              !e.isSymbolicLink() &&
              !e.name.startsWith(".") &&
              e.name.toLowerCase() !== "index.md" &&
              isSafeTextNoteFilename(e.name),
          )
          .map((e) => e.name)
          .sort((a, b) => a.localeCompare(b))
          .slice(0, 48);
        for (const fileName of files) {
          const fullPath = NodePath.join(playbooksDir, fileName);
          try {
            const rawText = await readPrivateFile(fullPath, { maxBytes: 16 * 1024 });
            const originFiltered = filterOriginScopedMarkdownLines(rawText, {
              inactiveSideThreads,
              exclusionsStore,
            }).content;
            const exclFiltered = filterExcludedMemoryLines(
              originFiltered,
              memoryExclusions,
            ).content;
            const expFiltered = filterExpiredClaimLinesWithIndex(
              exclFiltered,
              expiredFullIndex,
            ).content;
            const cleanFull = expFiltered
              .split(/\r\n?|\n/u)
              .filter((line) => {
                const t = line.trim();
                if (!t || /^#{1,4}\s+/u.test(t)) return true;
                return !textMatchesExclusionLookup(
                  t.replace(/\s*<!--[^>]*-->\s*$/u, "").trim(),
                  memoryExclusions,
                );
              })
              .join("\n");
            const visibleText = redactSafe(
              cleanFull
                .split(/\r\n?|\n/u)
                .map((l) => l.replace(/\s*<!--[^>]*-->\s*$/u, "").trimEnd())
                .join("\n"),
            ).trim();
            const hasBody = visibleText
              .split(/\r\n?|\n/u)
              .some((l) => l.trim().length > 0 && !/^#{1,4}\s+/u.test(l.trim()));
            if (!hasBody) continue;
            const stat = await NodeFSP.lstat(fullPath);
            docs.push({
              ref: `playbook:${fileName}`,
              sourceKind: "playbook",
              text: visibleText.slice(0, 6_000),
              fullTextForRevalidation: cleanFull,
              observedAt: stat.mtime.toISOString(),
              speaker: "observed",
              salience: "high",
              canonicalHandles: [`playbook:${fileName}`, `playbooks/${fileName}`],
              excludedTextVariants: [cleanFull],
            });
          } catch {
            // Ignore unreadable playbook files safely.
          }
        }
      } catch (cause) {
        if (!isMissingFileError(cause)) throw cause;
      }
    }

    if (wants("home_note")) {
      try {
        const notesDir = await ensureHomeNotesDirChain(stateDir, binding);
        let loaded = 0;
        const walkNotes = async (dirPath: string, relPrefix: string, depth: number) => {
          if (depth > 4 || loaded >= MAX_HOME_NOTE_FILES) return;
          let entries: NodeFS.Dirent<string>[];
          try {
            entries = await NodeFSP.readdir(dirPath, { withFileTypes: true, encoding: "utf8" });
          } catch (cause) {
            if (isMissingFileError(cause)) return;
            throw cause;
          }
          for (const entry of entries) {
            if (loaded >= MAX_HOME_NOTE_FILES) break;
            if (entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
            const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
            const filePath = NodePath.join(dirPath, entry.name);
            if (entry.isDirectory()) {
              if (!isSafeLibrarySegment(entry.name)) continue;
              try {
                await ensureLocalDirectory(filePath, false);
                await walkNotes(filePath, rel, depth + 1);
              } catch {
                // Skip symlinked or unreadable subdirectory safely.
              }
              continue;
            }
            if (!entry.isFile() || !isSafeTextNoteFilename(entry.name)) continue;
            if (exclusions.sourceHandleHashes.has(fingerprintSourceHandle(`home_note:${rel}`))) {
              continue;
            }
            try {
              const rawText = await readPrivateFile(filePath, { maxBytes: MAX_HOME_NOTE_BYTES });
              const exclFiltered = filterExcludedMemoryLines(rawText, exclusions).content;
              const filtered = filterExpiredClaimLinesWithIndex(exclFiltered, expiredFullIndex, {
                explicitClaimIdOnly: true,
              }).content;
              const fullSafeText = redactSafe(filtered).trim();
              const safeText = fullSafeText.slice(0, 6_000).trim();
              if (!safeText) continue;
              const stat = await NodeFSP.lstat(filePath);
              docs.push({
                ref: `home_note:${rel}`,
                sourceKind: "home_note",
                text: safeText,
                ...(fullSafeText.length > 6_000 ? { fullTextForRevalidation: fullSafeText } : {}),
                observedAt: stat.mtime.toISOString(),
                speaker: "observed",
                salience: "medium",
                canonicalHandles: [`home_note:${rel}`],
                excludedTextVariants: [filtered],
              });
              loaded += 1;
            } catch {
              // Skip symlinks or oversized files safely.
            }
          }
        };
        await walkNotes(notesDir, "", 0);
      } catch (cause) {
        if (!isMissingFileError(cause)) throw cause;
      }
    }
  }

  // Daily raw memory logs: caller thread + main chat (when called from an active side chat) +
  // authorized active non-archived, non-deleted side chats!
  if (wants("daily_note")) {
    const dailyThreads = Array.from(
      new Set<ThreadId>([
        threadId,
        ...(isSide && allowSharedPersonalMemory ? [binding.threadId] : []),
        ...(allowSharedPersonalMemory ? [...authorizedSideSet] : []),
      ]),
    );
    for (const dailyTid of dailyThreads) {
      const dailyExclusions =
        dailyTid === threadId
          ? exclusions
          : mergeExclusionLookups(buildExclusionLookup(exclusionsStore, dailyTid), exclusions);
      try {
        const dailyChunks = await readDailyMemoryChunks({
          stateDir,
          binding,
          threadId: dailyTid,
          exclusions: dailyExclusions,
          inactiveClaimIds,
        });
        for (const chunk of dailyChunks) {
          const handle = `daily_note:${dailyTid}:${chunk.fileName}:${chunk.entryId}`;
          const shortHandle = `daily_note:${chunk.fileName}:${chunk.entryId}`;
          const legacyHandle = `daily_note:${chunk.fileName}:L${chunk.lineNumber}`;
          if (
            dailyExclusions.sourceHandleHashes.has(fingerprintSourceHandle(handle)) ||
            dailyExclusions.sourceHandleHashes.has(fingerprintSourceHandle(shortHandle)) ||
            dailyExclusions.sourceHandleHashes.has(fingerprintSourceHandle(legacyHandle)) ||
            (chunk.sourceHandleKey &&
              dailyExclusions.sourceHandleHashes.has(
                fingerprintSourceHandle(chunk.sourceHandleKey),
              ))
          ) {
            continue;
          }
          const safeText = redactSafe(chunk.text).trim();
          if (!safeText) continue;
          docs.push({
            ref:
              dailyTid === threadId
                ? `daily_note:${chunk.fileName}:${chunk.entryId}`
                : `daily_note:${dailyTid}:${chunk.fileName}:${chunk.entryId}`,
            sourceKind: "daily_note",
            text: safeText,
            observedAt: chunk.observedAt,
            speaker: chunk.text.includes("(user/") ? "user" : "observed",
            salience: "medium",
            originThreadId: dailyTid,
            canonicalHandles: [
              handle,
              ...(dailyTid === threadId ? [shortHandle, legacyHandle] : []),
              ...(chunk.claimIds ?? (chunk.claimId ? [chunk.claimId] : [])).map(
                (id) => `claim:${id}`,
              ),
              ...(chunk.sourceHandleKey ? [chunk.sourceHandleKey] : []),
            ],
            excludedTextVariants: [chunk.text],
          });
        }
      } catch {
        // Ignore missing daily memory directory safely.
      }
    }
  }

  if (wants("private_note")) {
    for (const note of privateConv.notes) {
      const noteHandle = `note:${threadId}:${note.id}`;
      if (
        exclusions.sourceHandleHashes.has(fingerprintSourceHandle(noteHandle)) ||
        matchesExcludedContentHash(
          note.summary,
          exclusions.contentHashes,
          exclusions.legacyContentHashes,
        )
      ) {
        continue;
      }
      const safeText = redactSafe(note.summary).trim();
      if (!safeText) continue;
      docs.push({
        ref: `private_note:${note.id}`,
        sourceKind: "private_note",
        text: safeText,
        observedAt: note.updatedAt,
        speaker: "observed",
        salience: "medium",
        originThreadId: threadId,
        canonicalHandles: [noteHandle],
        excludedTextVariants: [note.summary],
      });
    }
  }

  if (wants("shared_summary") && allowSharedPersonalMemory) {
    for (const row of shared.shared) {
      if (
        exclusions.sourceHandleHashes.has(fingerprintSourceHandle(`summary:${row.id}`)) ||
        matchesExcludedContentHash(
          row.summary,
          exclusions.contentHashes,
          exclusions.legacyContentHashes,
        )
      ) {
        continue;
      }
      const safeText = redactSafe(row.summary).trim();
      if (!safeText) continue;
      docs.push({
        ref: `shared_summary:${row.id}`,
        sourceKind: "shared_summary",
        text: safeText,
        observedAt: row.updatedAt,
        speaker: "user",
        salience: "high",
        canonicalHandles: [`summary:${row.id}`],
        excludedTextVariants: [row.summary],
      });
    }
  }

  if (wants("saved_excerpt") && allowSharedPersonalMemory) {
    for (const item of workspace.saved) {
      const savedRef = stableSavedExcerptRef(item.source, item.text);
      const srcHandle =
        item.source.kind === "message"
          ? `message:${item.source.threadId}:${item.source.messageId}`
          : `task:${item.source.taskId}`;
      if (
        matchesExcludedContentHash(
          item.text,
          exclusions.contentHashes,
          exclusions.legacyContentHashes,
        ) ||
        exclusions.sourceHandleHashes.has(fingerprintSourceHandle(savedRef)) ||
        exclusions.sourceHandleHashes.has(fingerprintSourceHandle(srcHandle))
      ) {
        continue;
      }
      const safeText = redactSafe(item.text).trim();
      if (!safeText) continue;
      docs.push({
        ref: savedRef,
        sourceKind: "saved_excerpt",
        text: safeText,
        observedAt: item.updatedAt,
        speaker: "user",
        salience: "medium",
        canonicalHandles: [savedRef, srcHandle],
        excludedTextVariants: [item.text],
      });
    }
  }

  if (wants("goal") && allowSharedPersonalMemory) {
    for (const goal of workspace.goals) {
      const rawText = goal.detail ? `${goal.title}: ${goal.detail}` : goal.title;
      const goalRef = `goal:${goal.id}`;
      if (
        matchesExcludedContentHash(
          rawText,
          exclusions.contentHashes,
          exclusions.legacyContentHashes,
        ) ||
        exclusions.sourceHandleHashes.has(fingerprintSourceHandle(goalRef))
      ) {
        continue;
      }
      const safeText = redactSafe(rawText).trim();
      if (!safeText) continue;
      docs.push({
        ref: goalRef,
        sourceKind: "goal",
        text: safeText,
        observedAt: goal.updatedAt,
        speaker: "user",
        salience: goal.completed ? "low" : "high",
        canonicalHandles: [goalRef],
        excludedTextVariants: [rawText],
      });
    }
  }

  if (wants("result") && workspace.results) {
    for (const item of workspace.results) {
      const allowedResult =
        item.threadId === threadId || (!isSide && authorizedSideSet.has(item.threadId));
      if (!allowedResult) continue;
      const resultExclusions =
        item.threadId === threadId
          ? exclusions
          : mergeExclusionLookups(buildExclusionLookup(exclusionsStore, item.threadId), exclusions);
      const rawText = item.preview ? `${item.title}: ${item.preview}` : item.title;
      const resRef = `result:${item.id}`;
      if (
        matchesExcludedContentHash(
          rawText,
          resultExclusions.contentHashes,
          resultExclusions.legacyContentHashes,
        ) ||
        resultExclusions.sourceHandleHashes.has(fingerprintSourceHandle(resRef))
      ) {
        continue;
      }
      const safeText = redactSafe(rawText).trim();
      if (!safeText) continue;
      docs.push({
        ref: resRef,
        sourceKind: "result",
        text: safeText,
        observedAt: item.updatedAt,
        speaker: "observed",
        salience: "medium",
        originThreadId: item.threadId,
        canonicalHandles: [resRef],
        excludedTextVariants: [rawText],
      });
    }
  }

  if (wants("chat_history") && input.chatHistory && input.chatHistory.length > 0) {
    // Group snippets by (threadId, runId) so BOTH user prompt and assistant reply carry each
    // other's handles and text variants — if EITHER half is forgotten before OR during retrieval,
    // the entire exchange is blocked across lexical, hybrid, reindex, and get!
    const runSiblings = new Map<string, ScopedChatHistorySnippet[]>();
    for (const snippet of input.chatHistory) {
      if (!snippet.runId) continue;
      const runKey = `${snippet.threadId}\0${snippet.runId}`;
      let list = runSiblings.get(runKey);
      if (!list) {
        list = [];
        runSiblings.set(runKey, list);
      }
      list.push(snippet);
    }

    for (const snippet of input.chatHistory) {
      // Allow caller's own thread, plus main chat and active sibling side chats when caller is active.
      if (
        snippet.threadId !== threadId &&
        !(
          allowSharedPersonalMemory &&
          (snippet.threadId === binding.threadId || authorizedSideSet.has(snippet.threadId))
        )
      ) {
        continue;
      }
      const snippetExclusions =
        snippet.threadId === threadId
          ? exclusions
          : mergeExclusionLookups(
              buildExclusionLookup(exclusionsStore, snippet.threadId),
              exclusions,
            );
      const redactedText = redactSafe(snippet.text).trim();
      if (!redactedText) continue;
      const siblings = snippet.runId
        ? (runSiblings.get(`${snippet.threadId}\0${snippet.runId}`) ?? [snippet])
        : [snippet];
      const pairedHandles = Array.from(
        new Set([
          ...siblings.flatMap((sib) => [
            `message:${sib.threadId}:${sib.messageId}`,
            `chat:${sib.threadId}:${sib.messageId}`,
            ...(sib.pairedHandles ?? []),
          ]),
          ...(snippet.pairedHandles ?? []),
        ]),
      );
      const pairedTextVariants = Array.from(
        new Set([
          ...siblings.flatMap((sib) => [sib.text, ...(sib.pairedTextVariants ?? [])]),
          ...(snippet.pairedTextVariants ?? []),
        ]),
      );
      const anyHalfExcluded =
        pairedHandles.some((h) =>
          snippetExclusions.sourceHandleHashes.has(fingerprintSourceHandle(h)),
        ) ||
        pairedTextVariants.some(
          (t) =>
            matchesExcludedContentHash(
              t,
              snippetExclusions.contentHashes,
              snippetExclusions.legacyContentHashes,
            ) || filterExcludedMemoryLines(t, snippetExclusions).removedCount > 0,
        ) ||
        matchesExcludedContentHash(
          redactedText,
          snippetExclusions.contentHashes,
          snippetExclusions.legacyContentHashes,
        ) ||
        filterExcludedMemoryLines(redactedText, snippetExclusions).removedCount > 0;
      if (anyHalfExcluded) {
        continue;
      }
      const ownHandles = [
        `chat:${snippet.threadId}:${snippet.messageId}`,
        `message:${snippet.threadId}:${snippet.messageId}`,
      ];
      recordVerifiedChatRetrievalRef(
        stateDir,
        binding.id,
        snippet.threadId,
        snippet.messageId,
        pairedHandles,
      );
      docs.push({
        ref: `chat:${snippet.threadId}:${snippet.messageId}`,
        sourceKind: "chat_history",
        text: redactedText.slice(0, 1_500),
        observedAt: snippet.observedAt,
        speaker: snippet.role === "user" ? "user" : "observed",
        salience: "low",
        originThreadId: snippet.threadId,
        canonicalHandles: ownHandles,
        exclusionHandles: pairedHandles,
        excludedTextVariants: pairedTextVariants,
      });
    }
  }

  return docs;
}

/**
 * Ensures every chunk of every document in `docs` has a unit-normalized vector in the persistent
 * sidecar index for the active embedding model. Re-checks pause, exclusionEpoch, and configRevision
 * before EVERY outbound batch AND inside the binding lock before publishing vectors to disk!
 */
async function ensureIndexedEmbeddings(input: {
  readonly stateDir: string;
  readonly binding: Binding;
  readonly callerThreadId: ThreadId;
  readonly callerArchived?: boolean;
  readonly endpoint: { readonly baseUrl: string; readonly model: string; readonly apiKey?: string };
  readonly docs: readonly RetrievalDocument[];
  readonly nowMs?: number;
  readonly getNowMs?: () => number | Promise<number>;
  readonly nowIso: string;
  readonly fetchImpl: RetrievalFetch;
  readonly expectedExclusionEpoch: number;
  readonly expectedSideEpochs: ReadonlyMap<string, number> | null;
  readonly expectedExpiredFingerprint: string | null;
  readonly expectedConfigRevision: number;
  readonly expectedConfigFingerprint: string;
  readonly outboundQueries?: readonly string[];
  readonly forceRebuild?: boolean;
  readonly preserveOtherScopeVectors?: boolean;
  readonly isBindingLive?: () => Promise<boolean>;
  readonly isSideThreadLive?: (threadId: ThreadId) => Promise<boolean>;
  readonly resolveSideThreadState?: (threadId: ThreadId) => Promise<SideThreadLiveState>;
}): Promise<{
  readonly stale: boolean;
  readonly archivedCallerOnly?: boolean;
  readonly dimMismatch: boolean;
  readonly vectorMap: ReadonlyMap<string, readonly Float32Array[]>;
  readonly stats: PavraRetrievalIndexStats;
}> {
  const bindingId = input.binding.id;
  const store = memoryVersionStore(input.stateDir);
  const indexStore = memoryEmbeddingIndexStore(input.stateDir);
  const modelKey = buildEmbeddingModelKey(input.endpoint.baseUrl, input.endpoint.model);

  const sideOriginIds = new Set<ThreadId>(
    input.docs
      .map((d) => d.originThreadId)
      .filter(
        (tid): tid is ThreadId =>
          tid !== undefined && isPavraSideChat(tid) && tid !== input.binding.threadId,
      ),
  );

  const isSideCaller =
    isPavraSideChat(input.callerThreadId) && input.callerThreadId !== input.binding.threadId;

  const validateFence = async (): Promise<{
    readonly status: "ok" | "archived_caller_shared" | "invalid";
    readonly gen?: number;
  }> => {
    // Check early retrieval config and live binding FIRST, then resolve the clock BEFORE side
    // ownership callbacks and seqlock disk reads so both expiry during `isBindingLive` AND
    // archival during async `getNowMs()` are observed before dispatch.
    const earlyConfig = await store.readRetrievalConfigSafe(bindingId);
    if (
      earlyConfig.corrupted ||
      (earlyConfig.config.configRevision ?? 0) !== input.expectedConfigRevision ||
      retrievalConfigFingerprint(earlyConfig.config) !== input.expectedConfigFingerprint
    ) {
      return { status: "invalid" };
    }
    if (input.isBindingLive && !(await input.isBindingLive())) return { status: "invalid" };
    const effectiveNowMs =
      input.expectedExpiredFingerprint !== null
        ? await resolveRetrievalNowMs(input.nowMs, input.getNowMs)
        : 0;
    let callerArchivedByResolver = input.callerArchived === true;
    if (input.resolveSideThreadState) {
      for (const tid of sideOriginIds) {
        if (tid === input.callerThreadId) continue;
        const state = await input.resolveSideThreadState(tid).catch(() => "retired" as const);
        if (state !== "active") return { status: "invalid" };
      }
      if (isSideCaller) {
        const callerState = await input
          .resolveSideThreadState(input.callerThreadId)
          .catch(() => "retired" as const);
        if (callerState === "retired") return { status: "invalid" };
        if (callerState === "archived") callerArchivedByResolver = true;
      }
    }
    const MAX_SNAPSHOT_ATTEMPTS = 4;
    for (let attempt = 0; attempt < MAX_SNAPSHOT_ATTEMPTS; attempt += 1) {
      await waitForBindingRevocations(input.stateDir, bindingId);
      const genBeforeReads = getBindingRevocationGeneration(input.stateDir, bindingId);
      const [claimsStore, claimMetaEntries] = await Promise.all([
        store.readAllClaims(bindingId).catch(() => null),
        store.readClaimMetaEntries(bindingId).catch(() => null),
      ]);
      await waitForBindingRevocations(input.stateDir, bindingId);
      const [
        { config, corrupted },
        pausedNow,
        liveBinding,
        epoch,
        sideEpochs,
        exclusionsStore,
        pinState,
        workspace,
      ] = await Promise.all([
        store.readRetrievalConfigSafe(bindingId),
        readMemoryPaused(input.stateDir, bindingId),
        assistantHome(input.stateDir, "personal")
          .readBinding()
          .catch(() => null),
        readExclusionEpoch(input.stateDir, bindingId),
        readSideExclusionEpochsMap(input.stateDir, bindingId),
        input.outboundQueries && input.outboundQueries.length > 0
          ? store.readExclusions(bindingId).catch(() => null)
          : Promise.resolve(null),
        chatPinStore(input.stateDir)
          .read(bindingId)
          .catch(() => null),
        assistantWorkspaceStore(input.stateDir)
          .read(input.binding)
          .catch(() => null),
      ]);
      if (
        hasInFlightBindingRevocation(input.stateDir, bindingId) ||
        getBindingRevocationGeneration(input.stateDir, bindingId) !== genBeforeReads
      ) {
        continue;
      }
      if (pausedNow) return { status: "invalid" };
      if (
        !liveBinding ||
        liveBinding.id !== input.binding.id ||
        liveBinding.threadId !== input.binding.threadId ||
        (input.binding.launched && !liveBinding.launched)
      ) {
        return { status: "invalid" };
      }
      let callerArchived = callerArchivedByResolver;
      if (sideOriginIds.size > 0 || isSideCaller) {
        if (!pinState || !workspace) return { status: "invalid" };
        const deletedSet = new Set(pinState.deletedThreadIds);
        const chatById = new Map(workspace.chats.map((chat) => [chat.threadId, chat] as const));
        if (isSideCaller) {
          const callerEntry = chatById.get(input.callerThreadId);
          if (deletedSet.has(input.callerThreadId) || !callerEntry) {
            return { status: "invalid" };
          }
          if (callerEntry.archived) callerArchived = true;
        }
        if (isSideCaller && callerArchived) {
          return { status: "archived_caller_shared" };
        }
        for (const tid of sideOriginIds) {
          if (deletedSet.has(tid)) return { status: "invalid" };
          const entry = chatById.get(tid);
          if (!entry) return { status: "invalid" };
          if (tid !== input.callerThreadId && entry.archived) return { status: "invalid" };
        }
      }
      if (isSideCaller && callerArchived) {
        return { status: "archived_caller_shared" };
      }
      if (
        corrupted ||
        (config.configRevision ?? 0) !== input.expectedConfigRevision ||
        retrievalConfigFingerprint(config) !== input.expectedConfigFingerprint
      ) {
        return { status: "invalid" };
      }
      if (epoch !== input.expectedExclusionEpoch) return { status: "invalid" };
      if (!sameSideEpochMap(sideEpochs, input.expectedSideEpochs)) return { status: "invalid" };
      if (input.outboundQueries && input.outboundQueries.length > 0) {
        if (!exclusionsStore) return { status: "invalid" };
        const callerLookup = buildExclusionLookup(exclusionsStore, input.callerThreadId);
        if (isAnyQueryExcluded(input.outboundQueries, callerLookup)) return { status: "invalid" };
        if (isSideCaller) {
          const mainLookup = buildExclusionLookup(exclusionsStore, input.binding.threadId);
          if (isAnyQueryExcluded(input.outboundQueries, mainLookup)) return { status: "invalid" };
        }
      }
      if (input.expectedExpiredFingerprint !== null) {
        if (!claimsStore || !claimMetaEntries) return { status: "invalid" };
        const liveExpiredFp = buildExpiredClaimFingerprint(
          claimsStore.claims,
          effectiveNowMs,
          claimMetaEntries,
        );
        if (liveExpiredFp !== input.expectedExpiredFingerprint) return { status: "invalid" };
      }
      return { status: "ok", gen: genBeforeReads };
    }
    return { status: "invalid" };
  };

  const fenceState: { last: "ok" | "archived_caller_shared" | "invalid" } = { last: "ok" };
  const isFenceValid = async (): Promise<boolean> => {
    const res = await validateFence();
    fenceState.last = res.status;
    return res.status === "ok";
  };

  const initialFence = await validateFence();
  if (initialFence.status !== "ok") {
    return {
      stale: true,
      ...(initialFence.status === "archived_caller_shared" ? { archivedCallerOnly: true } : {}),
      dimMismatch: false,
      vectorMap: new Map(),
      stats: { indexedEntries: 0, totalEntries: input.docs.length, lastReindexedAt: input.nowIso },
    };
  }

  const existing = input.forceRebuild ? null : await indexStore.read(bindingId);
  const byHash = new Map<string, IndexedVectorEntry>();
  if (existing && existing.modelKey === modelKey) {
    for (const entry of existing.entries) {
      byHash.set(entry.contentHash, entry);
    }
  }

  const docChunkHashes = new Map<string, readonly string[]>();
  const missing: Array<{
    readonly contentHash: string;
    readonly text: string;
    readonly docs: RetrievalDocument[];
  }> = [];
  const missingByHash = new Map<
    string,
    { readonly contentHash: string; readonly text: string; readonly docs: RetrievalDocument[] }
  >();
  for (const doc of input.docs) {
    const chunks = chunkTextForEmbedding(doc.text);
    const hashes: string[] = [];
    for (const chunk of chunks) {
      const hash = fingerprintMemoryContent(chunk);
      hashes.push(hash);
      if (!byHash.has(hash)) {
        let entry = missingByHash.get(hash);
        if (!entry) {
          entry = { contentHash: hash, text: chunk, docs: [] };
          missingByHash.set(hash, entry);
          missing.push(entry);
        }
        entry.docs.push(doc);
      }
    }
    docChunkHashes.set(doc.ref, hashes);
  }

  let dim = existing && existing.modelKey === modelKey ? existing.embeddingDim : 0;
  let dirty = Boolean(input.forceRebuild) || !existing || existing.modelKey !== modelKey;

  for (let offset = 0; offset < missing.length; offset += EMBEDDING_BATCH_SIZE) {
    // Re-check pause, main+side exclusion epochs, config, AND live side-chat ownership before EVERY outbound HTTP batch!
    const preBatchFence = await validateFence();
    if (preBatchFence.status !== "ok") {
      return {
        stale: true,
        ...(preBatchFence.status === "archived_caller_shared" ? { archivedCallerOnly: true } : {}),
        dimMismatch: false,
        vectorMap: new Map(),
        stats: {
          indexedEntries: 0,
          totalEntries: input.docs.length,
          lastReindexedAt: input.nowIso,
        },
      };
    }
    const rawBatch = missing.slice(offset, offset + EMBEDDING_BATCH_SIZE);
    const batchDocs = Array.from(new Set(rawBatch.flatMap((item) => item.docs)));
    const liveCheck = await filterLiveAuthorizedDocs({
      stateDir: input.stateDir,
      binding: input.binding,
      callerThreadId: input.callerThreadId,
      ...(input.callerArchived !== undefined ? { callerArchived: input.callerArchived } : {}),
      docs: batchDocs,
      expectedConfig: {
        revision: input.expectedConfigRevision,
        fingerprint: input.expectedConfigFingerprint,
      },
      expectedExclusions: {
        mainEpoch: input.expectedExclusionEpoch,
        sideEpochs: input.expectedSideEpochs,
      },
      ...(input.outboundQueries && input.outboundQueries.length > 0
        ? { outboundQueries: input.outboundQueries }
        : {}),
      ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
      ...(input.getNowMs ? { getNowMs: input.getNowMs } : {}),
      ...(input.isBindingLive ? { isBindingLive: input.isBindingLive } : {}),
      ...(input.isSideThreadLive ? { isSideThreadLive: input.isSideThreadLive } : {}),
      ...(input.resolveSideThreadState
        ? { resolveSideThreadState: input.resolveSideThreadState }
        : {}),
    });
    const postBatchFence = await validateFence();
    if (
      liveCheck.paused ||
      liveCheck.invalidated ||
      postBatchFence.status !== "ok" ||
      liveCheck.authorizedRevocationGen !== postBatchFence.gen ||
      hasInFlightBindingRevocation(input.stateDir, bindingId) ||
      getBindingRevocationGeneration(input.stateDir, bindingId) !== postBatchFence.gen
    ) {
      return {
        stale: true,
        ...(!liveCheck.paused &&
        !liveCheck.invalidated &&
        (liveCheck.callerArchived === true || postBatchFence.status === "archived_caller_shared")
          ? { archivedCallerOnly: true }
          : {}),
        dimMismatch: false,
        vectorMap: new Map(),
        stats: {
          indexedEntries: 0,
          totalEntries: input.docs.length,
          lastReindexedAt: input.nowIso,
        },
      };
    }
    const liveDocByRef = new Map(liveCheck.docs.map((d) => [d.ref, d] as const));
    if (batchDocs.some((orig) => liveDocByRef.get(orig.ref)?.text !== orig.text)) {
      return {
        stale: true,
        dimMismatch: false,
        vectorMap: new Map(),
        stats: {
          indexedEntries: 0,
          totalEntries: input.docs.length,
          lastReindexedAt: input.nowIso,
        },
      };
    }
    const batch = rawBatch.filter((item) => item.docs.some((d) => liveDocByRef.has(d.ref)));
    if (batch.length === 0) continue;

    const vectors = await fetchEmbeddings(
      input.endpoint,
      batch.map((item) => item.text),
      input.fetchImpl,
      RETRIEVAL_INDEX_BATCH_TIMEOUT_MS,
    );
    for (let i = 0; i < batch.length; i += 1) {
      const vec = vectors[i]!;
      if (dim > 0 && vec.length !== dim) {
        // Dimension changed mid-build -> clear stale cache immediately and signal degraded status!
        await indexStore.clear(bindingId).catch(() => {});
        return {
          stale: false,
          dimMismatch: true,
          vectorMap: new Map(),
          stats: {
            indexedEntries: 0,
            totalEntries: input.docs.length,
            lastReindexedAt: input.nowIso,
          },
        };
      }
      dim = vec.length;
      const originThreadIds = Array.from(
        new Set(
          batch[i]!.docs.map((d) => d.originThreadId).filter(
            (tid): tid is ThreadId => tid !== undefined,
          ),
        ),
      ).slice(0, 16);
      const sourceHandles = Array.from(
        new Set(batch[i]!.docs.flatMap((d) => [d.ref, ...(d.canonicalHandles ?? [])])),
      ).slice(0, 32);
      byHash.set(batch[i]!.contentHash, {
        contentHash: batch[i]!.contentHash,
        dim: vec.length,
        vectorB64: encodeFloat32Vector(vec),
        updatedAt: input.nowIso,
        ...(originThreadIds.length > 0 ? { originThreadIds } : {}),
        ...(sourceHandles.length > 0 ? { sourceHandles } : {}),
      });
    }
    dirty = true;
  }

  // Always compute active corpus coverage separately from cached entries so replacing a document
  // never inflates indexedEntries or totalEntries beyond actual valid vectors for the live corpus!
  const allActiveHashes = new Set<string>();
  for (const hashes of docChunkHashes.values()) {
    for (const h of hashes) allActiveHashes.add(h);
  }
  const activeIndexedHashes = new Set<string>();
  const vectorMap = new Map<string, readonly Float32Array[]>();
  for (const doc of input.docs) {
    const hashes = docChunkHashes.get(doc.ref) ?? [];
    const vecs: Float32Array[] = [];
    for (const hash of hashes) {
      const cached = byHash.get(hash);
      if (!cached || (dim > 0 && cached.dim !== dim)) continue;
      const decoded = decodeFloat32Vector(cached.vectorB64, cached.dim);
      if (decoded) {
        vecs.push(decoded);
        activeIndexedHashes.add(hash);
      }
    }
    if (vecs.length > 0) vectorMap.set(doc.ref, vecs);
  }

  // Prioritize ACTIVE corpus entries first; when `preserveOtherScopeVectors` is enabled, keep
  // valid `chat_history` and active `side_chat` vectors while pruning archived/excluded ones.
  const activeEntries = Array.from(allActiveHashes)
    .map((h) => byHash.get(h))
    .filter((e): e is IndexedVectorEntry => e !== undefined && (dim === 0 || e.dim === dim));
  let inactiveCachedEntries: IndexedVectorEntry[] = [];
  if (!input.forceRebuild) {
    const rawInactive = Array.from(byHash.values()).filter(
      (entry) => !allActiveHashes.has(entry.contentHash) && (dim === 0 || entry.dim === dim),
    );
    if (input.preserveOtherScopeVectors && rawInactive.length > 0) {
      const [exclStore, workspace, pinState] = await Promise.all([
        store.readExclusions(bindingId).catch(() => null),
        assistantWorkspaceStore(input.stateDir)
          .read(input.binding)
          .catch(() => null),
        chatPinStore(input.stateDir)
          .read(bindingId)
          .catch(() => null),
      ]);
      if (exclStore && workspace && pinState) {
        const deletedSet = new Set<string>(pinState.deletedThreadIds);
        const activeSideSet = new Set<string>(
          workspace.chats
            .filter((c) => !c.archived && !deletedSet.has(c.threadId))
            .map((c) => c.threadId),
        );
        const mainLookup = buildExclusionLookup(exclStore, input.binding.threadId);
        const sideLookupCache = new Map<string, ExclusionLookup>();
        const sideLookupFor = (tid: string): ExclusionLookup => {
          let cached = sideLookupCache.get(tid);
          if (!cached) {
            cached = buildExclusionLookup(exclStore, tid);
            sideLookupCache.set(tid, cached);
          }
          return cached;
        };
        const matchesLookup = (entry: IndexedVectorEntry, lookup: ExclusionLookup): boolean => {
          if (
            lookup.contentHashes.has(entry.contentHash) ||
            lookup.legacyContentHashes?.has(entry.contentHash)
          ) {
            return true;
          }
          if (
            entry.sourceHandles?.some((h) =>
              lookup.sourceHandleHashes.has(fingerprintSourceHandle(h)),
            )
          ) {
            return true;
          }
          return false;
        };
        inactiveCachedEntries = rawInactive.filter((entry) => {
          const origins = entry.originThreadIds ?? [];
          const sideOrigins = origins.filter(
            (tid) => isPavraSideChat(tid) && tid !== input.binding.threadId,
          );
          // Drop any cached vector referencing a retired, deleted, or archived side chat.
          if (sideOrigins.some((tid) => !activeSideSet.has(tid))) return false;
          // Preserve ONLY genuine `chat_history` (`chat:` handle) or live `side_chat` vectors
          // so expired/superseded `claim`, `daily_note`, and `saved_excerpt` vectors are pruned.
          const isChatHistoryVector = Boolean(
            entry.sourceHandles?.some((h) => h.startsWith("chat:")),
          );
          const isLiveSideChatVector = sideOrigins.length > 0;
          if (!isChatHistoryVector && !isLiveSideChatVector) return false;
          if (matchesLookup(entry, mainLookup)) return false;
          for (const tid of sideOrigins) {
            if (matchesLookup(entry, sideLookupFor(tid))) return false;
          }
          return true;
        });
      }
    } else {
      inactiveCachedEntries = rawInactive;
    }
  }
  const entriesToSave = [...activeEntries, ...inactiveCachedEntries];

  const statsChanged =
    !existing ||
    existing.totalEntries !== allActiveHashes.size ||
    existing.activeIndexedEntries !== activeIndexedHashes.size;
  const activeSetChanged =
    !existing ||
    existing.entries.length !== entriesToSave.length ||
    existing.entries.some(
      (entry) => Boolean(entry.active) !== allActiveHashes.has(entry.contentHash),
    );

  let persistedCount = activeEntries.length;
  if (dirty || statsChanged || activeSetChanged) {
    const nextIndex: StoredEmbeddingIndex = {
      version: 1,
      bindingId,
      modelKey,
      embeddingModel: input.endpoint.model.trim() || "default",
      embeddingDim: dim,
      lastReindexedAt: input.nowIso,
      totalEntries: allActiveHashes.size,
      activeIndexedEntries: activeIndexedHashes.size,
      entries: entriesToSave,
    };
    const commitRes = await indexStore.writeIfFenced(nextIndex, isFenceValid, allActiveHashes);
    if (!commitRes.written) {
      return {
        stale: true,
        ...(fenceState.last === "archived_caller_shared" ? { archivedCallerOnly: true } : {}),
        dimMismatch: false,
        vectorMap: new Map(),
        stats: {
          indexedEntries: 0,
          totalEntries: allActiveHashes.size,
          lastReindexedAt: input.nowIso,
        },
      };
    }
    persistedCount = commitRes.persistedCount;
  } else if (!(await isFenceValid())) {
    return {
      stale: true,
      ...(fenceState.last === "archived_caller_shared" ? { archivedCallerOnly: true } : {}),
      dimMismatch: false,
      vectorMap: new Map(),
      stats: {
        indexedEntries: 0,
        totalEntries: allActiveHashes.size,
        lastReindexedAt: input.nowIso,
      },
    };
  }

  return {
    stale: false,
    dimMismatch: false,
    vectorMap,
    stats: {
      indexedEntries: Math.min(persistedCount, activeIndexedHashes.size),
      totalEntries: allActiveHashes.size,
      ...(input.endpoint.model.trim() ? { embeddingModel: input.endpoint.model.trim() } : {}),
      ...(dim > 0 ? { embeddingDim: dim } : {}),
      lastReindexedAt: input.nowIso,
    },
  };
}

export async function reindexScopedMemory(input: {
  readonly stateDir: string;
  readonly binding: Binding;
  readonly threadId: ThreadId;
  readonly nowMs?: number;
  readonly getNowMs?: () => number | Promise<number>;
  readonly nowIso?: string;
  readonly fetchImpl?: RetrievalFetch;
  readonly chatHistory?: readonly ScopedChatHistorySnippet[];
  readonly authorizedSideThreadIds?: readonly ThreadId[];
  readonly incremental?: boolean;
  readonly isBindingLive?: () => Promise<boolean>;
  readonly isSideThreadLive?: (threadId: ThreadId) => Promise<boolean>;
}): Promise<PavraRetrievalIndexStats> {
  const now = DateTime.nowUnsafe();
  const nowMs = await resolveRetrievalNowMs(input.nowMs, input.getNowMs);
  const nowIso = input.nowIso ?? DateTime.formatIso(now);
  const store = memoryVersionStore(input.stateDir);
  const indexStore = memoryEmbeddingIndexStore(input.stateDir);

  // Never send documents to embedding endpoints while memory is paused!
  if (await readMemoryPaused(input.stateDir, input.binding.id)) {
    return { indexedEntries: 0, totalEntries: 0, lastReindexedAt: nowIso };
  }

  const [startExclusionEpoch, startSideEpochs, startClaims, startClaimMeta] = await Promise.all([
    readExclusionEpoch(input.stateDir, input.binding.id),
    readSideExclusionEpochsMap(input.stateDir, input.binding.id),
    store.readAllClaims(input.binding.id).catch(() => null),
    store.readClaimMetaEntries(input.binding.id).catch(() => null),
  ]);
  const startExpiredFingerprint =
    startClaims && startClaimMeta
      ? buildExpiredClaimFingerprint(startClaims.claims, nowMs, startClaimMeta)
      : null;
  const docs = await loadScopedMemoryDocuments({
    stateDir: input.stateDir,
    binding: input.binding,
    threadId: input.threadId,
    nowMs,
    nowIso,
    ...(input.chatHistory ? { chatHistory: input.chatHistory } : {}),
    ...(input.authorizedSideThreadIds
      ? { authorizedSideThreadIds: input.authorizedSideThreadIds }
      : {}),
  });

  const { config: retrievalConfig, corrupted } = await store.readRetrievalConfigSafe(
    input.binding.id,
  );
  const useEmbedding =
    !corrupted &&
    retrievalConfig.embedding.enabled &&
    validateRetrievalBaseUrl(retrievalConfig.embedding.baseUrl) !== null;
  if (!useEmbedding) {
    await indexStore.clear(input.binding.id);
    return {
      indexedEntries: 0,
      totalEntries: docs.length,
      lastReindexedAt: nowIso,
    };
  }

  const bound = resolveOriginBoundApiKey({
    nextBaseUrl: retrievalConfig.embedding.baseUrl,
    savedBaseUrl: retrievalConfig.embedding.baseUrl,
    savedApiKey: retrievalConfig.embedding.apiKey,
    savedApiKeyOrigin: retrievalConfig.embedding.apiKeyOrigin,
  });

  let stale = false;
  let dimMismatch = false;
  let stats: PavraRetrievalIndexStats;
  try {
    const res = await ensureIndexedEmbeddings({
      stateDir: input.stateDir,
      binding: input.binding,
      callerThreadId: input.threadId,
      endpoint: {
        baseUrl: retrievalConfig.embedding.baseUrl,
        model: retrievalConfig.embedding.model,
        ...(bound.apiKey ? { apiKey: bound.apiKey } : {}),
      },
      docs,
      ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
      ...(input.getNowMs ? { getNowMs: input.getNowMs } : {}),
      nowIso,
      fetchImpl: input.fetchImpl ?? globalThis.fetch,
      expectedExclusionEpoch: startExclusionEpoch,
      expectedSideEpochs: startSideEpochs,
      expectedExpiredFingerprint: startExpiredFingerprint,
      expectedConfigRevision: retrievalConfig.configRevision ?? 0,
      expectedConfigFingerprint: retrievalConfigFingerprint(retrievalConfig),
      forceRebuild: input.incremental !== true,
      ...(input.incremental === true && !input.chatHistory
        ? { preserveOtherScopeVectors: true }
        : {}),
      ...(input.isBindingLive ? { isBindingLive: input.isBindingLive } : {}),
      ...(input.isSideThreadLive ? { isSideThreadLive: input.isSideThreadLive } : {}),
    });
    stale = res.stale;
    dimMismatch = res.dimMismatch;
    stats = res.stats;
  } catch (cause) {
    const sanitized = sanitizeRetrievalError(cause);
    await store
      .writeRetrievalHealth({
        version: 1,
        bindingId: input.binding.id,
        configRevision: retrievalConfig.configRevision ?? 0,
        ...(retrievalConfig.configEpoch ? { configEpoch: retrievalConfig.configEpoch } : {}),
        configFingerprint: retrievalConfigFingerprint(retrievalConfig),
        degradedToLexical: true,
        embeddingStatus: "degraded",
        rerankStatus: "idle",
        lastErrorCode: sanitized.code,
        lastError: sanitized.message,
        updatedAt: nowIso,
      })
      .catch(() => {});
    throw cause;
  }
  if (dimMismatch) {
    await store.writeRetrievalHealth({
      version: 1,
      bindingId: input.binding.id,
      configRevision: retrievalConfig.configRevision ?? 0,
      ...(retrievalConfig.configEpoch ? { configEpoch: retrievalConfig.configEpoch } : {}),
      configFingerprint: retrievalConfigFingerprint(retrievalConfig),
      degradedToLexical: true,
      embeddingStatus: "degraded",
      rerankStatus: "idle",
      lastErrorCode: "invalid_payload",
      lastError: "Embedding dimension changed; cache cleared for rebuild.",
      updatedAt: nowIso,
    });
  } else if (!stale) {
    await store.writeRetrievalHealth({
      version: 1,
      bindingId: input.binding.id,
      configRevision: retrievalConfig.configRevision ?? 0,
      ...(retrievalConfig.configEpoch ? { configEpoch: retrievalConfig.configEpoch } : {}),
      configFingerprint: retrievalConfigFingerprint(retrievalConfig),
      degradedToLexical: false,
      embeddingStatus: "ok",
      rerankStatus: "idle",
      updatedAt: nowIso,
    });
  }
  return stats;
}

export async function searchScopedMemory(input: {
  readonly stateDir: string;
  readonly binding: Binding;
  readonly threadId: ThreadId;
  readonly callerArchived?: boolean;
  readonly query: string;
  readonly limit?: number;
  readonly kinds?: readonly RetrievalSourceKind[];
  readonly localOnly?: boolean;
  readonly nowMs?: number;
  readonly getNowMs?: () => number | Promise<number>;
  readonly nowIso?: string;
  readonly fetchImpl?: RetrievalFetch;
  readonly chatHistory?: readonly ScopedChatHistorySnippet[];
  readonly authorizedSideThreadIds?: readonly ThreadId[];
  readonly isBindingLive?: () => Promise<boolean>;
  readonly isSideThreadLive?: (threadId: ThreadId) => Promise<boolean>;
  readonly resolveSideThreadState?: (threadId: ThreadId) => Promise<SideThreadLiveState>;
}): Promise<
  RetrievalSearchResponse & { readonly lastError?: string; readonly lastErrorCode?: string }
> {
  const now = DateTime.nowUnsafe();
  const nowMs = await resolveRetrievalNowMs(input.nowMs, input.getNowMs);
  const nowIso = input.nowIso ?? DateTime.formatIso(now);
  const limit = Math.max(1, Math.min(10, input.limit ?? 6));
  const store = memoryVersionStore(input.stateDir);
  if (await readMemoryPaused(input.stateDir, input.binding.id)) {
    return { paused: true, retrievalMode: "lexical", degradedToLexical: false, results: [] };
  }

  // Redact secrets from query BEFORE sending to any outbound embedding or reranker endpoint,
  // while keeping original + redacted variants locally for Forget exclusion matching!
  const rawQueryTrimmed = input.query.trim();
  const safeOutboundQuery = redactMemorySecrets(input.query)
    .text.trim()
    .slice(0, MAX_HYBRID_DOC_CHARS);
  const outboundQueryVariants = Array.from(
    new Set(
      [rawQueryTrimmed, rawQueryTrimmed.slice(0, MAX_HYBRID_DOC_CHARS), safeOutboundQuery].filter(
        (value) => value.length > 0,
      ),
    ),
  );

  const [startExclusionEpoch, startSideEpochs, startSearchClaims, startSearchClaimMeta] =
    await Promise.all([
      readExclusionEpoch(input.stateDir, input.binding.id),
      readSideExclusionEpochsMap(input.stateDir, input.binding.id),
      store.readAllClaims(input.binding.id).catch(() => null),
      store.readClaimMetaEntries(input.binding.id).catch(() => null),
    ]);
  const startExpiredFingerprint =
    startSearchClaims && startSearchClaimMeta
      ? buildExpiredClaimFingerprint(startSearchClaims.claims, nowMs, startSearchClaimMeta)
      : null;
  const docs = await loadScopedMemoryDocuments({
    stateDir: input.stateDir,
    binding: input.binding,
    threadId: input.threadId,
    ...(input.callerArchived !== undefined ? { callerArchived: input.callerArchived } : {}),
    nowMs,
    nowIso,
    ...(input.kinds ? { kinds: input.kinds } : {}),
    ...(input.chatHistory ? { chatHistory: input.chatHistory } : {}),
    ...(input.authorizedSideThreadIds
      ? { authorizedSideThreadIds: input.authorizedSideThreadIds }
      : {}),
  });
  const lexical = scoreLexicalDocuments(safeOutboundQuery || input.query, docs, nowMs);
  const { config: retrievalConfig, corrupted: configCorrupted } =
    await store.readRetrievalConfigSafe(input.binding.id);
  const configRevision = retrievalConfig.configRevision ?? 0;
  const configEpoch = retrievalConfig.configEpoch;
  const configFingerprint = retrievalConfigFingerprint(retrievalConfig);
  const expectedConfig = { revision: configRevision, fingerprint: configFingerprint };
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;

  const runArchivedOwnChatLexicalFallback = async (): Promise<
    RetrievalSearchResponse & { readonly lastError?: string; readonly lastErrorCode?: string }
  > => {
    const ownLive = await filterLiveAuthorizedDocs({
      stateDir: input.stateDir,
      binding: input.binding,
      callerThreadId: input.threadId,
      callerArchived: true,
      docs,
      ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
      ...(input.getNowMs ? { getNowMs: input.getNowMs } : {}),
      ...(input.isBindingLive ? { isBindingLive: input.isBindingLive } : {}),
      ...(input.isSideThreadLive ? { isSideThreadLive: input.isSideThreadLive } : {}),
      ...(input.resolveSideThreadState
        ? { resolveSideThreadState: input.resolveSideThreadState }
        : {}),
    });
    if (ownLive.paused) {
      return {
        paused: true,
        retrievalMode: "lexical",
        degradedToLexical: false,
        results: [],
      };
    }
    if (ownLive.invalidated) {
      return {
        paused: false,
        retrievalMode: "lexical",
        degradedToLexical: false,
        results: [],
      };
    }
    const ownLexical = scoreLexicalDocuments(safeOutboundQuery || input.query, ownLive.docs, nowMs);
    return {
      paused: false,
      retrievalMode: "lexical",
      degradedToLexical: false,
      results: ownLexical.slice(0, limit).map(({ doc, score }) => ({
        ref: doc.ref,
        sourceKind: doc.sourceKind,
        score: Number(score.toFixed(4)),
        observedAt: doc.observedAt,
        speaker: doc.speaker,
        excerpt: buildExcerpt(doc.text, safeOutboundQuery),
        retrievalMode: "lexical",
      })),
    };
  };

  const useEmbedding =
    input.localOnly !== true &&
    !configCorrupted &&
    safeOutboundQuery.length > 0 &&
    retrievalConfig.embedding.enabled &&
    validateRetrievalBaseUrl(retrievalConfig.embedding.baseUrl) !== null;
  const useRerank =
    input.localOnly !== true &&
    !configCorrupted &&
    safeOutboundQuery.length > 0 &&
    retrievalConfig.rerank.enabled &&
    validateRetrievalBaseUrl(retrievalConfig.rerank.baseUrl) !== null;

  if (!useEmbedding && !useRerank) {
    // Re-check live binding, pause, live side-chat ownership, per-origin exclusions, and expiry!
    const liveLexical = await filterLiveAuthorizedDocs({
      stateDir: input.stateDir,
      binding: input.binding,
      callerThreadId: input.threadId,
      ...(input.callerArchived !== undefined ? { callerArchived: input.callerArchived } : {}),
      docs: lexical.map((item) => item.doc),
      ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
      ...(input.getNowMs ? { getNowMs: input.getNowMs } : {}),
      ...(input.isBindingLive ? { isBindingLive: input.isBindingLive } : {}),
      ...(input.isSideThreadLive ? { isSideThreadLive: input.isSideThreadLive } : {}),
      ...(input.resolveSideThreadState
        ? { resolveSideThreadState: input.resolveSideThreadState }
        : {}),
    });
    if (liveLexical.paused) {
      return { paused: true, retrievalMode: "lexical", degradedToLexical: false, results: [] };
    }
    if (liveLexical.invalidated) {
      return { paused: false, retrievalMode: "lexical", degradedToLexical: false, results: [] };
    }
    const liveByRef = new Map(liveLexical.docs.map((d) => [d.ref, d] as const));
    const filteredLexical: Array<{ readonly doc: RetrievalDocument; readonly score: number }> = [];
    for (const item of lexical) {
      const liveDoc = liveByRef.get(item.doc.ref);
      if (!liveDoc) continue;
      if (liveDoc.text !== item.doc.text) {
        const rescored = scoreLexicalDocuments(safeOutboundQuery || input.query, [liveDoc], nowMs);
        if (rescored.length > 0) filteredLexical.push(rescored[0]!);
      } else {
        filteredLexical.push(item);
      }
    }
    filteredLexical.sort((a, b) => b.score - a.score);
    return {
      paused: false,
      retrievalMode: "lexical",
      degradedToLexical: configCorrupted,
      ...(configCorrupted
        ? {
            lastErrorCode: "invalid_payload",
            lastError:
              retrievalConfig.lastError ??
              "Retrieval configuration file is invalid; falling back to lexical search.",
          }
        : {}),
      results: filteredLexical.slice(0, limit).map(({ doc, score }) => ({
        ref: doc.ref,
        sourceKind: doc.sourceKind,
        score: Number(score.toFixed(4)),
        observedAt: doc.observedAt,
        speaker: doc.speaker,
        excerpt: buildExcerpt(doc.text, safeOutboundQuery),
        retrievalMode: "lexical",
      })),
    };
  }

  let degradedToLexical = false;
  let lastError: string | undefined;
  let lastErrorCode: RetrievalErrorCode | undefined;
  let hybridSucceeded = false;
  let embeddingStatus: "idle" | "ok" | "degraded" = "idle";
  let rerankStatus: "idle" | "ok" | "degraded" = "idle";

  const expectedExclusions = { mainEpoch: startExclusionEpoch, sideEpochs: startSideEpochs };

  // Authorize live binding, pause state, endpoint config, exclusions, query, expiry, and caller
  // scope BEFORE making ANY outbound embedding or rerank HTTP request!
  const preAuth = await filterLiveAuthorizedDocs({
    stateDir: input.stateDir,
    binding: input.binding,
    callerThreadId: input.threadId,
    ...(input.callerArchived !== undefined ? { callerArchived: input.callerArchived } : {}),
    docs,
    expectedConfig,
    expectedExclusions,
    outboundQueries: outboundQueryVariants,
    ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
    ...(input.getNowMs ? { getNowMs: input.getNowMs } : {}),
    ...(input.isBindingLive ? { isBindingLive: input.isBindingLive } : {}),
    ...(input.isSideThreadLive ? { isSideThreadLive: input.isSideThreadLive } : {}),
    ...(input.resolveSideThreadState
      ? { resolveSideThreadState: input.resolveSideThreadState }
      : {}),
  });
  if (preAuth.paused) {
    return { paused: true, retrievalMode: "lexical", degradedToLexical: false, results: [] };
  }
  if (preAuth.invalidated) {
    return { paused: false, retrievalMode: "lexical", degradedToLexical: false, results: [] };
  }
  const isSideCallerSearch =
    isPavraSideChat(input.threadId) && input.threadId !== input.binding.threadId;
  if (preAuth.callerArchived === true || (isSideCallerSearch && input.callerArchived === true)) {
    // Archived side chats never send private notes or queries to outbound embedding/rerank
    // endpoints; serve strictly own-chat lexical matches directly.
    const ownLexical = scoreLexicalDocuments(safeOutboundQuery || input.query, preAuth.docs, nowMs);
    return {
      paused: false,
      retrievalMode: "lexical",
      degradedToLexical: false,
      results: ownLexical.slice(0, limit).map(({ doc, score }) => ({
        ref: doc.ref,
        sourceKind: doc.sourceKind,
        score: Number(score.toFixed(4)),
        observedAt: doc.observedAt,
        speaker: doc.speaker,
        excerpt: buildExcerpt(doc.text, safeOutboundQuery),
        retrievalMode: "lexical",
      })),
    };
  }
  const authorizedDocs = preAuth.docs;
  const activeLexical = scoreLexicalDocuments(
    safeOutboundQuery || input.query,
    authorizedDocs,
    nowMs,
  );

  // Full-corpus persistent dense retrieval: embed only missing chunks once, then verify pause,
  // caller archival, and endpoint config AGAIN immediately before sending the query vector!
  const denseScores = new Map<string, number>();
  if (useEmbedding && authorizedDocs.length > 0) {
    const preAuthNowMs = await resolveRetrievalNowMs(input.nowMs, input.getNowMs);
    const preAuthExpiredFingerprint = await Promise.all([
      store.readAllClaims(input.binding.id),
      store.readClaimMetaEntries(input.binding.id),
    ])
      .then(([c, m]) => buildExpiredClaimFingerprint(c.claims, preAuthNowMs, m))
      .catch(() => startExpiredFingerprint);
    const bound = resolveOriginBoundApiKey({
      nextBaseUrl: retrievalConfig.embedding.baseUrl,
      savedBaseUrl: retrievalConfig.embedding.baseUrl,
      savedApiKey: retrievalConfig.embedding.apiKey,
      savedApiKeyOrigin: retrievalConfig.embedding.apiKeyOrigin,
    });
    const endpoint = {
      baseUrl: retrievalConfig.embedding.baseUrl,
      model: retrievalConfig.embedding.model,
      ...(bound.apiKey ? { apiKey: bound.apiKey } : {}),
    };
    try {
      const {
        stale,
        archivedCallerOnly,
        dimMismatch: buildDimMismatch,
        vectorMap,
      } = await ensureIndexedEmbeddings({
        stateDir: input.stateDir,
        binding: input.binding,
        callerThreadId: input.threadId,
        ...(input.callerArchived !== undefined ? { callerArchived: input.callerArchived } : {}),
        endpoint,
        docs: authorizedDocs,
        ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
        ...(input.getNowMs ? { getNowMs: input.getNowMs } : {}),
        nowIso,
        fetchImpl,
        expectedExclusionEpoch: startExclusionEpoch,
        expectedSideEpochs: startSideEpochs,
        expectedExpiredFingerprint: preAuthExpiredFingerprint,
        expectedConfigRevision: configRevision,
        expectedConfigFingerprint: configFingerprint,
        outboundQueries: outboundQueryVariants,
        ...(input.isBindingLive ? { isBindingLive: input.isBindingLive } : {}),
        ...(input.isSideThreadLive ? { isSideThreadLive: input.isSideThreadLive } : {}),
        ...(input.resolveSideThreadState
          ? { resolveSideThreadState: input.resolveSideThreadState }
          : {}),
      });
      if (stale) {
        if (await readMemoryPaused(input.stateDir, input.binding.id)) {
          return { paused: true, retrievalMode: "lexical", degradedToLexical: false, results: [] };
        }
        if (archivedCallerOnly === true) {
          return await runArchivedOwnChatLexicalFallback();
        }
        return { paused: false, retrievalMode: "lexical", degradedToLexical: false, results: [] };
      }
      if (buildDimMismatch) {
        degradedToLexical = true;
        embeddingStatus = "degraded";
        lastErrorCode = "invalid_payload";
        lastError = "Embedding dimension changed; cache cleared for rebuild.";
      } else {
        // Revalidate pause, config, exclusions, query, AND live caller archival immediately before
        // sending the query embedding HTTP request!
        const preQueryLive = await filterLiveAuthorizedDocs({
          stateDir: input.stateDir,
          binding: input.binding,
          callerThreadId: input.threadId,
          ...(input.callerArchived !== undefined ? { callerArchived: input.callerArchived } : {}),
          docs: [],
          expectedConfig,
          expectedExclusions,
          outboundQueries: outboundQueryVariants,
          ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
          ...(input.getNowMs ? { getNowMs: input.getNowMs } : {}),
          ...(input.isBindingLive ? { isBindingLive: input.isBindingLive } : {}),
          ...(input.isSideThreadLive ? { isSideThreadLive: input.isSideThreadLive } : {}),
          ...(input.resolveSideThreadState
            ? { resolveSideThreadState: input.resolveSideThreadState }
            : {}),
        });
        if (preQueryLive.paused) {
          return { paused: true, retrievalMode: "lexical", degradedToLexical: false, results: [] };
        }
        if (preQueryLive.invalidated) {
          return { paused: false, retrievalMode: "lexical", degradedToLexical: false, results: [] };
        }
        if (preQueryLive.callerArchived === true) {
          return await runArchivedOwnChatLexicalFallback();
        }
        if (
          hasInFlightBindingRevocation(input.stateDir, input.binding.id) ||
          getBindingRevocationGeneration(input.stateDir, input.binding.id) !==
            preQueryLive.authorizedRevocationGen
        ) {
          return { paused: false, retrievalMode: "lexical", degradedToLexical: false, results: [] };
        }
        const queryVectors = await fetchEmbeddings(endpoint, [safeOutboundQuery], fetchImpl);
        const queryUnit = normalizeQueryVector(queryVectors[0]!);
        let dimMismatch = false;
        for (const doc of authorizedDocs) {
          const docVecs = vectorMap.get(doc.ref);
          if (!docVecs || docVecs.length === 0) continue;
          let best = 0;
          for (const docVec of docVecs) {
            if (docVec.length !== queryUnit.length) {
              dimMismatch = true;
              continue;
            }
            const sim = dotCosineNormalized(queryUnit, docVec);
            if (sim > best) best = sim;
          }
          if (best > 0) denseScores.set(doc.ref, best);
        }
        if (dimMismatch) {
          await memoryEmbeddingIndexStore(input.stateDir)
            .clear(input.binding.id)
            .catch(() => {});
          degradedToLexical = true;
          embeddingStatus = "degraded";
          lastErrorCode = "invalid_payload";
          lastError = "Embedding dimension changed; cache cleared for rebuild.";
        } else {
          hybridSucceeded = true;
          embeddingStatus = "ok";
        }
      }
    } catch (cause) {
      const sanitized = sanitizeRetrievalError(cause);
      degradedToLexical = true;
      embeddingStatus = "degraded";
      lastErrorCode = sanitized.code;
      lastError = sanitized.message;
    }
  }

  // Build fused candidate pool: lexical top-24 UNION dense top-24 (no lexical bottleneck!).
  const candidateMap = new Map<
    string,
    { readonly doc: RetrievalDocument; readonly lexicalScore: number; readonly denseScore: number }
  >();
  for (const hit of activeLexical.slice(0, MAX_HYBRID_CANDIDATES)) {
    candidateMap.set(hit.doc.ref, {
      doc: hit.doc,
      lexicalScore: hit.score,
      denseScore: denseScores.get(hit.doc.ref) ?? 0,
    });
  }
  if (denseScores.size > 0) {
    const topDense = [...authorizedDocs]
      .filter((doc) => denseScores.has(doc.ref))
      .sort(
        (a, b) =>
          (denseScores.get(b.ref) ?? 0) - (denseScores.get(a.ref) ?? 0) ||
          Date.parse(b.observedAt) - Date.parse(a.observedAt),
      )
      .slice(0, MAX_HYBRID_CANDIDATES);
    for (const doc of topDense) {
      if (!candidateMap.has(doc.ref)) {
        candidateMap.set(doc.ref, {
          doc,
          lexicalScore: 0,
          denseScore: denseScores.get(doc.ref) ?? 0,
        });
      }
    }
  } else if (useRerank && candidateMap.size < MAX_HYBRID_CANDIDATES) {
    const recentDocs = [...authorizedDocs].sort(
      (a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt),
    );
    for (const doc of recentDocs) {
      if (candidateMap.size >= MAX_HYBRID_CANDIDATES) break;
      if (!candidateMap.has(doc.ref)) {
        candidateMap.set(doc.ref, { doc, lexicalScore: 0, denseScore: 0 });
      }
    }
  }

  if (candidateMap.size === 0) {
    await store.writeRetrievalHealth({
      version: 1,
      bindingId: input.binding.id,
      configRevision,
      ...(configEpoch ? { configEpoch } : {}),
      configFingerprint,
      degradedToLexical,
      embeddingStatus,
      rerankStatus,
      ...(degradedToLexical && lastErrorCode ? { lastErrorCode } : {}),
      ...(degradedToLexical && lastError ? { lastError } : {}),
      updatedAt: nowIso,
    });
    return {
      paused: false,
      retrievalMode: hybridSucceeded ? "hybrid" : "lexical",
      degradedToLexical,
      ...(degradedToLexical && lastErrorCode ? { lastErrorCode } : {}),
      ...(degradedToLexical && lastError ? { lastError } : {}),
      results: [],
    };
  }

  const maxLexical = Math.max(
    1e-6,
    ...Array.from(candidateMap.values()).map((c) => c.lexicalScore),
  );
  // Pre-rank the fused union and cap rerank batch at MAX_FUSED_RERANK_CANDIDATES (24).
  let preRanked = Array.from(candidateMap.values())
    .map((entry) => {
      const normLex = entry.lexicalScore / maxLexical;
      const preScore = denseScores.size > 0 ? 0.65 * entry.denseScore + 0.35 * normLex : normLex;
      return { ...entry, preScore };
    })
    .sort((a, b) => b.preScore - a.preScore)
    .slice(0, MAX_FUSED_RERANK_CANDIDATES);

  let scores = preRanked.map((c) => c.preScore);

  if (useRerank && preRanked.length > 0) {
    // Recheck pause, live binding, live side ownership, per-origin exclusions, query exclusions,
    // AND endpoint config under the revocation coordinator right before sending to the reranker!
    const preRerankLive = await filterLiveAuthorizedDocs({
      stateDir: input.stateDir,
      binding: input.binding,
      callerThreadId: input.threadId,
      ...(input.callerArchived !== undefined ? { callerArchived: input.callerArchived } : {}),
      docs: preRanked.map((entry) => entry.doc),
      expectedConfig,
      expectedExclusions,
      outboundQueries: outboundQueryVariants,
      ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
      ...(input.getNowMs ? { getNowMs: input.getNowMs } : {}),
      ...(input.isBindingLive ? { isBindingLive: input.isBindingLive } : {}),
      ...(input.isSideThreadLive ? { isSideThreadLive: input.isSideThreadLive } : {}),
      ...(input.resolveSideThreadState
        ? { resolveSideThreadState: input.resolveSideThreadState }
        : {}),
    });
    if (preRerankLive.paused) {
      return { paused: true, retrievalMode: "lexical", degradedToLexical: false, results: [] };
    }
    if (preRerankLive.invalidated) {
      return { paused: false, retrievalMode: "lexical", degradedToLexical: false, results: [] };
    }
    if (preRerankLive.callerArchived === true) {
      // Caller transitioned to archived before rerank: skip outbound fetchRerank and score the
      // FULL own-chat corpus lexically so capped shared candidates never hide a valid private note.
      return await runArchivedOwnChatLexicalFallback();
    }
    if (
      hasInFlightBindingRevocation(input.stateDir, input.binding.id) ||
      getBindingRevocationGeneration(input.stateDir, input.binding.id) !==
        preRerankLive.authorizedRevocationGen
    ) {
      return { paused: false, retrievalMode: "lexical", degradedToLexical: false, results: [] };
    }
    const preRerankByRef = new Map(preRerankLive.docs.map((d) => [d.ref, d] as const));
    preRanked = preRanked.flatMap((entry) => {
      const liveDoc = preRerankByRef.get(entry.doc.ref);
      if (!liveDoc) return [];
      if (liveDoc.text !== entry.doc.text) {
        const rescored = scoreLexicalDocuments(safeOutboundQuery || input.query, [liveDoc], nowMs);
        return [{ ...entry, doc: liveDoc, lexicalScore: rescored[0]?.score ?? 0 }];
      }
      return [entry];
    });
    scores = preRanked.map((c) => c.preScore);

    if (preRanked.length > 0) {
      const bound = resolveOriginBoundApiKey({
        nextBaseUrl: retrievalConfig.rerank.baseUrl,
        savedBaseUrl: retrievalConfig.rerank.baseUrl,
        savedApiKey: retrievalConfig.rerank.apiKey,
        savedApiKeyOrigin: retrievalConfig.rerank.apiKeyOrigin,
      });
      try {
        const rawReranked = await fetchRerank(
          {
            baseUrl: retrievalConfig.rerank.baseUrl,
            model: retrievalConfig.rerank.model,
            ...(bound.apiKey ? { apiKey: bound.apiKey } : {}),
          },
          safeOutboundQuery,
          preRanked.map((c) => c.doc.text.slice(0, MAX_HYBRID_DOC_CHARS)),
          preRanked.length,
          fetchImpl,
        );
        if (rawReranked.size === preRanked.length) {
          const normalizedRerank = normalizeRerankScores(rawReranked, retrievalConfig.rerank.model);
          for (let i = 0; i < preRanked.length; i += 1) {
            const rScore = normalizedRerank.get(i)!;
            scores[i] = 0.7 * rScore + 0.3 * preRanked[i]!.preScore;
          }
          hybridSucceeded = true;
          rerankStatus = "ok";
        } else {
          degradedToLexical = true;
          rerankStatus = "degraded";
          lastErrorCode = "invalid_payload";
          lastError =
            rawReranked.size === 0
              ? "Rerank endpoint returned no scores."
              : "Rerank endpoint returned incomplete candidate scores.";
        }
      } catch (cause) {
        const sanitized = sanitizeRetrievalError(cause);
        degradedToLexical = true;
        rerankStatus = "degraded";
        lastErrorCode = sanitized.code;
        lastError = sanitized.message;
      }
    }
  }

  // Persist mutable health ONLY to retrieval-health.json fenced by configRevision + configEpoch + fingerprint.
  await store.writeRetrievalHealth({
    version: 1,
    bindingId: input.binding.id,
    configRevision,
    ...(configEpoch ? { configEpoch } : {}),
    configFingerprint,
    degradedToLexical,
    embeddingStatus,
    rerankStatus,
    ...(degradedToLexical && lastErrorCode ? { lastErrorCode } : {}),
    ...(degradedToLexical && lastError ? { lastError } : {}),
    updatedAt: nowIso,
  });

  // Perform the FINAL live binding + pause + side ownership + per-origin exclusion + expiry check
  // AFTER ALL awaited bookkeeping so no concurrent Forget, side deletion, expiry, or Pause leaks!
  const finalLive = await filterLiveAuthorizedDocs({
    stateDir: input.stateDir,
    binding: input.binding,
    callerThreadId: input.threadId,
    ...(input.callerArchived !== undefined ? { callerArchived: input.callerArchived } : {}),
    docs: preRanked.map((entry) => entry.doc),
    ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
    ...(input.getNowMs ? { getNowMs: input.getNowMs } : {}),
    ...(input.isBindingLive ? { isBindingLive: input.isBindingLive } : {}),
    ...(input.isSideThreadLive ? { isSideThreadLive: input.isSideThreadLive } : {}),
    ...(input.resolveSideThreadState
      ? { resolveSideThreadState: input.resolveSideThreadState }
      : {}),
  });
  if (finalLive.paused) {
    return { paused: true, retrievalMode: "lexical", degradedToLexical: false, results: [] };
  }
  if (finalLive.invalidated) {
    return { paused: false, retrievalMode: "lexical", degradedToLexical: false, results: [] };
  }
  if (finalLive.callerArchived === true) {
    return await runArchivedOwnChatLexicalFallback();
  }
  const finalByRef = new Map(finalLive.docs.map((d) => [d.ref, d] as const));

  const mode: "lexical" | "hybrid" = hybridSucceeded ? "hybrid" : "lexical";
  const ranked = preRanked
    .flatMap((entry, idx) => {
      const liveDoc = finalByRef.get(entry.doc.ref);
      if (!liveDoc) return [];
      if (liveDoc.text !== entry.doc.text) {
        const rescored = scoreLexicalDocuments(safeOutboundQuery || input.query, [liveDoc], nowMs);
        const nextLex = rescored[0]?.score ?? 0;
        if (nextLex <= 0) return [];
        return [{ doc: liveDoc, score: scores[idx]!, lexicalScore: nextLex }];
      }
      return [{ doc: liveDoc, score: scores[idx]!, lexicalScore: entry.lexicalScore }];
    })
    .filter((entry) => (mode === "lexical" ? entry.lexicalScore > 0 : entry.score > 0.05))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  return {
    paused: false,
    retrievalMode: mode,
    degradedToLexical,
    ...(degradedToLexical && lastErrorCode ? { lastErrorCode } : {}),
    ...(degradedToLexical && lastError ? { lastError } : {}),
    results: ranked.map(({ doc, score }) => ({
      ref: doc.ref,
      sourceKind: doc.sourceKind,
      score: Number(score.toFixed(4)),
      observedAt: doc.observedAt,
      speaker: doc.speaker,
      excerpt: buildExcerpt(doc.text, safeOutboundQuery),
      retrievalMode: mode,
    })),
  };
}

/**
 * Fast, strictly local-only pre-turn auto-recall (zero outbound HTTP calls, bounded timeout,
 * strictly fail-closed on paused/archived/retired/corrupt exclusions/expired/side-isolated docs).
 */
export async function searchLocalPreTurnRecall(input: {
  readonly stateDir: string;
  readonly binding: Binding;
  readonly threadId: ThreadId;
  readonly callerArchived?: boolean;
  readonly query: string;
  readonly limit?: number;
  readonly nowMs: number;
  readonly nowIso: string;
  readonly timeoutMs?: number;
}): Promise<readonly RetrievalHit[]> {
  if (input.callerArchived === true) return [];
  const timeoutMs = Math.max(20, Math.min(500, Math.trunc(input.timeoutMs ?? 200)));
  const signal = AbortSignal.timeout(timeoutMs);
  let onAbort: (() => void) | undefined;
  const timeoutPromise = new Promise<null>((resolve) => {
    if (signal.aborted) {
      resolve(null);
      return;
    }
    onAbort = () => resolve(null);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const res = await Promise.race([
      searchScopedMemory({
        stateDir: input.stateDir,
        binding: input.binding,
        threadId: input.threadId,
        ...(input.callerArchived !== undefined ? { callerArchived: input.callerArchived } : {}),
        query: input.query,
        limit: Math.max(1, Math.min(10, input.limit ?? 8)),
        localOnly: true,
        nowMs: input.nowMs,
        nowIso: input.nowIso,
      }).catch(() => null),
      timeoutPromise,
    ]);
    if (!res || res.paused) return [];
    return res.results;
  } finally {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}

function sliceLinesBounded(
  content: string,
  startLine?: number,
  endLine?: number,
): { readonly content: string; readonly truncated: boolean; readonly totalLines: number } {
  const lines = content.split(/\r\n?|\n/u);
  const start = Math.max(1, startLine ?? 1);
  const end = Math.min(lines.length, endLine ?? lines.length);
  const sliced = lines.slice(start - 1, end).join("\n");
  if (sliced.length <= MAX_GET_CHARS) {
    return {
      content: sliced,
      truncated: start > 1 || end < lines.length,
      totalLines: lines.length,
    };
  }
  return {
    content: sliced.slice(0, MAX_GET_CHARS),
    truncated: true,
    totalLines: lines.length,
  };
}

export async function getScopedMemoryRef(input: {
  readonly stateDir: string;
  readonly binding: Binding;
  readonly threadId: ThreadId;
  readonly callerArchived?: boolean;
  readonly ref: string;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly nowMs?: number;
  readonly getNowMs?: () => number | Promise<number>;
  readonly chatHistory?: readonly ScopedChatHistorySnippet[];
  readonly authorizedSideThreadIds?: readonly ThreadId[];
  readonly isBindingLive?: () => Promise<boolean>;
  readonly isSideThreadLive?: (threadId: ThreadId) => Promise<boolean>;
  readonly resolveSideThreadState?: (threadId: ThreadId) => Promise<SideThreadLiveState>;
}): Promise<RetrievalGetResponse> {
  const liveNowMs = () => resolveRetrievalNowMs(input.nowMs, input.getNowMs);
  const nowMs = await liveNowMs();
  const store = memoryVersionStore(input.stateDir);
  if (await readMemoryPaused(input.stateDir, input.binding.id)) {
    return {
      paused: true,
      found: false,
      ref: input.ref,
      content: "",
      truncated: false,
      totalLines: 0,
    };
  }

  const exclusionsStore = await store.readExclusions(input.binding.id);
  const exclusions = buildExclusionLookup(exclusionsStore, input.threadId);
  const ref = input.ref.trim();
  const isSideCallerInitial =
    isPavraSideChat(input.threadId) && input.threadId !== input.binding.threadId;
  if (
    isSideCallerInitial &&
    input.callerArchived === true &&
    isSharedPersonalRef(ref, undefined, input.threadId)
  ) {
    return {
      paused: false,
      found: false,
      ref,
      content: "",
      truncated: false,
      totalLines: 0,
    };
  }

  type RecheckResult =
    | boolean
    | {
        readonly ok: true;
        readonly refreshedFullContent?: string;
        readonly sliceStart?: number;
        readonly sliceEnd?: number;
      };

  const finalizeGet = async (
    result: RetrievalGetResponse,
    recheckTyped?: (
      liveExclusions: ExclusionLookup,
      liveExclusionsStore: MemoryExclusionsStore,
    ) => Promise<RecheckResult>,
    originThreadId?: ThreadId,
  ): Promise<RetrievalGetResponse> => {
    if (await readMemoryPaused(input.stateDir, input.binding.id)) {
      return {
        paused: true,
        found: false,
        ref,
        content: "",
        truncated: false,
        totalLines: 0,
      };
    }
    try {
      const checkOrigin = originThreadId ?? input.threadId;
      const isSideOrigin = isPavraSideChat(checkOrigin) && checkOrigin !== input.binding.threadId;
      const isSideCallerThread =
        isPavraSideChat(input.threadId) && input.threadId !== input.binding.threadId;
      const requiresActiveSharedAccess =
        isSharedPersonalRef(ref, originThreadId, input.threadId) ||
        (result.sourceKind !== undefined &&
          isSharedPersonalMemoryDoc(
            {
              sourceKind: result.sourceKind,
              ...(originThreadId !== undefined ? { originThreadId } : {}),
            },
            input.threadId,
          ));

      // Always await async ownership callbacks FIRST (sibling origin BEFORE caller) so pausing,
      // forgetting, late caller archival, or deletion is immediately reflected in the final reads!
      if (input.isBindingLive && !(await input.isBindingLive())) {
        return { paused: false, found: false, ref, content: "", truncated: false, totalLines: 0 };
      }
      if (isSideOrigin && checkOrigin !== input.threadId) {
        if (input.resolveSideThreadState) {
          const originState = await input
            .resolveSideThreadState(checkOrigin)
            .catch(() => "retired" as const);
          if (originState !== "active") {
            return {
              paused: false,
              found: false,
              ref,
              content: "",
              truncated: false,
              totalLines: 0,
            };
          }
        } else if (input.isSideThreadLive && !(await input.isSideThreadLive(checkOrigin))) {
          return { paused: false, found: false, ref, content: "", truncated: false, totalLines: 0 };
        }
      }
      let callerArchivedFromResolver = input.callerArchived === true;
      if (isSideCallerThread) {
        if (input.resolveSideThreadState) {
          const callerState = await input
            .resolveSideThreadState(input.threadId)
            .catch(() => "retired" as const);
          if (callerState === "retired") {
            return {
              paused: false,
              found: false,
              ref,
              content: "",
              truncated: false,
              totalLines: 0,
            };
          }
          if (callerState === "archived") callerArchivedFromResolver = true;
        } else if (input.isSideThreadLive && !(await input.isSideThreadLive(input.threadId))) {
          return { paused: false, found: false, ref, content: "", truncated: false, totalLines: 0 };
        }
      }

      const [pausedNow, liveBinding, liveExclusionsStore] = await Promise.all([
        readMemoryPaused(input.stateDir, input.binding.id),
        assistantHome(input.stateDir, "personal").readBinding(),
        store.readExclusions(input.binding.id),
      ]);
      if (pausedNow) {
        return { paused: true, found: false, ref, content: "", truncated: false, totalLines: 0 };
      }
      if (
        !liveBinding ||
        liveBinding.id !== input.binding.id ||
        liveBinding.threadId !== input.binding.threadId ||
        (input.binding.launched && !liveBinding.launched)
      ) {
        return { paused: false, found: false, ref, content: "", truncated: false, totalLines: 0 };
      }
      if (isSideOrigin || isSideCallerThread) {
        const [workspace, pinState] = await Promise.all([
          assistantWorkspaceStore(input.stateDir).read(input.binding),
          chatPinStore(input.stateDir).read(input.binding.id),
        ]);
        if (isSideCallerThread) {
          const callerEntry = workspace.chats.find((c) => c.threadId === input.threadId);
          if (
            pinState.deletedThreadIds.includes(input.threadId) ||
            !callerEntry ||
            ((callerEntry.archived || callerArchivedFromResolver) && requiresActiveSharedAccess)
          ) {
            return {
              paused: false,
              found: false,
              ref,
              content: "",
              truncated: false,
              totalLines: 0,
            };
          }
        }
        if (isSideOrigin) {
          if (pinState.deletedThreadIds.includes(checkOrigin)) {
            return {
              paused: false,
              found: false,
              ref,
              content: "",
              truncated: false,
              totalLines: 0,
            };
          }
          const entry = workspace.chats.find((c) => c.threadId === checkOrigin);
          if (!entry || (checkOrigin !== input.threadId && entry.archived)) {
            return {
              paused: false,
              found: false,
              ref,
              content: "",
              truncated: false,
              totalLines: 0,
            };
          }
        }
      }
      const originExclusions = buildExclusionLookup(liveExclusionsStore, checkOrigin);
      const liveExclusions =
        checkOrigin === input.threadId
          ? originExclusions
          : mergeExclusionLookups(
              originExclusions,
              buildExclusionLookup(liveExclusionsStore, input.threadId),
            );
      let effectiveResult = result;
      if (recheckTyped) {
        const recheck = await recheckTyped(liveExclusions, liveExclusionsStore);
        if (recheck === false) {
          return { paused: false, found: false, ref, content: "", truncated: false, totalLines: 0 };
        }
        if (typeof recheck === "object" && recheck.refreshedFullContent !== undefined) {
          effectiveResult = {
            ...result,
            ...sliceLinesBounded(
              recheck.refreshedFullContent,
              recheck.sliceStart ?? input.startLine,
              recheck.sliceEnd ?? input.endLine,
            ),
          };
        }
      }
      const scrubbed = filterExcludedMemoryLines(effectiveResult.content, liveExclusions).content;
      if (!scrubbed.trim()) {
        return { paused: false, found: false, ref, content: "", truncated: false, totalLines: 0 };
      }
      return { ...effectiveResult, content: redactMemorySecrets(scrubbed).text };
    } catch {
      return { paused: false, found: false, ref, content: "", truncated: false, totalLines: 0 };
    }
  };

  if (ref === "memory" || ref.startsWith("memory:L")) {
    const home = assistantHome(input.stateDir, "personal");
    const [{ content: rawContent }, claimsStore, claimMetaEntries] = await Promise.all([
      home.readMemory(input.binding),
      store.readAllClaims(input.binding.id),
      store.readClaimMetaEntries(input.binding.id),
    ]);
    // Redact complete MEMORY.md BEFORE splitting lines so multiline PEM private keys are redacted
    // cleanly while preserving exact 1-based line numbers for `memory:L<n>`!
    const rawLines = rawContent.split(/\r\n?|\n/u);
    const redactedLines = redactMemorySecretsPreservingLines(rawContent).text.split(/\r\n?|\n/u);
    const lineMatch = /^memory:L(\d+)$/u.exec(ref);
    const buildMaskedMemory = (
      lookup: ExclusionLookup,
      expiredIdx: ReturnType<typeof buildExpiredClaimIndex>,
    ): { readonly masked: string; readonly targetSuppressed: boolean } => {
      const isLineSuppressed = (line: string) =>
        line.trim().length > 0 &&
        (matchesExcludedContentHash(line, lookup.contentHashes, lookup.legacyContentHashes) ||
          filterExpiredClaimLinesWithIndex(line, expiredIdx).removedCount > 0);
      if (lineMatch) {
        const targetIdx = Number(lineMatch[1]) - 1;
        const targetLine = rawLines[targetIdx];
        if (targetLine === undefined || isLineSuppressed(targetLine)) {
          return { masked: "", targetSuppressed: true };
        }
      }
      const masked = rawLines
        .map((line, idx) => (isLineSuppressed(line) ? "" : (redactedLines[idx] ?? "")))
        .join("\n");
      return { masked, targetSuppressed: false };
    };
    const initialExpiredIdx = buildExpiredClaimIndex(claimsStore.claims, nowMs, claimMetaEntries);
    const initialMemExclusions = mergeExclusionLookups(
      exclusions,
      buildOriginExcludedClaimLookup({
        claims: claimsStore.claims,
        exclusionsStore,
        callerThreadId: input.threadId,
        nowMs,
      }),
    );
    const initialMasked = buildMaskedMemory(initialMemExclusions, initialExpiredIdx);
    if (initialMasked.targetSuppressed) {
      return { paused: false, found: false, ref, content: "", truncated: false, totalLines: 0 };
    }
    const defaultStart = lineMatch ? Number(lineMatch[1]) : input.startLine;
    const defaultEnd = lineMatch ? Math.min(defaultStart! + 15, rawLines.length) : input.endLine;
    const bounded = sliceLinesBounded(
      initialMasked.masked,
      input.startLine ?? defaultStart,
      input.endLine ?? defaultEnd,
    );
    return finalizeGet(
      { paused: false, found: true, ref, sourceKind: "memory", ...bounded },
      async (liveExclusions, liveExclusionsStore) => {
        const [liveClaims, liveMeta, checkNowMs] = await Promise.all([
          store.readAllClaims(input.binding.id),
          store.readClaimMetaEntries(input.binding.id),
          liveNowMs(),
        ]);
        const liveExpiredIdx = buildExpiredClaimIndex(liveClaims.claims, checkNowMs, liveMeta);
        const liveMemExclusions = mergeExclusionLookups(
          liveExclusions,
          buildOriginExcludedClaimLookup({
            claims: liveClaims.claims,
            exclusionsStore: liveExclusionsStore,
            callerThreadId: input.threadId,
            nowMs: checkNowMs,
          }),
        );
        const liveMasked = buildMaskedMemory(liveMemExclusions, liveExpiredIdx);
        if (liveMasked.targetSuppressed) return false;
        return {
          ok: true,
          refreshedFullContent: liveMasked.masked,
          ...(input.startLine !== undefined || defaultStart !== undefined
            ? { sliceStart: input.startLine ?? defaultStart }
            : {}),
          ...(input.endLine !== undefined || defaultEnd !== undefined
            ? { sliceEnd: input.endLine ?? defaultEnd }
            : {}),
        };
      },
      input.binding.threadId,
    );
  }

  if (ref.startsWith("claim:")) {
    const claimId = ref.slice("claim:".length);
    const [claims, claimMetaEntries] = await Promise.all([
      store.readAllClaims(input.binding.id),
      store.readClaimMetaEntries(input.binding.id),
    ]);
    const initialExpiredIdx = buildExpiredClaimIndex(claims.claims, nowMs, claimMetaEntries);
    const initialClaimExcluded = buildClaimExclusionFilter(exclusionsStore, input.threadId);
    const isClaimVisibleForGet = (
      candidate: PavraMemoryClaim,
      checkNowMs: number,
      expIdx: ReturnType<typeof buildExpiredClaimIndex>,
      isExcludedFn: (c: PavraMemoryClaim) => boolean,
    ): boolean =>
      isClaimEffective(candidate, checkNowMs) &&
      !expIdx.expiredClaimIds.has(candidate.claimId.toLowerCase()) &&
      !isExcludedFn(candidate);
    const formatClaimGetPayload = (
      target: PavraMemoryClaim,
      allClaims: readonly PavraMemoryClaim[],
      checkNowMs: number,
      expIdx: ReturnType<typeof buildExpiredClaimIndex>,
      isExcludedFn: (c: PavraMemoryClaim) => boolean,
    ): string => {
      const predecessorVisible =
        target.supersedesClaimId !== undefined &&
        allClaims.some(
          (other) =>
            other.claimId === target.supersedesClaimId &&
            other.status !== "forgotten" &&
            isClaimNotExpiredForExplain(other, checkNowMs, expIdx) &&
            !isExcludedFn(other),
        );
      return JSON.stringify({
        claimId: target.claimId,
        kind: target.kind,
        salience: target.salience,
        confidence: target.confidence,
        speaker: target.speaker,
        text: redactMemorySecrets(target.text).text,
        ...(target.quote ? { quote: redactMemorySecrets(target.quote).text } : {}),
        ...(target.sourcePath ? { sourcePath: target.sourcePath } : {}),
        ...(target.sourceLine ? { sourceLine: target.sourceLine } : {}),
        ...(target.validUntil ? { validUntil: target.validUntil } : {}),
        ...(predecessorVisible && target.supersedesClaimId
          ? { supersedesClaimId: target.supersedesClaimId }
          : {}),
        observedAt: target.updatedAt,
        evidenceHandles: target.evidenceHandles,
      });
    };
    const claim = claims.claims.find(
      (c) =>
        c.claimId === claimId &&
        isClaimVisibleForGet(c, nowMs, initialExpiredIdx, initialClaimExcluded),
    );
    if (!claim) {
      return { paused: false, found: false, ref, content: "", truncated: false, totalLines: 0 };
    }
    const text = formatClaimGetPayload(
      claim,
      claims.claims,
      nowMs,
      initialExpiredIdx,
      initialClaimExcluded,
    );
    return finalizeGet(
      {
        paused: false,
        found: true,
        ref,
        sourceKind: "claim",
        ...sliceLinesBounded(text, input.startLine, input.endLine),
      },
      async (_liveExclusions, liveExclusionsStore) => {
        const liveClaimExcluded = buildClaimExclusionFilter(liveExclusionsStore, input.threadId);
        // Re-check original typed claim + fresh claim metadata on any concurrent Forget or expiry!
        if (liveClaimExcluded(claim)) return false;
        const [freshClaims, freshMeta, checkNowMs] = await Promise.all([
          store.readAllClaims(input.binding.id),
          store.readClaimMetaEntries(input.binding.id),
          liveNowMs(),
        ]);
        const freshExpiredIdx = buildExpiredClaimIndex(freshClaims.claims, checkNowMs, freshMeta);
        const liveClaim = freshClaims.claims.find((c) => c.claimId === claimId);
        if (
          !liveClaim ||
          !isClaimVisibleForGet(liveClaim, checkNowMs, freshExpiredIdx, liveClaimExcluded)
        ) {
          return false;
        }
        return {
          ok: true,
          refreshedFullContent: formatClaimGetPayload(
            liveClaim,
            freshClaims.claims,
            checkNowMs,
            freshExpiredIdx,
            liveClaimExcluded,
          ),
        };
      },
    );
  }

  // Legacy numeric `saved_excerpt:<idx>` compatibility fallback
  const legacySavedMatch = /^saved_excerpt:(\d+)$/u.exec(ref);
  if (legacySavedMatch) {
    const workspace = await assistantWorkspaceStore(input.stateDir).read(input.binding);
    const item = workspace.saved[Number(legacySavedMatch[1])];
    if (!item) {
      return { paused: false, found: false, ref, content: "", truncated: false, totalLines: 0 };
    }
    const savedRef = stableSavedExcerptRef(item.source, item.text);
    if (
      matchesExcludedContentHash(
        item.text,
        exclusions.contentHashes,
        exclusions.legacyContentHashes,
      ) ||
      exclusions.sourceHandleHashes.has(fingerprintSourceHandle(savedRef))
    ) {
      return { paused: false, found: false, ref, content: "", truncated: false, totalLines: 0 };
    }
    return finalizeGet(
      {
        paused: false,
        found: true,
        ref,
        sourceKind: "saved_excerpt",
        ...sliceLinesBounded(redactMemorySecrets(item.text).text, input.startLine, input.endLine),
      },
      async (liveExclusions) =>
        !matchesExcludedContentHash(
          item.text,
          liveExclusions.contentHashes,
          liveExclusions.legacyContentHashes,
        ) && !liveExclusions.sourceHandleHashes.has(fingerprintSourceHandle(savedRef)),
      input.binding.threadId,
    );
  }

  if (ref.startsWith("home_note:")) {
    const relPath = ref.slice("home_note:".length);
    const parts = relPath.split("/");
    const validRel =
      parts.length >= 1 &&
      parts.length <= 5 &&
      parts.slice(0, -1).every((seg) => isSafeLibrarySegment(seg)) &&
      isSafeTextNoteFilename(parts[parts.length - 1]!);
    if (
      !validRel ||
      exclusions.sourceHandleHashes.has(fingerprintSourceHandle(`home_note:${relPath}`))
    ) {
      return { paused: false, found: false, ref, content: "", truncated: false, totalLines: 0 };
    }
    try {
      const notesDir = await ensureHomeNotesDirChain(input.stateDir, input.binding);
      const parentDir =
        parts.length > 1 ? await ensureSubdirChain(notesDir, parts.slice(0, -1), false) : notesDir;
      const filePath = NodePath.join(parentDir, parts[parts.length - 1]!);
      const rawContent = await readPrivateFile(filePath, { maxBytes: MAX_HOME_NOTE_BYTES });
      const filterHomeNoteContent = async (
        liveExcl: ReturnType<typeof buildExclusionLookup>,
        checkNowMs: number,
      ): Promise<string> => {
        const exclFiltered = filterExcludedMemoryLines(rawContent, liveExcl).content;
        if (!/\bclaim:[0-9a-f-]{36}\b/iu.test(exclFiltered)) {
          return redactMemorySecrets(exclFiltered).text;
        }
        const [claimsStore, claimMetaEntries] = await Promise.all([
          store.readAllClaims(input.binding.id),
          store.readClaimMetaEntries(input.binding.id),
        ]);
        if (claimsStore.claims.length === 0 && claimMetaEntries.length === 0) {
          return redactMemorySecrets(exclFiltered).text;
        }
        const expiredIdx = buildExpiredClaimIndex(
          claimsStore.claims,
          checkNowMs,
          claimMetaEntries,
          {
            includeNorms: false,
          },
        );
        const expFiltered = filterExpiredClaimLinesWithIndex(exclFiltered, expiredIdx, {
          explicitClaimIdOnly: true,
        }).content;
        return redactMemorySecrets(expFiltered).text;
      };
      const content = await filterHomeNoteContent(exclusions, nowMs);
      if (!content.trim()) {
        return { paused: false, found: false, ref, content: "", truncated: false, totalLines: 0 };
      }
      return finalizeGet(
        {
          paused: false,
          found: true,
          ref,
          sourceKind: "home_note",
          ...sliceLinesBounded(content, input.startLine, input.endLine),
        },
        async (liveExclusions) => {
          if (
            liveExclusions.sourceHandleHashes.has(fingerprintSourceHandle(`home_note:${relPath}`))
          ) {
            return false;
          }
          const refreshed = await filterHomeNoteContent(liveExclusions, await liveNowMs());
          if (!refreshed.trim()) return false;
          return { ok: true, refreshedFullContent: refreshed };
        },
        input.binding.threadId,
      );
    } catch {
      return { paused: false, found: false, ref, content: "", truncated: false, totalLines: 0 };
    }
  }

  const docs = await loadScopedMemoryDocuments({
    stateDir: input.stateDir,
    binding: input.binding,
    threadId: input.threadId,
    ...(input.callerArchived !== undefined ? { callerArchived: input.callerArchived } : {}),
    nowMs,
    ...(input.chatHistory ? { chatHistory: input.chatHistory } : {}),
    ...(input.authorizedSideThreadIds
      ? { authorizedSideThreadIds: input.authorizedSideThreadIds }
      : {}),
  });
  const doc =
    docs.find((entry) => entry.ref === ref) ??
    docs.find((entry) => entry.canonicalHandles?.includes(ref) === true);
  if (!doc) {
    return { paused: false, found: false, ref, content: "", truncated: false, totalLines: 0 };
  }
  return finalizeGet(
    {
      paused: false,
      found: true,
      ref,
      sourceKind: doc.sourceKind,
      ...sliceLinesBounded(doc.text, input.startLine, input.endLine),
    },
    async (liveExclusions, liveExclusionsStore) => {
      if (isDocumentExcluded(doc, liveExclusions)) return false;
      {
        const [liveClaims, liveMeta, checkNowMs] = await Promise.all([
          store.readAllClaims(input.binding.id),
          store.readClaimMetaEntries(input.binding.id),
          liveNowMs(),
        ]);
        const liveExpiredIdx = buildExpiredClaimIndex(liveClaims.claims, checkNowMs, liveMeta);
        let refreshedContent = doc.text;
        let contentChanged = false;
        if (
          doc.sourceKind === "dream_log" ||
          doc.sourceKind === "relationship" ||
          doc.sourceKind === "playbook"
        ) {
          const [liveWs, livePin] = await Promise.all([
            assistantWorkspaceStore(input.stateDir).read(input.binding),
            chatPinStore(input.stateDir).read(input.binding.id),
          ]);
          const liveInactiveSides = new Set<string>(livePin.deletedThreadIds);
          for (const chat of liveWs.chats) {
            if (chat.archived && chat.threadId !== input.binding.threadId) {
              liveInactiveSides.add(chat.threadId);
            }
          }
          const baseText = doc.fullTextForRevalidation ?? doc.text;
          let filtered = filterOriginScopedMarkdownLines(baseText, {
            inactiveSideThreads: liveInactiveSides,
            exclusionsStore: liveExclusionsStore,
            pruneEmptySubheadings: doc.sourceKind === "dream_log",
          }).content;
          filtered = filterExcludedMemoryLines(filtered, liveExclusions).content;
          const liveOriginLookup = buildOriginExcludedClaimLookup({
            claims: liveClaims.claims,
            exclusionsStore: liveExclusionsStore,
            callerThreadId: input.threadId,
            nowMs: checkNowMs,
          });
          if (
            liveOriginLookup.contentHashes.size > 0 ||
            liveOriginLookup.sourceHandleHashes.size > 0
          ) {
            filtered = filterExcludedMemoryLines(filtered, liveOriginLookup).content;
          }
          if (!liveExpiredIdx.isEmpty) {
            filtered = filterExpiredClaimLinesWithIndex(filtered, liveExpiredIdx).content;
          }
          filtered = filtered
            .split(/\r\n?|\n/u)
            .filter((line) => {
              const t = line.trim();
              if (!t || /^#{1,4}\s+/u.test(t)) return true;
              return !textMatchesExclusionLookup(
                t.replace(/\s*<!--[^>]*-->\s*$/u, "").trim(),
                liveExclusions,
              );
            })
            .map((l) => l.replace(/\s*<!--[^>]*-->\s*$/u, "").trimEnd())
            .join("\n")
            .trim();
          const hasBody = filtered
            .split(/\r\n?|\n/u)
            .some((l) => l.trim().length > 0 && !/^#{1,4}\s+/u.test(l.trim()));
          if (!hasBody) return false;
          return { ok: true, refreshedFullContent: redactMemorySecrets(filtered).text };
        }
        if (doc.sourceKind === "memory" && !doc.ref.startsWith("standing:")) {
          const liveOriginLookup = buildOriginExcludedClaimLookup({
            claims: liveClaims.claims,
            exclusionsStore: liveExclusionsStore,
            callerThreadId: input.threadId,
            nowMs: checkNowMs,
          });
          if (
            liveOriginLookup.contentHashes.size > 0 ||
            liveOriginLookup.sourceHandleHashes.size > 0
          ) {
            const originRes = filterExcludedMemoryLines(refreshedContent, liveOriginLookup);
            if (originRes.removedCount > 0) {
              if (!originRes.content.trim()) return false;
              refreshedContent = originRes.content;
              contentChanged = true;
            }
          }
        }
        if (!liveExpiredIdx.isEmpty) {
          if (doc.sourceKind === "daily_note") {
            const handleExpired = (doc.canonicalHandles ?? []).some(
              (h) =>
                /^claim:/iu.test(h) &&
                liveExpiredIdx.expiredClaimIds.has(h.slice("claim:".length).toLowerCase()),
            );
            if (
              handleExpired ||
              filterExpiredClaimLinesWithIndex(refreshedContent, liveExpiredIdx).removedCount > 0
            ) {
              return false;
            }
          } else if (doc.ref.startsWith("standing:")) {
            const baseText = doc.fullTextForRevalidation ?? doc.text;
            const expRes = filterExpiredClaimLinesWithIndex(baseText, liveExpiredIdx, {
              explicitClaimIdOnly: true,
            });
            if (expRes.removedCount > 0) {
              const refreshed = expRes.content.trim().slice(0, 6_000).trim();
              if (!refreshed) return false;
              return { ok: true, refreshedFullContent: refreshed };
            }
          } else if (doc.sourceKind === "memory") {
            const expRes = filterExpiredClaimLinesWithIndex(refreshedContent, liveExpiredIdx);
            if (expRes.removedCount > 0) {
              if (!expRes.content.trim()) return false;
              return { ok: true, refreshedFullContent: expRes.content };
            }
          }
        }
        if (contentChanged) {
          return { ok: true, refreshedFullContent: refreshedContent };
        }
      }
      return true;
    },
    doc.originThreadId,
  );
}

export async function explainScopedClaims(input: {
  readonly stateDir: string;
  readonly binding: Binding;
  readonly threadId: ThreadId;
  readonly claimId?: string;
  readonly query?: string;
  readonly nowMs?: number;
  readonly getNowMs?: () => number | Promise<number>;
  readonly isBindingLive?: () => Promise<boolean>;
  readonly isSideThreadLive?: (threadId: ThreadId) => Promise<boolean>;
}): Promise<{
  readonly paused: boolean;
  readonly claims: readonly {
    readonly claim: PavraMemoryClaim;
    readonly effectiveStatus: PavraMemoryClaim["status"];
    readonly hasConflict: boolean;
    readonly lifecycle?: ClaimLifecycleEntry;
    readonly predecessorChain: readonly PavraMemoryClaim[];
    readonly supersededByClaimIds: readonly string[];
  }[];
}> {
  const store = memoryVersionStore(input.stateDir);
  if (await readMemoryPaused(input.stateDir, input.binding.id)) {
    return { paused: true, claims: [] };
  }
  const isSideCaller = isPavraSideChat(input.threadId) && input.threadId !== input.binding.threadId;

  // Run async ownership checks first so deletions, replacements, or pauses during authorization
  // are observed by the authoritative disk reads below.
  if (input.isBindingLive && !(await input.isBindingLive().catch(() => false))) {
    return { paused: false, claims: [] };
  }
  if (
    isSideCaller &&
    input.isSideThreadLive &&
    !(await input.isSideThreadLive(input.threadId).catch(() => false))
  ) {
    return { paused: false, claims: [] };
  }

  const [startExclusionEpoch, startSideEpochs] = await Promise.all([
    readExclusionEpoch(input.stateDir, input.binding.id),
    readSideExclusionEpochsMap(input.stateDir, input.binding.id),
  ]);
  const [
    pausedNow,
    liveBinding,
    workspace,
    pinState,
    claimsStore,
    claimMetaEntries,
    exclusionsStore,
  ] = await Promise.all([
    readMemoryPaused(input.stateDir, input.binding.id),
    assistantHome(input.stateDir, "personal")
      .readBinding()
      .catch(() => null),
    assistantWorkspaceStore(input.stateDir)
      .read(input.binding)
      .catch(() => null),
    chatPinStore(input.stateDir)
      .read(input.binding.id)
      .catch(() => null),
    store.readAllClaims(input.binding.id),
    store.readClaimMetaEntries(input.binding.id),
    store.readExclusions(input.binding.id),
  ]);
  const [endExclusionEpoch, endSideEpochs] = await Promise.all([
    readExclusionEpoch(input.stateDir, input.binding.id),
    readSideExclusionEpochsMap(input.stateDir, input.binding.id),
  ]);
  if (pausedNow || (await readMemoryPaused(input.stateDir, input.binding.id))) {
    return { paused: true, claims: [] };
  }
  if (
    !liveBinding ||
    liveBinding.id !== input.binding.id ||
    liveBinding.threadId !== input.binding.threadId ||
    (input.binding.launched && !liveBinding.launched)
  ) {
    return { paused: false, claims: [] };
  }
  if (isSideCaller) {
    if (!workspace || !pinState || pinState.deletedThreadIds.includes(input.threadId)) {
      return { paused: false, claims: [] };
    }
    const callerEntry = workspace.chats.find((chat) => chat.threadId === input.threadId);
    if (!callerEntry || callerEntry.archived) {
      return { paused: false, claims: [] };
    }
  }
  const effectiveNowMs = await resolveRetrievalNowMs(input.nowMs, input.getNowMs);
  const liveExclusionsStore =
    endExclusionEpoch !== startExclusionEpoch || !sameSideEpochMap(endSideEpochs, startSideEpochs)
      ? await store.readExclusions(input.binding.id)
      : exclusionsStore;
  const claimExcluded = buildClaimExclusionFilter(liveExclusionsStore, input.threadId);
  const expiredIndex = buildExpiredClaimIndex(claimsStore.claims, effectiveNowMs, claimMetaEntries);

  const visibleClaims = claimsStore.claims.filter(
    (c) =>
      c.status !== "forgotten" &&
      isClaimNotExpiredForExplain(c, effectiveNowMs, expiredIndex) &&
      !claimExcluded(c),
  );
  const claimById = new Map(visibleClaims.map((c) => [c.claimId, c]));

  let matched = visibleClaims;
  if (input.claimId) {
    matched = matched.filter((c) => c.claimId === input.claimId);
  } else if (input.query?.trim()) {
    const q = input.query.trim();
    const scored = scoreLexicalDocuments(
      q,
      matched.map((c) => ({
        ref: c.claimId,
        sourceKind: "claim" as const,
        text: c.quote ? `${c.text} ${c.quote}` : c.text,
        observedAt: c.updatedAt,
        speaker: c.speaker,
        salience: c.salience,
      })),
      effectiveNowMs,
    );
    matched = scored
      .slice(0, 6)
      .map((hit) => claimById.get(hit.doc.ref))
      .filter((c): c is PavraMemoryClaim => c !== undefined);
  } else {
    matched = matched.slice(0, 6);
  }

  // Final post-computation revalidation against live pause, binding replacement, caller state,
  // global + per-side exclusion epochs, and freshly read claims/expiry metadata.
  if (input.isBindingLive && !(await input.isBindingLive().catch(() => false))) {
    return { paused: false, claims: [] };
  }
  if (
    isSideCaller &&
    input.isSideThreadLive &&
    !(await input.isSideThreadLive(input.threadId).catch(() => false))
  ) {
    return { paused: false, claims: [] };
  }
  const [
    finalPaused,
    finalBinding,
    finalEpoch,
    finalSideEpochs,
    finalManifest,
    finalClaimsStore,
    finalClaimMetaEntries,
    finalClaimLifecycle,
    finalExclusionsStore,
  ] = await Promise.all([
    readMemoryPaused(input.stateDir, input.binding.id),
    assistantHome(input.stateDir, "personal")
      .readBinding()
      .catch(() => null),
    readExclusionEpoch(input.stateDir, input.binding.id),
    readSideExclusionEpochsMap(input.stateDir, input.binding.id),
    store.readManifestRaw(input.binding.id),
    store.readAllClaims(input.binding.id),
    store.readClaimMetaEntries(input.binding.id),
    store.readClaimLifecycle(input.binding.id).catch(() => new Map<string, ClaimLifecycleEntry>()),
    store.readExclusions(input.binding.id),
  ]);
  if (finalPaused) {
    return { paused: true, claims: [] };
  }
  const callerSideEpochChanged =
    isSideCaller &&
    (finalSideEpochs === null ||
      endSideEpochs === null ||
      (finalSideEpochs.get(input.threadId) ?? 0) !== (endSideEpochs.get(input.threadId) ?? 0));
  if (
    !finalBinding ||
    finalBinding.id !== input.binding.id ||
    finalBinding.threadId !== input.binding.threadId ||
    (input.binding.launched && !finalBinding.launched) ||
    finalEpoch !== endExclusionEpoch ||
    callerSideEpochChanged
  ) {
    return { paused: false, claims: [] };
  }
  if (isSideCaller) {
    const [finalWorkspace, finalPinState] = await Promise.all([
      assistantWorkspaceStore(input.stateDir)
        .read(input.binding)
        .catch(() => null),
      chatPinStore(input.stateDir)
        .read(input.binding.id)
        .catch(() => null),
    ]);
    const finalEntry = finalWorkspace?.chats.find((chat) => chat.threadId === input.threadId);
    if (
      !finalWorkspace ||
      !finalPinState ||
      finalPinState.deletedThreadIds.includes(input.threadId) ||
      !finalEntry ||
      finalEntry.archived
    ) {
      return { paused: false, claims: [] };
    }
  }
  const finalNowMs = await resolveRetrievalNowMs(input.nowMs, input.getNowMs);
  const finalClaimExcluded = buildClaimExclusionFilter(finalExclusionsStore, input.threadId);
  const finalExpiredIndex = buildExpiredClaimIndex(
    finalClaimsStore.claims,
    finalNowMs,
    finalClaimMetaEntries,
  );
  const finalVisibleClaims = finalClaimsStore.claims.filter(
    (c) =>
      c.status !== "forgotten" &&
      isClaimNotExpiredForExplain(c, finalNowMs, finalExpiredIndex) &&
      !finalClaimExcluded(c),
  );
  const finalClaimById = new Map(finalVisibleClaims.map((c) => [c.claimId, c]));
  const finalConflicts = finalManifest?.pendingConflicts ?? [];
  const finalMatched = matched
    .map((claim) => finalClaimById.get(claim.claimId))
    .filter((claim): claim is PavraMemoryClaim => claim !== undefined);

  return {
    paused: false,
    claims: finalMatched.map((claim) => {
      const predecessorChain: PavraMemoryClaim[] = [];
      const visited = new Set<string>([claim.claimId]);
      let cursorId = claim.supersedesClaimId;
      while (cursorId && !visited.has(cursorId) && predecessorChain.length < 64) {
        visited.add(cursorId);
        const prev = finalClaimById.get(cursorId);
        if (!prev || !isClaimNotExpiredForExplain(prev, finalNowMs, finalExpiredIndex)) break;
        predecessorChain.push(prev);
        cursorId = prev.supersedesClaimId;
      }
      const supersededByClaimIds: string[] = [];
      const visitedSuccessors = new Set<string>([claim.claimId]);
      const queue: string[] = [claim.claimId];
      while (queue.length > 0 && supersededByClaimIds.length < 64) {
        const currentId = queue.shift()!;
        for (const other of finalVisibleClaims) {
          if (
            other.supersedesClaimId !== currentId ||
            visitedSuccessors.has(other.claimId) ||
            !isClaimNotExpiredForExplain(other, finalNowMs, finalExpiredIndex)
          ) {
            continue;
          }
          visitedSuccessors.add(other.claimId);
          supersededByClaimIds.push(other.claimId);
          queue.push(other.claimId);
          if (supersededByClaimIds.length >= 64) break;
        }
      }
      const sanitizedPredecessorChain = predecessorChain.map((prev, idx) => {
        const nextInChain = predecessorChain[idx + 1];
        const nextVisible =
          prev.supersedesClaimId !== undefined && nextInChain?.claimId === prev.supersedesClaimId;
        if (nextVisible) return prev;
        const { supersedesClaimId: _omitted, ...rest } = prev;
        return rest;
      });
      const directPredecessorVisible =
        claim.supersedesClaimId !== undefined &&
        sanitizedPredecessorChain[0]?.claimId === claim.supersedesClaimId;
      const sanitizedClaim: PavraMemoryClaim = directPredecessorVisible
        ? claim
        : (() => {
            const { supersedesClaimId: _omitted, ...rest } = claim;
            return rest;
          })();
      const claimLife = finalClaimLifecycle.get(claim.claimId);
      return {
        claim: sanitizedClaim,
        effectiveStatus: claim.status,
        hasConflict: finalConflicts.some((conflict) => conflict.existingClaimId === claim.claimId),
        ...(claimLife ? { lifecycle: claimLife } : {}),
        predecessorChain: sanitizedPredecessorChain,
        supersededByClaimIds,
      };
    }),
  };
}
